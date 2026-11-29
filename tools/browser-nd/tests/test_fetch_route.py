"""Where browser_fetch runs a download: direct, through the chat's session, or the hint to open the page (see tools.py)."""

import asyncio
from dataclasses import dataclass, field

import pytest

import tools as tools_module
from fetch import Download
from tools import Tools
from urlcheck import ToolError


@dataclass
class FakeSession:
    user: str = "u1"
    chat: str = "chat"
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    id: str = "s1"


class FakeManager:
    def __init__(self, session):
        self.session = session
        self.touched = 0

    def live(self, user, chat):
        return self.session if chat == "chat" else None

    def touch(self, session):
        self.touched += 1


def file(status=200, type_="image/jpeg", data=b"\xff\xd8", via="direct", url="https://pics.example/a.jpg"):
    return Download(url=url, status=status, type=type_, name="a.jpg", data=data, via=via)


@pytest.fixture
def routes(monkeypatch):
    calls = {"direct": 0, "session": 0, "cookies": False, "direct_result": file(), "session_result": file(via="session")}

    async def allow(raw):
        return raw

    async def direct(url, ua, keep_refused=False):
        calls["direct"] += 1
        return calls["direct_result"]

    async def cookies_for(session, url):
        return calls["cookies"]

    async def via_session(session, url):
        calls["session"] += 1
        return calls["session_result"]

    monkeypatch.setattr(tools_module, "check_url", allow)
    monkeypatch.setattr(tools_module, "fetch_direct", direct)
    monkeypatch.setattr(tools_module.downloads, "cookies_for", cookies_for)
    monkeypatch.setattr(tools_module.downloads, "via_session", via_session)
    monkeypatch.setattr(tools_module, "user_agent", lambda: "UA")
    return calls


def about(result):
    import json

    return json.loads(result[0].text)


@pytest.mark.asyncio
async def test_no_session_goes_direct(routes):
    t = Tools(FakeManager(None))
    result = await t.fetch("https://pics.example/a.jpg", "u1", "other-chat")
    assert about(result)["via"] == "direct" and routes == {**routes, "direct": 1, "session": 0}
    assert result[1].resource.mime_type == "image/jpeg"


@pytest.mark.asyncio
async def test_cookies_for_the_site_go_through_the_session(routes):
    routes["cookies"] = True
    t = Tools(FakeManager(FakeSession()))
    result = await t.fetch("https://pics.example/a.jpg", "u1", "chat")
    assert about(result)["via"] == "session" and routes["direct"] == 0 and routes["session"] == 1


@pytest.mark.asyncio
async def test_refused_direct_is_retried_through_the_session(routes):
    routes["direct_result"] = file(status=403, type_="text/html", data=b"<html>no</html>")
    t = Tools(FakeManager(FakeSession()))
    result = await t.fetch("https://pics.example/a.jpg", "u1", "chat")
    assert about(result)["via"] == "session" and routes["direct"] == 1 and routes["session"] == 1


@pytest.mark.asyncio
async def test_refused_direct_without_a_session_tells_the_model_to_open_the_page(routes):
    routes["direct_result"] = file(status=403, type_="text/html", data=b"<html>no</html>")
    t = Tools(FakeManager(None))
    with pytest.raises(ToolError, match="Open the page it is on with browser_open first"):
        await t.fetch("https://pics.example/a.jpg", "u1", "chat-none")
    assert routes["session"] == 0


@pytest.mark.asyncio
async def test_a_challenge_page_counts_as_refused(routes):
    routes["direct_result"] = file(status=200, type_="text/html", data=b"<title>Just a moment...</title>")
    t = Tools(FakeManager(FakeSession()))
    result = await t.fetch("https://pics.example/a.jpg", "u1", "chat")
    assert about(result)["via"] == "session"


@pytest.mark.asyncio
async def test_refused_through_the_session_too(routes):
    routes["direct_result"] = file(status=403, type_="text/html", data=b"")
    routes["session_result"] = file(status=403, type_="text/html", data=b"", via="session")
    t = Tools(FakeManager(FakeSession()))
    with pytest.raises(ToolError, match="also through the browser session"):
        await t.fetch("https://pics.example/a.jpg", "u1", "chat")


@pytest.mark.asyncio
async def test_another_users_chat_is_refused_before_anything_runs(routes):
    class Refusing(FakeManager):
        def live(self, user, chat):
            raise ToolError("This browser session belongs to another chat.")

    t = Tools(Refusing(FakeSession()))
    with pytest.raises(ToolError, match="belongs to another chat"):
        await t.fetch("https://pics.example/a.jpg", "u2", "chat")
    assert routes["direct"] == 0 and routes["session"] == 0
