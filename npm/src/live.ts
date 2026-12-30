import {
  HTTPError,
  FormatError,
  SourceChanged,
  integer,
  listed,
  pathOf,
  type Tree,
  type EntryType,
  type Entry,
  type Descriptor,
  type HTTPOptions,
  type OpenOptions,
} from "./types.js";
import { fileLimit } from "./archive.js";
import { request, responseBytes, httpURL, checkRange, MiB } from "./source.js";

const metadataLimit = 32 * MiB;
const json = (data: Uint8Array) =>
  JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
async function complete(response: Response, limit: number) {
  if (response.status !== 200 || response.headers.has("content-range")) {
    await response.body?.cancel();
    throw new FormatError("Expected a complete live response");
  }
  return responseBytes(response, limit);
}
const allowed = new Set<EntryType>(["file_blob", "dir", "symlink"]);
export class LiveReader implements Tree {
  readonly version = "live" as const;
  readonly size = null;
  readonly generation = null;
  readonly meta = {};
  readonly encrypted = false;
  readonly isWork = false;
  private closed = false;
  private constructor(
    private readonly session: URL,
    private readonly opts: HTTPOptions,
    public bytesRead: number,
    readonly maxFileSize: number,
  ) {}
  static async open(address: string | URL, opts: OpenOptions = {}) {
    const limit = fileLimit(opts);
    const root = httpURL(address);
    root.pathname = root.pathname.replace(/\/+$/, "");
    const data = await complete(await request(root, opts), metadataLimit);
    const info = json(data);
    if (
      info?.version !== 1 ||
      typeof info.session !== "string" ||
      !/^[a-z0-9_-]+$/i.test(info.session)
    )
      throw new FormatError("Invalid live session");
    root.pathname = root.pathname.replace(/\/$/, "") + "/" + info.session + "/";
    // Preserve the original encoding of gateway query parameters.
    root.search = root.search
      .slice(1)
      .split("&")
      .filter((field) => field && !new URLSearchParams(field).has("path"))
      .join("&");
    const { headers, credentials, fetch, signal } = opts;
    return new LiveReader(root, { headers, credentials, fetch, signal }, data.length, limit);
  }
  private async get(action: "list" | "stat" | "file", path: string, span?: [number, number]) {
    if (this.closed) throw new SourceChanged("Session closed");
    const url = new URL(this.session);
    url.pathname += action;
    url.search += (url.search ? "&" : "?") + new URLSearchParams({ path: pathOf(path) });
    const range = span && "bytes=" + span[0] + "-" + (span[1] - 1);
    try {
      const res = await request(url, this.opts, range);
      if (this.closed) {
        await res.body?.cancel();
        throw new SourceChanged("Session closed");
      }
      let data: Uint8Array;
      if (span) {
        await checkRange(res, ...span);
        const length = span[1] - span[0];
        data = await responseBytes(res, length, length);
      } else data = await complete(res, action === "file" ? this.maxFileSize : metadataLimit);
      if (this.closed) throw new SourceChanged("Session closed");
      this.bytesRead += data.length;
      return data;
    } catch (e) {
      if (e instanceof SourceChanged) this.close();
      else if (this.closed) throw new SourceChanged("Session closed");
      throw e;
    }
  }
  async listDir(path = ""): Promise<Entry[]> {
    const data = json(await this.get("list", path));
    if (!Array.isArray(data)) throw new FormatError("Invalid live directory");
    const seen = new Set<string>();
    return data.map((item) => {
      if (
        !Array.isArray(item) ||
        item.length !== 2 ||
        typeof item[0] !== "string" ||
        !item[0] ||
        item[0].includes("/") ||
        item[0].includes("\0") ||
        item[0] === ".." ||
        item[0] === "." ||
        seen.has(item[0]) ||
        !allowed.has(item[1])
      )
        throw new FormatError("Invalid live entry");
      seen.add(item[0]);
      return { name: item[0], type: item[1] };
    });
  }
  async stat(path: string): Promise<Descriptor | null> {
    try {
      const data = json(await this.get("stat", path));
      if (!allowed.has(data?.type)) throw new FormatError("Invalid live descriptor");
      if (data.type !== "dir") integer(data.original_size, "live file size");
      if (data.type === "symlink" && typeof data.target !== "string")
        throw new FormatError("Invalid live link");
      return data;
    } catch (e) {
      if (e instanceof HTTPError && e.status === 404) return null;
      throw e;
    }
  }
  async walk(path = "") {
    const entries: Entry[] = [];
    const visit = async (base: string, prefix: string, depth: number) => {
      if (depth > 256) throw new FormatError("Live directory too deep");
      for (const { name, type } of await this.listDir(base)) {
        const key = prefix + name;
        entries.push({ name: key, type });
        if (type === "dir") await visit(base + name + "/", key + "/", depth + 1);
      }
    };
    await visit(path ? pathOf(path) + "/" : "", "", 0);
    return entries;
  }
  async files() {
    return (await this.walk()).filter((item) => listed(item.type)).map((item) => item.name);
  }
  private async file(path: string, span?: [number, number]) {
    try {
      return await this.get("file", path, span);
    } catch (e) {
      if (e instanceof HTTPError && e.status === 404) return null;
      throw e;
    }
  }
  readFile(path: string) {
    return this.file(path);
  }
  async readRange(path: string, start: number, end: number) {
    integer(start, "start");
    integer(end, "end");
    integer(end - start, "range", this.maxFileSize);
    if (start === end) {
      const d = await this.stat(path);
      if (!d || d.type === "dir") return null;
      if (start > (d.original_size ?? 0)) throw new RangeError("Range outside file");
      return new Uint8Array();
    }
    return this.file(path, [start, end]);
  }
  close() {
    this.closed = true;
  }
}
export const openLive = LiveReader.open;
