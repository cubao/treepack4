"""A live directory client. Never mix results from different sessions."""

from __future__ import annotations

import json
import re
from urllib.error import HTTPError
from urllib.parse import unquote_plus, urlencode, urlsplit
from urllib.request import Request

from ._codec import MAX_FILE
from ._core import FormatError
from ._source import SourceChanged, http_get
from .folder import _validate, _walk
from .reader import Entry, Tree, _check_range, _file_limit

_KINDS = ("file_blob", "dir", "symlink")
_METADATA_LIMIT = 32 << 20


class LiveReader(Tree):
    """Remote tree interface with per-request revalidation and no archive offsets."""

    def __init__(self, url, *, timeout=30, max_file_size=MAX_FILE):
        self.timeout = timeout
        self.max_file_size = _file_limit(max_file_size)
        address = urlsplit(url)
        if address.scheme not in ("http", "https") or not address.hostname:
            raise ValueError("live source must be HTTP(S)")
        address = address._replace(path=address.path.rstrip("/"), fragment="")
        data, _, _ = http_get(Request(address.geturl()), timeout, limit=_METADATA_LIMIT)
        info = json.loads(data)
        if (
            not isinstance(info, dict)
            or type(info.get("version")) is not int
            or info["version"] != 1
            or not isinstance(info.get("session"), str)
            or not re.fullmatch(r"[A-Za-z0-9_-]+", info["session"])
        ):
            raise FormatError("not a live directory")
        # Keep gateway parameters byte-for-byte. Only the live protocol's
        # path parameter belongs to the client.
        self._params = [
            field
            for field in address.query.split("&")
            if field and unquote_plus(field.partition("=")[0]) != "path"
        ]
        self._base = address._replace(path=address.path + "/" + info["session"] + "/")
        self._failed = False

    def _request(self, op, path, span=None):
        if self._failed:
            raise SourceChanged("live session invalidated, reopen the directory")
        query = "&".join([*self._params, urlencode({"path": _validate(path)})])
        url = self._base._replace(path=self._base.path + op, query=query).geturl()
        try:
            limit = self.max_file_size if op == "file" else _METADATA_LIMIT
            data, _, _ = http_get(Request(url), self.timeout, span=span, limit=limit)
        except SourceChanged:
            self._failed = True
            raise
        except HTTPError as exc:
            if exc.code != 404:
                raise
            data = None
        if self._failed:
            raise SourceChanged("live session invalidated, reopen the directory")
        if data is None or op == "file":
            return data
        value = json.loads(data)
        if value is None:
            raise FormatError("missing live metadata")
        return value

    def list_dir(self, path=""):
        items = self._request("list", path)
        if items is None:
            return []
        if not isinstance(items, list):
            raise FormatError("invalid live directory")
        entries = []
        seen = set()
        for item in items:
            if (
                not isinstance(item, list)
                or len(item) != 2
                or not isinstance(item[0], str)
                or not item[0]
                or "/" in item[0]
                or item[0] in seen
                or item[1] not in _KINDS
            ):
                raise FormatError("invalid live entry")
            name = _validate(item[0])
            seen.add(name)
            entries.append(Entry(name, item[1]))
        return entries

    def stat(self, path):
        entry = self._request("stat", path)
        if entry is None:
            return None
        if not isinstance(entry, dict) or entry.get("type") not in _KINDS:
            raise FormatError("invalid live descriptor")
        if entry["type"] != "dir":
            size = entry.get("original_size")
            if type(size) is not int or size < 0:
                raise FormatError("invalid live file size")
        if entry["type"] == "symlink" and not isinstance(entry.get("target"), str):
            raise FormatError("invalid live link")
        return entry

    def read_file(self, path):
        return self._request("file", path)

    def read_range(self, path, start, end):
        _check_range(start, end, self.max_file_size)
        if start == end:
            info = self.stat(path)
            if info is None or info["type"] == "dir":
                return None
            if not 0 <= start <= info["original_size"]:
                raise ValueError("invalid range")
            return b""
        return self._request("file", path, (start, end))

    def walk(self):
        return _walk(self, "")
