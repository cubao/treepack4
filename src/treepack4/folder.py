"""A directory exposed as a checked live tree or a virtual v4 byte stream."""

from __future__ import annotations

import hashlib
import os
import stat
import threading
from bisect import bisect_right
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

from ._codec import Crypto
from ._source import SourceChanged
from .reader import Entry, Tree
from .writer import COPY_CHUNK, PAGE_SIZE, Writer, create

_DIR_FLAGS = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
_FILE_FLAGS = (
    os.O_RDONLY
    | getattr(os, "O_NOFOLLOW", 0)
    | getattr(os, "O_NONBLOCK", 0)
    | getattr(os, "O_BINARY", 0)
)
_HAS_DIRFD = (
    os.open in os.supports_dir_fd
    and os.listdir in os.supports_fd
    and hasattr(os, "O_NOFOLLOW")
    and hasattr(os, "O_DIRECTORY")
)


def _validate(path: str) -> str:
    if not isinstance(path, str) or "\x00" in path:
        raise ValueError("invalid path")
    parts = [part for part in path.split("/") if part]
    if len(parts) > 256 or any(
        part in (".", "..") or (os.name == "nt" and ("\\" in part or ":" in part)) for part in parts
    ):
        raise ValueError("unsafe relative path")
    return "/".join(parts)


def _identity(info):
    return info.st_dev, info.st_ino, stat.S_IFMT(info.st_mode)


def _stamp(info):
    return (*_identity(info), info.st_size, info.st_mtime_ns, info.st_ctime_ns)


@dataclass(frozen=True)
class _Pin:
    type: str
    stamp: tuple
    target: str | None = None

    def describe(self):
        if self.type == "dir":
            return {"type": "dir"}
        d = {"type": self.type, "original_size": self.stamp[3], "mtime_ns": self.stamp[4]}
        if self.target is not None:
            d["target"] = self.target
            d["original_size"] = len(self.target.encode())
        return d


def _is_reparse(info):
    return bool(
        getattr(info, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)
    )


class Folder(Tree):
    """Per-session first-observation checks. This is not a filesystem snapshot."""

    def __init__(self, directory):
        self.root = Path(directory).resolve(strict=True)
        if not self.root.is_dir():
            raise NotADirectoryError(self.root)
        self._lock = threading.RLock()
        self._pins = {"": _Pin("dir", _identity(self.root.lstat()))}
        self._lists = {}
        self._unlisted = {}
        self._failed = False

    @contextmanager
    def _checked(self, path):
        with self._lock:
            if self._failed:
                raise SourceChanged("session invalidated; reopen the directory")
            try:
                yield
            except SourceChanged:
                self._failed = True
                raise
            except IsADirectoryError:
                raise
            except OSError as exc:
                if path in self._pins and not (
                    isinstance(exc, NotADirectoryError) and self._pins[path].type != "dir"
                ):
                    self._failed = True
                    raise SourceChanged("observed path is no longer available") from exc
                raise

    def _record(self, path, pin):
        parent, _, name = path.rpartition("/")
        if name and parent in self._lists and name not in self._lists[parent]:
            raise SourceChanged("entry added to a listed directory")
        if name and parent not in self._lists:
            self._unlisted.setdefault(parent, set()).add(name)
        if self._pins.setdefault(path, pin) != pin:
            raise SourceChanged("observed path changed")
        return pin

    @contextmanager
    def _directory(self, path):
        current = self.root
        fd = None
        partial = ""
        try:
            try:
                if _HAS_DIRFD:
                    fd = os.open(current, _DIR_FLAGS)
                root_info = os.fstat(fd) if fd is not None else current.lstat()
                self._record("", _Pin("dir", _identity(root_info)))
                for part in path.split("/") if path else ():
                    partial = f"{partial}/{part}" if partial else part
                    current = current / part
                    if fd is not None:
                        child = os.open(part, _DIR_FLAGS, dir_fd=fd)
                        os.close(fd)
                        fd = child
                        info = os.fstat(fd)
                    else:
                        info = current.lstat()
                        if not stat.S_ISDIR(info.st_mode) or _is_reparse(info):
                            raise NotADirectoryError(partial)
                    self._record(partial, _Pin("dir", _identity(info)))
            except OSError as exc:
                if partial in self._pins and self._pins[partial].type == "dir":
                    raise SourceChanged("parent directory is no longer available") from exc
                raise
            yield current, fd
            try:
                after = current.lstat()
            except OSError as exc:
                raise SourceChanged("parent directory is no longer available") from exc
            if _identity(after) != self._pins[path].stamp:
                raise SourceChanged("parent directory replaced")
        finally:
            if fd is not None:
                os.close(fd)

    def _pin(self, path, current, fd, name):
        local = name if fd is not None else current / name
        info = os.stat(local, dir_fd=fd, follow_symlinks=False)
        previous = self._pins.get(path)
        if previous and _identity(info) != previous.stamp[:3]:
            raise SourceChanged("directory entry replaced")
        if stat.S_ISLNK(info.st_mode):
            target = os.readlink(local, dir_fd=fd)
            if _stamp(info) != _stamp(os.stat(local, dir_fd=fd, follow_symlinks=False)):
                raise SourceChanged("link changed")
            pin = _Pin("symlink", _stamp(info), target)
        elif _is_reparse(info):
            raise ValueError("unsupported reparse point")
        elif stat.S_ISDIR(info.st_mode):
            pin = _Pin("dir", _identity(info))
        elif stat.S_ISREG(info.st_mode):
            pin = _Pin("file_blob", _stamp(info))
        else:
            raise ValueError("unsupported directory entry")
        return self._record(path, pin)

    def list_dir(self, path=""):
        path = _validate(path)
        with self._checked(path), self._directory(path) as (current, fd):
            before = os.fstat(fd) if fd is not None else current.lstat()
            names = tuple(sorted(os.listdir(fd if fd is not None else current)))
            membership = frozenset(names)
            if not membership.issuperset(self._unlisted.pop(path, ())):
                raise SourceChanged("an observed entry disappeared")
            if self._lists.setdefault(path, membership) != membership:
                raise SourceChanged("directory membership changed")
            entries = []
            for name in names:
                name.encode("utf-8")
                full = f"{path}/{name}" if path else name
                pin = self._pin(full, current, fd, name)
                entries.append(Entry(name, pin.type))
            after = os.fstat(fd) if fd is not None else current.lstat()
            if _stamp(before) != _stamp(after):
                raise SourceChanged("directory changed while listing")
            return entries

    def stat(self, path):
        path = _validate(path)
        parent, _, name = path.rpartition("/")
        try:
            with self._checked(path), self._directory(parent) as (current, fd):
                pin = self._pin(path, current, fd, name) if name else self._pins[""]
                return pin.describe()
        except FileNotFoundError:
            return None

    def read_range(self, path, start=0, end=None):
        path = _validate(path)
        parent, _, name = path.rpartition("/")
        if not name:
            raise IsADirectoryError(path)
        with self._checked(path), self._directory(parent) as (current, fd):
            pin = self._pin(path, current, fd, name)
            if pin.type == "dir":
                raise IsADirectoryError(path)
            size = pin.describe()["original_size"]
            if end is None:
                end = size
            if not 0 <= start <= end <= size:
                raise ValueError("range outside file")
            if pin.type == "symlink":
                return pin.target.encode()[start:end]
            local = name if fd is not None else current / name
            file = os.open(local, _FILE_FLAGS, dir_fd=fd)
            with os.fdopen(file, "rb") as stream:
                opened = _stamp(os.fstat(file))
                # On Windows stat can return creation time for ctime while fstat
                # returns change time (python/cpython#157671). Compare ctime only
                # within each API, keeping the full before/after checks for both.
                if opened != pin.stamp and not (os.name == "nt" and opened[:-1] == pin.stamp[:-1]):
                    raise SourceChanged("file replaced before read")
                stream.seek(start)
                data = stream.read(end - start)
                if _stamp(os.fstat(file)) != opened or len(data) != end - start:
                    raise SourceChanged("file changed during read")
            self._pin(path, current, fd, name)
            return data

    def read_file(self, path):
        try:
            return self.read_range(path)
        except (FileNotFoundError, IsADirectoryError):
            return None

    def walk(self, path=""):
        yield from _walk(self, _validate(path))


def _walk(tree, path):
    for name, kind in tree.list_dir(path):
        child = f"{path}/{name}" if path else name
        yield Entry(child, kind)
        if kind == "dir":
            yield from _walk(tree, child)


class _Layout:
    """The writer emits only header and index bytes. Extents supply the payload."""

    def __init__(self):
        self.offsets = []
        self.segments = []
        self.size = 0

    def tell(self):
        return self.size

    def reserve(self, source, size):
        start = self.size
        if size:
            self.offsets.append(start)
            self.segments.append(source)
            self.size += size
        return [start, self.size]

    def write(self, data):
        self.reserve(data, len(data))
        return len(data)


class VirtualArchive:
    """A plain, uncompressed v4 representation without pre-reading file contents."""

    def __init__(self, directory, *, meta=None, page_size=PAGE_SIZE):
        self.tree = Folder(directory)
        layout = self._layout = _Layout()
        w = Writer(layout, Crypto(), page_size=page_size)
        if meta is not None:
            w.set_meta(meta)
        for name, kind in self.tree.walk():
            pin = self.tree._pins[name]
            if kind == "dir":
                w.mkdir(name)
            elif kind == "symlink":
                w.symlink(name, pin.target)
            else:
                size = pin.stamp[3]
                start, end = layout.reserve(name, size)
                w._index.put_blob(name, start, end, False, size, b"", None)
        layout.write(w._finish())
        self.size = layout.tell()

    def read(self, start, length):
        if not 0 <= start <= self.size or not 0 <= length <= self.size - start:
            raise ValueError("range outside virtual archive")
        end = start + length
        chunks = []
        layout = self._layout
        with self.tree._checked(""):
            index = bisect_right(layout.offsets, start) - 1
            while start < end:
                base = layout.offsets[index]
                part = layout.segments[index]
                index += 1
                stop = min(end, layout.offsets[index]) if index < len(layout.offsets) else end
                if isinstance(part, bytes):
                    chunks.append(part[start - base : stop - base])
                else:
                    chunks.append(self.tree.read_range(part, start - base, stop - base))
                start = stop
        return b"".join(chunks)

    __call__ = read


def pack(
    directory,
    dest,
    *,
    passcode=None,
    kdf="argon2id",
    work=False,
    level=3,
    compress=None,
    page_size=PAGE_SIZE,
    meta=None,
):
    """Pack regular files, empty directories and link texts. Never follow filesystem links."""
    tree = Folder(directory)
    entries = list(tree.walk())
    with create(
        dest, passcode=passcode, kdf=kdf, work=work, level=level, page_size=page_size, meta=meta
    ) as w:
        for name, kind in entries:
            pin = tree._pins[name]
            if kind == "dir":
                w.mkdir(name)
            elif kind == "symlink":
                w.symlink(name, tree.read_file(name).decode())
            elif passcode is None and (
                compress is False or (compress is None and pin.stamp[3] > 64 << 20)
            ):
                size = pin.stamp[3]
                start = w._pos()
                sha = hashlib.sha256()
                for pos in range(0, size, COPY_CHUNK):
                    block = tree.read_range(name, pos, min(size, pos + COPY_CHUNK))
                    w._stream.write(block)
                    sha.update(block)
                if not size:
                    tree.stat(name)
                w._index.put_blob(name, start, w._pos(), False, size, sha.digest(), None)
            else:
                w.put(name, tree.read_file(name), compress=compress)
    return w.commit
