"""The user's secrets in what the browser returns (see the app's server/redact.ts).

Every call carries the user's secrets, handle and value: an agent fills them
into fields of a page (browser_type_secret) without ever seeing them. In text
the tools return, every exact occurrence of a value becomes [secret:HANDLE],
also written as a URL, HTML or JSON writes it (an email address in any case),
and inside URLs once they are decoded, such as an email in a link's query.
That happens where the text is made, before anything cuts it short, so a cut
never leaves part of a secret. A placeholder is never replaced again.
Screenshots are covered in cover.py.

The secrets of the call being served are in CURRENT (set in server.py).
"""

import contextvars
import json
import re
from dataclasses import dataclass
from typing import Any
from urllib.parse import quote, quote_plus, unquote, unquote_plus

PLACEHOLDER = r"\[secret:[A-Za-z][A-Za-z0-9_]*\]"


@dataclass(frozen=True)
class Secret:
    handle: str
    value: str


def placeholder(handle: str) -> str:
    return f"[secret:{handle}]"


# An email address: matched in any case, as sites change the case of its letters
EMAIL = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]+$")
HTML_ENTITIES = {"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}
# Runs of a URL or of other text with at least one percent escape in them: what is decoded and checked again
ENCODED_RUN = re.compile(r"[^\s\"'<>()\[\]{}`]*%[0-9A-Fa-f]{2}[^\s\"'<>()\[\]{}`]*")
# The parts of a URL between its own delimiters
URL_DELIMITERS = re.compile(r"([/?&=#;,:])")


def _lower_hex(encoded: str) -> str:
    return re.sub(r"%[0-9A-F]{2}", lambda m: m.group(0).lower(), encoded)


def forms(value: str) -> list[tuple[str, bool]]:
    """The forms a secret's value is written in, the value itself first: in URLs (percent-encoded, as
    encodeURIComponent and quote do it, with upper or lower case hex, and as a form encodes it), in HTML and in JSON.
    Each is the same value written another way, matched exactly. The flag: an email address, matched in any case."""
    fold = bool(EMAIL.match(value))
    encoded = quote(value, safe="!'()*")  # as encodeURIComponent
    quoted = quote(value, safe="")
    html = "".join(HTML_ENTITIES.get(c, c) for c in value)
    in_json = json.dumps(value, ensure_ascii=False)[1:-1]
    found = [
        value,
        encoded,
        quoted,
        _lower_hex(encoded),
        _lower_hex(quoted),
        quote_plus(value, safe="!'()*"),
        html,
        html.replace("&#39;", "&#x27;"),
        value.replace("@", "&#64;"),
        value.replace("@", "&#x40;"),
        in_json,
        in_json.replace("/", "\\/"),
        # As JSON encoders that keep to ASCII write it, also with slashes escaped (PHP)
        json.dumps(value)[1:-1],
        json.dumps(value)[1:-1].replace("/", "\\/"),
    ]
    return [(form, fold) for form in dict.fromkeys(found) if form]


def decodings(text: str) -> list[str]:
    """What `text` can mean once its percent escapes are decoded, up to three times over (double encoding), with and
    without + for spaces."""
    out: dict[str, None] = {}
    for decode in (unquote, unquote_plus):
        current = text
        for _ in range(3):
            following = decode(current)
            if following == current:
                break
            out[following] = None
            current = following
    return list(out)


class Redactor:
    """Replaces the values of `secrets` in text, in every form (see forms); in text, a run with percent escapes, such as
    a URL, is also checked decoded. Two handles with the same value: the first names it; a longer value that contains a
    shorter one is matched first."""

    def __init__(self, secrets: list[Secret]):
        self.handles: dict[str, str] = {}  # each value as given, and its handle
        self._exact: dict[str, str] = {}
        self._folded: dict[str, str] = {}
        found: list[tuple[str, bool]] = []
        for secret in secrets:
            if not secret.value:
                continue
            self.handles.setdefault(secret.value, secret.handle)
            for form, fold in forms(secret.value):
                table, key = (self._folded, form.lower()) if fold else (self._exact, form)
                if key not in table:
                    table[key] = secret.handle
                    found.append((form, fold))
        found.sort(key=lambda f: len(f[0]), reverse=True)
        alternatives = "|".join(f"(?i:{re.escape(form)})" if fold else re.escape(form) for form, fold in found)
        self.pattern = re.compile(PLACEHOLDER + "|(" + alternatives + ")") if found else None

    def __bool__(self) -> bool:
        return self.pattern is not None

    @property
    def values(self) -> list[str]:
        return list(self.handles)

    def _handle(self, match: str) -> str:
        return self._exact.get(match) or self._folded[match.lower()]

    def _plain(self, text: str) -> str:
        assert self.pattern is not None
        return self.pattern.sub(lambda m: m.group(0) if m.group(1) is None else placeholder(self._handle(m.group(1))), text)

    def _contains(self, text: str) -> bool:
        return self.pattern is not None and any(m.group(1) is not None for m in self.pattern.finditer(text))

    def _found(self, text: str) -> str | None:
        """The reading of `text` that holds a secret: the most decoded first (a longer secret inside it is then whole),
        then `text` as it is."""
        return next((r for r in [*sorted(decodings(text), key=len), text] if self._contains(r)), None)

    def _decoded_run(self, match: re.Match) -> str:
        """A run with percent escapes, such as a URL: each part between its delimiters that holds a secret, as it is or
        decoded, redacted in the reading that has it; a secret over its delimiters, the whole run."""
        run = match.group(0)
        if self._found(run) is None:
            return run
        parts = URL_DELIMITERS.split(run)
        for i in range(0, len(parts), 2):
            found = self._found(parts[i])
            if found is not None:
                parts[i] = self._plain(found)
        rebuilt = "".join(parts)
        whole = self._found(rebuilt)
        return rebuilt if whole is None else self._plain(whole)

    def text(self, text: str) -> str:
        if self.pattern is None or not text or not isinstance(text, str):
            return text
        # Runs with percent escapes first: a shorter secret replaced before would split a longer one encoded in them
        return self._plain(ENCODED_RUN.sub(self._decoded_run, text) if "%" in text else text)

    def find(self, text: str) -> list[tuple[int, int, str]]:
        """Where the secrets are in `text`, in any of their forms: (start, end, handle) of each, in order."""
        if self.pattern is None or not text:
            return []
        return [(m.start(), m.end(), self._handle(m.group(1))) for m in self.pattern.finditer(text) if m.group(1) is not None]

    def handle_of(self, value: str) -> str | None:
        return self.handles.get(value)


NONE = Redactor([])
CURRENT: contextvars.ContextVar[Redactor] = contextvars.ContextVar("llmlynx_secrets", default=NONE)


def parse(items: Any) -> list[Secret]:
    """The secrets of a call's `secrets` argument: a list of {handle, value}; anything else is left out."""
    out: list[Secret] = []
    for item in items or []:
        handle = item.get("handle") if isinstance(item, dict) else getattr(item, "handle", None)
        value = item.get("value") if isinstance(item, dict) else getattr(item, "value", None)
        if isinstance(handle, str) and isinstance(value, str) and handle and value:
            out.append(Secret(handle, value))
    return out


def text(value: str) -> str:
    """`value` without the secrets of the call being served."""
    return CURRENT.get().text(value)


# A snapshot line of an element: its role, its name in quotes, and what follows (see snapshot.py)
ELEMENT_LINE = re.compile(r'^([a-z][a-z ]*?) "(.*?)"(.*)$')


def across_lines(value: str) -> str:
    """`value` without the call's secrets that span lines, such as a snapshot's: a page that shows part of a secret in
    bold puts each part on a line of its own. The text of a line (an element's name, or the line) is joined with the
    next; where a secret spans lines, the first gets the placeholder, and the others lose their part of it."""
    redactor = CURRENT.get()
    if not redactor or "\n" not in value:
        return value
    lines = value.split("\n")
    # Per line: what comes before its text, its text, and what comes after
    parts: list[list[str]] = []
    for line in lines:
        body = line.lstrip(" ")
        indent = line[: len(line) - len(body)]
        element = ELEMENT_LINE.match(body)
        if element:
            parts.append([f'{indent}{element[1]} "', element[2], f'"{element[3]}'])
        elif body.startswith("- "):
            parts.append([indent + "- ", body[2:], ""])  # a list item's text
        else:
            parts.append([indent, body, ""])
    starts, joined = [], ""
    for _, segment, _ in parts:
        starts.append(len(joined))
        joined += segment
    changed = False
    for start, end, handle in reversed(redactor.find(joined)):
        spanned = [i for i, s in enumerate(starts) if s < end and s + len(parts[i][1]) > start]
        if len(spanned) < 2:
            continue  # on one line: taken out already
        changed = True
        for n, i in enumerate(spanned):
            segment = parts[i][1]
            a, b = max(start - starts[i], 0), min(end - starts[i], len(segment))
            parts[i][1] = segment[:a] + (placeholder(handle) if n == 0 else "") + segment[b:]
    if not changed:
        return value
    out = []
    for (before, segment, after), line in zip(parts, lines, strict=True):
        rebuilt = before + segment + after
        # A line of text that was all secret goes
        if not segment.strip() and not after and line.strip():
            continue
        out.append(rebuilt)
    return "\n".join(out)


def cut(value: str, limit: int) -> str:
    """`value` without the call's secrets, then cut to `limit` characters."""
    value = text(value)
    return value if len(value) <= limit else value[: limit - 1] + "…"
