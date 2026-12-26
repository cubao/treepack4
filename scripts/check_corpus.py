"""Offline differential test against an external corpus manifest.

Only aggregate counts and failing row numbers are emitted. The corpus and
its optional key sources are never included in the Python distribution.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import struct
import sys
import tempfile
from pathlib import Path

from treepack4 import PasscodeError, Reader, squash


def _digest(reader, expected, *, migrated=False):
    entries = list(reader.walk())
    for tag, field in (
        ("dir_index_ref", "dir_index_refs"),
        ("value", "inline_values"),
        ("external_ref", "external_refs"),
        ("treepack_ref", "treepack_refs"),
    ):
        if migrated and tag == "dir_index_ref":
            continue  # Directory page boundaries may change.
        if sum(item.type == tag for item in entries) != expected[field]:
            raise ValueError(field)
    files = sorted((p, t) for p, t in entries if t in ("file_blob", "symlink", "external_ref"))
    if len(files) != expected["files"]:
        raise ValueError("file count")
    names = hashlib.sha256()
    contents = hashlib.sha256()
    count = length = 0
    for name, tag in files:
        encoded = name.encode()
        frame = struct.pack(">Q", len(encoded)) + encoded
        names.update(frame)
        payload = reader.read_file(name)
        if tag == "external_ref":
            if payload is not None:
                raise ValueError("external reference")
            continue
        contents.update(frame)
        contents.update(hashlib.sha256(payload).digest())
        count += 1
        length += len(payload)
        del payload
    if (
        names.hexdigest() != expected["paths_sha256"]
        or contents.hexdigest() != expected["contents_sha256"]
    ):
        raise ValueError("paths or contents")
    if count != expected["members_read"] or length != expected["unpacked_bytes"]:
        raise ValueError("member sizes")
    return count, length


def compare(archive, expected, code, *, roundtrip=False):
    with Reader(archive, passcode=code) as reader:
        if reader.version != int(expected["version"][1:]) or reader.kdf != (
            expected["kdf"] or None
        ):
            raise ValueError("version")
        if reader.blob_offset + reader.blob_length != expected["size"]:
            raise ValueError("length")
        result = _digest(reader, expected)
        meta = reader.meta
    if roundtrip:
        with tempfile.TemporaryDirectory(prefix="treepack4-check-") as tmp:
            dest = Path(tmp) / "copy"
            squash(archive, dest, passcode=code)
            with Reader(dest, passcode=code) as out:
                if out.version != 4 or out.is_work or out.generation != 1:
                    raise ValueError("invalid v4 export")
                if meta != out.meta or out.kdf != (expected["kdf"] or None):
                    raise ValueError("metadata or encryption changed")
                _digest(out, expected, migrated=True)
    return result


def _local_path(root, record):
    file = (root / record["path"]).resolve()
    if not file.is_relative_to(root):
        raise ValueError("invalid corpus path")
    return file


def embedded_key(root, samples, sample):
    """Only test manifests embedded in other local, unencrypted corpus samples."""
    for source in sample.get("code_sources", []):
        if source["kind"] != "embedded":
            continue
        parent = next(s for s in samples if s["sha256"] == source["source_id"])
        if parent["kdf"]:
            continue
        with Reader(_local_path(root, parent)) as reader:
            rows = reader.read_file_json(source["test_manifest"])
            for item in rows:
                if item["sha256"] == sample["sha256"]:
                    return item["passcode"]
    return None


def check(root, samples, get_key, smoke=False, roundtrip=False, require_all=False):
    selected = passed = count = length = missing = 0
    for i, s in enumerate(samples, 1):
        if smoke and not s["smoke"]:
            continue
        selected += 1
        try:
            file = _local_path(root, s)
            code = get_key(s) if s["kdf"] else None
            if s["kdf"] and not code:
                with Reader(file) as reader:
                    try:
                        reader.list_dir()
                    except PasscodeError:
                        missing += 1
                        continue
                raise ValueError("expected protected metadata")
            n, b = compare(file, s, code, roundtrip=roundtrip)
        except Exception as err:
            print(
                f"FAIL row {i} ({s['version']}): {type(err).__name__}", file=sys.stderr, flush=True
            )
        else:
            count += n
            length += b
            passed += 1
    print(
        f"Passed {passed}/{selected}, {missing} missing passcodes, {count} members, {length} bytes"
    )
    return int(not selected or passed + missing != selected or (require_all and missing > 0))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("corpus", type=Path)
    parser.add_argument("--smoke", action="store_true")
    parser.add_argument("--roundtrip", action="store_true", help="also verify temporary v4 exports")
    parser.add_argument("--require-all", action="store_true", help="fail on unavailable passcodes")
    args = parser.parse_args()
    directory = args.corpus.resolve()
    records = [
        json.loads(line)
        for line in (directory / "manifest.jsonl").read_text(encoding="utf-8").splitlines()
    ]
    sys.exit(
        check(
            directory,
            records,
            lambda s: embedded_key(directory, records, s),
            args.smoke,
            args.roundtrip,
            args.require_all,
        )
    )
