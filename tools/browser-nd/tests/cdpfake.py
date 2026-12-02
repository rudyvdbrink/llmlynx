"""Stand-ins for CDP connections and DOM snapshots, for tests without a browser."""

from types import SimpleNamespace


class FakeConn:
    """A connection that answers each CDP method from `answers` (a value, or a function of the params) and logs what it was sent."""

    def __init__(self, name, answers, log):
        self.name = name
        self.answers = answers
        self.log = log
        self.closed = False

    async def send(self, command):
        request = next(command)
        method, params = request["method"], request.get("params") or {}
        self.log.append((self.name, method, params))
        if method not in self.answers:
            raise RuntimeError(f"{self.name} has no answer for {method}")
        answer = self.answers[method]
        return answer(params) if callable(answer) else answer

    async def aclose(self):
        self.closed = True


def rare(pairs):
    """A DOMSnapshot rare data list: node index -> value."""
    return SimpleNamespace(index=[i for i, _ in pairs], value=[v for _, v in pairs])


def document(strings, frame, url, nodes, scroll_y=0.0, values=()):
    """A DOMSnapshot document of `frame`: `nodes` is a list of (backend id, attributes, bounds or None)."""

    def s(text):
        strings.append(text)
        return len(strings) - 1

    attributes = []
    for _, attrs, _ in nodes:
        pairs = []
        for k, v in attrs.items():
            pairs += [s(k), s(v)]
        attributes.append(pairs)
    index = {backend: i for i, (backend, _, _) in enumerate(nodes)}
    boxed = [(i, box) for i, (_, _, box) in enumerate(nodes) if box is not None]
    return SimpleNamespace(
        frame_id=s(frame),
        document_url=s(url),
        base_url=s(url),
        scroll_offset_y=scroll_y,
        nodes=SimpleNamespace(
            backend_node_id=[backend for backend, _, _ in nodes],
            attributes=attributes,
            current_source_url=None,
            input_value=rare([(index[b], s(v)) for b, v in values]),
            input_checked=None,
            is_clickable=None,
        ),
        layout=SimpleNamespace(node_index=[i for i, _ in boxed], bounds=[list(box) for _, box in boxed]),
    )


def target(target_id, attached=True):
    return SimpleNamespace(target_id=target_id, type_="iframe", attached=attached)


def box_model(x, y, width, height, inset=0.0):
    """A box model whose content box is `inset` inside its border box."""

    def quad(x, y, w, h):
        return [x, y, x + w, y, x + w, y + h, x, y + h]

    return SimpleNamespace(
        content=quad(x + inset, y + inset, width - 2 * inset, height - 2 * inset),
        border=quad(x, y, width, height),
    )
