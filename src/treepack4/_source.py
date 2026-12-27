"""Exact byte ranges with a stable size and, for HTTP, a pinned validator."""

from __future__ import annotations

import os
import re
import sys
import threading
from contextlib import contextmanager, nullcontext
from http.client import IncompleteRead
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from ._core import HEADER_SIZE, FormatError


class SourceChanged(OSError):
    """A live source or HTTP representation changed between requests."""


class ConflictError(OSError):
    """The working file no longer matches the selected commit."""


class ImmutableError(ValueError):
    """Only explicit local working files accept patches."""


_wasm_lock = threading.RLock()


@contextmanager
def file_lock(file, *, exclusive=False):
    """Lock only while selecting a committed root or publishing an append."""
    if sys.platform == "emscripten":
        # Pyodide work files belong to a single interpreter. MEMFS lacks flock.
        with _wasm_lock:
            yield
    elif os.name == "nt":
        import msvcrt

        fd = file.fileno()

        def lock_byte_zero(mode):
            # A buffered seek can leave the descriptor at the end of a read-ahead
            # window. msvcrt locks from the descriptor's actual offset.
            offset = os.lseek(fd, 0, os.SEEK_CUR)
            os.lseek(fd, 0, os.SEEK_SET)
            try:
                msvcrt.locking(fd, mode, 1)
            finally:
                os.lseek(fd, offset, os.SEEK_SET)

        lock_byte_zero(msvcrt.LK_LOCK if exclusive else msvcrt.LK_RLCK)
        try:
            yield
        finally:
            lock_byte_zero(msvcrt.LK_UNLCK)
    else:
        import fcntl

        fcntl.flock(file, fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH)
        try:
            yield
        finally:
            fcntl.flock(file, fcntl.LOCK_UN)


class Source:
    size: int | None = None
    remote = False

    def _read(self, start: int, size: int) -> bytes:
        raise NotImplementedError

    def read(self, start: int, size: int) -> bytes:
        if start < 0 or size < 0 or (self.size is not None and start + size > self.size):
            raise FormatError("range outside source")
        if not size:
            return b""
        data = self._read(start, size)
        if not isinstance(data, bytes):
            raise OSError("range source must return bytes")
        if len(data) != size:
            raise FormatError("truncated byte range")
        return data

    def header(self):
        length = HEADER_SIZE if self.size is not None and self.size >= HEADER_SIZE else 32
        return self.read(0, length)

    def read_blob(self, start, size):
        return self.read(start, size)

    def clear_cache(self):
        pass

    def lock(self):
        return nullcontext()

    def close(self):
        pass


class FileSource(Source):
    def __init__(self, path=None, *, file=None, locked=False):
        self.file = open(path, "rb", buffering=0) if file is None else file
        self.owned = file is None
        self.locked = locked
        self._mutex = threading.Lock()
        self._fd = self.file.fileno()
        self.size = os.fstat(self._fd).st_size
        self.clear_cache()

    @contextmanager
    def lock(self):
        with nullcontext() if self.locked else file_lock(self.file):
            self.size = os.fstat(self.file.fileno()).st_size
            yield

    def _read(self, start, size):
        if hasattr(os, "pread"):
            return os.pread(self._fd, size, start)
        with self._mutex:
            self.file.seek(start)
            return self.file.read(size)

    def clear_cache(self):
        self._window = (-1, b"")
        self._last_end = -1

    def read_blob(self, start, size):
        # Read ahead only after sequential file accesses. Keep random reads,
        # index loads and caller-supplied range sources exact.
        end = start + size
        contiguous = self._last_end == start
        self._last_end = end
        base, data = self._window
        if base <= start and end <= base + len(data):
            return data[start - base : end - base]
        if contiguous and size < 32768 and end <= self.size:
            data = self.read(start, min(131072, self.size - start))
            self._window = (start, data)
            return data[:size]
        return self.read(start, size)

    def close(self):
        self.clear_cache()
        if self.owned:
            self.file.close()


class CallbackSource(Source):
    def __init__(self, callback, size):
        self._read = callback
        self.size = None if size in (None, -1) else size


class HTTPSource(Source):
    remote = True

    def __init__(self, url, headers=None, timeout=30):
        self.url = url
        self.headers = dict(headers or {})
        self.timeout = timeout
        self.etag = None

    def header(self):
        # A single request covers every version. A short legacy archive may
        # legitimately end inside the requested interval.
        return self._read(0, HEADER_SIZE, header=True)

    def _read(self, start, size, *, header=False):
        end = start + size - 1
        request = Request(self.url)
        for name, value in self.headers.items():
            if name.lower() in ("range", "if-match", "accept-encoding"):
                raise ValueError("reserved HTTP range header")
            # User-supplied headers may carry credentials for the original origin.
            request.add_unredirected_header(name, value)
        request.add_header("Accept-Encoding", "identity")
        request.add_header("Range", f"bytes={start}-{end}")
        if self.etag is not None and not self.etag.startswith("W/"):
            request.add_header("If-Match", self.etag)
        try:
            response = urlopen(request, timeout=self.timeout)
        except HTTPError as exc:
            exc.close()
            if exc.code in (409, 410, 412):
                raise SourceChanged("source changed or expired") from exc
            raise
        with response:
            if (
                response.status != 206
                or response.headers.get("Content-Encoding", "identity") != "identity"
            ):
                raise OSError("expected unencoded HTTP 206")
            m = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", response.headers.get("Content-Range", ""))
            if header and m and int(m[3]) < size:
                size = int(m[3])
                end = size - 1
            if not m or int(m[1]) != start or int(m[2]) != end or int(m[3]) <= end:
                raise OSError("bad Content-Range")
            total, tag = int(m[3]), response.headers.get("ETag")
            if self.size is not None and (self.size != total or self.etag != tag):
                raise SourceChanged("HTTP object changed")
            self.etag, self.size = tag, total
            try:
                data = response.read(size + 1)
            except IncompleteRead as exc:
                raise SourceChanged("HTTP range interrupted") from exc
            if len(data) != size:
                raise SourceChanged("HTTP range length changed")
            return data


def source(value, size, headers, timeout):
    if isinstance(value, Source):
        return value
    if isinstance(value, bytes):
        return CallbackSource(lambda pos, length: value[pos : pos + length], len(value))
    if callable(value):
        return CallbackSource(value, size)
    if isinstance(value, str) and value.startswith(("http://", "https://")):
        return HTTPSource(value, headers, timeout)
    return FileSource(Path(value))
