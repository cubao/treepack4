import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { create, open, openLive, HTTPError, FormatError, SourceChanged } from "@cubao/treepack4";
import { legacy, golden } from "./vectors.mjs";

const endpoint = "https://example.test/data?query=one%2Btwo";
function ranges(data, hook = () => {}) {
  const logs = [];
  const fetch = async (url, init) => {
    const range = init.headers.get("range");
    assert.ok(range);
    const [start, stop] = range.replace("bytes=", "").split("-").map(Number);
    const end = Math.min(stop + 1, data.length);
    const headers = new Headers({
      "Content-Range": "bytes " + start + "-" + (end - 1) + "/" + data.length,
      "Content-Length": String(end - start),
      ETag: '"stable"',
    });
    logs.push({ url, init, start, end });
    hook(headers, logs.length);
    return new Response(data.subarray(start, end), { status: 206, headers });
  };
  return { logs, fetch };
}
test("GET reads a head and a bounded tail, pins ETag and requests a narrow data range", async () => {
  const w = await create();
  const source = randomBytes(1 << 19);
  const bytes = w.put("file", source, { compress: false }).finish();
  const server = ranges(bytes);
  const r = await open(endpoint, {
    fetch: server.fetch,
    headers: { Range: "invalid", Authorization: "test" },
  });
  assert.equal(r.version, 4);
  assert.equal(server.logs.length, 2);
  const [first, last] = server.logs;
  assert.equal(first.start, 0);
  assert.equal(first.end, 80);
  assert.equal(first.init.redirect, "error");
  assert.equal(first.init.credentials, "omit");
  assert.equal(first.init.headers.get("authorization"), "test");
  assert.equal(last.init.headers.get("if-match"), '"stable"');
  assert.equal(last.end, bytes.length);
  assert.equal(last.end - last.start, 8320);
  assert.deepEqual(await r.readRange("file", 1, 8), Uint8Array.from(source.slice(1, 8)));
  assert.equal(server.logs.at(-1).start, 81);
  assert.equal(server.logs.at(-1).end, 88);
  assert.equal(r.bytesRead, 8407);
  r.close();
});
test("200 fallback is one bounded read, never a repeated whole-archive download", async () => {
  for (const data of [legacy.one, legacy.browse, golden]) {
    let calls = 0;
    const fetch = async () => {
      calls++;
      return new Response(data);
    };
    const r = await open(endpoint, { fetch });
    await r.verify();
    assert.equal(r.bytesRead, data.length);
    assert.equal(calls, 1);
    r.close();
    for (const maxFullDownload of [0, data.length - 1])
      await assert.rejects(open(endpoint, { fetch, maxFullDownload }), FormatError);
  }
});
test("fail closed for truncated, encoded, misaligned, stale and unauthorized HTTP responses", async () => {
  for (const [field, value, error] of [
    ["Content-Length", "2", FormatError],
    ["Content-Range", "bytes 2-7/717", FormatError],
    ["Content-Range", "xyz", FormatError],
    ["Content-Encoding", "gzip", FormatError],
    ["ETag", '"new"', SourceChanged],
  ]) {
    const { fetch } = ranges(golden, (h, i) => {
      if (i === 2) h.set(field, value);
    });
    await assert.rejects(open(endpoint, { fetch }), error);
  }
  for (const status of [401, 403, 404, 409, 410, 412, 416, 503]) {
    let attempts = 0;
    await assert.rejects(
      open(endpoint, {
        fetch: async () => {
          attempts++;
          return new Response("private", { status });
        },
      }),
      (e) => {
        assert.ok(!e.message.includes("private"));
        return [409, 410, 412].includes(status)
          ? e instanceof SourceChanged
          : e instanceof HTTPError && e.status === status;
      },
    );
    assert.equal(attempts, 1);
  }
  for (const url of ["file:///archive", "https://name:pass@example.test"])
    await assert.rejects(open(url), /HTTP/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(open(endpoint, { fetch: ranges(golden).fetch, signal: controller.signal }), {
    name: "AbortError",
  });
});

test("live directory lists one level at a time, preserves URLs, and stops on conflict", async () => {
  let invalid = false;
  const seen = [];
  const fetch = async (url, init) => {
    seen.push(url.pathname);
    assert.equal(url.searchParams.get("query"), "one+two");
    assert.equal(init.headers.get("x-test"), "value");
    if (url.pathname === "/data") return Response.json({ version: 1, session: "example_01" });
    if (invalid) return new Response(null, { status: 409 });
    const path = url.searchParams.get("path");
    if (url.pathname.endsWith("/list"))
      return Response.json(path ? [["a + 文", "file_blob"]] : [["f", "dir"]]);
    if (path !== "f/a + 文") return new Response(null, { status: 404 });
    if (url.pathname.endsWith("stat"))
      return Response.json({ type: "file_blob", original_size: 3 });
    if (init.headers.has("range")) {
      assert.equal(init.headers.get("range"), "bytes=1-2");
      return new Response("bc", { status: 206, headers: { "content-range": "bytes 1-2/3" } });
    }
    return new Response("abc");
  };
  await assert.rejects(openLive(endpoint, { fetch, maxFileSize: -1 }), FormatError);
  assert.deepEqual(seen, []);
  const r = await openLive(endpoint, { fetch, headers: { "x-test": "value" }, maxFileSize: 3 });
  assert.equal(r.maxFileSize, 3);
  assert.equal(r.version, "live");
  assert.deepEqual(await r.listDir(), [{ type: "dir", name: "f" }]);
  assert.deepEqual(seen, ["/data", "/data/example_01/list"]);
  assert.deepEqual(await r.files(), ["f/a + 文"]);
  assert.equal(await r.stat("missing"), null);
  assert.equal(await r.readFile("missing"), null);
  await assert.rejects(r.readRange("f/a + 文", 1, "3"), FormatError);
  assert.equal((await r.readRange("f/a + 文", 0, 0)).length, 0);
  assert.deepEqual(await r.readFile("f/a + 文"), new TextEncoder().encode("abc"));
  assert.deepEqual(await r.readRange("f/a + 文", 1, 3), new TextEncoder().encode("bc"));
  invalid = true;
  await assert.rejects(r.listDir("f"), SourceChanged);
  const n = seen.length;
  await assert.rejects(r.readFile("f/a + 文"), SourceChanged);
  assert.equal(seen.length, n);
  r.close();
});
test("closing while a data read is pending discards the result, including verification", async () => {
  const data = (await create()).put("file", "abcdef").finish();
  for (const run of [
    (r) => r.readRange("file", 1, 3),
    (r) => r.readFile("file"),
    (r) => r.verify(),
  ]) {
    const started = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const reader = await open({
      size: data.length,
      async readAt(start, length) {
        if (start === 80 || start === 81) {
          started.resolve();
          await gate.promise;
        }
        return data.slice(start, start + length);
      },
    });
    const before = reader.bytesRead;
    const pending = run(reader);
    await started.promise;
    reader.close();
    gate.resolve();
    await assert.rejects(pending, /closed/i);
    assert.equal(reader.bytesRead, before);
  }
});

test("closing an archive discards late resolver results without closing the child", async () => {
  const data = (await create()).external("file", "x", "mem", 1).mount("lib", "y", "mem").finish();
  const child = await open(legacy.browse);
  for (const path of ["file", "lib/README.md"]) {
    const started = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const resolve = () => {
      started.resolve();
      return gate.promise;
    };
    const r = await open(data, { resolveMount: resolve, resolveExternal: resolve });
    const pending = r.readFile(path, { resolveRefs: true });
    await started.promise;
    r.close();
    gate.resolve(path === "file" ? new Uint8Array(1) : child);
    await assert.rejects(pending, /closed/i);
  }
  assert.equal(await child.readText("README.md"), "home\n");
  child.close();
});

test("closing the parent discards metadata from a mounted tree already in use", async () => {
  const data = (await create()).mount("lib", "kid", "test").finish();
  const opts = { resolveRefs: true };
  for (const [method, operation] of [
    ["stat", (r) => r.stat("lib/file", opts)],
    ["listDir", (r) => r.listDir("lib", opts)],
    ["walk", (r) => r.walk("", opts)],
    ["walk", (r) => r.files(opts)],
    ["walk", (r) => r.resolveTree(opts)],
    ["stat", (r) => r.resolveTree(opts)],
  ]) {
    const started = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const calls = [];
    const delayed = async (name, value) => {
      calls.push(name);
      if (name === method) {
        started.resolve();
        await gate.promise;
      }
      return value;
    };
    const items = [{ name: "file", type: "file_blob" }];
    const tree = {
      walk: () => delayed("walk", items),
      listDir: () => delayed("listDir", items),
      stat: () => delayed("stat", { type: "file_blob", original_size: 3 }),
    };
    const parent = await open(data, { resolveMount: () => tree });
    const result = operation(parent);
    await started.promise;
    const count = calls.length;
    parent.close();
    gate.resolve();
    await assert.rejects(result, /closed/i);
    assert.equal(calls.length, count);
  }
});

test("closing during page load does not resume a deleted C++ object", async () => {
  let release;
  const r = await open(
    (offset, n) =>
      offset === 404
        ? new Promise((resolve) => {
            release = () => resolve(golden.subarray(offset, offset + n));
          })
        : golden.subarray(offset, offset + n),
    { size: golden.length },
  );
  const task = r.stat("src/a");
  r.close();
  release();
  await assert.rejects(task, /closed/);
});

test("live URLs preserve encoded parameters and count response bytes without Content-Length", async () => {
  const session = JSON.stringify({ version: 1, session: "test_01" });
  const responses = [session, "abc", "[]"];
  const urls = [];
  const fetch = async (url) => {
    urls.push(url.href);
    return new Response(responses.shift());
  };
  const r = await openLive(endpoint.replace("?", "/?") + "&x=a%20b&path=old#part", { fetch });
  assert.equal(r.bytesRead, session.length);
  assert.deepEqual(await r.readFile("新 +"), new TextEncoder().encode("abc"));
  assert.deepEqual(await r.listDir(), []);
  assert.equal(r.bytesRead, session.length + 5);
  assert.deepEqual(urls, [
    endpoint + "&x=a%20b&path=old",
    "https://example.test/data/test_01/file?query=one%2Btwo&x=a%20b&path=%E6%96%B0+%2B",
    "https://example.test/data/test_01/list?query=one%2Btwo&x=a%20b&path=",
  ]);
  r.close();
});

test("live clients reject partial metadata, partial downloads and invalid descriptors", async () => {
  const info = { version: 1, session: "s" };
  await assert.rejects(
    openLive(endpoint, { fetch: async () => Response.json(info, { status: 206 }) }),
    FormatError,
  );
  const fetch = async (url) => {
    if (url.pathname === "/data") return Response.json(info);
    if (url.pathname.endsWith("/stat"))
      return Response.json({ type: "file_blob", original_size: -1 });
    return Response.json([], { status: 206 });
  };
  const r = await openLive(endpoint, { fetch });
  await assert.rejects(r.listDir(), FormatError);
  await assert.rejects(r.readFile("a"), FormatError);
  await assert.rejects(r.stat("a"), FormatError);
  r.close();
});

test("a live response finishing after close cannot deliver stale bytes", async () => {
  const { promise: reading, resolve: started } = Promise.withResolvers();
  const fetch = async (url) => {
    if (url.pathname === "/data") return Response.json({ version: 1, session: "s" });
    return new Response(new ReadableStream({ pull: started }, { highWaterMark: 0 }));
  };
  const r = await openLive(endpoint, { fetch });
  const task = r.readFile("late");
  const controller = await reading;
  r.close();
  controller.enqueue(new Uint8Array([1]));
  controller.close();
  await assert.rejects(task, SourceChanged);
});

test("late 404s cannot turn an invalidated live session into a missing file", async () => {
  const late = Promise.withResolvers();
  const fetch = async (url) => {
    if (url.pathname === "/data") return Response.json({ version: 1, session: "s" });
    if (url.pathname.endsWith("/list")) return new Response(null, { status: 410 });
    await late.promise;
    return new Response(null, { status: 404 });
  };
  const r = await openLive(endpoint, { fetch });
  const pending = [r.stat("file"), r.readFile("file"), r.readRange("file", 1, 2)];
  await assert.rejects(r.listDir(), SourceChanged);
  late.resolve();
  await Promise.all(pending.map((task) => assert.rejects(task, SourceChanged)));
});
