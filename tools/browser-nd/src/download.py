"""Files from a session's Chrome: a download through the session for
web_fetch (the site sees the session's cookies and Chrome's own fingerprint),
and the files a click starts downloading.

Through the session: a hidden tab navigates to the URL with the Fetch domain
pausing the document response; its body is read as a stream and the request
is then failed, so the tab never renders the file. A click's download lands
in the session's download directory (Browser.setDownloadBehavior), is read
back and deleted.
"""

import asyncio
import base64
import logging
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urljoin, urlsplit

from nodriver import cdp

from fetch import MAX_BYTES, TOO_LARGE, Download, content_type_of, file_name
from sessions import Session
from urlcheck import ToolError, check_url

log = logging.getLogger("llmlynx-browser.download")

TIMEOUT_S = 60
CLICK_WAIT_S = 60
STREAM_CHUNK = 1 << 20


@dataclass
class Tracked:
    guid: str
    url: str
    name: str
    started: float
    state: str = "inProgress"
    received: float = 0
    total: float = 0
    path: str | None = None
    cancelled: bool = False


async def enable(session: Session) -> None:
    """Downloads a click starts land in the session's download directory, with events on."""
    browser = session.live.browser

    def on_begin(event: cdp.browser.DownloadWillBegin, _conn: Any = None) -> None:
        log.info("session %s: download begins: %s", session.id, event.suggested_filename)
        session.downloads[event.guid] = Tracked(event.guid, event.url, event.suggested_filename, time.monotonic())

    def on_progress(event: cdp.browser.DownloadProgress, _conn: Any = None) -> None:
        tracked = session.downloads.get(event.guid)
        if tracked is None:
            return
        tracked.received = float(event.received_bytes or 0)
        tracked.total = float(event.total_bytes or 0)
        tracked.state = event.state
        if event.file_path:
            tracked.path = event.file_path
        if tracked.state == "inProgress" and not tracked.cancelled and max(tracked.received, tracked.total) > MAX_BYTES:
            tracked.cancelled = True
            asyncio.create_task(browser.send(cdp.browser.cancel_download(event.guid)))

    browser.add_handler(cdp.browser.DownloadWillBegin, on_begin)
    browser.add_handler(cdp.browser.DownloadProgress, on_progress)
    await browser.send(
        cdp.browser.set_download_behavior(behavior="allow", download_path=str(session.live.download_dir), events_enabled=True)
    )


async def collect(session: Session, since: float, wait_s: float = CLICK_WAIT_S) -> tuple[list[Download], list[str]]:
    """The downloads that began at or after `since`, once they finish, read back and deleted. Also the notes about ones that did not."""
    await asyncio.sleep(0.3)
    mine = [t for t in session.downloads.values() if t.started >= since]
    if not mine:
        return [], []
    deadline = time.monotonic() + wait_s
    while any(t.state == "inProgress" for t in mine) and time.monotonic() < deadline:
        await asyncio.sleep(0.2)
    files: list[Download] = []
    notes: list[str] = []
    download_dir = Path(session.live.download_dir)
    for tracked in mine:
        session.downloads.pop(tracked.guid, None)
        if tracked.cancelled:
            notes.append(f"The download of {tracked.name} was stopped: {TOO_LARGE}")
            continue
        if tracked.state != "completed":
            notes.append(f"The download of {tracked.name} did not finish within {int(wait_s)} seconds.")
            try:
                await session.live.browser.send(cdp.browser.cancel_download(tracked.guid))
            except Exception:  # noqa: BLE001
                pass
            continue
        path = Path(tracked.path) if tracked.path else download_dir / tracked.name
        try:
            data = path.read_bytes()
        except OSError:
            notes.append(f"The download of {tracked.name} left no file.")
            continue
        finally:
            path.unlink(missing_ok=True)
        if len(data) > MAX_BYTES:
            notes.append(f"The download of {tracked.name} was dropped: {TOO_LARGE}")
            continue
        name = tracked.name or file_name(None, tracked.url, "application/octet-stream")
        files.append(Download(url=tracked.url, status=200, type=guess_type(name), name=name, data=data, via="click"))
    # Whatever else is left in the directory is not kept either
    for stray in download_dir.iterdir() if download_dir.exists() else []:
        try:
            stray.unlink()
        except OSError:
            pass
    return files, notes


def guess_type(name: str) -> str:
    import mimetypes

    return (mimetypes.guess_type(name)[0] or "application/octet-stream").lower()


async def cookies_for(session: Session, url: str) -> bool:
    """True when the session's Chrome holds cookies it would send to `url`."""
    host = (urlsplit(url).hostname or "").lower()
    if not host:
        return False
    try:
        cookies = await session.live.browser.send(cdp.storage.get_cookies())
    except Exception:  # noqa: BLE001
        return False
    return any(cookie_matches(cookie.domain or "", host) for cookie in cookies)


def cookie_matches(domain: str, host: str) -> bool:
    """True when a cookie of `domain` (with or without its leading dot) would go to `host`."""
    bare = domain.lower().lstrip(".")
    if not bare:
        return False
    return host == bare or host.endswith("." + bare)


async def via_session(session: Session, url: str, *, timeout: float = TIMEOUT_S) -> Download:
    """Downloads `url` through the session's Chrome: a hidden tab, the body taken before it renders."""
    url = await check_url(url)
    browser = session.live.browser
    target_id = await browser.send(cdp.target.create_target("about:blank", background=True))
    await browser.update_targets()
    tab = next((t for t in browser.targets if t.target.target_id == target_id), None)
    if tab is None:
        raise ToolError("The browser could not open a tab for the download.")
    loop = asyncio.get_running_loop()
    done: asyncio.Future[None] = loop.create_future()
    body = bytearray()
    meta: dict[str, Any] = {}

    async def finish(exc: Exception | None = None) -> None:
        if done.done():
            return
        if exc is None:
            done.set_result(None)
        else:
            done.set_exception(exc)

    async def on_paused(event: cdp.fetch.RequestPaused, _tab: Any = None) -> None:
        if done.done():
            return
        if event.resource_type != cdp.network.ResourceType.DOCUMENT:
            await tab.send(cdp.fetch.continue_request(event.request_id))
            return
        status = int(event.response_status_code or 0)
        headers = {h.name.lower(): h.value for h in event.response_headers or []}
        if event.response_error_reason is not None:
            await finish(ToolError(f"The file could not be downloaded ({event.response_error_reason.value})."))
            return
        if 300 <= status < 400 and headers.get("location"):
            try:
                await check_url(urljoin(event.request.url, headers["location"]))
            except ToolError as err:
                await finish(err)
                await tab.send(cdp.fetch.fail_request(event.request_id, cdp.network.ErrorReason.BLOCKED_BY_CLIENT))
                return
            await tab.send(cdp.fetch.continue_request(event.request_id))
            return
        try:
            declared = headers.get("content-length")
            if declared and declared.isdigit() and int(declared) > MAX_BYTES:
                raise ToolError(TOO_LARGE)
            handle = await tab.send(cdp.fetch.take_response_body_as_stream(event.request_id))
            while True:
                base64_encoded, data, eof = await tab.send(cdp.io.read(handle, size=STREAM_CHUNK))
                chunk = base64.b64decode(data) if base64_encoded else data.encode("utf-8")
                body.extend(chunk)
                if len(body) > MAX_BYTES:
                    raise ToolError(TOO_LARGE)
                if eof:
                    break
            try:
                await tab.send(cdp.io.close(handle))
            except Exception:  # noqa: BLE001
                pass
            meta.update(status=status, headers=headers, url=event.request.url)
            await finish(None)
        except ToolError as err:
            await finish(err)
        except Exception as err:  # noqa: BLE001
            log.warning("download through session failed: %s", err)
            await finish(ToolError("The file could not be downloaded through the browser."))
        finally:
            try:
                await tab.send(cdp.fetch.fail_request(event.request_id, cdp.network.ErrorReason.ABORTED))
            except Exception:  # noqa: BLE001
                pass

    tab.add_handler(cdp.fetch.RequestPaused, on_paused)
    try:
        pattern = cdp.fetch.RequestPattern(url_pattern="*", resource_type=cdp.network.ResourceType.DOCUMENT, request_stage=cdp.fetch.RequestStage.RESPONSE)
        await tab.send(cdp.fetch.enable(patterns=[pattern]))

        async def go() -> None:
            try:
                _frame, _loader, error, _ = await tab.send(cdp.page.navigate(url))
            except Exception:  # noqa: BLE001
                return
            if error and not done.done():
                await asyncio.sleep(0.5)  # the body may still be arriving through the handler
                if not done.done() and not body:
                    await finish(ToolError(f"The file could not be downloaded ({str(error).replace('net::', '')})."))

        nav = asyncio.create_task(go())
        try:
            await asyncio.wait_for(done, timeout)
        except TimeoutError:
            raise ToolError(f"The download took longer than {int(timeout)} seconds and was stopped.") from None
        finally:
            nav.cancel()
    finally:
        try:
            await tab.send(cdp.fetch.disable())
        except Exception:  # noqa: BLE001
            pass
        try:
            await browser.send(cdp.target.close_target(target_id))
        except Exception:  # noqa: BLE001
            pass
        try:
            await tab.aclose()
        except Exception:  # noqa: BLE001
            pass
    headers = meta.get("headers", {})

    class _Headers(dict):
        def get(self, key: str, default: Any = None) -> Any:  # noqa: D102
            return super().get(key.lower(), default)

    content_type = content_type_of(_Headers(headers))  # type: ignore[arg-type]
    final_url = meta.get("url", url)
    return Download(
        url=final_url,
        status=int(meta.get("status", 0)),
        type=content_type,
        name=file_name(headers.get("content-disposition"), final_url, content_type),
        data=bytes(body),
        via="session",
    )
