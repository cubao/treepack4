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
  private mount(entry: Descriptor, seen: Set<string>): Promise<Tree | null> {
    const key = JSON.stringify([entry.backend, entry.ref]);
    if (seen.has(key) || seen.size >= 40) throw new FormatError("Cyclic or deeply nested mount");
    seen.add(key);
    const prior = this.mounts.get(key);
    if (prior) return prior;
    const task = Promise.resolve(this.resolvers.resolveMount?.(entry) ?? null).catch((e) => {
      this.mounts.delete(key);
      throw e;
    });
    this.mounts.set(key, task);
    return task;
  }
  // Look up the longest local name first. Only a missing path or a mount
  // needs the extra prefix lookups, even when reference resolution is on.
  private async location(
    path: string,
    seen: Set<string>,
  ): Promise<{ tree: Tree; key: string; entry: Descriptor | null }> {
    let tree: Tree = this,
      key = pathOf(path);
    outer: for (;;) {
      const entry = await tree.stat(key);
      if (
        tree instanceof Reader &&
        tree.resolvers.resolveMount &&
        (!entry || entry.type === "treepack_ref")
      ) {
        const parts = key.split("/");
        for (let i = entry ? parts.length : 1; i <= parts.length; i++) {
          const parent = i === parts.length ? entry : await tree.stat(parts.slice(0, i).join("/"));
          if (parent?.type !== "treepack_ref") continue;
          const child = await tree.mount(parent, seen);
          if (!child) throw new FormatError("Unresolved archive mount");
          tree = child;
          key = parts.slice(i).join("/");
          continue outer;
        }
      }
      return { tree, key, entry };
    }
  }
  async stat(path: string, opts: BrowseOptions = {}): Promise<Descriptor | null> {
    if (!opts.resolveRefs || !this.resolvers.resolveMount) return this.state.query("stat", path);
    return (await this.location(path, new Set())).entry;
  }
  async listDir(path = "", opts: BrowseOptions = {}): Promise<Entry[]> {
    if (!opts.resolveRefs || !this.resolvers.resolveMount) return this.state.query("list", path);
    const { tree, key } = await this.location(path, new Set());
    const items = await tree.listDir(key);
    if (tree instanceof Reader && tree.resolvers.resolveMount) {
      for (const item of items) if (item.type === "treepack_ref") item.type = "dir";
    }
    return items;
  }
  async walk(path = "", opts: BrowseOptions = {}): Promise<Entry[]> {
    if (!opts.resolveRefs || !this.resolvers.resolveMount) return this.state.query("walk", path);
    const out: Entry[] = [];
    const visit = async (tree: Tree, base: string, prefix: string, seen: Set<string>) => {
      for (const item of await tree.walk(base)) {
        const name = prefix + item.name;
        if (
          item.type !== "treepack_ref" ||
          !(tree instanceof Reader && tree.resolvers.resolveMount)
        ) {
          out.push({ name, type: item.type });
          continue;
        }
        const next = new Set(seen);
        const entry = await tree.stat(base ? base + "/" + item.name : item.name);
        const child = entry && (await tree.mount(entry, next));
        if (!child) throw new FormatError("Unresolved archive mount");
        out.push({ name, type: "dir" });
        await visit(child, "", name + "/", next);
      }
    };
    const seen = new Set<string>();
    const { tree, key } = await this.location(path, seen);
    await visit(tree, key, "", seen);
    return out;
  }
  async files(opts: BrowseOptions = {}) {
    if (!opts.resolveRefs || !this.resolvers.resolveMount) return this.state.query("files");
    return (await this.walk("", opts)).filter((e) => listed(e.type)).map((e) => e.name);
  }
  async resolveTree(opts: BrowseOptions = {}): Promise<Metadata> {
    const expand = async (tree: Tree, seen: Set<string>): Promise<Metadata> => {
      if (!(tree instanceof Reader)) {
        const root: Metadata = Object.create(null);
        for (const { name, type } of await tree.walk()) {
          let parent = root;
          const parts = name.split("/");
          for (const p of parts.slice(0, -1)) parent = parent[p] as Metadata;
          parent[parts.at(-1)!] = directory(type) ? Object.create(null) : await tree.stat(name);
        }
        return root;
      }
      const root = await tree.state.query("tree");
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
          const child = await tree.mount(item, next);
          if (!child) throw new FormatError("Unresolved archive mount");
          dir[name] = await expand(child, next);
        }
      }
      return root;
    };
    return expand(this, new Set());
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
  private async file(path: string, file: Descriptor) {
    if (this.cache?.path === path) return this.cache.data.slice();
    const decoded = await this.state.decode(file);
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
    return this.read(pathOf(path), options, new Set());
  }
  private async read(
    path: string,
    opts: ReadOptions,
    seen: Set<string>,
  ): Promise<Uint8Array | null> {
    for (let hop = 0; hop <= 40; hop++) {
      const node = await this.stat(path);
      if (!node) {
        if (!opts.resolveRefs || !this.resolvers.resolveMount) return null;
        const parts = path.split("/");
        for (let i = 1; i < parts.length; i++) {
          const parent = await this.stat(parts.slice(0, i).join("/"));
          if (parent?.type !== "treepack_ref") continue;
          const child = await this.mount(parent, seen);
          if (!child) return null;
          const rest = parts.slice(i).join("/");
          return child instanceof Reader
            ? child.read(rest, opts, seen)
            : child.readFile(rest, opts);
        }
        return null;
      }
      if (node.type === "file_blob") return this.file(path, node);
      if (node.type === "value") return utf8(node.value!);
      if (node.type === "external_ref" && opts.resolveRefs) {
        const data = await this.resolvers.resolveExternal?.(node);
        if (data && data.length > this.state.maxFile)
          throw new FormatError("External file exceeds size limit");
        return data ?? null;
      }
      if (node.type !== "symlink") return null;
      if (!opts.followSymlink) return utf8(node.target!);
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
