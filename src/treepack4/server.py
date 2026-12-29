"""HTTP byte-range and session-based directory service."""

from __future__ import annotations

import json
import re
import secrets
import threading
import time
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from ._source import SourceChanged
from .folder import Folder, VirtualArchive, _identity, _validate
from .live import LiveReader as LiveReader

_CHUNK = 1 << 20


def _range(value, size):
    if value is None:
        return 0, size
    match = re.fullmatch(r"bytes=(\d*)-(\d*)", value.strip())
    if not match or not any(match.groups()):
        raise ValueError("expected one byte range")
    left, right = match.groups()
    if left:
        start = int(left)
        stop = min(size, int(right) + 1) if right else size
    else:
        start = max(0, size - int(right))
        stop = size
    if start >= stop:
        raise ValueError("unsatisfiable range")
    return start, stop


class _Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        # The URL is a capability; keep session tokens out of access logs.
        pass

    def _start(
        self,
        status,
        size,
        content_type="application/octet-stream",
        content_range=None,
        *,
        ranges=False,
    ):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(size))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-store")
        if ranges:
            self.send_header("Accept-Ranges", "bytes")
        if content_range:
            self.send_header("Content-Range", content_range)
        origin = self.server.origin
        if origin is not None:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges")
            self.send_header("Access-Control-Allow-Headers", "Range, If-Match")
            self.send_header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
        self.end_headers()
        self._started = True

    def _json(self, status, value):
        data = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()
        self._start(status, len(data), "application/json; charset=utf-8")
        if self.command != "HEAD":
            self.wfile.write(data)

    def _bytes(self, size, read):
        if self.headers.get("If-Match") not in (None, "*"):
            # A changing directory cannot supply a guaranteed strong ETag.
            return self._json(412, {"error": "SourceChanged"})
        value = self.headers.get("Range") if self.command == "GET" else None
        if self.headers.get("If-Range"):
            value = None
        try:
            start, end = _range(value, size)
        except ValueError:
            return self._start(416, 0, content_range=f"bytes */{size}", ranges=True)
        partial = value is not None
        cr = f"bytes {start}-{end - 1}/{size}" if partial else None
        if self.command == "HEAD":
            return self._start(200, size, ranges=True)
        # Check the first part before sending headers, abort on a later change.
        first = read(start, min(end - start, _CHUNK))
        self._start(206 if partial else 200, end - start, content_range=cr, ranges=True)
        self.wfile.write(first)
        pos = start + len(first)
        while pos < end:
            data = read(pos, min(end - pos, _CHUNK))
            if not data:
                raise SourceChanged("source truncated during transfer")
            self.wfile.write(data)
            pos += len(data)

    def do_OPTIONS(self):
        self._start(204, 0)

    def _serve(self):
        parsed = urlsplit(self.path)
        server = self.server
        if parsed.path == server.route:
            if server.mode == "range":
                return self._bytes(server.archive.size, server.archive.read)
            if self.command == "HEAD":
                return self._start(200, 0)
            return self._json(200, {"session": server.session(), "version": 1})
        if server.mode != "live" or not parsed.path.startswith(server.route + "/"):
            return self._json(404, {"error": "NotFound"})
        token, sep, op = parsed.path[len(server.route) + 1 :].partition("/")
        if not sep or op not in ("list", "stat", "file"):
            return self._json(404, {"error": "NotFound"})
        tree = server.get_tree(token)
        if tree is None:
            return self._json(410, {"error": "Expired"})
        query = parse_qs(parsed.query, keep_blank_values=True, errors="strict", max_num_fields=1)
        path = _validate(query.get("path", [""])[0])
        if op == "list":
            return self._json(200, tree.list_dir(path))
        info = tree.stat(path)
        if info is None or (op == "file" and info["type"] == "dir"):
            return self._json(404, {"error": "NotFound"})
        if op == "stat":
            return self._json(200, info)
        return self._bytes(
            info["original_size"], lambda start, n: tree.read_range(path, start, start + n)
        )

    def do_GET(self):
        self._started = False
        try:
            return self._serve()
        except (BrokenPipeError, ConnectionResetError):
            return
        except SourceChanged:
            status, error = 409, "SourceChanged"
        except (FileNotFoundError, NotADirectoryError, IsADirectoryError):
            status, error = 404, "NotFound"
        except PermissionError:
            status, error = 403, "Forbidden"
        except ValueError:
            status, error = 400, "BadRequest"
        except OSError:
            status, error = 409, "Unavailable"
        if self._started:
            self.close_connection = True
            return
        return self._json(status, {"error": error})

    do_HEAD = do_GET


class Server(ThreadingHTTPServer):
    """Call serve_forever() on this bound HTTP server. The URL contains an ephemeral token."""

    def __init__(self, directory, *, mode="range", host="127.0.0.1", port=0, origin=None, ttl=1800):
        if mode not in ("range", "live"):
            raise ValueError("mode must be range or live")
        if origin is not None and any(c in origin for c in "\r\n"):
            raise ValueError("invalid CORS origin")
        self.directory = Path(directory).resolve(strict=True)
        if not self.directory.is_dir():
            raise NotADirectoryError(directory)
        self._identity = _identity(self.directory.lstat())
        self.mode, self.origin, self.ttl = mode, origin, ttl
        self._sessions = OrderedDict()
        self._lock = threading.Lock()
        self.route = (
            "/" + secrets.token_urlsafe(24) + ("/archive.treepack" if mode == "range" else "/live")
        )
        self.archive = VirtualArchive(self.directory) if mode == "range" else None
        super().__init__((host, port), _Handler)
        self.url = f"http://{host}:{self.server_port}{self.route}"

    def session(self):
        token = secrets.token_urlsafe(24)
        try:
            tree = Folder(self.directory)
        except OSError as exc:
            raise SourceChanged("server directory unavailable") from exc
        if tree.root != self.directory or tree._pins[""].stamp != self._identity:
            raise SourceChanged("server directory replaced")
        with self._lock:
            self._sessions[token] = (time.monotonic(), tree)
            while len(self._sessions) > 64:
                self._sessions.popitem(last=False)
        return token

    def get_tree(self, token):
        with self._lock:
            seen, tree = self._sessions.pop(token, (0, None))
            now = time.monotonic()
            if tree is not None and now - seen < self.ttl:
                self._sessions[token] = (now, tree)
                return tree
        return None


def serve(directory, *, mode="range", host="127.0.0.1", port=0, origin=None, ttl=1800):
    """Bind to loopback by default. Use server.url and server.serve_forever()."""
    return Server(directory, mode=mode, host=host, port=port, origin=origin, ttl=ttl)
