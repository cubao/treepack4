import { Bytes, MiB } from "./source.js";
import {
  native,
  check,
  decompress,
  type Operations,
  type Footer,
  type NativeIndex,
  type PageRef,
} from "./native.js";
import {
  FILE,
  PAGE,
  LEGACY_BLOB,
  LEGACY_META,
  Seal,
  rootAAD,
  verifyDigest,
  hex,
} from "./crypto.js";
import {
  FormatError,
  PasscodeError,
  IntegrityError,
  join,
  integer,
  pathOf,
  type Source,
  type OpenOptions,
  type Descriptor,
  type Metadata,
} from "./types.js";

const HEAD = 80,
  FOOT = 128,
  TAIL = 8192 + FOOT;
export const INDEX_LIMIT = 128 * MiB;
export const fileLimit = (opts: OpenOptions) =>
  integer(opts.maxFileSize ?? 512 * MiB, "maxFileSize", 0x7fffffff);

export class Snapshot {
  private closed = false;
  private inflight = new Map<string, Promise<void>>();
  private constructor(
    readonly source: Bytes,
    readonly index: NativeIndex,
    readonly seal: Seal,
    readonly head: Uint8Array,
    readonly version: number,
    readonly work: boolean,
    readonly footer: Footer | null,
    readonly base: number,
    readonly meta: Metadata,
    readonly blobLength: number,
    readonly pagesStart: number,
    readonly maxIndex: number,
    readonly maxFile: number,
  ) {}
  static async open(input: Source, opts: OpenOptions) {
    const source = Bytes.from(input, opts);
    const mod = await native();
    const maxIndex = integer(opts.maxIndexSize ?? INDEX_LIMIT, "maxIndexSize", 0x7fffffff);
    const maxFile = fileLimit(opts);
    const index = new mod.Archive();
    let seal: Seal | undefined;
    try {
      const first = await source.read(0, source.remote ? HEAD : Math.min(source.size, HEAD));
      const h = check(mod.header(first));
      if (h.encrypted && opts.passcode === undefined)
        throw new PasscodeError("This archive needs a passcode");
      const enc = h.encrypted
        ? h.version === 4
          ? h.enc
          : first.subarray(32, 72)
        : new Uint8Array();
      let base = 0,
        limit = 0,
        footer: Footer | null = null;
      let packed: Uint8Array, aad: Uint8Array;
      if (h.version === 4) {
        if (source.size <= HEAD + FOOT) throw new FormatError("Truncated v4 archive");
        const tailSize = Math.min(source.size - HEAD, source.remote ? TAIL : FOOT);
        const tail = await source.read(source.size - tailSize, tailSize);
        const end = tail.subarray(-FOOT);
        footer = check(mod.footer(end, h.id, source.size, h.work));
        limit = integer(footer.start, "root offset");
        integer(footer.size, "root size", maxIndex);
        integer(footer.generation, "generation");
        integer(footer.previous, "previous commit");
        verifyDigest(join([first, end.subarray(0, 96)]), footer.commit);
        const gap = Math.max(0, source.size - tailSize - limit);
        const body = tail.subarray(Math.max(0, limit - source.size + tailSize), tailSize - FOOT);
        packed = gap ? join([await source.read(limit, gap), body]) : body;
        verifyDigest(packed, footer.digest);
        aad = rootAAD(first, footer.generation, footer.previous, limit);
      } else {
        integer(h.size, "root size", maxIndex);
        base = h.start + h.size;
        if (base > source.size) throw new FormatError("Truncated metadata");
        const prefix = first.subarray(h.start, base);
        packed = join([prefix, await source.read(h.start + prefix.length, h.size - prefix.length)]);
        aad = LEGACY_META;
      }
      seal = await Seal.open(enc, opts.passcode, opts.maxKdfMemory);
      const raw = decompress(seal.unseal(packed, aad), maxIndex);
      const record = check(index.load(raw, h.version, limit, h.encrypted));
      return new Snapshot(
        source,
        index,
        seal,
        first,
        h.version,
        h.work,
        footer,
        base,
        record.meta,
        footer ? source.size : record.blobLength,
        record.pagesStart,
        maxIndex,
        maxFile,
      );
    } catch (e) {
      index.delete();
      source.close();
      seal?.dispose();
      throw e;
    }
  }
  active() {
    if (this.closed) throw new Error("Archive closed");
    this.source.signal?.throwIfAborted();
  }
  get commit() {
    return this.footer ? hex(this.footer.commit) : null;
  }
  close() {
    if (!this.closed) {
      this.closed = true;
      this.index.delete();
      this.source.close();
      this.seal.dispose();
    }
  }
  clear() {
    this.active();
    if (this.inflight.size) throw new Error("Cannot clear a busy index");
    this.index.clear();
  }

  private async page(ref: PageRef, windows: PageWindows) {
    const { start, end, digest } = ref;
    integer(end - start, "directory page length", this.maxIndex);
    const key = start + "-" + end + "-" + digest;
    const prior = this.inflight.get(key);
    if (prior) return prior;
    const load = async () => {
      const stored = await windows.read(ref);
      this.active();
      verifyDigest(stored, digest);
      const raw = decompress(
        this.seal.unseal(stored, this.footer ? PAGE : LEGACY_BLOB),
        this.maxIndex,
      );
      check(this.index.supply(start, end, digest, raw));
    };
    const task = load();
    this.inflight.set(key, task);
    try {
      await task;
    } finally {
      this.inflight.delete(key);
    }
  }
  async query<K extends keyof Operations>(op: K, path = ""): Promise<Operations[K]> {
    let windows: PageWindows | undefined;
    const key = pathOf(path);
    for (let pass = 0; pass <= 514; pass++) {
      this.active();
      const result = check(this.index.query(op, key));
      if ("value" in result) return result.value;
      const pages = result.pages;
      windows ??= new PageWindows(this, op !== "stat" && op !== "locate" && op !== "list");
      for (let i = 0; i < pages.length; i += 6) {
        await Promise.all(pages.slice(i, i + 6).map((ref) => this.page(ref, windows!)));
      }
    }
    throw new FormatError("Too many nested pages");
  }
  async stored(file: Descriptor, limit = this.maxFile) {
    this.active();
    const [start, end] = file.range!;
    const n = integer(end - start, "stored size", limit + 8 * MiB);
    const bytes = await this.source.read(this.base + start, n);
    this.active();
    verifyDigest(bytes, file.stored_sha256);
    return bytes;
  }
  async raw(file: Descriptor, limit = this.maxFile) {
    const data = await this.stored(file, limit);
    return this.seal.unseal(data, this.footer ? FILE : LEGACY_BLOB);
  }
  async decode(file: Descriptor, limit = this.maxFile) {
    if (file.original_size !== undefined) integer(file.original_size, "file size", limit);
    if (!file.compressed && !this.seal.kdf)
      integer(file.range![1] - file.range![0], "file size", limit);
    const raw = await this.raw(file, limit);
    const data = file.compressed ? decompress(raw, limit) : raw;
    if (data.length > limit || (this.footer && data.length !== file.original_size))
      throw new IntegrityError("Wrong decoded size");
    return data;
  }
}

/** A single traversal can share the same physical read among many page checks.
 * Keep a bounded set of recent windows, including frequently used routing pages. */
class PageWindows {
  private readonly recent = new Map<number, { stop: number; data: Promise<Uint8Array> }>();
  constructor(
    private readonly state: Snapshot,
    private readonly scan: boolean,
  ) {}

  private window(first: number, stop: number) {
    let hit = this.recent.get(first);
    if (hit) this.recent.delete(first);
    if (hit?.stop !== stop) {
      if (this.recent.size >= 8) this.recent.delete(this.recent.keys().next().value!);
      hit = { stop, data: this.state.source.read(this.state.base + first, stop - first) };
    }
    this.recent.set(first, hit);
    return hit.data;
  }

  async read({ start, end, first, stop }: PageRef) {
    const { footer, pagesStart, source, base } = this.state;
    const n = end - start;
    if (this.scan && footer && start >= pagesStart && end <= footer.start && n <= MiB) {
      const pos = pagesStart + Math.floor((start - pagesStart) / MiB) * MiB;
      const part = (await this.window(pos, Math.min(pos + MiB, footer.start))).subarray(
        start - pos,
        end - pos,
      );
      if (part.length === n) return part;
      const next = await this.window(pos + MiB, Math.min(pos + 2 * MiB, footer.start));
      return join([part, next.subarray(0, n - part.length)]);
    }
    // For older commits and shallow listings use only the adjacent page
    // extents identified by the native index. Never bridge an unseen gap.
    if (first !== undefined && stop !== undefined)
      return (await this.window(first, stop)).subarray(start - first, end - first);
    return source.read(base + start, n);
  }
}
