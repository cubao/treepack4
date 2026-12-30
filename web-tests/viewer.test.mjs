import { test } from "node:test";
import assert from "node:assert/strict";
import { mountViewer, defineViewer, decodeGeobuf } from "@cubao/treepack4-viewer";
import "@cubao/treepack4-viewer/element";
import { legacy } from "./vectors.mjs";
import { archiveURL, fuzzy, linkTarget, initialFile, matchRanges } from "../viewer/dist/paths.js";
import { hashState, writeHash, acquire } from "../viewer/dist/navigation.js";
import { Opening } from "../viewer/dist/opening.js";
import { FileSelection } from "../viewer/dist/selection.js";
import { delimited, format, hexLines } from "../viewer/dist/data.js";
import { arrayPreview } from "../viewer/dist/arrays.js";
import { differences, merged } from "../viewer/dist/compare.js";
import { truncate } from "../viewer/dist/editor.js";
import { notes, exportNotes, importNotes } from "../viewer/dist/notes.js";
import { shapes } from "../viewer/dist/geo.js";

test("both viewer entries are safe to import while server rendering", () => {
  assert.equal(typeof mountViewer, "function");
  assert.equal(typeof decodeGeobuf, "function");
  assert.equal(globalThis.document, undefined);
  defineViewer();
});

test("byte pages use direct raw extents and keep a complete read separate", async () => {
  const info = { type: "file_blob", range: [10, 19], original_size: 1 };
  const data = Uint8Array.from({ length: 9 }, (_, i) => i);
  let reads = 0;
  const tree = {
    version: 2,
    stat: async () => info,
    readFile: async () => {
      reads++;
      return data;
    },
    readRange: async (_, a, b) => data.slice(a, b),
  };
  const select = async (options = {}, desc = info, limit = 4) => {
    const file = new FileSelection("direct");
    await file.load({ ...tree, ...options }, desc, () => true, limit);
    return file;
  };
  const partial = await select();
  assert.equal(partial.pages.length, 9);
  assert.equal(partial.data, null);
  assert.equal(partial.tabs[0][1], "Bytes");
  assert.equal(reads, 0);
  const pending = partial.full(tree);
  assert.equal(partial.full(tree), pending);
  assert.deepEqual(await pending, data);
  assert.equal(reads, 1);
  assert.equal(partial.data, null);
  await assert.rejects(partial.full({ readFile: async () => data.slice(0, 1) }), /Incomplete/);
  const limited = await select({ maxFileSize: 3 }, info, Infinity);
  assert.equal(limited.pages.pageSize, 3);
  assert.equal(limited.canLoad, false);
  assert.deepEqual(await limited.pages.read(6, 9), data.slice(6));
  assert.ok(hexLines(data.slice(6), 0x100000000).startsWith("100000000    06 07 08"));
  for (const file of [
    await select({ encrypted: true }),
    await select({}, { ...info, compressed: true }),
    await select({ stat: async () => null }),
    await select({}, info, 9),
  ]) {
    assert.equal(file.pages, null);
    assert.deepEqual(file.data, data);
  }
});

test("narrow byte rows keep addresses aligned across 4 GiB and pad the final ASCII column", () => {
  const data = new TextEncoder().encode("ABCDEFGHIJKLMNOPQ");
  for (const width of [4, 8, 16]) {
    const rows = hexLines(data, 0xfffffff0, width).split("\n");
    assert.equal(rows.length, 16 / width + 1);
    assert.ok(rows[0].startsWith("0fffffff0 "));
    assert.ok(rows.at(-1).startsWith("100000000 "));
    const start = rows[0].indexOf("ABCD");
    assert.equal(rows.at(-1).indexOf("Q"), start);
    assert.equal(rows.map((row) => row.slice(start)).join(""), "ABCDEFGHIJKLMNOPQ");
  }
});

test("initial selection, nested fuzzy paths, URL fragment and relative links", () => {
  const files = ["README.md", "index.md", "index.html", "README.txt"].map((name) => ({
    name,
    type: "file_blob",
  }));
  assert.equal(initialFile(files), "index.html");
  assert.equal(
    initialFile([{ type: "dir", name: "index.html" }, ...files.slice(0, 1)]),
    "README.md",
  );
  assert.deepEqual(linkTarget("docs/intro.md", "../a%20%2B%20中.md#heading"), {
    path: "a + 中.md",
    anchor: "heading",
  });
  for (const url of [
    "https://example.test/x",
    "//cdn.test/y",
    "../../escape",
    "%",
    "data:image/png;base64,",
    "javascript:void(0)",
  ])
    assert.equal(linkTarget("guide.md", url), undefined);
  const names = Array.from({ length: 200 }, (_, i) => "nested/file-" + i + ".txt");
  assert.equal(fuzzy(names, "txt").paths.length, 50);
  assert.equal(fuzzy(names, "file-192").paths[0], "nested/file-192.txt");
  const state = hashState(
    "#treepack=a%2Bb%3Fx%3D1%26y%3D2&path=src%2F%2B%20a&highlight=1,2,3,4&preview=false&toc=1&review=0",
  );
  state.expanded = ["a,b", "a,b/c%2C"];
  assert.deepEqual(hashState(writeHash(state)), state);
  assert.equal(state.source, "a+b?x=1&y=2");
  assert.equal(state.path, "src/+ a");
  assert.equal(writeHash(hashState("#treepack=abc&passcode=private")).includes("private"), false);
});
test("CSV quoted fields, multiline data, binary display and long-line caps", () => {
  assert.deepEqual(delimited('name,value\r\n"one, ""two""","first\nnext"\r\nend,').rows, [
    ["name", "value"],
    ['one, "two"', "first\nnext"],
    ["end", ""],
  ]);
  assert.throws(() => delimited('"bad'));
  assert.equal(format("FILE.GEOBUF", new Uint8Array()), "geo");
  assert.equal(format("README", Buffer.from("one")), "text");
  assert.equal(format("file.txt", new Uint8Array([255])), "binary");
  assert.ok(hexLines(new Uint8Array([65, 0, 42])).endsWith("A.*"));
  const value = truncate("x".repeat(10000) + "\n" + "y".repeat(10001) + "\nend");
  assert.equal(value.value.split("\n")[0].length, 10000);
  assert.ok(value.info.startsWith("1 long line"));
  assert.ok(value.value.endsWith("\nend"));
});
test("GeoJSON collections, numeric NumPy and unsupported array types", () => {
  const map = shapes({
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: { name: "测试" },
        geometry: { type: "Point", coordinates: [1, 2] },
      },
    ],
  });
  assert.deepEqual(map, [{ name: "测试", line: [[1, 2]], area: false }]);
  const array = Buffer.from("{'descr': '>i2', 'fortran_order': True, 'shape': (2, 2), }\n");
  const data = Buffer.concat([
    Buffer.from([147, 78, 85, 77, 80, 89, 1, 0, array.length, 0]),
    array,
    Buffer.from([0, 1, 0, 2, 0, 3, 0, 4]),
  ]);
  assert.deepEqual(arrayPreview(data).values, [
    ["[0, 0]", "1"],
    ["[1, 0]", "2"],
    ["[0, 1]", "3"],
    ["[1, 1]", "4"],
  ]);
  assert.throws(() => arrayPreview(data.subarray(0, -1)));
  data[data.indexOf(">i2") + 1] = 79;
  assert.throws(() => arrayPreview(data));
});
test("equal-size comparisons start unknown, including tails and directory type changes", () => {
  const item = (name) => ({ name, type: "file_blob" });
  const rows = merged(
    [item("a"), item("b"), item("c")],
    [item("b"), { name: "c", type: "dir" }, item("d")],
  );
  assert.deepEqual(
    rows.map((e) => [e.name, e.status]),
    [
      ["c", "M"],
      ["a", "D"],
      ["b", "?"],
      ["d", "A"],
    ],
  );
  const a = new Uint8Array(256),
    b = a.slice();
  b[42] = b[183] = 1;
  const { count, first, changed } = differences(a, b);
  assert.equal(count, 2);
  assert.equal(first, 42);
  assert.deepEqual([...changed], [1, 1]);
  assert.equal(differences(a, b.subarray(0, 128)).count, 129);
  assert.equal(differences(a, a).first, -1);
});
test("review ZIP round-trip preserves attachments and merges repeated imports", async () => {
  const from = notes(),
    id = crypto.randomUUID();
  from.items.push({
    id: "n1",
    path: "README.md",
    text: "Check this",
    quote: "a note",
    resolved: false,
    files: [{ id, name: "中文.bin" }],
  });
  from.attachments.set(id, new Uint8Array([0, 4, 255]));
  const archive = await exportNotes(from);
  const to = notes();
  await importNotes(to, archive);
  await importNotes(to, archive);
  assert.deepEqual(to, from);
  await assert.rejects(importNotes(to, new Uint8Array(4)));
  assert.deepEqual(to, from);
});
test("credential provider consulted for exact source and role, injected Range discarded", async () => {
  for (const role of ["view", "left", "right"]) {
    const seen = [];
    const archive = await acquire(
      "https://files.test/data",
      {},
      {
        request(url, side) {
          seen.push([url.origin, side]);
          return { headers: { Range: "bad", "X-Test": "ok" }, credentials: "include" };
        },
        readerOptions: {
          fetch: async (url, init) => {
            assert.equal(init.redirect, "error");
            assert.equal(init.credentials, "include");
            assert.equal(init.headers.get("x-test"), "ok");
            const [first, last] = init.headers.get("Range").slice(6).split("-").map(Number);
            return new Response(legacy.browse.subarray(first, last + 1), {
              status: 206,
              headers: {
                "Content-Range": "bytes " + first + "-" + last + "/" + legacy.browse.length,
              },
            });
          },
        },
      },
      role,
      new AbortController().signal,
    );
    await archive.tree.readFile("src/a.txt");
    assert.equal(seen.length, 4);
    assert.ok(seen.every(([origin, side]) => origin === "https://files.test" && side === role));
    archive.release();
  }
  await assert.rejects(
    acquire(
      "https://files.test/data",
      {},
      {
        request() {
          throw Error("private details");
        },
      },
      "view",
      new AbortController().signal,
    ),
    (e) => e.message.includes("access") && !e.message.includes("private"),
  );
});

test("path search counts all hits, keeps a bounded stable ranking and handles Unicode", () => {
  const paths = Array.from(
    { length: 1000 },
    (_, i) => "folder/file-" + String(i).padStart(4, "0") + ".txt",
  );
  const descending = paths.slice().reverse();
  assert.deepEqual(fuzzy(descending, "TXT"), { paths: paths.slice(0, 50), count: 1000 });
  assert.deepEqual(fuzzy(descending, " "), { paths: descending.slice(0, 50), count: 1000 });
  assert.deepEqual(fuzzy(descending, "xyz"), { paths: [], count: 0 });
  const ties = ["文/A.txt", "文/a.txt", "文/a.TXT"];
  assert.deepEqual(fuzzy(ties, "文a").paths, ties);
  assert.deepEqual(fuzzy(["X/📁.txt", "🚲.txt", "📁.txt"], "📁t").paths, ["📁.txt", "X/📁.txt"]);
  assert.equal(fuzzy([...paths, "txt"], "txt").paths[0], "txt");
  assert.deepEqual(matchRanges("文/📁.md", "文/📁m"), [
    [0, 4],
    [5, 6],
  ]);
  assert.deepEqual(matchRanges("İ.md", "md"), [[2, 4]]);
  assert.deepEqual(matchRanges("İ.md", "\u0307"), [[0, 1]]);
  assert.deepEqual(matchRanges("İ/📁.MD", "i📁md"), [
    [0, 1],
    [2, 4],
    [5, 7],
  ]);
  assert.deepEqual(matchRanges("aİİ.📁", "ii"), [[1, 3]]);
  assert.deepEqual(matchRanges("İ.md", "ix"), []);
});

test("an empty or unsupported address cannot be opened from the finder", () => {
  assert.throws(() => archiveURL("treepack="));
  assert.throws(() => archiveURL("https://demo.example/#treepack=data%3Atext"));
  assert.equal(archiveURL("treepack=https%3A%2F%2Fdemo.example%2Fa"), "https://demo.example/a");
});

test("a cancelled opening releases only newly acquired readers", async () => {
  const initial = new Opening([], {}, false, assert.fail);
  const active = await initial.open(legacy.browse, {}, "view");
  initial.commit(active);
  const next = new Opening([active], {}, true, assert.fail);
  assert.equal(await next.open(active.source, {}, "left"), active);
  const temporary = await next.open(legacy.browse.slice(), {}, "right");
  next.cancel();
  await assert.rejects(temporary.tree.listDir(), /closed/i);
  await assert.rejects(next.open(active.source, {}, "view"), { name: "AbortError" });
  assert.ok((await active.tree.listDir()).length);

  const replacement = new Opening([active], {}, false, assert.fail);
  const borrowed = {
    listDir() {
      return [];
    },
    close: assert.fail,
  };
  const chosen = await replacement.open(borrowed, {}, "view");
  replacement.commit(chosen);
  await assert.rejects(active.tree.listDir(), /closed/i);
  chosen.release();
});
