"""Builds the template profile at build time: Chrome installs uBlock Origin
Lite through the managed policy, the profile is stripped, and a copy of it is
verified to run the extension with no network. Fails the build otherwise.

Usage: make_template.py <template dir>
"""

import asyncio
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import httpx
import nodriver
from nodriver import Config, cdp

CHROME = os.environ.get("CHROME_PATH", "/usr/bin/chromium")
EXTENSION_ID = "ddkjiahejlhfcafbddmgiahcphecmpfh"
INSTALL_TIMEOUT_S = 120
VERIFY_WAIT_S = 15
DISPLAY = ":99"

STRIP = [
    "Local State",
    "Default/Cookies", "Default/Cookies-journal", "Default/History", "Default/History-journal",
    "Default/Visited Links", "Default/Network", "Default/Cache", "Default/Code Cache", "Default/GPUCache",
    "Default/DawnGraphiteCache", "Default/DawnWebGPUCache", "Default/Session Storage", "Default/Local Storage",
    "Default/Sessions", "Default/Service Worker/CacheStorage", "Default/Service Worker/ScriptCache",
    "Default/Top Sites", "Default/Top Sites-journal", "Default/Favicons", "Default/Favicons-journal",
    "Default/Login Data", "Default/Login Data-journal", "Default/Web Data", "Default/Web Data-journal",
    "Default/Shortcuts", "Default/Shortcuts-journal", "Default/Site Characteristics Database",
    "Default/shared_proto_db", "Default/Segmentation Platform", "Default/optimization_guide_hint_cache_store",
    "GrShaderCache", "ShaderCache", "GraphiteDawnCache", "BrowserMetrics", "Crashpad", "Crash Reports",
    "Safe Browsing", "component_crx_cache", "extensions_crx_cache", "SingletonLock", "SingletonSocket", "SingletonCookie",
    "DevToolsActivePort", "Last Version", "Variations", "first_party_sets.db", "first_party_sets.db-journal",
]
# Kept when the stripped profile loses the extension: Chrome ties extension state to Local State on some versions
KEEP_LOCAL_STATE_FALLBACK = True


def log(message: str) -> None:
    print(f"[template] {message}", flush=True)


def start_xvfb() -> subprocess.Popen:
    Path("/tmp/.X11-unix").mkdir(parents=True, exist_ok=True)
    proc = subprocess.Popen(["Xvfb", DISPLAY, "-screen", "0", "1280x900x24", "-nolisten", "tcp", "-ac"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(100):
        if Path(f"/tmp/.X11-unix/X{DISPLAY[1:]}").exists():
            return proc
        time.sleep(0.1)
    raise RuntimeError("Xvfb did not start")


def chrome_args(profile: Path, port: int, extra: list[str]) -> list[str]:
    config = Config(user_data_dir=str(profile), browser_executable_path=CHROME, browser_args=["--window-size=1280,900", *extra], sandbox=False, host="127.0.0.1", port=port)
    config.sandbox = False  # the build runs as root; the runtime sandbox is on
    return config()


async def wait_devtools(port: int, timeout: float = 30) -> None:
    async with httpx.AsyncClient(timeout=2.0) as client, asyncio.timeout(timeout):
        while True:
            try:
                if (await client.get(f"http://127.0.0.1:{port}/json/version")).status_code == 200:
                    return
            except httpx.HTTPError:
                pass
            await asyncio.sleep(0.2)


async def launch(profile: Path, port: int, extra: list[str]) -> tuple[subprocess.Popen, nodriver.Browser]:
    env = {**os.environ, "DISPLAY": DISPLAY, "HOME": "/tmp/template-home"}
    Path(env["HOME"]).mkdir(exist_ok=True)
    proc = subprocess.Popen([CHROME, *chrome_args(profile, port, extra)], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    await wait_devtools(port)
    browser = await nodriver.Browser.create(Config(user_data_dir=str(profile), browser_executable_path=CHROME, host="127.0.0.1", port=port))
    return proc, browser


async def internals(browser: nodriver.Browser) -> list[dict]:
    tab = browser.main_tab
    await tab.send(cdp.page.navigate("chrome://extensions-internals/"))
    for _ in range(40):
        await asyncio.sleep(0.25)
        remote, errors = await tab.send(cdp.runtime.evaluate(expression="document.body ? document.body.innerText : ''", return_by_value=True))
        text = remote.value if remote is not None and errors is None else ""
        if isinstance(text, str) and text.strip().startswith("["):
            try:
                return json.loads(text)
            except ValueError:
                continue
    return []


def enabled(entries: list[dict]) -> tuple[bool, dict | None]:
    for entry in entries:
        if isinstance(entry, dict) and entry.get("id") == EXTENSION_ID:
            reasons = entry.get("disable_reasons")
            state = str(entry.get("state", "")).upper()
            ok = not reasons and state in ("", "ENABLED")
            return ok, entry
    return False, None


async def close(proc: subprocess.Popen, browser: nodriver.Browser) -> None:
    try:
        await browser.send(cdp.browser.close())
    except Exception:  # noqa: BLE001
        pass
    try:
        await browser.aclose()
    except Exception:  # noqa: BLE001
        pass
    for _ in range(100):
        if proc.poll() is not None:
            return
        time.sleep(0.1)
    proc.terminate()
    proc.wait(timeout=10)


async def install(template: Path) -> None:
    log("installing uBlock Origin Lite through the managed policy")
    proc, browser = await launch(template, 9222, [])
    try:
        deadline = time.monotonic() + INSTALL_TIMEOUT_S
        entry = None
        while time.monotonic() < deadline:
            ok, entry = enabled(await internals(browser))
            if ok:
                log(f"installed: {json.dumps({k: entry.get(k) for k in ('id', 'name', 'version', 'state', 'location', 'disable_reasons') if entry})}")
                await browser.main_tab.send(cdp.page.navigate("about:blank"))
                await asyncio.sleep(2)  # let the extension finish its first-run writes
                return
            await asyncio.sleep(2)
        raise SystemExit(f"uBlock Origin Lite did not install within {INSTALL_TIMEOUT_S} seconds: {entry}")
    finally:
        await close(proc, browser)


def strip(template: Path, keep_local_state: bool) -> None:
    for name in STRIP:
        if keep_local_state and name == "Local State":
            continue
        path = template / name
        if path.is_symlink() or path.is_file():
            path.unlink()
        elif path.is_dir():
            shutil.rmtree(path)
    if keep_local_state:
        state_path = template / "Local State"
        try:
            state = json.loads(state_path.read_text())
        except (OSError, ValueError):
            return
        for key in ("user_experience_metrics", "variations_compressed_seed", "variations_seed_signature", "variations_country", "ukm", "profile_network_context_service", "session_id_generator_last_value", "uninstall_metrics"):
            state.pop(key, None)
        state_path.write_text(json.dumps(state))


async def verify(template: Path) -> bool:
    copy = Path("/tmp/verify-profile")
    shutil.rmtree(copy, ignore_errors=True)
    shutil.copytree(template, copy)
    proc, browser = await launch(copy, 9223, ["--proxy-server=http://127.0.0.1:9", "--extensions-update-frequency=31536000"])
    try:
        await asyncio.sleep(VERIFY_WAIT_S)
        ok, entry = enabled(await internals(browser))
        log(f"verify: enabled={ok} entry={json.dumps({k: entry.get(k) for k in ('id', 'version', 'state', 'disable_reasons')}) if entry else None}")
        return ok
    finally:
        await close(proc, browser)
        shutil.rmtree(copy, ignore_errors=True)


async def main(template: Path) -> None:
    xvfb = start_xvfb()
    try:
        shutil.rmtree(template, ignore_errors=True)
        template.mkdir(parents=True)
        await install(template)
        backup = Path("/tmp/template-full")
        shutil.rmtree(backup, ignore_errors=True)
        shutil.copytree(template, backup)
        strip(template, keep_local_state=False)
        if await verify(template):
            log("stripped without Local State")
        elif KEEP_LOCAL_STATE_FALLBACK:
            log("the extension was lost without Local State; keeping a scrubbed Local State")
            shutil.rmtree(template)
            shutil.copytree(backup, template)
            strip(template, keep_local_state=True)
            if not await verify(template):
                raise SystemExit("the template profile does not run uBlock Origin Lite without network; build failed")
        else:
            raise SystemExit("the template profile does not run uBlock Origin Lite without network; build failed")
        shutil.rmtree(backup, ignore_errors=True)
        size = sum(p.stat().st_size for p in template.rglob("*") if p.is_file())
        log(f"template ready: {size // 1024} KB")
    finally:
        xvfb.terminate()


if __name__ == "__main__":
    asyncio.run(main(Path(sys.argv[1])))
