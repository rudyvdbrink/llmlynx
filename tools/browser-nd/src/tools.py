"""The browser tools, on top of the session manager: what each MCP tool does
to a chat's session, and what it returns. See server.py for the tool
definitions the app calls, and the plan in scrap/browser_plan.md for the
tool surface.
"""

import asyncio
import json
import logging
import time
from typing import Any
from urllib.parse import quote

from mcp_types import BlobResourceContents, EmbeddedResource, ImageContent, TextContent
from nodriver import cdp

import download as downloads
import page
import snapshot as snapshots
from blocked import refused
from chrome import user_agent
from fetch import Download
from fetch import download as fetch_direct
from frames import GONE, Frames
from sessions import Manager, Session
from snapshot import Ref
from urlcheck import ToolError, check_url

log = logging.getLogger("llmlynx-browser.tools")

DEFAULT_MAX_CHARS = 12_000
MIN_SNAPSHOT_CHARS = 500
HEADER_ROOM = 300
CLICK_SETTLE_S = 1.5
# How long a challenge page gets to pass on its own
CHALLENGE_WAIT_S = 8.0
NAV_GRACE_S = 0.4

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
            await downloads.enable(session)
        return session

    async def _open_session(self, user: str, chat: str) -> Session:
        """A session that has a page open; otherwise the model is told to open one."""
        session = self.manager.live(user, chat)
        if session is None or session.tab is None or not session.page.document and session.page.navigations == 0:
            raise ToolError("No page is open in the browser. Open one with browser_open first.")
        return session

    # --- results

    async def _result(
        self, session: Session, max_chars: int, *, since: float, visible: tuple[float, float] | None = None, extra: list[str] | None = None
    ) -> list[Any]:
        tab, state = session.tab, session.page
        files, notes = await downloads.collect(session, since) if session.downloads else ([], [])
        info = await page.info(tab, state)
        lines = [page.describe(info)]
        if extra:
            lines += extra
        if state.dialogs:
            lines += [f"The page opened a dialog, which was dismissed ({d})" for d in state.dialogs]
            state.dialogs.clear()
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
        if blocked:
            session.refs = {}
            lines.append(blocked)
            text = "\n".join(lines)
        else:
            room = max(MIN_SNAPSHOT_CHARS, max_chars - HEADER_ROOM)
            snap = await snapshots.capture(tab, page_url=info.url, max_chars=room, visible=visible, frames=session.frames)
            session.refs = snap.refs
            text = "\n".join(lines) + "\n\n" + snap.text
        return [TextContent(text=text)] + [file_content(f) for f in files]

    async def _after_action(self, session: Session, navigations_before: int) -> None:
        """Lets a click, key or submit take effect: a navigation it started loads, else the page settles."""
        tab, state = session.tab, session.page
        if await page.wait_for_navigation(tab, state, navigations_before, grace=NAV_GRACE_S):
            await page.settle(state, page.SETTLE_S)
        else:
            await page.settle(state, CLICK_SETTLE_S)

    # --- element helpers

    def _node(self, session: Session, ref: str) -> Ref:
        ref = (ref or "").strip()
        node = session.refs.get(ref)
        if node is None or node.backend < 0:
            if not session.refs:
                raise ToolError("There are no refs yet: take a snapshot of the page first (browser_snapshot).")
            raise ToolError(f"Unknown ref {ref or '(none)'}. Refs come from the last snapshot; take a new one if the page changed.")
        return node

    async def _center(self, session: Session, node: Ref) -> tuple[float, float] | None:
        """Where the node is in the tab's viewport, scrolled into view; None when it has no box."""
        frames: Frames = session.frames
        conn = frames.connection(node.frame)
        backend = cdp.dom.BackendNodeId(node.backend)
        try:
            await conn.send(cdp.dom.scroll_into_view_if_needed(backend_node_id=backend))
        except Exception:  # noqa: BLE001
            pass
        try:
            box = await conn.send(cdp.dom.get_box_model(backend_node_id=backend))
            dx, dy = await frames.offset(node.frame)
        except ToolError:
            raise
        except Exception:  # noqa: BLE001
            return None
        quad = list(box.content)
        if len(quad) < 8:
            return None
        x = sum(quad[0::2]) / 4 + dx
        y = sum(quad[1::2]) / 4 + dy
        width, height = await page.viewport(session.tab)
        return min(max(x, 1.0), width - 1.0), min(max(y, 1.0), height - 1.0)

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

    async def _click_at(self, tab: Any, x: float, y: float) -> None:
        for step in range(1, 4):
            await tab.send(cdp.input_.dispatch_mouse_event("mouseMoved", x=x * step / 3, y=y * step / 3))
            await asyncio.sleep(0.02)
        await tab.send(cdp.input_.dispatch_mouse_event("mousePressed", x=x, y=y, button=cdp.input_.MouseButton.LEFT, buttons=1, click_count=1))
        await asyncio.sleep(0.05)
        await tab.send(cdp.input_.dispatch_mouse_event("mouseReleased", x=x, y=y, button=cdp.input_.MouseButton.LEFT, buttons=1, click_count=1))

    async def _click_node(self, session: Session, node: Ref) -> None:
        center = await self._center(session, node)
        if center is None:
            await self._js_on(session, node, "function () { this.click(); }")
            return
        await self._click_at(session.tab, *center)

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

    async def click(self, ref: str, user: str, chat: str, max_chars: int) -> list[Any]:
        session = await self._open_session(user, chat)
        async with session.lock:
            self.manager.touch(session)
            node = self._node(session, ref)
            since = time.monotonic()
            before = session.page.navigations
            await self._click_node(session, node)
            await self._after_action(session, before)
            result = await self._result(session, max_chars, since=since)
            self.manager.touch(session)
            return result

    async def type(self, ref: str, text: str, submit: bool, user: str, chat: str, max_chars: int) -> list[Any]:
        session = await self._open_session(user, chat)
        async with session.lock:
            self.manager.touch(session)
            node = self._node(session, ref)
            since = time.monotonic()
            before = session.page.navigations
            tab = session.tab
            center = await self._center(session, node)
            if center is not None:
                await self._click_at(tab, *center)
                await asyncio.sleep(0.1)
            kind = await self._js_on(session, node, SELECT_JS, text)
            extra: list[str] = []
            if kind == "no option":
                raise ToolError(f'No option "{text}" in that list. The snapshot shows its options.')
            if kind != "selected":
                await tab.send(cdp.input_.insert_text(text))
                if submit:
                    await asyncio.sleep(0.1)
                    await self._press(tab, "Enter")
            else:
                extra.append(f'Selected "{text}".')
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
            data = await page.screenshot(tab)
            return [TextContent(text=f"{page.describe(info)}\n{where} {more}"), ImageContent(data=data, mimeType="image/jpeg")]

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
