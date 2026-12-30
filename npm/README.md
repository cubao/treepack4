# @cubao/treepack4

Read TreePack v1–v4 and create v4 archives from Node.js, a browser or a module worker. The ESM package includes declarations, the C++17 index and format code compiled to WebAssembly, and Zstandard. Each file is compressed and encrypted independently. Large directories are paged by name.

```sh
npm install @cubao/treepack4
```

## Try it in Node.js

Save this as `example.mjs` and run `node example.mjs`. It creates an archive in memory, opens a nested file and prints `Hello, TreePack!`. No server or sample file is needed.

```js
import { create, open } from "@cubao/treepack4";

const writer = await create();
const bytes = writer.put("docs/hello.txt", "Hello, TreePack!").finish();
const archive = await open(bytes);
try {
  console.log(await archive.readText("docs/hello.txt"));
} finally {
  archive.close();
}
```

The WASM binary ships with the package. To browse files visually, use the [TreePack viewer](https://www.npmjs.com/package/@cubao/treepack4-viewer). For browser setup and live directory examples, see the [web guide](https://github.com/cubao/treepack4/blob/dev/docs/web.md).

## Read just one file

```js
import { open } from "@cubao/treepack4";

const r = await open(new URL("./report.treepack", location.href));
try {
  console.log(r.version, r.size, r.meta, r.generation);
  console.log(await r.listDir());
  console.log(await r.readText("README.md"));
  const data = await r.readRange("data.bin", 16, 32); // [16, 32)
} finally {
  r.close();
}
```

Pass an HTTP(S) URL, a `File` or `Blob`, an `ArrayBuffer`, a `Uint8Array` (including Node Buffers), or `{size, readAt(offset, length)}`. A function by itself needs `{size}` in open options. Local paths in Node can use `open(await openAsBlob(path))` with `openAsBlob` from `node:fs`. Keep the input immutable and alive until the reader closes. A missing file returns `null`, an empty file returns a zero-length array.

- `listDir(path)` reads one level. `walk(path)`, `files()` and `resolveTree()` traverse all required indexes. `stat(path)` returns the file or directory descriptor. With a mount resolver, pass `{resolveRefs:true}` after the path, or as the first argument to `files` and `resolveTree`, to browse nested archives. Inline values and unfollowed symlinks are UTF-8.
- `readFile(path, {followSymlink, resolveRefs})` returns decoded bytes. Both flags default to false. Supply `resolveExternal(entry)` and `resolveMount(entry)` at open time for explicitly trusted data sources. The caller owns mounted readers.
- `readStored(path)` preserves encryption and compression. `readRawBlob(path)` removes the encryption envelope. Partial ranges within uncompressed plaintext can bypass whole-file digest verification. Call `verify()` to check every file, or `verify({decode:false})` to check stored blocks only.
- Encrypted documents use `open(input, {passcode})`. Catch `PasscodeError` to prompt and retry. A damaged authentication tag can cause the same error. Offsets and sizes must fit JavaScript safe integers. Larger integer metadata is exposed as `bigint`.

HTTP uses byte ranges, checks response boundaries and pins an observed strong ETag. A server ignoring the first Range request can return one complete file up to `maxFullDownload` (default 256 MiB, 0 disables the fallback). HTTP credentials default to `omit`. Supplying headers or `credentials: "include"` disables redirects. Browser servers must allow CORS and expose `Content-Range`, `ETag` and any required request headers. Serve archives without HTTP content encoding. Options include `signal`, `fetch`, `maxFileSize` (512 MiB), `maxIndexSize` (128 MiB per decoded page) and `maxKdfMemory` (262144 KiB).

`openLive(url)` connects to the Python `treepack4 serve DIRECTORY --mode live` endpoint. It implements the same `Tree` listing, stat, file and range operations. An observed filesystem change invalidates the session with `SourceChanged`. Open a new reader to start a fresh session. Use ordinary `open(url)` for `--mode range`.

Both readers expose the configured byte limit as `reader.maxFileSize`. This includes the UTF-8 bytes of inline values and unfollowed symlinks. Reading through mounts uses the smallest limit along the path. The reader checks the size of external results when they arrive. Resolvers should also limit their own downloads.

For larger live files and uncompressed, unencrypted archive members, use `readRange(path, start, end)` to read up to that many bytes at a time. A partial read cannot verify a whole-file checksum. Compressed and encrypted members must fit the limit after decoding.

## Create, append and export

```js
import { create, edit, open, squash } from "@cubao/treepack4";

const w = await create({ work: true, meta: { project: "coast" } });
const base = w.put("notes/draft", "temporary").put("data.csv", "a,b\n1,2\n").finish();
const snapshot = await open(base);
const expectedCommit = snapshot.commit;
snapshot.close();

const patch = await edit(base, { expectedCommit });
const updated = patch.remove("notes/draft").move("data.csv", "data/final.csv").finish();
const archive = await squash(updated);
```

`create()` defaults to an immutable v4 archive. The in-memory writer also supports `mkdir`, `value`, `symlink`, `external`, `mount`, `setMeta`, `putStored`, file attributes and recursive removal. `finish()` consumes it. Call `close()` to discard unfinished work. `edit()` needs the complete bytes of a v4 work file. It preserves that prefix and decodes directory pages only when the edit touches them. Use `finish({suffixOnly:true})` for a suffix. The application must check the original commit again before appending it to shared storage.

`create({passcode, kdf:"argon2id"})` encrypts a document, with `"pbkdf2"` also available. Use the same passcode when editing or squashing. Supply only stored blocks with a matching encryption context to `putStored`. Keep working copies private. Earlier generations can still contain deleted data.

`squash(input)` accepts earlier versions, emits the current tree as one new v4 generation and copies reachable stored blocks. Encrypted v3 files need a new envelope. Legacy compressed files without a recorded original size may need a size check. An explicit `level` requests recompression. The JS writer buffers its output in memory.

## Deploy

ES2022, a modern browser or Node.js 22.13+ and ESM are recommended. Start with a bundler that supports `new URL(..., import.meta.url)`. The default export is optional. Call `await init({wasmBinary})` or `await init({locateFile})` before the first operation for a custom asset location. The binary is exported as `@cubao/treepack4/treepack4.wasm`. Serve it as `application/wasm`.

For a Web Component, install [@cubao/treepack4-viewer](https://github.com/cubao/treepack4/tree/dev/viewer). The [v4 format](https://github.com/cubao/treepack4/blob/dev/docs/spec/v4.md) and [Python package](https://github.com/cubao/treepack4) cover archival and recovery workflows.
