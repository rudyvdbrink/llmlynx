"""Chat sessions: one Chrome per chat, bound to its user, and one warm standby.

A session is claimed by the first browsing call of a chat, kept alive for
BROWSER_SESSION_IDLE_MINUTES after its last call, and ended when that runs
out, when its chat or user is deleted, or when it is ended to make room for a
new chat (only one idle for at least EVICT_IDLE_S). Every later call must
carry the same user and chat ids; a mismatch is refused and logged. Calls to
one session run one at a time (its lock); calls to different sessions run in
parallel. See chrome.py for what a session's Chrome is.
"""

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

from urlcheck import ToolError

log = logging.getLogger("llmlynx-browser.sessions")

WARMUP_TIMEOUT_S = 30
WARMUP_ATTEMPTS = 3
QUEUE_TIMEOUT_S = 120
EVICT_IDLE_S = 300
REAP_EVERY_S = 30
BUSY = "The browser is busy: every session is in use. Try again in a few minutes."
REFUSED = "This browser session belongs to another chat."
COULD_NOT_START = "The browser could not start. Try again in a moment."


@dataclass
class Session:
    live: Any  # chrome.Live, or a stand-in in tests
    user: str
    chat: str
    created: float
    last_used: float
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    tab: Any = None  # the chat's open page (a nodriver Tab)
    page: Any = None  # its state (page.TabState)
    book: Any = None  # the refs of its page (snapshot.RefBook)
    book_navigations: int = -1  # the page's navigation count when the book was last used: another means a new document
    shown: dict[str, Any] = field(default_factory=dict)  # ref -> its element (snapshot.Entry), in the last snapshot
    texts: list[Any] = field(default_factory=list)  # the texts the last snapshot showed, with their nodes
    last_snapshot: str = ""  # the text of the last snapshot, to tell whether an action changed the page
    mouse: tuple[float, float] = (0.0, 0.0)  # where the mouse pointer is in the tab's viewport
    frames: Any = None  # the iframes of its page (frames.Frames)
    downloads: dict[str, Any] = field(default_factory=dict)  # guid -> download.Tracked
    dialogs: list[str] = field(default_factory=list)  # messages of dialogs the page opened since the last call
    typed: list[Any] = field(default_factory=list)  # the fields the user's secrets were typed into (cover.Typed)
    choosers: Any = None  # the file choices its page asks for (choosers.Watcher)

    @property
    def id(self) -> str:
        return self.live.id

    def idle_for(self, now: float) -> float:
        return now - self.last_used


class Manager:
    def __init__(
        self,
        launch: Callable[[], Awaitable[Any]],
        *,
        idle_minutes: float = 60,
        max_sessions: int = 3,
        max_per_user: int = 2,
        clock: Callable[[], float] = time.monotonic,
        warmup_timeout: float = WARMUP_TIMEOUT_S,
        queue_timeout: float = QUEUE_TIMEOUT_S,
    ):
        self._launch = launch
        self.idle_s = idle_minutes * 60
        self.max_sessions = max(1, max_sessions)
        self.max_per_user = max(1, min(max_per_user, self.max_sessions))
        self.clock = clock
        self.warmup_timeout = warmup_timeout
        self.queue_timeout = queue_timeout
        self._sessions: dict[str, Session] = {}
        self._standby: asyncio.Task | None = None
        self._claim_lock = asyncio.Lock()
        self._freed = asyncio.Event()
        self._reaper: asyncio.Task | None = None
        self._closed = False

    @property
    def sessions(self) -> list[Session]:
        return list(self._sessions.values())

    # --- life cycle

    async def start(self) -> None:
        self._warm_standby()
        self._reaper = asyncio.create_task(self._reap())

    async def shutdown(self) -> None:
        self._closed = True
        if self._reaper:
            self._reaper.cancel()
        for session in self.sessions:
            await self.end(session, "shutdown")
        if self._standby:
            self._standby.cancel()
            try:
                live = await self._standby
                await live.close()
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass

    def _warm_standby(self) -> None:
        if self._closed:
            return
        self._standby = asyncio.create_task(self._warm_up())

    async def _warm_up(self) -> Any:
        """A Chrome ready for the next chat. A warm-up that takes too long is killed and tried again."""
        last: Exception | None = None
        for attempt in range(1, WARMUP_ATTEMPTS + 1):
            try:
                live = await asyncio.wait_for(self._launch(), self.warmup_timeout)
                log.info("standby ready (%s)", live.id)
                return live
            except asyncio.CancelledError:
                raise
            except Exception as err:  # noqa: BLE001
                last = err
                log.warning("warm-up attempt %d failed: %s", attempt, err)
        raise RuntimeError(f"warm-up failed: {last}")

    async def _reap(self) -> None:
        while True:
            await asyncio.sleep(REAP_EVERY_S)
            await self.reap_once()

    async def reap_once(self) -> int:
        """Ends the sessions idle for longer than the idle time; returns how many."""
        now = self.clock()
        ended = 0
        for session in self.sessions:
            if session.idle_for(now) >= self.idle_s and not session.lock.locked():
                await self.end(session, "idle")
                ended += 1
        return ended

    # --- use

    def live(self, user: str, chat: str) -> Session | None:
        """The chat's session, or None. A session of another user or chat is refused."""
        session = self._sessions.get(chat)
        if session is None:
            return None
        if session.user != user:
            log.warning("refused: user %s asked for the session of chat %s, which belongs to another user", user, chat)
            raise ToolError(REFUSED)
        return session

    async def acquire(self, user: str, chat: str) -> Session:
        """The chat's session, claimed from the standby when it has none."""
        session = self.live(user, chat)
        if session is not None:
            return session
        return await self._claim(user, chat)

    def touch(self, session: Session) -> None:
        session.last_used = self.clock()

    def count_of(self, user: str) -> int:
        return sum(1 for s in self._sessions.values() if s.user == user)

    def _room_for(self, user: str) -> bool:
        return len(self._sessions) < self.max_sessions and self.count_of(user) < self.max_per_user

    def _evictable(self, user: str) -> Session | None:
        """The one session that may end to make room: idle long enough, and this user's own when they are at their cap."""
        now = self.clock()
        idle = [s for s in self._sessions.values() if s.idle_for(now) >= EVICT_IDLE_S and not s.lock.locked()]
        if self.count_of(user) >= self.max_per_user:
            idle = [s for s in idle if s.user == user]
        if not idle:
            return None
        return min(idle, key=lambda s: s.last_used)

    async def _claim(self, user: str, chat: str) -> Session:
        async with self._claim_lock:  # first come, first served
            session = self.live(user, chat)
            if session is not None:
                return session
            deadline = self.clock() + self.queue_timeout
            while not self._room_for(user):
                victim = self._evictable(user)
                if victim is not None:
                    await self.end(victim, "to make room")
                    continue
                remaining = deadline - self.clock()
                if remaining <= 0:
                    raise ToolError(BUSY)
                self._freed.clear()
                try:
                    await asyncio.wait_for(self._freed.wait(), remaining)
                except TimeoutError:
                    raise ToolError(BUSY) from None
            live = await self._take_standby()
            now = self.clock()
            session = Session(live, user, chat, now, now)
            self._sessions[chat] = session
            log.info("session %s claimed by chat %s (%d live)", session.id, chat, len(self._sessions))
            return session

    async def _take_standby(self) -> Any:
        task = self._standby
        self._warm_standby()  # the next chat's, at once
        if task is None:
            raise ToolError(COULD_NOT_START)
        try:
            return await task
        except Exception as err:  # noqa: BLE001
            log.error("no standby: %s", err)
            raise ToolError(COULD_NOT_START) from None

    # --- end

    async def end(self, session: Session, reason: str) -> None:
        if self._sessions.get(session.chat) is not session:
            return
        async with session.lock:
            if self._sessions.get(session.chat) is not session:
                return
            del self._sessions[session.chat]
            log.info("session %s of chat %s ends (%s)", session.id, session.chat, reason)
            try:
                if session.frames is not None:
                    await session.frames.close()
                if session.choosers is not None:
                    await session.choosers.close()
                await session.live.close()
            except Exception as err:  # noqa: BLE001
                log.warning("closing session %s failed: %s", session.id, err)
        self._freed.set()

    async def end_chat(self, user: str, chat: str) -> bool:
        session = self._sessions.get(chat)
        if session is None or session.user != user:
            return False
        await self.end(session, "chat deleted")
        return True

    async def end_user(self, user: str) -> int:
        mine = [s for s in self._sessions.values() if s.user == user]
        for session in mine:
            await self.end(session, "user deleted")
        return len(mine)
