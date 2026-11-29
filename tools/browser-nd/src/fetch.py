"""The direct download for web_fetch: a plain HTTP GET through the egress
proxy, like today's tools/browser fetch. No browser is involved: the file
comes as it is, at most MAX_BYTES within TIMEOUT_S, following up to
MAX_REDIRECTS redirects, each checked (see urlcheck.py). At most
MAX_PARALLEL downloads run at once; more wait in line.
"""

import asyncio
import os
import re
from dataclasses import dataclass
from urllib.parse import unquote, urljoin, urlsplit

import httpx

from urlcheck import ToolError, check_url

PROXY = os.environ.get("EGRESS_PROXY") or None
MAX_BYTES = 20 * 1024 * 1024
TOO_LARGE = "The file is larger than 20 MB, which is too large."
TIMEOUT_S = 60
MAX_REDIRECTS = 5
MAX_PARALLEL = 4
CHUNK = 256 * 1024

_slots = asyncio.Semaphore(MAX_PARALLEL)

EXTENSIONS = {
    "text/csv": "csv",
    "text/tab-separated-values": "tsv",
    "application/json": "json",
    "application/pdf": "pdf",
    "text/html": "html",
    "text/plain": "txt",
    "text/markdown": "md",
    "application/xml": "xml",
    "text/xml": "xml",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
    "application/vnd.ms-excel": "xls",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
    "application/zip": "zip",
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/svg+xml": "svg",
}


@dataclass
class Download:
    url: str  # after redirects
    status: int
    type: str  # the Content-Type without parameters, lower case
    name: str
    data: bytes
    via: str = "direct"


def file_name(disposition: str | None, url: str, content_type: str) -> str:
    """The file's name: from Content-Disposition, else the last part of the URL's path, with an extension from its type."""
    name = ""
    star = re.search(r"filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)", disposition or "")
    plain = re.search(r'filename\s*=\s*"?([^";]+)"?', disposition or "")
    try:
        if star:
            name = unquote(star.group(1).strip())
        elif plain:
            name = plain.group(1).strip()
        else:
            name = unquote(urlsplit(url).path.split("/")[-1])
    except ValueError:
        name = ""
    name = re.sub(r"[\\/\x00-\x1f]", "", name).strip() or "download"
    extension = EXTENSIONS.get(content_type)
    return f"{name}.{extension}" if extension and "." not in name else name


def content_type_of(headers: httpx.Headers) -> str:
    return (headers.get("content-type") or "application/octet-stream").split(";")[0].strip().lower()


async def read_body(res: httpx.Response) -> bytes:
    """The body, or a ToolError when it is larger than MAX_BYTES (also once unpacked)."""
    declared = res.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > MAX_BYTES:
        raise ToolError(TOO_LARGE)
    chunks: list[bytes] = []
    size = 0
    try:
        async for chunk in res.aiter_bytes(CHUNK):
            size += len(chunk)
            if size > MAX_BYTES:
                raise ToolError(TOO_LARGE)
            chunks.append(chunk)
    except httpx.DecodingError:
        raise ToolError("The server sent the file packed, and it could not be unpacked.") from None
    return b"".join(chunks)


async def download(raw_url: str, user_agent: str, *, keep_refused: bool = False) -> Download:
    """Downloads `raw_url` through the proxy. Throws a ToolError meant for the model.

    With `keep_refused`, a 401 or 403 answer comes back as a Download (its body
    included) instead of an error, so the caller can try another way.
    """
    url = await check_url(raw_url)
    headers = {"User-Agent": user_agent, "Accept": "*/*", "Accept-Encoding": "identity", "Accept-Language": "en-US,en;q=0.9"}
    async with _slots:
        try:
            async with asyncio.timeout(TIMEOUT_S):
                async with httpx.AsyncClient(proxy=PROXY, follow_redirects=False, timeout=httpx.Timeout(30.0), headers=headers) as client:
                    for hop in range(MAX_REDIRECTS + 1):
                        async with client.stream("GET", url) as res:
                            status = res.status_code
                            location = res.headers.get("location")
                            if 300 <= status < 400 and location:
                                if hop >= MAX_REDIRECTS:
                                    raise ToolError("The URL redirects too often.")
                                url = await check_url(urljoin(url, location))
                                continue
                            if status == 429:
                                raise ToolError(
                                    "The server answered with status 429: too many downloads from here. "
                                    "Do not ask it for this file again now; use another source."
                                )
                            content_type = content_type_of(res.headers)
                            if status >= 400 and not (keep_refused and status in (401, 403)):
                                raise ToolError(f"The server answered with status {status}.")
                            data = await read_body(res)
                            name = file_name(res.headers.get("content-disposition"), url, content_type)
                            return Download(url=url, status=status, type=content_type, name=name, data=data)
                    raise ToolError("The URL redirects too often.")
        except ToolError:
            raise
        except TimeoutError:
            raise ToolError(f"The download took longer than {TIMEOUT_S} seconds and was stopped.") from None
        except httpx.ProxyError:
            raise ToolError(f"{urlsplit(url).hostname} cannot be reached from here.") from None
        except httpx.HTTPError as err:
            raise ToolError(f"The file could not be downloaded ({type(err).__name__}).") from None
