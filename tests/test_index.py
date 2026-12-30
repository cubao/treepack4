"""Structural and range-access checks using an independent MessagePack encoder."""

import hashlib
import struct

import msgpack
import pytest
import zstandard

import treepack4 as tp
from treepack4 import _core


def pack(value):
    return msgpack.packb(value, use_bin_type=True)


def index(tree, *, start=128, limit=128, sealed=False):
    return _core.Index(pack({"meta": {}, "tree": tree, "pages_start": start}), 4, limit, sealed)


def root(data):
    start = struct.unpack_from("<Q", data, len(data) - 128 + 32)[0]
    record = msgpack.unpackb(zstandard.ZstdDecompressor().decompress(data[start:-128]))
    return start, record


def test_names_and_attributes_are_independent(tmp_path):
    archive = tmp_path / "names"
    names = ["type", "a", "a-b", "中文", "🙂", "å", "a\u030a"]
    with tp.create(archive, meta={"k": [-2, 0, 3.5, True, None, b"bytes"]}) as w:
        for name in names:
            w.put(f"d/{name}", name.encode(), compress=True, attributes={"tags": [name]})
        w.value("data", "yes")
        w.external("ext", "id", "local", 1)
        w.mount("m", "id", "local")
        w.symlink("s", "d/a")
    _, doc = root(archive.read_bytes())
    directory = doc["tree"][1]
    assert directory["d"][0] == 0
    assert list(directory["d"][1]) == sorted(names)
    assert directory["data"] == [4, {"value": "yes"}]
    assert directory["s"] == [5, {"target": "d/a"}]
    assert directory["m"] == [6, {"backend": "local", "ref": "id"}]
    assert directory["ext"] == [7, {"backend": "local", "ref": "id", "original_size": 1}]
    with tp.Reader(archive) as r:
        assert r.meta == doc["meta"]
        assert r.files == [f"d/{p}" for p in sorted(names)] + ["ext", "s"]
        assert r.refs == [("ext", "external_ref"), ("m", "treepack_ref")]
        assert r.inline_values == [("data", "yes")]
        tree = r.resolve_tree()
        for p in names:
            node = directory["d"][1][p]
            assert node[0] == 3 and node[3] == len(p.encode())
            assert node[4] == hashlib.sha256(r.read_stored("d/" + p)).digest()
            assert tree["d"][p] == r.stat("d/" + p)
            assert tree["d"][p]["tags"] == [p]
            assert tree["d"][p]["stored_sha256"] == node[4].hex()
            assert r.read_file("d/" + p) == p.encode()
        tree["d"]["a"]["range"].clear()
        tree["d"]["a"]["tags"].clear()
        assert r.stat("d/a")["tags"] == ["a"]
        assert len(r.stat("d/a")["range"]) == 2


@pytest.mark.parametrize(
    "node",
    [
        [8, {}],
        [0, []],
        [0, {"a/b": [0, {}]}],
        [0, {"..": [0, {}]}],
        [0, {"": [0, {}]}],
        [1, {}],
        [1, {"": [0, {}]}],
        [1, {"lower": [2, 80, 8, bytes(32)]}],
        [2, 80, 0, bytes(32)],
        [2, 80, 2, None],
        [2, 80, 2, bytes(30)],
        [3, 79, 1, None, None],
        [3, 128, 1, None, None],
        [3, 80, 2**64 - 1, None, None],
        [3, 80, 0, 1, bytes(32)],
        [3, 80, 0, False, None],
        [3, 80, 1, None, "0" * 64],
        [3, 80, 1, None, None, {"type": "dir"}],
        [3, 80, 1, None, None, []],
        [4, {"value": "x", "type": "value"}],
        [5, {}],
        [6, {"ref": "r"}],
        [7, {"ref": "id", "backend": "local", "original_size": -1}],
    ],
)
def test_invalid_entries(node):
    with pytest.raises(tp.FormatError):
        index([0, {"x": node}])


def test_context_and_encoding_limits():
    with pytest.raises(tp.FormatError, match="overlaps"):
        index([0, {"x": [3, 80, 2, None, None]}], start=81)
    for offset in (79, 129):
        with pytest.raises(tp.FormatError):
            index([0, {}], start=offset)
    for size, digest in [(27, bytes(32)), (28, None)]:
        with pytest.raises(tp.FormatError):
            index([0, {"x": [3, 80, size, None, digest]}], sealed=True)
    assert (
        index([0, {"x": [3, 80, 28, None, bytes(32)]}], sealed=True).lookup("x")["original_size"]
        == 0
    )
    assert index([0, {"x": [3, 80, 1, 0, bytes(32)]}]).lookup("x")["compressed"]
    for raw in (
        b"\x82\xa1a\x92\x00\x80\xa1a\x92\x00\x80",
        b"\x81\xa1\xff\x92\x00\x80",
        b"\xdf\xff\xff\xff\xff",
        b"\x81\xa1a" + b"\x92\x01\x81\xa0" * 1100 + b"\xc0",
    ):
        prefix = b"\x83\xa4meta\x80\xabpages_start\x50\xa4tree\x92\x00"
        with pytest.raises(tp.FormatError):
            _core.Index(prefix + raw, 4, 128, False)
    valid = pack({"tree": [0, {"a": [3, 80, 1, None, bytes(32)]}], "meta": {}, "pages_start": 81})
    for stop in range(len(valid)):
        with pytest.raises(tp.FormatError):
            _core.Index(valid[:stop], 4, 128, False)
    with pytest.raises(tp.FormatError):
        _core.Index(valid + b"\x00", 4, 128, False)


def test_scan_coalesces_only_directory_pages(tmp_path):
    archive = tmp_path / "many"
    with tp.create(archive, page_size=2048) as w:
        for i in range(800):
            for j in range(40):
                w.put(f"{i:03}/{j:02}", (i * 40 + j).to_bytes(4, "big"))
    raw = archive.read_bytes()
    stop, doc = root(raw)
    first = doc["pages_start"]
    assert first == 80 + 800 * 40 * 4
    assert 1 << 20 < stop - first < 8 << 20
    reads = []

    def fetch(start, length):
        reads.append((start, start + length))
        return raw[start : start + length]

    with tp.Reader(fetch, size=len(raw)) as r:
        assert len(r.files) == 32000
        windows = sorted((s, e) for s, e in reads if first <= s < stop)
        assert windows[0][0] == first and windows[-1][1] == stop
        assert all(left[1] == right[0] for left, right in zip(windows, windows[1:]))
        assert all(e - s <= 1 << 20 for s, e in windows)
        assert len(reads) == len(windows) + 3
        reads.clear()
        assert len(r.files) == 32000 and not reads
        r.clear_cache()
        assert r.stat("442/19")["type"] == "file_blob"
        assert sum(e - s for s, e in reads) < 32768
        assert all(first <= s < e <= stop for s, e in reads)
        reads.clear()
        assert r.read_file("442/19") == (442 * 40 + 19).to_bytes(4, "big")
        assert len(reads) == 1 and reads[0][1] <= first


def test_edited_tree_groups_only_reachable_shards(tmp_path):
    path = tmp_path / "edited"
    names = [f"src/{i:05}" for i in range(4000)]
    with tp.create(path, work=True, page_size=512) as writer:
        for name in names:
            writer.put(name, b"x")
        writer.put("other/data", b"y")
    raw = path.read_bytes()
    old_root, record = root(raw)
    reads = []

    def fetch(start, size):
        reads.append((start, start + size))
        return raw[start : start + size]

    target = "src/02000"
    with tp.Reader(fetch, size=len(raw)) as reader:
        assert reader.version == 4
        reads.clear()
        assert reader.stat(target)["original_size"] == 1
    replaced = reads.copy()
    assert replaced
    with tp.edit(path, page_size=512) as writer:
        writer.put(target, b"changed")
    old_size = len(raw)
    raw = path.read_bytes()
    latest_root, latest = root(raw)
    with tp.Reader(fetch, size=len(raw)) as reader:
        assert reader.generation == 2
        reads.clear()
        assert reader.list_dir() == [("other", "dir"), ("src", "dir_index_ref")]
        assert not reads
        for recursive in (False, True):
            reader.clear_cache()
            reads.clear()
            if recursive:
                assert reader.files == ["other/data", *names]
            else:
                assert ["src/" + e.name for e in reader.list_dir("src")] == names
            assert 0 < len(reads) <= 16
            for start, end in reads:
                assert (record["pages_start"] <= start < end <= old_root) or (
                    old_size < latest["pages_start"] <= start < end <= latest_root
                )
                assert all(end <= a or start >= b for a, b in replaced)
        reads.clear()
        assert reader.files == ["other/data", *names] and not reads
        assert reader.read_file(target) == b"changed"
    damaged = bytearray(raw)
    damaged[record["pages_start"]] ^= 1
    with tp.Reader(bytes(damaged)) as reader:
        assert reader.read_file(target) == b"changed"
        with pytest.raises(tp.IntegrityError):
            _ = reader.files


def test_legacy_unordered_fields_and_optional_size(tmp_path):
    c = zstandard.ZstdCompressor()
    payload = c.compress(b"text")
    entry = {
        "extra": {"table": [1, b"x"]},
        "compressed": True,
        "range": [0, len(payload)],
        "type": "file_blob",
    }
    record = {
        "index": {"type": entry, "empty": {}, "v": "string"},
        "blob_length": len(payload),
        "meta": {},
    }
    frame = c.compress(pack(record))
    raw = struct.pack("<8s4I", b"TreePack", 0, 2, 0, len(frame)) + frame + payload
    with tp.Reader(raw) as r:
        assert r.read_file("type") == b"text"
        assert r.resolve_tree()["v"] == {"type": "value", "value": "string"}
    dest = tmp_path / "copy"
    tp.squash(raw, dest)
    with tp.Reader(dest) as r:
        assert r.stat("type")["original_size"] == 4
        assert r.stat("type")["extra"] == entry["extra"]
        assert r.read_stored("type") == payload


def test_verify_groups_adjacent_files_but_skips_deleted_data(tmp_path):
    archive = tmp_path / "verify"
    with tp.create(archive) as w:
        w.put("z", b"00")
        w.put("a", b"11")
        w.put("skip", b"discard")
        w.put("b", b"abc" * 100, compress=True)
        w.put("c", b"22")
        w.remove("skip")
    data = archive.read_bytes()
    _, record = root(data)
    calls = []

    def fetch(start, length):
        calls.append((start, length))
        return data[start : start + length]

    with tp.Reader(fetch, size=len(data)) as r:
        assert r.verify() == 4
        assert calls[-2:] == [(80, 4), (91, record["pages_start"] - 91)]
    damaged = bytearray(data)
    damaged[82] ^= 1
    with tp.Reader(bytes(damaged)) as r, pytest.raises(tp.IntegrityError):
        r.verify()


def test_verify_batches_share_one_read_across_empty_files_and_aliases(tmp_path):
    path = tmp_path / "many"
    count = 5000
    with tp.create(path) as writer:
        for i in range(count):
            # Path order differs from physical order. Each pair starts at
            # the same offset, and there are more entries than one batch.
            writer.put(f"z{i:04}", b"")
            writer.put(f"a{i:04}", bytes([i % 256]))
        writer._index.put("alias", writer._index.lookup("a3000"))
    raw = path.read_bytes()
    calls = []

    def read_at(start, size):
        if 80 <= start < 80 + count:
            calls.append((start, size))
            with pytest.raises(RuntimeError, match="index is in use"):
                reader.clear_cache()
        return raw[start : start + size]

    with tp.Reader(read_at, size=len(raw)) as reader:
        assert reader.verify() == 2 * count + 1
        assert calls == [(80, count)]
        reader.clear_cache()
        assert reader.read_file("z4999") == b""


def test_verify_checks_each_digest_for_shared_bytes(tmp_path):
    path = tmp_path / "mismatch"
    with tp.create(path) as writer:
        writer.put("a", b"shared")
        alias = writer._index.lookup("a")
        alias["stored_sha256"] = "00" * 32
        writer._index.put("b", alias)
    with tp.Reader(path) as reader:
        for decode in (True, False):
            with pytest.raises(tp.IntegrityError):
                reader.verify(decode=decode)
            assert reader.read_file("a") == b"shared"


def test_encrypted_pages_relocated_and_edited(tmp_path):
    work, out = tmp_path / "work", tmp_path / "out"
    password = "example"
    with tp.create(work, work=True, passcode=password, page_size=512) as w:
        w.put("removed", b"old")
        for i in range(120):
            w.put(f"src/{i:03}", bytes([i]) * 200, compress=bool(i % 2))
    with tp.Reader(work, passcode=password) as before:
        saved = {p: before.read_stored(p) for p in before.files if p.startswith("src/")}
        assert before.verify() == 121
    prefix = work.read_bytes()
    with tp.edit(work, passcode=password, page_size=512) as w:
        w.remove("removed")
        w.move("src/001", "dst")
        w.put("extra", b"")
    assert work.read_bytes().startswith(prefix)
    tp.squash(work, out, passcode=password, page_size=512)
    with tp.Reader(out, passcode=password) as r:
        assert r.verify() == 121
        assert r.read_file("extra") == b""
        assert r.read_file("dst") == b"\x01" * 200
        assert all(
            r.read_stored("dst" if path == "src/001" else path) == value
            for path, value in saved.items()
        )


def test_cache_invalidation_during_page_load(tmp_path):
    archive = tmp_path / "nested"
    with tp.create(archive, page_size=512) as writer:
        for i in range(700):
            writer.put(f"dir/{i:03}", b"data")
    data = archive.read_bytes()
    stop, record = root(data)
    loads = []
    fail = True

    def fetch(start, length):
        if record["pages_start"] <= start < stop:
            loads.append(start)
            with pytest.raises(RuntimeError, match="index is in use"):
                reader.clear_cache()
            if fail:
                raise OSError("retry")
        return data[start : start + length]

    with tp.Reader(fetch, size=len(data)) as reader:
        with pytest.raises(OSError, match="retry"):
            reader.stat("dir/420")
        reader.clear_cache()
        fail = False
        assert reader.read_file("dir/420") == b"data"
        assert len(loads) >= 3
        reader.clear_cache()
        assert len(reader.files) == 700


@pytest.mark.parametrize("batch,descending", [(12, False), (1, True)])
def test_repeated_splits_at_directory_edges(tmp_path, batch, descending):
    archive = tmp_path / "work"
    with tp.create(archive, work=True, page_size=512) as w:
        w.put("fixed", b"unchanged")
    expected = {"fixed": b"unchanged"}
    count = 96 * batch
    for first in range(0, count, batch):
        with tp.edit(archive, page_size=512) as patch:
            for i in range(first, first + batch):
                key = f"dir/k{count - i if descending else i:08d}"
                expected[key] = struct.pack("<I", i)
                patch.put(key, expected[key], compress=False)

    data = archive.read_bytes()
    reads = []

    def fetch(start, length):
        reads.append(length)
        return data[start : start + length]

    with tp.Reader(fetch, size=len(data)) as reader:
        assert reader.stat(key)["type"] == "file_blob"
        # Include the header, footer and root. The path must not follow one
        # page for every split of the same shard.
        assert len(reads) <= 9
        assert reader.read_file(key) == expected[key]
        assert reader.files == sorted(expected)
        assert all(reader.read_file(path) == value for path, value in expected.items())
