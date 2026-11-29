import asyncio
from dataclasses import dataclass, field

import pytest

import sessions
from sessions import BUSY, REFUSED, Manager
from urlcheck import ToolError


@dataclass
class FakeLive:
    id: str
    closed: bool = False
    tabs: list = field(default_factory=list)

    async def close(self):
        self.closed = True


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


class Launcher:
    def __init__(self, fail_first: int = 0, delay: float = 0):
        self.count = 0
        self.fail_first = fail_first
        self.delay = delay
        self.launched: list[FakeLive] = []

    async def __call__(self):
        self.count += 1
        if self.count <= self.fail_first:
            raise RuntimeError("chrome crashed")
        await asyncio.sleep(self.delay)
        live = FakeLive(f"chrome-{self.count}")
        self.launched.append(live)
        return live


async def settled():
    for _ in range(5):
        await asyncio.sleep(0)


@pytest.fixture
def clock():
    return Clock()


async def make(launcher, clock, **kwargs):
    manager = Manager(launcher, clock=clock, queue_timeout=kwargs.pop("queue_timeout", 0.2), **kwargs)
    await manager.start()
    await settled()
    return manager


@pytest.mark.asyncio
async def test_claim_takes_the_standby_and_warms_a_new_one(clock):
    launcher = Launcher()
    manager = await make(launcher, clock)
    assert launcher.count == 1  # the standby
    session = await manager.acquire("u1", "chat-a")
    assert session.id == "chrome-1" and session.user == "u1" and session.chat == "chat-a"
    await settled()
    assert launcher.count == 2  # a new standby at once
    assert await manager.acquire("u1", "chat-a") is session
    other = await manager.acquire("u1", "chat-b")
    assert other.id == "chrome-2" and other is not session
    await manager.shutdown()


@pytest.mark.asyncio
async def test_another_user_is_refused(clock):
    manager = await make(Launcher(), clock)
    await manager.acquire("u1", "chat-a")
    with pytest.raises(ToolError, match=REFUSED):
        await manager.acquire("u2", "chat-a")
    with pytest.raises(ToolError, match=REFUSED):
        manager.live("u2", "chat-a")
    assert manager.live("u1", "chat-a") is not None
    assert manager.live("u1", "chat-z") is None
    await manager.shutdown()


@pytest.mark.asyncio
async def test_per_user_cap_ends_the_users_own_oldest_idle_session(clock):
    launcher = Launcher()
    manager = await make(launcher, clock, max_sessions=3, max_per_user=2)
    a = await manager.acquire("u1", "a")
    clock.now += 10
    b = await manager.acquire("u1", "b")
    clock.now += 400  # both idle long enough
    c = await manager.acquire("u1", "c")
    assert a.live.closed and not b.live.closed and c.id == "chrome-3"
    assert manager.live("u1", "a") is None
    await manager.shutdown()


@pytest.mark.asyncio
async def test_global_cap_ends_the_oldest_idle_session_of_anyone(clock):
    manager = await make(Launcher(), clock, max_sessions=2, max_per_user=2)
    a = await manager.acquire("u1", "a")
    clock.now += 10
    b = await manager.acquire("u2", "b")
    clock.now += 400
    c = await manager.acquire("u3", "c")
    assert a.live.closed and not b.live.closed and c.user == "u3"
    await manager.shutdown()


@pytest.mark.asyncio
async def test_busy_when_nothing_is_idle(clock):
    manager = await make(Launcher(), clock, max_sessions=1, max_per_user=1, queue_timeout=0.1)
    await manager.acquire("u1", "a")
    clock.now += 60  # used a minute ago: not evictable
    with pytest.raises(ToolError, match=BUSY):
        await manager.acquire("u2", "b")
    await manager.shutdown()


@pytest.mark.asyncio
async def test_a_waiting_claim_gets_the_next_free_session(clock):
    manager = await make(Launcher(), clock, max_sessions=1, max_per_user=1, queue_timeout=2)
    a = await manager.acquire("u1", "a")
    clock.now += 60
    waiting = asyncio.create_task(manager.acquire("u2", "b"))
    await asyncio.sleep(0.05)
    assert not waiting.done()
    await manager.end_chat("u1", "a")
    session = await asyncio.wait_for(waiting, 1)
    assert session.user == "u2" and a.live.closed
    await manager.shutdown()


@pytest.mark.asyncio
async def test_idle_sessions_are_reaped(clock):
    manager = await make(Launcher(), clock, idle_minutes=2)
    a = await manager.acquire("u1", "a")
    clock.now += 60
    assert await manager.reap_once() == 0
    manager.touch(a)
    clock.now += 119
    assert await manager.reap_once() == 0
    clock.now += 2
    assert await manager.reap_once() == 1 and a.live.closed
    await manager.shutdown()


@pytest.mark.asyncio
async def test_a_busy_session_is_not_reaped_or_evicted(clock):
    manager = await make(Launcher(), clock, idle_minutes=1, max_sessions=1, max_per_user=1, queue_timeout=0.1)
    a = await manager.acquire("u1", "a")
    clock.now += 600
    async with a.lock:
        assert await manager.reap_once() == 0
        with pytest.raises(ToolError, match=BUSY):
            await manager.acquire("u2", "b")
    await manager.shutdown()


@pytest.mark.asyncio
async def test_end_chat_and_end_user(clock):
    manager = await make(Launcher(), clock, max_sessions=3, max_per_user=3)
    a = await manager.acquire("u1", "a")
    b = await manager.acquire("u1", "b")
    c = await manager.acquire("u2", "c")
    assert not await manager.end_chat("u2", "a")  # not theirs
    assert await manager.end_chat("u1", "a") and a.live.closed
    assert await manager.end_user("u1") == 1 and b.live.closed and not c.live.closed
    await manager.shutdown()


@pytest.mark.asyncio
async def test_warm_up_retries_a_failed_launch(clock, monkeypatch):
    launcher = Launcher(fail_first=1)
    manager = await make(launcher, clock)
    session = await manager.acquire("u1", "a")
    assert session.id == "chrome-2" and launcher.count >= 2
    await manager.shutdown()


@pytest.mark.asyncio
async def test_warm_up_that_hangs_is_killed_and_retried(clock, monkeypatch):
    monkeypatch.setattr(sessions, "WARMUP_ATTEMPTS", 2)
    launcher = Launcher(delay=0.3)
    manager = Manager(launcher, clock=clock, warmup_timeout=0.05, queue_timeout=0.2)
    await manager.start()
    with pytest.raises(ToolError, match="could not start"):
        await manager.acquire("u1", "a")
    assert launcher.count >= 2  # two attempts failed before the claim gave up; a new standby may be warming
    await manager.shutdown()


@pytest.mark.asyncio
async def test_shutdown_closes_everything(clock):
    launcher = Launcher()
    manager = await make(launcher, clock)
    a = await manager.acquire("u1", "a")
    await settled()
    await manager.shutdown()
    assert a.live.closed and all(live.closed for live in launcher.launched)
