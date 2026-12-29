"""Lazy snapshot reader for local, in-memory, callback and HTTP sources."""

from __future__ import annotations

import hashlib
import json
from contextlib import contextmanager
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


def _file_limit(value):
    if type(value) is not int or value < 0:
        raise ValueError("invalid per-file limit")
    return value


def _inline_bytes(text, limit):
    if len(text) <= limit:
        data = text.encode()
        if len(data) <= limit:
            return data
    raise FormatError("file exceeds read limit")


def _check_range(start, end, limit):
    if (
        type(start) is not int
        or type(end) is not int
        or not 0 <= start <= end
        or end - start > limit
    ):
        raise ValueError("invalid file range")


class _Pages:
    """Single lookups stay exact. Scans can fetch adjacent directory pages together."""

    def __init__(self, source, crypto, version, base, first, stop):
        self.source = source
        self.crypto = crypto
        self.aad = b"treepack-v4-page" if version == 4 else b"treepack-v3-blob"
        self.base = base
        self.first, self.stop = first, stop
        self.windows = {}
        self.fetched = set()
        self.scans = 0
        self.complete = False

    def prefetch(self, index, path, recursive):
        """Read only the current set of reachable pages, including older commits."""
        if self.complete:
            return
        offset = -1
        window = memoryview(b"")

        def load(start, end, digest, first, stop):
            nonlocal offset, window
            if recursive and self.first <= start < end <= self.stop:
                return self(start, end, digest)
            if end - start > MAX_INDEX:
                raise FormatError("oversized stored page")
            if first != offset or stop - first != len(window):
                window = memoryview(self.source.read(self.base + first, stop - first))
                offset = first
            return self._decode(window[start - first : end - first], digest)

        index.prefetch(path, recursive, load)
        if recursive:
            self.complete = True

    @contextmanager
    def scan(self):
        self.scans += 1
        try:
            yield
        finally:
            self.scans -= 1
            if not self.scans:
                self.windows.clear()
                self.fetched.clear()

    def _scan_range(self, start, end):
        # Directory pages are written bottom-up. A depth-first traversal
        # moves back and forth across boundaries, so keep multiple windows.
        size = 1 << 20
        parts = []
        while start < end:
            offset = self.first + ((start - self.first) // size) * size
            stop = min(self.stop, offset + size)
            # Keep recently used routing pages when a large scan reaches the
            # last windows. Their offsets often follow all the leaf pages.
            window = self.windows.pop(offset, None)
            if window is None:
                if offset in self.fetched:
                    # An evicted window is never speculatively fetched twice.
                    parts.append(self.source.read(start, min(stop, end) - start))
                    start = stop
                    continue
                window = memoryview(self.source.read(offset, stop - offset))
                if len(self.windows) >= 8:
                    self.windows.pop(next(iter(self.windows)))
                self.fetched.add(offset)
            self.windows[offset] = window
            parts.append(window[start - offset : min(stop, end) - offset])
            start = stop
        return parts[0] if len(parts) == 1 else b"".join(parts)

    def __call__(self, start, end, digest):
        if end - start > MAX_INDEX:
            raise FormatError("oversized stored page")
        if self.scans and self.first <= start < end <= self.stop:
            stored = self._scan_range(start, end)
        else:
            stored = self.source.read(start + self.base, end - start)
        return self._decode(stored, digest)

    def _decode(self, stored, digest):
        if digest:
            check_sha(stored, digest)
        return decompress(self.crypto.open(stored, self.aad), MAX_INDEX)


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

        tree = {}
        for path, tag in self.walk():
            dest = tree
            *parents, name = path.split("/")
            for parent in parents:
                dest = dest[parent]
            dest[name] = {} if tag in ("dir", "dir_index_ref") else self.stat(path)
        return tree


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
        self.max_file_size = _file_limit(max_file_size)
        self._source = make_source(source, size, headers, timeout)
        self._passcode = passcode
        self._index = None
        self._cache = None
        self._closed = False
        self.ref_resolver = ref_resolver
        self.external_resolver = external_resolver
        self._children = {}
        self._footer = None

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def close(self):
        if not self._closed:
            self._closed = True
            self._cache = self._index = self._passcode = self._crypto = self._pages = None
            self._children.clear()
            self._source.close()

    def _ensure(self):
        if self._closed:
            raise ValueError("reader is closed")
        if self._index is not None:
            return self._index
        src = self._source
        with src.lock():
            head = src.header()
            if len(head) == 32 and head[:20] == b"TreePack" + bytes(4) + b"\x04" + bytes(7):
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
                prefetch = min(
                    src.size - HEADER_SIZE, (8192 + FOOTER_SIZE) if src.remote else FOOTER_SIZE
                )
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
                params = b""
                if info["encrypted"]:
                    params = head[32:72] if len(head) >= 72 else src.read(32, 40)
                crypto = Crypto(params, self._passcode)
                prefix = (
                    head[info["start"] : info["start"] + info["size"]] if len(head) != 32 else b""
                )
                stored = prefix + src.read(info["start"] + len(prefix), info["size"] - len(prefix))
                aad = b"treepack-v3-meta"
                base, limit = info["start"] + info["size"], 0
            packed = decompress(crypto.open(stored, aad), MAX_INDEX)
            index = _core.Index(packed, version, limit, info["encrypted"])
            self._pages = _Pages(src, crypto, version, base, index.pages_start, limit)
            index.set_loader(self._pages)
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
        index = self._ensure()
        if self._footer:
            self._pages.prefetch(index, path, False)
        return [Entry(*pair) for pair in index.list(path, False)]

    @contextmanager
    def _scan(self):
        index = self._ensure()
        # A single-generation archive has one contiguous page region. Later
        # commits can still reference any number of earlier regions.
        with self._pages.scan():
            if self._footer and self._footer["previous"]:
                self._pages.prefetch(index, "", True)
            yield index

    def walk(self):
        with self._scan() as index:
            entries = index.list("", True)
        return (Entry(*pair) for pair in entries)

    @property
    def files(self):
        with self._scan() as index:
            return index.files()

    def resolve_tree(self, *, resolve_refs=False):
        def expand(reader, seen):
            with reader._scan() as index:
                tree, mounts = index.tree_and_mounts()
            for path, parent, name in mounts:
                child, branch = reader._require_mount(path, parent[name], seen)
                parent[name] = expand(child, branch)
            return tree

        if resolve_refs:
            return expand(self, set())
        with self._scan() as index:
            return index.resolve_tree()

    @property
    def inline_values(self):
        with self._scan() as index:
            return index.select(True)

    @property
    def refs(self):
        with self._scan() as index:
            return [Entry(*pair) for pair in index.select(False)]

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

    def _stored(self, key, data=None, limit=None):
        start, end, _, _, digest = key
        if end - start > (self.max_file_size if limit is None else limit) + (8 << 20):
            raise FormatError("stored file exceeds read limit")
        if data is None:
            data = self._source.read_blob(self._base + start, end - start)
        if digest:
            check_sha(data, digest)
        return data

    def read_stored(self, path):
        """Exact on-disk bytes, including any encryption envelope."""
        key = self._ensure().content(path)
        return self._stored(key) if isinstance(key, tuple) else None

    def _raw(self, key, stored=None, limit=None):
        data = self._stored(key, stored, limit)
        if not self._crypto.info:
            return data
        return self._crypto.open(data, b"treepack-v4-file" if self._footer else b"treepack-v3-blob")

    def read_raw_blob(self, path):
        """Return a decrypted block, keeping its compression frame."""
        key = self._ensure().content(path)
        return self._raw(key) if isinstance(key, tuple) else None

    def clear_cache(self):
        if self._index is not None:
            self._index.clear_cache()
            self._pages.complete = False
        self._cache = None
        self._source.clear_cache()

    def read_range(self, path, start, end):
        """Read decoded [start, end). A partial uncompressed read has no whole-file checksum."""
        _check_range(start, end, self.max_file_size)
        key = self._ensure().content(path)
        if not isinstance(key, tuple):
            return None
        left, right, compressed, _, _ = key
        if self._crypto.info or compressed:
            data = self._file(key)
            if end > len(data):
                raise ValueError("range outside file")
            return data[start:end]
        if end > right - left:
            raise ValueError("range outside file")
        if not start and end == right - left:
            return self._file(key)
        return self._source.read(self._base + left + start, end - start)

    def _file(self, key, stored=None, limit=None):
        if limit is None:
            limit = self.max_file_size
        if stored is None and self._cache and key == self._cache[0]:
            if len(self._cache[1]) > limit:
                raise FormatError("file exceeds read limit")
            return self._cache[1]
        start, end, compressed, original, _ = key
        if (original is not None and original > limit) or (
            not compressed and not self._crypto.info and end - start > limit
        ):
            raise FormatError("file exceeds read limit")
        raw = self._raw(key, stored, limit)
        data = decompress(raw, limit) if compressed else raw
        if len(data) > limit or (self._footer and len(data) != original):
            raise IntegrityError("wrong decoded file size")
        if (
            stored is None
            and len(data) <= (8 << 20)
            and not self._source.remote
            and (key[4] or not self._footer)
        ):
            self._cache = (key, data)
        return data

    def read_file(self, path, *, follow_symlink=False):
        return self._read_entry(
            path, self._ensure().content(path), follow_symlink, self.max_file_size
        )

    def _read_entry(self, path, entry, follow_symlink, limit):
        for hop in range(41):
            if isinstance(entry, tuple):
                return self._file(entry, limit=limit)
            if not entry:
                return None
            tag = entry["type"]
            if tag == "value":
                return _inline_bytes(entry["value"], limit)
            if tag != "symlink":
                return None
            target = entry["target"]
            if not follow_symlink:
                return _inline_bytes(target, limit)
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
            entry = self._ensure().content(path)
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

    def _require_mount(self, path, entry, seen):
        child = self._mount(entry, seen)
        if child is None:
            raise ResolutionError(f"unresolved mount at {path!r}")
        return child, seen | {(entry["backend"], entry["ref"])}

    def files_with_refs(self):
        """Recursively enumerate mounted files. Require explicit resolvers."""

        def expand(reader, seen):
            with reader._scan() as index:
                names, mounts = index.files_and_mounts()
            if not mounts:
                return names
            result = []
            start = 0
            for stop, path, entry in mounts:
                result.extend(names[start:stop])
                child, branch = reader._require_mount(path, entry, seen)
                prefix = path + "/"
                result.extend(prefix + name for name in expand(child, branch))
                start = stop
            result.extend(names[start:])
            return result

        return expand(self, set())

    def read_file_with_refs(self, path, *, follow_symlink=False):
        reader, seen = self, set()
        limit = self.max_file_size
        while path:
            entry, rest = reader._ensure().locate(path)
            kind = entry["type"] if isinstance(entry, dict) else None
            if kind == "external_ref" and reader.external_resolver is not None:
                data = reader.external_resolver(entry["ref"], entry["backend"])
                if data is not None:
                    if not isinstance(data, bytes):
                        raise TypeError("external resolver must return bytes or None")
                    if len(data) > limit:
                        raise FormatError("external file exceeds read limit")
                return data
            if kind != "treepack_ref":
                return reader._read_entry(path, entry, follow_symlink, limit)
            reader = reader._mount(entry, seen)
            if reader is None:
                return None
            limit = min(limit, reader.max_file_size)
            seen.add((entry["backend"], entry["ref"]))
            path = rest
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
        limit = 1 << 20
        window_start = -1
        window = memoryview(b"")

        def verify_batch(start, end, blocks):
            nonlocal window_start, window
            if end - start > limit:
                # A large extent is delivered on its own. Only encoded content
                # needs a complete buffer for decoding or authentication.
                _, _, compressed, _, digest = blocks[0]
                if decode and (self._crypto.info or compressed):
                    self._file(blocks[0])
                    return
                sha = hashlib.sha256() if digest else None
                for offset in range(start, end, limit):
                    chunk = self._source.read(self._base + offset, min(end - offset, limit))
                    if sha:
                        sha.update(chunk)
                if sha and sha.digest() != digest:
                    raise IntegrityError("stored SHA-256 mismatch")
                return
            # Several batches of tiny files may share one physical read.
            if window_start != start or len(window) != end - start:
                window = memoryview(self._source.read(self._base + start, end - start))
                window_start = start
            for block in blocks:
                left, right, compressed, _, digest = block
                data = window[left - start : right - start]
                if decode and (self._crypto.info or compressed):
                    self._file(block, data)
                elif digest:
                    check_sha(data, digest)

        with self._scan() as index:
            return index.scan(limit, verify_batch)
