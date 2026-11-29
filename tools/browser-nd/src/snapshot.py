"""The page as a model reads it: an outline of the accessibility tree.

Interactive nodes get a ref (e1, e2, ...) that maps to their DOM node, so the
model can click or type into them; text nodes show their text; images show
their alt text and their source URL, so the agent can download what it sees
with web_fetch. Built from CDP Accessibility.getFullAXTree, joined with
DOMSnapshot.captureSnapshot for image sources, input values and boxes. The
ref format follows Playwright MCP's snapshots.
"""

from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urljoin

from nodriver import cdp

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

    @classmethod
    def from_snapshot(cls, documents: list[Any], strings: list[str]) -> "DomIndex":
        index = cls()
        if not documents:
            return index
        doc = documents[0]
        nodes = doc.nodes
        ids = [int(i) for i in nodes.backend_node_id]
        index.scroll_y = float(doc.scroll_offset_y or 0)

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


@dataclass
class Snapshot:
    text: str
    refs: dict[str, int]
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
) -> Snapshot:
    """The outline of `ax_nodes` (CDP AXNode list), with refs for its interactive nodes.

    `visible` limits it to nodes whose box lies within that vertical range of
    the document (for browser_scroll). `max_chars` cuts it off with a note.
    """
    dom = dom or DomIndex()
    by_id = {str(node.node_id): node for node in ax_nodes}
    lines: list[str] = []
    refs: dict[str, int] = {}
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

    def ref_for(node: Any) -> str:
        counter["ref"] += 1
        ref = f"e{counter['ref']}"
        refs[ref] = int(node.backend_dom_node_id) if node.backend_dom_node_id is not None else -1
        return ref

    def in_view(node: Any) -> bool:
        if visible is None:
            return True
        backend = int(node.backend_dom_node_id) if node.backend_dom_node_id is not None else None
        box = dom.bounds.get(backend) if backend is not None else None
        if box is None:
            return False
        top, bottom = visible
        return box[1] + box[3] > top and box[1] < bottom

    def walk(node: Any, depth: int, parent_role: str, parent_name: str) -> None:
        if cut["done"]:
            return
        role = _value(node.role)
        name = _clean(_value(node.name))
        props = _props(node)
        backend = int(node.backend_dom_node_id) if node.backend_dom_node_id is not None else None
        children = [by_id[str(cid)] for cid in node.child_ids or [] if str(cid) in by_id]
        shown = in_view(node)

        if node.ignored or role in ("RootWebArea", "WebArea", "none", "presentation"):
            for child in children:
                walk(child, depth, parent_role, parent_name)
            return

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
                walk(child, depth + 1, role, name)
            return

        if role in ("image", "img"):
            if shown:
                src = dom.src.get(backend) if backend is not None else None
                if not src and backend is not None:
                    src = dom.attrs.get(backend, {}).get("src")
                if src and not src.startswith(("data:", "blob:", "javascript:")):
                    src = urljoin(page_url, src)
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
                line = f'{role} "{name}" [{ref_for(node)}]'
                if role in TEXT_FIELDS:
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
                walk(child, depth + 1, role, name)
            return

        focusable = props.get("focusable") in (True, "true")
        clickable = backend is not None and backend in dom.clickable
        if role in ("generic", "group", "div", "span", "section", "cell", "gridcell", "listitem") and (focusable or clickable) and name:
            if shown:
                emit(depth, f'clickable "{name}" [{ref_for(node)}]')
            for child in children:
                walk(child, depth + 1, "button", name)
            return

        if role in LANDMARKS:
            if shown:
                emit(depth, f'{role} "{name}"' if name else role)
            for child in children:
                walk(child, depth + 1, role, name)
            return

        # Everything else is a container: its children tell the story
        for child in children:
            walk(child, depth + (1 if role == "listitem" else 0), role if role == "listitem" else parent_role, name or parent_name)

    if ax_nodes:
        walk(ax_nodes[0], 0, "", "")
    text = "\n".join(lines)
    if cut["done"]:
        text += (
            f"\n[The snapshot was cut off at {max_chars} characters. Scroll down with browser_scroll to see more, "
            "or read the page with browser_read.]"
        )
    if not text.strip():
        text = "(The page shows nothing yet.)"
    return Snapshot(text=text, refs=refs, images=counter["images"], cut=cut["done"])


async def capture(tab: Any, *, page_url: str, max_chars: int, visible: tuple[float, float] | None = None) -> Snapshot:
    """A snapshot of the tab's page now."""
    ax_nodes = await tab.send(cdp.accessibility.get_full_ax_tree())
    dom: DomIndex | None = None
    try:
        documents, strings = await tab.send(cdp.dom_snapshot.capture_snapshot(computed_styles=[], include_dom_rects=False))
        dom = DomIndex.from_snapshot(documents, strings)
    except Exception:  # noqa: BLE001
        dom = None
    return build(ax_nodes, dom, page_url=page_url, max_chars=max_chars, visible=visible)
