import test from "node:test";
import assert from "node:assert/strict";
import { create, open, edit, squash, IntegrityError, FormatError } from "@cubao/treepack4";
import { golden, legacy } from "./vectors.mjs";

function observed(bytes) {
  const ranges = [];
  const source = {
    size: bytes.length,
    readAt(s, n) {
      ranges.push([s, n]);
      return bytes.subarray(s, s + n);
    },
  };
  return { ranges, source };
}

test("12k files use adjacent I/O for verification and lossless export", async (t) => {
  const count = 12000;
  const w = await create({ work: true, pageSize: 1024 });
  for (let i = 0; i < count; i++) {
    const id = String(i).padStart(6, "0");
    w.put("bucket-" + id.slice(0, 3) + "/record-" + id, "row" + id + "\n");
  }
  const bytes = w.finish();
  const { ranges, source } = observed(bytes);
  const r = await open(source);
  assert.equal(await r.verify(), count);
  const verify = ranges.length;
  assert.ok(verify <= 8);
  r.close();
  ranges.length = 0;
  const output = await squash(source);
  t.diagnostic(
    "readAt calls · verify " +
      verify +
      " · squash " +
      ranges.length +
      " · " +
      bytes.length +
      " B archive",
  );
  assert.ok(ranges.length <= 8);
  const reader = await open(output);
  assert.equal(await reader.verify(), count);
  assert.equal(await reader.readText("bucket-002/record-002345"), "row002345\n");
  reader.close();
  const patch = await edit(bytes);
  const suffix = patch.put("bucket-002/record-002345", "changed").finish({ suffixOnly: true });
  assert.ok(suffix.length < bytes.length / 10);
  const updated = await open(Buffer.concat([bytes, suffix]));
  assert.equal(await updated.readText("bucket-002/record-002345"), "changed");
  assert.equal(await updated.verify(), count);
  updated.close();
});

test("a working edit decodes pages on first access and refuses a damaged touched page", async () => {
  const bad = Buffer.from(golden);
  bad[428] ^= 1;
  const patch = await edit(bad);
  assert.throws(() => patch.remove("src/c"), IntegrityError);
  patch.close();
  await assert.rejects(squash(bad), IntegrityError);
});

test("empty files at the same offsets as later payloads do not split a read", async () => {
  const w = await create();
  for (let i = 0; i < 300; ++i) {
    w.put("z" + i, "").put("a" + i, "x");
  }
  const { source, ranges } = observed(w.finish());
  const r = await open(source);
  assert.equal(await r.verify(), 600);
  assert.deepEqual(
    ranges.filter(([s]) => s >= 80 && s < 380),
    [[80, 300]],
  );
  assert.equal(await r.readText("z299"), "");
  r.close();
});

test("listDir and files coalesce inherited pages without reading superseded pages", async () => {
  const w = await create({ work: true, pageSize: 512 });
  const names = Array.from({ length: 4000 }, (_, i) => "src/" + String(i).padStart(5, "0"));
  for (const name of names) w.put(name, "x");
  const base = w.put("other/data", "y").finish();
  const before = observed(base);
  const first = await open(before.source);
  before.ranges.length = 0;
  const target = names[2000];
  assert.equal((await first.stat(target)).original_size, 1);
  assert.ok(before.ranges.length > 0);
  first.close();
  const updated = (await edit(base, { pageSize: 512 })).put(target, "changed").finish();
  const { source, ranges } = observed(updated);
  const r = await open(source);
  ranges.length = 0;
  assert.deepEqual(
    (await r.listDir()).map((e) => e.name),
    ["other", "src"],
  );
  assert.equal(ranges.length, 0);
  for (const recursive of [false, true]) {
    r.clearCache();
    ranges.length = 0;
    if (recursive) assert.deepEqual(await r.files(), ["other/data", ...names]);
    else
      assert.deepEqual(
        (await r.listDir("src")).map((e) => "src/" + e.name),
        names,
      );
    assert.ok(ranges.length > 0 && ranges.length <= 16);
    for (const [s, n] of ranges) {
      assert.ok(s >= 80 + names.length + 1);
      assert.ok(s + n <= base.length - 128 || s >= base.length + 7);
      assert.ok(before.ranges.every(([a, size]) => s + n <= a || a + size <= s));
    }
  }
  ranges.length = 0;
  assert.equal((await r.files()).length, names.length + 1);
  assert.equal(ranges.length, 0);
  assert.equal(await r.readText(target), "changed");
  r.close();
  const broken = Uint8Array.from(updated);
  broken[80 + names.length + 1] ^= 1;
  const damaged = await open(broken);
  assert.equal(await damaged.readText(target), "changed");
  await assert.rejects(damaged.files(), IntegrityError);
  damaged.close();
});

test("empty trees, repeated empty extents, forced compression, and streaming stored copies", async () => {
  const w = await create();
  const empty = await open(await squash(w.finish()));
  assert.equal(await empty.verify(), 0);
  assert.deepEqual(await empty.files(), []);
  empty.close();
  const big = new Uint8Array((3 << 20) + 32).fill(22);
  const source = (await create())
    .put("a", "")
    .put("b", "")
    .put("big", big, { compress: false })
    .put("short", "x")
    .finish();
  const { ranges, source: callback } = observed(source);
  const copied = await open(await squash(callback));
  assert.ok(ranges.every(([, n]) => n <= 1 << 20));
  assert.equal(await copied.verify(), 4);
  assert.deepEqual(await copied.readFile("big"), big);
  assert.equal((await copied.stat("short")).compressed, false);
  copied.close();
  const newLevel = await open(await squash(source, { level: 1 }));
  assert.equal((await newLevel.stat("short")).compressed, true);
  assert.equal(await newLevel.readText("short"), "x");
  assert.equal(await newLevel.verify(), 4);
  newLevel.close();
  source[101] ^= 1;
  await assert.rejects(squash(source), IntegrityError);
  const damaged = await open(source);
  await assert.rejects(damaged.verify({ decode: false }), IntegrityError);
  damaged.close();
  const padded = await open(Buffer.concat([legacy.one, Buffer.from([0])]));
  await assert.rejects(padded.verify(), IntegrityError);
  padded.close();
});

test("lossless export can copy a verified zstd frame without ever decoding it", async () => {
  const raw = new Uint8Array([1, 2, 3]);
  const w = await create();
  w.putStored("opaque", raw, { compressed: true, originalSize: 1234 });
  const bytes = w.finish();
  const copied = await open(await squash(bytes));
  assert.deepEqual(await copied.readStored("opaque"), raw);
  assert.equal(await copied.verify({ decode: false }), 1);
  await assert.rejects(copied.verify(), FormatError);
  await assert.rejects(squash(bytes, { level: 3 }), FormatError);
  copied.close();
});

test("an edit and a following squash do not read the deleted file contents", async () => {
  const w = await create({ work: true });
  const source = w.put("a", "before").put("gone", "do not copy").put("b", "after").finish();
  const edited = (await edit(source)).remove("gone").finish();
  const { ranges, source: callback } = observed(edited);
  const output = await squash(callback);
  assert.ok(!Buffer.from(output).includes("do not copy"));
  assert.ok(!ranges.some(([s, n]) => s < 97 && s + n > 86));
  const reader = await open(output);
  assert.deepEqual(await reader.files(), ["a", "b"]);
  reader.close();
});
