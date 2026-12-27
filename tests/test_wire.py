"""Independent wire checks using native msgpack and zstandard packages."""

import hashlib
import struct

import msgpack
import pytest
import zstandard

import treepack4 as tp


@pytest.mark.parametrize(
    "meta",
    [
        b"\x82\xa4meta\x80\xa4meta\x80",
        b"\xdf\xff\xff\xff\xff",
        b"\x91" * 800 + b"\xc0",
        msgpack.packb({"meta": {}, "index": [], "blob_length": 0}),
    ],
    ids=["duplicate-key", "invalid-length", "excessive-depth", "invalid-index"],
)
def test_bad_metadata(meta):
    frame = zstandard.ZstdCompressor().compress(meta)
    head = struct.pack("<8s4i", b"TreePack", 0, 2, 0, len(frame))
    with tp.Reader(head + frame) as r, pytest.raises(tp.FormatError):
        r.list_dir()


def test_wire_layout(tmp_path):
    p = tmp_path / "plain"
    with tp.create(p, meta={"doc": "sample"}) as w:
        w.put("a", b"word", compress=False)
        w.put("empty", b"")
        w.mkdir("d")
    data = p.read_bytes()
    assert data[:24] == struct.pack("<8s4I", b"TreePack", 0, 4, 0, 0)
    assert data[40:80] == bytes(40)
    assert data[80:84] == b"word"
    tail = data[-128:]
    magic, gen, end, previous, off, n, ident, root_hash, commit = struct.unpack(
        "<8s5Q16s32s32s", tail
    )
    assert (magic, gen, end, previous, off) == (b"TP4END\r\n", 1, len(data), 0, 84)
    assert ident == data[24:40] and len(data) == off + n + 128
    assert commit == hashlib.sha256(data[:80] + tail[:96]).digest()
    assert commit.hex() == w.commit
    stored = data[off : off + n]
    assert hashlib.sha256(stored).digest() == root_hash
    record = msgpack.unpackb(zstandard.ZstdDecompressor().decompress(stored))
    assert record["meta"] == {"doc": "sample"}
    assert record["pages_start"] == 84
    assert record["tree"] == [
        0,
        {
            "a": [3, 80, 4, None, hashlib.sha256(b"word").digest()],
            "empty": [3, 84, 0, None, hashlib.sha256(b"").digest()],
            "d": [0, {}],
        },
    ]
    with tp.Reader(data) as r:
        assert r.read_file("empty") == b""
        assert r.read_file("missing") is None
        assert r.verify() == 2
    with (
        tp.Reader(lambda s, n: data[s : s + n]) as r,
        pytest.raises(ValueError, match="requires size"),
    ):
        r.list_dir()
