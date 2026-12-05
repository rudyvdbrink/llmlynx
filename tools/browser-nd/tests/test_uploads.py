"""Files for the page: how the app's files are stored and found (see uploads.py)."""

import hashlib

import pytest

import uploads
from urlcheck import ToolError


def store(folder, name, *chunks):
    writer = uploads.Writer(folder, name)
    for chunk in chunks:
        writer.write(chunk)
    return writer, writer.finish()


def test_a_file_is_stored_by_its_hash_under_its_own_name(tmp_path):
    writer, file_id = store(tmp_path, "report.docx", b"PK", b"rest")
    digest = hashlib.sha256(b"PKrest").hexdigest()
    assert file_id == f"{digest}/report.docx"
    assert writer.size == 6
    assert (tmp_path / digest / "report.docx").read_bytes() == b"PKrest"
    assert not list(tmp_path.glob(".part-*"))


def test_the_same_file_twice_is_kept_once(tmp_path):
    _, first = store(tmp_path, "a.txt", b"same")
    _, second = store(tmp_path, "a.txt", b"same")
    assert first == second
    assert len(list(tmp_path.rglob("a.txt"))) == 1
    assert not list(tmp_path.glob(".part-*"))


def test_two_files_of_one_name_do_not_clash(tmp_path):
    _, first = store(tmp_path, "out/notes.txt", b"one")
    _, second = store(tmp_path, "notes.txt", b"two")
    assert first != second
    assert uploads.resolve(tmp_path, first).read_bytes() == b"one"
    assert uploads.resolve(tmp_path, second).read_bytes() == b"two"


def test_an_aborted_file_leaves_nothing(tmp_path):
    writer = uploads.Writer(tmp_path, "big.bin")
    writer.write(b"x" * 10)
    writer.abort()
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize(
    ("given", "expected"),
    [
        ("folder/sub/report.docx", "report.docx"),
        ("C:\\Users\\me\\script.py", "script.py"),
        ("..", "file"),
        ("", "file"),
        ("we\x00ird\x1f.txt", "weird.txt"),
    ],
)
def test_file_names_are_names_only(given, expected):
    assert uploads.safe_name(given) == expected


def test_a_long_name_keeps_its_extension():
    name = uploads.safe_name("é" * 300 + ".docx")
    assert name.endswith(".docx")
    assert len(name.encode()) <= uploads.MAX_NAME_BYTES


@pytest.mark.parametrize("file_id", ["", "../../etc/passwd", "a" * 64 + "/../x", "a" * 64, "A" * 64 + "/x"])
def test_ids_that_are_not_ids_are_refused(tmp_path, file_id):
    with pytest.raises(ToolError):
        uploads.resolve(tmp_path, file_id)


def test_an_id_of_a_file_that_is_not_there_is_refused(tmp_path):
    with pytest.raises(ToolError):
        uploads.resolve(tmp_path, "a" * 64 + "/x.txt")


def test_a_folder_is_named_after_the_folder_its_files_share(tmp_path):
    _, a = store(tmp_path, "a.txt", b"a")
    _, b = store(tmp_path, "b.txt", b"bb")
    files = [(uploads.resolve(tmp_path, a), "project/a.txt"), (uploads.resolve(tmp_path, b), "project/src/b.txt")]
    root = uploads.folder_of(tmp_path, files)
    assert root.name == "project"
    assert (root / "a.txt").read_bytes() == b"a"
    assert (root / "src" / "b.txt").read_bytes() == b"bb"


def test_files_from_several_folders_go_in_a_folder_of_their_own(tmp_path):
    _, a = store(tmp_path, "a.txt", b"a")
    _, b = store(tmp_path, "b.txt", b"b")
    root = uploads.folder_of(tmp_path, [(uploads.resolve(tmp_path, a), "a.txt"), (uploads.resolve(tmp_path, b), "out/b.txt")])
    assert root.name == "files"
    assert (root / "a.txt").exists()
    assert (root / "out" / "b.txt").exists()


@pytest.mark.parametrize(
    ("accept", "name", "takes"),
    [
        ("", "anything.bin", True),
        (".docx,.pdf", "Report.DOCX", True),
        (".docx,.pdf", "script.py", False),
        ("image/*", "photo.jpg", True),
        ("image/*", "notes.txt", False),
        ("application/pdf", "paper.pdf", True),
    ],
)
def test_accept_lists(accept, name, takes):
    assert uploads.accepts(accept, name) is takes
