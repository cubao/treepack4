import os
import random
import stat
import threading
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import pytest

import treepack4 as tp
from treepack4 import cli


@pytest.fixture
def folder(tmp_path):
    d = tmp_path / "dir"
    d.mkdir()
    (d / "src").mkdir()
    (d / "empty").mkdir()
    (d / "README.md").write_bytes(b"home\n")
    (d / "src" / "a.txt").write_bytes(b"alpha\n")
    (d / "src" / "b.txt").write_bytes(b"beta\n")
    (d / "src" / "zero").write_bytes(b"")
    return d


@contextmanager
def running(folder, mode="range", **kwargs):
    with tp.serve(folder, mode=mode, **kwargs) as server:
        thread = threading.Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join(timeout=5)
            assert not thread.is_alive()


@pytest.fixture
def folder_reads(monkeypatch):
    calls = []
    original = tp.Folder.read_range

    def track(self, path, start, end):
        calls.append((path, start, end))
        return original(self, path, start, end)

    monkeypatch.setattr(tp.Folder, "read_range", track)
    return calls


@pytest.mark.parametrize("mode", ["live", "range"])
def test_cli_remote_range(folder, mode, capsysbinary, monkeypatch, folder_reads):
    # Keep the target outside the HTTP reader's 8 KiB root prefetch.
    (folder / "src" / "z").write_bytes(bytes(8192))
    monkeypatch.delenv("TREEPACK4_PASSCODE", raising=False)
    with running(folder, mode) as server:
        flags = ["--live"] if mode == "live" else []
        assert cli.main(["cat", server.url, "src/a.txt", "--range", "1:4", *flags]) == 0
        assert capsysbinary.readouterr().out == b"lph"
        assert [read for read in folder_reads if read[0] != "src/z"] == [("src/a.txt", 1, 4)]
        assert cli.main(["ls", server.url, "empty", "--json", *flags]) == 0
        assert capsysbinary.readouterr().out.strip() == b"[]"


def test_virtual_range_slicing(folder, folder_reads):
    calls = folder_reads
    v = tp.VirtualArchive(folder)
    assert calls == []
    with tp.Reader(v, size=v.size) as r:
        assert r.list_dir()
        assert calls == []
        assert r.read_file("src/a.txt") == b"alpha\n"
        assert calls == [("src/a.txt", 0, 6)]
    assert v(80 + 3, 5) == b"e\nalp"
    archive = v(0, v.size)
    with tp.Reader(archive) as reader:
        assert reader.verify() == 4
        assert reader.read_file("src/zero") == b""
        assert reader.stat("empty") == {"type": "dir"}
    rand = random.Random(9)
    for _ in range(350):
        lo, hi = sorted([rand.randrange(v.size + 1), rand.randrange(v.size + 1)])
        assert v(lo, hi - lo) == archive[lo:hi]
    assert v(v.size, 0) == b""


def test_http_range_clients(folder, tmp_path):
    (folder / "src" / "raw").write_bytes(bytes(range(256)) * 4900)
    with running(folder, origin="https://example.org") as http:
        with urlopen(Request(http.url, method="HEAD")) as h:
            assert h.headers["Accept-Ranges"] == "bytes"
            assert h.headers["Access-Control-Allow-Origin"] == "https://example.org"
            size = int(h.headers["Content-Length"])
            assert h.read() == b""
        with urlopen(http.url) as response:
            archive = response.read()
            assert len(archive) == size and response.status == 200
        for spec, lo, hi in [
            ("0-0", 0, 1),
            ("83-87", 83, 88),
            ("-128", size - 128, size),
            (f"{size - 5}-", size - 5, size),
            ("1-99999999", 1, size),
        ]:
            with urlopen(Request(http.url, headers={"Range": "bytes=" + spec})) as partial:
                assert partial.status == 206
                assert partial.headers["Content-Range"] == f"bytes {lo}-{hi - 1}/{size}"
                assert partial.read() == archive[lo:hi]
        with pytest.raises(HTTPError) as bad:
            urlopen(Request(http.url, headers={"Range": f"bytes={size}-"}))
        assert bad.value.code == 416 and bad.value.headers["Content-Range"] == f"bytes */{size}"
        bad.value.close()
        with tp.Reader(http.url) as remote:
            assert remote.read_file("src/a.txt") == b"alpha\n" and remote.verify() == 5
        dest = tmp_path / "real"
        tp.squash(http.url, dest)
        with tp.Reader(dest) as local:
            assert local.read_file("src/b.txt") == b"beta\n" and local.verify() == 5
        (folder / "src" / "b.txt").unlink()
        with tp.Reader(http.url) as remote, pytest.raises(tp.SourceChanged):
            remote.read_file("src/b.txt")


def test_live_only_visits_requested_levels(folder, monkeypatch):
    calls = []
    original = tp.Folder.list_dir

    def trace(self, path=""):
        calls.append(path)
        return original(self, path)

    monkeypatch.setattr(tp.Folder, "list_dir", trace)
    with running(folder, "live") as s:
        client = tp.LiveReader(s.url)
        assert calls == []
        assert ("src", "dir") in client.list_dir()
        assert calls == [""]
        (folder / "src" / "late").write_text("added")
        assert ("late", "file_blob") in client.list_dir("src")
        assert calls == ["", "src"]
        assert client.read_range("src/a.txt", 1, 4) == b"lph"
        assert client.read_file("src/zero") == b""
        assert client.read_file("absent") is None
        assert client.stat("src/b.txt")["mtime_ns"] == (folder / "src" / "b.txt").stat().st_mtime_ns
        assert client.read_file("src/b.txt") == b"beta\n"
        # Replace with an inode of equal size and restore the old timestamp.
        original_stat = (folder / "src" / "a.txt").stat()
        replacement = folder / "src" / "other"
        replacement.write_bytes(b"bravo\n")
        os.utime(replacement, ns=(original_stat.st_atime_ns, original_stat.st_mtime_ns))
        replacement.replace(folder / "src" / "a.txt")
        with pytest.raises(tp.SourceChanged):
            client.read_file("src/a.txt")
        with pytest.raises(tp.SourceChanged):
            client.list_dir()
        assert tp.LiveReader(s.url).read_file("src/a.txt") == b"bravo\n"


def test_windows_path_and_handle_change_times(folder):
    tree = tp.Folder(folder)
    original = (folder / "README.md").stat()
    changes = iter([1, 1, 1, 2])

    def fstat(fd):
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            return info
        assert os.path.samestat(original, info)
        return SimpleNamespace(
            st_dev=info.st_dev,
            st_ino=info.st_ino,
            st_mode=info.st_mode,
            st_size=info.st_size,
            st_mtime_ns=info.st_mtime_ns,
            st_ctime_ns=original.st_ctime_ns + next(changes),
        )

    with patch("treepack4.folder.os", wraps=os) as win:
        win.name = "nt"
        win.fstat.side_effect = fstat
        assert tree.read_file("README.md") == b"home\n"
        with pytest.raises(tp.SourceChanged, match="during read"):
            tree.read_file("README.md")


def test_session_expiry_at_deadline(folder, monkeypatch):
    now = 100
    monkeypatch.setattr("treepack4.server.time", SimpleNamespace(monotonic=lambda: now))
    with tp.serve(folder, mode="live", ttl=0) as server:
        assert server.get_tree(server.session()) is None
    with tp.serve(folder, mode="live", ttl=10) as server:
        token = server.session()
        tree = server.get_tree(token)
        assert tree is not None
        now += 9
        assert server.get_tree(token) is tree
        now += 10
        assert server.get_tree(token) is None


def test_membership_and_expiry(folder):
    with running(folder, "live", ttl=0) as s, pytest.raises(tp.SourceChanged):
        tp.LiveReader(s.url).list_dir()
    live = tp.Folder(folder)
    live.list_dir("src")
    (folder / "src" / "new").touch()
    with pytest.raises(tp.SourceChanged):
        live.list_dir("src")


def test_direct_links_and_pack(folder, tmp_path):
    (folder / "x + 中文.txt").write_bytes(b"hello")
    tp.pack(folder, tmp_path / "f", passcode="demo")
    with tp.Reader(tmp_path / "f", passcode="demo") as r:
        assert r.verify() == 5 and r.stat("empty")["type"] == "dir"
    with running(folder, "live") as s:
        client = tp.LiveReader(s.url)
        assert client.read_file("x + 中文.txt") == b"hello"
        assert client.read_file("src/a.txt") == b"alpha\n"
        with pytest.raises(ValueError):
            client.read_file("../outside")
        (folder / "src" / "a.txt").write_bytes(b"different")
        with pytest.raises(tp.SourceChanged):
            client.read_file("src/a.txt")


def test_pack_streams_from_one_handle_and_matches_put_file(folder, tmp_path, monkeypatch):
    source = folder / "src" / "large"
    payload = bytes(range(256)) * 8193
    source.write_bytes(payload)
    opened = []
    original = os.open

    def track(path, *args, **kwargs):
        if os.path.basename(path) == source.name:
            opened.append(path)
        return original(path, *args, **kwargs)

    monkeypatch.setattr(os, "open", track)
    archive = tmp_path / "archive"
    tp.pack(folder, archive, compress=False)
    assert len(opened) == 1
    other = tmp_path / "other"
    with tp.create(other) as writer:
        writer.put_file("copy", source, compress=False, attributes={"tag": "disk"})
    with tp.Reader(archive) as packed, tp.Reader(other) as direct:
        assert packed.verify() == 5 and direct.verify() == 1
        assert packed.read_file("src/zero") == b""
        assert packed.read_stored("src/large") == direct.read_stored("copy") == payload
        assert packed.stat("src/large")["stored_sha256"] == direct.stat("copy")["stored_sha256"]
        assert direct.stat("copy")["tag"] == "disk"


def test_pack_rechecks_open_handle_before_publishing(folder, tmp_path, monkeypatch):
    source = folder / "src" / "large"
    source.write_bytes(b"x" * (2 << 20))
    original = source.stat()
    real_fstat = os.fstat

    def truncate_after_open(fd):
        info = real_fstat(fd)
        if os.path.samestat(info, original) and info.st_size == original.st_size:
            source.write_bytes(b"x" * (1 << 20))
        return info

    monkeypatch.setattr(os, "fstat", truncate_after_open)
    with pytest.raises(tp.SourceChanged):
        tp.pack(folder, tmp_path / "archive", compress=False)
    assert list(tmp_path.iterdir()) == [folder]


@pytest.mark.skipif(os.name == "nt", reason="link creation requires Windows privileges")
def test_link_swap_and_no_escape(folder, tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret").write_bytes(b"do not serve")
    (folder / "link").symlink_to("../outside")
    v = tp.VirtualArchive(folder)
    assert b"do not serve" not in v(0, v.size)
    with tp.Reader(v, size=v.size) as r:
        assert r.read_file("link") == b"../outside"
    f = tp.Folder(folder)
    f.list_dir("src")
    (folder / "src").rename(folder / "saved")
    (folder / "src").symlink_to(outside)
    with pytest.raises(tp.SourceChanged):
        f.read_file("src/a.txt")
    with pytest.raises(OSError):
        tp.Folder(folder).read_range("link/secret")


@pytest.mark.skipif(os.name == "nt", reason="sparse test with POSIX truncate")
def test_large_virtual_offsets(folder):
    with (folder / "000-large").open("wb") as f:
        f.truncate((1 << 32) + 40)
    v = tp.VirtualArchive(folder)
    assert v.size > 1 << 32
    with tp.Reader(v, size=v.size) as r:
        assert r.stat("src/b.txt")["range"][0] > 1 << 32
        assert r.read_file("src/b.txt") == b"beta\n"
        assert r.read_range("000-large", 1 << 32, (1 << 32) + 4) == bytes(4)
        with pytest.raises(tp.FormatError):
            r.read_file("000-large")


def test_prior_direct_observations(folder):
    a, b, c = (tp.Folder(folder) for _ in range(3))
    assert a.stat("src/a.txt")["original_size"] == 6
    assert b.read_file("src") is None
    assert b.read_file("src/a.txt") == b"alpha\n"
    c.list_dir("src")
    (folder / "src" / "new").touch()
    with pytest.raises(tp.SourceChanged):
        c.stat("src/new")
    (folder / "src" / "a.txt").unlink()
    with pytest.raises(tp.SourceChanged):
        a.list_dir("src")
    (folder / "src").rename(folder / "moved")
    with pytest.raises(tp.SourceChanged):
        b.read_file("src/unseen")


def test_root_replacement_and_common_tree_methods(folder):
    with running(folder, "live") as server:
        client = tp.LiveReader(server.url)
        assert client.resolve_tree() == tp.Folder(folder).resolve_tree()
        assert client.files == tp.Folder(folder).files
        assert client.read_file_text("src/b.txt") == "beta\n"
        folder.rename(folder.with_name("old"))
        folder.mkdir()
        with pytest.raises(tp.SourceChanged):
            client.read_file("new")
        with pytest.raises(tp.SourceChanged):
            tp.LiveReader(server.url)


def test_remote_rereads_are_checked(folder):
    with running(folder) as server, tp.Reader(server.url) as reader:
        assert reader.read_file("src/a.txt") == b"alpha\n"
        (folder / "src" / "a.txt").write_bytes(b"changed")
        with pytest.raises(tp.SourceChanged):
            reader.read_file("src/a.txt")


def test_virtual_callback_checks_changed_file_on_repeat(folder):
    virtual = tp.VirtualArchive(folder)
    with tp.Reader(virtual, size=virtual.size) as r:
        assert r.read_file("src/a.txt") == b"alpha\n"
        (folder / "src/a.txt").write_bytes(b"changed")
        with pytest.raises(tp.SourceChanged):
            r.read_file("src/a.txt")
