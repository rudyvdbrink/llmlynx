import pytest
from nodriver import cdp
from nodriver.cdp.accessibility import AXNode, AXNodeId, AXProperty, AXPropertyName, AXValue, AXValueType

import snapshot
from cdpfake import FakeConn, box_model, document, target
from frames import FrameInfo, Frames
from snapshot import DomIndex, Frame, Ref, build, capture


def ax(node_id, role, name="", children=(), backend=None, props=None, ignored=False, value=None):
    return AXNode(
        node_id=AXNodeId(str(node_id)),
        ignored=ignored,
        role=AXValue(type_=AXValueType.ROLE, value=role),
        name=AXValue(type_=AXValueType.COMPUTED_STRING, value=name) if name else None,
        value=AXValue(type_=AXValueType.STRING, value=value) if value is not None else None,
        properties=[AXProperty(name=AXPropertyName(k), value=AXValue(type_=AXValueType.STRING, value=v)) for k, v in (props or {}).items()],
        child_ids=[AXNodeId(str(c)) for c in children],
        backend_dom_node_id=cdp.dom.BackendNodeId(backend) if backend is not None else None,
    )


def tree():
    return [
        ax(1, "RootWebArea", "Shop", children=[2, 3, 4, 5, 6, 7, 8, 9, 12, 14]),
        ax(2, "heading", "Dogs", children=[20], backend=20, props={"level": 1}),
        ax(20, "StaticText", "Dogs", backend=21),
        ax(3, "link", "Home", children=[30], backend=30, props={"url": "https://shop.example/"}),
        ax(30, "StaticText", "Home", backend=31),
        ax(4, "button", "Buy now", backend=40),
        ax(5, "textbox", "Search", backend=50, value="dogs"),
        ax(6, "textbox", "Password", backend=60, value="secret"),
        ax(7, "checkbox", "Remember me", backend=70, props={"checked": "true"}),
        ax(8, "image", "A brown dog", backend=80),
        ax(9, "generic", "", children=[10], ignored=True),
        ax(10, "StaticText", "Welcome to the shop.", backend=100),
        ax(12, "navigation", "Main", children=[13]),
        ax(13, "generic", "Menu", backend=130, props={"focusable": "true"}),
        ax(14, "list", "", children=[15]),
        ax(15, "listitem", "", children=[16]),
        ax(16, "StaticText", "First item", backend=160),
    ]


def test_outline_with_refs():
    dom = DomIndex(src={80: "https://cdn.example/dog.jpg"}, attrs={60: {"type": "password"}})
    snap = build(tree(), dom, page_url="https://shop.example/dogs", max_chars=10_000)
    lines = snap.text.splitlines()
    assert lines[0] == 'heading "Dogs" [h1]'
    assert 'link "Home" [e1] -> https://shop.example/' in lines
    assert 'button "Buy now" [e2]' in lines
    assert 'textbox "Search" [e3] value="dogs"' in lines
    assert 'textbox "Password" [e4] value="***"' in lines
    assert 'checkbox "Remember me" [e5] (checked)' in lines
    assert 'img "A brown dog" src=https://cdn.example/dog.jpg' in lines
    assert "Welcome to the shop." in lines
    assert 'navigation "Main"' in lines
    assert '  clickable "Menu" [e6]' in lines
    assert "  - First item" in lines
    # The text of a link or heading is not repeated under it
    assert lines.count("Dogs") == 0 and "Home" not in [line.strip() for line in lines]
    assert snap.refs == {"e1": Ref(30), "e2": Ref(40), "e3": Ref(50), "e4": Ref(60), "e5": Ref(70), "e6": Ref(130)}
    assert snap.images == 1


def test_image_source_from_attribute_and_relative_urls():
    dom = DomIndex(attrs={80: {"src": "/img/dog.jpg"}})
    snap = build(tree(), dom, page_url="https://shop.example/dogs", max_chars=10_000)
    assert 'img "A brown dog" src=https://shop.example/img/dog.jpg' in snap.text


def test_data_urls_are_left_out():
    dom = DomIndex(src={80: "data:image/png;base64,AAAA"})
    snap = build(tree(), dom, page_url="https://shop.example/", max_chars=10_000)
    assert 'img "A brown dog"\n' in snap.text + "\n" and "data:" not in snap.text


def test_cut_off():
    snap = build(tree(), DomIndex(), page_url="https://shop.example/", max_chars=60)
    assert snap.cut and "cut off at 60 characters" in snap.text
    assert len(snap.refs) < 6


def test_visible_filter_keeps_only_boxes_in_range():
    dom = DomIndex(bounds={20: (0, 10, 100, 20), 40: (0, 2000, 100, 20), 100: (0, 2010, 300, 20)})
    snap = build(tree(), dom, page_url="https://shop.example/", max_chars=10_000, visible=(1900, 2800))
    assert 'button "Buy now" [e1]' in snap.text
    assert "Welcome to the shop." in snap.text
    assert "heading" not in snap.text and "link" not in snap.text


def test_empty_page():
    snap = build([ax(1, "RootWebArea", "")], DomIndex(), page_url="about:blank", max_chars=1000)
    assert "nothing yet" in snap.text and snap.refs == {}


# --- iframes


def page_with_frames():
    """A page with a login iframe (holding a nested iframe) and an empty iframe, and their documents."""
    page = [
        ax(1, "RootWebArea", "Shop", children=[2, 3, 4, 5]),
        ax(2, "textbox", "Search", backend=10),
        ax(3, "Iframe", "Login", backend=20),
        ax(4, "Iframe", "Ad", backend=30),
        ax(5, "button", "Buy", backend=40),
    ]
    nested = Frame(
        nodes=[ax(1, "RootWebArea", "", children=[2]), ax(2, "button", "Send code", backend=5)],
        dom=DomIndex(bounds={5: (0, 0, 80, 20)}),
        id="F-code",
        offset_y=650,
    )
    login = Frame(
        nodes=[
            ax(1, "RootWebArea", "Login", children=[2, 3, 4, 5, 6]),
            ax(2, "heading", "Sign in", children=[7], backend=2, props={"level": 2}),
            ax(7, "StaticText", "Sign in", backend=3),
            ax(3, "textbox", "Email", backend=10, value="ann@example.com"),
            ax(4, "textbox", "Password", backend=11, value="secret"),
            ax(5, "image", "Logo", backend=12),
            ax(6, "Iframe", "Code", backend=13),
        ],
        dom=DomIndex(
            attrs={11: {"type": "password"}, 12: {"src": "logo.png"}},
            bounds={2: (0, 0, 300, 30), 10: (0, 40, 200, 20), 11: (0, 70, 200, 20), 12: (0, 100, 20, 20), 13: (0, 130, 300, 60)},
        ),
        id="F-login",
        url="https://auth.example/login/",
        offset_y=500,
        children={13: nested},
    )
    empty = Frame(nodes=[ax(1, "RootWebArea", "")], dom=DomIndex(), id="F-ad")
    dom = DomIndex(bounds={10: (0, 0, 200, 20), 20: (0, 500, 400, 300), 30: (0, 820, 300, 250), 40: (0, 1100, 80, 20)})
    return page, dom, {20: login, 30: empty}


def test_iframe_content_nests_under_its_iframe_with_frame_aware_refs():
    page, dom, frames = page_with_frames()
    snap = build(page, dom, page_url="https://shop.example/", max_chars=10_000, frames=frames)
    assert snap.text.splitlines() == [
        'textbox "Search" [e1]',
        'iframe "Login"',
        '  heading "Sign in" [h2]',
        '  textbox "Email" [e2] value="ann@example.com"',
        '  textbox "Password" [e3] value="***"',
        '  img "Logo" src=https://auth.example/login/logo.png',
        '  iframe "Code"',
        '    button "Send code" [e4]',
        'button "Buy" [e5]',
    ]
    # Backend ids repeat across frames: each ref keeps its frame
    assert snap.refs == {"e1": Ref(10), "e2": Ref(10, "F-login"), "e3": Ref(11, "F-login"), "e4": Ref(5, "F-code"), "e5": Ref(40)}


def test_a_page_without_frames_is_unchanged():
    page, dom, _ = page_with_frames()
    assert build(page, dom, page_url="https://shop.example/", max_chars=10_000).text.splitlines() == ['textbox "Search" [e1]', 'button "Buy" [e2]']


def test_visible_filter_places_iframe_content_by_its_offset():
    page, dom, frames = page_with_frames()
    snap = build(page, dom, page_url="https://shop.example/", max_chars=10_000, frames=frames, visible=(560, 700))
    lines = snap.text.splitlines()
    assert 'iframe "Login"' in lines and '  textbox "Password" [e1] value="***"' in lines
    assert all("Email" not in line and "Search" not in line and "Buy" not in line for line in lines)
    assert '    button "Send code" [e2]' in lines


def test_visible_filter_leaves_out_what_an_iframe_scrolled_away():
    page, dom, frames = page_with_frames()
    frames[20].clip = (560, 800)  # the iframe shows its document from Password down
    snap = build(page, dom, page_url="https://shop.example/", max_chars=10_000, frames=frames, visible=(0, 900))
    assert "Email" not in snap.text and 'textbox "Password" [e2]' in snap.text


def test_cut_off_counts_iframe_content():
    page, dom, frames = page_with_frames()
    snap = build(page, dom, page_url="https://shop.example/", max_chars=110, frames=frames)
    assert snap.cut and "Buy" not in snap.text and "cut off at 110 characters" in snap.text


def test_dom_index_of_a_frame():
    strings = []
    docs = [
        document(strings, "F-main", "https://shop.example/", [(5, {"type": "text"}, (0, 0, 10, 10))]),
        document(strings, "F-login", "https://auth.example/", [(5, {"type": "password"}, (1, 2, 3, 4))], scroll_y=40, values=[(5, "pw")]),
    ]
    main = DomIndex.from_snapshot(docs, strings)
    login = DomIndex.from_snapshot(docs, strings, frame="F-login")
    assert main.attrs[5] == {"type": "text"} and main.url == "https://shop.example/"
    assert login.attrs[5] == {"type": "password"} and login.value[5] == "pw" and login.bounds[5] == (1, 2, 3, 4)
    assert login.scroll_y == 40 and login.url == "https://auth.example/"
    assert DomIndex.from_snapshot(docs, strings, frame="F-gone").bounds == {}


def fake_page(log, cross_attached=True):
    """A tab whose page holds a same-site iframe, a cross-site one, a 1 px one and a hidden one; and the cross-site connection."""
    strings = []
    main_docs = [
        document(strings, "F-main", "https://shop.example/", [(10, {}, (0, 0, 200, 20)), (20, {}, (0, 100, 400, 300)), (30, {}, (0, 450, 400, 300)), (40, {}, (0, 800, 1, 1)), (50, {}, None)]),
        document(strings, "F-same", "https://shop.example/login", [(7, {"type": "text"}, (0, 10, 200, 20)), (8, {"type": "password"}, (0, 40, 200, 20))], values=[(8, "pw")]),
    ]
    page = [
        ax(1, "RootWebArea", "Shop", children=[2, 3, 4, 5, 6]),
        ax(2, "textbox", "Search", backend=10),
        ax(3, "Iframe", "Login", backend=20),
        ax(4, "Iframe", "Payment", backend=30),
        ax(5, "Iframe", "Pixel", backend=40),
        ax(6, "Iframe", "Hidden", backend=50, ignored=True),
    ]
    same = [ax(1, "RootWebArea", "", children=[2, 3]), ax(2, "textbox", "Email", backend=7), ax(3, "textbox", "Password", backend=8)]
    cross_strings = []
    cross_docs = [document(cross_strings, "F-cross", "https://pay.example/", [(7, {}, (0, 0, 200, 20)), (9, {}, (0, 30, 80, 20))], scroll_y=10)]
    cross = [ax(1, "RootWebArea", "", children=[2, 3]), ax(2, "textbox", "Card number", backend=7), ax(3, "button", "Pay", backend=9)]
    frames_of = {20: "F-same", 30: "F-cross", 40: "F-pixel"}

    tab = FakeConn("tab", {
        "Accessibility.getFullAXTree": lambda p: same if p.get("frameId") == "F-same" else page,
        "DOMSnapshot.captureSnapshot": (main_docs, strings),
        "DOM.describeNode": lambda p: cdp.dom.Node(node_id=0, backend_node_id=p["backendNodeId"], node_type=1, node_name="IFRAME", local_name="iframe", node_value="", frame_id=cdp.page.FrameId(frames_of[p["backendNodeId"]])),
        "Target.getTargets": [target("F-cross", attached=cross_attached), target("F-pixel")],
        "DOM.getBoxModel": lambda p: {20: box_model(0, 100, 400, 300, inset=5), 30: box_model(0, 450, 400, 300, inset=5)}[p["backendNodeId"]],
    }, log)
    made = []

    def connect(info):
        conn = FakeConn(f"conn:{info.target_id}", {"Accessibility.getFullAXTree": cross, "DOMSnapshot.captureSnapshot": (cross_docs, cross_strings)}, log)
        made.append(conn)
        return conn

    return tab, connect, made


@pytest.mark.asyncio
async def test_capture_reads_same_site_and_cross_site_iframes():
    log = []
    tab, connect, made = fake_page(log)
    frames = Frames(tab, connect)
    snap = await capture(tab, page_url="https://shop.example/", max_chars=10_000, frames=frames)
    assert snap.text.splitlines() == [
        'textbox "Search" [e1]',
        'iframe "Login"',
        '  textbox "Email" [e2]',
        '  textbox "Password" [e3] value="***"',
        'iframe "Payment"',
        '  textbox "Card number" [e4]',
        '  button "Pay" [e5]',
    ]
    assert snap.refs["e3"] == Ref(8, "F-same") and snap.refs["e4"] == Ref(7, "F-cross")
    assert frames.known == {"F-same": FrameInfo(None, 20, None), "F-cross": FrameInfo(None, 30, "F-cross")}
    # The tracking pixel and the hidden iframe are not even looked at
    described = [params["backendNodeId"] for _, method, params in log if method == "DOM.describeNode"]
    assert described == [20, 30]
    # The cross-site frame is read through its own connection, the same-site one through the tab
    assert ("conn:F-cross", "Accessibility.getFullAXTree", {}) in log
    assert ("tab", "Accessibility.getFullAXTree", {"frameId": "F-same"}) in log

    # A second snapshot keeps the connection
    await capture(tab, page_url="https://shop.example/", max_chars=10_000, frames=frames)
    assert len(made) == 1 and not made[0].closed


@pytest.mark.asyncio
async def test_capture_offsets_iframes_for_the_visible_filter():
    log = []
    tab, connect, _ = fake_page(log)
    snap = await capture(tab, page_url="https://shop.example/", max_chars=10_000, frames=Frames(tab, connect), visible=(470, 600))
    # Payment's content starts at 450 + 5, scrolled by 10: Card number at 445 to 465, Pay at 475 to 495
    assert snap.text.splitlines() == ['iframe "Payment"', '  button "Pay" [e1]']


@pytest.mark.asyncio
async def test_capture_reconnects_to_a_detached_frame():
    log = []
    tab, connect, made = fake_page(log)
    frames = Frames(tab, connect)
    await capture(tab, page_url="https://shop.example/", max_chars=10_000, frames=frames)
    tab.answers["Target.getTargets"] = [target("F-cross", attached=False)]
    snap = await capture(tab, page_url="https://shop.example/", max_chars=10_000, frames=frames)
    assert len(made) == 2 and made[0].closed and not made[1].closed and "Card number" in snap.text


@pytest.mark.asyncio
async def test_a_failing_iframe_is_left_out():
    log = []
    tab, connect, _ = fake_page(log)

    def broken(info):
        return FakeConn("broken", {}, log)

    snap = await capture(tab, page_url="https://shop.example/", max_chars=10_000, frames=Frames(tab, broken))
    assert "Email" in snap.text and "Payment" not in snap.text and "Card number" not in snap.text


@pytest.mark.asyncio
async def test_nesting_stops_at_the_depth_limit(monkeypatch):
    monkeypatch.setattr(snapshot, "MAX_FRAME_DEPTH", 1)
    log = []
    tab, connect, _ = fake_page(log)
    # The login document holds an iframe of its own
    same_ax = tab.answers["Accessibility.getFullAXTree"]
    nested = [ax(1, "RootWebArea", "", children=[2, 3]), ax(2, "textbox", "Email", backend=7), ax(3, "Iframe", "Deeper", backend=8)]
    tab.answers["Accessibility.getFullAXTree"] = lambda p: nested if p.get("frameId") == "F-same" else same_ax(p)
    await capture(tab, page_url="https://shop.example/", max_chars=10_000, frames=Frames(tab, connect))
    assert [params["backendNodeId"] for _, method, params in log if method == "DOM.describeNode"] == [20, 30]


def test_a_rich_text_editor_is_a_textbox():
    # A contenteditable without a role: Chrome calls it generic, editable and focusable; the nodes inside it are only editable
    nodes = [
        ax(1, "RootWebArea", "", children=[2]),
        ax(2, "generic", "", children=[3, 4], backend=20, value="Sent with Proton Mail", props={"focusable": True, "editable": "richtext"}),
        ax(3, "generic", "", children=[5], backend=30, props={"editable": "richtext"}),
        ax(5, "StaticText", "Sent with", backend=50, props={"editable": "richtext"}),
        ax(4, "link", "Proton Mail", backend=40, props={"editable": "richtext", "url": "https://proton.me/"}),
    ]
    snap = build(nodes, DomIndex(), page_url="https://mail.example/", max_chars=10_000)
    assert snap.text.splitlines() == ['textbox "" [e1]', "  Sent with", '  link "Proton Mail" [e2] -> https://proton.me/']
    assert snap.refs["e1"] == Ref(20)
