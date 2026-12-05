"""MCP server (stateless Streamable HTTP on POST /mcp) for llmlynx's browser
tools: a real Chromium per chat, driven through nodriver, plus the
direct download for web_fetch. Every /mcp request needs the bearer token
from MCP_AUTH_TOKEN. GET /health answers without one.

The `user` and `session` arguments are the ids the app adds to every call
from its own record of the chat; the model never sees them. `max_chars` is
the most characters of text the app wants back.

PUT /files?user=...&session=...&name=... (with the token) takes one file for
the chat's open page, its bytes as the body, streamed to disk without a size
limit; it answers with the id browser_upload takes (see uploads.py).
"""

import asyncio
import hashlib
import hmac
import json
import logging
import os
import sys
from collections.abc import Awaitable, Callable
from typing import Annotated, Any
from urllib.parse import parse_qs

import uvicorn
from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError as McpToolError
from mcp.server.transport_security import TransportSecuritySettings
from mcp_types import TextContent
from pydantic import BaseModel, Field

import chrome
import redact
import uploads
from sessions import Manager
from tools import DEFAULT_MAX_CHARS, Tools
from urlcheck import ToolError

PORT = int(os.environ.get("PORT", "8080"))
TOKEN = os.environ.get("MCP_AUTH_TOKEN", "")
# A 20 MB file is about 27 MB as base64
MAX_BODY_BYTES = 40 * 1024 * 1024
# A call may wait up to 2 minutes for a session, then work
CALL_TIMEOUT_S = 170

log = logging.getLogger("llmlynx-browser")

if not TOKEN:
    print("MCP_AUTH_TOKEN is not set; not starting without a token.", file=sys.stderr)
    sys.exit(1)

_digest = lambda s: hashlib.sha256(s).digest()  # noqa: E731
TOKEN_DIGEST = _digest(f"Bearer {TOKEN}".encode())


def env_number(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, "") or default)
    except ValueError:
        return default


manager = Manager(
    chrome.launch,
    idle_minutes=env_number("BROWSER_SESSION_IDLE_MINUTES", 60),
    max_sessions=int(env_number("BROWSER_MAX_SESSIONS", 3)),
    max_per_user=int(env_number("BROWSER_MAX_SESSIONS_PER_USER", 2)),
)
tools = Tools(manager)


def _redacted(out: Any) -> Any:
    """What a tool returns, its text without the user's secrets: what the text was made of was redacted before it was
    cut short; this is for the rest of it."""
    if isinstance(out, str):
        return redact.across_lines(redact.text(out))
    if isinstance(out, list):
        return [TextContent(text=redact.across_lines(redact.text(item.text))) if isinstance(item, TextContent) else item for item in out]
    return out


async def run(name: str, work: Callable[[], Awaitable[Any]], secrets: Any = None) -> Any:
    """Runs a tool's work, with the user's `secrets` taken out of all it says (see redact.py). Errors meant for the
    model become its result; anything else is logged and kept vague."""
    token = redact.CURRENT.set(redact.Redactor(redact.parse(secrets)))
    try:
        async with asyncio.timeout(CALL_TIMEOUT_S):
            return _redacted(await work())
    except ToolError as err:
        raise McpToolError(redact.text(str(err))) from None
    except TimeoutError:
        raise McpToolError("The browser took too long and the call was stopped.") from None
    except Exception:
        log.exception("%s failed", name)
        raise McpToolError("The browser failed at this step.") from None
    finally:
        redact.CURRENT.reset(token)


User = Annotated[str, Field(description="The user's id, from the app")]
Chat = Annotated[str, Field(description="The chat's id, from the app: its browser session")]
MaxChars = Annotated[int, Field(description="Most characters of text to return")]


class SecretArg(BaseModel):
    handle: str
    value: str


Secrets = Annotated[
    list[SecretArg] | None,
    Field(description="The user's secrets, from the app: taken out of all text returned, and covered in screenshots"),
]

server = MCPServer(name="llmlynx-browser", version="2.0.0")


@server.tool(
    description="Downloads a file (at most 20 MB, within 60 seconds) as it is: directly through the egress proxy, or "
    "through the chat's browser session when the site needs it. Returns its URL after redirects, its status, type, "
    "name, size and route as JSON, and the file as an embedded resource.",
    structured_output=False,
)
async def browser_fetch(url: Annotated[str, Field(description="The http or https URL to download")], user: User, session: Chat = "") -> list:
    return await run("browser_fetch", lambda: tools.fetch(url, user, session))


@server.tool(description="Opens a URL in the chat's browser session and returns a snapshot of the page.", structured_output=False)
async def browser_open(
    url: Annotated[str, Field(description="The http or https URL to open")], user: User, session: Chat, max_chars: MaxChars = DEFAULT_MAX_CHARS, secrets: Secrets = None
) -> list:
    return await run("browser_open", lambda: tools.open(url, user, session, max_chars), secrets)


@server.tool(description="A snapshot of the open page: its accessibility tree with refs for the elements to click or type into. "
    "An element keeps its ref while the page is open.", structured_output=False)
async def browser_snapshot(user: User, session: Chat, max_chars: MaxChars = DEFAULT_MAX_CHARS, secrets: Secrets = None) -> list:
    return await run("browser_snapshot", lambda: tools.snapshot(user, session, max_chars), secrets)


@server.tool(
    description="Clicks an element, waits for the page to settle, and returns a new snapshot. The element is its ref, "
    "checked against the words given for it; without a ref, the one element the snapshot shows by those words.",
    structured_output=False,
)
async def browser_click(
    user: User,
    session: Chat,
    ref: Annotated[str, Field(description="The element's ref from the snapshot, such as e12")] = "",
    element: Annotated[str | None, Field(description="The element in words from its snapshot line, such as its name")] = None,
    max_chars: MaxChars = DEFAULT_MAX_CHARS,
    secrets: Secrets = None,
) -> list:
    return await run("browser_click", lambda: tools.click(ref, user, session, max_chars, element), secrets)


@server.tool(
    description="Clicks a point of the open page's viewport, in the pixels of a screenshot, waits for the page to settle, "
    "and returns a new snapshot. For what the snapshot has no element for, such as a map or a canvas.",
    structured_output=False,
)
async def browser_click_point(
    x: Annotated[float, Field(description="Pixels from the left of the screenshot")],
    y: Annotated[float, Field(description="Pixels from the top of the screenshot")],
    user: User,
    session: Chat,
    max_chars: MaxChars = DEFAULT_MAX_CHARS,
    secrets: Secrets = None,
) -> list:
    return await run("browser_click_point", lambda: tools.click_point(x, y, user, session, max_chars), secrets)


@server.tool(description="Types text into the element with this ref, replacing what it holds; with submit, presses Enter after.", structured_output=False)
async def browser_type(
    ref: Annotated[str, Field(description="A ref from the last snapshot")],
    text: Annotated[str, Field(description="The text to type, or the option to pick from a list")],
    user: User,
    session: Chat,
    submit: Annotated[bool, Field(description="Press Enter after typing")] = False,
    element: Annotated[str | None, Field(description="The field in words from its snapshot line, such as its name")] = None,
    max_chars: MaxChars = DEFAULT_MAX_CHARS,
    secrets: Secrets = None,
) -> list:
    return await run("browser_type", lambda: tools.type(ref, text, submit, user, session, max_chars, element), secrets)


@server.tool(
    description="Types one of the user's secrets into the element with this ref, replacing what it holds; with submit, "
    "presses Enter after. What it returns names the secret by its handle: its value never shows.",
    structured_output=False,
)
async def browser_type_secret(
    ref: Annotated[str, Field(description="A ref from the last snapshot")],
    handle: Annotated[str, Field(description="The secret's handle")],
    value: Annotated[str, Field(description="The secret's value, from the app")],
    user: User,
    session: Chat,
    submit: Annotated[bool, Field(description="Press Enter after typing")] = False,
    element: Annotated[str | None, Field(description="The field in words from its snapshot line, such as its name")] = None,
    max_chars: MaxChars = DEFAULT_MAX_CHARS,
    secrets: Secrets = None,
) -> list:
    # The secret typed is taken out of what comes back, also when the app did not list it
    listed = list(secrets or []) + [SecretArg(handle=handle, value=value)]
    return await run("browser_type_secret", lambda: tools.type_secret(ref, handle, value, submit, user, session, max_chars, element), listed)


@server.tool(description="Presses a key on the open page: Enter, Escape, Tab, ArrowDown, ArrowUp and such.", structured_output=False)
async def browser_key(
    key: Annotated[str, Field(description="The key")], user: User, session: Chat, max_chars: MaxChars = DEFAULT_MAX_CHARS, secrets: Secrets = None
) -> list:
    return await run("browser_key", lambda: tools.key(key, user, session, max_chars), secrets)


@server.tool(description="Scrolls the open page one screen down or up and returns a snapshot of what is visible now.", structured_output=False)
async def browser_scroll(
    direction: Annotated[str, Field(description="down or up")], user: User, session: Chat, max_chars: MaxChars = DEFAULT_MAX_CHARS, secrets: Secrets = None
) -> list:
    return await run("browser_scroll", lambda: tools.scroll(direction, user, session, max_chars), secrets)


@server.tool(description="Scrolls to the end of the open page and returns its text with its links, paged.", structured_output=False)
async def browser_read(
    user: User,
    session: Chat,
    start: Annotated[int, Field(description="Character to start at, for long pages. Default 0")] = 0,
    max_chars: MaxChars = DEFAULT_MAX_CHARS,
    secrets: Secrets = None,
) -> list:
    return await run("browser_read", lambda: tools.read(start, max_chars, user, session), secrets)


@server.tool(
    description="A screenshot of the open page's viewport, as a JPEG image, with the user's secrets covered wherever they "
    "show. Not taken when that cannot be made sure of.",
    structured_output=False,
)
async def browser_screenshot(user: User, session: Chat, max_chars: MaxChars = DEFAULT_MAX_CHARS, secrets: Secrets = None) -> list:
    return await run("browser_screenshot", lambda: tools.screenshot(user, session), secrets)


class UploadArg(BaseModel):
    id: str = Field(description="The id PUT /files answered with")
    path: str = Field(default="", description="The file's path in the chat's sandbox, for a page that asks for a folder")


@server.tool(
    description="Gives the open page files sent with PUT /files: to the file choice it asks for; or, by a ref, to that "
    "file field, to the file choice that clicking that button opens, or dropped on that area. Waits while the page "
    "uploads them and returns a new snapshot.",
    structured_output=False,
)
async def browser_upload(
    files: Annotated[list[UploadArg], Field(description="The files, in order")],
    user: User,
    session: Chat,
    ref: Annotated[str, Field(description="A ref from the last snapshot; none for the file choice the page asks for")] = "",
    element: Annotated[str | None, Field(description="The element in words from its snapshot line, such as its name")] = None,
    max_chars: MaxChars = DEFAULT_MAX_CHARS,
    secrets: Secrets = None,
) -> list:
    chosen = [{"id": f.id, "path": f.path} for f in files]
    return await run("browser_upload", lambda: tools.upload(chosen, ref, element, user, session, max_chars), secrets)


@server.tool(description="Goes back to the previous page of the session and returns a snapshot.", structured_output=False)
async def browser_back(user: User, session: Chat, max_chars: MaxChars = DEFAULT_MAX_CHARS, secrets: Secrets = None) -> list:
    return await run("browser_back", lambda: tools.back(user, session, max_chars), secrets)


@server.tool(description="Ends the chat's browser session, destroying its cookies and files. For when the chat is deleted.", structured_output=False)
async def session_end(user: User, session: Chat) -> str:
    return await run("session_end", lambda: tools.session_end(user, session))


@server.tool(description="Ends every browser session of the user. For when the user is deleted.", structured_output=False)
async def user_end(user: User) -> str:
    return await run("user_end", lambda: tools.user_end(user))


async def _respond(send: Any, status: int, body: dict) -> None:
    payload = json.dumps(body).encode()
    await send({"type": "http.response.start", "status": status, "headers": [(b"content-type", b"application/json")]})
    await send({"type": "http.response.body", "body": payload})


async def _take_file(scope: dict, receive: Any, send: Any) -> Any:
    """PUT /files: one file for the chat's open page, written to disk as it comes (see uploads.py)."""
    query = parse_qs(scope.get("query_string", b"").decode("utf-8", "replace"))
    user, chat, name = (query.get(key, [""])[0] for key in ("user", "session", "name"))
    try:
        session = manager.live(user, chat) if user and chat else None
    except ToolError as err:
        return await _respond(send, 403, {"error": str(err)})
    if session is None or session.tab is None or session.live.upload_dir is None:
        return await _respond(send, 409, {"error": "No page is open in the browser. Open one with browser_open first."})
    manager.touch(session)
    writer = uploads.Writer(session.live.upload_dir, name)
    try:
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                writer.abort()
                return None
            body = message.get("body", b"")
            if body:
                writer.write(body)
            if not message.get("more_body"):
                break
        file_id = writer.finish()
    except Exception:
        writer.abort()
        log.exception("a file for the page could not be stored")
        return await _respond(send, 500, {"error": "The browser could not store the file."})
    log.info("session %s: a file for the page, %d bytes", session.id, writer.size)
    manager.touch(session)
    return await _respond(send, 200, {"id": file_id, "name": writer.name, "size": writer.size})


class Guard:
    """Answers /health, starts and stops the sessions with the server, and lets only requests with the token through to
    /mcp and /files."""

    def __init__(self, app: Any):
        self.app = app

    async def __call__(self, scope: dict, receive: Any, send: Any) -> Any:
        if scope["type"] == "lifespan":

            async def receive_with_hooks() -> dict:
                message = await receive()
                if message["type"] == "lifespan.startup":
                    chrome.clear_uploads()
                    await manager.start()
                elif message["type"] == "lifespan.shutdown":
                    await manager.shutdown()
                return message

            return await self.app(scope, receive_with_hooks, send)
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        path = scope["path"]
        if path == "/health" and scope["method"] == "GET":
            return await _respond(send, 200, {"status": "ok", "sessions": len(manager.sessions)})
        files = path == "/files" and scope["method"] == "PUT"
        if path != "/mcp" and not files:
            return await _respond(send, 404, {"error": "Not found"})
        headers = dict(scope["headers"])
        if not hmac.compare_digest(_digest(headers.get(b"authorization", b"")), TOKEN_DIGEST):
            return await _respond(send, 401, {"jsonrpc": "2.0", "error": {"code": -32000, "message": "Unauthorized"}, "id": None})
        if files:
            return await _take_file(scope, receive, send)
        return await self.app(scope, receive, send)


app = server.streamable_http_app(
    stateless_http=True,
    json_response=True,
    max_request_body_size=MAX_BODY_BYTES,
    # The bearer token already keeps out what DNS rebinding could send
    transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False),
    host="0.0.0.0",
)

if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    for noisy in ("nodriver", "websockets", "httpx", "httpcore", "mcp"):
        logging.getLogger(noisy).setLevel(logging.WARNING)
    print(f"llmlynx-browser listening on :{PORT} ({chrome.user_agent()})", flush=True)
    uvicorn.run(Guard(app), host="0.0.0.0", port=PORT, log_level="warning", timeout_graceful_shutdown=10)
