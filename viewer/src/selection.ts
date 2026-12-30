import { directory, type Descriptor, type Tree } from "@cubao/treepack4";
import { type BytePages, pageSize } from "./bytes.js";
import { type Panel } from "./paths.js";
import { tabs } from "./preview.js";

interface PartialFile extends BytePages {
  limit: number;
}

/** One selection owns either the full file, one byte page or metadata alone. */
export class FileSelection {
  info: Descriptor | null = null;
  private content: Uint8Array | PartialFile | null = null;
  private pending?: Promise<Uint8Array>;
  constructor(readonly path = "") {}
  get data() {
    return this.content instanceof Uint8Array ? this.content : null;
  }
  get pages() {
    return this.content instanceof Uint8Array ? null : this.content;
  }
  get tabs(): [Panel, string][] {
    if (this.data) return tabs(this.path, this.data);
    if (this.pages)
      return [
        ["source", "Bytes"],
        ["properties", "Properties"],
      ];
    return [["properties", "Properties"]];
  }
  get canLoad() {
    return this.pages ? this.pages.length <= this.pages.limit : !!this.data;
  }
  async load(
    tree: Tree,
    info: Descriptor,
    active: () => boolean,
    autoLoadLimit = 32 * 1024 * 1024,
  ) {
    this.info = info;
    if (directory(info.type) || info.type === "treepack_ref" || info.type === "symlink") return;
    if (info.type === "file_blob" && !info.compressed && !tree.encrypted && tree.readRange) {
      const limit = tree.maxFileSize ?? Infinity;
      // Legacy original_size can be absent or approximate. Only the stored
      // span gives the exact length of an uncompressed, unencrypted blob.
      const live = tree.version === "live";
      const length = live ? info.original_size : info.range && info.range[1] - info.range[0];
      if (
        length &&
        Number.isSafeInteger(length) &&
        length > Math.min(autoLoadLimit, limit) &&
        limit > 0 &&
        (live || (await tree.stat(this.path))?.type === "file_blob")
      ) {
        // readRange only addresses direct members. A mounted archive may
        // have its own cipher and limit, so use readFile for mounts.
        this.content = {
          length,
          limit,
          pageSize: Math.min(pageSize, limit),
          read: (start, end) => tree.readRange(this.path, start, end),
        };
        return;
      }
    }
    if (active()) this.content = await tree.readFile(this.path, { resolveRefs: true });
  }
  full(tree: Tree) {
    const pages = this.pages;
    if (!pages || !this.canLoad) throw new Error("Cannot load this file in full.");
    return (this.pending ??= tree
      .readFile(this.path)
      .then((data) => {
        if (!data || data.length !== pages.length) throw new Error("Incomplete file.");
        return data;
      })
      .finally(() => {
        this.pending = undefined;
      }));
  }
  show(data: Uint8Array) {
    this.content = data;
  }
}
