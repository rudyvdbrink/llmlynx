"""The page as a model reads it: an outline of the accessibility tree.

Every element a person could click or type into gets a ref (e1, e2, ...) that
maps to its DOM node: the controls of the accessibility tree, and the elements
a page's script makes clickable, such as the rows of a mail list. Those show
as "clickable", with what they hold under them; they are found by their
signals: a hand cursor, a click listener, a framework's click handler or a
click binding attribute (see clickable in build). A ref stays with its element
while the page is open, and a ref number is never given to another element
(see RefBook). Text nodes show their text; images show their alt text and
their source URL, so the agent can download what it sees with web_fetch.

Built from CDP Accessibility.getFullAXTree, joined with DOMSnapshot
.captureSnapshot for image sources, input values, boxes, cursors and click
listeners, and with HANDLERS_JS for the click handlers of page frameworks.
The ref format follows Playwright MCP's snapshots.

The content of iframes (same-site and cross-site) shows under its iframe
line, one level deeper, with refs from the same sequence; each ref keeps the
frame its node belongs to. See frames.py for how frames are reached.
"""

import asyncio
import logging
import re
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urljoin

from nodriver import cdp

import redact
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
# Roles of elements that say nothing of their own: a clickable one shows as just "clickable"
GENERIC = {"generic", "group", "div", "span", "section", "paragraph", "none", "presentation", "LabelText"}
# Roles that are clickable with a name and a click listener or focus
CLICK_ROLES = {"generic", "group", "div", "span", "section", "cell", "gridcell", "listitem"}
# Signals on these say nothing: a label hands its click to its control, which has a ref of its own
NO_CLICK_TAGS = {"LABEL", "HTML", "BODY"}
# Attributes that bind a click to a script: inline handlers, AngularJS, Alpine, Vue templates, Livewire, Phoenix, htmx
HANDLER_ATTRS = {
    "onclick", "onmousedown", "onmouseup", "onpointerdown", "onpointerup", "ng-click", "data-ng-click", "x-on:click",
    "@click", "v-on:click", "wire:click", "phx-click", "hx-get", "hx-post", "hx-put", "hx-patch", "hx-delete",
}
# Google's jsaction binds events by name; an action without an event name is a click
CLICK_EVENTS = {"click", "dblclick", "mousedown", "mouseup", "pointerdown", "pointerup", "touchstart", "touchend"}
# An element that fills this much of the viewport both ways is the page's frame or a backdrop, not one thing to click
PAGE_SIZED = 0.9
# An element with only a click listener that holds more controls than this handles the clicks of what it holds
MAX_LISTENER_CONTROLS = 3
MAX_TEXT = 500
MAX_URL = 200  # a link's href: the link is clicked by its ref, the URL is for reading
MAX_IMAGE_URL = 600  # an image's source must stay whole: the agent downloads it with web_fetch
MAX_IMAGES = 50
MAX_DEPTH = 8
MAX_LABEL = 300  # characters of an element's text kept with its ref, to check what the model means by it
IFRAMES = {"Iframe", "IframePresentational"}
# Iframes nested deeper than this, or beyond this many per snapshot, are left out
MAX_FRAME_DEPTH = 3
MAX_FRAMES = 12
# Smaller iframes are tracking pixels and hidden frames
MIN_FRAME_SIZE = 2
# Time for one iframe, and for all of them
FRAME_TIMEOUT_S = 5.0
FRAMES_BUDGET_S = 10.0
# Time for the script that finds the click handlers of a renderer's documents
HANDLERS_TIMEOUT_S = 3.0
MAX_HANDLERS = 600
GROUP = "llmlynx-snapshot"

# The elements of a renderer's documents (same-origin iframes and open shadow roots included) that a page
# framework gave a click handler, other than native controls: React keeps them in the element's props, Vue 3 in
# its event invokers, Solid on the element for its document-level dispatch. Other frameworks add listeners to the
# element itself, which DOMSnapshot reports.
HANDLERS_JS = (
    """(() => {
  const REACT = ["onClick", "onClickCapture", "onMouseDown", "onMouseUp", "onPointerDown", "onPointerUp", "onTouchEnd", "onDoubleClick"];
  const VUE = ["onClick", "onMousedown", "onMouseup", "onPointerdown", "onPointerup", "onDblclick"];
  const NATIVE = "a[href], button, input, select, textarea, option, summary, label";
  const found = [];
  const visit = (root) => {
    for (const el of root.querySelectorAll("*")) {
      if (found.length >= """
    + str(MAX_HANDLERS)
    + """) return;
      if (el.shadowRoot) visit(el.shadowRoot);
      if (el.tagName === "IFRAME" || el.tagName === "FRAME") {
        try { if (el.contentDocument) visit(el.contentDocument); } catch (e) {}
      }
      const keys = Object.keys(el);
      if (!keys.length || el.matches(NATIVE)) continue;
      for (const key of keys) {
        const value = el[key];
        if (!value) continue;
        if (key.startsWith("__reactProps$") || key.startsWith("__reactEventHandlers$")) {
          if (REACT.some((name) => typeof value[name] === "function")) { found.push(el); break; }
        } else if (key === "_vei") {
          if (VUE.some((name) => value[name])) { found.push(el); break; }
        } else if (key === "$$click" || key === "$$mousedown" || key === "$$pointerdown") {
          if (typeof value === "function") { found.push(el); break; }
        }
      }
    }
  };
  visit(document);
  return found;
})()"""
)


@dataclass
class DomIndex:
    """What the DOM snapshot knows per backend node id: image sources, input values, boxes and click signals."""

    src: dict[int, str] = field(default_factory=dict)
    value: dict[int, str] = field(default_factory=dict)
    checked: set[int] = field(default_factory=set)
    attrs: dict[int, dict[str, str]] = field(default_factory=dict)
    bounds: dict[int, tuple[float, float, float, float]] = field(default_factory=dict)
    tags: dict[int, str] = field(default_factory=dict)  # of elements
    # Elements with a click listener of their own (DOMSnapshot's isClickable)
    clickable: set[int] = field(default_factory=set)
    # The elements the mouse pointer shows a hand over (CSS cursor: pointer), outermost only: what is inside one
    # gets the hand from it
    pointer: set[int] = field(default_factory=set)
    # Elements a script handles clicks on without a listener of their own: by a framework's handler (React, Vue,
    # Solid dispatch clicks from the document) or a binding attribute
    handlers: set[int] = field(default_factory=set)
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
        for node_index, name_index in enumerate(getattr(nodes, "node_name", None) or []):
            tag = text(name_index)
            if node_index < len(ids) and tag and not tag.startswith("#"):
                index.tags[ids[node_index]] = tag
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
                if _binds_click(attrs):
                    index.handlers.add(ids[node_index])
        layout = doc.layout
        for node_index, box in zip(layout.node_index, layout.bounds, strict=False):
            node_index = int(node_index)
            if 0 <= node_index < len(ids) and len(box) == 4:
                index.bounds[ids[node_index]] = (float(box[0]), float(box[1]), float(box[2]), float(box[3]))
        index.pointer = _outermost_hands(nodes, layout, ids, text)
        return index


def _binds_click(attrs: dict[str, str]) -> bool:
    """Whether an element's attributes bind a click to a script."""
    if any(name.split(".")[0] in HANDLER_ATTRS for name in attrs):
        return True
    for part in (attrs.get("jsaction") or "").split(";"):
        part = part.strip()
        if part and (":" not in part or part.split(":", 1)[0].strip().lower() in CLICK_EVENTS):
            return True
    return False


def _outermost_hands(nodes: Any, layout: Any, ids: list[int], text: Any) -> set[int]:
    """The backend ids of the elements with cursor: pointer whose nearest laid-out ancestor has another cursor."""
    cursor: dict[int, str] = {}
    for node_index, style in zip(layout.node_index, getattr(layout, "styles", None) or [], strict=False):
        if style:
            cursor[int(node_index)] = text(style[0])
    parents = [int(p) for p in getattr(nodes, "parent_index", None) or []]
    names = getattr(nodes, "node_name", None) or []
    hands: set[int] = set()
    for node_index, value in cursor.items():
        if value != "pointer" or node_index >= min(len(ids), len(parents), len(names)):
            continue
        tag = text(names[node_index])
        if not tag or tag.startswith("#") or tag in NO_CLICK_TAGS:
            continue
        parent = parents[node_index]
        while 0 <= parent < len(parents) and parent not in cursor:
            parent = parents[parent]
        if cursor.get(parent) != "pointer":
            hands.add(ids[node_index])
    return hands


@dataclass(frozen=True)
class Ref:
    """A ref's node: its backend node id, in its frame (None: the page's main frame)."""

    backend: int
    frame: str | None = None


@dataclass
class Entry:
    """What a ref stands for: its node, and the element as the snapshot showed it."""

    node: Ref
    kind: str  # what its line calls it: button, textbox, clickable, clickable region, ...
    name: str  # its accessible name
    text: str = ""  # a clickable without a name: the first text it shows outside its controls, to know it by
    label: str = ""  # its line without the ref, and the text under it: what the model reads it as
    context: str = ""  # what holds it (a clickable or a landmark): its name or text, for an element without either

    def describe(self) -> str:
        if self.name:
            return f'{self.kind} "{_clean(self.name, 80)}"'
        if self.text:
            return f'{self.kind} showing "{_clean(self.text, 80)}"'
        return self.kind + (f' in "{_clean(self.context, 80)}"' if self.context else "")

    def same(self, other: "Entry") -> bool:
        """Whether `other` shows the same element: the same kind, name and text, counts and times aside."""
        return self.kind == other.kind and _key(self.name) == _key(other.name) and _key(self.text) == _key(other.text)


class RefBook:
    """The refs of a session's page.

    A ref stays with its element across snapshots while the page's document lives, as long as the element shows
    the same thing; an element that changed gets a new ref. A ref number is never given twice in a session, so a
    ref from an older snapshot or page never reaches another element.
    """

    def __init__(self) -> None:
        self.count = 0
        self.first = 1  # the first ref number on this document
        self.current: dict[Ref, str] = {}  # node -> its ref now
        self.entries: dict[str, Entry] = {}  # every ref given on this document
        self._new: tuple[str, str | None] | None = None  # the last ref issued anew, and the ref its node had before

    def issue(self, entry: Entry) -> str:
        ref = self.current.get(entry.node)
        if ref is not None and self.entries[ref].same(entry):
            self.entries[ref] = entry
            self._new = None
            return ref
        self.count += 1
        self._new = (f"e{self.count}", ref)
        ref = f"e{self.count}"
        self.current[entry.node] = ref
        self.entries[ref] = entry
        return ref

    def retract(self, ref: str) -> None:
        """Takes back the ref just issued for an element the snapshot left out after all."""
        if self._new is None or self._new[0] != ref:
            return
        entry = self.entries.pop(ref)
        before = self._new[1]
        if before is None:
            del self.current[entry.node]
        else:
            self.current[entry.node] = before
        self.count -= 1
        self._new = None

    def new_document(self) -> None:
        """The page loaded another document: its elements are new, and so are their refs."""
        self.current = {}
        self.entries = {}
        self.first = self.count + 1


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
    refs: dict[str, Ref]  # the refs this snapshot shows
    entries: dict[str, Entry] = field(default_factory=dict)
    texts: list[tuple[str, Ref]] = field(default_factory=list)  # the texts it shows, and their text nodes
    images: int = 0
    cut: bool = False


@dataclass
class Inside:
    """What an element holds: the text it shows outside its controls (the first few), pictures, controls, and
    elements with click signals of their own."""

    texts: list[str]
    picture: bool
    controls: int
    signals: int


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


def _is_editor(role: str, props: dict[str, Any]) -> bool:
    """An editing host without a role, such as the body of a rich text editor (contenteditable): Chrome calls it
    generic. It is the editable node that takes focus; the editable nodes inside it do not."""
    return role not in INTERACTIVE and bool(props.get("editable")) and props.get("focusable") in (True, "true")


def _is_control(role: str, props: dict[str, Any]) -> bool:
    return role in INTERACTIVE or role in IFRAMES or role == "DisclosureTriangle" or _is_editor(role, props)


def _inside(node: Any, nodes: dict[str, Any], signals: set[int], limit: int = 3) -> Inside:
    found = Inside(texts=[], picture=False, controls=0, signals=0)
    stack = list(reversed(node.child_ids or []))
    while stack:
        child = nodes.get(str(stack.pop()))
        if child is None:
            continue
        role = _value(child.role)
        if _is_control(role, _props(child)):
            found.controls += 1
            continue
        if child.backend_dom_node_id is not None and int(child.backend_dom_node_id) in signals:
            found.signals += 1
        if not child.ignored:
            if role in ("image", "img"):
                found.picture = True
            elif role == "StaticText":
                text = _clean(_value(child.name), 80)
                if text and len(found.texts) < limit:
                    found.texts.append(text)
        stack.extend(reversed(child.child_ids or []))
    return found


def _clean(text: str, limit: int = MAX_TEXT) -> str:
    # The user's secrets go first, so that cutting the text short cannot leave part of one
    text = " ".join(redact.text(text).split())
    return text if len(text) <= limit else text[: limit - 1] + "…"


def _key(text: str) -> str:
    """Text to know an element by again: its counts and times may change (an unread count, "5 min ago")."""
    return " ".join(re.sub(r"[\d\W_]+", " ", text.lower()).split())


def _short_url(url: str, limit: int = MAX_URL) -> str:
    return redact.cut(url, limit)


REF_IN_LINE = re.compile(r" \[e\d+\]")


def build(
    ax_nodes: list[Any],
    dom: DomIndex | None,
    *,
    page_url: str,
    max_chars: int,
    visible: tuple[float, float] | None = None,
    frames: dict[int, Frame] | None = None,
    book: RefBook | None = None,
    viewport: tuple[float, float] | None = None,
) -> Snapshot:
    """The outline of `ax_nodes` (CDP AXNode list), with refs for the elements to click or type into.

    `frames` holds the documents of its iframes, by the backend node id of
    their iframe element. `visible` limits it to nodes whose box lies within
    that vertical range of the document (for browser_scroll). `max_chars`
    cuts it off with a note. `book` keeps the refs of earlier snapshots of the
    page, to give each element its ref again; `viewport` (width, height) tells
    the page's frame from the elements in it.
    """
    book = book if book is not None else RefBook()
    root = Frame(nodes=ax_nodes, dom=dom or DomIndex(), url=page_url, children=frames or {})
    by_ids: dict[int, dict[str, Any]] = {}
    signal_sets: dict[int, set[int]] = {}

    def by_id(frame: Frame) -> dict[str, Any]:
        if id(frame) not in by_ids:
            by_ids[id(frame)] = {str(node.node_id): node for node in frame.nodes}
        return by_ids[id(frame)]

    def signals_of(frame: Frame) -> set[int]:
        if id(frame) not in signal_sets:
            signal_sets[id(frame)] = frame.dom.pointer | frame.dom.handlers | frame.dom.clickable
        return signal_sets[id(frame)]

    lines: list[str] = []
    refs: dict[str, Ref] = {}
    entries: dict[str, Entry] = {}
    texts: list[tuple[str, Ref]] = []
    counter = {"images": 0, "chars": 0}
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

    def ref_for(node: Any, frame: Frame, kind: str, name: str, text: str = "", context: str = "") -> str:
        backend = int(node.backend_dom_node_id) if node.backend_dom_node_id is not None else -1
        entry = Entry(Ref(backend, frame.id), kind, name, text, context=context)
        ref = book.issue(entry)
        refs[ref] = entry.node
        entries[ref] = entry
        return ref

    def label(ref: str, head: str, mark: int) -> None:
        """Keeps the element's line (without its ref) and the text shown under it with its ref."""
        under = " ".join(REF_IN_LINE.sub("", line).strip() for line in lines[mark + 1 :])
        entries[ref].label = _clean(f"{head} {under}", MAX_LABEL)

    def src_of(backend: int | None, frame: Frame) -> str:
        """An image's source for its line (" src=..."), while the snapshot has room for more."""
        src = frame.dom.src.get(backend) if backend is not None else None
        if not src and backend is not None:
            src = frame.dom.attrs.get(backend, {}).get("src")
        if not src or src.startswith(("data:", "blob:", "javascript:")):
            return ""
        src = urljoin(frame.url or page_url, src)
        if not src.startswith(("http://", "https://")) or counter["images"] >= MAX_IMAGES or len(src) > MAX_IMAGE_URL:
            return ""
        counter["images"] += 1
        return f" src={src}"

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

    def page_sized(backend: int, frame: Frame) -> bool:
        box = frame.dom.bounds.get(backend)
        if box is None or viewport is None:
            return False
        return box[2] >= PAGE_SIZED * viewport[0] and box[3] >= PAGE_SIZED * viewport[1]

    def clickable(node: Any, role: str, name: str, props: dict[str, Any], backend: int | None, frame: Frame) -> Inside | None:
        """What the element holds, when a script makes it clickable and clicking it gives what no ref inside it
        does: it shows text or a picture outside its controls, or it has a name and holds no control. A box around
        one button is left to the button."""
        dom = frame.dom
        if role in INTERACTIVE or role in IFRAMES or role == "StaticText" or backend is None or dom.tags.get(backend) in NO_CLICK_TAGS:
            return None
        focus = props.get("focusable") in (True, "true")
        if not node.ignored and role in CLICK_ROLES and name and (focus or backend in dom.clickable):
            return _inside(node, by_id(frame), signals_of(frame))
        hand, handler, listener = backend in dom.pointer, backend in dom.handlers, backend in dom.clickable
        if not (hand or handler or listener) or page_sized(backend, frame):
            return None
        inside = _inside(node, by_id(frame), signals_of(frame))
        if not (inside.texts or inside.picture or (name and inside.controls == 0)):
            return None
        if not hand:
            # A container that handles the clicks of the clickable things it holds (React's root does) is not
            # one thing to click
            if inside.signals or (not handler and inside.controls > MAX_LISTENER_CONTROLS):
                return None
        return inside

    def walk(node: Any, depth: int, parent_role: str, parent_name: str, frame: Frame, context: str) -> None:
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
        if role == "DisclosureTriangle":  # a <summary>
            role = "button"
        editor = _is_editor(role, props)
        if editor:
            role = "textbox"

        # Clickable by its script. Chrome leaves a plain div out of the tree (ignored), so this comes first.
        inside = clickable(node, role, name, props, backend, frame)
        if inside is not None:
            mark, chars = len(lines), counter["chars"]
            text = "" if name else (inside.texts[0] if inside.texts else "")
            kind = "clickable" if node.ignored or role in GENERIC else f"clickable {'img' if role == 'image' else role}"
            ref = ""
            if shown:
                ref = ref_for(node, frame, kind, name, text, context)
                head = f'{kind} "{name}"' if name else kind
                tail = src_of(backend, frame) if role in ("image", "img") else ""
                if props.get("selected") in (True, "true"):
                    tail += " (selected)"
                if props.get("expanded") in (True, "true"):
                    tail += " (expanded)"
                emit(depth, f"{head} [{ref}]{tail}")
            header = len(lines) > mark
            inner = name or " ".join(inside.texts)
            for child in children:
                walk(child, depth + 1, "button" if name else role, name, frame, inner)
            if header:
                if not name and len(lines) == mark + 1 and not cut["done"]:
                    # One without a name that shows nothing under it is left out, with its ref
                    lines.pop()
                    counter["chars"] = chars
                    del refs[ref], entries[ref]
                    book.retract(ref)
                else:
                    label(ref, head + tail, mark)
            return

        if node.ignored or role in ("RootWebArea", "WebArea", "none", "presentation"):
            for child in children:
                walk(child, depth, parent_role, parent_name, frame, context)
            return

        if role in IFRAMES:
            inner_frame = frame.children.get(backend) if backend is not None else None
            if inner_frame is None or not inner_frame.nodes:
                return
            # An iframe that shows nothing is left out with its line
            mark, chars = len(lines), counter["chars"]
            if shown:
                emit(depth, f'iframe "{name}"' if name else "iframe")
            header = len(lines) > mark
            walk(inner_frame.nodes[0], depth + 1, "", "", inner_frame, name or context)
            if header and len(lines) == mark + 1 and not cut["done"]:
                lines.pop()
                counter["chars"] = chars
            return

        if role == "StaticText":
            repeated = parent_role in INTERACTIVE | {"heading", "button"} and name.lower() in parent_name.lower()
            if name and shown and not repeated:
                emit(depth, ("- " if parent_role == "listitem" else "") + name)
                if backend is not None:
                    texts.append((name, Ref(backend, frame.id)))
            return
        if role in ("ListMarker", "InlineTextBox", "LineBreak"):
            return

        if role == "heading":
            if shown:
                level = props.get("level")
                emit(depth, f'heading "{name}"' + (f" [h{int(level)}]" if isinstance(level, (int, float)) else ""))
            for child in children:
                walk(child, depth + 1, role, name, frame, context)
            return

        if role in ("image", "img"):
            if shown:
                emit(depth, f'img "{name}"' + src_of(backend, frame))
                if name and backend is not None:
                    texts.append((name, Ref(backend, frame.id)))
            return

        if role in INTERACTIVE:
            mark = len(lines)
            ref = ""
            if shown:
                ref = ref_for(node, frame, role, name, context=context)
                head = f'{role} "{name}"'
                tail = ""
                if role in TEXT_FIELDS and not editor:  # an editor's text shows under it
                    attrs = dom.attrs.get(backend, {}) if backend is not None else {}
                    value = _value(node.value) or (dom.value.get(backend, "") if backend is not None else "")
                    if attrs.get("type", "").lower() == "password":
                        value = "***" if value else ""
                    if value:
                        tail += f' value="{_clean(value, 120)}"'
                    placeholder = attrs.get("placeholder")
                    if placeholder and not name:
                        tail += f' placeholder="{_clean(placeholder, 80)}"'
                if role in CHECKABLE:
                    checked = props.get("checked")
                    if checked in (True, "true") or (backend is not None and backend in dom.checked):
                        tail += " (checked)"
                    elif checked == "mixed":
                        tail += " (mixed)"
                if role in SELECTABLE and props.get("selected") in (True, "true"):
                    tail += " (selected)"
                if props.get("expanded") in (True, "true"):
                    tail += " (expanded)"
                if props.get("pressed") in (True, "true"):
                    tail += " (pressed)"
                if props.get("disabled") in (True, "true"):
                    tail += " (disabled)"
                if props.get("required") in (True, "true"):
                    tail += " (required)"
                if role == "link":
                    url = props.get("url")
                    if isinstance(url, str) and url.startswith(("http://", "https://")):
                        tail += f" -> {_short_url(url)}"
                emit(depth, f"{head} [{ref}]{tail}")
            header = len(lines) > mark
            for child in children:
                walk(child, depth + 1, role, name, frame, context)
            if header:
                label(ref, head + tail, mark)
            return

        if role in LANDMARKS:
            if shown:
                emit(depth, f'{role} "{name}"' if name else role)
            inner = name
            if not inner:
                inner = " ".join(_inside(node, nodes, set()).texts)
            for child in children:
                walk(child, depth + 1, role, name, frame, inner or context)
            return

        # Everything else is a container: its children tell the story
        for child in children:
            walk(child, depth + (1 if role == "listitem" else 0), role if role == "listitem" else parent_role, name or parent_name, frame, context)

    if ax_nodes:
        walk(ax_nodes[0], 0, "", "", root, "")
    text = "\n".join(lines)
    if cut["done"]:
        text += (
            f"\n[The snapshot was cut off at {max_chars} characters. Scroll down with browser_scroll to see more, "
            "or read the page with browser_read.]"
        )
    if not text.strip():
        text = "(The page shows nothing yet.)"
    # A ref the cut-off kept out of the text is not shown
    shown_refs = {ref: node for ref, node in refs.items() if f"[{ref}]" in text}
    return Snapshot(
        text=text,
        refs=shown_refs,
        entries={ref: entries[ref] for ref in shown_refs},
        texts=texts,
        images=counter["images"],
        cut=cut["done"],
    )


async def _dom_capture(conn: Any) -> tuple[list[Any], list[str]] | None:
    """The DOM snapshot of a renderer: its documents (the iframes it holds included) and their strings."""
    try:
        return await conn.send(cdp.dom_snapshot.capture_snapshot(computed_styles=["cursor"], include_dom_rects=False))
    except Exception:  # noqa: BLE001
        return None


async def script_handlers(conn: Any) -> set[int]:
    """The backend ids of the elements of a renderer's documents that a page framework gave a click handler."""

    async def find() -> set[int]:
        remote, errors = await conn.send(cdp.runtime.evaluate(expression=HANDLERS_JS, object_group=GROUP, return_by_value=False))
        if errors is not None or remote is None or remote.object_id is None:
            return set()
        props = (await conn.send(cdp.runtime.get_properties(object_id=remote.object_id, own_properties=True)))[0]
        objects = [p.value.object_id for p in props if p.name.isdigit() and p.value is not None and p.value.object_id is not None]
        described = await asyncio.gather(*(conn.send(cdp.dom.describe_node(object_id=o)) for o in objects), return_exceptions=True)
        return {int(node.backend_node_id) for node in described if not isinstance(node, BaseException)}

    try:
        return await asyncio.wait_for(find(), HANDLERS_TIMEOUT_S)
    except Exception as err:  # noqa: BLE001
        log.info("the click handlers of a page were left out: %s", type(err).__name__)
        return set()
    finally:
        try:
            await conn.send(cdp.runtime.release_object_group(object_group=GROUP))
        except Exception:  # noqa: BLE001
            pass


async def _viewport(conn: Any) -> tuple[float, float] | None:
    try:
        remote, errors = await conn.send(cdp.runtime.evaluate(expression="[innerWidth, innerHeight]", return_by_value=True))
    except Exception:  # noqa: BLE001
        return None
    if errors is not None or remote is None or not isinstance(remote.value, list) or len(remote.value) != 2:
        return None
    return float(remote.value[0]), float(remote.value[1])


class _FrameLoader:
    """Loads the documents of the iframes a frame shows, and theirs, within the limits."""

    def __init__(self, frames: Frames, targets: dict[str, Any], main_capture: Any, main_handlers: set[int], visible: tuple[float, float] | None):
        self.frames = frames
        self.targets = targets
        self.captures: dict[str | None, Any] = {None: main_capture}
        self.handlers: dict[str | None, set[int]] = {None: main_handlers}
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
        if child_target not in self.handlers:
            self.handlers[child_target] = await script_handlers(child_conn)
        data = self.captures[child_target]
        dom = DomIndex.from_snapshot(*data, frame=frame_id) if data else DomIndex()
        dom.handlers |= self.handlers[child_target]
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
    tab: Any,
    *,
    page_url: str,
    max_chars: int,
    visible: tuple[float, float] | None = None,
    frames: Frames | None = None,
    book: RefBook | None = None,
) -> Snapshot:
    """A snapshot of the tab's page now; with `frames`, the content of its iframes too."""
    ax_nodes = await tab.send(cdp.accessibility.get_full_ax_tree())
    data = await _dom_capture(tab)
    handlers = await script_handlers(tab)
    dom = DomIndex.from_snapshot(*data) if data else DomIndex()
    dom.handlers |= handlers
    root = Frame(nodes=ax_nodes, dom=dom, url=page_url)
    if frames is not None:
        frames.known = {}
        try:
            targets = await frames.targets()
        except Exception:  # noqa: BLE001
            targets = None
        if targets is not None:
            await _FrameLoader(frames, targets, data, handlers, visible).fill(root, None, 0)
    return build(
        ax_nodes, dom, page_url=page_url, max_chars=max_chars, visible=visible, frames=root.children, book=book, viewport=await _viewport(tab)
    )
