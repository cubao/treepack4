"""Exercise the built demo with synthetic archives and loopback HTTP servers."""

import argparse
import filecmp
import os
import re
import struct
import tempfile
from contextlib import ExitStack, contextmanager
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import urlencode, urlsplit
from zipfile import ZipFile

import msgpack
from playwright.sync_api import expect, sync_playwright

from treepack4 import create, serve


class Static(SimpleHTTPRequestHandler):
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


def button(page, name):
    return page.get_by_role("button", name=name, exact=True)


def entry(page, path):
    return page.get_by_role("treeitem", name=path, exact=True)


def choose(page, path, *, comparing=False):
    button(page, "Compare archives" if comparing else "Open archive").click()
    page.locator("dialog input[type=file]").set_input_files(path)


def sample(page, root, assets, geobuf):
    page.goto(root)
    expect(page.locator(".markdown h1")).to_have_text("North Coast Survey")
    expect(page.locator(".markdown img")).to_have_js_property("complete", True)
    assert page.locator(".markdown img").evaluate("img=>img.naturalWidth") == 1000
    assert any("treepack4-" in url and url.endswith(".wasm") for url in assets)
    assert not any("notshapely-" in url or "editor-core" in url for url in assets)
    page.locator(".markdown img").dblclick()
    button(page, "Zoom in").click()
    expect(page.locator(".zoom-label")).to_have_text("130%")
    page.keyboard.press("Escape")
    button(page, "Document outline").click()
    button(page, "Method").click()
    expect(page.locator("math")).to_have_count(1)
    assert "anchor=method" in page.url
    button(page, "Document outline").click()
    page.get_by_role("searchbox", name="Filter rows").fill("quiet")
    expect(page.locator("tbody tr:visible")).to_have_count(1)
    page.get_by_role("searchbox", name="Filter rows").fill("")
    button(page, "Sort Depth (m)").click()
    expect(page.locator("tbody tr").first).to_contain_text("Alder Creek")
    button(page, "Expand table").click()
    expect(page.locator("dialog table")).to_be_visible()
    page.keyboard.press("Escape")
    entry(page, "data/stations.geobuf").click()
    if geobuf:
        expect(page.locator(".geo-map .pan circle")).to_have_count(4)
        expect(page.locator(".geo-map")).to_contain_text("Cedar Point")
        expect(page.locator(".view-lines")).to_contain_text("FeatureCollection")
        expect(page.locator(".view-lines")).to_contain_text("-123.214")
        assert any("notshapely-" in u and u.endswith(".wasm") for u in assets)
    else:
        expect(page.locator(".notice")).to_contain_text("@cubao/notshapely")
    button(page, "Bytes").click()
    expect(page.locator(".hex")).to_contain_text("00000000")
    button(page, "Properties").click()
    expect(page.locator(".property-card")).to_contain_text("248 B")
    page.keyboard.press("Control+k")
    finder = page.get_by_role("combobox", name="Search paths")
    finder.fill("nothing_matches_here")
    expect(finder).to_have_attribute("aria-expanded", "false")
    expect(page.locator(".search-message")).to_contain_text("No matching paths")
    finder.fill(">")
    finder.press("Enter")
    expect(page.locator(".search-message")).to_contain_text("valid archive URL")
    finder.fill("summary")
    result = page.get_by_role("option", name="scripts/summary.py")
    expect(result).to_have_attribute("aria-selected", "true")
    expect(finder).to_have_attribute("aria-activedescendant", result.get_attribute("id"))
    expect(page.locator(".match-count")).to_have_text("1 match")
    expect(page.locator(".match strong")).to_have_text("summary.py")
    expect(page.locator(".match strong mark")).to_have_text("ummary")
    finder.dispatch_event("keydown", {"key": "Enter", "isComposing": True})
    expect(finder).to_be_focused()
    finder.press("Enter")
    expect(page.locator(".view-lines")).to_contain_text("statistics")
    expect(entry(page, "scripts/summary.py")).to_have_attribute("aria-selected", "true")
    button(page, "Toggle word wrap").click()
    button(page, "Toggle minimap").click()
    button(page, "Switch theme").click()
    expect(page.locator(".tp")).to_have_attribute("data-theme", "dark")
    page.go_back()
    expect(page.locator(".trail")).to_contain_text("stations.geobuf")
    button(page, "Switch theme").click()
    entry(page, "README.md").click()
    button(page, "Source").click()
    expect(page.locator(".view-lines")).to_contain_text("North")
    assert "preview=false" in page.url
    page.reload()
    expect(page.locator(".view-lines")).to_contain_text("North")
    button(page, "Preview").click()
    page.set_viewport_size({"width": 390, "height": 810})
    expect(page.locator(".sidebar")).to_be_hidden()
    button(page, "Toggle file tree").click()
    entry(page, "field-notes.md").click()
    expect(page.locator(".sidebar")).to_be_hidden()
    expect(page.locator(".markdown h1")).to_have_text("Field notes")
    button(page, "Find a file").click()
    finder.fill("readme")
    expect(page.locator(".match-count")).to_have_text("1 match")
    button(page, "Cancel search").click()
    expect(finder).to_have_count(0)
    page.set_viewport_size({"width": 1330, "height": 800})
    print("Browser: sample, deferred assets, preview, search, theme, mobile and history passed")


def embedded(page):
    result = page.evaluate(
        """async () => {
        const reader = document.querySelector('treepack-viewer').viewer.reader;
        let release,started;
        const wait = new Promise(done => { started=done });
        const tree = new Proxy(reader, {get(target, prop) {
            if (prop === "readFile") return path => {
                if (path !== "field-notes.md") return reader.readFile(path);
                started();
                return new Promise(resolve => { release=resolve });
            };
            const value = Reflect.get(target,prop);
            return typeof value === "function" ? value.bind(target) : value;
        }});
        const extra = document.createElement("treepack-viewer");
        extra.style.height="480px";
        extra.source=tree;
        document.body.append(extra);
        await new Promise(resolve=>extra.addEventListener("treepack-mount",resolve,{once:true}));
        const view=extra.viewer;
        await view.ready;
        const earlier=view.select("field-notes.md");
        await wait;
        const changed=new Promise(resolve=>extra.addEventListener("treepack-select",resolve,{once:true}));
        extra.setAttribute("path","README.md");
        await changed;
        release(new TextEncoder().encode("# Late result"));
        await earlier;
        const title=extra.shadowRoot.querySelector(".markdown h1").textContent;
        const preserved=extra.viewer===view;
        extra.remove();
        return [title, preserved, !extra.viewer, (await reader.listDir()).length>0];
        }"""
    )
    assert result == ["North Coast Survey", True, True, True]
    print("Browser: custom element, late result suppression and caller-owned reader passed")


def embedded_pages(page):
    page.evaluate(
        """async () => {
        const extra = document.createElement("treepack-viewer");
        extra.id = "pages";
        extra.style.cssText = "position:fixed;inset:0;height:100%;z-index:1";
        const data = new TextEncoder().encode("# Full preview");
        const files = [{name:"large.md",type:"file_blob"},{name:"note",type:"symlink"}];
        const source = {
            version: "live", meta: {}, bytesRead: 0, generation: null, maxFileSize: 4,
            async listDir() { return files },
            async stat(path) {
                return path === "note" ? {type:"symlink",target:"ok"}
                    : {type:"file_blob",original_size:data.length};
            },
            async readFile() { return data },
            async readRange(path, start, end) {
                if (start) await new Promise((resolve, reject) => {
                    window.releasePage = () => reject(new Error("stale page"));
                });
                return data.slice(start, end);
            },
        };
        extra.options = { source, path: "large.md", autoLoadLimit: 8 };
        document.body.append(extra);
        await new Promise(resolve=>extra.addEventListener("treepack-mount",resolve,{once:true}));
        await extra.viewer.ready;
        }"""
    )
    extra = page.locator("#pages")
    expect(extra.locator(".hex")).to_contain_text("23 20 46 75")
    expect(extra.locator(".hex-bar")).to_contain_text("exceeds 4 B limit")
    expect(button(extra, "Download file")).to_have_count(0)
    button(extra, "Next page").click()
    page.evaluate(
        """async () => {
        const extra = document.querySelector("#pages");
        await extra.viewer.select("note");
        window.releasePage();
        }"""
    )
    expect(extra.locator(".property-card")).to_contain_text("ok")
    page.evaluate(
        """async () => {
        const extra = document.querySelector("#pages");
        extra.source.maxFileSize = 64;
        await extra.viewer.select("large.md");
        }"""
    )
    button(extra, "Load full file").click()
    expect(extra.locator(".markdown h1")).to_have_text("Full preview")
    extra.evaluate("el => el.remove()")
    print("Browser: byte limits, late page failure and full preview passed")


def archive_switches(page):
    result = page.evaluate(
        """async () => {
        const host = document.querySelector("treepack-viewer");
        const view = host.viewer, original = view.reader, path = view.path;
        const broken = { async listDir() { throw new Error("Root unavailable") } };
        const rejected = async p => p.then(() => "", e => e.message);
        const failed = await rejected(view.open(broken));
        const preserved = view.reader === original && view.path === path;
        if (!preserved) return {failed, preserved};
        host.shadowRoot.querySelector('[aria-label="Return to archive"]').click();
        await new Promise(done => host.addEventListener("treepack-select", done, {once:true}));
        const title = host.shadowRoot.querySelector(".markdown h1").textContent;
        const compared = await rejected(view.compare(broken));
        if (view.comparing || view.reader !== original) return {compared};
        let release, started;
        const wait = new Promise(done => { started = done });
        const slow = { listDir() {
            started();
            return new Promise((resolve, reject) => { release = () => reject(new Error("stale")) });
        }};
        const earlier = view.open(slow);
        await wait;
        await view.select("README.md");
        release();
        await earlier;
        const late = host.shadowRoot.querySelector(".markdown h1").textContent;
        await view.open(original, {path:"field-notes.md"});
        const missing = await rejected(view.open(original, {path:"missing.txt"}));
        return {failed, preserved, title, compared, late, missing, readable:(await original.listDir()).length>0};
        }"""
    )
    assert result == {
        "failed": "Root unavailable",
        "preserved": True,
        "title": "Field notes",
        "compared": "Root unavailable",
        "late": "North Coast Survey",
        "missing": "Path not found — missing.txt",
        "readable": True,
    }, result
    print("Browser: failed opens preserve the previous archive and late roots are ignored")


def tree_navigation(page):
    page.evaluate(
        """async () => {
        const view = document.querySelector('treepack-viewer').viewer;
        const files = Array.from({length: 10000}, (_, i) => ({
            name: "file-" + i, type: "symlink",
        }));
        window.lists = [];
        window.walks = 0;
        const source = {
            version: 4, meta: {}, bytesRead: 0, generation: 0,
            async listDir(path) {
                window.lists.push(path);
                if (!path) return [{name:"a",type:"dir"}, {name:"b",type:"dir"}, ...files];
                if (path === "a") await new Promise(r => { window.releaseDirectory = r });
                if (path === "b" && window.lists.filter(p => p === "b").length === 1)
                    throw new Error("Temporary failure");
                return files;
            },
            async stat() { return {type:"symlink",target:"note.txt"} },
            async walk() {
                if (++window.walks === 1) throw new Error("Walk interrupted");
                return [...files, {name:"İş/📁.md",type:"symlink"}];
            },
        };
        await view.open(source, {path:"", name:"Tree navigation"});
        }"""
    )
    tree = page.get_by_role("tree", name="Files")
    focused = page.locator(".file-row.focused")
    tree.focus()
    tree.press("ArrowLeft")
    tree.press("ArrowRight")
    expect(entry(page, "a")).to_have_attribute("aria-busy", "true")
    tree.press("ArrowDown")
    expect(focused).to_have_attribute("data-path", "b")
    page.evaluate("window.releaseDirectory()")
    expect(entry(page, "a/file-9999")).to_be_visible()
    expect(focused).to_have_attribute("data-path", "b")
    expect(focused).to_have_attribute("aria-posinset", "2")
    expect(focused).to_have_attribute("aria-setsize", "10002")
    expect(tree).to_have_attribute("aria-activedescendant", focused.get_attribute("id"))
    tree.press("Enter")
    expect(focused).to_contain_text("Retry")
    expect(focused).to_have_attribute("aria-description", "Temporary failure. Enter to retry.")
    tree.press("Enter")
    expect(entry(page, "b/file-0")).to_be_visible()
    tree.press("ArrowRight")
    expect(focused).to_have_attribute("data-path", "b/file-0")
    tree.press("PageDown")
    expect(focused).not_to_have_attribute("data-path", "b/file-0")
    tree.press("ArrowLeft")
    expect(focused).to_have_attribute("data-path", "b")
    tree.press("End")
    expect(focused).to_have_attribute("data-path", "file-9999")
    last = focused.element_handle()
    tree.press("ArrowUp")
    assert last.evaluate("node => node.isConnected && !node.classList.contains('focused')")
    tree.press("ArrowDown")
    tree.press("Enter")
    expect(entry(page, "file-9999")).to_have_attribute("aria-selected", "true")
    assert last.evaluate(
        "node => node.isConnected && node.getAttribute('aria-selected') === 'true'"
    )
    tree.evaluate("node => { node.scrollTop -= 32; node.dispatchEvent(new Event('scroll')) }")
    assert last.evaluate("node => node.isConnected")
    visible = tree.get_by_role("treeitem").evaluate_all("items => items.map(i => i.dataset.path)")
    assert visible == [f"file-{i}" for i in range(10000 - len(visible), 10000)]
    assert page.evaluate("window.lists") == ["", "a", "b", "b"]
    assert tree.get_by_role("treeitem").count() < 60
    print("Browser: focus across lazy loads, directory retry and virtual tree navigation passed")
    assert page.evaluate("window.walks") == 0
    button(page, "Find a file").click()
    finder = page.get_by_role("combobox", name="Search paths")
    finder.fill("file")
    expect(page.locator(".search-message")).to_contain_text("Walk interrupted")
    button(page, "Retry").click()
    expect(finder).to_be_focused()
    expect(page.locator(".match-count")).to_have_text("50 of 10,000 matches")
    expect(page.get_by_role("option")).to_have_count(50)
    finder.press("ArrowUp")
    expect(page.get_by_role("option").last).to_have_attribute("aria-selected", "true")
    finder.press("ArrowDown")
    expect(page.get_by_role("option").first).to_have_attribute("aria-selected", "true")
    finder.press("Escape")
    expect(finder).to_have_count(0)
    button(page, "Find a file").click()
    expect(page.locator(".match-count")).to_have_text("50 of 10,001 files")
    finder.fill("i📁md")
    expect(page.locator(".match mark")).to_have_text(["📁", "md", "İ"])
    expect(page.locator(".match strong")).to_have_text("📁.md")
    finder.press("Escape")
    assert page.evaluate("window.walks") == 2
    print("Browser: finder retries, result limit, keyboard cycling and cache passed")


def fixture(folder):
    with (folder / "survey.bin").open("wb") as binary:
        binary.write(b"Start")
        binary.seek(32 * 1024 * 1024)
        binary.write(b"End")
    (folder / "sub").mkdir()
    (folder / "sub" / "hello + 你好.txt").write_bytes(b"hello\n")
    (folder / "empty.txt").write_bytes(b"")
    (folder / "extra").mkdir()
    (folder / "extra" / "large.bin").write_bytes(b"0123456789" * 6000)
    (folder / "pic.svg").write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60">'
        '<circle cx="30" cy="30" r="21" fill="green"/></svg>'
    )
    (folder / "README.md").write_text(
        "# Local test\n\n[open](sub/hello%20%2B%20%E4%BD%A0%E5%A5%BD.txt)\n\n"
        "![logo](pic.svg)\n\n## Hello!\n\n## Hello!\n\n"
        '<script>window.unwanted=1</script><img src="https://blocked.invalid/p.png">'
        '<a href="javascript:void(0)">disabled</a><iframe src="https://blocked.invalid"></iframe>'
    )
    (folder / "sub" / "style.css").write_text(
        "h1{color:rgb(7, 27, 36);background-image:url(../pic.svg)}"
    )
    (folder / "view.html").write_text(
        '<link rel="stylesheet" href="sub/style.css"><h1>Offline</h1><img src="pic.svg">'
        '<script>parent.unwanted=2</script><img src="https://blocked.invalid/p.png">'
        '<style>body{background:url("https://blocked.invalid/t.png")}</style>'
    )
    (folder / "message.msgpack").write_bytes(msgpack.packb({"name": "MessagePack"}))
    header = b"{'descr': '<i4', 'fortran_order': False, 'shape': (120,), }"
    header += b" " * ((-len(header) - 11) % 64) + b"\n"
    data = b"\x93NUMPY\x01\x00" + struct.pack("<H", len(header)) + header
    (folder / "matrix.npy").write_bytes(data + struct.pack("<120i", *range(120)))
    with ZipFile(folder / "matrices.npz", "w") as out:
        out.write(folder / "matrix.npy", "depths.npy")


def byte_pages(page, live, folder):
    def read_count():
        return page.evaluate("document.querySelector('treepack-viewer').viewer.reader.bytesRead")

    before = read_count()
    entry(page, "survey.bin").click()
    hex_view = page.locator(".hex")
    expect(hex_view).to_contain_text("00000000    53 74 61 72 74")
    assert 4096 <= read_count() - before < 8192
    expect(button(page, "Previous page")).to_be_disabled()
    jump = page.get_by_role("spinbutton", name="Page number")
    before = read_count()
    original = page.viewport_size
    hex_view.evaluate("node => node.scrollTop = 480")
    for width, stride in ((390, 8), (320, 4), (original["width"], 16)):
        page.set_viewport_size({"width": width, "height": 800})
        expect(hex_view).to_contain_text(re.compile(rf"^[^\n]*\n{stride:08x} "))
        assert hex_view.evaluate("node => node.scrollWidth <= node.clientWidth")
        assert abs(hex_view.evaluate("node => node.scrollTop") * stride / 16 - 480) <= 1
    assert read_count() == before
    button(page, "Next page").click()
    expect(hex_view).to_contain_text("00001000")
    expect(jump).to_have_value("2")
    before = read_count()
    jump.fill("8193")
    jump.press("Enter")
    expect(hex_view).to_contain_text("02000000    45 6e 64")
    expect(jump).to_be_focused()
    expect(button(page, "Next page")).to_be_disabled()
    button(page, "Properties").click()
    expect(page.locator(".property-card")).to_contain_text("32 MiB")
    button(page, "Bytes").click()
    expect(jump).to_have_value("8193")
    assert read_count() - before == 3
    if not live:
        with page.expect_download() as item:
            button(page, "Download file").click()
        assert item.value.suggested_filename == "survey.bin"
        assert filecmp.cmp(item.value.path(), folder / "survey.bin", shallow=False)
        expect(jump).to_have_value("8193")
    else:
        (folder / "survey.bin").write_bytes(b"New")
        button(page, "Previous page").click()
        expect(page.locator(".notice")).to_contain_text("changed")
        expect(button(page, "Bytes")).to_have_count(0)
        expect(button(page, "Download file")).to_have_count(0)
        button(page, "Retry").click()
        expect(hex_view).to_contain_text("00000000    4e 65 77")


def remote(page, root, endpoint, live, folder, requests):
    url = root + "#" + urlencode({"treepack": endpoint, "live": int(live)})
    start = len(requests)
    page.goto(url)
    expect(page.locator(".markdown h1")).to_have_text("Local test")
    expect(page.locator(".markdown img[src]").first).to_have_js_property("complete", True)
    expect(page.locator(".markdown h2")).to_have_count(2)
    expect(page.locator(".markdown h2").last).to_have_id("hello-1")
    expect(
        page.locator(".markdown script, .markdown iframe, .markdown a[href^=javascript]")
    ).to_have_count(0)
    urls = [s for s in requests[start:] if s.startswith(endpoint)]
    if live:
        assert any("/list?" in u for u in urls)
        assert not any("path=extra" in u or "path=sub" in u for u in urls)
    else:
        assert len(urls) >= 3
    page.get_by_role("link", name="open", exact=True).click()
    expect(page.locator(".view-lines")).to_contain_text("hello")
    expect(entry(page, "sub/hello + 你好.txt")).to_have_attribute("aria-selected", "true")
    assert "%2B" in page.url
    with page.expect_download() as item:
        button(page, "Download file").click()
    assert item.value.suggested_filename == "hello + 你好.txt"
    assert item.value.path().read_bytes() == b"hello\n"
    entry(page, "empty.txt").click()
    with page.expect_download() as item:
        button(page, "Download file").click()
    assert item.value.path().read_bytes() == b""
    entry(page, "view.html").click()
    frame = page.frame_locator("iframe")
    expect(frame.locator("h1")).to_have_text("Offline")
    expect(frame.locator("h1")).to_have_css("color", "rgb(7, 27, 36)")
    assert "data:image/svg+xml" in frame.locator("h1").evaluate(
        "node => getComputedStyle(node).backgroundImage"
    )
    expect(frame.locator("img").first).to_have_js_property("naturalWidth", 120)
    expect(page.locator("iframe")).to_have_attribute("sandbox", "")
    assert page.evaluate("window.unwanted") is None
    assert not any("blocked.invalid" in u for u in requests)
    entry(page, "message.msgpack").click()
    expect(page.locator(".view-lines")).to_contain_text("MessagePack")
    for name in ("matrix.npy", "matrices.npz"):
        entry(page, name).click()
        expect(page.locator(".array-view tbody tr")).to_have_count(100)
        expect(page.locator(".array-view")).to_contain_text("100 / 120")
    byte_pages(page, live, folder)
    if live:
        (folder / "sub" / "hello + 你好.txt").write_bytes(b"changed\n")
        entry(page, "sub/hello + 你好.txt").click()
        expect(page.locator(".notice")).to_contain_text("changed")
        button(page, "Retry").click()
        expect(page.locator(".view-lines")).to_contain_text("changed")
    print(
        "Browser:", "live" if live else "range", "files, subresources, sandbox and downloads passed"
    )


def renew_live(page, folder, endpoint):
    # Revisiting the listed root during the first walk discovers the change.
    file = folder / "empty.txt"
    file.write_bytes(b"Updated in finder")
    page.keyboard.press("Control+k")
    finder = page.get_by_role("combobox", name="Search paths")
    finder.fill("empty")
    expect(page.locator(".search-message")).to_contain_text("changed")
    button(page, "Retry").click()
    expect(finder).to_have_value("empty")
    expect(page.get_by_role("option", name="empty.txt")).to_be_visible()
    finder.press("Enter")
    expect(page.locator(".view-lines")).to_contain_text("Updated in finder")

    # The walk also pinned the files in this unopened directory.
    (folder / "extra" / "large.bin").write_bytes(b"New bytes")
    extra = entry(page, "extra")
    extra.click()
    expect(extra).to_contain_text("Retry")
    page.get_by_role("tree", name="Files").press("Enter")
    expect(entry(page, "extra/large.bin")).to_be_visible()
    expect(extra).to_have_class(re.compile(r"\bfocused\b"))
    expect(page.locator(".view-lines")).to_contain_text("Updated in finder")

    page.evaluate(
        """url => document.querySelector('treepack-viewer').viewer.compare(url, {live:true})""",
        endpoint,
    )
    expect(page.locator(".compare-bar")).to_contain_text("Identical")
    file.write_bytes(b"New content for both sides")
    entry(page, "empty.txt").click()
    expect(page.locator(".notice")).to_contain_text("changed")
    button(page, "Retry").click()
    expect(page.locator(".compare-bar")).to_contain_text("Identical")
    button(page, "Close comparison").click()
    expect(page.locator(".view-lines")).to_contain_text("New content for both sides")
    file.unlink()
    page.keyboard.press("Control+k")
    finder.fill("survey")
    button(page.locator("dialog"), "Retry").click()
    expect(finder).to_have_value("survey")
    expect(page.get_by_role("option", name="survey.bin")).to_be_visible()
    finder.press("Enter")
    expect(entry(page, "survey.bin")).to_have_attribute("aria-selected", "true")
    print("Browser: live retries renew the finder, directory and comparison")


def compare_and_review(page, folder):
    a, b = folder / "a.treepack", folder / "b.treepack"
    for idx, path in enumerate((a, b)):
        with create(path, passcode="local-demo" if idx == 0 else None, kdf="pbkdf2") as writer:
            writer.put("README.md", b"# Coast\n\n" + (b"two" if idx else b"one"))
            writer.put("new.txt" if idx else "old.txt", b"")
            data = bytearray(256)
            if idx:
                data[42] = 1
                data[183] = 2
            writer.put("binary.bin", bytes(data))
    choose(page, a)
    for code in ("wrong", "local-demo"):
        page.get_by_label("Passcode").fill(code)
        button(page, "Unlock").click()
        if code == "wrong":
            expect(page.locator("dialog")).to_contain_text("rejected")
    expect(page.locator(".markdown h1")).to_have_text("Coast")
    assert "local-demo" not in page.url
    assert "local-demo" not in page.evaluate("JSON.stringify(localStorage)")
    button(page, "Toggle notes").click()
    page.locator("textarea").fill("Check this location")
    page.locator(".note-form button[aria-label='Add note']").click()
    expect(page.locator(".note")).to_have_count(1)
    with page.expect_download() as review:
        button(page, "Export review ZIP").click()
    with ZipFile(review.value.path()) as archive:
        assert b"Check this location" in archive.read("review.json")
        assert b"local-demo" not in archive.read("review.md")
    button(page, "Close notes").click()
    choose(page, b, comparing=True)
    expect(page.locator(".diff-line.deleted")).to_contain_text("one")
    expect(page.locator(".diff-line.added")).to_contain_text("two")
    page.get_by_label("Comparison", exact=True).select_option("unified")
    expect(page.locator(".unified")).to_be_visible()
    entry(page, "binary.bin").click()
    expect(page.locator(".compare-bar")).to_contain_text("2 byte differences · first at 42")
    button(page, "Next difference").click()
    expect(page.locator(".byte-nav")).to_contain_text("2 / 2")
    entry(page, "new.txt").click()
    expect(page.locator(".compare-bar")).to_contain_text("Added")
    button(page, "Swap sides").click()
    expect(page.locator(".compare-bar")).to_contain_text("Removed")
    button(page, "Close comparison").click()
    expect(page.locator(".compare-view")).to_have_count(0)
    print("Browser: local upload, encrypted retry, notes ZIP, text and byte comparison passed")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--geobuf", action="store_true", help="require the optional Geobuf peer")
    args = parser.parse_args()
    with ExitStack() as stack:
        folder = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        fixture(folder)
        handler = partial(Static, directory="build/demo")
        server = stack.enter_context(running(ThreadingHTTPServer(("127.0.0.1", 0), handler)))
        root = f"http://127.0.0.1:{server.server_port}/"
        normal = stack.enter_context(running(serve(folder, origin=root[:-1])))
        live = stack.enter_context(running(serve(folder, mode="live", origin=root[:-1])))
        pw = stack.enter_context(sync_playwright())
        browser = pw.chromium.launch(executable_path=os.getenv("PLAYWRIGHT_CHROMIUM"))
        stack.callback(browser.close)
        page = browser.new_page(viewport={"width": 1330, "height": 800}, color_scheme="light")
        page.set_default_timeout(10000)
        expect.set_options(timeout=10000)
        errors, requests = [], []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("request", lambda request: requests.append(request.url))
        page.route(
            "**/*",
            lambda route: (
                route.continue_()
                if urlsplit(route.request.url).hostname == "127.0.0.1"
                else route.abort()
            ),
        )
        sample(page, root, requests, args.geobuf)
        embedded(page)
        embedded_pages(page)
        archive_switches(page)
        tree_navigation(page)
        for endpoint, is_live in [(normal.url, False), (live.url, True)]:
            page.goto("about:blank")
            remote(page, root, endpoint, is_live, folder, requests)
        renew_live(page, folder, live.url)
        compare_and_review(page, folder)
        assert not errors, errors
        print("Browser: no page errors")


if __name__ == "__main__":
    main()
