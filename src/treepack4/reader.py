"""Lazy snapshot reader for local, in-memory, callback and HTTP sources."""

from __future__ import annotations

import hashlib
import json
from functools import partial
from typing import NamedTuple

from . import _core
from ._codec import MAX_FILE, MAX_INDEX, Crypto, IntegrityError, check_sha, decompress, root_aad
from ._core import FOOTER_SIZE, HEADER_SIZE, FormatError
from ._source import source as make_source


class Entry(NamedTuple):
    name: str
    type: str


class ResolutionError(ValueError):
    """A tree mount is cyclic or cannot be resolved."""


def _page(source, crypto, version, base, start, end, sha):
    if end - start > MAX_INDEX:
        raise FormatError("oversized stored page")
    stored = source.read(start + base, end - start)
    if sha:
        check_sha(stored, sha)
    return decompress(
        crypto.open(stored, b"treepack-v4-page" if version == 4 else b"treepack-v3-blob"), MAX_INDEX
    )


def _footer(raw, header, identity, end, work):
    record = _core.footer(raw, identity, end, work)
    check_sha(header + raw[:96], record["commit"])
    return record


class Tree:
    """Tree-level operations shared by archives, folders and live sessions."""

    def stat(self, path):
        raise NotImplementedError

    def list_dir(self, path=""):
        raise NotImplementedError

    def walk(self):
        raise NotImplementedError

    def read_file(self, path):
        raise NotImplementedError

    def read_range(self, path, start, end):
        raise NotImplementedError

    @property
    def files(self):
        return [p for p, t in self.walk() if t in ("file_blob", "symlink", "external_ref")]

    def read_file_text(self, path, encoding="utf-8", **kwargs):
        data = self.read_file(path, **kwargs)
        return None if data is None else data.decode(encoding)

    def read_file_json(self, path, **kwargs):
        data = self.read_file(path, **kwargs)
        return None if data is None else json.loads(data)

    def resolve_tree(self, *, resolve_refs=False):
        """Expand every directory. Files stay as descriptors, external bytes stay external."""

        def expand(reader, seen):
            tree = {}
            for path, tag in reader.walk():
                dest = tree
                *parents, name = path.split("/")
                for parent in parents:
                    dest = dest[parent]
                if tag in ("dir", "dir_index_ref"):
                    dest[name] = {}
                else:
                    entry = reader.stat(path)
                    if resolve_refs and tag == "treepack_ref":
                        child = reader._mount(entry, seen)
                        if child is None:
                            raise ResolutionError(f"unresolved mount at {path!r}")
                        dest[name] = expand(child, seen | {(entry["backend"], entry["ref"])})
                    else:
                        dest[name] = entry
            return tree

        return expand(self, set())


class Reader(Tree):
    """Open a snapshot lazily. Callbacks take (absolute_offset, length)."""

    def __init__(
        self,
        source,
        *,
        size=None,
        passcode=None,
        headers=None,
        timeout=30,
        ref_resolver=None,
        external_resolver=None,
        max_file_size=MAX_FILE,
    ):
        if not isinstance(max_file_size, int) or max_file_size < 0:
            raise ValueError("invalid per-file limit")
        self._source = make_source(source, size, headers, timeout)
        self._passcode = passcode
        self._index = None
        self._cache = None
        self._closed = False
        self.ref_resolver = ref_resolver
        self.external_resolver = external_resolver
        self.max_file_size = max_file_size
        self._children = {}
        self._footer = None

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def close(self):
        if not self._closed:
            self._closed = True
            self._cache = self._index = self._passcode = self._crypto = None
            self._children.clear()
            self._source.close()

    def _ensure(self):
        if self._closed:
            raise ValueError("reader is closed")
        if self._index is not None:
            return self._index
        src = self._source
        with src.lock():
            head = src.read(0, 32)
            if head[:20] == b"TreePack" + bytes(4) + b"\x04" + bytes(7):
                head += src.read(32, HEADER_SIZE - 32)
            info = _core.header(head)
            version = info["version"]
            self._header = head
            self._info = info
            if version == 4:
                if src.size is None:
                    raise ValueError("v4 callback requires size")
                if src.size < HEADER_SIZE + FOOTER_SIZE + 1:
                    raise FormatError("truncated v4 archive")
                prefetch = min(src.size - HEADER_SIZE, 16384 if src.remote else FOOTER_SIZE)
                tail = src.read(src.size - prefetch, prefetch)
                self._footer = _footer(
                    tail[-FOOTER_SIZE:], head, info["id"], src.size, info["work"]
                )
                f = self._footer
                if f["size"] > MAX_INDEX:
                    raise FormatError("oversized root")
                missing = max(0, src.size - prefetch - f["start"])
                start = max(0, f["start"] - (src.size - prefetch))
                stored = src.read(f["start"], missing) + tail[start:-FOOTER_SIZE]
                check_sha(stored, f["digest"])
                crypto = Crypto(info["enc"] if info["encrypted"] else b"", self._passcode)
                aad = root_aad(head, f["generation"], f["previous"], f["start"])
                base, limit = 0, f["start"]
            else:
                if info["size"] > MAX_INDEX:
                    raise FormatError("oversized root")
                crypto = Crypto(src.read(32, 40) if info["encrypted"] else b"", self._passcode)
                stored = src.read(info["start"], info["size"])
                aad = b"treepack-v3-meta"
                base, limit = info["start"] + info["size"], 0
            packed = decompress(crypto.open(stored, aad), MAX_INDEX)
            index = _core.Index(packed, version, limit, info["encrypted"])
            index.set_loader(partial(_page, src, crypto, version, base))
            self._crypto, self._index, self._base = crypto, index, base
            self._passcode = None
            return index

    @property
    def version(self):
        self._ensure()
        return self._info["version"]

    @property
    def meta(self):
        return self._ensure().meta

    @property
    def is_encrypted(self):
        self._ensure()
        return self._info["encrypted"]

    @property
    def kdf(self):
        self._ensure()
        return self._crypto.kdf

    @property
    def is_work(self):
        self._ensure()
        return self._info["work"]

    @property
    def commit(self):
        self._ensure()
        return self._footer["commit"].hex() if self._footer else None

    @property
    def generation(self):
        self._ensure()
        return self._footer["generation"] if self._footer else None

    @property
    def blob_offset(self):
        self._ensure()
        return self._base

    @property
    def blob_length(self):
        index = self._ensure()
        return self._source.size if self._footer else index.blob_length

    def load_bytes(self, start, end):
        self._ensure()
        return self._source.read(start, end - start)

    def stat(self, path):
        """Return a copy of the descriptor, without loading descendant indexes."""
        return self._ensure().lookup(path)

    def list_dir(self, path=""):
        return [Entry(*pair) for pair in self._ensure().list(path, False)]

    def walk(self):
        return (Entry(*pair) for pair in self._ensure().list("", True))

    @property
    def inline_values(self):
        return [(p, self.stat(p)["value"]) for p, t in self.walk() if t == "value"]

    @property
    def refs(self):
        return [e for e in self.walk() if e.type in ("external_ref", "treepack_ref")]

    def blob_info(self, path):
        entry = self.stat(path)
        if not entry or entry["type"] != "file_blob":
            return None
        s, e = entry["range"]
        return {
            **entry,
            "blob_offset": s,
            "blob_size": e - s,
            "original_size": entry.get("original_size", e - s),
        }

    def _stored(self, entry):
        s, e = entry["range"]
        if e - s > self.max_file_size + (8 << 20):
            raise FormatError("stored file exceeds read limit")
        stored = self.load_bytes(self._base + s, self._base + e)
        if self._footer and "stored_sha256" in entry:
            check_sha(stored, entry["stored_sha256"])
        return stored

    def read_stored(self, path):
        """Exact on-disk bytes, including any encryption envelope."""
        entry = self.stat(path)
        return self._stored(entry) if entry and entry["type"] == "file_blob" else None

    def _raw(self, entry):
        return self._crypto.open(
            self._stored(entry), b"treepack-v4-file" if self._footer else b"treepack-v3-blob"
        )

    def read_raw_blob(self, path):
        """Return a decrypted block, keeping its compression frame."""
        entry = self.stat(path)
        return self._raw(entry) if entry and entry["type"] == "file_blob" else None

    def clear_cache(self):
        self._cache = None
        if self._index is not None:
            self._index.clear_cache()

    def read_range(self, path, start, end):
        """Read decoded [start, end). A partial uncompressed read has no whole-file checksum."""
        if not 0 <= start <= end or end - start > self.max_file_size:
            raise ValueError("invalid file range")
        entry = self.stat(path)
        if entry is None or entry["type"] != "file_blob":
            return None
        if self.is_encrypted or entry["compressed"]:
            data = self._file(entry)
            if end > len(data):
                raise ValueError("range outside file")
            return data[start:end]
        left, right = entry["range"]
        if end > right - left:
            raise ValueError("range outside file")
        if not start and end == right - left:
            return self._file(entry)
        return self.load_bytes(self._base + left + start, self._base + left + end)

    def _file(self, entry):
        key = (
            tuple(entry["range"]),
            entry["compressed"],
            entry.get("stored_sha256"),
            entry.get("original_size"),
        )
        if self._cache and key == self._cache[0]:
            return self._cache[1]
        original = entry.get("original_size")
        if original is not None and original > self.max_file_size:
            raise FormatError("file exceeds read limit")
        raw = self._raw(entry)
        data = decompress(raw, self.max_file_size) if entry["compressed"] else raw
        if len(data) > self.max_file_size or (self._footer and len(data) != original):
            raise IntegrityError("wrong decoded file size")
        if len(data) <= (8 << 20) and not self._source.remote:
            self._cache = (key, data)
        return data

    def read_file(self, path, *, follow_symlink=False):
        for hop in range(41):
            entry = self.stat(path)
            if not entry:
                return None
            tag = entry["type"]
            if tag == "file_blob":
                return self._file(entry)
            if tag == "value":
                return entry["value"].encode()
            if tag != "symlink":
                return None
            target = entry["target"]
            if not follow_symlink:
                return target.encode()
            if hop == 40:
                return None
            # Legacy absolute targets were interpreted relative to the parent.
            stack = (
                []
                if self._footer and target.startswith("/")
                else [x for x in path.split("/") if x][:-1]
            )
            for piece in target.split("/"):
                if piece == "..":
                    if stack:
                        stack.pop()
                elif piece not in (".", ""):
                    stack.append(piece)
            path = "/".join(stack)
        return None

    def _mount(self, entry, seen):
        key = (entry["backend"], entry["ref"])
        if key in seen or len(seen) >= 40:
            raise ResolutionError("cyclic or too deep treepack reference")
        if self.ref_resolver is None:
            return None
        if key not in self._children:
            self._children[key] = self.ref_resolver(entry["ref"], entry["backend"])
        return self._children[key]

    def files_with_refs(self):
        """Recursively enumerate mounted files. Require explicit resolvers."""

        def expand(reader, prefix, seen):
            for path, tag in reader.walk():
                if tag in ("file_blob", "symlink", "external_ref"):
                    yield prefix + path
                elif tag == "treepack_ref":
                    entry = reader.stat(path)
                    child = reader._mount(entry, seen)
                    if child is None:
                        raise ResolutionError(f"unresolved mount at {path!r}")
                    yield from expand(
                        child, prefix + path + "/", seen | {(entry["backend"], entry["ref"])}
                    )

        return list(expand(self, "", set()))

    def read_file_with_refs(self, path, *, follow_symlink=False):
        parts = [p for p in path.split("/") if p]
        reader, seen = self, set()
        while parts:
            for i in range(len(parts)):
                local = "/".join(parts[: i + 1])
                entry = reader.stat(local)
                if not entry:
                    return None
                if entry["type"] == "treepack_ref":
                    reader = reader._mount(entry, seen)
                    if reader is None:
                        return None
                    seen.add((entry["backend"], entry["ref"]))
                    parts = parts[i + 1 :]
                    break
            else:
                if entry["type"] == "external_ref" and reader.external_resolver:
                    return reader.external_resolver(entry["ref"], entry["backend"])
                return reader.read_file(local, follow_symlink=follow_symlink)
        return None

    def verify(self, *, decode=True):
        """Verify every reachable stored range. Decode files and check tags by default."""
        if (
            self.version < 4
            and self._source.size is not None
            and self.blob_offset + self.blob_length != self._source.size
        ):
            raise IntegrityError("legacy archive length mismatch")
        self.clear_cache()
        count = 0
        for path, tag in self.walk():
            if tag == "file_blob":
                entry = self.stat(path)
                if decode and (self.is_encrypted or entry["compressed"]):
                    self._file(entry)
                else:
                    s, e = entry["range"]
                    sha = hashlib.sha256()
                    for offset in range(s, e, 1 << 20):
                        sha.update(self._source.read(self._base + offset, min(e - offset, 1 << 20)))
                    if self._footer and "stored_sha256" in entry:
                        if sha.hexdigest() != entry["stored_sha256"]:
                            raise IntegrityError("stored SHA-256 mismatch")
                count += 1
        return count
