"""The iframes of a session's page: how to reach each frame of the last
snapshot, and the connections to the out-of-process ones.

A same-site iframe lives in its page's renderer: the tab's own connection
reaches its nodes, and its boxes are already in the page's viewport. A
cross-site iframe is a target of its own (its target id is its frame id),
reached through a nodriver IFrame connection, and its boxes are relative to
its own viewport: the content box of its iframe element is added, for each
such boundary up to the page. Scrolling a node into view scrolls the frames
around it too, cross-site ones included. Backend node ids are only unique
within one renderer, so a ref keeps its frame (see snapshot.Ref).
"""

import logging
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from nodriver import cdp
from nodriver.core.tab import IFrame

from urlcheck import ToolError

log = logging.getLogger("llmlynx-browser.frames")

GONE = "The element is no longer on the page. Take a new snapshot."


@dataclass(frozen=True)
class FrameInfo:
    parent: str | None  # the parent frame's id; None: the page's main frame
    owner: int  # backend node id of its iframe element, in the parent's renderer
    target: str | None  # the target whose renderer holds it; None: the tab's own


class Frames:
    """A session's iframes, as the last snapshot found them, and the connections it opened to cross-site ones."""

    def __init__(self, tab: Any, connect: Callable[[Any], Any] | None = None):
        self.tab = tab
        self.known: dict[str, FrameInfo] = {}
        self._connect = connect or (lambda info: IFrame(target=info, parent=tab))
        self._conns: dict[str, Any] = {}

    async def targets(self) -> dict[str, Any]:
        """The iframe targets now, by id. Connections to targets that are gone or detached are closed."""
        found = {str(t.target_id): t for t in await self.tab.send(cdp.target.get_targets()) if t.type_ == "iframe"}
        for target in list(self._conns):
            if target not in found or not found[target].attached:
                await self.drop(target)
        return found

    def connect(self, target: str, info: Any) -> Any:
        """The connection to an iframe target, opened once and kept."""
        if target not in self._conns:
            self._conns[target] = self._connect(info)
        return self._conns[target]

    def conn(self, target: str | None) -> Any:
        if target is None:
            return self.tab
        conn = self._conns.get(target)
        if conn is None:
            raise ToolError(GONE)
        return conn

    def connection(self, frame: str | None) -> Any:
        """The connection that reaches the nodes of `frame` (None: the page's main frame)."""
        if frame is None:
            return self.tab
        info = self.known.get(frame)
        if info is None:
            raise ToolError(GONE)
        return self.conn(info.target)

    def chain(self, frame: str | None) -> list[tuple[str, FrameInfo]]:
        """The frames from the outermost iframe down to `frame`."""
        out: list[tuple[str, FrameInfo]] = []
        while frame is not None:
            info = self.known.get(frame)
            if info is None:
                raise ToolError(GONE)
            out.append((frame, info))
            frame = info.parent
        return out[::-1]

    def _parent_conn(self, info: FrameInfo) -> Any:
        return self.conn(self.known[info.parent].target if info.parent else None)

    async def offset(self, frame: str | None) -> tuple[float, float]:
        """What to add to a box model from `frame` to get the page's viewport: the content boxes of its cross-site iframes."""
        dx = dy = 0.0
        for frame_id, info in self.chain(frame):
            if info.target != frame_id:
                continue  # in its parent's renderer: its boxes are in its parent's viewport already
            box = await self._parent_conn(info).send(cdp.dom.get_box_model(backend_node_id=cdp.dom.BackendNodeId(info.owner)))
            quad = list(box.content)
            dx, dy = dx + quad[0], dy + quad[1]
        return dx, dy

    async def drop(self, target: str) -> None:
        conn = self._conns.pop(target, None)
        if conn is not None:
            try:
                await conn.aclose()
            except Exception:  # noqa: BLE001
                pass

    async def close(self) -> None:
        for target in list(self._conns):
            await self.drop(target)
        self.known = {}
