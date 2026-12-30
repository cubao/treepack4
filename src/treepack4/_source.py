"""Exact byte ranges with a stable size and, for HTTP, a pinned validator."""

from __future__ import annotations

import os
import re
import sys
import threading
from contextlib import contextmanager, nullcontext
from http.client import IncompleteRead
from io import BytesIO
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


def _bounded_body(response, limit):
    """Read at most one excess byte, even without Content-Length."""
    data = BytesIO()
    while True:
        part = response.read(min(1 << 20, limit - data.tell() + 1))
        if not part:
            return data.getvalue()
        if len(part) > limit - data.tell():
            raise FormatError("HTTP body exceeds read limit")
        data.write(part)


def http_get(request, timeout, *, span=None, probe=False, expected=None, limit=None):
    """Read one exact, identity-encoded representation or byte range.

    Only an archive header probe may extend past EOF. A live file and a
    pinned archive both require the complete requested interval.
    """
    request.add_header("Accept-Encoding", "identity")
    if span is not None:
        start, end = span
        if not 0 <= start < end:
            raise ValueError("invalid range")
        request.add_header("Range", f"bytes={start}-{end - 1}")
    try:
        response = urlopen(request, timeout=timeout)
    except HTTPError as exc:
        exc.close()
        if exc.code in (409, 410, 412):
            raise SourceChanged("source changed or expired") from exc
        raise
    with response:
        if response.headers.get("Content-Encoding", "identity").lower() != "identity":
            raise OSError("unexpected HTTP content encoding")
        total = size = None
        tag = response.headers.get("ETag")
        if span is None:
            if response.status != 200 or "Content-Range" in response.headers:
                raise OSError("expected complete HTTP 200 response")
            if limit is None:
                raise ValueError("missing HTTP body limit")
        else:
            if response.status != 206:
                raise OSError("expected HTTP 206")
            m = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", response.headers.get("Content-Range", ""))
            if not m:
                raise OSError("bad Content-Range")
            first, last, total = map(int, m.groups())
            if probe:
                end = min(end, total)
            if first != start or last != end - 1 or not first <= last < total:
                raise OSError("bad Content-Range")
            size = end - start
        if expected is not None and expected != (total, tag):
            raise SourceChanged("HTTP object changed")
        declared = response.headers.get("Content-Length")
        if declared is not None:
            if not re.fullmatch(r"[0-9]+", declared):
                raise OSError("bad Content-Length")
            length = int(declared)
            if size is not None and length != size:
                raise SourceChanged("HTTP range length changed")
            if size is None and length > limit:
                raise FormatError("HTTP body exceeds read limit")
            size = length
        try:
            data = _bounded_body(response, limit) if size is None else response.read(size + 1)
        except IncompleteRead as exc:
            raise SourceChanged("HTTP response interrupted") from exc
        if size is not None and len(data) != size:
            raise SourceChanged("HTTP response length changed")
        return data, total, tag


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
        request = Request(self.url)
        for name, value in self.headers.items():
            if name.lower() in ("range", "if-match", "accept-encoding"):
                raise ValueError("reserved HTTP range header")
            # User-supplied headers may carry credentials for the original origin.
            request.add_unredirected_header(name, value)
        if self.etag is not None and not self.etag.startswith("W/"):
            request.add_header("If-Match", self.etag)
        expected = (self.size, self.etag) if self.size is not None else None
        data, self.size, self.etag = http_get(
            request, self.timeout, span=(start, start + size), probe=header, expected=expected
        )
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
