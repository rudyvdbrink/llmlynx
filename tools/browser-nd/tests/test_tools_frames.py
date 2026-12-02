"""Refs into iframes: where browser_click and browser_type send their commands, and where they click (see tools.py, frames.py)."""

import asyncio
from dataclasses import dataclass, field
from types import SimpleNamespace
from typing import Any

import pytest
from nodriver import cdp

from cdpfake import FakeConn, box_model
from frames import FrameInfo, Frames
from snapshot import Ref
from tools import SELECT_JS, Tools
from urlcheck import ToolError


@dataclass
class FakeSession:
    tab: Any
    frames: Frames
    refs: dict = field(default_factory=dict)
    user: str = "u1"
    chat: str = "chat"
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    page: Any = field(default_factory=lambda: SimpleNamespace(navigations=0, document={"status": 200}))


class FakeManager:
    def __init__(self, session):
        self.session = session

    def live(self, user, chat):
        return self.session

    def touch(self, session):
        pass


def element_answers(boxes, selected="text"):
    """Answers for a renderer holding the elements of `boxes` (backend id -> box model)."""
    return {
        "DOM.scrollIntoViewIfNeeded": None,
        "DOM.getBoxModel": lambda p: boxes[p["backendNodeId"]],
        "DOM.resolveNode": lambda p: SimpleNamespace(object_id=cdp.runtime.RemoteObjectId(f"obj-{int(p['backendNodeId'])}")),
        "Runtime.callFunctionOn": (SimpleNamespace(value=selected), None),
    }


def setup():
    """A page with a cross-site iframe (owner 30) holding a same-site iframe (owner 3) and a cross-site one (owner 4)."""
    log = []
    tab = FakeConn("tab", {
        **element_answers({30: box_model(100, 400, 500, 300, inset=10), 7: box_model(10, 20, 100, 20)}),
        "Runtime.evaluate": (SimpleNamespace(value={"w": 1280, "h": 900}), None),
        "Input.dispatchMouseEvent": None,
        "Input.insertText": None,
        "Input.dispatchKeyEvent": None,
    }, log)
    cross = FakeConn("cross", element_answers({7: box_model(20, 30, 100, 20), 3: box_model(0, 100, 200, 50), 4: box_model(0, 200, 200, 50), 9: box_model(5, 105, 50, 20)}), log)
    inner = FakeConn("inner", element_answers({2: box_model(10, 10, 60, 20)}), log)
    frames = Frames(tab, connect=lambda info: {"F-cross": cross, "F-inner": inner}[info])
    frames.connect("F-cross", "F-cross")
    frames.connect("F-inner", "F-inner")
    frames.known = {
        "F-cross": FrameInfo(parent=None, owner=30, target="F-cross"),
        "F-local": FrameInfo(parent="F-cross", owner=3, target="F-cross"),
        "F-inner": FrameInfo(parent="F-cross", owner=4, target="F-inner"),
    }
    session = FakeSession(tab, frames)
    return Tools(FakeManager(session)), session, log


def clicks(log):
    return [(p["x"], p["y"]) for name, method, p in log if method == "Input.dispatchMouseEvent" and p["type"] == "mousePressed"]


@pytest.mark.asyncio
async def test_click_in_the_main_frame_is_unchanged():
    t, session, log = setup()
    await t._click_node(session, Ref(7))
    assert {name for name, *_ in log} == {"tab"}
    assert clicks(log) == [(60, 30)]


@pytest.mark.asyncio
async def test_click_in_a_cross_site_frame_adds_its_iframe_offset():
    t, session, log = setup()
    await t._click_node(session, Ref(7, "F-cross"))
    # The node's box comes from the frame's connection; the iframe's content box from the page
    assert ("cross", "DOM.getBoxModel", {"backendNodeId": 7}) in log
    assert ("tab", "DOM.getBoxModel", {"backendNodeId": 30}) in log
    assert ("tab", "DOM.getBoxModel", {"backendNodeId": 7}) not in log
    # Input goes to the page, at page coordinates: content box (110, 410) + center of the node (70, 40)
    assert clicks(log) == [(180, 450)]
    assert all(name == "tab" for name, method, _ in log if method.startswith("Input."))


@pytest.mark.asyncio
async def test_click_in_a_same_site_frame_inside_a_cross_site_one():
    t, session, log = setup()
    await t._click_node(session, Ref(9, "F-local"))
    # In the cross-site renderer, its boxes are in that renderer's viewport: only the outer iframe's offset is added
    assert ("cross", "DOM.getBoxModel", {"backendNodeId": 9}) in log
    assert clicks(log) == [(110 + 30, 410 + 115)]


@pytest.mark.asyncio
async def test_click_in_nested_cross_site_frames_adds_both_offsets():
    t, session, log = setup()
    await t._click_node(session, Ref(2, "F-inner"))
    assert ("inner", "DOM.getBoxModel", {"backendNodeId": 2}) in log
    assert ("cross", "DOM.getBoxModel", {"backendNodeId": 4}) in log
    assert clicks(log) == [(110 + 0 + 40, 410 + 200 + 20)]


@pytest.mark.asyncio
async def test_click_without_a_box_clicks_by_script_in_the_frame():
    t, session, log = setup()

    def no_box(params):
        raise RuntimeError("Could not compute box model.")

    session.frames._conns["F-cross"].answers["DOM.getBoxModel"] = no_box
    await t._click_node(session, Ref(7, "F-cross"))
    assert clicks(log) == []
    assert ("cross", "DOM.resolveNode", {"backendNodeId": 7}) in log
    assert any(name == "cross" and method == "Runtime.callFunctionOn" and "this.click()" in p["functionDeclaration"] for name, method, p in log)


@pytest.mark.asyncio
async def test_type_into_a_cross_site_frame(monkeypatch):
    t, session, log = setup()
    session.refs = {"e4": Ref(7, "F-cross")}

    async def nothing(*args, **kwargs):
        return []

    monkeypatch.setattr(t, "_after_action", nothing)
    monkeypatch.setattr(t, "_result", nothing)
    await t.type("e4", "s3cret", True, "u1", "chat", 10_000)
    select = [(name, p["objectId"]) for name, method, p in log if method == "Runtime.callFunctionOn" and p["functionDeclaration"] == SELECT_JS]
    assert select == [("cross", "obj-7")]
    # The text and Enter go to the page, which hands them to the focused frame
    assert ("tab", "Input.insertText", {"text": "s3cret"}) in log
    assert [p["key"] for name, method, p in log if method == "Input.dispatchKeyEvent" and name == "tab"] == ["Enter", "Enter"]
    assert clicks(log) == [(180, 450)]


@pytest.mark.asyncio
async def test_a_ref_into_a_frame_that_is_gone():
    t, session, _ = setup()
    with pytest.raises(ToolError, match="no longer on the page"):
        await t._click_node(session, Ref(7, "F-gone"))
    await session.frames.drop("F-cross")
    with pytest.raises(ToolError, match="no longer on the page"):
        await t._click_node(session, Ref(7, "F-cross"))


@pytest.mark.asyncio
async def test_closing_closes_the_frame_connections():
    _, session, _ = setup()
    conns = list(session.frames._conns.values())
    await session.frames.close()
    assert all(conn.closed for conn in conns) and session.frames.known == {}
