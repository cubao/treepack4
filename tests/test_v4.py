import os
import random
import struct
from types import SimpleNamespace

import pytest

import treepack4 as tp
from treepack4._source import file_lock


@pytest.mark.parametrize("exclusive", [False, True])
def test_lock_with_buffered_read_ahead(tmp_path, exclusive):
    path = tmp_path / "buffered"
    path.write_bytes(b"0123456789")
    with path.open("r+b" if exclusive else "rb") as stream:
        assert stream.read(1) == b"0"
        assert os.lseek(stream.fileno(), 0, os.SEEK_CUR) > stream.tell()
        with file_lock(stream, exclusive=exclusive):
            assert stream.read(2) == b"12"
        assert stream.read() == b"3456789"


@pytest.mark.parametrize("name", ["one", "browse", "plain3", "pbkdf", "argon"])
def test_squash_old_to_v4(tmp_path, vectors, name):
    dest = tmp_path / "archive"
    tp.squash(vectors[name], dest, passcode="demo-only")
    with (
        tp.Reader(vectors[name], passcode="demo-only") as old,
        tp.Reader(dest, passcode="demo-only") as new,
    ):
        assert new.version == 4 and not new.is_work and new.generation == 1
        assert new.meta == old.meta
        assert new.kdf == old.kdf
        assert new.files == old.files
        for f in old.files:
            assert new.read_file(f) == old.read_file(f)
            assert new.read_raw_blob(f) == old.read_raw_blob(f)
        if old.is_encrypted:
            assert new.read_stored("src/a.txt") != old.read_stored("src/a.txt")


def test_empty_tree(tmp_path):
    p = tmp_path / "empty"
    with tp.create(p):
        pass
    with tp.Reader(p) as r:
        assert r.resolve_tree() == {} and r.files == [] and r.verify() == 0


def test_metadata_rejects_unpaired_surrogates_without_losing_state(tmp_path):
    path = tmp_path / "unicode"
    valid = {"名称": ["\U00010400", "a\0b"]}
    with tp.create(path, meta=valid) as w:
        for invalid in ({"\ud800": 1}, {"key": ["\udfff"]}):
            with pytest.raises(ValueError, match="UTF-8"):
                w.set_meta(invalid)
            with pytest.raises(ValueError, match="UTF-8"):
                w.put("file", b"rejected-data", attributes=invalid)
        w.put("file", b"ok", attributes=valid)
    assert b"rejected-data" not in path.read_bytes()
    with tp.Reader(path) as r:
        assert r.meta == valid and r.stat("file")["名称"] == valid["名称"]
        assert r.read_file("file") == b"ok" and r.verify() == 1


def test_destination_created_while_writing(tmp_path):
    dest = tmp_path / "snapshot"
    with pytest.raises(FileExistsError), tp.create(dest) as w:
        w.put("file", b"data")
        dest.write_bytes(b"other writer")
    assert w.commit is None
    assert dest.read_bytes() == b"other writer"
    assert list(tmp_path.iterdir()) == [dest]


def test_compressed_frames_and_limits(tmp_path):
    # A complete zstd frame for b"abcde" with no declared content size.
    frame = bytes.fromhex("28b52ffd00002900006162636465")
    p = tmp_path / "frames"
    with tp.create(p, level=9) as w:
        w.put("empty", b"", compress=True)
        w.put_stored("unknown", frame, compressed=True, original_size=5)
        w.put_stored("larger", frame, compressed=True, original_size=4)
        w.put_stored("trailing", frame + frame, compressed=True, original_size=5)
        w.put_stored("truncated", frame[:-1], compressed=True, original_size=5)
    with tp.Reader(p, max_file_size=0) as r:
        assert r.read_file("empty") == b""
    with tp.Reader(p, max_file_size=5) as r:
        assert r.read_file("unknown") == b"abcde"
        for path in ("larger", "trailing", "truncated"):
            with pytest.raises(tp.FormatError):
                r.read_file(path)
    with tp.Reader(p, max_file_size=4) as r, pytest.raises(tp.FormatError):
        r.read_file("larger")
    with tp.Reader(p, max_file_size=1 << 33) as r:
        assert r.read_file("empty") == b""


@pytest.mark.parametrize(
    ("code", "kdf"), [(None, "argon2id"), ("中文口令", "argon2id"), ("passcode", "pbkdf2")]
)
def test_append_snapshot_squash(tmp_path, code, kdf, monkeypatch):
    work = tmp_path / "dev"
    archive = tmp_path / "immutable"
    attrs = {"summary": {"title": "kept"}, "content_hash": "old-id", "bytes": b"\x01\x02"}
    deleted = b"obsolete for sure"
    with tp.create(work, passcode=code, kdf=kdf, work=True) as first:
        first.put("unused", deleted)
        first.put("unchanged", b"repeat this text" * 90, compress=True, attributes=attrs)
        first.put("d/a", b"old")
        first.mkdir("empty")
        first.symlink("d/link", "../unchanged")
        first.value("version", "四")
        first.external("outside", "id", "store", 99)
        first.mount("vendor", "lib", "store")
    prefix = work.read_bytes()
    with tp.Reader(work, passcode=code) as before:
        original = before.read_stored("unchanged")
        original_offset = before.stat("unchanged")["range"][0]
        assert before.is_work and before.commit == first.commit
        with tp.edit(work, passcode=code, expected_commit=first.commit) as w:
            w.put("d/a", b"new")
            w.put("added/z", b"")
            w.remove("unused")
            w.move("added", "moved")
            w.set_meta({"update": 1})
        current = work.read_bytes()
        assert current.startswith(prefix)
        assert before.read_file("d/a") == b"old"
        assert before.read_file("unused") == deleted
        assert before.read_file("moved/z") is None
    assert struct.unpack_from("<Q", current, len(current) - 128 + 24)[0] == len(prefix) - 128
    with tp.Reader(work, passcode=code) as r:
        assert r.generation == 2 and r.commit == w.commit
        assert r.read_stored("unchanged") == original
        assert r.read_file("d/a") == b"new" and r.read_file("unused") is None
        assert r.read_file("moved/z") == b"" and r.stat("added") is None

    def forbidden(*args, **kwargs):
        pytest.fail("default squash must not invoke the file codec")

    with monkeypatch.context() as context:
        for method in ("read_file", "read_raw_blob", "_raw", "_file"):
            context.setattr(tp.Reader, method, forbidden)
        context.setattr(tp.Writer, "put", forbidden)
        tp.squash(work, archive, passcode=code)
    assert work.read_bytes() == current and deleted not in archive.read_bytes()
    with tp.Reader(archive, passcode=code) as out:
        assert out.generation == 1 and not out.is_work
        assert out.meta == {"update": 1}
        assert out.stat("unchanged")["range"][0] == 80 < original_offset
        assert out.read_stored("unchanged") == original
        assert out.read_range("unchanged", 7, 11) == b"this"
        assert out.read_file("d/link", follow_symlink=True) == b"repeat this text" * 90
        assert out.inline_values == [("version", "四")]
        assert out.read_file("version") == "四".encode()
        assert out.stat("empty") == {"type": "dir"}
        assert out.stat("outside")["original_size"] == 99 and out.stat("vendor")["ref"] == "lib"
        assert all(out.stat("unchanged")[k] == v for k, v in attrs.items())
        assert out.verify() == 3
        if code:
            assert out.kdf == kdf
            assert b"unchanged" not in archive.read_bytes()
            with tp.Reader(archive, passcode="bad") as bad, pytest.raises(tp.PasscodeError):
                bad.list_dir()
    with pytest.raises(tp.ImmutableError), tp.edit(archive, passcode=code):
        pytest.fail("cannot edit immutable archive")


def test_recompress_checkout_and_history(tmp_path):
    work = tmp_path / "work"
    p = tmp_path / "frozen"
    with tp.create(p) as w:
        w.put("raw", b"ABCD" * 100, compress=False)
    initial = p.read_bytes()
    tp.checkout(p, work)
    with tp.edit(work) as w:
        w.move("raw", "renamed")
    with pytest.raises(FileExistsError):
        tp.squash(work, p)
    assert p.read_bytes() == initial
    tp.squash(work, tmp_path / "out", level=9)
    with tp.Reader(tmp_path / "out") as r:
        assert r.read_file("renamed") == b"ABCD" * 100
        assert r.blob_info("renamed")["compressed"]


@pytest.mark.parametrize("append", [False, True])
def test_caught_put_errors_do_not_publish_rejected_payloads(tmp_path, append):
    path = tmp_path / "archive"
    source = tmp_path / "input"
    rejected = b"rejected-payload-for-test"
    source.write_bytes(rejected + bytes(1 << 20))
    if append:
        with tp.create(path, work=True) as w:
            w.put("base", b"previous")
    previous = path.read_bytes() if append else b""
    with tp.edit(path) if append else tp.create(path) as w:
        w.mkdir("dir")
        w.put("keep", b"safe")
        with pytest.raises(ValueError):
            w.put("dir", rejected)
        with pytest.raises(ValueError):
            w.put_file("../outside", source, compress=False)
        with pytest.raises(ValueError):
            w.put_stored(
                "keep",
                rejected,
                compressed=False,
                original_size=len(rejected),
                attributes={"range": [0, 0]},
            )
        w.put("last", b"ok")
    data = path.read_bytes()
    assert data.startswith(previous) and rejected not in data
    with tp.Reader(path) as r:
        assert r.read_file("keep") == b"safe"
        assert r.stat("last")["range"][0] == r.stat("keep")["range"][1]
        assert r.verify() == (3 if append else 2)


@pytest.mark.parametrize("stream", [False, True])
def test_changed_disk_input_keeps_previous_descriptor(tmp_path, monkeypatch, stream):
    path = tmp_path / "archive"
    source = tmp_path / "input"
    source.write_bytes(b"changed-during-import")
    original = os.fstat
    calls = 0

    def changed(fd):
        nonlocal calls
        info = original(fd)
        calls += 1
        if calls == 1:
            return info
        return SimpleNamespace(st_size=info.st_size, st_mtime_ns=info.st_mtime_ns + 1)

    with tp.create(path) as w:
        w.put("keep", b"old")
        with monkeypatch.context() as patch:
            patch.setattr(os, "fstat", changed)
            with pytest.raises(tp.ConflictError):
                w.put_file("keep", source, compress=False if stream else None)
    assert source.read_bytes() not in path.read_bytes()
    with tp.Reader(path) as r:
        assert r.read_file("keep") == b"old" and r.verify() == 1


def test_short_staging_writes_are_rolled_back(tmp_path, monkeypatch):
    path = tmp_path / "archive"
    source = tmp_path / "input"
    source.write_bytes(b"partial-data")
    with tp.create(path) as w:
        write = w._stream.write
        with monkeypatch.context() as patch:
            patch.setattr(w._stream, "write", lambda data: write(data[:-1]))
            with pytest.raises(OSError, match="short write"):
                w.put("a", b"partial-data")
            with pytest.raises(OSError, match="short write"):
                w.put_file("b", source, compress=False)
        w.put("c", b"complete")
    assert b"partial-dat" not in path.read_bytes()
    with tp.Reader(path) as r:
        assert r.files == ["c"] and r.verify() == 1


def test_failed_staging_rollback_prevents_publication(tmp_path, monkeypatch):
    path = tmp_path / "archive"
    with pytest.raises(ValueError, match="transaction is closed"), tp.create(path) as w:

        def fail():
            raise OSError("truncate failed")

        monkeypatch.setattr(w._stream, "truncate", fail)
        with pytest.raises(OSError, match="truncate failed"):
            w.put("../invalid", b"unpublishable")
    assert not path.exists() and w.commit is None


def test_transaction_rollback_and_stale_edits(tmp_path):
    p = tmp_path / "local"
    with tp.create(p, work=True) as base:
        base.put("base", b"original")
    old = p.read_bytes()
    with pytest.raises(ValueError), tp.edit(p) as patch:
        patch.put("x", b"temp")
        patch.move("x", "x/child")
    assert p.read_bytes() == old
    with pytest.raises(tp.ConflictError), tp.edit(p) as slow:
        slow.put("stale", b"BAD")
        with tp.edit(p) as fast:
            fast.put("fresh", b"good")
        winner = p.read_bytes()
    assert p.read_bytes() == winner and winner.startswith(old)
    assert slow.commit is None and fast.commit
    with pytest.raises(tp.ConflictError), tp.edit(p, expected_commit=base.commit):
        pass
    with pytest.raises(FileExistsError), tp.create(p):
        pass
    if hasattr(p, "hardlink_to") and hasattr(os, "link"):
        alias = tmp_path / "alias"
        alias.hardlink_to(p)
        with pytest.raises(tp.ImmutableError), tp.edit(alias):
            pass


def test_multilevel_pages_and_updates(tmp_path):
    p = tmp_path / "wide"
    rand = random.Random(179)
    expected = {f"f{i:04}": rand.randbytes(20) for i in range(170)}
    with tp.create(p, work=True, page_size=512) as w:
        for name, val in expected.items():
            w.put(name, val)
    size = p.stat().st_size
    for n in range(12):
        with tp.edit(p, page_size=512) as patch:
            for _ in range(10):
                name = f"f{rand.randrange(200):04}"
                if rand.random() < 0.25 and name in expected:
                    patch.remove(name)
                    del expected[name]
                else:
                    expected[name] = rand.randbytes(27)
                    patch.put(name, expected[name])
        with tp.Reader(p) as reader:
            assert reader.files == sorted(expected)
            assert all(reader.read_file(k) == v for k, v in expected.items())
            assert reader.generation == n + 2
    calls = []
    data = p.read_bytes()

    def fetch(start, length):
        calls.append((start, length))
        return data[start : start + length]

    with tp.Reader(fetch, size=len(data)) as r:
        key = sorted(expected)[-1]
        assert r.read_file(key) == expected[key]
        assert sum(n for s, n in calls) < size // 2


# pytest 8 includes raw bytes in node IDs. Keep the 1 MiB tail out of Windows
# test names and PYTEST_CURRENT_TEST while exercising the same recovery scan.
@pytest.mark.parametrize(
    "junk",
    [b"short", b"TP4END\r\n" + bytes(120), b"z" * (2**20 + 4)],
    ids=["partial-footer", "invalid-footer", "long-tail"],
)
def test_interruption_and_recovery(tmp_path, junk):
    p = tmp_path / "input"
    with tp.create(p, work=True) as w:
        w.put("item", b"first")
    with tp.edit(p) as w:
        w.put("item", b"last")
    p.write_bytes(p.read_bytes() + junk)
    before = p.read_bytes()
    with tp.Reader(p) as r, pytest.raises(tp.FormatError):
        r.list_dir()
    result = tp.recover(p, tmp_path / "safe")
    assert result == {"generation": 2, "ignored_bytes": len(junk), "commit": w.commit}
    assert p.read_bytes() == before
    with tp.Reader(tmp_path / "safe") as r:
        assert r.read_file("item") == b"last" and r.generation == 1


def test_integrity_and_no_silent_fallback(tmp_path):
    p = tmp_path / "work"
    with tp.create(p, work=True) as w:
        w.put("file", b"a")
    with tp.edit(p) as w:
        w.put("file", b"b")
    with tp.Reader(p) as r:
        off = r.stat("file")["range"][0]
    damaged = bytearray(p.read_bytes())
    damaged[off] ^= 1
    with tp.Reader(bytes(damaged)) as r, pytest.raises(tp.IntegrityError):
        r.read_file("file")
    with pytest.raises(tp.IntegrityError):
        tp.squash(bytes(damaged), tmp_path / "unused")
    assert not (tmp_path / "unused").exists()
    for index in [24, -1, -55, -129]:
        raw = bytearray(p.read_bytes())
        raw[index] ^= 1
        with tp.Reader(bytes(raw)) as r, pytest.raises(tp.FormatError):
            r.list_dir()


def test_resolvers(tmp_path):
    p = tmp_path / "primary"
    with tp.create(p) as w:
        w.mount("vendor", "child", "local")
        w.external("outside", "demo", "cache", 7)
        w.symlink("loop", "loop")
    with tp.create(tmp_path / "child") as w:
        w.put("f", b"inside")
    with (
        tp.Reader(tmp_path / "child") as child,
        tp.Reader(
            p,
            ref_resolver=lambda ref, backend: child,
            external_resolver=lambda ref, backend: b"outside",
        ) as r,
    ):
        assert r.read_file("loop", follow_symlink=True) is None
        assert r.read_file("vendor/f") is None
        assert r.read_file_with_refs("vendor/f") == b"inside"
        assert r.read_file_with_refs("outside") == b"outside"
        assert r.files_with_refs() == ["loop", "outside", "vendor/f"]
        assert r.resolve_tree(resolve_refs=True)["vendor"]["f"]["original_size"] == 6
    with tp.Reader(p) as r:
        r.ref_resolver = lambda ref, backend: r
        with pytest.raises(tp.ResolutionError):
            r.resolve_tree(resolve_refs=True)
        with pytest.raises(tp.ResolutionError):
            r.files_with_refs()


def test_external_resolver_contract_and_actual_byte_limit(tmp_path):
    path = tmp_path / "refs"
    with tp.create(path) as w:
        w.external("data", "id", "store", 1)
    with tp.Reader(path, max_file_size=3) as reader:
        reader.external_resolver = lambda *_: None
        assert reader.read_file_with_refs("data") is None
        reader.external_resolver = lambda *_: b"abc"
        assert reader.read_file_with_refs("data") == b"abc"
        reader.external_resolver = lambda *_: b"abcd"
        with pytest.raises(tp.FormatError, match="limit"):
            reader.read_file_with_refs("data")
        reader.external_resolver = lambda *_: "abc"
        with pytest.raises(TypeError, match="bytes"):
            reader.read_file_with_refs("data")


def test_byte_limit_applies_to_text_links_and_each_mount(tmp_path):
    root, middle, leaf = (tmp_path / name for name in ("root", "middle", "leaf"))
    with tp.create(root) as w:
        w.mount("lib", "middle", "test")
        w.value("inline", "你好")
        w.symlink("link", "long-name")
        w.put("long-name", b"ok")
    with tp.create(middle) as w:
        w.mount("nested", "leaf", "test")
    with tp.create(leaf) as w:
        w.put("raw", b"abcd", compress=False)
        w.put("packed", b"abcd", compress=True)
        w.value("text", "中")
        w.external("outside", "key", "store", 0)
    with tp.Reader(root, max_file_size=3) as r:
        for name in ("inline", "link"):
            with pytest.raises(tp.FormatError, match="limit"):
                r.read_file(name)
        assert r.read_file("link", follow_symlink=True) == b"ok"
    for outer, inner in [(3, 100), (100, 3)]:
        with (
            tp.Reader(leaf, external_resolver=lambda *_: b"abcd") as child,
            tp.Reader(middle, max_file_size=inner, ref_resolver=lambda *_: child) as parent,
            tp.Reader(root, max_file_size=outer, ref_resolver=lambda *_: parent) as r,
        ):
            assert child.read_file("raw") == b"abcd"
            for member in ("raw", "packed", "outside"):
                with pytest.raises(tp.FormatError, match="limit"):
                    r.read_file_with_refs("lib/nested/" + member)
            assert r.read_file_with_refs("lib/nested/text") == "中".encode()
            assert child.read_file("packed") == b"abcd"


def test_nested_mount_lookup_stops_at_first_mount(tmp_path):
    top, middle, leaf = [tmp_path / name for name in ("top", "middle", "leaf")]
    prefix = "level/" * 28
    with tp.create(top, page_size=1024) as w:
        for i in range(100):
            w.put(f"{prefix}file-{i}", b"local")
        w.mount(prefix + "外部", "bundle", "a")
        w.symlink("alias", prefix + "外部")
    with tp.create(middle) as w:
        w.mount("books", "bundle", "b")
    with tp.create(leaf) as w:
        w.put("深/资料", b"inside")
        w.symlink("深/link", "资料")
        w.value("inline", "word")
    calls = []

    def resolve(ref, backend):
        calls.append((ref, backend))
        return {"a": second, "b": last}[backend]

    with (
        tp.Reader(leaf) as last,
        tp.Reader(middle, ref_resolver=resolve) as second,
        tp.Reader(top, ref_resolver=resolve) as first,
    ):
        path = "/" + prefix + "/外部//books///"
        assert first.read_file_with_refs(prefix + "file-99") == b"local"
        assert first.read_file_with_refs(prefix + "file-99/sub") is None
        assert first.read_file_with_refs(prefix + "missing") is None
        assert first.read_file_with_refs("alias/books/inline", follow_symlink=True) is None
        assert first.read_file(path + "inline") is None
        assert not calls
        assert first.read_file_with_refs(path + "inline") == b"word"
        assert first.read_file_with_refs(path + "深/link") == "资料".encode()
        assert first.read_file_with_refs(path + "深/link/", follow_symlink=True) == b"inside"
        assert first.read_file_with_refs(path + "missing") is None
        assert calls == [("bundle", "a"), ("bundle", "b")]


def test_expanded_views_keep_mount_order_and_independent_descriptors(tmp_path):
    with tp.create(tmp_path / "child") as w:
        w.value("inline", "t")
        w.put("type/name", b"payload", attributes={"tags": ["one"]})
        w.symlink("z", "type/name")
    with tp.create(tmp_path / "top", page_size=512) as w:
        w.mount("a/type", "child", "local")
        w.mount("b", "child", "local")
        w.put("c", b"own")
        w.value("d", "inline")
        w.external("e", "ext", "remote", 0)
        w.mount("f", "child", "local")
    calls = []

    def resolve(ref, backend):
        calls.append((ref, backend))
        # Call back into the parent after its native traversal has completed.
        reader.clear_cache()
        return child

    with (
        tp.Reader(tmp_path / "child") as child,
        tp.Reader(tmp_path / "top", ref_resolver=resolve) as reader,
    ):
        assert child.files_with_refs() == child.files
        assert child.resolve_tree(resolve_refs=True) == child.resolve_tree()
        assert reader.files == ["c", "e"] and calls == []
        assert reader.files_with_refs() == [
            "a/type/type/name",
            "a/type/z",
            "b/type/name",
            "b/z",
            "c",
            "e",
            "f/type/name",
            "f/z",
        ]
        expanded = reader.resolve_tree(resolve_refs=True)
        assert calls == [("child", "local")]
        assert expanded["a"]["type"] == expanded["b"] == expanded["f"] == child.resolve_tree()
        expanded["b"]["type"]["name"]["tags"].clear()
        assert expanded["f"]["type"]["name"]["tags"] == ["one"]
        assert expanded["e"] == reader.stat("e")
        assert reader.resolve_tree()["b"]["type"] == "treepack_ref"
    with tp.Reader(tmp_path / "top") as reader:
        with pytest.raises(tp.ResolutionError, match="a/type"):
            reader.resolve_tree(resolve_refs=True)
        with pytest.raises(tp.ResolutionError, match="a/type"):
            reader.files_with_refs()


def test_coalesced_live_ranges_and_shared_blocks(tmp_path):
    from treepack4._source import CallbackSource

    p = tmp_path / "archive"
    with tp.create(p) as w:
        w.put("first", b"aa")
        w.put("second", b"bb")
        w.put("removed", b"secret")
        w.put("third", b"cc")
        w.put("last", b"dd")
        w.remove("removed")
        # Two independent names refer to exactly the same stored interval.
        w._index.put("alias", w._index.lookup("second"))
    data = p.read_bytes()
    calls = []

    def fetch(start, length):
        calls.append((start, length))
        return data[start : start + length]

    target = tmp_path / "result"
    tp.squash(CallbackSource(fetch, len(data)), target)
    assert [(s, n) for s, n in calls if 80 <= s < 94] == [(80, 4), (90, 4)]
    assert target.read_bytes()[80:88] == b"aabbccdd"
    with tp.Reader(target) as r:
        assert r.stat("second") == r.stat("alias")
        assert r.verify() == 5
        assert r.read_range("third", 1, 2) == b"c"
        assert r.read_range("third", 2, 2) == b""
        for a, b in [(-1, 1), (1, 0), (0, 3)]:
            with pytest.raises(ValueError):
                r.read_range("third", a, b)


def test_streamed_verify_and_raw_copy(tmp_path):
    f = tmp_path / "test"
    data = b"12345678" * 300000
    with tp.create(f) as w:
        w.put("raw", data, compress=False)
    calls = []
    with f.open("rb") as stream:

        def fetch(start, n):
            calls.append(n)
            stream.seek(start)
            return stream.read(n)

        with tp.Reader(fetch, size=f.stat().st_size, max_file_size=16) as r:
            assert r.read_range("raw", 0, 8) == data[:8]
            assert r.verify() == 1
            assert max(calls) <= 1 << 20
            with pytest.raises(tp.FormatError):
                r.read_file("raw")
    tp.squash(f, tmp_path / "copy")
    with tp.Reader(tmp_path / "copy") as r:
        assert r.read_file("raw") == data


def test_opaque_encrypted_blocks_are_callers_responsibility(tmp_path):
    f = tmp_path / "sealed"
    with tp.create(f, passcode="demo", work=True) as w:
        w.put("x", b"abc")
    with tp.Reader(f, passcode="demo") as r:
        stored = r.read_stored("x")
    # The length is valid but the block belongs to another document's salt.
    with tp.create(tmp_path / "other", passcode="demo") as w:
        w.put_stored("x", stored, compressed=False, original_size=3)
    with tp.Reader(tmp_path / "other", passcode="demo") as r:
        assert r.verify(decode=False) == 1
        with pytest.raises(tp.PasscodeError):
            r.read_file("x")


def test_depth_limit_and_unchanged_directory(tmp_path):
    path = "/".join(["a"] * 256)
    f = tmp_path / "nested"
    with tp.create(f, work=True, page_size=512) as w:
        w.put(path, b"deep")
        for i in range(64):
            w.put(f"large/{i:02}", str(i).encode())
        w.value("inline", "v" * 340)
    with tp.Reader(f) as before:
        assert before.read_file(path) == b"deep"
        assert before.verify() == 65
        saved = before.stat("large")
        assert saved["type"] == "dir_index_ref"
    with tp.edit(f, page_size=512) as patch:
        patch.put("x", b"new")
    with tp.Reader(f) as after:
        assert after.stat("large") == saved
        assert after.read_file("large/07") == b"7"
    with pytest.raises(tp.FormatError), tp.edit(f) as patch:
        patch.put(path + "/too-deep", b"bad")
    with pytest.raises(tp.FormatError), tp.edit(f) as patch:
        patch.move("a", "new/a")
    with tp.edit(f, page_size=512) as patch:
        for i in range(100):
            patch.put(f"shard-{i}", b"file")
    with tp.Reader(f) as reader:
        assert reader.read_file(path) == b"deep" and reader.verify() == 166
