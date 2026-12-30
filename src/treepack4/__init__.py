"""TreePack v1–v4 reading and v4 writing."""

from ._codec import IntegrityError, PasscodeError
from ._core import FormatError
from ._source import ConflictError, ImmutableError, SourceChanged
from .folder import Folder, VirtualArchive, pack
from .live import LiveReader
from .reader import Entry, Reader, ResolutionError, Tree
from .server import Server, serve
from .writer import Writer, checkout, create, edit, recover, squash

TreePackReader = Reader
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
