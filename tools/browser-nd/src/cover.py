"""Covers the user's secrets in a screenshot.

Before and after the capture, every document of the page is read as Chrome
lays it out: the page, its same-site iframes (in its own renderer) and its
cross-site iframes (targets of their own), at any depth, through DOMSnapshot,
which also sees shadow roots. Every exact occurrence of a secret's value in a
field's value or in the page's text gets an opaque box over it, labelled with
the secret's handle: a field is covered whole, text where its characters are
(a Range in an isolated world, which the page cannot see), or its whole text
node when that cannot be told. The page itself is never changed.

What cannot be checked makes the screenshot fail (Unsafe) rather than show a
secret: an iframe on the screen whose document could not be read, a secret
whose place could not be found, and a secret typed into a field that does not
show it on a page that draws with a canvas, where the text it shows cannot be
read. Text drawn on a canvas or shown in an image is never readable as text.

Positions: box models of a renderer's nodes are in the viewport of its local
root (the page, or a cross-site iframe); a Range's rects in the viewport of
its own document. Each document gets the map from its viewport to the
screenshot's, through the content boxes of the iframes around it, scaled when
an iframe is.
"""

import base64
import io
import logging
from dataclasses import dataclass, field
from typing import Any

from nodriver import cdp

from frames import Frames
from redact import Redactor

log = logging.getLogger("llmlynx-browser.cover")

GROUP = "llmlynx-cover"
WORLD = "llmlynx-cover"
FRAME_TAGS = {"IFRAME", "FRAME", "OBJECT", "EMBED", "FENCEDFRAME", "PORTAL"}
# A canvas smaller than this draws no text a person could read
MIN_CANVAS_AREA = 32 * 32
# A field smaller than this shows no text
MIN_FIELD_SIZE = 2
# Pixels added around a box, against the edges of letters
PAD = 2
JPEG_QUALITY = 70

# Run on the first text node a secret spans, with the others as arguments: the rects of each occurrence of the
# secret in their text, in the viewport of their document, and its size
EXACT_JS = """function (secret, ...rest) {
  const nodes = [this, ...rest];
  const starts = [];
  let joined = "";
  for (const n of nodes) { starts.push(joined.length); joined += n.data || ""; }
  const at = (k) => { let j = nodes.length - 1; while (j > 0 && starts[j] > k) j--; return [nodes[j], k - starts[j]]; };
  const rects = [];
  for (let i = joined.indexOf(secret); i !== -1; i = joined.indexOf(secret, i + 1)) {
    const [a, ao] = at(i);
    const [b, bo] = at(i + secret.length - 1);
    const range = this.ownerDocument.createRange();
    range.setStart(a, ao);
    range.setEnd(b, bo + 1);
    for (const r of range.getClientRects()) if (r.width > 0 && r.height > 0) rects.push([r.left, r.top, r.width, r.height]);
  }
  return rects;
}"""


class Unsafe(Exception):
    """The screenshot could show a secret: it is not taken."""


@dataclass
class Typed:
    """A field a secret was typed into (load_secret): its frame (None: the page's main frame) and node."""

    frame: str | None
    backend: int
    handle: str


@dataclass
class Box:
    x: float
    y: float
    w: float
    h: float
    handle: str


@dataclass(frozen=True)
class Map:
    """From a viewport to the screenshot's: x * sx + ox, y * sy + oy."""

    ox: float = 0.0
    oy: float = 0.0
    sx: float = 1.0
    sy: float = 1.0

    def rect(self, x: float, y: float, w: float, h: float) -> tuple[float, float, float, float]:
        return self.ox + x * self.sx, self.oy + y * self.sy, w * self.sx, h * self.sy

    def quad(self, quad: list[float]) -> tuple[float, float, float, float]:
        xs, ys = quad[0::2], quad[1::2]
        return self.rect(min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys))


Rect = tuple[float, float, float, float]


def _clip(rect: Rect, clip: Rect) -> Rect | None:
    x0, y0 = max(rect[0], clip[0]), max(rect[1], clip[1])
    x1, y1 = min(rect[0] + rect[2], clip[0] + clip[2]), min(rect[1] + rect[3], clip[1] + clip[3])
    return (x0, y0, x1 - x0, y1 - y0) if x1 > x0 and y1 > y0 else None


@dataclass
class Found:
    """What a scan found: the boxes to cover, and what makes the screenshot unsafe."""

    boxes: list[Box] = field(default_factory=list)
    gaps: list[str] = field(default_factory=list)
    hidden: list[str] = field(default_factory=list)  # handles of secrets typed into fields that do not show them
    canvases: int = 0  # canvases on the screen


def _rare(data: Any) -> dict[int, Any]:
    if data is None:
        return {}
    values = getattr(data, "value", None)
    if values is None:
        return {int(i): True for i in data.index}
    return {int(i): v for i, v in zip(data.index, values, strict=False)}


class Scan:
    """One look at every document of the page, for the secrets of `redactor`."""

    def __init__(self, tab: Any, frames: Frames, redactor: Redactor, typed: list[Typed], viewport: tuple[float, float]):
        self.tab = tab
        self.frames = frames
        self.redactor = redactor
        self.typed = typed
        self.viewport = viewport
        self.found = Found()
        self.targets: dict[str, Any] = {}
        self.worlds: dict[str, int] = {}

    async def run(self) -> Found:
        self.targets = await self.frames.targets()
        width, height = self.viewport
        await self._session(self.tab, None, Map(), (0.0, 0.0, width, height))
        return self.found

    def _gap(self, why: str, clip: "Rect | None") -> None:
        """Something that could not be read: the screenshot cannot be taken while it is on the screen."""
        if clip is None:
            log.info("off the screen, %s", why)
        else:
            self.found.gaps.append(why)

    # --- helpers

    async def _world(self, conn: Any, frame: str) -> int:
        if frame not in self.worlds:
            self.worlds[frame] = await conn.send(cdp.page.create_isolated_world(frame_id=cdp.page.FrameId(frame), world_name=WORLD))
        return self.worlds[frame]

    async def _size(self, conn: Any, frame: str) -> tuple[float, float] | None:
        """The size of the viewport of `frame`'s document."""
        try:
            context = await self._world(conn, frame)
            remote, errors = await conn.send(cdp.runtime.evaluate(expression="[innerWidth, innerHeight]", context_id=context, return_by_value=True))
        except Exception:  # noqa: BLE001
            return None
        if errors is not None or remote is None or not isinstance(remote.value, list) or len(remote.value) != 2:
            return None
        return float(remote.value[0]), float(remote.value[1])

    @staticmethod
    async def _box(conn: Any, backend: int, which: str = "border") -> list[float] | None:
        """A node's box in its local root's viewport; None when it has none (not laid out)."""
        try:
            model = await conn.send(cdp.dom.get_box_model(backend_node_id=cdp.dom.BackendNodeId(backend)))
        except Exception:  # noqa: BLE001
            return None
        return list(getattr(model, which))

    # --- documents

    async def _session(self, conn: Any, target: str | None, root: Map, clip: "Rect | None") -> None:
        """Every document of a renderer's local root (the page, or a cross-site iframe), `root` mapping its viewport;
        `clip` is where it shows on the screen (None: nowhere)."""
        try:
            documents, strings = await conn.send(cdp.dom_snapshot.capture_snapshot(computed_styles=["visibility", "opacity"]))
        except Exception as err:  # noqa: BLE001
            self._gap(f"an iframe could not be read ({type(err).__name__})", clip)
            return
        if documents:
            await self._document(conn, target, root, root, clip, documents, 0, strings)

    async def _document(
        self, conn: Any, target: str | None, root: Map, doc_map: Map, clip: "Rect | None", documents: list[Any], index: int, strings: list[str]
    ) -> None:
        """One document of a renderer: `root` maps its local root's viewport (box models), `doc_map` its own (Ranges)."""
        doc = documents[index]
        nodes, layout = doc.nodes, doc.layout

        def s(i: Any) -> str:
            return strings[i] if isinstance(i, int) and 0 <= i < len(strings) else ""

        frame = s(doc.frame_id)
        backends = [int(b) for b in nodes.backend_node_id]
        names = [s(n) for n in (nodes.node_name or [])]
        types = list(nodes.node_type or [])
        layout_of = {int(n): i for i, n in enumerate(layout.node_index)}

        def bounds(node: int) -> list[float] | None:
            i = layout_of.get(node)
            return list(layout.bounds[i]) if i is not None else None

        def style(node: int) -> list[str]:
            i = layout_of.get(node)
            return [s(v) for v in layout.styles[i]] if i is not None and i < len(layout.styles) else []

        def add(rect: Rect, handle: str) -> None:
            shown = _clip(rect, clip) if clip is not None else None
            if shown is not None:
                self.found.boxes.append(Box(*shown, handle))

        # Fields whose value holds a secret: covered whole
        for rare in (nodes.input_value, nodes.text_value):
            for node, value in _rare(rare).items():
                found = self.redactor.find(s(value))
                if found and node < len(backends):
                    quad = await self._box(conn, backends[node])
                    if quad is not None:
                        add(root.quad(quad), found[0][2])

        # Text: the text nodes as laid out, in document order and joined, so a secret split over elements is found too
        texts = sorted((int(n), i) for i, n in enumerate(layout.node_index) if int(n) < len(types) and types[int(n)] == 3 and layout.text[i] != -1)
        spans: list[tuple[int, int, int]] = []  # node, start, end in the joined text
        joined = ""
        for node, i in texts:
            piece = s(layout.text[i])
            spans.append((node, len(joined), len(joined) + len(piece)))
            joined += piece
        for start, end, handle in self.redactor.find(joined):
            covered = [backends[node] for node, a, b in spans if a < end and b > start]
            await self._text(conn, frame, root, doc_map, covered, joined[start:end], handle, add, clip)

        # Iframes: same-site ones are documents of this snapshot, cross-site ones targets of their own; all are read
        inside = {int(node): int(doc_index) for node, doc_index in _rare(nodes.content_document_index).items()}
        for node, name in enumerate(names):
            if name not in FRAME_TAGS or node >= len(backends):
                continue
            box = bounds(node)
            if box is None or box[2] < 1 or box[3] < 1:
                continue  # not laid out: shows nothing
            quad = await self._box(conn, backends[node], "content")
            if quad is None:
                continue
            rect = root.quad(quad)
            child_clip = _clip(rect, clip) if clip is not None else None
            if node in inside:
                child = inside[node]
                child_frame = s(documents[child].frame_id)
                await self._document(conn, target, root, await self._map(conn, child_frame, rect, root), child_clip, documents, child, strings)
                continue
            try:
                described = await conn.send(cdp.dom.describe_node(backend_node_id=cdp.dom.BackendNodeId(backends[node])))
            except Exception:  # noqa: BLE001
                self._gap("an iframe could not be read", child_clip)
                continue
            child_frame = str(described.frame_id) if described.frame_id else None
            if not child_frame:
                continue  # nothing loaded in it
            if child_frame not in self.targets:
                self._gap("an iframe's page could not be reached", child_clip)
                continue
            child_conn = self.frames.connect(child_frame, self.targets[child_frame])
            await self._session(child_conn, child_frame, await self._map(child_conn, child_frame, rect, root), child_clip)

        # Typed fields that do not show their text themselves: hidden, see through, or put far off the page
        for typed in self.typed:
            if (typed.frame is None) != (index == 0 and target is None) or (typed.frame is not None and typed.frame != frame):
                continue
            if typed.backend not in backends:
                continue  # gone with its page
            node = backends.index(typed.backend)
            box, styles = bounds(node), style(node)
            if (
                box is None
                or box[2] < MIN_FIELD_SIZE
                or box[3] < MIN_FIELD_SIZE
                or box[0] + box[2] <= 0
                or box[1] + box[3] <= 0
                or (len(styles) > 0 and styles[0] == "hidden")
                or (len(styles) > 1 and styles[1] == "0")
            ):
                self.found.hidden.append(typed.handle)

        # Canvases on the screen, which could show what such a field holds
        if self.typed and clip is not None:
            for node, name in enumerate(names):
                box = bounds(node) if name == "CANVAS" else None
                if box is not None and box[2] * box[3] >= MIN_CANVAS_AREA and node < len(backends):
                    quad = await self._box(conn, backends[node])
                    if quad is not None and _clip(root.quad(quad), clip) is not None:
                        self.found.canvases += 1

    async def _map(self, conn: Any, frame: str, rect: Rect, root: Map) -> Map:
        """The map of the viewport of `frame`'s document, which shows in `rect` on the screen: scaled when its iframe is."""
        size = await self._size(conn, frame)
        sx = rect[2] / size[0] if size and size[0] > 0 else root.sx
        sy = rect[3] / size[1] if size and size[1] > 0 else root.sy
        return Map(rect[0], rect[1], sx, sy)

    async def _text(
        self, conn: Any, frame: str, root: Map, doc_map: Map, nodes: list[int], shown: str, handle: str, add: Any, clip: "Rect | None"
    ) -> None:
        """Covers a secret, written as `shown`, in the text nodes `nodes`: where its characters are, else the nodes whole."""
        value = shown
        rects: list[Rect] = []
        try:
            context = await self._world(conn, frame)
            objects = []
            for backend in nodes:
                remote = await conn.send(cdp.dom.resolve_node(backend_node_id=cdp.dom.BackendNodeId(backend), object_group=GROUP, execution_context_id=context))
                objects.append(remote.object_id)
            if objects and all(objects):
                result, errors = await conn.send(
                    cdp.runtime.call_function_on(
                        function_declaration=EXACT_JS,
                        object_id=objects[0],
                        arguments=[cdp.runtime.CallArgument(value=value)] + [cdp.runtime.CallArgument(object_id=o) for o in objects[1:]],
                        return_by_value=True,
                    )
                )
                if errors is None and result is not None and isinstance(result.value, list):
                    rects = [doc_map.rect(*r) for r in result.value if isinstance(r, list) and len(r) == 4]
        except Exception as err:  # noqa: BLE001
            log.info("exact places of a secret not found: %s", type(err).__name__)
        finally:
            try:
                await conn.send(cdp.runtime.release_object_group(object_group=GROUP))
            except Exception:  # noqa: BLE001
                pass
        if not rects:
            # Whitespace the page collapsed, or a node the script cannot reach: the nodes whole
            for backend in nodes:
                try:
                    quads = await conn.send(cdp.dom.get_content_quads(backend_node_id=cdp.dom.BackendNodeId(backend)))
                except Exception:  # noqa: BLE001
                    quads = []
                rects += [root.quad(list(q)) for q in quads]
        if not rects:
            self._gap("a secret shows where its place could not be found", clip)
            return
        for rect in rects:
            add(rect, handle)


async def scan(tab: Any, frames: Frames, redactor: Redactor, typed: list[Typed], viewport: tuple[float, float]) -> Found:
    """Where the secrets of `redactor` show on the page now, and what could not be checked."""
    return await Scan(tab, frames, redactor, typed, viewport).run()


def verdict(found: Found) -> str | None:
    """Why a screenshot with `found` could show a secret; None when it cannot."""
    if found.gaps:
        return f"The screenshot was not taken: {found.gaps[0]}, so a secret on it could not be covered."
    if found.hidden and found.canvases:
        return (
            f"The screenshot was not taken: the secret {found.hidden[0]} was filled into a field that does not show it "
            "on a page that draws with a canvas, which could show it where it cannot be covered."
        )
    return None


def merge(boxes: list[Box]) -> list[Box]:
    """The boxes, those of one secret that touch on one line joined, so that each place gets one label."""
    out: list[Box] = []
    for box in sorted(boxes, key=lambda b: (round(b.y), b.x)):
        last = out[-1] if out else None
        if (
            last is not None
            and last.handle == box.handle
            and abs(last.y - box.y) <= 2
            and abs(last.h - box.h) <= 2
            and box.x <= last.x + last.w + 2
        ):
            right = max(last.x + last.w, box.x + box.w)
            top, bottom = min(last.y, box.y), max(last.y + last.h, box.y + box.h)
            out[-1] = Box(last.x, top, right - last.x, bottom - top, box.handle)
        else:
            out.append(box)
    return out


def paint(data: str, boxes: list[Box], viewport: tuple[float, float]) -> str:
    """The JPEG `data` (base64) with an opaque box over each of `boxes` (in CSS pixels), labelled with its handle."""
    from PIL import Image, ImageDraw, ImageFont

    image = Image.open(io.BytesIO(base64.b64decode(data))).convert("RGB")
    scale_x = image.width / viewport[0] if viewport[0] else 1.0
    scale_y = image.height / viewport[1] if viewport[1] else 1.0
    draw = ImageDraw.Draw(image)
    for box in merge(boxes):
        x0 = max(0, int(box.x * scale_x) - PAD)
        y0 = max(0, int(box.y * scale_y) - PAD)
        x1 = min(image.width - 1, int((box.x + box.w) * scale_x + 0.999) + PAD)
        y1 = min(image.height - 1, int((box.y + box.h) * scale_y + 0.999) + PAD)
        if x1 <= x0 or y1 <= y0:
            continue
        draw.rectangle([x0, y0, x1, y1], fill=(17, 17, 17))
        size = max(8, min(14, int((y1 - y0) * 0.6)))
        font = ImageFont.load_default(size)
        if draw.textlength(box.handle, font=font) <= x1 - x0 - 6:
            draw.text((x0 + 4, y0 + (y1 - y0 - size) / 2 - 1), box.handle, fill=(235, 235, 235), font=font)
    out = io.BytesIO()
    image.save(out, "JPEG", quality=JPEG_QUALITY)
    return base64.b64encode(out.getvalue()).decode("ascii")
