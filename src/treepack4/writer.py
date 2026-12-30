"""Single-commit v4 exports and optimistic, append-only local edits."""

from __future__ import annotations

import hashlib
import os
import shutil
import stat
import sys
import tempfile
from contextlib import closing, contextmanager
from pathlib import Path

from . import _core
from ._codec import MAX_INDEX, Crypto, IntegrityError, compressor, frame_size, root_aad
from ._codec import compress as zstd_compress
from ._core import FOOTER_SIZE, HEADER_SIZE, FormatError
from ._source import ConflictError, ImmutableError, file_lock
from .reader import Reader, _footer

PAGE_SIZE = 8192
COPY_CHUNK = 1 << 20
_RESERVED = {"type", "range", "compressed", "original_size", "stored_sha256"}


def _sync_handle(handle):
    handle.flush()
    os.fsync(handle.fileno())


def _sync_parent(path):
    if os.name == "posix":
        fd = os.open(path.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


@contextmanager
def _publish(path):
    """Publish a complete file without ever replacing an existing directory entry."""
    path = Path(path)
    if os.path.lexists(path):
        raise FileExistsError(path)
    with tempfile.NamedTemporaryFile(prefix=".treepack4-", dir=path.parent, delete=False) as stream:
        scratch = Path(stream.name)
        try:
            yield stream
            _sync_handle(stream)
            stream.close()
            if sys.platform == "emscripten":
                # MEMFS has no hard links. Reserve the destination exclusively
                # after staging succeeds, including if the name appeared meanwhile.
                with scratch.open("rb") as src:
                    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                    try:
                        with os.fdopen(fd, "wb") as dst:
                            shutil.copyfileobj(src, dst, COPY_CHUNK)
                            _sync_handle(dst)
                    except BaseException:
                        path.unlink()
                        raise
            elif os.name == "nt":
                os.rename(scratch, path)  # Windows refuses an existing destination.
            else:
                os.link(scratch, path)
                scratch.unlink()
            _sync_parent(path)
        finally:
            stream.close()
            scratch.unlink(missing_ok=True)


def _check_level(level):
    if isinstance(level, bool) or not isinstance(level, int) or not -131072 <= level <= 22:
        raise ValueError("invalid zstd compression level")


class Writer:
    """One transaction. Use create() or edit() as a context manager."""

    def __init__(self, stream, crypto, *, work=False, level=3, page_size=PAGE_SIZE, base=None):
        _check_level(level)
        self.level, self.page_size = level, page_size
        self._stream, self._crypto = stream, crypto
        self._compressor = zstd_compress if level == 3 else None
        self._done = False
        self.commit = None
        if base is None:
            self._header = _core.make_header(os.urandom(16), crypto.info, work)
            self._base = 0
            self._previous = 0
            self._generation = 1
            self._index = _core.Index(bool(crypto.info))
            self._stream.write(self._header)
        else:
            self._header = base._header
            self._base = base._source.size
            self._previous = self._base - FOOTER_SIZE
            self._generation = base.generation + 1
            self._index = base._ensure()

    def _active(self):
        if self._done:
            raise ValueError("transaction is closed")

    def _pos(self):
        return self._base + self._stream.tell()

    def put_stored(
        self, path, stored: bytes, *, compressed: bool, original_size: int, attributes=None
    ):
        """Insert an already sealed block. The caller must use this document's crypto context."""
        self._active()
        if not isinstance(stored, bytes):
            raise TypeError("stored data must be bytes")
        self._append_blob(path, stored, compressed, original_size, attributes)

    def _append_blob(self, path, stored, compressed, original_size, attributes):
        """Register the descriptor only after every source and write check succeeds."""
        start = self._pos()
        try:
            if isinstance(stored, bytes):
                written = len(stored)
                if self._stream.write(stored) != written:
                    raise OSError("short write to staging file")
                sha = hashlib.sha256(stored)
            else:
                # Only uncompressed, unencrypted disk imports stream chunks.
                written = 0
                sha = hashlib.sha256()
                for chunk in stored:
                    if self._stream.write(chunk) != len(chunk):
                        raise OSError("short write to staging file")
                    written += len(chunk)
                    sha.update(chunk)
                if written != original_size:
                    raise ConflictError("file size changed during packing")
            self._index.put_blob(
                path, start, start + written, compressed, original_size, sha.digest(), attributes
            )
        except BaseException:
            # A caller may catch an invalid path or attribute and keep writing.
            # Never include rejected payloads in a later successful commit.
            try:
                self._stream.seek(start - self._base)
                self._stream.truncate()
            except BaseException:
                self._done = True
                raise
            raise

    def put(self, path, data: bytes, *, compress: bool | None = None, attributes=None):
        """Write bytes. By default keep a compressed frame only when it saves space."""
        self._active()
        if not isinstance(data, bytes):
            raise TypeError("expected bytes")
        compressed = False
        payload = data
        if compress or (compress is None and len(data) >= 64):
            if self._compressor is None:
                self._compressor = compressor(self.level)
            candidate = self._compressor(data)
            if compress or len(candidate) < len(data):
                compressed = True
                payload = candidate
        stored = self._crypto.seal(payload, b"treepack-v4-file")
        self._append_blob(path, stored, compressed, len(data), attributes)

    def put_file(self, path, source, *, compress=None, attributes=None):
        self._active()
        with open(source, "rb") as inp:
            before = os.fstat(inp.fileno())
            if not stat.S_ISREG(before.st_mode):
                raise ValueError("expected a regular file")

            def read_chunks(chunk_size):
                if chunk_size is None:
                    yield inp.read()
                else:
                    yield from iter(lambda: inp.read(chunk_size), b"")
                after = os.fstat(inp.fileno())
                if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
                    raise ConflictError("file changed during packing")

            self._put_disk_file(path, before.st_size, read_chunks, compress, attributes)

    def _put_disk_file(self, path, size, read_chunks, compress, attributes=None):
        """Choose the encoding here. The caller owns opening and checking the source."""
        self._active()
        stream = not self._crypto.info and (
            compress is False or (compress is None and size > 64 << 20)
        )
        with closing(read_chunks(COPY_CHUNK if stream else None)) as chunks:
            if stream:
                self._append_blob(path, chunks, False, size, attributes)
            else:
                data = b"".join(chunks)
                if len(data) != size:
                    raise ConflictError("file size changed during packing")
                self.put(path, data, compress=compress, attributes=attributes)

    def mkdir(self, path):
        self._active()
        self._index.mkdir(path)

    def value(self, path, value):
        self._active()
        self._index.put(path, {"type": "value", "value": value})

    def symlink(self, path, target):
        self._active()
        self._index.put(path, {"type": "symlink", "target": target})

    def mount(self, path, ref, backend):
        self._active()
        self._index.put(path, {"type": "treepack_ref", "ref": ref, "backend": backend})

    def external(self, path, ref, backend, original_size):
        self._active()
        self._index.put(
            path,
            {
                "type": "external_ref",
                "ref": ref,
                "backend": backend,
                "original_size": original_size,
            },
        )

    def set_meta(self, meta):
        self._active()
        self._index.set_meta(meta)

    def move(self, source, dest):
        self._active()
        self._index.move(source, dest)

    def remove(self, path, *, recursive=False):
        self._active()
        try:
            self._index.remove(path, recursive)
        except IndexError as exc:
            raise FileNotFoundError(path) from exc

    def _encode_metadata(self, packed, aad):
        if len(packed) > MAX_INDEX:
            raise ValueError("index exceeds uncompressed limit")
        stored = self._crypto.seal(zstd_compress(packed), aad)
        if len(stored) > MAX_INDEX:
            raise ValueError("index exceeds stored limit")
        return stored

    def _store_page(self, packed):
        data = self._encode_metadata(packed, b"treepack-v4-page")
        start = self._pos()
        self._stream.write(data)
        return start, start + len(data), hashlib.sha256(data).digest()

    def _finish(self):
        self._active()
        self._done = True
        root = self._index.encode(self._store_page, self.page_size, self._pos())
        pos = self._pos()
        stored = self._encode_metadata(
            root, root_aad(self._header, self._generation, self._previous, pos)
        )
        self._stream.write(stored)
        prefix = _core.footer_prefix(
            self._generation,
            self._previous,
            pos,
            len(stored),
            self._header[24:40],
            hashlib.sha256(stored).digest(),
        )
        commit = hashlib.sha256(self._header + prefix).digest()
        return prefix + commit

    def _close(self):
        self._done = True
        self._crypto = self._index = self._stream = self._compressor = None


@contextmanager
def _new(path, crypto, work, level, page_size, meta):
    with _publish(path) as stream:
        w = Writer(stream, crypto, work=work, level=level, page_size=page_size)
        try:
            if meta is not None:
                w.set_meta(meta)
            yield w
            footer = w._finish()
            stream.write(footer)
        finally:
            w._close()
    w.commit = footer[-32:].hex()


def create(
    path, *, work=False, passcode=None, kdf="argon2id", level=3, page_size=PAGE_SIZE, meta=None
):
    """Create a NEW immutable archive, or opt into a local work file with work=True."""
    return _new(path, Crypto.new(passcode, kdf), work, level, page_size, meta)


def _work_identity(path, sd):
    p = path.lstat()
    if not stat.S_ISREG(p.st_mode) or p.st_nlink != 1 or not os.path.samestat(p, sd):
        raise ImmutableError("edit requires an unaliased local work file")
    return (sd.st_dev, sd.st_ino, sd.st_size, sd.st_mtime_ns)


def _append(path, identity, reader, staged, footer):
    flags = os.O_RDWR | os.O_APPEND | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
    with os.fdopen(os.open(path, flags), "r+b") as out, file_lock(out, exclusive=True):
        if identity != _work_identity(path, os.fstat(out.fileno())):
            raise ConflictError("working file changed")
        out.seek(0)
        head = out.read(HEADER_SIZE)
        if head != reader._header:
            raise ConflictError("working file replaced")
        out.seek(-FOOTER_SIZE, os.SEEK_END)
        current = _footer(out.read(FOOTER_SIZE), head, head[24:40], identity[2], True)
        if current["commit"] != reader._footer["commit"]:
            raise ConflictError("another edit committed first")
        staged.seek(0)
        out.seek(0, os.SEEK_END)
        shutil.copyfileobj(staged, out, COPY_CHUNK)
        _sync_handle(out)
        out.write(footer)
        _sync_handle(out)


@contextmanager
def edit(path, *, passcode=None, expected_commit=None, level=3, page_size=PAGE_SIZE):
    """Stage changes and append to a local work file if its base is still current."""
    path = Path(path)
    info = path.lstat()
    identity = _work_identity(path, info)
    with Reader(path, passcode=passcode) as reader:
        if not reader.is_work:
            raise ImmutableError("immutable archive: use checkout() to create a local work file")
        if expected_commit is not None and reader.commit != expected_commit:
            raise ConflictError("stale base commit")
        with tempfile.TemporaryFile(dir=path.parent) as staged:
            w = Writer(staged, reader._crypto, level=level, page_size=page_size, base=reader)
            try:
                yield w
                footer = w._finish()
                _append(path, identity, reader, staged, footer)
            finally:
                w._close()
    w.commit = footer[-32:].hex()


def _copy_tree(reader, writer):
    """Copy live spans in physical order. Check files independently, including shared blocks."""
    start_offset = reader.blob_offset
    read = reader._source.read
    write = writer._stream.write

    def transfer(start, end, files):
        offset = start_offset + start
        missing = []
        if end - start > COPY_CHUNK:
            # A large file is a batch of its own.
            digest = hashlib.sha256()
            left = end - start
            while left:
                chunk = read(offset, min(left, COPY_CHUNK))
                digest.update(chunk)
                write(chunk)
                offset += len(chunk)
                left -= len(chunk)
            expected = files[0][1]
            if not expected:
                missing.append(digest.digest())
            elif digest.digest() != expected:
                raise IntegrityError("damaged file while copying")
        else:
            buf = memoryview(read(offset, end - start))
            pos = 0
            for size, expected in files:
                actual = hashlib.sha256(buf[pos : pos + size]).digest()
                if not expected:
                    missing.append(actual)
                elif actual != expected:
                    raise IntegrityError("damaged file while copying")
                pos += size
            write(buf)
        return missing

    with reader._scan() as index:
        index.repack(
            writer._index,
            transfer,
            lambda path: _original_size(reader, path, reader.stat(path)),
            COPY_CHUNK,
        )


def _original_size(reader, path, entry):
    if "original_size" in entry:
        return entry["original_size"]
    s, e = entry["range"]
    if not entry["compressed"]:
        return e - s - (28 if reader.is_encrypted else 0)
    if reader.is_encrypted:
        prefix = reader.read_raw_blob(path)[:18]
    else:
        prefix = reader.load_bytes(reader.blob_offset + s, reader.blob_offset + min(e, s + 18))
    size = frame_size(prefix)
    return size if size >= 0 else len(reader.read_file(path))


def _reencode(reader, writer, *, recompress):
    for path, tag in reader.walk():
        if tag in ("dir", "dir_index_ref"):
            writer.mkdir(path)
            continue
        entry = reader.stat(path)
        if tag != "file_blob":
            writer._index.put(path, entry)
            continue
        attrs = {k: v for k, v in entry.items() if k not in _RESERVED}
        if recompress:
            writer.put(path, reader.read_file(path), compress=True, attributes=attrs)
        else:
            raw = reader.read_raw_blob(path)
            writer.put_stored(
                path,
                writer._crypto.seal(raw, b"treepack-v4-file"),
                compressed=entry["compressed"],
                original_size=_original_size(reader, path, entry),
                attributes=attrs,
            )


def _export(reader, dest, *, work, passcode, level, page_size):
    version = reader.version
    crypto = reader._crypto
    if version == 3 and reader.is_encrypted:
        # A v3 blob has a different AEAD domain. Preserve the frame and re-seal.
        if passcode is None:
            raise ValueError("exporting encrypted v3 requires the document passcode")
        crypto = Crypto.new(passcode, reader.kdf)
    with _new(dest, crypto, work, 3 if level is None else level, page_size, reader.meta) as w:
        if level is None and not (version == 3 and reader.is_encrypted):
            _copy_tree(reader, w)
        else:
            _reencode(reader, w, recompress=level is not None)
    return w.commit


def squash(source, dest, *, passcode=None, level=None, page_size=PAGE_SIZE):
    """Export a fresh immutable v4 archive. Only an explicit level recompresses files."""
    with Reader(source, passcode=passcode) as reader:
        return _export(
            reader, dest, work=False, passcode=passcode, level=level, page_size=page_size
        )


def checkout(source, dest, *, passcode=None, page_size=PAGE_SIZE):
    """Copy the selected tree to a new editable local file, preserving its encoding."""
    with Reader(source, passcode=passcode) as reader:
        return _export(reader, dest, work=True, passcode=passcode, level=None, page_size=page_size)


def _candidates(file, total):
    """Search backward, including magic strings straddling a window boundary."""
    end = total
    extra = b""
    while end > HEADER_SIZE:
        start = max(HEADER_SIZE, end - COPY_CHUNK)
        file.seek(start)
        buf = file.read(end - start) + extra
        pos = len(buf)
        while True:
            pos = buf.rfind(b"TP4END\r\n", 0, pos)
            if pos < 0:
                break
            tail_end = start + pos + FOOTER_SIZE
            if tail_end <= total:
                yield tail_end
        extra = buf[:7]
        end = start


def _chain(file, header, info, chosen):
    end = chosen
    expected = None
    while True:
        file.seek(end - FOOTER_SIZE)
        record = _footer(file.read(FOOTER_SIZE), header, info["id"], end, info["work"])
        if expected is not None and record["generation"] != expected:
            raise FormatError("broken history")
        if not record["previous"]:
            return
        expected = record["generation"] - 1
        end = record["previous"] + FOOTER_SIZE


def recover(source, dest, *, passcode=None):
    """Explicitly recover the latest verifiable local snapshot to a NEW archive."""
    with open(source, "rb") as file, file_lock(file):
        header = file.read(HEADER_SIZE)
        info = _core.header(header)
        if info["version"] != 4:
            raise FormatError("only v4 supports commit recovery")
        total = os.fstat(file.fileno()).st_size

        def read_at(pos, length):
            file.seek(pos)
            return file.read(length)

        for end in _candidates(file, total):
            try:
                _chain(file, header, info, end)
                with Reader(read_at, size=end, passcode=passcode) as reader:
                    reader.verify()
                    result = {
                        "generation": reader.generation,
                        "commit": reader.commit,
                        "ignored_bytes": total - end,
                    }
                    _export(
                        reader, dest, work=False, passcode=passcode, level=None, page_size=PAGE_SIZE
                    )
                    return result
            except FormatError:
                continue
    raise FormatError("no valid v4 commit found")
