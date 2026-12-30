export type EntryType =
  "dir" | "dir_index_ref" | "file_blob" | "symlink" | "value" | "external_ref" | "treepack_ref";
export interface Entry {
  name: string;
  type: EntryType;
}
export type Metadata = Record<string, unknown>;
export interface Descriptor extends Metadata {
  type: EntryType;
  range?: [number, number];
  original_size?: number;
  compressed?: boolean;
  stored_sha256?: string;
  target?: string;
  value?: string;
  backend?: string;
  ref?: string;
}
export type KeyDerivation = "argon2id" | "pbkdf2";
export type ReadAt = (offset: number, length: number) => Uint8Array | Promise<Uint8Array>;
export type Source =
  string | URL | File | Blob | ArrayBuffer | Uint8Array | ReadAt | { size: number; readAt: ReadAt };
export interface HTTPOptions {
  headers?: HeadersInit;
  credentials?: RequestCredentials;
  signal?: AbortSignal;
  fetch?: typeof fetch;
  /** Upper bound on a server ignoring Range. Zero disables whole-file fallback. */
  maxFullDownload?: number;
}
export interface OpenOptions extends HTTPOptions {
  passcode?: string;
  size?: number;
  maxFileSize?: number;
  maxIndexSize?: number;
  /** Maximum memory requested by Argon2id in KiB. */
  maxKdfMemory?: number;
  resolveMount?: (entry: Descriptor) => Tree | null | Promise<Tree | null>;
  resolveExternal?: (entry: Descriptor) => Uint8Array | null | Promise<Uint8Array | null>;
}
export interface BrowseOptions {
  resolveRefs?: boolean;
}
export interface ReadOptions extends BrowseOptions {
  followSymlink?: boolean;
}
export interface Tree {
  readonly version: number | "live";
  readonly size: number | null;
  /** Per-read byte limit, when supplied by the implementation. */
  readonly maxFileSize?: number;
  readonly meta: Metadata;
  readonly encrypted: boolean;
  readonly isWork: boolean;
  readonly generation: number | null;
  readonly bytesRead: number;
  stat(path: string, options?: BrowseOptions): Promise<Descriptor | null>;
  listDir(path?: string, options?: BrowseOptions): Promise<Entry[]>;
  walk(path?: string, options?: BrowseOptions): Promise<Entry[]>;
  files(options?: BrowseOptions): Promise<string[]>;
  readFile(path: string, options?: ReadOptions): Promise<Uint8Array | null>;
  readRange(path: string, start: number, end: number): Promise<Uint8Array | null>;
  close(): void;
}
export class FormatError extends Error {
  override name = "FormatError";
}
export class IntegrityError extends FormatError {
  override name = "IntegrityError";
}
export class PasscodeError extends Error {
  override name = "PasscodeError";
}
export class SourceChanged extends Error {
  override name = "SourceChanged";
}
export class HTTPError extends Error {
  override name = "HTTPError";
  constructor(public readonly status: number) {
    super("HTTP " + status);
  }
}
export function directory(type?: EntryType) {
  return type === "dir" || type === "dir_index_ref";
}
export function listed(type: EntryType) {
  return type === "file_blob" || type === "symlink" || type === "external_ref";
}
export function integer(n: number, name = "length", max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(n) || n < 0 || n > max) throw new FormatError("Invalid " + name);
  return n;
}
export function utf8(text: string) {
  return new TextEncoder().encode(text);
}
export function join(parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, bytes) => n + bytes.length, 0));
  let pos = 0;
  for (const bytes of parts) {
    out.set(bytes, pos);
    pos += bytes.length;
  }
  return out;
}
export function pathOf(input: string) {
  if (typeof input !== "string" || input.includes("\0") || /[\uD800-\uDFFF]/u.test(input))
    throw new TypeError("Invalid path");
  return input.split("/").filter(Boolean).join("/");
}
export function relativePath(path: string, target: string, absolute = true) {
  const parts = absolute && target.startsWith("/") ? [] : pathOf(path).split("/").slice(0, -1);
  for (const segment of target.split("/")) {
    if (segment === "..") parts.pop();
    else if (segment && segment !== ".") parts.push(segment);
  }
  return parts.join("/");
}
