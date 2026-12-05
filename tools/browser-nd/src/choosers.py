"""The file choices a session's page asks for, wherever they come from.

A page asks for files by opening a file choice: a click on a file field, or on
a button whose script clicks a hidden one, which may be in a shadow root or
not on the page at all; in the page itself, or in an iframe of any depth.
Chrome is told not to show its own dialog, which no snapshot or screenshot
shows and nothing could answer, but to report the choice
(Page.setInterceptFileChooserDialog). Each target needs that on its own: a
cross-site iframe has a renderer and a DevTools target of its own, and only a
session of that target hears of its choices. So the watcher keeps a
connection of its own to the session's Chrome, with a session on the tab and,
by auto-attach, on every cross-site iframe in it, nested and later ones
included. New targets do not wait for that (waitForDebuggerOnStart): Chrome
then also holds the page's workers, which the filter leaves unattached, so
they never start (Proton's sign-in hung on its crypto worker). A file choice
needs a click, which comes long after a new iframe is watched. The connection
is apart from nodriver's, whose handlers cannot tell the sessions of events
apart.

The newer pickers (showOpenFilePicker and the like) are turned off in Chrome
(see chrome.py): Chrome reports them without an input, so nothing can answer
them, and sites without them use a file field, as they do for Firefox and
Safari.

A choice is answered with DOM.setFileInputFiles on its input, held as an
object from the moment it was reported, so that an input a script made and
never put on the page stays alive. All of this was checked on Chromium 156;
scripts/uploadcheck.py checks it on every new one.
"""

import asyncio
import itertools
import json
import logging
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

import websockets

from urlcheck import ToolError

log = logging.getLogger("llmlynx-browser.choosers")

COMMAND_TIMEOUT_S = 10
# Only iframes: workers and popups are left alone. Nothing waits for the watcher: see above
AUTO_ATTACH = {"autoAttach": True, "waitForDebuggerOnStart": False, "flatten": True, "filter": [{"type": "iframe"}]}
# What a file input asks for, and what it is called
INFO_JS = """function () {
  const label = this.getAttribute("aria-label") || (this.labels && this.labels[0] && this.labels[0].innerText) || this.title || "";
  return { accept: this.accept || "", multiple: !!this.multiple, directory: !!this.webkitdirectory,
    label: String(label).trim().replace(/\\s+/g, " ").slice(0, 200) };
}"""
GONE = (
    "The page no longer asks for that file: its file field is gone. Nothing was attached. Click the page's button for "
    "attaching files again, or give it to browser_upload."
)
UNANSWERABLE = (
    "The page asked for a file in a way this browser cannot answer. Nothing was attached. Look for another way the page "
    "offers, such as an area to drop files on."
)


class CdpError(Exception):
    pass


@dataclass
class Request:
    """A file choice the page asked for."""

    session: str  # the CDP session of the target whose frame asked
    frame: str
    multiple: bool
    directory: bool = False
    accept: str = ""
    label: str = ""
    object_id: str | None = None  # the input, held
    group: str = ""  # the object group that holds it
    generation: int = 0  # the tab's document it was asked in (Watcher.generation)
    answerable: bool = True
    opened: float = field(default_factory=time.monotonic)

    def describe(self) -> str:
        what = "a folder" if self.directory else "one or more files" if self.multiple else "one file"
        label = f' for "{self.label}"' if self.label else ""
        types = f", of the types {self.accept}" if self.accept else ""
        return f"{what}{label}{types}"


Send = Callable[[str, dict, str | None], Awaitable[dict]]


class Watcher:
    """The file choices of one tab, from the events of its sessions (`handle`), with `send` for CDP commands."""

    def __init__(self, send: Send, close: Callable[[], Awaitable[None]] | None = None):
        self._send = send
        self._close = close
        self.page_session: str | None = None
        self.sessions: set[str] = set()
        self.generation = 0  # main-frame documents of the tab
        self.waiting: Request | None = None
        self.refused = False  # a choice that cannot be answered was asked for since it was last told
        self._asked = asyncio.Event()
        self._groups = itertools.count(1)

    async def start(self, page_session: str) -> None:
        self.page_session = page_session
        self.sessions.add(page_session)
        await self._watch(page_session)

    async def _watch(self, session: str) -> None:
        """Interception of file choices, and auto-attach to the iframes, on one target's session."""
        await self._send("Page.enable", {}, session)
        await self._send("Page.setInterceptFileChooserDialog", {"enabled": True}, session)
        await self._send("Target.setAutoAttach", AUTO_ATTACH, session)

    async def handle(self, message: dict) -> None:
        """One CDP event of the watcher's connection."""
        method = message.get("method")
        params = message.get("params") or {}
        session = message.get("sessionId")
        if method == "Target.attachedToTarget":
            child = str(params.get("sessionId"))
            self.sessions.add(child)
            try:
                await self._watch(child)
            except Exception as err:  # noqa: BLE001
                log.warning("an iframe's file choices cannot be watched: %s", err)
            finally:
                # The iframe waits for this, also when watching it failed
                if params.get("waitingForDebugger"):
                    try:
                        await self._send("Runtime.runIfWaitingForDebugger", {}, child)
                    except Exception:  # noqa: BLE001
                        pass
        elif method == "Target.detachedFromTarget":
            gone = params.get("sessionId")
            self.sessions.discard(gone)
            if self.waiting is not None and self.waiting.session == gone:
                self.forget()
        elif method == "Page.frameNavigated":
            frame = params.get("frame") or {}
            if session == self.page_session and not frame.get("parentId"):
                self.generation += 1
                self.forget()
            elif self.waiting is not None and frame.get("id") == self.waiting.frame:
                self.forget()
        elif method == "Page.fileChooserOpened":
            await self._asked_for(str(session), params)

    async def _asked_for(self, session: str, params: dict) -> None:
        request = Request(
            session=session,
            frame=str(params.get("frameId") or ""),
            multiple=params.get("mode") == "selectMultiple",
            generation=self.generation,
            group=f"llmlynx-upload-{next(self._groups)}",
        )
        backend = params.get("backendNodeId")
        if backend is None:
            request.answerable = False
            self.refused = True
        else:
            try:
                node = await self._send("DOM.resolveNode", {"backendNodeId": backend, "objectGroup": request.group}, session)
                request.object_id = node["object"]["objectId"]
                info = await self._send(
                    "Runtime.callFunctionOn",
                    {"objectId": request.object_id, "functionDeclaration": INFO_JS, "returnByValue": True},
                    session,
                )
                value = (info.get("result") or {}).get("value") or {}
                request.accept = str(value.get("accept") or "")
                request.multiple = request.multiple or bool(value.get("multiple"))
                request.directory = bool(value.get("directory"))
                request.label = str(value.get("label") or "")
            except Exception as err:  # noqa: BLE001
                log.info("the input of a file choice could not be held: %s", err)
                request.answerable = request.object_id is not None
        log.info("the page asks for %s", request.describe())
        self.forget()
        self.waiting = request
        self._asked.set()

    def current(self) -> Request | None:
        """The file choice the page asks for now, if it still does."""
        request = self.waiting
        if request is None or request.generation != self.generation or request.session not in self.sessions:
            return None
        return request

    def forget(self) -> None:
        """Lets go of the file choice asked for, if any."""
        request, self.waiting = self.waiting, None
        self._asked.clear()
        if request is not None and request.object_id is not None:
            task = asyncio.ensure_future(self._release(request))
            task.add_done_callback(lambda t: t.exception() if not t.cancelled() else None)

    async def _release(self, request: Request) -> None:
        try:
            await self._send("Runtime.releaseObjectGroup", {"objectGroup": request.group}, request.session)
        except Exception:  # noqa: BLE001
            pass

    async def wait(self, timeout: float) -> Request | None:
        """The next file choice the page asks for, within `timeout` seconds."""
        try:
            await asyncio.wait_for(self._asked.wait(), timeout)
        except TimeoutError:
            return None
        return self.current()

    async def fill(self, request: Request, paths: list[str]) -> None:
        """Gives the files at `paths` to the file choice `request`: one folder, for a page that asks for a folder."""
        if not request.answerable or request.object_id is None:
            self.forget()
            raise ToolError(UNANSWERABLE)
        if not request.multiple and len(paths) > 1:
            raise ToolError(
                f"The page's file choice takes one file, and {len(paths)} were given. Nothing was attached. Give it one "
                "file, and attach the others one at a time."
            )
        try:
            await self._send("DOM.setFileInputFiles", {"files": paths, "objectId": request.object_id}, request.session)
        except Exception:  # noqa: BLE001
            raise ToolError(GONE) from None
        finally:
            if self.waiting is request:
                self.forget()

    def take_refused(self) -> bool:
        """Whether the page asked for a file in a way that cannot be answered, since this was last asked."""
        refused, self.refused = self.refused, False
        return refused

    async def close(self) -> None:
        if self._close is not None:
            await self._close()


class Wire:
    """A CDP connection of flat sessions: commands by session id, and every event to `on_event`."""

    def __init__(self, socket: Any):
        self.socket = socket
        self.pending: dict[int, asyncio.Future] = {}
        self.count = itertools.count(1)
        self.on_event: Callable[[dict], Awaitable[None]] | None = None
        self.tasks: set[asyncio.Task] = set()
        self.listener = asyncio.create_task(self._listen())

    @classmethod
    async def connect(cls, url: str) -> "Wire":
        return cls(await websockets.connect(url, max_size=2**24))

    async def send(self, method: str, params: dict, session: str | None = None) -> dict:
        number = next(self.count)
        message: dict[str, Any] = {"id": number, "method": method, "params": params}
        if session:
            message["sessionId"] = session
        future = asyncio.get_running_loop().create_future()
        self.pending[number] = future
        try:
            await self.socket.send(json.dumps(message))
            reply = await asyncio.wait_for(future, COMMAND_TIMEOUT_S)
        finally:
            self.pending.pop(number, None)
        if "error" in reply:
            raise CdpError(str((reply["error"] or {}).get("message") or reply["error"]))
        return reply.get("result") or {}

    async def _listen(self) -> None:
        try:
            async for raw in self.socket:
                message = json.loads(raw)
                if "id" in message:
                    future = self.pending.get(message["id"])
                    if future is not None and not future.done():
                        future.set_result(message)
                elif self.on_event is not None:
                    # Apart from the listener: handling an event sends commands, whose replies come through here
                    task = asyncio.create_task(self._dispatch(message))
                    self.tasks.add(task)
                    task.add_done_callback(self.tasks.discard)
        except Exception as err:  # noqa: BLE001
            log.info("the file choice connection closed: %s", type(err).__name__)
        finally:
            for future in self.pending.values():
                if not future.done():
                    future.set_exception(ConnectionError("the connection closed"))

    async def _dispatch(self, message: dict) -> None:
        try:
            await self.on_event(message)  # type: ignore[misc]
        except Exception:  # noqa: BLE001
            log.exception("a file choice event failed: %s", message.get("method"))

    async def close(self) -> None:
        self.listener.cancel()
        try:
            await self.socket.close()
        except Exception:  # noqa: BLE001
            pass


async def watch(websocket_url: str, target_id: str) -> Watcher:
    """A watcher of the file choices of the tab `target_id`, on a connection of its own to its Chrome."""
    wire = await Wire.connect(websocket_url)
    watcher = Watcher(wire.send, wire.close)
    wire.on_event = watcher.handle
    try:
        attached = await wire.send("Target.attachToTarget", {"targetId": target_id, "flatten": True})
        await watcher.start(str(attached["sessionId"]))
    except Exception:
        await wire.close()
        raise
    return watcher
