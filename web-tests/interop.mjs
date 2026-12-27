import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import { open, create, edit, squash } from "@cubao/treepack4";

const [, , root, kdf] = process.argv;
const options = kdf === "none" ? {} : { passcode: "联调-demo", kdf };
const data = "海岸\n".repeat(2048);
const input = await readFile(join(root, "python"));
const r = await open(input, options);
assert.equal(r.version, 4);
assert.equal(r.generation, 2);
assert.equal(r.meta.project, "海岸");
assert.equal(r.meta.id, 2n ** 63n + 17n);
assert.deepEqual(r.meta.binary, new Uint8Array([0, 255]));
assert.equal(await r.readText("alias", { followSymlink: true }), data);
assert.equal(await r.readText("version"), "ok");
assert.equal(await r.readText("saved"), "2");
assert.equal(await r.verify(), 350);
const patch = await edit(input, { ...options, expectedCommit: r.commit });
const output = patch.move("saved", "new").put("added", "node").finish();
assert.ok(input.equals(output.subarray(0, input.length)));
await writeFile(join(root, "edited"), output);
await writeFile(join(root, "squashed"), await squash(output, options));

const w = await create({ ...options, meta: r.meta });
w.put("中文/data.txt", data, { attributes: { mode: 420 } }).symlink("alias", "中文/data.txt");
await writeFile(join(root, "node"), w.finish());
r.close();
