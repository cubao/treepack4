from __future__ import annotations

import json
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Event, Thread
from urllib.parse import parse_qs, urlsplit

import pytest

import treepack4 as tp


@contextmanager
def running(handler):
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as http:
        thread = Thread(target=http.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{http.server_port}"
        finally:
            http.shutdown()
            thread.join(5)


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

    with running(Handler) as url:
        yield url, seen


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


@pytest.fixture
def live():
    seen = []
    replies = {"live": (200, {}, {"version": 1, "session": "test_01"})}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            seen.append((self.path, self.headers))
            action = urlsplit(self.path).path.split("/")[-1]
            status, headers, body = replies.get(action, (404, {}, b""))
            if callable(body):
                body = body()
            if not isinstance(body, bytes):
                body = json.dumps(body).encode()
            self.send_response(status)
            for name, value in headers.items():
                if value is not None:
                    self.send_header(name, value)
            if "Content-Length" not in headers:
                self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with running(Handler) as url:
        yield url + "/live", replies, seen


def test_live_preserves_query_and_replaces_only_path(live):
    url, replies, seen = live
    client = tp.LiveReader(url + "/?token=one%2Btwo&x=a%20b&path=old#ignored")
    name = "a + 文"
    replies["list"] = (200, {}, [[name, "file_blob"]])
    replies["file"] = (206, {"Content-Range": "bytes 1-2/3"}, b"bc")
    assert client.list_dir() == [(name, "file_blob")]
    assert client.read_range(name, 1, 3) == b"bc"
    assert seen[2][1]["Range"] == "bytes=1-2"
    for (address, headers), op in zip(seen[1:], ("list", "file")):
        assert address.startswith(f"/live/test_01/{op}?token=one%2Btwo&x=a%20b&path=")
        assert headers["Accept-Encoding"] == "identity"
    assert parse_qs(urlsplit(seen[2][0]).query)["path"] == [name]
    assert client.stat("missing") is None
    replies["stat"] = (200, {}, {"type": "dir"})
    assert client.read_range("dir", 0, 0) is None


@pytest.mark.parametrize(
    "response",
    [
        (409, {}, b""),
        (410, {}, b""),
        (412, {}, b""),
        (200, {"Content-Length": "9"}, b"short"),
    ],
)
def test_live_stops_after_conflict_or_interruption(live, response):
    url, replies, seen = live
    client = tp.LiveReader(url)
    replies["file"] = response
    with pytest.raises(tp.SourceChanged):
        client.read_file("changed")
    with pytest.raises(tp.SourceChanged):
        client.list_dir()
    assert len(seen) == 2


@pytest.mark.parametrize("headers", [{}, {"Content-Length": None}])
def test_live_limits_bodies_with_or_without_length(live, headers, monkeypatch):
    url, replies, seen = live
    for limit in (True, -1, 2.5):
        with pytest.raises(ValueError):
            tp.LiveReader(url, max_file_size=limit)
    assert not seen
    client = tp.LiveReader(url, max_file_size=3)
    for start, end in [(0, 4), (-1, -1), (1, 0), (0, 1.0), (True, True)]:
        with pytest.raises(ValueError):
            client.read_range("data", start, end)
    assert len(seen) == 1
    replies["file"] = (200, headers, b"abcd")
    with pytest.raises(tp.FormatError, match="limit"):
        client.read_file("data")
    replies["file"] = (200, headers, b"abc")
    assert client.read_file("data") == b"abc"
    replies["file"] = (206, {**headers, "Content-Range": "bytes 1-3/10"}, b"bcd")
    assert client.read_range("data", 1, 4) == b"bcd"
    replies["list"] = (200, headers, [["data", "file_blob"]])
    monkeypatch.setattr("treepack4.live._METADATA_LIMIT", 8)
    with pytest.raises(tp.FormatError, match="limit"):
        client.list_dir()
    with pytest.raises(tp.FormatError, match="limit"):
        tp.LiveReader(url)


def test_live_late_missing_file_does_not_mask_invalidation(live):
    url, replies, _ = live
    client = tp.LiveReader(url)
    started, release = Event(), Event()

    def delayed():
        started.set()
        assert release.wait(5)
        return b""

    replies["stat"] = (404, {}, delayed)
    replies["list"] = (409, {}, b"")
    with ThreadPoolExecutor(max_workers=1) as pool:
        missing = pool.submit(client.stat, "missing")
        try:
            assert started.wait(5)
            with pytest.raises(tp.SourceChanged):
                client.list_dir()
        finally:
            release.set()
        with pytest.raises(tp.SourceChanged):
            missing.result(timeout=5)


def test_live_rejects_partial_files_and_inconsistent_ranges(live):
    url, replies, _ = live
    client = tp.LiveReader(url)
    replies["file"] = (206, {"Content-Range": "bytes 0-1/3"}, b"ab")
    with pytest.raises(OSError):
        client.read_file("data")
    replies["file"] = (206, {"Content-Range": "bytes 0-1/1"}, b"ab")
    with pytest.raises(OSError):
        client.read_range("data", 0, 2)
    replies["file"] = (200, {"Content-Encoding": "gzip"}, b"payload")
    with pytest.raises(OSError):
        client.read_file("data")
    replies["file"] = (206, {"Content-Range": "bytes 0-1/3", "Content-Length": "3"}, b"ab")
    with pytest.raises(tp.SourceChanged):
        client.read_range("data", 0, 2)


def test_live_validates_session_entries_and_descriptors(live):
    url, replies, _ = live
    client = tp.LiveReader(url)
    for bad in (None, [], {"version": 1, "session": ".."}, {"version": True, "session": "s"}):
        replies["live"] = (200, {}, bad)
        with pytest.raises(tp.FormatError):
            tp.LiveReader(url)
    item = ["x", "file_blob"]
    for bad in ({}, [item, item], [["x/y", "dir"]], [["x", "mount"]], ["ab"]):
        replies["list"] = (200, {}, bad)
        with pytest.raises(tp.FormatError):
            client.list_dir()
    for bad in ([], {"type": "other"}, {"type": "file_blob", "original_size": -1}):
        replies["stat"] = (200, {}, bad)
        with pytest.raises(tp.FormatError):
            client.stat("x")
