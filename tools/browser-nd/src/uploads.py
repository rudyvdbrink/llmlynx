"""Files for the page to take: the files of the chat's sandbox an agent attaches
(browser_upload). The app streams each file to PUT /files, without a size
limit; it lands on disk in the session's own upload folder (see chrome.Live),
not in the tmpfs of the profiles, as <sha256>/<name>, so that the page sees
the file's own name, and the same name in two sandbox folders cannot clash.
The files stay until the session ends: a form may read its file only when it
is sent.
"""

import hashlib
import mimetypes
import os
import re
import secrets
import shutil
from pathlib import Path, PurePosixPath

from urlcheck import ToolError

ID = re.compile(r"[0-9a-f]{64}/[^/\\\x00]+")
MAX_NAME_BYTES = 200
MISSING = "A file to attach is missing in the browser. Nothing was attached. Try again."


def safe_name(name: str) -> str:
    """The file name of `name`, a path or a name: without folders and control characters, at most MAX_NAME_BYTES
    bytes long with its extension kept, and never empty, "." or ".."."""
    base = re.split(r"[/\\]", name or "")[-1]
    base = "".join(ch for ch in base if ch >= " " and ch != "\x7f").strip()
    if base in ("", ".", ".."):
        return "file"
    if len(base.encode()) <= MAX_NAME_BYTES:
        return base
    stem, dot, ext = base.rpartition(".")
    ext = dot + ext if stem and len(ext.encode()) <= 20 else ""
    stem = base[: len(base) - len(ext)]
    while len((stem + ext).encode()) > MAX_NAME_BYTES:
        stem = stem[:-1]
    return stem + ext


class Writer:
    """One file the app sends, written as it comes into `folder`: hashed on the way, then put at <sha256>/<name>."""

    def __init__(self, folder: Path, name: str):
        self.folder = folder
        self.name = safe_name(name)
        self.size = 0
        folder.mkdir(parents=True, exist_ok=True)
        self._part = folder / f".part-{secrets.token_hex(8)}"
        self._file = open(self._part, "wb")  # noqa: SIM115
        self._hash = hashlib.sha256()

    def write(self, chunk: bytes) -> None:
        self._file.write(chunk)
        self._hash.update(chunk)
        self.size += len(chunk)

    def finish(self) -> str:
        """The file's id, which browser_upload takes."""
        self._file.close()
        digest = self._hash.hexdigest()
        where = self.folder / digest
        where.mkdir(exist_ok=True)
        final = where / self.name
        if final.exists():
            self._part.unlink(missing_ok=True)  # the same file, sent before
        else:
            os.replace(self._part, final)
        return f"{digest}/{self.name}"

    def abort(self) -> None:
        try:
            self._file.close()
        finally:
            self._part.unlink(missing_ok=True)


def resolve(folder: Path, file_id: str) -> Path:
    """The file the app sent as `file_id`, in the session's upload folder."""
    if not isinstance(file_id, str) or not ID.fullmatch(file_id):
        raise ToolError(MISSING)
    path = (folder / file_id).resolve()
    if path.parent.parent != folder.resolve() or not path.is_file():
        raise ToolError(MISSING)
    return path


def folder_of(folder: Path, files: list[tuple[Path, str]]) -> Path:
    """For a page that asks for a folder: a new folder that holds `files` (each with its sandbox path) as the sandbox
    has them. It is named after the folder they are all in, else "files"."""
    parts = []
    for _, path in files:
        segments = [s for s in PurePosixPath(path.replace("\\", "/")).parts if s not in ("", "/", ".", "..")]
        parts.append(segments or ["file"])
    shared = parts[0][0] if all(len(p) > 1 and p[0] == parts[0][0] for p in parts) else None
    root = folder / "folders" / secrets.token_hex(8) / safe_name(shared or "files")
    for (source, _), segments in zip(files, parts, strict=True):
        target = root.joinpath(*[safe_name(s) for s in (segments[1:] if shared else segments)])
        target.parent.mkdir(parents=True, exist_ok=True)
        if target.exists():
            continue
        try:
            os.link(source, target)
        except OSError:
            shutil.copyfile(source, target)
    return root


def accepts(accept: str, name: str) -> bool:
    """Whether a file input's accept attribute lets the file `name` through: by extension, type or type/*."""
    wanted = [a.strip().lower() for a in (accept or "").split(",") if a.strip()]
    if not wanted:
        return True
    lower = name.lower()
    kind = (mimetypes.guess_type(lower)[0] or "").lower()
    for item in wanted:
        if item.startswith("."):
            if lower.endswith(item):
                return True
        elif item.endswith("/*"):
            if kind.startswith(item[:-1]):
                return True
        elif item == kind:
            return True
    return False
