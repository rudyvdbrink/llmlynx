"""What the model means to click or type into, and whether a ref is that.

browser_click and browser_type take the element as the model describes it,
in the words of its snapshot line, next to its ref. A ref whose element shows
none of those words is not used: the model misread the snapshot, or mixed up
two refs. Without a ref, the words find the element: a ref'd element with
that name or text, or a text the snapshot shows (see find).
"""

import re
from dataclasses import dataclass
from typing import Any

# Words that say what kind of element it is, or nothing at all: they do not tell one element from another
KIND_WORDS = {
    "button", "buttons", "btn", "link", "links", "field", "fields", "input", "box", "textbox", "searchbox", "combobox",
    "checkbox", "check", "radio", "switch", "toggle", "tab", "menu", "menuitem", "item", "option", "dropdown", "select",
    "list", "row", "entry", "element", "clickable", "icon", "image", "img", "picture", "text", "label", "area", "region",
    "heading", "title", "ref", "control", "thing", "one",
}
STOP_WORDS = {
    "the", "a", "an", "to", "of", "on", "in", "for", "and", "or", "with", "at", "by", "from", "into", "this", "that",
    "it", "its", "my", "your", "our", "their", "his", "her", "is", "be", "click", "clicking", "press", "tap", "open",
    "type", "typing", "enter", "write", "fill", "use", "choose", "pick", "here", "there", "which", "where", "new", "s",
}
REF = re.compile(r"e\d+")


LINE_REF = re.compile(r"\[(e\d+)\]")
QUOTED = re.compile(r'"([^"]+)"|“([^”]+)”')


def parse(element: str) -> tuple[str | None, str]:
    """The ref and the words in what the model gave as element: its words, or its snapshot line, such as
    'button "Send" [e12]', which holds the ref, and the name in quotes."""
    ref = None
    match = LINE_REF.search(element)
    if match:
        ref = match.group(1)
        element = element.replace(match.group(0), " ")
    elif REF.fullmatch(element.strip()):
        return element.strip(), ""
    quoted = QUOTED.search(element)
    if quoted:
        return ref, quoted.group(1) or quoted.group(2)
    return ref, element.strip() if words(element) else ""


def words(text: str) -> list[str]:
    """The words of `text` that can tell one element from another."""
    return [w for w in re.findall(r"\w+", text.lower()) if w not in STOP_WORDS and w not in KIND_WORDS and not REF.fullmatch(w)]


def _shows(shown: str, word: str) -> bool:
    if len(word) <= 2:
        return word in re.findall(r"\w+", shown)
    if word in shown:
        return True
    # Other endings of the same word: emails, archived
    return any(len(word) - cut >= 4 and word[:-cut] in shown for cut in (1, 2))


def fits(element: str, shown: str, name: str = "") -> bool:
    """Whether the model's words for an element fit what the snapshot shows of it. Words that tell nothing apart, such
    as "To" for a mail's recipient field, fit only the element whose name is just those words."""
    wanted = words(element)
    if wanted:
        shown = shown.lower()
        return any(_shows(shown, word) for word in wanted)
    plain = [w for w in re.findall(r"\w+", element.lower()) if w not in KIND_WORDS and not REF.fullmatch(w)]
    return bool(plain) and plain == re.findall(r"\w+", name.lower())


def _norm(text: str) -> str:
    return " ".join(text.strip().strip("\"'“”‘’").lower().split())


@dataclass
class Found:
    """What the model's words found: a ref, or a text with its node."""

    ref: str | None = None
    text: str = ""
    node: Any = None


def find(element: str, entries: dict[str, Any], texts: list[tuple[str, Any]]) -> Found | list[str]:
    """The one element the snapshot shows by these words; else the lines of the elements they could mean.

    An element with a ref whose name or text is the words comes first, then a text the snapshot shows. Words that
    are part of a longer name or text count when nothing shows them whole.
    """
    want = _norm(element)
    if not want:
        return []
    named = [(ref, e) for ref, e in entries.items()]
    for exact in (True, False):

        def match(shown: str, exact: bool = exact) -> bool:
            shown = _norm(shown)
            return shown == want if exact else len(want) >= 3 and want in shown

        refs = [ref for ref, e in named if match(e.name) or (not e.name and match(e.text))]
        if len(refs) == 1:
            return Found(ref=refs[0])
        if len(refs) > 1:
            return [f"{entries[ref].describe()} [{ref}]" for ref in refs[:6]]
        spots = [(text, node) for text, node in texts if match(text)]
        if len(spots) == 1:
            return Found(text=spots[0][0], node=spots[0][1])
        if len(spots) > 1:
            return [f'the text "{text}"' for text, _ in spots[:6]]
    return []
