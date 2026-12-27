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
  type OpenOptions,
} from "./types.js";
import { fileLimit } from "./archive.js";
import { request, responseBytes, httpURL, checkRange, MiB } from "./source.js";

const json = async (response: Response) =>
  JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(await responseBytes(response, 32 * MiB)),
  );
const allowed = new Set<EntryType>(["file_blob", "dir", "symlink"]);
export class LiveReader implements Tree {
  readonly version = "live" as const;
  readonly size = null;
  readonly generation = null;
  readonly meta = {};
  readonly encrypted = false;
  readonly isWork = false;
  bytesRead = 0;
  private closed = false;
  private readonly maxFile: number;
  private constructor(
    private readonly session: URL,
    private readonly opts: OpenOptions,
  ) {
    this.maxFile = fileLimit(opts);
  }
  static async open(address: string | URL, opts: OpenOptions = {}) {
    const root = httpURL(address);
    const info = await json(await request(root, opts));
    if (
      info?.version !== 1 ||
      typeof info.session !== "string" ||
      !/^[a-z0-9_-]+$/i.test(info.session)
    )
      throw new FormatError("Invalid live session");
    root.pathname = root.pathname.replace(/\/$/, "") + "/" + info.session + "/";
    const { headers, credentials, fetch, signal, maxFileSize } = opts;
    return new LiveReader(root, { headers, credentials, fetch, signal, maxFileSize });
  }
  private async get(action: string, path: string, range?: string) {
    if (this.closed) throw new SourceChanged("Session closed");
    const url = new URL(this.session);
    url.pathname += action;
    url.searchParams.set("path", pathOf(path));
    try {
      const res = await request(url, this.opts, range);
      if (this.closed) {
        await res.body?.cancel();
        throw new SourceChanged("Session closed");
      }
      this.bytesRead += Number(res.headers.get("content-length") ?? 0);
      return res;
    } catch (e) {
      if (e instanceof SourceChanged) this.close();
      throw e;
    }
  }
  async listDir(path = ""): Promise<Entry[]> {
    const data = await json(await this.get("list", path));
    if (!Array.isArray(data)) throw new FormatError("Invalid live directory");
    const seen = new Set<string>();
    return data.map((item) => {
      if (
        !Array.isArray(item) ||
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
      const data = await json(await this.get("stat", path));
      if (!allowed.has(data?.type)) throw new FormatError("Invalid live descriptor");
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
  async readFile(path: string) {
    try {
      const res = await this.get("file", path);
      if (res.status !== 200) {
        await res.body?.cancel();
        throw new FormatError("Expected a complete file");
      }
      return await responseBytes(res, this.maxFile);
    } catch (e) {
      if (e instanceof HTTPError && e.status === 404) return null;
      throw e;
    }
  }
  async readRange(path: string, start: number, end: number) {
    integer(start);
    integer(end - start, "range", this.maxFile);
    if (start === end) {
      const d = await this.stat(path);
      if (!d || d.type === "dir") return null;
      if (start > (d.original_size ?? 0)) throw new RangeError("Range outside file");
      return new Uint8Array();
    }
    try {
      const res = await this.get("file", path, "bytes=" + start + "-" + (end - 1));
      await checkRange(res, start, end);
      return await responseBytes(res, end - start, end - start);
    } catch (e) {
      if (e instanceof HTTPError && e.status === 404) return null;
      throw e;
    }
  }
  close() {
    this.closed = true;
  }
}
export const openLive = LiveReader.open;
