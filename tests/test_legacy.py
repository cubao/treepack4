import struct

import msgpack
import pytest
import zstandard

from treepack4 import FormatError, IntegrityError, PasscodeError, Reader


def test_browse_request_trace(vectors):
    requests = []

    def read_at(offset, size):
        requests.append((offset, size))
        return vectors["browse"][offset : offset + size]

    with Reader(read_at) as r:
        assert requests == []
        assert r.meta == {"case": "browse"}
        assert (r.version, r.blob_offset, r.blob_length) == (2, 167, 99)
        assert r.list_dir() == [("README.md", "file_blob"), ("src", "dir_index_ref")]
        assert requests == [(0, 32), (24, 143)]
        assert r.list_dir("src") == [("a.txt", "file_blob"), ("b.txt", "file_blob")]
        assert r.blob_info("src/a.txt")["blob_offset"] == 5
        assert r.read_file("/src//a.txt/") == r.read_file("src/a.txt") == b"alpha\n"
        assert requests == [(0, 32), (24, 143), (183, 83), (172, 6)]
        assert r.read_file("./src/a.txt") is None
        assert r.files == ["README.md", "src/a.txt", "src/b.txt"]
        assert r.resolve_tree()["src"]["b.txt"]["range"] == [11, 16]
    with pytest.raises(ValueError):
        r.read_file("src/a.txt")


@pytest.mark.parametrize(
    ("name", "version", "offset", "kdf"),
    [
        ("one", 1, 93, None),
        ("browse", 2, 167, None),
        ("plain3", 3, 175, None),
        ("pbkdf", 3, 246, "pbkdf2"),
        ("argon", 3, 246, "argon2id"),
    ],
)
def test_public_inputs(vectors, tmp_path, name, version, offset, kdf):
    p = tmp_path / name
    p.write_bytes(vectors[name])
    with Reader(p, passcode="demo-only") as r:
        assert (r.version, r.blob_offset, r.kdf) == (version, offset, kdf)
        assert r.is_encrypted == bool(kdf)
        assert r.is_work is False and r.commit is None
        if name == "one":
            assert r.read_file("one.txt") == b"v1\n"
            assert len(r.read_raw_blob("one.txt")) == 12
        else:
            assert r.read_file("README.md") == b"home\n"
            assert r.read_file("src/a.txt") == r.read_raw_blob("src/a.txt") == b"alpha\n"
            assert len(r.read_stored("src/a.txt")) == (34 if kdf else 6)
        assert r.verify() == len(r.files)


@pytest.mark.parametrize("kind", ["argon", "pbkdf"])
def test_passcode_checks(vectors, kind):
    for code in (None, "wrong-password"):
        with Reader(vectors[kind], passcode=code) as r, pytest.raises(PasscodeError):
            r.list_dir()


def test_incomplete_legacy_reads(vectors):
    for partial in (vectors["browse"] + b"junk", vectors["browse"][:-1]):
        with Reader(partial) as r:
            assert r.read_file("README.md") == b"home\n"
            with pytest.raises(IntegrityError):
                r.verify()


def test_bad_headers(vectors):
    b = vectors["browse"]
    for data in (b"", b"X" + b[1:], b[:8] + bytes(12) + b[20:], b[:20] + b"\xff" * 4 + b[24:]):
        with Reader(data) as r, pytest.raises(FormatError):
            r.list_dir()
    with Reader(lambda off, n: bytearray(n)) as r, pytest.raises(OSError):
        r.list_dir()


@pytest.mark.parametrize(
    "meta",
    [
        b"\x82\xa4meta\x80\xa4meta\x80",
        b"\xdf\xff\xff\xff\xff",
        b"\x91" * 800 + b"\xc0",
        msgpack.packb({"meta": {}, "index": [], "blob_length": 0}),
    ],
)
def test_bad_metadata(meta):
    frame = zstandard.ZstdCompressor().compress(meta)
    head = struct.pack("<8s4i", b"TreePack", 0, 2, 0, len(frame))
    with Reader(head + frame) as r, pytest.raises(FormatError):
        r.list_dir()
