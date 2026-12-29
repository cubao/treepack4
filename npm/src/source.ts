import {
  FormatError,
  SourceChanged,
  HTTPError,
  integer,
  type HTTPOptions,
  type Source,
  type OpenOptions,
} from "./types.js";

export const MiB = 1 << 20;
export function httpURL(value: string | URL) {
  const url = new URL(value, globalThis.location?.href);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw new TypeError("Expected an HTTP(S) archive URL without credentials");
  url.hash = "";
  return url;
}
export async function responseBytes(response: Response, limit: number, exact?: number) {
  const length = response.headers.get("content-length");
  if (
    length !== null &&
    (!/^\d+$/.test(length) ||
      Number(length) > limit ||
      (exact !== undefined && Number(length) !== exact))
  ) {
    await response.body?.cancel();
    throw new FormatError("Unexpected HTTP body length");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  if (reader) {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > limit) {
          await reader.cancel();
          throw new FormatError("HTTP response exceeds size limit");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  if ((exact !== undefined && size !== exact) || (length !== null && size !== Number(length)))
    throw new FormatError("Truncated HTTP response");
  if (chunks.length === 1) return chunks[0];
  const data = new Uint8Array(size);
  let pos = 0;
  for (const part of chunks) {
    data.set(part, pos);
    pos += part.length;
  }
  return data;
}
export async function request(url: URL, opts: HTTPOptions, range?: string, tag?: string) {
  const headers = new Headers(opts.headers);
  headers.delete("Range");
  headers.delete("If-Match");
  const protectedRequest = !!opts.headers || opts.credentials === "include";
  if (range) headers.set("Range", range);
  if (tag) headers.set("If-Match", tag);
  const fetcher = opts.fetch ?? globalThis.fetch;
  const res = await fetcher(url, {
    headers,
    signal: opts.signal,
    credentials: opts.credentials ?? "omit",
    redirect: protectedRequest ? "error" : "follow",
    referrerPolicy: "no-referrer",
  });
  if (!res.ok) {
    await res.body?.cancel();
    if ([409, 410, 412].includes(res.status))
      throw new SourceChanged("HTTP " + res.status + " · Source or session changed");
    throw new HTTPError(res.status);
  }
  if (res.status === 206 && ![null, "identity"].includes(res.headers.get("content-encoding"))) {
    await res.body?.cancel();
    throw new FormatError("Range response has content encoding");
  }
  return res;
}
function contentRange(response: Response) {
  const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
  if (!m) throw new FormatError("Missing or malformed Content-Range");
  const [start, last, size] = m.slice(1).map((n) => integer(Number(n), "range"));
  if (start > last || last >= size) throw new FormatError("Invalid Content-Range");
  return { start, end: last + 1, size };
}
export async function checkRange(
  response: Response,
  start: number,
  end: number,
  archiveSize?: number,
) {
  try {
    if (response.status !== 206) throw new FormatError("Expected HTTP 206");
    const actual = contentRange(response);
    if (archiveSize !== undefined && archiveSize >= 0 && actual.size !== archiveSize)
      throw new SourceChanged("Archive length changed");
    // Only an archive probe can extend beyond EOF. A live file range is exact.
    const last = archiveSize === -1 ? Math.min(end, actual.size) : end;
    if (actual.start !== start || actual.end !== last)
      throw new FormatError("Wrong response range");
    return actual;
  } catch (error) {
    await response.body?.cancel();
    throw error;
  }
}
type Load = (start: number, length: number) => Uint8Array | Promise<Uint8Array>;
export class Bytes {
  size: number;
  bytesRead = 0;
  readonly remote: boolean;
  private load?: Load;
  private tag: string | null | undefined;
  private whole?: Uint8Array;
  private constructor(
    size: number,
    reader: Load,
    readonly signal?: AbortSignal,
    remote = false,
  ) {
    this.size = size;
    this.load = reader;
    this.remote = remote;
  }
  static from(input: Source, opts: OpenOptions) {
    if (typeof input === "string" || input instanceof URL) {
      const url = httpURL(input);
      const { headers, credentials, fetch, signal, maxFullDownload } = opts;
      const http = { headers, credentials, fetch, signal, maxFullDownload };
      const src: Bytes = new Bytes(
        -1,
        (start, length) => src.http(url, http, start, length),
        signal,
        true,
      );
      return src;
    }
    if (input instanceof ArrayBuffer) input = new Uint8Array(input);
    if (input instanceof Uint8Array) {
      const data = input;
      return new Bytes(data.byteLength, (s, n) => data.subarray(s, s + n), opts.signal);
    }
    if (typeof input === "function")
      return new Bytes(integer(opts.size!, "source size"), input, opts.signal);
    if ("readAt" in input)
      return new Bytes(integer(input.size, "source size"), input.readAt.bind(input), opts.signal);
    const blob = input;
    return new Bytes(
      integer(blob.size),
      (s, n) =>
        blob
          .slice(s, s + n)
          .arrayBuffer()
          .then((b) => new Uint8Array(b)),
      opts.signal,
    );
  }
  private async http(url: URL, opts: HTTPOptions, start: number, n: number) {
    if (this.whole) return this.whole.subarray(start, start + n);
    const tag = this.tag?.startsWith('"') ? this.tag : undefined;
    const response = await request(url, opts, "bytes=" + start + "-" + (start + n - 1), tag);
    const next = response.headers.get("etag");
    if (this.tag !== undefined && next !== this.tag) {
      await response.body?.cancel();
      throw new SourceChanged("ETag changed");
    }
    this.tag = next;
    if (response.status === 200) {
      const limit = integer(opts.maxFullDownload ?? 256 * MiB);
      if (!limit || this.size >= 0) {
        await response.body?.cancel();
        throw new FormatError("Server ignored Range");
      }
      const data = await responseBytes(response, limit);
      this.active();
      this.whole = data;
      this.size = this.whole.length;
      this.bytesRead += this.size;
      return this.whole.subarray(start, start + n);
    }
    const range = await checkRange(response, start, start + n, this.size);
    this.size = range.size;
    return responseBytes(response, n, range.end - start);
  }
  private active() {
    if (!this.load) throw new Error("Archive closed");
    this.signal?.throwIfAborted();
    return this.load;
  }
  async read(start: number, n: number): Promise<Uint8Array> {
    const load = this.active();
    integer(start, "offset");
    integer(n);
    if (this.size >= 0 && (start > this.size || n > this.size - start))
      throw new FormatError("Byte range outside archive");
    if (!n) return new Uint8Array();
    const data = await load(start, n);
    this.active();
    if (!(data instanceof Uint8Array) || data.length !== Math.min(n, this.size - start))
      throw new FormatError("Truncated range");
    if (!this.whole) this.bytesRead += data.length;
    return data;
  }
  close() {
    this.whole = undefined;
    this.load = undefined;
  }
}
