import create from "./treepack4.mjs";
import { FormatError, type Descriptor, type Entry, type Metadata } from "./types.js";

export interface ModuleOptions {
  wasmBinary?: Uint8Array;
  locateFile?: (name: string, prefix: string) => string;
}
interface Header {
  version: number;
  work: boolean;
  encrypted: boolean;
  id: Uint8Array;
  enc: Uint8Array;
  start: number;
  size: number;
}
export interface Footer {
  generation: number;
  previous: number;
  start: number;
  size: number;
  digest: Uint8Array;
  commit: Uint8Array;
}
interface RecordInfo {
  meta: Metadata;
  blobLength: number;
  pagesStart: number;
}
export interface PageRef {
  start: number;
  end: number;
  digest: string;
  first?: number;
  stop?: number;
}
export interface Operations {
  stat: Descriptor | null;
  // Only allocate a pair when a suffix crosses a mount.
  locate: Descriptor | null | [mount: Descriptor, remainder: string];
  list: Entry[];
  walk: Entry[];
  files: string[];
  entries: (Entry & { entry: Descriptor })[];
  tree: Metadata;
  blocks: { fields: Float64Array; hashes: Uint8Array };
}
type Outcome<T> = T | Error;
export interface NativeIndex {
  load(bytes: Uint8Array, version: number, limit: number, encrypted: boolean): Outcome<RecordInfo>;
  query<K extends keyof Operations>(
    operation: K,
    path: string,
  ): Outcome<{ pages: PageRef[] } | { value: Operations[K] }>;
  supply(start: number, end: number, digest: string, data: Uint8Array): Outcome<void>;
  editLoader(read: (start: number, end: number, sha: string) => Uint8Array | null): void;
  repack(
    target: NativeIndex,
    digest: (start: number, end: number) => string | undefined,
    missing: (start: number, end: number) => number | undefined,
  ): Outcome<number>;
  change(op: string, path: string, data: Uint8Array | string): Outcome<void>;
  encode(
    store: (data: Uint8Array) => [number, number, string] | null,
    target: number,
    start: number,
  ): Outcome<Uint8Array>;
  clear(): void;
  delete(): void;
}
export interface Native {
  Archive: new () => NativeIndex;
  Codec: new () => {
    compress(bytes: Uint8Array, level: number): Outcome<Uint8Array>;
    decompress(bytes: Uint8Array, limit: number): Outcome<Uint8Array>;
    frameSize(prefix: Uint8Array): Outcome<number | null>;
  };
  header(raw: Uint8Array): Outcome<Header>;
  footer(raw: Uint8Array, id: Uint8Array, length: number, work: boolean): Outcome<Footer>;
  makeHeader(id: Uint8Array, enc: Uint8Array, work: boolean): Outcome<Uint8Array>;
  footerPrefix(
    generation: number,
    previous: number,
    start: number,
    length: number,
    id: Uint8Array,
    digest: Uint8Array,
  ): Outcome<Uint8Array>;
}
export function check<T>(value: Outcome<T>): T {
  if (value instanceof Error) throw new FormatError(value.message);
  return value;
}
let loading: Promise<Native> | undefined;
let codec: InstanceType<Native["Codec"]>;
export async function native(options?: ModuleOptions) {
  if (!loading)
    loading = create(options)
      .then((mod) => {
        codec = new mod.Codec();
        return mod;
      })
      .catch((err) => {
        loading = undefined;
        throw err;
      });
  return loading;
}
export const compress = (data: Uint8Array, level = 3) => check(codec.compress(data, level));
export const decompress = (data: Uint8Array, limit: number) => check(codec.decompress(data, limit));
export const frameSize = (data: Uint8Array) => check(codec.frameSize(data.subarray(0, 18)));
