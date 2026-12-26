from collections.abc import Callable, Iterator
from contextlib import AbstractContextManager
from http.server import ThreadingHTTPServer
from os import PathLike
from pathlib import Path
from typing import Any, Literal, NamedTuple, TypeAlias

__all__ = [
    "ConflictError",
    "Entry",
    "Folder",
    "FormatError",
    "ImmutableError",
    "IntegrityError",
    "LiveReader",
    "PasscodeError",
    "Reader",
    "ResolutionError",
    "Server",
    "SourceChanged",
    "Tree",
    "TreePackReader",
    "VirtualArchive",
    "Writer",
    "checkout",
    "create",
    "edit",
    "pack",
    "recover",
    "serve",
    "squash",
]

_Path: TypeAlias = str | PathLike[str]
_Source: TypeAlias = _Path | bytes | Callable[[int, int], bytes]
_Meta: TypeAlias = dict[str, Any]
_Kdf: TypeAlias = Literal["argon2id", "pbkdf2"]
_Mode: TypeAlias = Literal["range", "live"]

class FormatError(ValueError): ...
class IntegrityError(FormatError): ...
class PasscodeError(ValueError): ...
class ResolutionError(ValueError): ...
class ImmutableError(ValueError): ...
class ConflictError(OSError): ...
class SourceChanged(OSError): ...

class Entry(NamedTuple):
    name: str
    type: str

class Tree:
    @property
    def files(self) -> list[str]: ...
    def stat(self, path: str) -> _Meta | None: ...
    def list_dir(self, path: str = "") -> list[Entry]: ...
    def walk(self) -> Iterator[Entry]: ...
    def read_file(self, path: str) -> bytes | None: ...
    def read_file_text(self, path: str, encoding: str = "utf-8", **kwargs: Any) -> str | None: ...
    def read_file_json(self, path: str, **kwargs: Any) -> Any: ...
    def read_range(self, path: str, start: int, end: int) -> bytes | None: ...
    def resolve_tree(self, *, resolve_refs: bool = False) -> _Meta: ...

class Reader(Tree):
    ref_resolver: Callable[[str, str], Reader | None] | None
    external_resolver: Callable[[str, str], bytes | None] | None
    max_file_size: int
    def __init__(
        self,
        source: _Source,
        *,
        size: int | None = None,
        passcode: str | None = None,
        headers: dict[str, str] | None = None,
        timeout: float = 30,
        ref_resolver: Callable[[str, str], Reader | None] | None = None,
        external_resolver: Callable[[str, str], bytes | None] | None = None,
        max_file_size: int = 536870912,
    ) -> None: ...
    def __enter__(self) -> Reader: ...
    def __exit__(self, *exc: Any) -> None: ...
    def close(self) -> None: ...
    def clear_cache(self) -> None: ...
    @property
    def version(self) -> int: ...
    @property
    def meta(self) -> _Meta: ...
    @property
    def is_encrypted(self) -> bool: ...
    @property
    def kdf(self) -> _Kdf | None: ...
    @property
    def is_work(self) -> bool: ...
    @property
    def commit(self) -> str | None: ...
    @property
    def generation(self) -> int | None: ...
    @property
    def blob_offset(self) -> int: ...
    @property
    def blob_length(self) -> int: ...
    @property
    def refs(self) -> list[Entry]: ...
    @property
    def inline_values(self) -> list[tuple[str, str]]: ...
    def load_bytes(self, start: int, end: int) -> bytes: ...
    def blob_info(self, path: str) -> _Meta | None: ...
    def read_stored(self, path: str) -> bytes | None: ...
    def read_raw_blob(self, path: str) -> bytes | None: ...
    def read_file(self, path: str, *, follow_symlink: bool = False) -> bytes | None: ...
    def files_with_refs(self) -> list[str]: ...
    def read_file_with_refs(self, path: str, *, follow_symlink: bool = False) -> bytes | None: ...
    def verify(self, *, decode: bool = True) -> int: ...

TreePackReader = Reader

class Writer:
    level: int
    page_size: int
    commit: str | None
    def __init__(
        self,
        stream: Any,
        crypto: Any,
        *,
        work: bool = False,
        level: int = 3,
        page_size: int = 8192,
        base: Reader | None = None,
    ) -> None: ...
    def put(
        self,
        path: str,
        data: bytes,
        *,
        compress: bool | None = None,
        attributes: _Meta | None = None,
    ) -> None: ...
    def put_stored(
        self,
        path: str,
        stored: bytes,
        *,
        compressed: bool,
        original_size: int,
        attributes: _Meta | None = None,
    ) -> None: ...
    def put_file(
        self,
        path: str,
        source: _Path,
        *,
        compress: bool | None = None,
        attributes: _Meta | None = None,
    ) -> None: ...
    def mkdir(self, path: str) -> None: ...
    def value(self, path: str, value: str) -> None: ...
    def symlink(self, path: str, target: str) -> None: ...
    def external(self, path: str, ref: str, backend: str, original_size: int) -> None: ...
    def mount(self, path: str, ref: str, backend: str) -> None: ...
    def set_meta(self, meta: _Meta) -> None: ...
    def move(self, source: str, dest: str) -> None: ...
    def remove(self, path: str, *, recursive: bool = False) -> None: ...

def create(
    path: _Path,
    *,
    work: bool = False,
    passcode: str | None = None,
    kdf: _Kdf = "argon2id",
    level: int = 3,
    page_size: int = 8192,
    meta: _Meta | None = None,
) -> AbstractContextManager[Writer]: ...
def edit(
    path: _Path,
    *,
    passcode: str | None = None,
    expected_commit: str | None = None,
    level: int = 3,
    page_size: int = 8192,
) -> AbstractContextManager[Writer]: ...
def pack(
    directory: _Path,
    dest: _Path,
    *,
    passcode: str | None = None,
    kdf: _Kdf = "argon2id",
    work: bool = False,
    level: int = 3,
    compress: bool | None = None,
    page_size: int = 8192,
    meta: _Meta | None = None,
) -> str: ...
def checkout(
    source: _Source, dest: _Path, *, passcode: str | None = None, page_size: int = 8192
) -> str: ...
def squash(
    source: _Source,
    dest: _Path,
    *,
    passcode: str | None = None,
    level: int | None = None,
    page_size: int = 8192,
) -> str: ...
def recover(source: _Path, dest: _Path, *, passcode: str | None = None) -> dict[str, str | int]: ...

class Folder(Tree):
    root: Path
    def __init__(self, directory: _Path) -> None: ...
    def read_range(self, path: str, start: int = 0, end: int | None = None) -> bytes: ...
    def walk(self, path: str = "") -> Iterator[Entry]: ...

class VirtualArchive:
    size: int
    tree: Folder
    def __init__(
        self, directory: _Path, *, meta: _Meta | None = None, page_size: int = 8192
    ) -> None: ...
    def read(self, start: int, length: int) -> bytes: ...
    def __call__(self, start: int, length: int) -> bytes: ...

class LiveReader(Tree):
    def __init__(self, url: str, *, timeout: float = 30) -> None: ...

class Server(ThreadingHTTPServer):
    directory: Path
    mode: _Mode
    origin: str | None
    url: str
    ttl: float
    archive: VirtualArchive | None
    def __init__(
        self,
        directory: _Path,
        *,
        mode: _Mode = "range",
        host: str = "127.0.0.1",
        port: int = 0,
        origin: str | None = None,
        ttl: float = 1800,
    ) -> None: ...
    def session(self) -> str: ...
    def get_tree(self, token: str) -> Folder | None: ...

def serve(
    directory: _Path,
    *,
    mode: _Mode = "range",
    host: str = "127.0.0.1",
    port: int = 0,
    origin: str | None = None,
    ttl: float = 1800,
) -> Server: ...
