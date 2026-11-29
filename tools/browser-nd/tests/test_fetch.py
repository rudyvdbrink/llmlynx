import gzip
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import httpx
import pytest

import fetch
from fetch import MAX_BYTES, Download, content_type_of, download, file_name
from urlcheck import ToolError

UA = "Mozilla/5.0 test"


def test_file_name_from_disposition():
    assert file_name('attachment; filename="report.pdf"', "https://a.example/x", "application/pdf") == "report.pdf"
    assert file_name("attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.docx", "https://a.example/x", "") == "résumé.docx"


def test_file_name_from_url_and_type():
    assert file_name(None, "https://a.example/files/data.csv?x=1", "text/csv") == "data.csv"
    assert file_name(None, "https://a.example/image", "image/jpeg") == "image.jpg"
    assert file_name(None, "https://a.example/", "application/octet-stream") == "download"
    assert file_name(None, "https://a.example/a%20b.png", "image/png") == "a b.png"


def test_file_name_strips_paths_and_control_characters():
    assert file_name('attachment; filename="../../x\x00y.txt"', "https://a.example/", "") == "....xy.txt"


def test_content_type_of():
    assert content_type_of(httpx.Headers({"content-type": "Image/JPEG; charset=x"})) == "image/jpeg"
    assert content_type_of(httpx.Headers({})) == "application/octet-stream"


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):  # noqa: D102
        pass

    def do_GET(self):  # noqa: N802
        path = self.path
        if path == "/dog.jpg":
            body = b"\xff\xd8\xff" + b"x" * 100
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        elif path.startswith("/hop/"):
            n = int(path.split("/")[-1])
            self.send_response(302)
            self.send_header("Location", f"/hop/{n - 1}" if n > 1 else "/dog.jpg")
            self.end_headers()
        elif path == "/loop":
            self.send_response(302)
            self.send_header("Location", "/loop")
            self.end_headers()
        elif path == "/gz":
            body = gzip.compress(b"a,b\n1,2\n")
            self.send_response(200)
            self.send_header("Content-Type", "text/csv")
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        elif path == "/big":
            self.send_response(200)
            self.send_header("Content-Type", "application/zip")
            self.send_header("Content-Length", str(MAX_BYTES + 1))
            self.end_headers()
        elif path == "/named":
            self.send_response(200)
            self.send_header("Content-Type", "application/pdf")
            self.send_header("Content-Disposition", 'attachment; filename="Report 2026.pdf"')
            self.end_headers()
            self.wfile.write(b"%PDF-1.4")
        elif path == "/forbidden":
            self.send_response(403)
            self.send_header("Content-Type", "text/html")
            self.end_headers()
            self.wfile.write(b"<html>no</html>")
        else:
            self.send_response(int(path.strip("/")) if path.strip("/").isdigit() else 404)
            self.end_headers()


@pytest.fixture(scope="module")
def server():
    httpd = HTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{httpd.server_port}"
    httpd.shutdown()


@pytest.fixture(autouse=True)
def local_urls(monkeypatch):
    # The tests' server is on loopback, which the URL check refuses; the check itself is tested apart
    async def allow(raw):
        return raw

    monkeypatch.setattr(fetch, "check_url", allow)
    monkeypatch.setattr(fetch, "PROXY", None)


@pytest.mark.asyncio
async def test_download_file(server):
    file = await download(f"{server}/dog.jpg", UA)
    assert isinstance(file, Download)
    assert (file.status, file.type, file.name, file.via) == (200, "image/jpeg", "dog.jpg", "direct")
    assert file.data.startswith(b"\xff\xd8\xff") and len(file.data) == 103


@pytest.mark.asyncio
async def test_download_follows_redirects(server):
    file = await download(f"{server}/hop/3", UA)
    assert file.url.endswith("/dog.jpg") and file.name == "dog.jpg"


@pytest.mark.asyncio
async def test_download_stops_redirect_loops(server):
    with pytest.raises(ToolError, match="redirects too often"):
        await download(f"{server}/loop", UA)


@pytest.mark.asyncio
async def test_download_unpacks_gzip(server):
    file = await download(f"{server}/gz", UA)
    assert file.data == b"a,b\n1,2\n" and file.name == "gz.csv"


@pytest.mark.asyncio
async def test_download_refuses_large_files(server):
    with pytest.raises(ToolError, match="20 MB"):
        await download(f"{server}/big", UA)


@pytest.mark.asyncio
async def test_download_names_from_disposition(server):
    file = await download(f"{server}/named", UA)
    assert file.name == "Report 2026.pdf" and file.type == "application/pdf"


@pytest.mark.asyncio
async def test_download_statuses(server):
    with pytest.raises(ToolError, match="status 404"):
        await download(f"{server}/404", UA)
    with pytest.raises(ToolError, match="429"):
        await download(f"{server}/429", UA)
    with pytest.raises(ToolError, match="status 403"):
        await download(f"{server}/forbidden", UA)
    kept = await download(f"{server}/forbidden", UA, keep_refused=True)
    assert kept.status == 403 and kept.data == b"<html>no</html>"
