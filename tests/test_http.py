from __future__ import annotations

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import urlsplit

import pytest

import treepack4 as tp


@contextmanager
def endpoint(data, mode="normal"):
    seen = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            path = urlsplit(self.path).path
            seen.append((path, self.headers))
            if path == "/redirect":
                self.send_response(302)
                self.send_header("Location", "/data")
                self.end_headers()
                return
            start, end = map(int, self.headers["Range"][6:].split("-"))
            size = len(data)
            response = data[start : end + 1]
            status = 206
            tag = '"initial"'
            if mode == "full":
                response, status = data, 200
            elif mode == "wrong-length":
                response = response[:-1]
            elif mode == "bad-range":
                start += 1
            elif mode == "new-etag" and len(seen) > 1:
                tag = '"changed"'
            elif mode == "grow" and len(seen) > 1:
                size += 1
            elif mode == "precondition" and len(seen) > 1:
                response, status = b"", 412
            self.send_response(status)
            self.send_header("Content-Length", str(len(response)))
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.send_header("ETag", tag)
            if mode == "gzip":
                self.send_header("Content-Encoding", "gzip")
            self.end_headers()
            self.wfile.write(response)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as http:
        thread = Thread(target=http.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{http.server_port}", seen
        finally:
            http.shutdown()
            thread.join(5)


@pytest.mark.parametrize(
    ("mode", "error"),
    [
        ("full", OSError),
        ("gzip", OSError),
        ("bad-range", OSError),
        ("new-etag", tp.SourceChanged),
        ("precondition", tp.SourceChanged),
        ("grow", tp.SourceChanged),
        ("wrong-length", tp.SourceChanged),
    ],
)
def test_bad_http_responses(vectors, mode, error):
    with (
        endpoint(vectors["browse"], mode) as (url, _),
        tp.Reader(url) as r,
        pytest.raises(error),
    ):
        r.read_file("src/a.txt")


def test_validator_and_scoped_headers(vectors):
    with (
        endpoint(vectors["browse"]) as (url, seen),
        tp.Reader(url + "/redirect", headers={"X-Private": "test-token"}) as reader,
    ):
        assert reader.read_file("src/a.txt") == b"alpha\n"
        direct = [req for path, req in seen if path == "/redirect"]
        redirected = [req for path, req in seen if path == "/data"]
        assert len(direct) == len(redirected) == 4
        assert "If-Match" not in direct[0]
        assert all(h["If-Match"] == '"initial"' for h in direct[1:])
        assert all(h["X-Private"] == "test-token" for h in direct)
        assert all("X-Private" not in h for h in redirected)


def test_v4_fetches_head_and_tail_once(tmp_path):
    path = tmp_path / "archive"
    with tp.create(path) as w:
        w.put("file", b"payload")
    with endpoint(path.read_bytes()) as (url, seen), tp.Reader(url) as r:
        assert r.list_dir() == [("file", "file_blob")]
        assert [h["Range"] for _, h in seen] == [
            "bytes=0-79",
            f"bytes=80-{path.stat().st_size - 1}",
        ]
        assert r.read_file("file") == b"payload"
        assert seen[-1][1]["Range"] == "bytes=80-86"
