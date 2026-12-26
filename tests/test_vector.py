"""A standalone byte-level v4 fixture, independent of our encoder."""

import base64
import hashlib
import struct
from pathlib import Path

import pytest

import treepack4 as tp


@pytest.fixture(scope="module")
def example():
    doc = Path(__file__).parents[1] / "docs" / "spec" / "vector.md"
    encoded = doc.read_text(encoding="utf-8").split("```text\n")[1].split("\n```")[0]
    raw = base64.b64decode(encoded.replace("\n", ""), validate=True)
    assert len(raw) == 1057
    assert hashlib.sha256(raw).hexdigest() == (
        "993d22dbf4866a7035298eeff28a78f630c6a025b8c623ff42c9740989a402be"
    )
    return raw


def test_selected_lengths_and_squash(tmp_path, example):
    with tp.Reader(example[:570]) as old, tp.Reader(example) as current:
        assert old.is_work and current.is_work
        assert old.meta == {"step": 1} and old.generation == 1
        assert current.meta == {"step": 2} and current.generation == 2
        assert old.files == ["src/a", "src/b"] and current.files == ["src/a", "src/c"]
        assert old.read_file("src/a") == current.read_file("src/a") == b"alpha\n"
        assert old.read_file("src/b") == b"beta\n"
        assert current.read_file("src/c") == b"gamma\n"
        assert current.stat("src/c")["range"] == [570, 576]
    p = tmp_path / "out"
    tp.squash(example, p)
    with tp.Reader(p) as r:
        assert r.generation == 1 and r.meta == {"step": 2}
        assert r.stat("src/c")["range"] == [86, 92]
        assert r.verify() == 2
        assert struct.unpack_from("<Q", p.read_bytes(), -128 + 24)[0] == 0


def test_all_partial_second_commits(example):
    for length in range(571, len(example)):
        with tp.Reader(example[:length]) as reader, pytest.raises(tp.FormatError):
            reader.list_dir()


def test_recovery_of_damaged_leaf_and_partial_tail(tmp_path, example):
    f = tmp_path / "input"
    for i, data in enumerate((example[:-1], example[:570] + b"X" + example[571:])):
        f.write_bytes(data)
        result = tp.recover(f, tmp_path / str(i))
        assert result["generation"] == 1 and result["ignored_bytes"] == len(data) - 570
        assert f.read_bytes() == data
        with tp.Reader(tmp_path / str(i)) as out:
            assert out.files == ["src/a", "src/b"]


def test_page_validation_is_lazy(example):
    with tp.Reader(example[:600] + b"X" + example[601:]) as reader:
        assert reader.list_dir() == [("src", "dir_index_ref")]
        with pytest.raises(tp.IntegrityError):
            reader.stat("src/a")
