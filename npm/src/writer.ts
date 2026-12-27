import { scan, originalSize } from "./scan.js";
import { encode } from "@msgpack/msgpack";
import { native, check, compress, decompress, type Native, type NativeIndex } from "./native.js";
import { INDEX_LIMIT, Snapshot } from "./archive.js";
import { Seal, digest, checksum, verifyDigest, PAGE, FILE, random, rootAAD } from "./crypto.js";
import {
  SourceChanged,
  integer,
  utf8,
  join,
  directory,
  pathOf,
  type Source,
  type Descriptor,
  type KeyDerivation,
  type Metadata,
  type OpenOptions,
} from "./types.js";

export interface EncodeOptions {
  pageSize?: number;
  level?: number;
}
export interface CreateOptions extends EncodeOptions {
  meta?: Metadata;
  passcode?: string;
  kdf?: KeyDerivation;
  work?: boolean;
}
export interface PutOptions {
  compress?: boolean;
  attributes?: Metadata;
}
export interface EditOptions extends OpenOptions, EncodeOptions {
  expectedCommit?: string;
}
export interface SquashOptions extends OpenOptions, EncodeOptions {
  work?: boolean;
}

function editPath(path: string) {
  const key = pathOf(path);
  if (!key || key.split("/").some((p) => p === "." || p === ".."))
    throw new TypeError("Invalid edit path");
  return key;
}
function packed(input: unknown) {
  // Preserve 64-bit integer fields even when they exceed u32.
  function canonical(value: unknown, depth = 0): unknown {
    if (depth > 256) throw new TypeError("Nested or cyclic metadata");
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean" ||
      value instanceof Uint8Array
    )
      return value;
    if (typeof value === "bigint") {
      if (value < -(1n << 63n) || value >= 1n << 64n) throw new TypeError("Integer out of range");
      return value;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      if (!Number.isInteger(value)) return value;
      if (!Number.isSafeInteger(value)) throw new TypeError("Use bigint for large integers");
      return value > 0xffffffff || value < -2147483648 ? BigInt(value) : value;
    }
    if (Array.isArray(value)) return value.map((x) => canonical(x, depth + 1));
    if (
      value &&
      typeof value === "object" &&
      [Object.prototype, null].includes(Object.getPrototypeOf(value))
    ) {
      const pairs = Object.entries(value).map(([k, v]) => [k, canonical(v, depth + 1)]);
      return Object.fromEntries(pairs);
    }
    throw new TypeError("Expected MessagePack-compatible metadata");
  }
  return encode(canonical(input), { useBigInt64: true, maxDepth: 260 });
}

function options(opts: EncodeOptions) {
  const level = opts.level ?? 3,
    pageSize = opts.pageSize ?? 8192;
  if (!Number.isInteger(level) || level < -131072 || level > 22)
    throw new RangeError("Invalid zstd level");
  if (!Number.isInteger(pageSize) || pageSize < 512 || pageSize > 16 << 20)
    throw new RangeError("Invalid directory page budget");
  return { level, pageSize };
}

export class Writer {
  private chunks: Uint8Array[] = [];
  private closed = false;
  private pageError?: unknown;
  private position = 0;
  private readonly index: NativeIndex;
  private readonly header: Uint8Array;
  private readonly previous: number;
  private readonly generation: number;
  private readonly level: number;
  private readonly pageSize: number;
  private constructor(
    private readonly module: Native,
    private readonly seal: Seal,
    opts: EncodeOptions & { work?: boolean },
    private readonly base?: { state: Snapshot; prefix: Uint8Array },
  ) {
    const { level, pageSize } = options(opts);
    this.level = level;
    this.pageSize = pageSize;
    if (base) {
      this.index = base.state.index;
      this.header = base.state.head;
      this.position = base.prefix.length;
      this.previous = this.position - 128;
      this.generation = base.state.footer!.generation + 1;
      this.index.editLoader((start, end, sha) => {
        try {
          integer(end - start, "directory page length", base.state.maxIndex);
          const block = base.prefix.subarray(start, end);
          verifyDigest(block, sha);
          return decompress(seal.unseal(block, PAGE), base.state.maxIndex);
        } catch (e) {
          this.pageError = e;
          return null;
        }
      });
    } else {
      this.header = check(module.makeHeader(random(16), seal.info, !!opts.work));
      this.previous = 0;
      this.generation = 1;
      this.index = new module.Archive();
      check(this.index.load(new Uint8Array(), 0, 0, !!seal.kdf));
      this.append(this.header);
    }
  }
  static async create(opts: CreateOptions = {}) {
    options(opts);
    const w = new Writer(await native(), await Seal.create(opts.passcode, opts.kdf), opts);
    try {
      if (opts.meta !== undefined) w.setMeta(opts.meta);
      return w;
    } catch (e) {
      w.close();
      throw e;
    }
  }
  static async edit(input: Uint8Array | ArrayBuffer, opts: EditOptions = {}) {
    const prefix =
      input instanceof ArrayBuffer ? new Uint8Array(input.slice(0)) : Uint8Array.from(input);
    const state = await Snapshot.open(prefix, opts);
    try {
      if (!state.work || state.version !== 4)
        throw new TypeError("Only v4 working files accept appends");
      if (opts.expectedCommit !== undefined && opts.expectedCommit !== state.commit)
        throw new SourceChanged("Stale base commit");
      return new Writer(await native(), state.seal, opts, { state, prefix });
    } catch (e) {
      state.close();
      throw e;
    }
  }
  static async squash(input: Source, opts: SquashOptions = {}) {
    const state = await Snapshot.open(input, opts);
    let out: Writer | undefined;
    try {
      const legacyEncryption = state.version === 3 && state.seal.kdf;
      const seal = legacyEncryption
        ? await Seal.create(opts.passcode, legacyEncryption)
        : state.seal;
      out = new Writer(await native(), seal, opts);
      out.setMeta(state.meta);
      if (opts.level === undefined && !legacyEncryption) {
        const target = out;
        await scan(state, false, { index: target.index, append: (data) => target.append(data) });
      } else {
        for (const { entry, name, type } of await state.query("entries")) {
          if (directory(type)) {
            out.mkdir(name);
            continue;
          }
          if (type !== "file_blob") {
            out.change("put", name, packed(entry));
            continue;
          }
          const {
            range: _,
            compressed,
            original_size,
            stored_sha256: _sha,
            type: _type,
            ...attributes
          } = entry;
          if (opts.level !== undefined) {
            out.put(name, await state.decode(entry), { attributes, compress: true });
            continue;
          }
          // v3 uses a different associated-data label. Preserve its compressed
          // frame while resealing the envelope with the new v4 document key.
          const raw = await state.raw(entry);
          const length = original_size ?? originalSize(raw, !!compressed, state.maxFile);
          out.store(name, seal.seal(raw, FILE), !!compressed, length, attributes);
        }
      }
      return out.finish();
    } finally {
      out?.close();
      state.close();
    }
  }
  private active() {
    if (this.closed) throw new Error("Writer closed");
  }
  private append(data: Uint8Array) {
    this.position = integer(this.position + data.length);
    this.chunks.push(data);
  }
  private change(op: string, path: string, data: string | Uint8Array = "") {
    this.active();
    this.pageError = undefined;
    const result = this.index.change(op, op === "meta" ? "" : editPath(path), data);
    if (this.pageError) throw this.pageError;
    check(result);
    return this;
  }
  private store(
    path: string,
    data: Uint8Array,
    compressed: boolean,
    original: number,
    attributes: Metadata = {},
  ): Descriptor {
    const start = this.position;
    if (!attributes || typeof attributes !== "object" || Array.isArray(attributes))
      throw new TypeError("Invalid attributes");
    for (const key of ["type", "range", "compressed", "original_size", "stored_sha256"]) {
      if (Object.hasOwn(attributes, key)) throw new TypeError("Reserved attribute " + key);
    }
    const item: Descriptor = {
      ...attributes,
      type: "file_blob",
      range: [start, start + data.length],
      compressed,
      original_size: integer(original),
      stored_sha256: checksum(data),
    };
    this.change("put", path, packed(item));
    this.append(data);
    return item;
  }
  put(path: string, content: Uint8Array | string, options: PutOptions = {}) {
    this.active();
    const raw = typeof content === "string" ? utf8(content) : Uint8Array.from(content);
    let payload: Uint8Array = raw,
      compressed = false;
    if (options.compress ?? raw.length >= 64) {
      const frame = compress(raw, this.level);
      if (options.compress || frame.length < raw.length) {
        payload = frame;
        compressed = true;
      }
    }
    this.store(path, this.seal.seal(payload, FILE), compressed, raw.length, options.attributes);
    return this;
  }
  putStored(
    path: string,
    stored: Uint8Array,
    options: { compressed: boolean; originalSize: number; attributes?: Metadata },
  ) {
    this.active();
    this.store(
      path,
      Uint8Array.from(stored),
      options.compressed,
      options.originalSize,
      options.attributes,
    );
    return this;
  }
  mkdir(path: string) {
    return this.change("mkdir", path);
  }
  setMeta(meta: Metadata) {
    return this.change("meta", "", packed(meta));
  }
  value(path: string, value: string) {
    return this.change("put", path, packed({ type: "value", value }));
  }
  symlink(path: string, target: string) {
    return this.change("put", path, packed({ type: "symlink", target }));
  }
  mount(path: string, ref: string, backend: string) {
    return this.change("put", path, packed({ type: "treepack_ref", ref, backend }));
  }
  external(path: string, ref: string, backend: string, originalSize: number) {
    return this.change(
      "put",
      path,
      packed({ type: "external_ref", ref, backend, original_size: integer(originalSize) }),
    );
  }
  move(from: string, to: string) {
    return this.change("move", from, editPath(to));
  }
  remove(path: string, opts: { recursive?: boolean } = {}) {
    return this.change(opts.recursive ? "removeTree" : "remove", path);
  }
  private metadata(raw: Uint8Array, aad: Uint8Array) {
    integer(raw.length, "metadata size", INDEX_LIMIT);
    const data = this.seal.seal(compress(raw), aad);
    integer(data.length, "stored metadata size", INDEX_LIMIT);
    return data;
  }
  /** Return a new archive, or just the suffix of a successful edit. */
  finish({ suffixOnly = false } = {}) {
    this.active();
    if (suffixOnly && !this.base) throw new TypeError("Only edits have an append suffix");
    try {
      let problem: unknown;
      const result = this.index.encode(
        (raw) => {
          try {
            const data = this.metadata(raw, PAGE);
            const start = this.position;
            this.append(data);
            return [start, this.position, checksum(data)];
          } catch (err) {
            problem = err;
            return null;
          }
        },
        this.pageSize,
        this.position,
      );
      if (problem) throw problem;
      const offset = this.position;
      const root = this.metadata(
        check(result),
        rootAAD(this.header, this.generation, this.previous, offset),
      );
      this.append(root);
      const footer = check(
        this.module.footerPrefix(
          this.generation,
          this.previous,
          offset,
          root.length,
          this.header.subarray(24, 40),
          digest(root),
        ),
      );
      this.append(footer);
      this.append(digest(join([this.header, footer])));
      if (this.base && !suffixOnly) this.chunks.unshift(this.base.prefix);
      return join(this.chunks);
    } finally {
      this.close();
    }
  }
  close() {
    if (!this.closed) {
      this.closed = true;
      this.chunks = [];
      if (this.base) this.base.state.close();
      else {
        this.index.delete();
        this.seal.dispose();
      }
    }
  }
}
export const create = Writer.create,
  edit = Writer.edit,
  squash = Writer.squash;
