"""Launching and stopping one Chromium: on an Xvfb display of its own,
from a copy of the template profile, driven by nodriver over CDP.

Chrome is started here, not by nodriver, so that each one gets its own
DISPLAY and HOME; nodriver then connects to its DevTools port. The arguments
are nodriver's own, plus the proxy, the window and the cache limit.
"""

import asyncio
import logging
import os
import re
import secrets
import shutil
import socket
from dataclasses import dataclass
from pathlib import Path

import httpx
import nodriver
from nodriver import Config

log = logging.getLogger("llmlynx-browser.chrome")

# Debian's Chromium, on amd64 and arm64 alike (see the Dockerfile)
CHROME = os.environ.get("CHROME_PATH", "/usr/bin/chromium")
TEMPLATE_DIR = Path(os.environ.get("TEMPLATE_DIR", "/opt/template"))
SESSIONS_DIR = Path(os.environ.get("SESSIONS_DIR", "/profiles"))
# The files the sessions' pages are given (see uploads.py): on disk, not in the tmpfs of the profiles, as they can be
# large. They are the user's own files, which the app keeps on disk too
UPLOADS_DIR = Path(os.environ.get("UPLOADS_DIR", "/uploads"))
PROXY = os.environ.get("EGRESS_PROXY") or None
WIDTH, HEIGHT = 1280, 900
# uBlock Origin Lite
EXTENSION_ID = "ddkjiahejlhfcafbddmgiahcphecmpfh"
DEVTOOLS_TIMEOUT_S = 30
X11_DIR = Path("/tmp/.X11-unix")


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


_display_numbers = iter(range(1, 10_000))


@dataclass
class Display:
    number: int
    process: asyncio.subprocess.Process

    @property
    def name(self) -> str:
        return f":{self.number}"

    async def stop(self) -> None:
        await stop_process(self.process)
        (X11_DIR / f"X{self.number}").unlink(missing_ok=True)


async def start_display() -> Display:
    """One Xvfb for one Chrome, so every Chrome runs headed without a monitor."""
    X11_DIR.mkdir(parents=True, exist_ok=True)
    for _ in range(50):
        number = next(_display_numbers)
        if not (X11_DIR / f"X{number}").exists():
            break
    process = await asyncio.create_subprocess_exec(
        "Xvfb", f":{number}", "-screen", "0", f"{WIDTH}x{HEIGHT}x24", "-nolisten", "tcp", "-ac",
        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
    )
    for _ in range(200):
        if (X11_DIR / f"X{number}").exists():
            return Display(number, process)
        if process.returncode is not None:
            break
        await asyncio.sleep(0.05)
    await stop_process(process)
    raise RuntimeError(f"Xvfb :{number} did not start")


async def stop_process(process: asyncio.subprocess.Process, grace: float = 5.0) -> None:
    if process.returncode is not None:
        return
    try:
        process.terminate()
    except ProcessLookupError:
        return
    try:
        await asyncio.wait_for(process.wait(), grace)
    except TimeoutError:
        try:
            process.kill()
        except ProcessLookupError:
            return
        await process.wait()


def chrome_args(profile_dir: Path, port: int, *, sandbox: bool = True, extra: list[str] | None = None) -> list[str]:
    """nodriver's launch arguments for this profile and DevTools port, plus ours."""
    ours = [
        f"--window-size={WIDTH},{HEIGHT}",
        "--window-position=0,0",
        "--disk-cache-size=104857600",
        "--extensions-update-frequency=31536000",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--disable-component-update",
        # No variations seeds, network time, safe browsing updates or extension checks: sessions phone nobody
        "--disable-background-networking",
        "--no-default-browser-check",
        # WebGL through SwiftShader: there is no GPU, and a Chrome without WebGL stands out
        "--enable-unsafe-swiftshader",
        "--ignore-gpu-blocklist",
        # No showOpenFilePicker, showDirectoryPicker or showSaveFilePicker: CDP cannot answer them (see choosers.py),
        # and sites without them take files through a file field and save them as downloads, as for Firefox and Safari
        "--disable-blink-features=FileSystemAccessLocal",
    ]
    if PROXY:
        ours += [f"--proxy-server={PROXY}", "--proxy-bypass-list=<-loopback>"]
    config = Config(
        user_data_dir=str(profile_dir),
        browser_executable_path=CHROME,
        browser_args=ours + list(extra or []),
        sandbox=sandbox,
        host="127.0.0.1",
        port=port,
    )
    config.sandbox = sandbox  # Config turns it off for root; the build stage asks for that itself
    return config()


@dataclass
class Live:
    """A running Chrome: its directories, display, process and nodriver connection."""

    id: str
    root: Path  # everything of this Chrome: profile, downloads and home
    profile_dir: Path
    download_dir: Path
    display: Display
    process: asyncio.subprocess.Process
    browser: nodriver.Browser
    port: int
    upload_dir: Path | None = None  # the files its pages are given (see uploads.py)

    async def close(self) -> None:
        for target in list(self.browser.targets):
            try:
                await target.aclose()
            except Exception:  # noqa: BLE001
                pass
        try:
            await self.browser.aclose()
        except Exception:  # noqa: BLE001
            pass
        await stop_process(self.process)
        await self.display.stop()
        shutil.rmtree(self.root, ignore_errors=True)
        if self.upload_dir is not None:
            await asyncio.to_thread(shutil.rmtree, self.upload_dir, True)


async def wait_for_devtools(port: int, timeout: float = DEVTOOLS_TIMEOUT_S) -> dict:
    async with httpx.AsyncClient(timeout=2.0) as client:
        async with asyncio.timeout(timeout):
            while True:
                try:
                    res = await client.get(f"http://127.0.0.1:{port}/json/version")
                    if res.status_code == 200:
                        return res.json()
                except httpx.HTTPError:
                    pass
                await asyncio.sleep(0.2)


async def connect(profile_dir: Path, port: int) -> nodriver.Browser:
    config = Config(user_data_dir=str(profile_dir), browser_executable_path=CHROME, host="127.0.0.1", port=port)
    return await nodriver.Browser.create(config)


async def launch_chrome(
    profile_dir: Path,
    home_dir: Path,
    display: Display,
    *,
    sandbox: bool = True,
    extra: list[str] | None = None,
) -> tuple[asyncio.subprocess.Process, nodriver.Browser, int]:
    """Starts Chrome from `profile_dir` on `display` and connects nodriver to it."""
    port = free_port()
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(home_dir),
        "DISPLAY": display.name,
        "XDG_CONFIG_HOME": str(home_dir / ".config"),
        "XDG_CACHE_HOME": str(home_dir / ".cache"),
        "LANG": os.environ.get("LANG", "en_US.UTF-8"),
        "TZ": os.environ.get("TZ", "UTC"),
    }
    home_dir.mkdir(parents=True, exist_ok=True)
    process = await asyncio.create_subprocess_exec(
        CHROME, *chrome_args(profile_dir, port, sandbox=sandbox, extra=extra),
        env=env, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        await wait_for_devtools(port)
        browser = await connect(profile_dir, port)
    except Exception:
        await stop_process(process)
        raise
    return process, browser, port


async def launch() -> Live:
    """A fresh Chrome from a copy of the template profile, in a directory named by a random id."""
    session_id = secrets.token_hex(16)
    root = SESSIONS_DIR / session_id
    profile_dir = root / "profile"
    download_dir = root / "downloads"
    home_dir = root / "home"
    root.mkdir(parents=True)
    download_dir.mkdir()
    await asyncio.to_thread(shutil.copytree, TEMPLATE_DIR, profile_dir, symlinks=False)
    for stale in ("SingletonLock", "SingletonSocket", "SingletonCookie"):
        (profile_dir / stale).unlink(missing_ok=True)
    display = await start_display()
    try:
        process, browser, port = await launch_chrome(profile_dir, home_dir, display)
    except Exception:
        await display.stop()
        shutil.rmtree(root, ignore_errors=True)
        raise
    live = Live(session_id, root, profile_dir, download_dir, display, process, browser, port, UPLOADS_DIR / session_id)
    try:
        # Warm-up is done when the ad blocker runs and about:blank is loaded
        if not await extension_enabled(browser):
            raise RuntimeError("uBlock Origin Lite is not enabled in the new Chrome")
        await browser.main_tab.send(nodriver.cdp.page.navigate("about:blank"))
    except Exception:
        await live.close()
        raise
    return live


def clear_uploads() -> None:
    """Deletes the files of sessions that ended without closing, as when the server stopped."""
    if UPLOADS_DIR.is_dir():
        for stale in UPLOADS_DIR.iterdir():
            if stale.is_dir():
                shutil.rmtree(stale, ignore_errors=True)
            else:
                stale.unlink(missing_ok=True)


async def websocket_url(port: int) -> str:
    """The browser's DevTools WebSocket, for a connection of its own."""
    return str((await wait_for_devtools(port, timeout=5))["webSocketDebuggerUrl"])


async def extension_enabled(browser: nodriver.Browser, extension_id: str = EXTENSION_ID) -> bool:
    """True when chrome://extensions-internals lists the extension as enabled."""
    tab = browser.main_tab
    await tab.send(nodriver.cdp.page.navigate("chrome://extensions-internals/"))
    for _ in range(40):
        await asyncio.sleep(0.25)
        try:
            text = await tab.evaluate("document.body ? document.body.innerText : ''", return_by_value=True)
        except Exception:  # noqa: BLE001
            continue
        if isinstance(text, str) and extension_id in text:
            return extension_entry_enabled(text, extension_id)
    return False


def extension_entry_enabled(internals_text: str, extension_id: str) -> bool:
    """Reads the extension's entry of the extensions-internals JSON: enabled, not disabled or blocklisted."""
    import json

    try:
        entries = json.loads(internals_text)
    except ValueError:
        return False
    for entry in entries if isinstance(entries, list) else []:
        if not isinstance(entry, dict) or entry.get("id") != extension_id:
            continue
        reasons = entry.get("disable_reasons")
        if isinstance(reasons, list) and reasons:
            return False
        state = str(entry.get("state", "")).upper()
        return state in ("", "ENABLED")
    return False


_UA_CACHE: str | None = None


def user_agent() -> str:
    """Chrome's own user agent, as Chrome reduces it: the major version only."""
    global _UA_CACHE  # noqa: PLW0603
    if _UA_CACHE:
        return _UA_CACHE
    major = "0"
    try:
        import subprocess

        out = subprocess.run([CHROME, "--version"], capture_output=True, text=True, timeout=10).stdout
        match = re.search(r"(\d+)\.\d+\.\d+\.\d+", out)
        if match:
            major = match.group(1)
    except Exception:  # noqa: BLE001
        pass
    _UA_CACHE = f"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{major}.0.0.0 Safari/537.36"
    return _UA_CACHE
