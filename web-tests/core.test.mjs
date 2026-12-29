import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Worker } from "node:worker_threads";
import init, {
  open,
  create,
  edit,
  squash,
  Reader,
  FormatError,
  IntegrityError,
  SourceChanged,
  PasscodeError,
} from "@cubao/treepack4";
import { legacy, golden } from "./vectors.mjs";

test("initialize the ESM module once, including inside a Node module worker", async () => {
  const modules = await Promise.all([init(), init()]);
  assert.equal(modules[0].Reader, Reader);
  const api = import.meta.resolve("@cubao/treepack4");
  const script =
    "import {parentPort} from 'node:worker_threads'; import {create,open} from " +
    JSON.stringify(api) +
    ";const w=await create();const r=await open(w.put('a','ok').finish());parentPort.postMessage(await r.readText('a'));r.close()";
  const worker = new Worker(new URL("data:text/javascript," + encodeURIComponent(script)));
  assert.equal(
    await new Promise((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
    }),
    "ok",
  );
  await worker.terminate();
});

test("published v1, v2, v3 vectors read whole trees and individual files, export v4 only", async () => {
  assert.deepEqual(Object.keys(legacy), ["one", "browse", "plain3", "pbkdf", "argon"]);
  for (const [name, data] of Object.entries(legacy)) {
    const passcode = ["pbkdf", "argon"].includes(name) ? "demo-only" : undefined;
    if (passcode) {
      await assert.rejects(open(data), PasscodeError);
      await assert.rejects(open(data, { passcode: "wrong" }), PasscodeError);
    }
    const r = await open(new Blob([data]), { passcode });
    assert.equal(r.version, name === "one" ? 1 : name === "browse" ? 2 : 3);
    assert.equal(r.encrypted, !!passcode);
    assert.equal(r.generation, null);
    assert.equal(r.size, r.blobOffset + r.blobLength);
    const tree = await r.resolveTree();
    if (name === "one") {
      assert.equal(await r.readText("one.txt"), "v1\n");
      assert.equal(tree["one.txt"].compressed, true);
    } else {
      assert.equal(r.meta.case, "browse");
      assert.deepEqual(
        (await r.listDir()).map((e) => e.name),
        ["README.md", "src"],
      );
      assert.deepEqual(
        (await r.walk("src")).map((e) => e.name),
        ["a.txt", "b.txt"],
      );
      assert.equal(tree.src["a.txt"].original_size, 6);
      assert.equal(await r.readText("README.md"), "home\n");
      assert.equal(await r.readText("/src//a.txt"), "alpha\n");
      assert.equal(await r.readText("src/b.txt"), "beta\n");
    }
    assert.equal(await r.stat("none"), null);
    const count = name === "one" ? 1 : 3;
    assert.equal(await r.verify(), count);
    await assert.rejects(edit(data, { passcode }), /working files/);
    const fresh = await open(await squash(data, { passcode }), { passcode });
    assert.equal(fresh.version, 4);
    assert.equal(fresh.kdf, r.kdf);
    assert.equal(fresh.isWork, false);
    assert.deepEqual(await fresh.files(), await r.files());
    for (const file of await r.files()) {
      assert.deepEqual(await fresh.readFile(file), await r.readFile(file));
      assert.deepEqual(await fresh.readRawBlob(file), await r.readRawBlob(file));
    }
    fresh.close();
    r.close();
  }
});

test("browse fetches a sibling-free path and shares concurrent page requests", async () => {
  const input = legacy.browse;
  const calls = [];
  const r = await open(
    async (start, n) => {
      calls.push([start, n]);
      await new Promise((r) => setImmediate(r));
      return input.subarray(start, start + n);
    },
    { size: input.length },
  );
  assert.deepEqual(calls, [
    [0, 80],
    [80, 87],
  ]);
  await r.listDir();
  assert.equal(calls.length, 2);
  await Promise.all([r.listDir("src"), r.stat("src/a.txt"), r.stat("src/b.txt")]);
  assert.deepEqual(calls.slice(2), [[183, 83]]);
  assert.equal(await r.readText("src/a.txt"), "alpha\n");
  assert.deepEqual(calls.at(-1), [172, 6]);
  await r.readText("src/a.txt");
  assert.equal(calls.length, 4);
  r.clearCache();
  await r.listDir("src");
  assert.equal(calls.length, 5);
  r.close();
  r.close();
  await assert.rejects(r.files(), /closed/);
});

test("two-generation independent vector, lazy page and payload integrity, stale commits", async () => {
  assert.equal(golden.length, 717);
  for (const [length, generation, files] of [
    [398, 1, ["src/a", "src/b"]],
    [717, 2, ["src/a", "src/c"]],
  ]) {
    const r = await open(golden.slice(0, length));
    assert.equal(r.generation, generation);
    assert.equal(r.meta.step, generation);
    assert.deepEqual(await r.files(), files);
    assert.equal(await r.readText(files[1]), generation === 1 ? "beta\n" : "gamma\n");
    assert.equal(await r.verify({ decode: false }), 2);
    assert.equal(r.commit.length, 64);
    r.close();
  }
  for (const offset of [0, 530, 700]) {
    const bad = Buffer.from(golden);
    bad[offset] ^= 1;
    await assert.rejects(open(bad), FormatError);
  }
  for (const offset of [428, 81]) {
    const bytes = Buffer.from(golden);
    bytes[offset] ^= 1;
    const r = await open(bytes);
    assert.equal((await r.listDir()).length, 1);
    await assert.rejects(r.readFile("src/a"), IntegrityError);
    r.close();
  }
  await assert.rejects(edit(golden, { expectedCommit: "yesterday" }), SourceChanged);
  const patch = await edit(golden);
  const suffix = patch.remove("src/a").move("src/c", "out").finish({ suffixOnly: true });
  const r = await open(Buffer.concat([golden, suffix]));
  assert.equal(r.generation, 3);
  assert.deepEqual(await r.files(), ["out"]);
  assert.equal(await r.readText("out"), "gamma\n");
  r.close();
});

for (const kdf of [undefined, "argon2id", "pbkdf2"]) {
  test("v4 " + (kdf || "plaintext") + " random access, edit, COW, squash, recompress", async () => {
    const opts = kdf ? { kdf, passcode: "测试-only" } : {};
    const meta = {
      id: (1n << 63n) + 5n,
      count: -9007199254740999n,
      测试: new Uint8Array([0, 255]),
    };
    const w = await create({ ...opts, work: true, pageSize: 512, meta });
    const content = "hello\n".repeat(4000);
    w.put("notes/README.md", content, { compress: true, attributes: { mode: 420 } });
    w.put("notes/empty", new Uint8Array(), { compress: true });
    w.put("abc", "αβγ").mkdir("empty").value("version", "ok").symlink("link", "notes/README.md");
    for (let i = 0; i < 200; i++) w.put("wide/file-" + String(i).padStart(3, "0"), "file" + i);
    const bytes = w.finish();
    assert.throws(() => w.put("late", "x"), /closed/);
    const r = await open(bytes, opts);
    assert.equal(r.meta.id, meta.id);
    assert.equal(r.meta.count, meta.count);
    assert.deepEqual(r.meta["测试"], meta["测试"]);
    assert.equal(r.isWork, true);
    assert.equal(r.kdf, kdf ?? null);
    assert.equal((await r.listDir("wide")).length, 200);
    assert.equal((await r.readFile("notes/empty")).length, 0);
    assert.equal((await r.blobInfo("notes/README.md")).mode, 420);
    assert.equal(await r.readText("link"), "notes/README.md");
    assert.equal(await r.readText("link", { followSymlink: true }), content);
    assert.equal(await r.readText("version"), "ok");
    assert.equal(await r.readFile("empty"), null);
    assert.equal(await r.readFile("missing"), null);
    const saved = await r.readStored("notes/README.md");
    assert.ok(saved.length < content.length);
    const editSession = await edit(bytes, { ...opts, expectedCommit: r.commit });
    const next = editSession
      .move("abc", "notes/abc")
      .remove("wide/file-123")
      .put("draft", "new")
      .finish();
    assert.deepEqual(next.slice(0, bytes.length), bytes);
    assert.equal(await r.readText("abc"), "αβγ");
    r.close();
    const latest = await open(next, opts);
    assert.equal(latest.generation, 2);
    assert.deepEqual(saved, await latest.readStored("notes/README.md"));
    const result = await squash(next, opts);
    const out = await open(result, opts);
    assert.equal(out.isWork, false);
    assert.equal(out.generation, 1);
    assert.equal(await out.readText("notes/abc"), "αβγ");
    assert.deepEqual(await latest.files(), await out.files());
    assert.deepEqual(saved, await out.readStored("notes/README.md"));
    assert.equal(await out.readFile("wide/file-123"), null);
    assert.equal(await out.readRange("link", 0, 1), null);
    await assert.rejects(edit(result, opts), /working files/);
    const re = await open(await squash(result, { ...opts, level: 5 }), opts);
    assert.equal(await re.readText("notes/README.md"), content);
    assert.equal(await re.verify(), await latest.verify());
    re.close();
    out.close();
    latest.close();
    if (kdf) {
      await assert.rejects(open(bytes), PasscodeError);
      await assert.rejects(open(bytes, { passcode: "wrong" }), PasscodeError);
      if (kdf === "argon2id")
        await assert.rejects(open(bytes, { ...opts, maxKdfMemory: 16 }), /Argon2id/);
    }
  });
}

test("arbitrary ranges, limits, malformed frames, and isolation from returned buffers", async () => {
  const w = await create();
  const raw = randomBytes(512);
  w.put("data", raw, { compress: false }).put("small", "abc");
  w.putStored("bad", new Uint8Array([1, 2, 3]), { compressed: true, originalSize: 12 });
  const bytes = w.finish();
  const requests = [];
  const r = await open({
    size: bytes.length,
    readAt(s, n) {
      requests.push([s, n]);
      return bytes.subarray(s, s + n);
    },
  });
  assert.deepEqual(await r.readRange("data", 12, 62), Uint8Array.from(raw.slice(12, 62)));
  assert.deepEqual(requests.at(-1), [92, 50]);
  assert.equal((await r.readRange("data", 512, 512)).length, 0);
  await assert.rejects(r.readRange("data", 511, 513));
  await assert.rejects(r.readRange("data", 0, "3"), FormatError);
  const copy = await r.readFile("data");
  copy.fill(0);
  assert.deepEqual(await r.readFile("data"), Uint8Array.from(raw));
  await assert.rejects(r.readFile("bad"), FormatError);
  r.close();
  const limited = await open(bytes, { maxFileSize: 3 });
  assert.equal(limited.maxFileSize, 3);
  assert.deepEqual(await limited.readRange("data", 300, 303), Uint8Array.from(raw.slice(300, 303)));
  await assert.rejects(limited.readFile("data"), FormatError);
  assert.equal(await limited.readText("small"), "abc");
  limited.close();
  await assert.rejects(open(bytes, { maxIndexSize: 8 }), FormatError);
  await assert.rejects(
    open(() => new Uint8Array(1), { size: bytes.length }),
    /Truncated/,
  );
  await assert.rejects(create({ pageSize: 128 }), RangeError);
  const invalid = await create();
  assert.throws(() => invalid.put("../x", "x"));
  assert.throws(() => invalid.put("x", "x", { attributes: { range: [1, 2] } }));
  assert.throws(() => invalid.setMeta({ value: Infinity }));
  invalid.close();
});

test("explicit external and mounted readers, loops and shared native page cache", async () => {
  const child = await open(legacy.browse);
  const w = await create();
  w.mount("vendor", "kid", "test")
    .external("external", "object", "test", 3)
    .symlink("loop", "loop")
    .symlink("dir/alias", "../external");
  const r = await open(w.finish(), {
    resolveExternal: (e) => (e.ref === "object" ? new Uint8Array([1, 2, 3]) : null),
    resolveMount: (e) => (e.ref === "kid" ? child : null),
  });
  assert.equal(await r.readFile("vendor/src/a.txt"), null);
  assert.equal(await r.readText("vendor/src/a.txt", { resolveRefs: true }), "alpha\n");
  assert.equal(await r.readFile("external"), null);
  assert.deepEqual(
    await r.readFile("dir/alias", { followSymlink: true, resolveRefs: true }),
    new Uint8Array([1, 2, 3]),
  );
  assert.equal(await r.readFile("loop", { followSymlink: true }), null);
  r.close();
  child.close();
});
test("external resolvers must return bytes within the configured limit", async () => {
  const file = (await create()).external("data", "id", "store", 1).finish();
  let result = null;
  const r = await open(file, { maxFileSize: 3, resolveExternal: () => result });
  const read = () => r.readFile("data", { resolveRefs: true });
  assert.equal(await read(), null);
  result = new Uint8Array(3);
  assert.deepEqual(await read(), result);
  result = new Uint8Array(4);
  await assert.rejects(read(), FormatError);
  result = "abc";
  await assert.rejects(read(), TypeError);
  r.close();
});

test("file limits cover UTF-8 bytes and the smallest limit on a mount path", async () => {
  const root = (await create())
    .mount("lib", "middle", "test")
    .value("inline", "你好")
    .symlink("link", "long-name")
    .put("long-name", "ok")
    .finish();
  const middle = (await create()).mount("nested", "leaf", "test").finish();
  const leaf = (await create())
    .put("raw", "abcd", { compress: false })
    .put("packed", "abcd", { compress: true })
    .value("text", "中")
    .external("outside", "key", "store", 0)
    .finish();
  const local = await open(root, { maxFileSize: 3 });
  for (const name of ["inline", "link"]) await assert.rejects(local.readFile(name), FormatError);
  assert.equal(await local.readText("link", { followSymlink: true }), "ok");
  local.close();
  const opts = { resolveRefs: true };
  for (const [outer, inner] of [
    [3, 100],
    [100, 3],
  ]) {
    const child = await open(leaf, { resolveExternal: () => new Uint8Array(4) });
    const parent = await open(middle, { resolveMount: () => child, maxFileSize: inner });
    const reader = await open(root, { resolveMount: () => parent, maxFileSize: outer });
    assert.equal(await child.readText("raw"), "abcd");
    for (const name of ["raw", "packed", "outside"])
      await assert.rejects(reader.readFile("lib/nested/" + name, opts), FormatError);
    assert.equal(await reader.readText("lib/nested/text", opts), "中");
    assert.equal(await child.readText("packed"), "abcd");
    reader.close();
    parent.close();
    child.close();
  }
});

test("mounted trees support per-level browse, nested search, whole-tree resolution and cycle checks", async () => {
  const leaf = await open(legacy.browse);
  const middle = await open((await create()).mount("kid", "a", "host").finish(), {
    resolveMount: () => leaf,
  });
  const file = (await create())
    .mount("vendor", "b", "host")
    .put("own", "ok")
    .put("type/__proto__", "data")
    .finish();
  let calls = 0;
  const reader = await open(file, {
    resolveMount: () => {
      calls++;
      return middle;
    },
  });
  assert.equal((await reader.stat("vendor")).type, "treepack_ref");
  assert.equal((await reader.resolveTree()).vendor.type, "treepack_ref");
  assert.equal(calls, 0);
  const opts = { resolveRefs: true };
  assert.equal((await reader.listDir("", opts)).find((item) => item.name === "vendor").type, "dir");
  assert.equal((await reader.listDir("vendor", opts))[0].type, "dir");
  assert.equal((await reader.stat("vendor/kid/src/a.txt", opts)).original_size, 6);
  assert.deepEqual(
    (await reader.listDir("vendor/kid/src", opts)).map((e) => e.name),
    ["a.txt", "b.txt"],
  );
  assert.deepEqual(
    (await reader.walk("vendor/kid/src", opts)).map((e) => e.name),
    ["a.txt", "b.txt"],
  );
  assert.equal(await reader.readText("vendor/kid/README.md", opts), "home\n");
  assert.equal(await reader.readText("/vendor///kid/src//a.txt/", opts), "alpha\n");
  assert.equal(await reader.readFile("vendor/kid/missing", opts), null);
  assert.equal(await reader.readFile("vendor/kid", opts), null);
  assert.equal(await reader.stat("vendor/kid/src/missing", opts), null);
  assert.equal(await reader.stat("own/child", opts), null);
  const full = await reader.resolveTree(opts);
  assert.equal(full.vendor.kid.src["a.txt"].original_size, 6);
  assert.equal(full.type.__proto__.original_size, 4);
  assert.equal(Object.getPrototypeOf(full.type), null);
  assert.deepEqual(await reader.files(opts), [
    "own",
    "type/__proto__",
    "vendor/kid/README.md",
    "vendor/kid/src/a.txt",
    "vendor/kid/src/b.txt",
  ]);
  assert.equal(calls, 1);
  reader.close();
  assert.equal(await leaf.readText("README.md"), "home\n");
  middle.close();
  leaf.close();
  const loop = await open(file, { resolveMount: () => loop });
  await assert.rejects(loop.resolveTree(opts), /Cyclic/);
  await assert.rejects(loop.files(opts), /Cyclic/);
  await assert.rejects(loop.stat("vendor/vendor/f", opts), /Cyclic/);
  await assert.rejects(loop.readFile("vendor/vendor/x", opts), /Cyclic/);
  loop.close();
});

test("mount lookup passes the UTF-8 suffix to a caller-owned tree", async () => {
  const prefix = "深/".repeat(28);
  const archive = (await create()).mount(prefix + "模块", "leaf", "local").finish();
  const seen = [];
  const child = {
    async readFile(path) {
      seen.push(path);
      return new TextEncoder().encode(path);
    },
  };
  const reader = await open(archive, { resolveMount: () => child });
  const mounted = "/" + prefix + "/模块//";
  assert.equal(await reader.readText(mounted + "图/🌱.txt"), null);
  assert.equal(await reader.readText(mounted + "图/🌱.txt/", { resolveRefs: true }), "图/🌱.txt");
  assert.deepEqual(seen, ["图/🌱.txt"]);
  reader.close();
});

test("unresolved mount reads return null while directory expansion reports the error", async () => {
  const data = (await create()).mount("lib", "unknown", "test").finish();
  let attempts = 0;
  const reader = await open(data, {
    resolveMount() {
      attempts++;
      return null;
    },
  });
  const opts = { resolveRefs: true };
  assert.equal(await reader.readFile("lib", opts), null);
  assert.equal(attempts, 0);
  assert.equal(await reader.readFile("lib/file", opts), null);
  await assert.rejects(reader.stat("lib", opts), /Unresolved/);
  await assert.rejects(reader.listDir("lib/dir", opts), /Unresolved/);
  assert.equal(attempts, 1);
  reader.close();
});
