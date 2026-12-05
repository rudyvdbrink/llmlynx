"""The chat's open page: its state, loading and settling, scrolling, its text
and screenshots. Pages are scrolled one viewport at a time like a person
would (a wheel event at the pointer), with a pause at each step, so content
that loads on scroll appears. Ported from the old tools/browser/src/page.ts.
"""

import asyncio
import re
import time
from dataclasses import dataclass, field
from typing import Any

from nodriver import cdp

import redact
from blocked import blocked_reason
from urlcheck import ToolError

NAV_TIMEOUT_S = 20
# After loading and after each scroll step: how long to wait for the network to go quiet
SETTLE_S = 4.0
STEP_SETTLE_S = 1.5
STEP_PAUSE_S = 0.4
IDLE_S = 0.5
# browser_read scrolls through at most this many viewports
MAX_READ_STEPS = 15
MAX_LINKS = 40

# Content types a browser shows as a page. Anything else would be a download or a file viewer.
PAGE_TYPES = re.compile(r"^(text/html|application/xhtml\+xml|text/plain|application/xml|text/xml)\b", re.IGNORECASE)


@dataclass
class TabState:
    """What the tab's events tell: requests in flight, the main document's response, loads and dialogs."""

    main_frame: str | None = None
    inflight: set[str] = field(default_factory=set)
    last_activity: float = field(default_factory=time.monotonic)
    document: dict[str, Any] | None = None  # the last main-frame document response: status, mime, url
    loaded: asyncio.Event = field(default_factory=asyncio.Event)
    navigations: int = 0
    dialogs: list[str] = field(default_factory=list)
    # Requests in flight that send a large or a file body, as an upload does: request id -> when it started
    sending: dict[str, float] = field(default_factory=dict)


# Chrome leaves out a request's body when it holds a file or is large; a body this large counts as an upload too
UPLOAD_BODY_CHARS = 64 * 1024


def is_upload(request: Any) -> bool:
    """Whether a request sends what an upload sends: a body Chrome left out, or a large one."""
    if str(getattr(request, "method", "")).upper() not in ("POST", "PUT", "PATCH") or not getattr(request, "has_post_data", False):
        return False
    body = getattr(request, "post_data", None)
    return body is None or len(body) >= UPLOAD_BODY_CHARS


async def attach(tab: Any, state: TabState) -> None:
    """Turns the tab's events on and keeps `state` up to date from them."""
    tree = await tab.send(cdp.page.get_frame_tree())
    state.main_frame = str(tree.frame.id_)

    def on_request(event: cdp.network.RequestWillBeSent, _tab: Any = None) -> None:
        state.inflight.add(str(event.request_id))
        state.last_activity = time.monotonic()
        if is_upload(event.request):
            state.sending[str(event.request_id)] = time.monotonic()

    def on_response(event: cdp.network.ResponseReceived, _tab: Any = None) -> None:
        if event.type_ == cdp.network.ResourceType.DOCUMENT and str(event.frame_id) == state.main_frame:
            state.document = {"status": event.response.status, "mime": (event.response.mime_type or "").lower(), "url": event.response.url}

    def on_done(event: Any, _tab: Any = None) -> None:
        state.inflight.discard(str(event.request_id))
        state.sending.pop(str(event.request_id), None)
        state.last_activity = time.monotonic()

    def on_load(event: cdp.page.LoadEventFired, _tab: Any = None) -> None:
        state.loaded.set()

    def on_navigated(event: cdp.page.FrameNavigated, _tab: Any = None) -> None:
        if event.frame.parent_id is None:
            state.main_frame = str(event.frame.id_)
            state.navigations += 1
            state.inflight.clear()
            state.sending.clear()

    def on_dialog(event: cdp.page.JavascriptDialogOpening, _tab: Any = None) -> None:
        # Cut short when it is told, once the user's secrets are out of it (see redact.py)
        state.dialogs.append(f"{event.type_}: {event.message}"[:5000])
        # Leave-page prompts are accepted; alerts, confirms and prompts are dismissed
        asyncio.create_task(tab.send(cdp.page.handle_java_script_dialog(accept=event.type_ == "beforeunload")))

    tab.add_handler(cdp.network.RequestWillBeSent, on_request)
    tab.add_handler(cdp.network.ResponseReceived, on_response)
    tab.add_handler(cdp.network.LoadingFinished, on_done)
    tab.add_handler(cdp.network.LoadingFailed, on_done)
    tab.add_handler(cdp.page.LoadEventFired, on_load)
    tab.add_handler(cdp.page.FrameNavigated, on_navigated)
    tab.add_handler(cdp.page.JavascriptDialogOpening, on_dialog)
    await tab.send(cdp.network.enable())
    await tab.send(cdp.page.enable())


async def evaluate(tab: Any, expression: str, default: Any = None) -> Any:
    """The value of `expression` in the page, by value; `default` when it throws."""
    try:
        remote, errors = await tab.send(cdp.runtime.evaluate(expression=expression, return_by_value=True, await_promise=True))
    except Exception:  # noqa: BLE001
        return default
    if errors is not None:
        return default
    return remote.value if remote is not None and remote.value is not None else default


async def settle(state: TabState, max_s: float) -> None:
    """Waits until no request has been in flight for IDLE_S, or `max_s` at most."""
    deadline = time.monotonic() + max_s
    while time.monotonic() < deadline:
        if not state.inflight and time.monotonic() - state.last_activity >= IDLE_S:
            return
        await asyncio.sleep(0.1)


async def wait_for_load(tab: Any, state: TabState, timeout: float = NAV_TIMEOUT_S) -> None:
    try:
        await asyncio.wait_for(state.loaded.wait(), timeout)
    except TimeoutError:
        ready = await evaluate(tab, "document.readyState", "")
        if ready not in ("interactive", "complete"):
            raise ToolError(f"The page did not load within {int(timeout)} seconds.") from None


async def wait_for_navigation(tab: Any, state: TabState, before: int, timeout: float = 15, grace: float = 1.0) -> bool:
    """Waits for a navigation that started after `before` navigations to commit and its document to be ready.

    Gives up quietly after `grace` seconds when no navigation starts (the action did not leave the page), and
    after `timeout` when the new page is not ready. Returns True when a navigation happened.
    """
    started = time.monotonic()
    while state.navigations == before:
        if time.monotonic() - started > grace:
            return False
        await asyncio.sleep(0.05)
    deadline = started + timeout
    while time.monotonic() < deadline:
        if await evaluate(tab, "document.readyState", "") in ("interactive", "complete"):
            return True
        await asyncio.sleep(0.1)
    return True


def error_text(code: str) -> str:
    code = code.replace("net::", "")
    return f"The page could not be loaded ({code})."


async def navigate(tab: Any, state: TabState, url: str) -> None:
    """Loads `url` in the tab and waits for it to load and settle. Throws a ToolError meant for the model."""
    state.loaded.clear()
    state.document = None
    try:
        _frame, _loader, error, _ = await tab.send(cdp.page.navigate(url))
    except Exception as err:  # noqa: BLE001
        raise ToolError(f"The page could not be loaded ({type(err).__name__}).") from None
    if error:
        raise ToolError(error_text(str(error)))
    await wait_for_load(tab, state)
    await settle(state, SETTLE_S)


@dataclass
class PageInfo:
    url: str
    title: str
    status: int | None


async def info(tab: Any, state: TabState) -> PageInfo:
    url = await evaluate(tab, "location.href", "") or ""
    title = await evaluate(tab, "document.title", "") or ""
    status = state.document["status"] if state.document else None
    return PageInfo(url=url, title=title, status=status)


def describe(page: PageInfo) -> str:
    lines = [f"Title: {page.title or '(none)'}", f"URL: {page.url}"]
    if page.status and page.status >= 400:
        lines.append(f"The site answered with status {page.status}.")
    return "\n".join(lines)


def check_page_type(state: TabState) -> None:
    """A ToolError when what loaded is not a web page but an image or another file."""
    mime = state.document["mime"] if state.document else ""
    if mime and not PAGE_TYPES.match(mime):
        if mime.startswith("image/"):
            raise ToolError(
                f"This URL is an image ({mime}), not a web page. To look at it or show it to the user, download it with web_fetch."
            )
        raise ToolError(f"This URL is not a web page ({mime}). Use web_read for PDFs and text files, or web_fetch to download it.")


async def blocked(tab: Any, state: TabState, page: PageInfo, markup: bool = True) -> str | None:
    """One line when the page is a challenge, a 403 or empty; None for a normal page. `markup`: also judge by its HTML."""
    text = await evaluate(tab, "document.body ? document.body.innerText.slice(0, 3000) : ''", "") or ""
    html = await evaluate(tab, "document.documentElement ? document.documentElement.outerHTML.slice(0, 20000) : ''", "") or ""
    return blocked_reason(page.status, page.title, text, html if markup else ("x" if html.strip() else ""))


SCROLL_JS = """(() => {
  const doc = document.scrollingElement || document.documentElement;
  let main = doc.scrollHeight > window.innerHeight + 4 ? doc : null;
  if (!main) {
    let largest = 0;
    for (const el of document.querySelectorAll("body *")) {
      if (el.scrollHeight <= el.clientHeight + 4 || el.clientHeight < 200) continue;
      if (!/(auto|scroll)/.test(getComputedStyle(el).overflowY)) continue;
      const area = el.clientHeight * el.clientWidth;
      if (area > largest) { largest = area; main = el; }
    }
  }
  const width = window.innerWidth, viewport = window.innerHeight;
  if (!main) return { top: 0, section: 1, sections: 1, atEnd: true, width, height: viewport, viewport };
  const height = main === doc ? window.innerHeight : main.clientHeight;
  return {
    top: main.scrollTop,
    section: Math.floor(main.scrollTop / height + 0.01) + 1,
    sections: Math.ceil(main.scrollHeight / height - 0.01),
    atEnd: main.scrollTop + height >= main.scrollHeight - 4,
    width, height, viewport,
    pageTop: window.scrollY,
  };
})()"""


async def read_scroll(tab: Any) -> dict[str, Any]:
    """Where the page is scrolled to: the window, or the largest element that scrolls."""
    state = await evaluate(tab, SCROLL_JS, None)
    if not isinstance(state, dict):
        return {"top": 0, "section": 1, "sections": 1, "atEnd": True, "width": 1280, "height": 800, "viewport": 800, "pageTop": 0}
    return state


async def scroll_step(tab: Any, state: TabState, direction: str = "down") -> None:
    """Scrolls one viewport like a user would: a wheel event where the pointer is."""
    scroll = await read_scroll(tab)
    x, y = scroll["width"] / 2, scroll["viewport"] / 2
    delta = scroll["height"] if direction == "down" else -scroll["height"]
    await tab.send(cdp.input_.dispatch_mouse_event("mouseMoved", x=x, y=y))
    await tab.send(cdp.input_.dispatch_mouse_event("mouseWheel", x=x, y=y, delta_x=0, delta_y=delta))
    await asyncio.sleep(STEP_PAUSE_S)
    await settle(state, STEP_SETTLE_S)


async def scroll_to_end(tab: Any, state: TabState, max_steps: int = MAX_READ_STEPS) -> dict[str, Any]:
    scroll = await read_scroll(tab)
    for _ in range(max_steps):
        if scroll["atEnd"]:
            break
        await scroll_step(tab, state, "down")
        after = await read_scroll(tab)
        if after["top"] == scroll["top"]:
            break  # the page did not scroll
        scroll = after
    return scroll


TEXT_JS = """((maxLinks) => {
  const body = document.body;
  if (!body) return { text: "", links: [] };
  const main = document.querySelector("main, article, [role=main]");
  const root = main && main.innerText.length > body.innerText.length * 0.3 ? main : body;
  const seen = new Set();
  const found = [];
  for (const a of root.querySelectorAll("a[href]")) {
    const href = a.href;
    const label = a.innerText.replace(/\\s+/g, " ").trim().slice(0, 2000);
    if (!label || !/^https?:/.test(href) || seen.has(href)) continue;
    seen.add(href);
    found.push({ text: label, href });
    if (found.length >= maxLinks) break;
  }
  return { text: root.innerText.replace(/\\n{3,}/g, "\\n\\n").trim(), links: found };
})(%d)"""


async def page_text(tab: Any) -> str:
    """The page's text as it shows, with its links after it, without the user's secrets (before it is paged)."""
    result = await evaluate(tab, TEXT_JS % MAX_LINKS, None)
    if not isinstance(result, dict):
        return ""
    text = str(result.get("text") or "")
    links = [link for link in result.get("links") or [] if isinstance(link, dict)]
    if links:
        text += "\n\nLinks:\n" + "\n".join(f"- [{redact.cut(str(link.get('text')), 80)}]({link.get('href')})" for link in links)
    return redact.text(text)


def paged(full: str, start: int, max_chars: int) -> str:
    """The part of `full` from `start`, at most `max_chars`, with a note on what is left."""
    part = full[start : start + max_chars]
    rest = len(full) - (start + len(part))
    if start >= len(full) and full:
        return f"The page has {len(full)} characters; start={start} is past the end."
    note = ""
    if rest > 0:
        note = f"\n\n[Characters {start} to {start + len(part)} of {len(full)}. Call again with start={start + len(part)} for more.]"
    return part + note


async def screenshot(tab: Any) -> str:
    """The viewport as JPEG, base64."""
    return await tab.send(cdp.page.capture_screenshot(format_="jpeg", quality=70))


async def viewport(tab: Any) -> tuple[float, float]:
    size = await evaluate(tab, "({ w: window.innerWidth, h: window.innerHeight })", None)
    if isinstance(size, dict):
        return float(size.get("w") or 1280), float(size.get("h") or 800)
    return 1280.0, 800.0


def _find_iframe(node: Any, pattern: str) -> Any:
    """The first IFRAME node under `node` (shadow roots included) whose src holds `pattern`."""
    if node.node_name == "IFRAME":
        attrs = node.attributes or []
        src = next((attrs[i + 1] for i in range(0, len(attrs) - 1, 2) if attrs[i].lower() == "src"), "")
        if pattern in src:
            return node
    for group in (node.children or [], node.shadow_roots or [], [node.content_document] if node.content_document else []):
        for child in group:
            found = _find_iframe(child, pattern)
            if found is not None:
                return found
    return None


async def turnstile_checkbox(tab: Any) -> tuple[float, float] | None:
    """Where Cloudflare's Turnstile checkbox is on the page, or None: 28 px in from the left middle of its frame."""
    try:
        root = await tab.send(cdp.dom.get_document(depth=-1, pierce=True))
        frame = _find_iframe(root, "challenges.cloudflare.com")
        if frame is None:
            return None
        box = await tab.send(cdp.dom.get_box_model(backend_node_id=frame.backend_node_id))
    except Exception:  # noqa: BLE001
        return None
    q = list(box.content)
    if len(q) < 8:
        return None
    left_x, left_y = (q[0] + q[6]) / 2, (q[1] + q[7]) / 2
    dx, dy = q[2] - q[0], q[3] - q[1]
    length = (dx * dx + dy * dy) ** 0.5 or 1.0
    return left_x + 28 * dx / length, left_y + 28 * dy / length
