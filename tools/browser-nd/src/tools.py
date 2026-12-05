"""The browser tools, on top of the session manager: what each MCP tool does
to a chat's session, and what it returns. See server.py for the tool
definitions the app calls, and the plan in scrap/browser_plan.md for the
tool surface.
"""

import asyncio
import json
import logging
import re
import time
from typing import Any
from urllib.parse import quote

from mcp_types import BlobResourceContents, EmbeddedResource, ImageContent, TextContent
from nodriver import cdp

import choosers
import cover
import download as downloads
import intent
import page
import redact
import snapshot as snapshots
import uploads
from blocked import refused
from chrome import user_agent, websocket_url
from fetch import Download
from fetch import download as fetch_direct
from frames import GONE, Frames
from sessions import Manager, Session
from snapshot import Entry, Ref, RefBook
from urlcheck import ToolError, check_url

log = logging.getLogger("llmlynx-browser.tools")

DEFAULT_MAX_CHARS = 12_000
MIN_SNAPSHOT_CHARS = 500
HEADER_ROOM = 300
CLICK_SETTLE_S = 1.5
# How long a challenge page gets to pass on its own
CHALLENGE_WAIT_S = 8.0
NAV_GRACE_S = 0.4
# Fields with a secret in them a session keeps, for screenshots (see cover.py)
MAX_TYPED = 50
# How long a page gets before a screenshot that could not be checked for secrets is tried again
SCREENSHOT_RETRY_S = 0.5
# After a click on a button for attaching files: how long its file choice may take to open
CHOOSER_WAIT_S = 2.0
# After files are given: how long the page gets to start sending them, and to finish
UPLOAD_START_S = 1.0
UPLOAD_WAIT_S = 120.0

KEYS: dict[str, tuple[str, str, int, str | None]] = {
    # key -> (key, code, windowsVirtualKeyCode, text)
    "Enter": ("Enter", "Enter", 13, "\r"),
    "Escape": ("Escape", "Escape", 27, None),
    "Tab": ("Tab", "Tab", 9, None),
    "ArrowDown": ("ArrowDown", "ArrowDown", 40, None),
    "ArrowUp": ("ArrowUp", "ArrowUp", 38, None),
    "ArrowLeft": ("ArrowLeft", "ArrowLeft", 37, None),
    "ArrowRight": ("ArrowRight", "ArrowRight", 39, None),
    "Backspace": ("Backspace", "Backspace", 8, None),
    "Delete": ("Delete", "Delete", 46, None),
    "PageDown": ("PageDown", "PageDown", 34, None),
    "PageUp": ("PageUp", "PageUp", 33, None),
    "Home": ("Home", "Home", 36, None),
    "End": ("End", "End", 35, None),
    "Space": (" ", "Space", 32, " "),
}

REFUSED_HINT = (
    "The site refused the download (status {status}). Open the page it is on with browser_open first, "
    "then download it again."
)
SELECT_JS = """function (wanted) {
  this.focus && this.focus();
  if (this.tagName === "SELECT") {
    const options = Array.from(this.options);
    const match = options.find(o => o.text.trim() === wanted || o.value === wanted)
      || options.find(o => o.text.trim().toLowerCase().includes(wanted.toLowerCase()));
    if (!match) return "no option";
    this.value = match.value;
    this.dispatchEvent(new Event("input", { bubbles: true }));
    this.dispatchEvent(new Event("change", { bubbles: true }));
    return "selected";
  }
  if (typeof this.select === "function") { this.select(); return "text"; }
  if (this.isContentEditable) {
    const range = document.createRange(); range.selectNodeContents(this);
    const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
    return "editable";
  }
  return "other";
}"""
# Where to click a node (an element, or a text node), in its document's viewport: points on it that the hit test
# gives to it and not to a control inside it nor to something over it; and what covers it when no point is free.
# `control` aims at a control's middle first; anything else is aimed at its text first, as a person clicks a mail
# in a list on its subject. `prefer` is a point to keep while it stays free.
POINT_JS = """function (control, prefer) {
  const node = this;
  const target = node.nodeType === 1 ? node : node.parentElement;
  if (!target || !target.isConnected) return { gone: true };
  const CONTROL = "a[href], button, input, select, textarea, summary, [role=button], [role=link], [role=checkbox], " +
    "[role=radio], [role=switch], [role=tab], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], " +
    "[role=option], [role=combobox], [role=textbox], [role=searchbox], [contenteditable=''], [contenteditable=true]";
  const up = (n) => n.parentNode || n.host || null;
  // A closed shadow tree hides its inside from the hit test: a hit on its host counts for what the target holds there
  const closedHost = (n) => { for (let m = up(target); m; m = up(m)) if (m.nodeType === 11 && m.host === n) return !n.shadowRoot; return false; };
  const within = (n) => { if (closedHost(n)) return true; for (let m = n; m; m = up(m)) if (m === target) return true; return false; };
  const nested = (n) => { for (let m = n; m && m !== target; m = up(m)) if (m.nodeType === 1 && m.matches(CONTROL)) return m; return null; };
  const hitAt = (x, y) => {
    let hit = document.elementFromPoint(x, y);
    while (hit && hit.shadowRoot) { const deeper = hit.shadowRoot.elementFromPoint(x, y); if (!deeper || deeper === hit) break; hit = deeper; }
    return hit;
  };
  const points = [];
  if (prefer) points.push(prefer);
  const add = (r, fx, fy) => { if (r.width >= 1 && r.height >= 1) points.push([r.left + r.width * fx, r.top + r.height * fy]); };
  const textRects = () => {
    const out = [];
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    for (let t = node.nodeType === 3 ? node : walker.nextNode(); t && out.length < 6; t = node.nodeType === 3 ? null : walker.nextNode()) {
      if (!t.textContent.trim() || nested(t.parentElement)) continue;
      const range = document.createRange();
      range.selectNodeContents(t);
      for (const r of range.getClientRects()) { out.push(r); if (out.length >= 6) break; }
    }
    return out;
  };
  const own = node.nodeType === 1 ? Array.from(target.getClientRects()) : [];
  if (control) for (const r of own) add(r, 0.5, 0.5);
  for (const r of textRects()) add(r, 0.5, 0.5);
  for (const r of own) { add(r, 0.5, 0.5); for (const fy of [0.3, 0.7]) for (const fx of [0.15, 0.5, 0.85]) add(r, fx, fy); }
  if (!points.length) return { none: true };
  const good = [];
  let blocker = null;
  for (const [x, y] of points) {
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
    const hit = hitAt(x, y);
    if (!hit) continue;
    if (within(hit) && !nested(hit)) {
      if (!good.some(([a, b]) => a === x && b === y)) good.push([x, y]);
      if (good.length >= 3) break;
    } else if (!within(hit) && !blocker) blocker = hit;
  }
  // Its text is cut short in Python, once the user's secrets are out of it
  const say = (el) => [el.tagName.toLowerCase(), (el.getAttribute("aria-label") || el.innerText || el.value || el.title || "").trim().replace(/\\s+/g, " ").slice(0, 2000)];
  return { points: good, blocker: blocker ? say(blocker) : null };
}"""
# Run on an iframe element: the top left of its content box in its document's viewport, and, given a point there,
# whether the hit test gives the point to it
OWNER_JS = """function (at) {
  const box = this.getBoundingClientRect(), style = getComputedStyle(this);
  const left = box.left + this.clientLeft + (parseFloat(style.paddingLeft) || 0);
  const top = box.top + this.clientTop + (parseFloat(style.paddingTop) || 0);
  if (!at) return [left, top, true];
  let hit = document.elementFromPoint(at[0], at[1]);
  while (hit && hit.shadowRoot) { const deeper = hit.shadowRoot.elementFromPoint(at[0], at[1]); if (!deeper || deeper === hit) break; hit = deeper; }
  return [left, top, hit === this];
}"""
CENTER_JS = """function () {
  const el = this.nodeType === 1 ? this : this.parentElement;
  if (el) el.scrollIntoView({ block: "center", inline: "center" });
}"""
TEXT_JS = """function () { return ((this.innerText || this.textContent) || "").slice(0, 20000); }"""
# A file field: what it takes; null for anything else
FILE_FIELD_JS = """function () {
  const el = this.nodeType === 1 ? this : this.parentElement;
  if (!el || el.tagName !== "INPUT" || el.type !== "file") return null;
  return { accept: el.accept || "", multiple: !!el.multiple, directory: !!el.webkitdirectory, disabled: !!el.disabled };
}"""
# Run on a node in an isolated world of its frame: watches the frame's dragover events, to tell whether the page
# takes a drop there (it cancels dragover); READ_DROP_JS then stops watching and tells
WATCH_DROP_JS = """function () {
  const view = (this.ownerDocument || document).defaultView;
  const box = { over: null };
  const seen = (event) => { box.over = event; };
  view.addEventListener("dragover", seen, true);
  box.stop = () => view.removeEventListener("dragover", seen, true);
  return box;
}"""
READ_DROP_JS = """function () { this.stop(); return this.over ? this.over.defaultPrevented : null; }"""
# What a point of the viewport shows: the element the hit test gives it to, as its tag and text (see say)
AT_POINT_JS = """(([x, y]) => {
  let hit = document.elementFromPoint(x, y);
  while (hit && hit.shadowRoot) { const deeper = hit.shadowRoot.elementFromPoint(x, y); if (!deeper || deeper === hit) break; hit = deeper; }
  if (!hit) return null;
  if (hit.tagName === "IFRAME" || hit.tagName === "FRAME") return ["an iframe", ""];
  return [hit.tagName.toLowerCase(), (hit.getAttribute("aria-label") || hit.innerText || hit.value || hit.title || hit.alt || "").trim().replace(/\\s+/g, " ").slice(0, 2000)];
})(%s)"""


def say(element: Any) -> str:
    """An element in words, from its [tag, text] (POINT_JS, AT_POINT_JS): its text without the user's secrets, cut short."""
    if not isinstance(element, list) or len(element) != 2:
        return ""
    tag, text = str(element[0]), redact.cut(str(element[1] or ""), 60)
    return tag + (f' "{text}"' if text else "")


def size_text(n: int) -> str:
    if n < 1024:
        return f"{n} B"
    if n < 1024 * 1024:
        return f"{round(n / 1024)} KB"
    return f"{n / 1024 / 1024:.1f} MB"


def file_content(file: Download) -> EmbeddedResource:
    import base64

    return EmbeddedResource(
        resource=BlobResourceContents(
            uri=f"file:///{quote(file.name)}",
            mime_type=file.type or "application/octet-stream",
            blob=base64.b64encode(file.data).decode("ascii"),
        )
    )


class Tools:
    def __init__(self, manager: Manager):
        self.manager = manager

    # --- sessions

    async def _session(self, user: str, chat: str) -> Session:
        """The chat's session with its page ready, claimed from the standby when it has none."""
        session = await self.manager.acquire(user, chat)
        if session.tab is None:
            browser = session.live.browser
            await browser.update_targets()
            tab = browser.main_tab
            state = page.TabState()
            await page.attach(tab, state)
            session.tab = tab
            session.page = state
            session.frames = Frames(tab)
            session.book = RefBook()
            await downloads.enable(session)
            try:
                session.choosers = await choosers.watch(await websocket_url(session.live.port), str(tab.target.target_id))
            except Exception as err:  # noqa: BLE001
                log.warning("session %s: the page's file choices cannot be watched: %s", session.id, err)
        return session

    async def _open_session(self, user: str, chat: str) -> Session:
        """A session that has a page open; otherwise the model is told to open one."""
        session = self.manager.live(user, chat)
        if session is None or session.tab is None or not session.page.document and session.page.navigations == 0:
            raise ToolError("No page is open in the browser. Open one with browser_open first.")
        return session

    # --- results

    async def _result(
        self,
        session: Session,
        max_chars: int,
        *,
        since: float,
        visible: tuple[float, float] | None = None,
        extra: list[str] | None = None,
        note_unchanged: bool = False,
    ) -> list[Any]:
        tab, state = session.tab, session.page
        files, notes = await downloads.collect(session, since) if session.downloads else ([], [])
        info = await page.info(tab, state)
        lines = [page.describe(info)]
        if extra:
            lines += extra
        if state.dialogs:
            lines += [f"The page opened a dialog, which was dismissed ({redact.cut(d, 300)})" for d in state.dialogs]
            state.dialogs.clear()
        watcher = session.choosers
        if watcher is not None:
            if watcher.take_refused():
                lines.append("The page asked for a file in a way this browser cannot answer.")
            asked = watcher.current()
            if asked is not None and asked.opened >= since:
                lines.append(f"The page asks for {redact.cut(asked.describe(), 300)}. Attach it from the sandbox with browser_upload.")
        lines += notes
        for file in files:
            lines.append(f"Downloaded: {file.name} ({size_text(len(file.data))})")
        blocked = await page.blocked(tab, state, info)
        if blocked and "challenge" in blocked:
            # A JavaScript challenge solves itself in a real Chrome within seconds and moves on; a
            # Turnstile checkbox gets one click, as a person would give it
            before = state.navigations
            passed = await page.wait_for_navigation(tab, state, before, timeout=15, grace=CHALLENGE_WAIT_S / 3)
            clicked = False
            if not passed:
                checkbox = await page.turnstile_checkbox(tab)
                if checkbox is not None:
                    await self._click_at(tab, *checkbox)
                    clicked = True
                    passed = await page.wait_for_navigation(tab, state, before, timeout=15, grace=CHALLENGE_WAIT_S)
            if passed or clicked:
                await page.settle(state, page.SETTLE_S)
                info = await page.info(tab, state)
                lines[0] = page.describe(info)
                # After a click, the widget's markup stays: the page's own title and text decide
                blocked = await page.blocked(tab, state, info, markup=not clicked)
        book: RefBook = session.book
        if session.book_navigations != state.navigations:
            # Another document: its elements get new refs, and the old ones are known as gone
            book.new_document()
            session.book_navigations = state.navigations
        if blocked:
            book.new_document()
            session.shown, session.texts, session.last_snapshot = {}, [], ""
            lines.append(blocked)
            text = "\n".join(lines)
        else:
            room = max(MIN_SNAPSHOT_CHARS, max_chars - HEADER_ROOM)
            snap = await snapshots.capture(tab, page_url=info.url, max_chars=room, visible=visible, frames=session.frames, book=book)
            if note_unchanged and snap.text == session.last_snapshot:
                lines.append("The page did not change.")
            session.shown, session.texts, session.last_snapshot = snap.entries, snap.texts, snap.text
            text = "\n".join(lines) + "\n\n" + snap.text
        return [TextContent(text=text)] + [file_content(f) for f in files]

    async def _after_action(self, session: Session, navigations_before: int) -> None:
        """Lets a click, key or submit take effect: a navigation it started loads, else the page settles."""
        tab, state = session.tab, session.page
        if await page.wait_for_navigation(tab, state, navigations_before, grace=NAV_GRACE_S):
            await page.settle(state, page.SETTLE_S)
        else:
            await page.settle(state, CLICK_SETTLE_S)

    # --- what a call means: its ref, checked against the page and the model's words

    def _entry(self, session: Session, ref: str) -> Entry:
        """What `ref` stands for, while it still stands for an element of the page."""
        ref = (ref or "").strip()
        book: RefBook = session.book
        entry = book.entries.get(ref)
        if entry is None or entry.node.backend < 0:
            number = re.fullmatch(r"e(\d+)", ref)
            if number and int(number[1]) < book.first:
                raise ToolError(f"{ref} was on an earlier page. Nothing was done. Use a ref of the newest snapshot.")
            if not book.entries:
                raise ToolError("There are no refs yet: take a snapshot of the page first (browser_snapshot).")
            raise ToolError(f"Unknown ref {ref or '(none)'}. Nothing was done. Use a ref of the newest snapshot.")
        now = book.current.get(entry.node)
        if now != ref:
            what = f": that element is now {now}, {book.entries[now].describe()}" if now in book.entries else ""
            raise ToolError(f"{ref} has changed since that snapshot{what}. Nothing was done. Use the refs of the newest snapshot.")
        return entry

    @staticmethod
    def _check_words(ref: str, entry: Entry, element: str | None) -> None:
        """Refuses a ref whose element shows none of the model's words for it: the model mixed up its refs."""
        if element is None:
            return
        shown = entry.label or entry.describe()
        if not intent.words(shown):
            # Nothing of its own to tell it by, such as an icon button: what holds it tells
            shown = f"{shown} {entry.context}"
            if not intent.words(shown):
                return
        if intent.fits(element, shown, entry.name):
            return
        raise ToolError(
            f'{ref} is {entry.describe()}, which does not match "{element}". Nothing was done. Find what you mean in the '
            "newest snapshot and use its ref, with words from its line as element."
        )

    async def _check_live(self, ref: str, session: Session, entry: Entry) -> None:
        """Refuses a ref whose element no longer shows what the snapshot showed: the page changed it since."""
        conn = session.frames.connection(entry.node.frame)
        gone = ToolError(f"{ref} is no longer on the page. Nothing was done. Take a new snapshot.")
        try:
            nodes = await conn.send(cdp.accessibility.get_partial_ax_tree(backend_node_id=cdp.dom.BackendNodeId(entry.node.backend), fetch_relatives=False))
        except Exception:  # noqa: BLE001
            raise gone from None
        node = next((n for n in nodes if n.backend_dom_node_id is not None and int(n.backend_dom_node_id) == entry.node.backend), None)
        if node is None:
            raise gone
        name = snapshots._clean(snapshots._value(node.name))
        same = snapshots._key(name) == snapshots._key(entry.name)
        if same and entry.text:
            shows = await self._js_on(session, entry.node, TEXT_JS)
            same = snapshots._key(entry.text.rstrip("…")) in snapshots._key(shows or "")
        if not same:
            now = f' "{snapshots._clean(name, 80)}"' if name else " something else"
            raise ToolError(f"{ref} has changed since the snapshot: it was {entry.describe()}, it now shows{now}. Nothing was done. Take a new snapshot.")

    async def _target(self, session: Session, ref: str | None, element: str | None) -> tuple[str | None, Entry]:
        """The element a call means: its ref's, checked; or, without a ref, the one the snapshot shows by the words."""
        if not (ref or "").strip() and element:
            # Its snapshot line, given as element: the ref in it is the ref, the name in it the words
            ref, words = intent.parse(element)
            element = words or None if ref else words or element
        if ref and ref.strip():
            ref = ref.strip()
            entry = self._entry(session, ref)
            self._check_words(ref, entry, element)
            await self._check_live(ref, session, entry)
            return ref, entry
        if not (element or "").strip():
            raise ToolError("Say what to click: its ref from the snapshot, and its words as element.")
        found = intent.find(element or "", session.shown, session.texts)
        if isinstance(found, list):
            if not found:
                raise ToolError(f'Nothing in the newest snapshot shows "{element}". Nothing was done. Take a new snapshot, or scroll to find it.')
            raise ToolError(f'More than one element shows "{element}": {"; ".join(found)}. Nothing was done. Use a ref, or more of the words.')
        if found.ref is not None:
            entry = self._entry(session, found.ref)
            await self._check_live(found.ref, session, entry)
            return found.ref, entry
        return None, Entry(node=found.node, kind="the text", name=found.text)

    # --- element helpers

    async def _js_on(self, session: Session, node: Ref, function: str, *args: Any) -> Any:
        conn = session.frames.connection(node.frame)
        try:
            remote = await conn.send(cdp.dom.resolve_node(backend_node_id=cdp.dom.BackendNodeId(node.backend)))
        except Exception:  # noqa: BLE001
            raise ToolError(GONE) from None
        if remote.object_id is None:
            raise ToolError(GONE)
        result, errors = await conn.send(
            cdp.runtime.call_function_on(
                function_declaration=function,
                object_id=remote.object_id,
                arguments=[cdp.runtime.CallArgument(value=a) for a in args],
                return_by_value=True,
            )
        )
        if errors is not None:
            raise ToolError("The element could not be used. Take a new snapshot.")
        return result.value if result is not None else None

    async def _origin(self, session: Session, frame: str | None, point: tuple[float, float] | None = None) -> tuple[float, float, bool]:
        """Where the document of `frame` starts in the tab's viewport; and whether `point` (in the tab's viewport)
        reaches its iframe through every document around it, uncovered."""
        x = y = 0.0
        reaches = True
        for _, info in session.frames.chain(frame):
            at = [point[0] - x, point[1] - y] if point else None
            left, top, hit = await self._js_on(session, Ref(info.owner, info.parent), OWNER_JS, at)
            x, y = x + left, y + top
            reaches = reaches and bool(hit)
        return x, y, reaches

    async def _aim(self, session: Session, node: Ref, control: bool, prefer: list[float] | None = None) -> tuple[float, float, list[float]] | None:
        """Where to click the node: a point on it that nothing covers, in the tab's viewport, and in its own
        document. A control is aimed at its middle; anything else at its text, away from the controls it holds.
        None when it has no box to click."""
        conn = session.frames.connection(node.frame)
        try:
            await conn.send(cdp.dom.scroll_into_view_if_needed(backend_node_id=cdp.dom.BackendNodeId(node.backend)))
        except Exception:  # noqa: BLE001
            pass
        blocker = None
        for attempt in range(2):
            found = await self._js_on(session, node, POINT_JS, control, prefer)
            if not isinstance(found, dict) or found.get("gone"):
                raise ToolError(GONE)
            if found.get("none"):
                return None
            ox, oy, _ = await self._origin(session, node.frame)
            width, height = await page.viewport(session.tab)
            for x, y in found.get("points") or []:
                px, py = ox + x, oy + y
                if not (0 <= px < width and 0 <= py < height):
                    continue
                if node.frame is not None and not (await self._origin(session, node.frame, (px, py)))[2]:
                    continue
                return px, py, [x, y]
            blocker = found.get("blocker") or blocker
            if attempt == 0:
                # Away from a sticky bar or a frame's edge: into the middle of the view
                await self._js_on(session, node, CENTER_JS)
                prefer = None
        if blocker:
            raise ToolError(f"It is covered by {say(blocker)}. Nothing was done. Close or move what covers it first, then try again.")
        raise ToolError("It is not where it can be clicked: outside the view, or hidden. Nothing was done. Scroll to it, or take a new snapshot.")

    async def _move(self, session: Session, x: float, y: float) -> None:
        sx, sy = session.mouse
        for step in range(1, 4):
            await session.tab.send(cdp.input_.dispatch_mouse_event("mouseMoved", x=sx + (x - sx) * step / 3, y=sy + (y - sy) * step / 3))
            await asyncio.sleep(0.02)
        session.mouse = (x, y)

    async def _press_at(self, tab: Any, x: float, y: float) -> None:
        await tab.send(cdp.input_.dispatch_mouse_event("mousePressed", x=x, y=y, button=cdp.input_.MouseButton.LEFT, buttons=1, click_count=1))
        await asyncio.sleep(0.05)
        await tab.send(cdp.input_.dispatch_mouse_event("mouseReleased", x=x, y=y, button=cdp.input_.MouseButton.LEFT, buttons=1, click_count=1))

    async def _click_at(self, tab: Any, x: float, y: float) -> None:
        for step in range(1, 4):
            await tab.send(cdp.input_.dispatch_mouse_event("mouseMoved", x=x * step / 3, y=y * step / 3))
            await asyncio.sleep(0.02)
        await self._press_at(tab, x, y)

    async def _click_node(self, session: Session, node: Ref, control: bool = True) -> None:
        aim = await self._aim(session, node, control)
        if aim is None:
            await self._js_on(session, node, "function () { (this.nodeType === 1 ? this : this.parentElement).click(); }")
            return
        x, y, local = aim
        await self._move(session, x, y)
        # What the pointer brought up (hover buttons, a menu) may now be under it: aim again, at the same spot if it is still free
        again = await self._aim(session, node, control, prefer=local)
        if again is not None and (again[0], again[1]) != (x, y):
            x, y = again[0], again[1]
            await self._move(session, x, y)
        await self._press_at(session.tab, x, y)

    async def _press(self, tab: Any, key: str) -> None:
        if key not in KEYS:
            raise ToolError(f"Unknown key {key}. Use one of: {', '.join(KEYS)}.")
        name, code, vk, text = KEYS[key]
        await tab.send(cdp.input_.dispatch_key_event("keyDown", key=name, code=code, windows_virtual_key_code=vk, native_virtual_key_code=vk, text=text, unmodified_text=text))
        await asyncio.sleep(0.03)
        await tab.send(cdp.input_.dispatch_key_event("keyUp", key=name, code=code, windows_virtual_key_code=vk, native_virtual_key_code=vk))

    # --- tools

    async def open(self, url: str, user: str, chat: str, max_chars: int) -> list[Any]:
        url = await check_url(url)
        session = await self._session(user, chat)
        async with session.lock:
            self.manager.touch(session)
            since = time.monotonic()
            try:
                await page.navigate(session.tab, session.page, url)
            except ToolError as err:
                if "ERR_ABORTED" in str(err):
                    # A navigation Chrome turned into a download: its events follow a moment later
                    for _ in range(30):
                        if any(t.started >= since for t in session.downloads.values()):
                            break
                        await asyncio.sleep(0.1)
                    files, notes = await downloads.collect(session, since)
                    if files or notes:
                        lines = [f"{url} is a file, not a page."] + notes + [f"Downloaded: {f.name} ({size_text(len(f.data))})" for f in files]
                        return [TextContent(text="\n".join(lines))] + [file_content(f) for f in files]
                raise
            page.check_page_type(session.page)
            result = await self._result(session, max_chars, since=since)
            self.manager.touch(session)
            return result

    async def snapshot(self, user: str, chat: str, max_chars: int) -> list[Any]:
        session = await self._open_session(user, chat)
        async with session.lock:
            self.manager.touch(session)
            return await self._result(session, max_chars, since=time.monotonic())

    async def click(self, ref: str | None, user: str, chat: str, max_chars: int, element: str | None = None) -> list[Any]:
        session = await self._open_session(user, chat)
        async with session.lock:
            self.manager.touch(session)
            ref, entry = await self._target(session, ref, element)
            since = time.monotonic()
            before = session.page.navigations
            await self._click_node(session, entry.node, control=entry.kind in snapshots.INTERACTIVE)
            what = f"Clicked {entry.describe()}" + (f" [{ref}]." if ref else ".")
            await self._after_action(session, before)
            result = await self._result(session, max_chars, since=since, extra=[what], note_unchanged=True)
            self.manager.touch(session)
            return result

    async def click_point(self, x: float, y: float, user: str, chat: str, max_chars: int) -> list[Any]:
        """Clicks a point of the viewport, as the last screenshot shows it: for what has no element of its own
        (a map, a canvas)."""
        session = await self._open_session(user, chat)
        async with session.lock:
            self.manager.touch(session)
            width, height = await page.viewport(session.tab)
            if not (0 <= x < width and 0 <= y < height):
                raise ToolError(f"{x:g}, {y:g} is outside the screen, which is {int(width)} by {int(height)} pixels. Nothing was done.")
            on = say(await page.evaluate(session.tab, AT_POINT_JS % json.dumps([x, y]), None))
            since = time.monotonic()
            before = session.page.navigations
            await self._move(session, x, y)
            await self._press_at(session.tab, x, y)
            await self._after_action(session, before)
            what = f"Clicked at {x:g}, {y:g}" + (f", on {on}." if on else ".")
            result = await self._result(session, max_chars, since=since, extra=[what], note_unchanged=True)
            self.manager.touch(session)
            return result

    async def type(self, ref: str, text: str, submit: bool, user: str, chat: str, max_chars: int, element: str | None = None) -> list[Any]:
        return await self._fill(ref, text, None, submit, user, chat, max_chars, element)

    async def type_secret(self, ref: str, handle: str, value: str, submit: bool, user: str, chat: str, max_chars: int, element: str | None = None) -> list[Any]:
        """Types one of the user's secrets into a field (load_secret): what it says names the secret by its handle,
        and the field is kept, so that screenshots can tell whether it shows its text (see cover.py)."""
        if not (handle or "").strip() or not value:
            raise ToolError("The secret is missing.")
        return await self._fill(ref, value, handle.strip(), submit, user, chat, max_chars, element)

    async def _fill(
        self, ref: str, text: str, secret: str | None, submit: bool, user: str, chat: str, max_chars: int, element: str | None
    ) -> list[Any]:
        """Types `text` into a field, replacing what it holds, or picks it from a list. `secret`: the handle of the
        secret `text` is, which what it says shows in its place."""
        session = await self._open_session(user, chat)
        shown = redact.placeholder(secret) if secret else f'"{redact.cut(text, 200)}"'
        async with session.lock:
            self.manager.touch(session)
            if not (ref or "").strip():
                raise ToolError("ref is required: the field's ref from the snapshot.")
            ref, entry = await self._target(session, ref, element)
            node = entry.node
            since = time.monotonic()
            before = session.page.navigations
            tab = session.tab
            aim = await self._aim(session, node, control=True)
            if aim is not None:
                await self._move(session, aim[0], aim[1])
                await self._press_at(tab, aim[0], aim[1])
                await asyncio.sleep(0.1)
            kind = await self._js_on(session, node, SELECT_JS, text)
            extra: list[str] = []
            if kind == "no option":
                raise ToolError(f"No option {shown} in that list. The snapshot shows its options.")
            if secret:
                session.typed = [t for t in session.typed if (t.frame, t.backend) != (node.frame, node.backend)][-(MAX_TYPED - 1) :]
                session.typed.append(cover.Typed(node.frame, node.backend, secret))
            if kind != "selected":
                await tab.send(cdp.input_.insert_text(text))
                extra.append(f"Filled the secret {secret} into {entry.describe()} [{ref}]." if secret else f"Typed into {entry.describe()} [{ref}].")
                if submit:
                    await asyncio.sleep(0.1)
                    await self._press(tab, "Enter")
            else:
                extra.append(f"Selected {shown} in {entry.describe()} [{ref}].")
            await self._after_action(session, before)
            result = await self._result(session, max_chars, since=since, extra=extra)
            self.manager.touch(session)
            return result

    async def key(self, key: str, user: str, chat: str, max_chars: int) -> list[Any]:
        session = await self._open_session(user, chat)
        async with session.lock:
            self.manager.touch(session)
            since = time.monotonic()
            before = session.page.navigations
            await self._press(session.tab, (key or "").strip())
            await self._after_action(session, before)
            result = await self._result(session, max_chars, since=since)
            self.manager.touch(session)
            return result

    async def scroll(self, direction: str, user: str, chat: str, max_chars: int) -> list[Any]:
        direction = "up" if (direction or "").strip().lower() == "up" else "down"
        session = await self._open_session(user, chat)
        async with session.lock:
            self.manager.touch(session)
            tab, state = session.tab, session.page
            since = time.monotonic()
            before = await page.read_scroll(tab)
            await page.scroll_step(tab, state, direction)
            after = await page.read_scroll(tab)
            top = float(after.get("pageTop") or after.get("top") or 0)
            height = float(after.get("viewport") or after.get("height") or 800)
            where = f"Scrolled {direction}: section {after['section']} of about {after['sections']}."
            if after["top"] == before["top"]:
                where = "The page did not scroll: this is the " + ("top" if direction == "up" else "end") + " of the page."
            elif after["atEnd"] and direction == "down":
                where += " This is the end of the page."
            result = await self._result(session, max_chars, since=since, visible=(top, top + height), extra=[where])
            self.manager.touch(session)
            return result

    async def read(self, start: int, max_chars: int, user: str, chat: str) -> list[Any]:
        session = await self._open_session(user, chat)
        async with session.lock:
            self.manager.touch(session)
            tab, state = session.tab, session.page
            await page.scroll_to_end(tab, state)
            info = await page.info(tab, state)
            blocked = await page.blocked(tab, state, info)
            if blocked:
                return [TextContent(text=page.describe(info) + "\n" + blocked)]
            full = await page.page_text(tab)
            text = page.describe(info) + "\n\n" + page.paged(full, max(0, start), max_chars)
            self.manager.touch(session)
            return [TextContent(text=text)]

    async def screenshot(self, user: str, chat: str) -> list[Any]:
        session = await self._open_session(user, chat)
        async with session.lock:
            self.manager.touch(session)
            tab, state = session.tab, session.page
            info = await page.info(tab, state)
            scroll = await page.read_scroll(tab)
            where = (
                f"Section {scroll['section']} of about {scroll['sections']}."
                if scroll["sections"] and scroll["sections"] > 1
                else "The whole page fits in one section."
            )
            more = "This is the end of the page." if scroll["atEnd"] else "There is more below: scroll down with browser_scroll."
            width, height = await page.viewport(tab)
            data, covered = await self._covered_screenshot(session, (width, height))
            size = f"The image is {int(width)} by {int(height)} pixels: browser_click_point clicks a point of it."
            lines = [page.describe(info), f"{where} {more}", size]
            if covered:
                lines.append(f"Secrets on the screen are covered: {', '.join(covered)}.")
            return [TextContent(text="\n".join(lines)), ImageContent(data=data, mimeType="image/jpeg")]

    async def _covered_screenshot(self, session: Session, viewport: tuple[float, float]) -> tuple[str, list[str]]:
        """A screenshot with every place a secret of the call shows covered (see cover.py), and the handles covered.
        Looked for just before and just after the capture, so that what moved meanwhile is covered where it was and
        where it is. When something cannot be checked, the page gets a moment and one more try; then no screenshot."""
        redactor = redact.CURRENT.get()
        tab = session.tab
        if not redactor:
            return await page.screenshot(tab), []
        session.typed = [t for t in session.typed if t.handle in redactor.handles.values()]
        problem = ""
        for attempt in range(2):
            started = time.monotonic()
            try:
                before = await cover.scan(tab, session.frames, redactor, session.typed, viewport)
                data = await page.screenshot(tab)
                after = await cover.scan(tab, session.frames, redactor, session.typed, viewport)
            except Exception as err:  # noqa: BLE001
                log.info("the secrets on the screen could not be looked for: %s", type(err).__name__)
                problem = "The screenshot was not taken: the page could not be checked for secrets, so one on it could not be covered."
            else:
                problem = cover.verdict(before) or cover.verdict(after) or ""
                log.info("screenshot checked for secrets in %d ms: %d boxes", (time.monotonic() - started) * 1000, len(before.boxes) + len(after.boxes))
                if not problem:
                    boxes = before.boxes + after.boxes
                    if not boxes:
                        return data, []
                    return cover.paint(data, boxes, viewport), sorted({b.handle for b in boxes})
                if not before.gaps and not after.gaps:
                    break  # the page is as it is: another try sees the same
            if attempt == 0:
                await asyncio.sleep(SCREENSHOT_RETRY_S)
        raise ToolError(problem + " Read the page with browser_snapshot instead.")

    async def back(self, user: str, chat: str, max_chars: int) -> list[Any]:
        session = await self._open_session(user, chat)
        async with session.lock:
            self.manager.touch(session)
            tab, state = session.tab, session.page
            current, entries = await tab.send(cdp.page.get_navigation_history())
            if current <= 0 or current >= len(entries):
                raise ToolError("There is no earlier page to go back to.")
            since = time.monotonic()
            before = state.navigations
            await tab.send(cdp.page.navigate_to_history_entry(entries[current - 1].id_))
            await page.wait_for_navigation(tab, state, before, grace=3.0)
            await page.settle(state, page.SETTLE_S)
            result = await self._result(session, max_chars, since=since)
            self.manager.touch(session)
            return result

    async def upload(self, files: list[dict[str, str]], ref: str | None, element: str | None, user: str, chat: str, max_chars: int) -> list[Any]:
        """Gives the page files the app sent (see uploads.py): `files` are their ids, with their paths in the sandbox.
        Without a ref, they go to the file choice the page asks for. A ref of a file field gets them; a ref of a button
        is clicked, and the file choice it opens gets them; an area that is not a control gets them dropped on it, when
        the page takes a drop there. Then the page gets the time to send them."""
        session = await self._open_session(user, chat)
        async with session.lock:
            self.manager.touch(session)
            watcher: choosers.Watcher | None = session.choosers
            if watcher is None or session.live.upload_dir is None:
                raise ToolError("This browser session cannot give files to pages. Nothing was attached.")
            if not files:
                raise ToolError("files is required: the files of the sandbox to attach.")
            chosen = [(uploads.resolve(session.live.upload_dir, str(f.get("id") or "")), str(f.get("path") or "")) for f in files]
            names = ", ".join(f"{path.name} ({size_text(path.stat().st_size)})" for path, _ in chosen)
            since = time.monotonic()
            before = session.page.navigations
            extra: list[str] = []
            if (ref or "").strip() or (element or "").strip():
                ref, entry = await self._target(session, ref, element)
                what = entry.describe() + (f" [{ref}]" if ref else "")
                field_info = await self._js_on(session, entry.node, FILE_FIELD_JS)
                if isinstance(field_info, dict):
                    if field_info.get("disabled"):
                        raise ToolError(f"{what} is switched off. Nothing was attached.")
                    paths = self._upload_paths(session, chosen, bool(field_info.get("multiple")), bool(field_info.get("directory")))
                    conn = session.frames.connection(entry.node.frame)
                    try:
                        await conn.send(cdp.dom.set_file_input_files(files=paths, backend_node_id=cdp.dom.BackendNodeId(entry.node.backend)))
                    except Exception:  # noqa: BLE001
                        raise ToolError(GONE) from None
                    extra.append(f"Attached {names} to {what}.")
                    extra += self._type_notes(str(field_info.get("accept") or ""), chosen)
                elif entry.kind not in snapshots.INTERACTIVE and await self._drop(session, entry, [str(path) for path, _ in chosen]):
                    extra.append(f"Dropped {names} on {what}.")
                else:
                    # A button for attaching files; or an area that takes no drop, which may open a file choice when clicked
                    watcher.forget()
                    await self._click_node(session, entry.node, control=entry.kind in snapshots.INTERACTIVE)
                    asked = await watcher.wait(CHOOSER_WAIT_S)
                    if asked is None:
                        await self._after_action(session, before)
                        extra.append(
                            f"Clicked {what}, but it opened no file choice, so nothing was attached. If it opened a menu, give "
                            "browser_upload the menu's item for files from this computer."
                            if entry.kind in snapshots.INTERACTIVE
                            else f"{what} takes no dropped files, and clicking it opened no file choice, so nothing was attached. "
                            "Give browser_upload the page's button for attaching files."
                        )
                        result = await self._result(session, max_chars, since=since, extra=extra)
                        self.manager.touch(session)
                        return result
                    await watcher.fill(asked, self._upload_paths(session, chosen, asked.multiple, asked.directory))
                    extra.append(f"Clicked {what} and attached {names} to the file choice it opened.")
                    extra += self._type_notes(asked.accept, chosen)
            else:
                asked = watcher.current()
                if asked is None:
                    raise ToolError(
                        "The page is not asking for a file now. Nothing was attached. Give browser_upload the ref of the page's "
                        "button for attaching files, or of the area to drop them on, with its words as element."
                    )
                await watcher.fill(asked, self._upload_paths(session, chosen, asked.multiple, asked.directory))
                extra.append(f"Attached {names} to the file choice the page asked for.")
                extra += self._type_notes(asked.accept, chosen)
            extra += await self._wait_for_upload(session, since)
            result = await self._result(session, max_chars, since=since, extra=extra)
            self.manager.touch(session)
            return result

    @staticmethod
    def _upload_paths(session: Session, chosen: list[tuple[Any, str]], multiple: bool, directory: bool) -> list[str]:
        """The paths to give a file choice: the files, or for one that asks for a folder, a folder that holds them."""
        if directory:
            return [str(uploads.folder_of(session.live.upload_dir, chosen))]
        if not multiple and len(chosen) > 1:
            raise ToolError(
                f"The page's file field takes one file, and {len(chosen)} were given. Nothing was attached. Give it one file, "
                "and attach the others one at a time."
            )
        return [str(path) for path, _ in chosen]

    @staticmethod
    def _type_notes(accept: str, chosen: list[tuple[Any, str]]) -> list[str]:
        """A note when the page asked for types of files that some of the files are not of: the page may refuse them."""
        odd = [path.name for path, _ in chosen if not uploads.accepts(accept, path.name)]
        return [f"The page asks for files of the types {redact.cut(accept, 200)}: it may refuse {', '.join(odd)}."] if odd else []

    async def _drop(self, session: Session, entry: Entry, paths: list[str]) -> bool:
        """Drops the files at `paths` on the element, as a person drags them there from their desktop, when the page
        takes a drop there (it cancels dragover); a drop it does not take would open the file in the tab. False, with
        the drag cancelled, when it does not."""
        node = entry.node
        aim = await self._aim(session, node, control=False)
        if aim is None:
            return False
        x, y, _ = aim
        conn = session.frames.connection(node.frame)
        frame = node.frame or session.page.main_frame
        try:
            context = await conn.send(cdp.page.create_isolated_world(frame_id=cdp.page.FrameId(frame), world_name="llmlynx-drop"))
            remote = await conn.send(cdp.dom.resolve_node(backend_node_id=cdp.dom.BackendNodeId(node.backend), execution_context_id=context))
            box, errors = await conn.send(cdp.runtime.call_function_on(function_declaration=WATCH_DROP_JS, object_id=remote.object_id))
        except Exception:  # noqa: BLE001
            raise ToolError(GONE) from None
        if errors is not None or box is None or box.object_id is None:
            raise ToolError("The page could not be prepared for the drop. Nothing was done.")
        data = cdp.input_.DragData(items=[], drag_operations_mask=1, files=paths)
        tab = session.tab
        await self._move(session, x, y)
        await tab.send(cdp.input_.dispatch_drag_event("dragEnter", x=x, y=y, data=data))
        await tab.send(cdp.input_.dispatch_drag_event("dragOver", x=x, y=y, data=data))
        await asyncio.sleep(0.1)
        try:
            taken, _ = await conn.send(cdp.runtime.call_function_on(function_declaration=READ_DROP_JS, object_id=box.object_id, return_by_value=True))
            takes = taken is not None and taken.value is True
        except Exception:  # noqa: BLE001
            takes = False
        if not takes:
            await tab.send(cdp.input_.dispatch_drag_event("dragCancel", x=x, y=y, data=data))
            return False
        await tab.send(cdp.input_.dispatch_drag_event("drop", x=x, y=y, data=data))
        return True

    async def _wait_for_upload(self, session: Session, since: float) -> list[str]:
        """Waits while the page sends what it was given: the uploads it starts within a moment. A note when it still is."""
        state = session.page
        await asyncio.sleep(UPLOAD_START_S)
        deadline = time.monotonic() + UPLOAD_WAIT_S
        while any(started >= since for started in state.sending.values()):
            if time.monotonic() >= deadline:
                return ["The page is still uploading. Check with browser_snapshot that it is done before sending anything."]
            await asyncio.sleep(0.25)
        await page.settle(state, CLICK_SETTLE_S)
        return []

    async def fetch(self, url: str, user: str, chat: str) -> list[Any]:
        """web_fetch: direct, or through the chat's session when the site needs it (see the plan's route table)."""
        url = await check_url(url)
        session = self.manager.live(user, chat) if chat else None
        if session is not None and await downloads.cookies_for(session, url):
            file = await self._via(session, url)
        else:
            file = await fetch_direct(url, user_agent(), keep_refused=True)
            if refused(file.status, file.type, file.data):
                if session is None:
                    raise ToolError(REFUSED_HINT.format(status=file.status))
                file = await self._via(session, url)
        about = {"url": file.url, "status": file.status, "type": file.type, "name": file.name, "size": len(file.data), "via": file.via}
        log.info("fetch %s: %s %s %d bytes via %s", url, file.status, file.type, len(file.data), file.via)
        return [TextContent(text=json.dumps(about)), file_content(file)]

    async def _via(self, session: Session, url: str) -> Download:
        async with session.lock:
            self.manager.touch(session)
            file = await downloads.via_session(session, url)
            self.manager.touch(session)
        if refused(file.status, file.type, file.data):
            raise ToolError(f"The site refused the download, also through the browser session (status {file.status}).")
        if file.status >= 400:
            raise ToolError(f"The server answered with status {file.status}.")
        return file

    async def session_end(self, user: str, chat: str) -> str:
        ended = await self.manager.end_chat(user, chat)
        return "The session ended." if ended else "The chat had no session."

    async def user_end(self, user: str) -> str:
        count = await self.manager.end_user(user)
        return f"{count} session(s) ended."
