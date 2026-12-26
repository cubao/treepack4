"""Optional Chromium test for CORS and ranges. Requires Playwright and Chromium."""

import os
import tempfile
from contextlib import ExitStack, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import sync_playwright

from treepack4 import serve


class Page(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.end_headers()
        self.wfile.write(b"<!doctype html><title>TreePack range check</title>")

    def log_message(self, *args):
        pass


@contextmanager
def running(server):
    with server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join()


def main():
    with ExitStack() as stack:
        directory = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        (directory / "sample").write_bytes(b"alpha\n")
        page_server = stack.enter_context(running(ThreadingHTTPServer(("127.0.0.1", 0), Page)))
        origin = f"http://127.0.0.1:{page_server.server_port}"
        archive = stack.enter_context(running(serve(directory, origin=origin)))
        live = stack.enter_context(running(serve(directory, mode="live", origin=origin)))
        pw = stack.enter_context(sync_playwright())
        browser = pw.chromium.launch(
            executable_path=os.getenv("PLAYWRIGHT_CHROMIUM"), headless=True
        )
        stack.callback(browser.close)
        page = browser.new_page()
        page.goto(origin)
        result = page.evaluate(
            """async (url) => {
            const load = async range => {
                const res = await fetch(url, {headers:{Range:range}});
                if (res.status !== 206) throw new Error("invalid status");
                return [res.headers.get("content-range"), await res.text()];
            };
            const [head, h] = await load("bytes=0-31");
            const [tail, f] = await load("bytes=-128");
            const [, text] = await load("bytes=80-85");
            return [head, tail, h.slice(0,8), f.slice(0,8), text];
        }""",
            archive.url,
        )
        size = archive.archive.size
        assert result == [
            f"bytes 0-31/{size}",
            f"bytes {size - 128}-{size - 1}/{size}",
            "TreePack",
            "TP4END\r\n",
            "alpha\n",
        ]
        endpoint = page.evaluate(
            """async (url) => {
            const {session} = await (await fetch(url)).json();
            const root = url + "/" + session;
            const listing = await (await fetch(root + "/list")).json();
            if (listing[0][0] !== "sample") throw new Error("missing file");
            return root + "/file?path=sample";
        }""",
            live.url,
        )
        (directory / "sample").write_bytes(b"changed")
        assert page.evaluate("async url => (await fetch(url)).status", endpoint) == 409
        print(
            "Chromium",
            browser.version,
            "cross-origin header, suffix, file and live invalidation passed",
        )


if __name__ == "__main__":
    main()
