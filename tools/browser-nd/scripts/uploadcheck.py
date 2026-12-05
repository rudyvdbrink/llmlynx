"""Checks browser_upload on this image's own Chromium: every way a page asks
for files that the tool must handle, on local test pages. File fields shown,
hidden behind a button, made by a script and never put on the page, in a
closed shadow root, in a same-site, a cross-site, a nested and a late iframe;
a folder; a page that prefers showOpenFilePicker; an area that only takes
drops, and text that takes none; a menu in between; a form that reads the
file only when it is sent; and a large upload the tool waits for. Also that
watching for file choices leaves the page's workers running.

Runs inside the browser image (it drives the server's own Tools, as the MCP
tools do), with Chromium's sandbox as docker-compose.yml runs it:

  docker run --rm --security-opt seccomp=tools/browser-nd/seccomp_profile.json \
    --tmpfs /profiles:size=1g,uid=10001,gid=10001 --shm-size 1g \
    -v "$PWD/tools/browser-nd/scripts:/scripts:ro" --entrypoint python llmlynx-browser /scripts/uploadcheck.py

Exit code 1 when any check fails. The browser-update workflow runs it on each new Chromium.
"""

import asyncio
import os
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

os.environ.setdefault("UPLOADS_DIR", "/tmp/uploads")
sys.path.insert(0, "/app/src")

import chrome  # noqa: E402
import page  # noqa: E402
import uploads  # noqa: E402
from sessions import Manager  # noqa: E402
from tools import Tools  # noqa: E402
from urlcheck import ToolError  # noqa: E402

PORT = 8765
USER, CHAT = "check-user", "check-chat"
MAX_CHARS = 12_000
BIG_BYTES = 24 * 1024 * 1024
REPORTS: list[str] = []

HEAD = """<!doctype html><html><head><meta charset="utf-8"><title>%s</title><script>
function report(tag, files) {
  const what = Array.from(files).map(f => (f.webkitRelativePath || f.name) + "/" + f.size).join(",");
  fetch("/report", { method: "POST", body: tag + ": " + what, keepalive: true });
}
</script></head><body>"""
HIDDEN = """<input id="%(id)s" type="file" %(attrs)s style="display:none" onchange="report('%(tag)s', this.files)">
<button onclick="document.getElementById('%(id)s').click()">%(label)s</button>"""

PAGES = {
    # A mail page: the button clicks a hidden field, which uploads each file at once, with a slow server
    "/mail": HEAD % "Mail" + """<h1>New message</h1>
<input id="f" type="file" multiple style="display:none">
<div role="button" aria-label="Attach files" tabindex="0" onclick="document.getElementById('f').click()">📎</div>
<div id="chips"></div>
<script>
document.getElementById("f").onchange = function () {
  for (const file of this.files) {
    const chip = document.createElement("div"); chip.textContent = file.name + " (uploading)"; chips.appendChild(chip);
    fetch("/upload", { method: "POST", body: file, headers: { "X-Name": file.name } })
      .then(() => { chip.textContent = file.name + " (attached)"; report("uploaded", [file]); });
  }
};
</script></body></html>""",
    "/fields": HEAD % "Fields" + """<label for="cv">Resume</label> <input id="cv" type="file" accept=".pdf,.docx" onchange="report('resume', this.files)">
</body></html>""",
    "/script": HEAD % "Script" + """<button onclick="const i = document.createElement('input'); i.type = 'file'; i.multiple = true;
 i.accept = '.docx,.txt'; i.onchange = () => report('detached', i.files); i.click()">Add attachment</button></body></html>""",
    "/shadow": HEAD % "Shadow" + """<div id="host"></div><script>
const root = document.getElementById("host").attachShadow({ mode: "closed" });
root.innerHTML = '<input type="file" style="display:none"><button>Upload in shadow</button>';
const field = root.querySelector("input"); field.onchange = () => report("shadow", field.files);
root.querySelector("button").onclick = () => field.click();
</script></body></html>""",
    "/frames": HEAD % "Frames" + """<h1>Frames</h1>
<iframe src="/frame?label=Same-site+upload&tag=same" width="400" height="80"></iframe>
<iframe src="http://localhost:PORT/frame?label=Cross-site+upload&tag=cross&nest=1" width="500" height="220"></iframe>
<div id="late"></div></body></html>""".replace("PORT", str(PORT)),
    "/folder": HEAD % "Folder" + HIDDEN % {"id": "d", "attrs": "webkitdirectory", "tag": "folder", "label": "Upload folder"} + "</body></html>",
    "/fsa": HEAD % "Picker" + """<input id="f" type="file" style="display:none" onchange="report('fallback', this.files)">
<button onclick="if (window.showOpenFilePicker) { report('picker api', []); showOpenFilePicker().then(async ([h]) => report('picker', [await h.getFile()])).catch(e => report('picker ' + e.name, [])); } else document.getElementById('f').click()">Open file</button></body></html>""",
    "/drop": HEAD % "Drop" + """<p>Just some text</p>
<div style="width:300px;height:80px;border:1px dashed" ondragover="event.preventDefault()" ondrop="event.preventDefault(); report('dropped', event.dataTransfer.files)">Drop files here</div>
</body></html>""",
    "/menu": HEAD % "Menu" + """<input id="f" type="file" style="display:none" onchange="report('menu', this.files)">
<button aria-haspopup="menu" onclick="document.getElementById('m').hidden = false">Attach</button>
<div id="m" role="menu" hidden><div role="menuitem" tabindex="0" onclick="document.getElementById('f').click()">Browse this computer</div>
<div role="menuitem" tabindex="0">Upload to cloud</div></div></body></html>""",
    "/form": HEAD % "Form" + """<form method="post" action="/form" enctype="multipart/form-data">
<label for="doc">Document</label> <input id="doc" name="doc" type="file"> <button type="submit">Send form</button></form></body></html>""",
    "/twice": HEAD % "Twice" + HIDDEN % {"id": "t", "attrs": "", "tag": "twice", "label": "Choose a file"} + "</body></html>",
    # Watching a page must not hold its workers (sign-ins such as Proton's do their crypto in one)
    "/workers": HEAD % "Workers" + """<script>
const say = (tag) => (e) => fetch("/report", { method: "POST", body: tag + ": " + e.data });
const w = new Worker("/worker.js"); w.onmessage = say("dedicated"); w.postMessage(2);
const b = new Worker(URL.createObjectURL(new Blob(["onmessage = (e) => postMessage(e.data * 10)"], { type: "text/javascript" })));
b.onmessage = say("blob"); b.postMessage(3);
</script><iframe src="http://localhost:PORT/workerframe"></iframe></body></html>""".replace("PORT", str(PORT)),
    "/workerframe": """<!doctype html><html><body><script>
const w = new Worker("/worker.js"); w.onmessage = (e) => fetch("/report", { method: "POST", body: "iframe: " + e.data }); w.postMessage(4);
</script></body></html>""",
}
WORKER_JS = "onmessage = (e) => postMessage(e.data * 10);"
FRAME = HEAD % "Frame" + HIDDEN % {"id": "x", "attrs": "", "tag": "%(tag)s", "label": "%(label)s"} + "%(nest)s</body></html>"
NESTED = f'<iframe src="http://127.0.0.2:{PORT}/frame?label=Nested+upload&tag=nested" width="400" height="80"></iframe>'


class Site(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, body: str, status: int = 200):
        data = body.encode()
        self.send_response(status)
        self.send_header("content-type", "text/html; charset=utf-8")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        url = urlsplit(self.path)
        if url.path == "/worker.js":
            data = WORKER_JS.encode()
            self.send_response(200)
            self.send_header("content-type", "text/javascript")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        elif url.path == "/frame":
            q = {k: v[0] for k, v in parse_qs(url.query).items()}
            self._send(FRAME % {"tag": q.get("tag", "x"), "label": q.get("label", "Upload"), "nest": NESTED if q.get("nest") else ""})
        elif url.path in PAGES:
            self._send(PAGES[url.path])
        else:
            self._send("not found", 404)

    def do_POST(self):
        length = int(self.headers.get("content-length") or 0)
        path = urlsplit(self.path).path
        if path == "/upload":
            # Slow, as a real upload is: about a second per 8 MB
            got = 0
            while got < length:
                got += len(self.rfile.read(min(1 << 20, length - got)))
                time.sleep(0.12)
            REPORTS.append(f"server: {self.headers.get('X-Name')}/{got}")
            self._send("ok")
            return
        body = self.rfile.read(length)
        if path == "/report":
            REPORTS.append(body.decode("utf-8", "replace"))
            self._send("ok")
        elif path == "/form":
            marker = b"FORM-FILE-MARKER" in body
            REPORTS.append(f"form: {'with' if marker else 'without'} the file")
            self._send(HEAD % "Sent" + "<p>Form sent</p></body></html>")


class Check:
    def __init__(self, tools: Tools, session):
        self.tools = tools
        self.session = session
        self.failures: list[str] = []
        self.ids: dict[str, dict[str, str]] = {}

    def store(self, path: str, data: bytes) -> None:
        writer = uploads.Writer(self.session.live.upload_dir, path)
        writer.write(data)
        self.ids[path] = {"id": writer.finish(), "path": path}

    def files(self, *paths: str) -> list[dict[str, str]]:
        return [self.ids[p] for p in paths]

    async def open(self, url: str) -> str:
        REPORTS.clear()
        await page.navigate(self.session.tab, self.session.page, url)
        return await self.snapshot()

    async def snapshot(self) -> str:
        return self.tools_text(await self.tools.snapshot(USER, CHAT, MAX_CHARS))

    @staticmethod
    def tools_text(result) -> str:
        return "\n".join(getattr(item, "text", "") for item in result)

    def ref(self, words: str) -> str:
        for ref, entry in self.session.shown.items():
            if words.lower() in (entry.name or entry.label or entry.text or "").lower():
                return ref
        raise AssertionError(f'no ref shows "{words}"; the snapshot:\n{self.session.last_snapshot}')

    async def upload(self, paths: tuple[str, ...], ref: str | None = None, element: str | None = None) -> str:
        return self.tools_text(await self.tools.upload(self.files(*paths), ref, element, USER, CHAT, MAX_CHARS))

    async def reported(self, line: str, wait: float = 5.0) -> None:
        deadline = time.monotonic() + wait
        while time.monotonic() < deadline:
            if line in REPORTS:
                return
            await asyncio.sleep(0.1)
        raise AssertionError(f"the page did not report {line!r}; it reported {REPORTS}")

    async def case(self, name: str, work) -> None:
        started = time.monotonic()
        try:
            await work()
            print(f"PASS {name} ({time.monotonic() - started:.1f} s)", flush=True)
        except Exception as err:  # noqa: BLE001
            self.failures.append(name)
            print(f"FAIL {name}: {err}", flush=True)
            if not isinstance(err, (AssertionError, ToolError)):
                traceback.print_exc()


async def run(check: Check) -> None:
    base = f"http://127.0.0.1:{PORT}"
    doc, notes, big = "report.docx", "out/notes.txt", "big.bin"
    check.store(doc, b"PK" + b"d" * 4998)
    check.store(notes, b"hello")
    check.store(big, b"b" * BIG_BYTES)
    check.store("project/a.txt", b"a")
    check.store("project/src/b.txt", b"bb")
    check.store("letter.docx", b"PK FORM-FILE-MARKER")

    async def mail_by_button():
        await check.open(base + "/mail")
        text = await check.upload((doc, big), check.ref("Attach files"), "Attach files")
        # The tool waits for the page's upload: the large file is through when it returns
        assert f"server: big.bin/{BIG_BYTES}" in REPORTS, f"the tool returned before the upload was done: {REPORTS}\n{text}"
        assert "big.bin (attached)" in text, text
        await check.reported(f"uploaded: report.docx/5000")

    async def mail_in_two_steps():
        await check.open(base + "/mail")
        clicked = check.tools_text(await check.tools.click(check.ref("Attach files"), USER, CHAT, MAX_CHARS, "Attach files"))
        assert "The page asks for one or more files" in clicked, clicked
        await check.upload((notes,))
        await check.reported("uploaded: notes.txt/5")

    async def shown_field():
        await check.open(base + "/fields")
        text = await check.upload((doc,), check.ref("Resume"), "Resume")
        assert "Attached report.docx" in text, text
        await check.reported("resume: report.docx/5000")

    async def one_file_only():
        await check.open(base + "/fields")
        try:
            await check.upload((doc, notes), check.ref("Resume"), "Resume")
        except ToolError as err:
            assert "takes one file" in str(err), err
        else:
            raise AssertionError("two files went to a field that takes one")

    async def type_note():
        await check.open(base + "/fields")
        text = await check.upload((notes,), check.ref("Resume"), "Resume")
        assert "may refuse notes.txt" in text, text

    async def script_field():
        await check.open(base + "/script")
        await check.upload((doc, notes), check.ref("Add attachment"), "Add attachment")
        await check.reported("detached: report.docx/5000,notes.txt/5")

    async def closed_shadow():
        await check.open(base + "/shadow")
        await check.upload((doc,), check.ref("Upload in shadow"), "Upload in shadow")
        await check.reported("shadow: report.docx/5000")

    async def frames(label: str, tag: str):
        await check.open(base + "/frames")
        await asyncio.sleep(1)
        await check.snapshot()
        await check.upload((doc,), check.ref(label), label)
        await check.reported(f"{tag}: report.docx/5000")

    async def late_frame():
        await check.open(base + "/frames")
        await page.evaluate(
            check.session.tab,
            f"""(() => {{ const f = document.createElement("iframe"); f.width = 400; f.height = 80;
            f.src = "http://127.0.0.2:{PORT}/frame?label=Late+upload&tag=late"; document.getElementById("late").appendChild(f); }})()""",
        )
        await asyncio.sleep(1.5)
        await check.snapshot()
        await check.upload((doc,), check.ref("Late upload"), "Late upload")
        await check.reported("late: report.docx/5000")

    async def folder():
        await check.open(base + "/folder")
        await check.upload(("project/a.txt", "project/src/b.txt"), check.ref("Upload folder"), "Upload folder")
        deadline = time.monotonic() + 5
        while not any(r.startswith("folder: ") for r in REPORTS) and time.monotonic() < deadline:
            await asyncio.sleep(0.1)
        got = next((r for r in REPORTS if r.startswith("folder: ")), "")
        assert sorted(got.removeprefix("folder: ").split(",")) == ["project/a.txt/1", "project/src/b.txt/2"], REPORTS

    async def picker_fallback():
        await check.open(base + "/fsa")
        await check.upload((doc,), check.ref("Open file"), "Open file")
        await check.reported("fallback: report.docx/5000")

    async def drop_area():
        await check.open(base + "/drop")
        text = await check.upload((doc,), None, "Drop files here")
        assert "Dropped report.docx" in text, text
        await check.reported("dropped: report.docx/5000")

    async def no_drop_on_text():
        await check.open(base + "/drop")
        text = await check.upload((doc,), None, "Just some text")
        assert "nothing was attached" in text, text
        url = await page.evaluate(check.session.tab, "location.href", "")
        assert url == base + "/drop", f"the page went to {url}"

    async def menu():
        await check.open(base + "/menu")
        text = await check.upload((doc,), check.ref("Attach"), "Attach")
        assert "opened no file choice" in text, text
        await check.upload((doc,), check.ref("Browse this computer"), "Browse this computer")
        await check.reported("menu: report.docx/5000")

    async def form_on_submit():
        await check.open(base + "/form")
        await check.upload(("letter.docx",), check.ref("Document"), "Document")
        await check.tools.click(check.ref("Send form"), USER, CHAT, MAX_CHARS, "Send form")
        await check.reported("form: with the file")

    async def asked_twice():
        await check.open(base + "/twice")
        for _ in range(2):
            await check.tools.click(check.ref("Choose a file"), USER, CHAT, MAX_CHARS, "Choose a file")
        await check.upload((doc,))
        await check.reported("twice: report.docx/5000")

    async def nothing_asked():
        await check.open(base + "/twice")
        try:
            await check.upload((doc,))
        except ToolError as err:
            assert "not asking for a file" in str(err), err
        else:
            raise AssertionError("an upload without a file choice went through")

    async def workers_run():
        await check.open(base + "/workers")
        for line in ("dedicated: 20", "blob: 30", "iframe: 40"):
            await check.reported(line)

    await check.case("the page's workers run while its file choices are watched", workers_run)
    await check.case("a mail page's button, with a large upload it waits for", mail_by_button)
    await check.case("a click, then the file choice it opened", mail_in_two_steps)
    await check.case("a file field shown on the page", shown_field)
    await check.case("a field for one file refuses two", one_file_only)
    await check.case("a note on types the page did not ask for", type_note)
    await check.case("a field a script made and never put on the page", script_field)
    await check.case("a field in a closed shadow root", closed_shadow)
    await check.case("a same-site iframe", lambda: frames("Same-site upload", "same"))
    await check.case("a cross-site iframe", lambda: frames("Cross-site upload", "cross"))
    await check.case("a cross-site iframe in a cross-site iframe", lambda: frames("Nested upload", "nested"))
    await check.case("a cross-site iframe added after the page loaded", late_frame)
    await check.case("a field that takes a folder", folder)
    await check.case("a page that prefers showOpenFilePicker", picker_fallback)
    await check.case("an area that takes dropped files", drop_area)
    await check.case("text that takes no drop: nothing is dropped, the page stays", no_drop_on_text)
    await check.case("a menu between the button and the file choice", menu)
    await check.case("a form that reads the file when it is sent", form_on_submit)
    await check.case("a file choice asked for twice", asked_twice)
    await check.case("no file choice asked for", nothing_asked)


async def main() -> int:
    site = ThreadingHTTPServer(("0.0.0.0", PORT), Site)
    threading.Thread(target=site.serve_forever, daemon=True).start()
    manager = Manager(chrome.launch, max_sessions=1, max_per_user=1)
    await manager.start()
    tools = Tools(manager)
    try:
        session = await tools._session(USER, CHAT)
        assert session.choosers is not None, "the file choices are not watched"
        check = Check(tools, session)
        await run(check)
    finally:
        await manager.shutdown()
    if check.failures:
        print(f"{len(check.failures)} check(s) failed: {', '.join(check.failures)}")
        return 1
    print("All upload checks passed.")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
