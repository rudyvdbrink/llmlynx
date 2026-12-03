import pytest
from nodriver import cdp
from nodriver.cdp.accessibility import AXNode, AXNodeId, AXProperty, AXPropertyName, AXValue, AXValueType

import snapshot
from cdpfake import FakeConn, box_model, document, target
from frames import FrameInfo, Frames
from snapshot import DomIndex, Frame, Ref, RefBook, build, capture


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


# --- elements clickable by script only


def test_dom_index_finds_the_outermost_hands():
    strings = []
    box = (0, 0, 10, 10)
    nodes = [(1, {}, box), (2, {}, box), (3, {}, box), (4, {}, box), (5, {}, None), (6, {}, box), (7, {}, box), (8, {}, box), (9, {}, box)]
    docs = [
        document(
            strings, "F-main", "https://mail.example/", nodes,
            parents=[-1, 0, 1, 2, 1, 4, 1, 2, 6],
            tags=["HTML", "BODY", "DIV", "SPAN", "DIV", "DIV", "LABEL", "#text", "SPAN"],
            cursors={3: "pointer", 4: "pointer", 6: "pointer", 7: "pointer", 8: "pointer", 9: "pointer"},
        )
    ]
    # The row (3), not what it passes its hand on to (4, 8); a hand under an ancestor that is not laid out (6);
    # not a label (7) nor what is in it (9)
    assert DomIndex.from_snapshot(docs, strings).pointer == {3, 6}


def test_dom_index_of_a_page_with_a_hand_over_all_of_it():
    strings = []
    box = (0, 0, 10, 10)
    docs = [
        document(
            strings, "F-main", "https://mail.example/", [(1, {}, box), (2, {}, box), (3, {}, box)],
            parents=[-1, 0, 1], tags=["HTML", "BODY", "DIV"], cursors={2: "pointer", 3: "pointer"},
        )
    ]
    assert DomIndex.from_snapshot(docs, strings).pointer == set()


def mail_list():
    return [
        ax(1, "RootWebArea", "", children=[2, 3, 6, 8, 10, 12]),
        # A conversation row as a region, holding a checkbox and text
        ax(2, "region", "Test email from Jeff", children=[20, 21, 22], backend=20),
        ax(20, "checkbox", "", backend=200),
        ax(21, "StaticText", "Rudy, Jeff", backend=210),
        ax(22, "heading", "Test email from Jeff", children=[23], backend=220, props={"level": 2}),
        ax(23, "StaticText", "Test email from Jeff", backend=230),
        # A plain div row: Chrome leaves it out of the tree
        ax(3, "none", "", children=[30, 31], backend=30, ignored=True),
        ax(30, "StaticText", "Proton", backend=300),
        ax(31, "StaticText", "3:48 PM", backend=310),
        # A box around one button
        ax(6, "generic", "", children=[60], backend=60),
        ax(60, "button", "Save", backend=600),
        # An icon with only a name
        ax(8, "generic", "Close panel", backend=80),
        # An empty backdrop
        ax(10, "generic", "", backend=100),
        # A <summary>
        ax(12, "DisclosureTriangle", "Show more", backend=120, props={"expanded": "false"}),
    ]


def test_elements_with_a_hand_over_them_get_a_ref():
    snap = build(mail_list(), DomIndex(pointer={20, 30, 60, 80, 100}), page_url="https://mail.example/", max_chars=10_000)
    assert snap.text.splitlines() == [
        'clickable region "Test email from Jeff" [e1]',
        '  checkbox "" [e2]',
        "  Rudy, Jeff",
        '  heading "Test email from Jeff" [h2]',
        "clickable [e3]",
        "  Proton",
        "  3:48 PM",
        'button "Save" [e4]',
        'clickable "Close panel" [e5]',
        'button "Show more" [e6]',
    ]
    assert snap.refs == {"e1": Ref(20), "e2": Ref(200), "e3": Ref(30), "e4": Ref(600), "e5": Ref(80), "e6": Ref(120)}


def test_a_page_without_hands_is_unchanged():
    snap = build(mail_list(), DomIndex(), page_url="https://mail.example/", max_chars=10_000)
    assert snap.text.splitlines() == [
        'region "Test email from Jeff"',
        '  checkbox "" [e1]',
        "  Rudy, Jeff",
        '  heading "Test email from Jeff" [h2]',
        "Proton",
        "3:48 PM",
        'button "Save" [e2]',
        'button "Show more" [e3]',
    ]


def test_a_clickable_without_a_name_that_shows_nothing_is_left_out():
    nodes = [
        ax(1, "RootWebArea", "", children=[3, 4]),
        ax(3, "generic", "", children=[30], backend=30),
        ax(30, "StaticText", "Proton", backend=300),
        ax(4, "button", "Next", backend=40),
    ]
    dom = DomIndex(pointer={30}, bounds={30: (0, 0, 500, 100), 300: (0, 60, 50, 10), 40: (0, 10, 50, 20)})
    snap = build(nodes, dom, page_url="https://mail.example/", max_chars=10_000, visible=(0, 50))
    assert snap.text.splitlines() == ['button "Next" [e1]'] and snap.refs == {"e1": Ref(40)}


def test_a_clickable_image():
    nodes = [ax(1, "RootWebArea", "", children=[5]), ax(5, "image", "Red shoes", backend=50)]
    dom = DomIndex(pointer={50}, src={50: "https://shop.example/shoes.jpg"})
    snap = build(nodes, dom, page_url="https://shop.example/", max_chars=10_000)
    assert snap.text == 'clickable img "Red shoes" [e1] src=https://shop.example/shoes.jpg' and snap.images == 1


def test_click_binding_attributes():
    binds = snapshot._binds_click
    assert binds({"jsaction": "click:cOuCgd; mousedown:x"}) and binds({"jsaction": "rcuQ6b"}) and binds({"x-on:click.prevent": "go()"})
    assert binds({"hx-get": "/next"}) and binds({"ng-click": "open()"}) and binds({"onclick": "go()"})
    assert not binds({"jsaction": "mouseover:a; focus:b"}) and not binds({"class": "row"})


def page_with_handlers():
    return [
        ax(1, "RootWebArea", "", children=[2]),
        # The page's root: a click listener for the whole page (React's)
        ax(2, "generic", "", children=[3, 5, 7], backend=20),
        # A row with a framework's click handler, holding a button
        ax(3, "generic", "", children=[30, 31], backend=30),
        ax(30, "StaticText", "Invoice 12", backend=300),
        ax(31, "button", "Delete", backend=310),
        # A toolbar with a listener that holds four buttons and a caption
        ax(5, "generic", "", children=[50, 51, 52, 53, 54], backend=50),
        ax(50, "StaticText", "Tools", backend=500),
        *[ax(51 + i, "button", f"Tool {i}", backend=510 + i) for i in range(4)],
        # A backdrop with a hand, as large as the view
        ax(7, "generic", "", children=[70], backend=70),
        ax(70, "StaticText", "Click anywhere", backend=700),
    ]


def test_click_handlers_and_listeners():
    dom = DomIndex(
        clickable={20, 50},
        handlers={30},
        pointer={70},
        bounds={20: (0, 0, 1280, 3000), 30: (0, 0, 600, 40), 50: (0, 50, 600, 40), 70: (0, 0, 1280, 900)},
    )
    snap = build(page_with_handlers(), dom, page_url="https://app.example/", max_chars=10_000, viewport=(1280, 900))
    lines = snap.text.splitlines()
    # The row is one thing to click; the root, the toolbar and the backdrop are not
    assert lines[:3] == ["clickable [e1]", "  Invoice 12", '  button "Delete" [e2]']
    assert "Tools" in lines and "Click anywhere" in lines
    assert sum("clickable" in line for line in lines) == 1


def test_refs_stay_with_their_elements():
    book = RefBook()
    nodes = mail_list()
    dom = DomIndex(pointer={20, 30, 60, 80, 100})
    first = build(nodes, dom, page_url="https://mail.example/", max_chars=10_000, book=book)
    # A new element at the top: it gets the next number, the others keep theirs
    nodes[0] = ax(1, "RootWebArea", "", children=[14, 2, 3, 6, 8, 10, 12])
    nodes.append(ax(14, "button", "New message", backend=140))
    second = build(nodes, dom, page_url="https://mail.example/", max_chars=10_000, book=book)
    assert second.text.splitlines()[0] == 'button "New message" [e7]'
    assert {ref: node for ref, node in second.refs.items() if ref != "e7"} == first.refs
    # An element that shows something else gets a new ref; its old one stays known as changed
    nodes[1] = ax(2, "region", "Re: Test email from Jeff", children=[20, 21, 22], backend=20)
    third = build(nodes, dom, page_url="https://mail.example/", max_chars=10_000, book=book)
    assert third.refs["e8"] == Ref(20) and "e1" not in third.refs and book.current[Ref(20)] == "e8" and "e1" in book.entries
    # Counts and times may change without a new ref
    nodes[1] = ax(2, "region", "Re: Test email from Jeff (2)", children=[20, 21, 22], backend=20)
    assert build(nodes, dom, page_url="https://mail.example/", max_chars=10_000, book=book).refs["e8"] == Ref(20)
    # Another document: no ref number is given again
    book.new_document()
    fourth = build(nodes, dom, page_url="https://mail.example/", max_chars=10_000, book=book)
    assert min(int(ref[1:]) for ref in fourth.refs) == 9 and book.first == 9


def test_what_a_ref_keeps_of_its_element():
    snap = build(mail_list(), DomIndex(pointer={20, 30, 60, 80, 100}), page_url="https://mail.example/", max_chars=10_000)
    row, checkbox, plain = snap.entries["e1"], snap.entries["e2"], snap.entries["e3"]
    assert row.kind == "clickable region" and row.name == "Test email from Jeff"
    assert row.label == 'clickable region "Test email from Jeff" checkbox "" Rudy, Jeff heading "Test email from Jeff" [h2]'
    # A checkbox without a name is known by what holds it
    assert checkbox.label == 'checkbox ""' and checkbox.context == "Test email from Jeff"
    assert plain.kind == "clickable" and plain.name == "" and plain.text == "Proton" and plain.label == "clickable Proton 3:48 PM"
    assert snap.texts[0] == ("Rudy, Jeff", Ref(210))
