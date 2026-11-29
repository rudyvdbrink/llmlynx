"""Tells a challenge or block page from content, for pages and downloads.

Sites that refuse a visitor answer with a status, a challenge page
(Cloudflare, DataDome, PerimeterX, Akamai and the like) or an empty body. The
tools then say so in one line instead of returning the challenge's text.
"""

import re

# Text a challenge page shows, or markup it carries. Case does not matter.
CHALLENGE_MARKERS = [
    r"just a moment\.\.\.",
    r"checking your browser before accessing",
    r"verify(ing)? (that )?you are (a )?human",
    r"enable javascript and cookies to continue",
    r"attention required! \| cloudflare",
    r"cf-chl-|/cdn-cgi/challenge-platform/|challenges\.cloudflare\.com",
    r"captcha-delivery\.com|datadome",
    r"px-captcha|perimeterx|press & hold",
    r"errors\.edgesuite\.net|reference #\d+\.[0-9a-f]+\.\d+\.[0-9a-f]+",
    r"access denied.{0,80}you don'?t have permission to access",
    r"pardon our interruption",
    r"bot detection|are you a robot\?|unusual traffic from your (computer )?network",
    r"request blocked\b",
    r"ddos-guard",
]
CHALLENGE = re.compile("|".join(f"(?:{m})" for m in CHALLENGE_MARKERS), re.IGNORECASE | re.DOTALL)


# A page with this much visible text is a page, whatever widgets its markup holds
PAGE_TEXT_CHARS = 400


def is_challenge(title: str, text: str, html: str = "") -> bool:
    """True when the page's title or visible text is a challenge, or its markup is and it shows almost no text."""
    if CHALLENGE.search(f"{title}\n{text[:3000]}"):
        return True
    return len(text.strip()) < PAGE_TEXT_CHARS and bool(CHALLENGE.search(html[:20000]))


def blocked_reason(status: int | None, title: str, text: str, html: str = "") -> str | None:
    """Why the page counts as blocked, in one line, or None when it is a normal page."""
    if is_challenge(title, text, html):
        return "Blocked: the site shows a bot challenge instead of the page."
    if status == 403:
        return "Blocked: the site answered with status 403 (forbidden)."
    if status == 429:
        return "Blocked: the site answered with status 429 (too many requests). Do not ask it again now."
    if status == 503 and not text.strip():
        return "Blocked: the site answered with status 503 and no content."
    if not text.strip() and not html.strip():
        return "Blocked: the page came back empty."
    return None


def refused(status: int | None, content_type: str, body: bytes) -> bool:
    """True when a download was refused: 401, 403, or a challenge page in place of the file."""
    if status in (401, 403):
        return True
    if content_type.startswith("text/html") and body:
        snippet = body[:30000].decode("utf-8", errors="replace")
        return is_challenge("", "", snippet)
    return False
