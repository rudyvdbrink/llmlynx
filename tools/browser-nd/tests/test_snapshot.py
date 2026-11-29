from nodriver import cdp
from nodriver.cdp.accessibility import AXNode, AXNodeId, AXProperty, AXPropertyName, AXValue, AXValueType

from snapshot import DomIndex, build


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
    assert snap.refs == {"e1": 30, "e2": 40, "e3": 50, "e4": 60, "e5": 70, "e6": 130}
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
