/** Optional, offline-only parity test. No archive names, contents or keys in the report. */
import { openAsBlob } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { open, PasscodeError, squash } from "@cubao/treepack4";

const root = await realpath(process.argv[2]);
const samples = (await readFile(join(root, "manifest.jsonl"), "utf8"))
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));
async function file(item) {
  const path = await realpath(join(root, item.path));
  assert.ok(path.startsWith(root + sep));
  return openAsBlob(path);
}
async function embedded(item) {
  for (const src of item.code_sources ?? []) {
    if (src.kind !== "embedded") continue;
    const parent = samples.find((s) => s.sha256 === src.source_id);
    if (!parent || parent.kdf) continue;
    const reader = await open(await file(parent));
    try {
      const record = JSON.parse(await reader.readText(src.test_manifest)).find(
        (row) => row.sha256 === item.sha256,
      );
      if (record) return record.passcode;
    } finally {
      reader.close();
    }
  }
}
const hash = () => createHash("sha256");
async function compare(reader, item) {
  const ordered = (await reader.walk())
    .filter((e) => ["file_blob", "symlink", "external_ref"].includes(e.type))
    .map((e) => ({ ...e, bytes: Buffer.from(e.name) }))
    .sort((a, b) => a.bytes.compare(b.bytes));
  assert.equal(ordered.length, item.files);
  const paths = hash(),
    contents = hash();
  let count = 0,
    length = 0;

  for (const { name, bytes, type } of ordered) {
    const prefix = Buffer.alloc(8);
    prefix.writeBigUInt64BE(BigInt(bytes.length));
    paths.update(prefix).update(bytes);
    const data = await reader.readFile(name);
    if (type === "external_ref") {
      assert.equal(data, null);
      continue;
    }
    contents.update(prefix).update(bytes).update(hash().update(data).digest());
    count++;
    length += data.length;
  }

  assert.equal(paths.digest("hex"), item.paths_sha256);
  assert.equal(contents.digest("hex"), item.contents_sha256);
  assert.equal(count, item.members_read);
  assert.equal(length, item.unpacked_bytes);
}
let passed = 0,
  locked = 0,
  files = 0,
  total = 0;
for (const [index, item] of samples.entries()) {
  let reader,
    stage = "open";
  try {
    const input = await file(item);
    const passcode = item.kdf ? await embedded(item) : undefined;
    if (item.kdf && !passcode) {
      await assert.rejects(open(input), PasscodeError);
      locked++;
      continue;
    }
    reader = await open(input, { passcode });
    assert.equal("v" + reader.version, item.version);
    assert.equal(reader.kdf, item.kdf || null);
    stage = "legacy";
    await compare(reader, item);
    if (process.argv.includes("--roundtrip")) {
      stage = "export";
      const meta = reader.meta;
      reader.close();
      reader = await open(await squash(input, { passcode }), { passcode });
      assert.deepEqual(reader.meta, meta);
      assert.equal(reader.version, 4);
      assert.equal(reader.isWork, false);
      assert.equal(reader.kdf, item.kdf || null);
      stage = "v4";
      await compare(reader, item);
    }
    passed++;
    files += item.members_read;
    total += item.unpacked_bytes;
  } catch (err) {
    process.exitCode = 1;
    console.error("Failed row", index + 1, stage, err.name);
  } finally {
    reader?.close();
  }
}
console.log({ passed, locked, files, total });
