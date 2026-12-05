"""Clicks and typing: where browser_click and browser_type aim, in the page and in iframes, and which connection
they send their commands to (see tools.py, frames.py)."""

import asyncio
from dataclasses import dataclass, field
from types import SimpleNamespace
from typing import Any

import pytest
from nodriver import cdp

from cdpfake import FakeConn
from frames import FrameInfo, Frames
from snapshot import Entry, Ref, RefBook
from tools import CENTER_JS, OWNER_JS, POINT_JS, SELECT_JS, TEXT_JS, Tools
from urlcheck import ToolError


@dataclass
class FakeSession:
    tab: Any
    frames: Frames
    book: RefBook = field(default_factory=RefBook)
    shown: dict = field(default_factory=dict)
    texts: list = field(default_factory=list)
    mouse: tuple = (0.0, 0.0)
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


def renderer(points=None, owners=None, names=None, texts=None, covered=()):
    """Answers for a renderer: `points` gives each node's free points in its document (a list, or a list of such
    lists for one aim after another), `owners` each iframe element's content box origin, `names` each node's
    accessible name, `texts` each node's text; the hit test gives no point inside the iframes in `covered`."""
    points, owners, names, texts = points or {}, owners or {}, names or {}, texts or {}

    def backend_of(params):
        return int(str(params["objectId"]).split("-")[1])

    def call(params):
        backend, function = backend_of(params), params["functionDeclaration"]
        args = [a.get("value") for a in params.get("arguments") or []]
        if function == POINT_JS:
            found = points.get(backend)
            if found is None:
                return SimpleNamespace(value={"none": True}), None
            if found and isinstance(found[0], list) and found[0] and isinstance(found[0][0], list):
                found = found.pop(0) if len(found) > 1 else found[0]
            if found == "covered":
                return SimpleNamespace(value={"points": [], "blocker": ["div", "Accept cookies"]}), None
            return SimpleNamespace(value={"points": found, "blocker": None}), None
        if function == OWNER_JS:
            left, top = owners[backend]
            return SimpleNamespace(value=[left, top, backend not in covered]), None
        if function == TEXT_JS:
            return SimpleNamespace(value=texts.get(backend, "")), None
        if function == SELECT_JS:
            return SimpleNamespace(value="text"), None
        return SimpleNamespace(value=None), None

    def partial(params):
        backend = int(params["backendNodeId"])
        name = names.get(backend, "")
        return [SimpleNamespace(backend_dom_node_id=backend, name=SimpleNamespace(value=name))]

    return {
        "DOM.scrollIntoViewIfNeeded": None,
        "DOM.resolveNode": lambda p: SimpleNamespace(object_id=cdp.runtime.RemoteObjectId(f"obj-{int(p['backendNodeId'])}")),
        "Runtime.callFunctionOn": call,
        "Accessibility.getPartialAXTree": partial,
    }


def setup(main=None, cross=None, inner=None, covered=()):
    """A page with a cross-site iframe (owner 30) holding a same-site iframe (owner 3) and a cross-site one (owner 4)."""
    log = []
    tab = FakeConn("tab", {
        **renderer(**(main or {"points": {7: [[60, 30]]}, "names": {7: "Buy"}}), owners={30: (110, 410)}, covered=covered),
        "Runtime.evaluate": (SimpleNamespace(value={"w": 1280, "h": 900}), None),
        "Input.dispatchMouseEvent": None,
        "Input.insertText": None,
        "Input.dispatchKeyEvent": None,
    }, log)
    cross_conn = FakeConn("cross", renderer(**(cross or {"points": {7: [[70, 40]], 9: [[30, 15]]}}), owners={3: (0, 100), 4: (0, 200)}), log)
    inner_conn = FakeConn("inner", renderer(**(inner or {"points": {2: [[40, 20]]}})), log)
    frames = Frames(tab, connect=lambda info: {"F-cross": cross_conn, "F-inner": inner_conn}[info])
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


def calls(log, function):
    return [(name, p["objectId"]) for name, method, p in log if method == "Runtime.callFunctionOn" and p["functionDeclaration"] == function]


@pytest.mark.asyncio
async def test_click_in_the_main_frame():
    t, session, log = setup()
    await t._click_node(session, Ref(7))
    assert {name for name, *_ in log} == {"tab"}
    assert clicks(log) == [(60, 30)]
    # The pointer moves to the spot from where it was, and stays there
    assert session.mouse == (60, 30)


@pytest.mark.asyncio
async def test_click_in_a_cross_site_frame_adds_where_its_iframe_is():
    t, session, log = setup()
    await t._click_node(session, Ref(7, "F-cross"))
    # The node is aimed at in the frame's renderer; its iframe's place comes from the page
    assert ("cross", "obj-7") in calls(log, POINT_JS)
    assert ("tab", "obj-30") in calls(log, OWNER_JS)
    assert ("tab", "obj-7") not in calls(log, POINT_JS)
    # Input goes to the page, at page coordinates: content box (110, 410) + the point in the frame (70, 40)
    assert clicks(log) == [(180, 450)]
    assert all(name == "tab" for name, method, _ in log if method.startswith("Input."))


@pytest.mark.asyncio
async def test_click_in_a_same_site_frame_inside_a_cross_site_one():
    t, session, log = setup()
    await t._click_node(session, Ref(9, "F-local"))
    # A same-site frame's points are in its own viewport too: both iframes' places are added
    assert ("cross", "obj-9") in calls(log, POINT_JS) and ("cross", "obj-3") in calls(log, OWNER_JS)
    assert clicks(log) == [(110 + 0 + 30, 410 + 100 + 15)]


@pytest.mark.asyncio
async def test_click_in_nested_cross_site_frames_adds_both_places():
    t, session, log = setup()
    await t._click_node(session, Ref(2, "F-inner"))
    assert ("inner", "obj-2") in calls(log, POINT_JS) and ("cross", "obj-4") in calls(log, OWNER_JS)
    assert clicks(log) == [(110 + 0 + 40, 410 + 200 + 20)]


@pytest.mark.asyncio
async def test_a_covered_element_is_not_clicked():
    t, session, log = setup(main={"points": {7: "covered"}})
    with pytest.raises(ToolError, match='covered by div "Accept cookies"'):
        await t._click_node(session, Ref(7))
    # It was scrolled to the middle of the view once to get away from a sticky bar, then given up on
    assert calls(log, CENTER_JS) == [("tab", "obj-7")]
    assert clicks(log) == []


@pytest.mark.asyncio
async def test_an_iframe_covered_on_the_page_is_not_clicked_through():
    t, session, log = setup(covered={30})
    with pytest.raises(ToolError, match="not where it can be clicked"):
        await t._click_node(session, Ref(7, "F-cross"))
    assert clicks(log) == []


@pytest.mark.asyncio
async def test_what_the_pointer_brings_up_is_aimed_around():
    # Over the row, the page shows buttons under the first spot: the click goes to the next free spot
    t, session, log = setup(main={"points": {7: [[[60, 30]], [[200, 30]]]}})
    await t._click_node(session, Ref(7))
    assert clicks(log) == [(200, 30)] and session.mouse == (200, 30)


@pytest.mark.asyncio
async def test_click_without_a_box_clicks_by_script_in_the_frame():
    t, session, log = setup(cross={"points": {}})
    await t._click_node(session, Ref(7, "F-cross"))
    assert clicks(log) == []
    assert any(name == "cross" and method == "Runtime.callFunctionOn" and ".click()" in p["functionDeclaration"] for name, method, p in log)


@pytest.mark.asyncio
async def test_type_into_a_cross_site_frame(monkeypatch):
    t, session, log = setup(cross={"points": {7: [[70, 40]]}, "names": {7: "Password"}})
    ref = session.book.issue(Entry(Ref(7, "F-cross"), "textbox", "Password", label='textbox "Password"'))

    async def nothing(*args, **kwargs):
        return []

    monkeypatch.setattr(t, "_after_action", nothing)
    monkeypatch.setattr(t, "_result", nothing)
    await t.type(ref, "s3cret", True, "u1", "chat", 10_000, element="password field")
    assert calls(log, SELECT_JS) == [("cross", "obj-7")]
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
