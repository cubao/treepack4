import { Snapshot } from "./archive.js";
import { scan } from "./scan.js";
import {
  FormatError,
  IntegrityError,
  listed,
  directory,
  type BrowseOptions,
  integer,
  pathOf,
  relativePath,
  utf8,
  type Entry,
  type Metadata,
  type Descriptor,
  type Source,
  type Tree,
  type ReadOptions,
  type OpenOptions,
} from "./types.js";

function checkedBytes(data: Uint8Array | null, limit: number) {
  if (data !== null && !(data instanceof Uint8Array))
    throw new TypeError("Expected Uint8Array or null from a file resolver");
  if (data && data.byteLength > limit) throw new FormatError("File exceeds size limit");
  return data;
}

function inlineBytes(text: string, limit: number) {
  if (text.length > limit) throw new FormatError("File exceeds size limit");
  return checkedBytes(utf8(text), limit);
}

export class Reader implements Tree {
  private readonly mounts = new Map<string, Promise<Tree | null>>();
  private cache?: { path: string; data: Uint8Array };
  private constructor(
    private readonly state: Snapshot,
    private readonly resolvers: Pick<OpenOptions, "resolveMount" | "resolveExternal">,
  ) {}
  static async open(source: Source, options: OpenOptions = {}) {
    const { resolveMount, resolveExternal } = options;
    return new Reader(await Snapshot.open(source, options), { resolveMount, resolveExternal });
  }
  get meta() {
    return this.state.meta;
  }
  get version() {
    return this.state.version;
  }
  get size() {
    return this.state.source.size;
  }
  get maxFileSize() {
    return this.state.maxFile;
  }
  get encrypted() {
    return this.state.seal.kdf !== null;
  }
  get kdf() {
    return this.state.seal.kdf;
  }
  get generation() {
    return this.state.footer?.generation ?? null;
  }
  get commit() {
    return this.state.commit;
  }
  get isWork() {
    return this.state.work;
  }
  get blobOffset() {
    return this.state.base;
  }
  get blobLength() {
    return this.state.blobLength;
  }
  get bytesRead() {
    return this.state.source.bytesRead;
  }
  close() {
    this.mounts.clear();
    this.cache = undefined;
    this.state.close();
  }
  clearCache() {
    this.state.clear();
    this.cache = undefined;
  }
  // Caller-owned trees outlive this reader. After crossing into one, check
  // the initiating snapshot before using the result or starting more work.
  private accept<T>(result: T): T {
    this.state.active();
    return result;
  }
  private mount(entry: Descriptor, seen: Set<string>): Promise<Tree | null> {
    const key = JSON.stringify([entry.backend, entry.ref]);
    if (seen.has(key) || seen.size >= 40) throw new FormatError("Cyclic or deeply nested mount");
    seen.add(key);
    const prior = this.mounts.get(key);
    if (prior) return prior;
    const task = Promise.resolve(this.resolvers.resolveMount?.(entry) ?? null)
      .then((child) => this.accept(child))
      .catch((e) => {
        this.mounts.delete(key);
        throw e;
      });
    this.mounts.set(key, task);
    return task;
  }
  private async locate(
    key: string,
    seen: Set<string>,
    mode: "browse" | "file",
  ): Promise<Descriptor | null | [Tree, string]> {
    const result = this.accept(await this.state.query("locate", key));
    const entry = Array.isArray(result) ? result[0] : result;
    // The mount itself is a directory for browsing, never a readable file.
    if (entry?.type !== "treepack_ref" || (mode === "file" && !Array.isArray(result))) return entry;
    const child = await this.mount(entry, seen);
    if (!child) {
      if (mode === "file") return null;
      throw new FormatError("Unresolved archive mount");
    }
    return [child, Array.isArray(result) ? result[1] : ""];
  }
  private async location(
    path: string,
    seen: Set<string>,
  ): Promise<{ tree: Tree; key: string; entry: Descriptor | null }> {
    let tree: Tree = this,
      key = pathOf(path);
    while (tree instanceof Reader && tree.resolvers.resolveMount) {
      const result = this.accept(await tree.locate(key, seen, "browse"));
      if (!Array.isArray(result)) return { tree, key, entry: result };
      [tree, key] = result;
    }
    return { tree, key, entry: this.accept(await tree.stat(key)) };
  }
  async stat(path: string, opts: BrowseOptions = {}): Promise<Descriptor | null> {
    if (!opts.resolveRefs || !this.resolvers.resolveMount) return this.state.query("stat", path);
    return this.accept(await this.location(path, new Set())).entry;
  }
  async listDir(path = "", opts: BrowseOptions = {}): Promise<Entry[]> {
    if (!opts.resolveRefs || !this.resolvers.resolveMount) return this.state.query("list", path);
    const { tree, key } = this.accept(await this.location(path, new Set()));
    const items = this.accept(await tree.listDir(key));
    if (tree instanceof Reader && tree.resolvers.resolveMount) {
      for (const item of items) if (item.type === "treepack_ref") item.type = "dir";
    }
    return items;
  }
  async walk(path = "", opts: BrowseOptions = {}): Promise<Entry[]> {
    if (!opts.resolveRefs || !this.resolvers.resolveMount) return this.state.query("walk", path);
    const out: Entry[] = [];
    const visit = async (tree: Tree, base: string, prefix: string, seen: Set<string>) => {
      for (const item of this.accept(await tree.walk(base))) {
        const name = prefix + item.name;
        if (
          item.type !== "treepack_ref" ||
          !(tree instanceof Reader && tree.resolvers.resolveMount)
        ) {
          out.push({ name, type: item.type });
          continue;
        }
        const next = new Set(seen);
        const entry = this.accept(await tree.stat(base ? base + "/" + item.name : item.name));
        const child = entry && this.accept(await tree.mount(entry, next));
        if (!child) throw new FormatError("Unresolved archive mount");
        out.push({ name, type: "dir" });
        await visit(child, "", name + "/", next);
        this.state.active();
      }
    };
    const seen = new Set<string>();
    const { tree, key } = this.accept(await this.location(path, seen));
    await visit(tree, key, "", seen);
    return this.accept(out);
  }
  async files(opts: BrowseOptions = {}) {
    if (!opts.resolveRefs || !this.resolvers.resolveMount) return this.state.query("files");
    return this.accept(await this.walk("", opts))
      .filter((e) => listed(e.type))
      .map((e) => e.name);
  }
  async resolveTree(opts: BrowseOptions = {}): Promise<Metadata> {
    const expand = async (tree: Tree, seen: Set<string>): Promise<Metadata> => {
      if (!(tree instanceof Reader)) {
        const root: Metadata = Object.create(null);
        for (const { name, type } of this.accept(await tree.walk())) {
          let parent = root;
          const parts = name.split("/");
          for (const p of parts.slice(0, -1)) parent = parent[p] as Metadata;
          parent[parts.at(-1)!] = directory(type)
            ? Object.create(null)
            : this.accept(await tree.stat(name));
        }
        return root;
      }
      const root = this.accept(await tree.state.query("tree"));
      if (!opts.resolveRefs || !tree.resolvers.resolveMount) return root;
      const dirs = [root];
      while (dirs.length) {
        const dir = dirs.pop()!;
        for (const name of Object.keys(dir)) {
          const item = dir[name] as Descriptor;
          if (typeof item.type !== "string") {
            dirs.push(item);
            continue;
          }
          if (item.type !== "treepack_ref") continue;
          const next = new Set(seen);
          const child = this.accept(await tree.mount(item, next));
          if (!child) throw new FormatError("Unresolved archive mount");
          dir[name] = this.accept(await expand(child, next));
        }
      }
      return root;
    };
    return this.accept(await expand(this, new Set()));
  }
  async blobInfo(path: string) {
    const entry = await this.stat(path);
    if (entry?.type !== "file_blob") return null;
    const [s, e] = entry.range!;
    return {
      ...entry,
      blob_offset: s,
      blob_size: e - s,
      original_size: entry.original_size ?? e - s,
    };
  }
  async readStored(path: string) {
    const file = await this.stat(path);
    return file?.type === "file_blob" ? Uint8Array.from(await this.state.stored(file)) : null;
  }
  async readRawBlob(path: string) {
    const file = await this.stat(path);
    return file?.type === "file_blob" ? Uint8Array.from(await this.state.raw(file)) : null;
  }
  private async file(path: string, file: Descriptor, limit = this.maxFileSize) {
    if (this.cache?.path === path) {
      checkedBytes(this.cache.data, limit);
      return this.cache.data.slice();
    }
    const decoded = await this.state.decode(file, limit);
    this.state.active();
    // Decoders return fresh storage. Only plaintext slices can still alias the source.
    const data = file.compressed || this.encrypted ? decoded : Uint8Array.from(decoded);
    if (
      !this.state.source.remote &&
      data.length <= 8 * 1024 * 1024 &&
      (file.stored_sha256 || this.version < 4)
    )
      this.cache = { path, data: data.slice() };
    return data;
  }
  async readFile(path: string, options: ReadOptions = {}): Promise<Uint8Array | null> {
    return this.accept(await this.read(pathOf(path), options, new Set()));
  }
  private async read(
    path: string,
    opts: ReadOptions,
    seen: Set<string>,
    limit = this.maxFileSize,
  ): Promise<Uint8Array | null> {
    for (let hop = 0; hop <= 40; hop++) {
      const node =
        opts.resolveRefs && this.resolvers.resolveMount
          ? await this.locate(path, seen, "file")
          : await this.stat(path);
      if (!node) return null;
      if (Array.isArray(node)) {
        const [child, rest] = node;
        const bound = Math.min(limit, integer(child.maxFileSize ?? limit, "maxFileSize"));
        return this.accept(
          child instanceof Reader
            ? await child.read(rest, opts, seen, bound)
            : checkedBytes(await child.readFile(rest, opts), bound),
        );
      }
      if (node.type === "file_blob") return this.file(path, node, limit);
      if (node.type === "value") return inlineBytes(node.value!, limit);
      if (node.type === "external_ref" && opts.resolveRefs) {
        const data = await this.resolvers.resolveExternal?.(node);
        return checkedBytes(data ?? null, limit);
      }
      if (node.type !== "symlink") return null;
      if (!opts.followSymlink) return inlineBytes(node.target!, limit);
      path = relativePath(path, node.target!, this.version === 4);
    }
    return null;
  }
  async readText(path: string, options?: ReadOptions) {
    const data = await this.readFile(path, options);
    return data === null ? null : new TextDecoder("utf-8", { fatal: true }).decode(data);
  }
  async readRange(path: string, start: number, end: number) {
    integer(start, "start");
    integer(end, "end");
    integer(end - start, "range length", this.state.maxFile);
    const file = await this.stat(path);
    if (file?.type !== "file_blob") return null;
    const [a, b] = file.range!;
    if (!this.encrypted && !file.compressed && (start !== 0 || end !== b - a)) {
      if (end > b - a) throw new RangeError("Range outside file");
      return Uint8Array.from(
        await this.state.source.read(this.blobOffset + a + start, end - start),
      );
    }
    const data = await this.file(pathOf(path), file);
    if (end > data.length) throw new RangeError("Range outside file");
    return data.slice(start, end);
  }
  async verify({ decode = true } = {}) {
    if (this.version < 4 && this.blobOffset + this.blobLength !== this.size)
      throw new IntegrityError("Legacy archive length mismatch");
    this.clearCache();
    return scan(this.state, decode);
  }
}
export const open = Reader.open;
