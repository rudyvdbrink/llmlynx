"""The page as a model reads it: an outline of the accessibility tree.

Interactive nodes get a ref (e1, e2, ...) that maps to their DOM node, so the
model can click or type into them; text nodes show their text; images show
their alt text and their source URL, so the agent can download what it sees
with web_fetch. Built from CDP Accessibility.getFullAXTree, joined with
DOMSnapshot.captureSnapshot for image sources, input values and boxes. The
ref format follows Playwright MCP's snapshots.

The content of iframes (same-site and cross-site) shows under its iframe
line, one level deeper, with refs from the same sequence; each ref keeps the
frame its node belongs to. See frames.py for how frames are reached.
"""

import asyncio
import logging
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urljoin

from nodriver import cdp

from frames import FrameInfo, Frames

log = logging.getLogger("llmlynx-browser.snapshot")

INTERACTIVE = {
    "link", "button", "textbox", "searchbox", "combobox", "checkbox", "radio", "switch", "menuitem", "menuitemcheckbox",
    "menuitemradio", "tab", "slider", "spinbutton", "option", "treeitem", "listbox", "menubutton", "togglebutton",
}
TEXT_FIELDS = {"textbox", "searchbox", "combobox", "spinbutton", "slider"}
CHECKABLE = {"checkbox", "radio", "switch", "menuitemcheckbox", "menuitemradio", "togglebutton"}
SELECTABLE = {"option", "tab", "treeitem", "menuitem", "row"}
LANDMARKS = {
    "navigation", "main", "banner", "contentinfo", "dialog", "alertdialog", "alert", "form", "table", "region",
    "complementary", "search", "article", "iframe", "figure", "menu", "tablist", "status",
}
MAX_TEXT = 500
MAX_URL = 200  # a link's href: the link is clicked by its ref, the URL is for reading
MAX_IMAGE_URL = 600  # an image's source must stay whole: the agent downloads it with web_fetch
MAX_IMAGES = 50
MAX_DEPTH = 8
IFRAMES = {"Iframe", "IframePresentational"}
# Iframes nested deeper than this, or beyond this many per snapshot, are left out
MAX_FRAME_DEPTH = 3
MAX_FRAMES = 12
# Smaller iframes are tracking pixels and hidden frames
MIN_FRAME_SIZE = 2
# Time for one iframe, and for all of them
FRAME_TIMEOUT_S = 5.0
FRAMES_BUDGET_S = 10.0


@dataclass
class DomIndex:
    """What the DOM snapshot knows per backend node id: image sources, input values and boxes."""

    src: dict[int, str] = field(default_factory=dict)
    value: dict[int, str] = field(default_factory=dict)
    checked: set[int] = field(default_factory=set)
    attrs: dict[int, dict[str, str]] = field(default_factory=dict)
    bounds: dict[int, tuple[float, float, float, float]] = field(default_factory=dict)
    clickable: set[int] = field(default_factory=set)
    scroll_y: float = 0.0
    url: str = ""  # the document's base URL

    @classmethod
    def from_snapshot(cls, documents: list[Any], strings: list[str], frame: str | None = None) -> "DomIndex":
        """The index of the document of `frame`, or of the first document (the page's) when None."""

        def text(i: Any) -> str:
            return strings[i] if isinstance(i, int) and 0 <= i < len(strings) else ""

        index = cls()
        if frame is not None:
            documents = [d for d in documents if text(d.frame_id) == frame]
        if not documents:
            return index
        doc = documents[0]
        nodes = doc.nodes
        ids = [int(i) for i in nodes.backend_node_id]
        index.scroll_y = float(doc.scroll_offset_y or 0)
        index.url = text(doc.base_url) or text(doc.document_url)

        def rare(data: Any) -> dict[int, Any]:
            if data is None:
                return {}
            values = getattr(data, "value", None)
            if values is None:
                return {int(i): True for i in data.index}
            return {int(i): v for i, v in zip(data.index, values, strict=False)}

        for node_index, string_index in rare(nodes.current_source_url).items():
            if 0 <= node_index < len(ids) and isinstance(string_index, int) and 0 <= string_index < len(strings):
                index.src[ids[node_index]] = strings[string_index]
        for node_index, string_index in rare(nodes.input_value).items():
            if 0 <= node_index < len(ids) and isinstance(string_index, int) and 0 <= string_index < len(strings):
                index.value[ids[node_index]] = strings[string_index]
        for node_index in rare(nodes.input_checked):
            if 0 <= node_index < len(ids):
                index.checked.add(ids[node_index])
        for node_index in rare(nodes.is_clickable):
            if 0 <= node_index < len(ids):
                index.clickable.add(ids[node_index])
        for node_index, pairs in enumerate(nodes.attributes or []):
            if node_index >= len(ids) or not pairs:
                continue
            attrs: dict[str, str] = {}
            for k in range(0, len(pairs) - 1, 2):
                name_i, value_i = int(pairs[k]), int(pairs[k + 1])
                if 0 <= name_i < len(strings) and 0 <= value_i < len(strings):
                    attrs[strings[name_i].lower()] = strings[value_i]
            if attrs:
                index.attrs[ids[node_index]] = attrs
        layout = doc.layout
        for node_index, box in zip(layout.node_index, layout.bounds, strict=False):
            node_index = int(node_index)
            if 0 <= node_index < len(ids) and len(box) == 4:
                index.bounds[ids[node_index]] = (float(box[0]), float(box[1]), float(box[2]), float(box[3]))
        return index


@dataclass(frozen=True)
class Ref:
    """A ref's node: its backend node id, in its frame (None: the page's main frame)."""

    backend: int
    frame: str | None = None


@dataclass
class Frame:
    """A document of the snapshot: the page's, or an iframe's."""

    nodes: list[Any]  # its CDP AXNode list
    dom: DomIndex
    id: str | None = None  # its frame id; None for the page's main frame
    url: str = ""  # the base for relative image sources
    offset_y: float = 0.0  # where its document's top is in the page's document, for the visible filter
    clip: tuple[float, float] | None = None  # the part of the page's document its iframe shows it in
    children: dict[int, "Frame"] = field(default_factory=dict)  # by the backend node id of their iframe element


@dataclass
class Snapshot:
    text: str
    refs: dict[str, Ref]
    images: int = 0
    cut: bool = False


def _value(ax_value: Any) -> str:
    if ax_value is None or ax_value.value is None:
        return ""
    value = ax_value.value
    return value if isinstance(value, str) else str(value)


def _props(node: Any) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for prop in node.properties or []:
        name = prop.name.value if hasattr(prop.name, "value") else str(prop.name)
        out[str(name)] = prop.value.value if prop.value is not None else None
    return out


def _clean(text: str, limit: int = MAX_TEXT) -> str:
    text = " ".join(text.split())
    return text if len(text) <= limit else text[: limit - 1] + "…"


def _short_url(url: str, limit: int = MAX_URL) -> str:
    return url if len(url) <= limit else url[: limit - 1] + "…"


def build(
    ax_nodes: list[Any],
    dom: DomIndex | None,
    *,
    page_url: str,
    max_chars: int,
    visible: tuple[float, float] | None = None,
    frames: dict[int, Frame] | None = None,
) -> Snapshot:
    """The outline of `ax_nodes` (CDP AXNode list), with refs for its interactive nodes.

    `frames` holds the documents of its iframes, by the backend node id of
    their iframe element. `visible` limits it to nodes whose box lies within
    that vertical range of the document (for browser_scroll). `max_chars`
    cuts it off with a note.
    """
    root = Frame(nodes=ax_nodes, dom=dom or DomIndex(), url=page_url, children=frames or {})
    by_ids: dict[int, dict[str, Any]] = {}

    def by_id(frame: Frame) -> dict[str, Any]:
        if id(frame) not in by_ids:
            by_ids[id(frame)] = {str(node.node_id): node for node in frame.nodes}
        return by_ids[id(frame)]

    lines: list[str] = []
    refs: dict[str, Ref] = {}
    counter = {"ref": 0, "images": 0, "chars": 0}
    cut = {"done": False}

    def emit(depth: int, line: str) -> None:
        if cut["done"]:
            return
        text = "  " * min(depth, MAX_DEPTH) + line
        if counter["chars"] + len(text) + 1 > max_chars:
            cut["done"] = True
            return
        lines.append(text)
        counter["chars"] += len(text) + 1

    def ref_for(node: Any, frame: Frame) -> str:
        counter["ref"] += 1
        ref = f"e{counter['ref']}"
        refs[ref] = Ref(int(node.backend_dom_node_id) if node.backend_dom_node_id is not None else -1, frame.id)
        return ref

    def in_view(node: Any, frame: Frame) -> bool:
        if visible is None:
            return True
        backend = int(node.backend_dom_node_id) if node.backend_dom_node_id is not None else None
        box = frame.dom.bounds.get(backend) if backend is not None else None
        if box is None:
            return False
        top, bottom = visible
        if frame.clip is not None:
            top, bottom = max(top, frame.clip[0]), min(bottom, frame.clip[1])
        y = box[1] + frame.offset_y
        return y + box[3] > top and y < bottom

    def walk(node: Any, depth: int, parent_role: str, parent_name: str, frame: Frame) -> None:
        if cut["done"]:
            return
        dom = frame.dom
        role = _value(node.role)
        name = _clean(_value(node.name))
        props = _props(node)
        backend = int(node.backend_dom_node_id) if node.backend_dom_node_id is not None else None
        nodes = by_id(frame)
        children = [nodes[str(cid)] for cid in node.child_ids or [] if str(cid) in nodes]
        shown = in_view(node, frame)

        if node.ignored or role in ("RootWebArea", "WebArea", "none", "presentation"):
            for child in children:
                walk(child, depth, parent_role, parent_name, frame)
            return

        if role in IFRAMES:
            inner = frame.children.get(backend) if backend is not None else None
            if inner is None or not inner.nodes:
                return
            # An iframe that shows nothing is left out with its line
            mark, chars = len(lines), counter["chars"]
            if shown:
                emit(depth, f'iframe "{name}"' if name else "iframe")
            header = len(lines) > mark
            walk(inner.nodes[0], depth + 1, "", "", inner)
            if header and len(lines) == mark + 1 and not cut["done"]:
                lines.pop()
                counter["chars"] = chars
            return

        # An editing host without a role, such as the body of a rich text editor (contenteditable): Chrome calls
        # it generic. It is the editable node that takes focus; the editable nodes inside it do not.
        editor = role not in INTERACTIVE and bool(props.get("editable")) and props.get("focusable") in (True, "true")
        if editor:
            role = "textbox"

        if role == "StaticText":
            repeated = parent_role in INTERACTIVE | {"heading", "button"} and name.lower() in parent_name.lower()
            if name and shown and not repeated:
                emit(depth, ("- " if parent_role == "listitem" else "") + name)
            return
        if role in ("ListMarker", "InlineTextBox", "LineBreak"):
            return

        if role == "heading":
            if shown:
                level = props.get("level")
                emit(depth, f'heading "{name}"' + (f" [h{int(level)}]" if isinstance(level, (int, float)) else ""))
            for child in children:
                walk(child, depth + 1, role, name, frame)
            return

        if role in ("image", "img"):
            if shown:
                src = dom.src.get(backend) if backend is not None else None
                if not src and backend is not None:
                    src = dom.attrs.get(backend, {}).get("src")
                if src and not src.startswith(("data:", "blob:", "javascript:")):
                    src = urljoin(frame.url or page_url, src)
                else:
                    src = None
                line = f'img "{name}"'
                if src and src.startswith(("http://", "https://")) and counter["images"] < MAX_IMAGES and len(src) <= MAX_IMAGE_URL:
                    counter["images"] += 1
                    line += f" src={src}"
                emit(depth, line)
            return

        if role in INTERACTIVE:
            if shown:
                line = f'{role} "{name}" [{ref_for(node, frame)}]'
                if role in TEXT_FIELDS and not editor:  # an editor's text shows under it
                    attrs = dom.attrs.get(backend, {}) if backend is not None else {}
                    value = _value(node.value) or (dom.value.get(backend, "") if backend is not None else "")
                    if attrs.get("type", "").lower() == "password":
                        value = "***" if value else ""
                    if value:
                        line += f' value="{_clean(value, 120)}"'
                    placeholder = attrs.get("placeholder")
                    if placeholder and not name:
                        line += f' placeholder="{_clean(placeholder, 80)}"'
                if role in CHECKABLE:
                    checked = props.get("checked")
                    if checked in (True, "true") or (backend is not None and backend in dom.checked):
                        line += " (checked)"
                    elif checked == "mixed":
                        line += " (mixed)"
                if role in SELECTABLE and props.get("selected") in (True, "true"):
                    line += " (selected)"
                if props.get("expanded") in (True, "true"):
                    line += " (expanded)"
                if props.get("pressed") in (True, "true"):
                    line += " (pressed)"
                if props.get("disabled") in (True, "true"):
                    line += " (disabled)"
                if props.get("required") in (True, "true"):
                    line += " (required)"
                if role == "link":
                    url = props.get("url")
                    if isinstance(url, str) and url.startswith(("http://", "https://")):
                        line += f" -> {_short_url(url)}"
                emit(depth, line)
            for child in children:
                walk(child, depth + 1, role, name, frame)
            return

        focusable = props.get("focusable") in (True, "true")
        clickable = backend is not None and backend in dom.clickable
        if role in ("generic", "group", "div", "span", "section", "cell", "gridcell", "listitem") and (focusable or clickable) and name:
            if shown:
                emit(depth, f'clickable "{name}" [{ref_for(node, frame)}]')
            for child in children:
                walk(child, depth + 1, "button", name, frame)
            return

        if role in LANDMARKS:
            if shown:
                emit(depth, f'{role} "{name}"' if name else role)
            for child in children:
                walk(child, depth + 1, role, name, frame)
            return

        # Everything else is a container: its children tell the story
        for child in children:
            walk(child, depth + (1 if role == "listitem" else 0), role if role == "listitem" else parent_role, name or parent_name, frame)

    if ax_nodes:
        walk(ax_nodes[0], 0, "", "", root)
    text = "\n".join(lines)
    if cut["done"]:
        text += (
            f"\n[The snapshot was cut off at {max_chars} characters. Scroll down with browser_scroll to see more, "
            "or read the page with browser_read.]"
        )
    if not text.strip():
        text = "(The page shows nothing yet.)"
    return Snapshot(text=text, refs=refs, images=counter["images"], cut=cut["done"])


async def _dom_capture(conn: Any) -> tuple[list[Any], list[str]] | None:
    """The DOM snapshot of a renderer: its documents (the iframes it holds included) and their strings."""
    try:
        return await conn.send(cdp.dom_snapshot.capture_snapshot(computed_styles=[], include_dom_rects=False))
    except Exception:  # noqa: BLE001
        return None


class _FrameLoader:
    """Loads the documents of the iframes a frame shows, and theirs, within the limits."""

    def __init__(self, frames: Frames, targets: dict[str, Any], main_capture: Any, visible: tuple[float, float] | None):
        self.frames = frames
        self.targets = targets
        self.captures: dict[str | None, Any] = {None: main_capture}
        self.visible = visible
        self.count = 0
        self.deadline = asyncio.get_running_loop().time() + FRAMES_BUDGET_S

    async def fill(self, parent: Frame, target: str | None, depth: int) -> None:
        for node in parent.nodes:
            if node.ignored or _value(node.role) not in IFRAMES or node.backend_dom_node_id is None:
                continue
            owner = int(node.backend_dom_node_id)
            box = parent.dom.bounds.get(owner)
            if box is None or box[2] < MIN_FRAME_SIZE or box[3] < MIN_FRAME_SIZE:
                continue
            left = self.deadline - asyncio.get_running_loop().time()
            if self.count >= MAX_FRAMES or left <= 0:
                return
            self.count += 1
            try:
                loaded = await asyncio.wait_for(self.load(parent, target, owner, box), min(FRAME_TIMEOUT_S, left))
            except Exception as err:  # noqa: BLE001
                log.info("an iframe was left out of the snapshot: %s", type(err).__name__)
                continue
            if loaded is None:
                continue
            child, child_target = loaded
            parent.children[owner] = child
            if depth + 1 < MAX_FRAME_DEPTH:
                await self.fill(child, child_target, depth + 1)

    async def load(self, parent: Frame, target: str | None, owner: int, box: tuple[float, ...]) -> tuple[Frame, str | None] | None:
        """The document of the iframe element `owner` of `parent`, and the target whose renderer holds it."""
        conn = self.frames.conn(target)
        element = await conn.send(cdp.dom.describe_node(backend_node_id=cdp.dom.BackendNodeId(owner)))
        frame_id = str(element.frame_id) if element.frame_id else None
        if not frame_id:
            return None
        if frame_id in self.targets:
            # Cross-site: a target of its own
            child_target, child_conn = frame_id, self.frames.connect(frame_id, self.targets[frame_id])
            try:
                nodes = await child_conn.send(cdp.accessibility.get_full_ax_tree())
            except Exception:
                await self.frames.drop(frame_id)
                raise
        else:
            child_target, child_conn = target, conn
            nodes = await conn.send(cdp.accessibility.get_full_ax_tree(frame_id=cdp.page.FrameId(frame_id)))
        if child_target not in self.captures:
            self.captures[child_target] = await _dom_capture(child_conn)
        data = self.captures[child_target]
        dom = DomIndex.from_snapshot(*data, frame=frame_id) if data else DomIndex()
        child = Frame(nodes=list(nodes), dom=dom, id=frame_id, url=dom.url or parent.url)
        if self.visible is not None:
            # Its content box in the page's document: the iframe's border box there, inset by its border and padding
            model = await conn.send(cdp.dom.get_box_model(backend_node_id=cdp.dom.BackendNodeId(owner)))
            content, border = list(model.content), list(model.border)
            top = parent.offset_y + box[1] + content[1] - border[1]
            child.offset_y = top - dom.scroll_y
            child.clip = (top, top + content[5] - content[1])
            if parent.clip is not None:
                child.clip = (max(child.clip[0], parent.clip[0]), min(child.clip[1], parent.clip[1]))
        self.frames.known[frame_id] = FrameInfo(parent=parent.id, owner=owner, target=child_target)
        return child, child_target


async def capture(
    tab: Any, *, page_url: str, max_chars: int, visible: tuple[float, float] | None = None, frames: Frames | None = None
) -> Snapshot:
    """A snapshot of the tab's page now; with `frames`, the content of its iframes too."""
    ax_nodes = await tab.send(cdp.accessibility.get_full_ax_tree())
    data = await _dom_capture(tab)
    dom = DomIndex.from_snapshot(*data) if data else None
    root = Frame(nodes=ax_nodes, dom=dom or DomIndex(), url=page_url)
    if frames is not None:
        frames.known = {}
        try:
            targets = await frames.targets()
        except Exception:  # noqa: BLE001
            targets = None
        if targets is not None:
            await _FrameLoader(frames, targets, data, visible).fill(root, None, 0)
    return build(ax_nodes, dom, page_url=page_url, max_chars=max_chars, visible=visible, frames=root.children)
