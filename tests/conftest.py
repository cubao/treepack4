from __future__ import annotations

import base64
import hashlib
import re
from pathlib import Path

import pytest


@pytest.fixture(scope="session")
def vectors():
    text = (Path(__file__).parents[1] / "docs" / "compat" / "vectors.md").read_text(
        encoding="utf-8"
    )
    found = re.findall(
        r"^### (\w+)\.treepack\n\n(\d+) 字节，SHA-256 为 \x60([a-f0-9]+)\x60。\n\n"
        r"\x60{3}text\n([A-Za-z0-9+/=\n]+)\n\x60{3}$",
        text,
        re.MULTILINE,
    )
    assert len(found) == 5
    decoded = {}
    for name, size, digest, encoded in found:
        raw = base64.b64decode(encoded.replace("\n", ""), validate=True)
        assert len(raw) == int(size) and hashlib.sha256(raw).hexdigest() == digest
        decoded[name] = raw
    return decoded
