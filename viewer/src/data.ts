import { extension, pretty } from "./paths.js";

const types: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  apng: "image/apng",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ogv: "video/ogg",
  ogg: "video/ogg",
  mov: "video/quicktime",
  mp4: "video/mp4",
  webm: "video/webm",
  m4v: "video/mp4",
  mp3: "audio/mpeg",
  flac: "audio/flac",
  wav: "audio/wav",
  m4a: "audio/mp4",
  aac: "audio/aac",
  opus: "audio/ogg",
  oga: "audio/ogg",
};
export function mediaType(path: string) {
  const ext = extension(path);
  return Object.hasOwn(types, ext) ? types[ext] : undefined;
}
export function format(path: string, data: Uint8Array) {
  const ext = extension(path);
  if (mediaType(path)) return "media";
  if (["md", "markdown", "mdown"].includes(ext)) return "markdown";
  if (["html", "htm"].includes(ext)) return "html";
  if (["geobuf", "geojson"].includes(ext)) return "geo";
  if (["msgpack", "mpk", "msgp"].includes(ext)) return "msgpack";
  if (["npy", "npz"].includes(ext)) return "array";
  if (["csv", "tsv"].includes(ext)) return "table";
  if (ext === "bin" || !isText(data)) return "binary";
  return "text";
}
export function isText(bytes: Uint8Array) {
  const prefix = bytes.subarray(0, 8192);
  if (prefix.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(prefix, {
      stream: bytes.length > prefix.length,
    });
    return true;
  } catch {
    return false;
  }
}
export function decoded(bytes: Uint8Array) {
  return new TextDecoder().decode(bytes);
}
export function hexLines(data: Uint8Array, offset = 0, columns: 4 | 8 | 16 = 16) {
  const lines: string[] = [];
  const gap = columns === 16 ? "  " : " ";
  const digits = Math.max(8, (offset + data.length - 1).toString(16).length);
  for (let i = 0; i < data.length; i += columns) {
    const bytes = data.subarray(i, i + columns);
    const hex = Array.from(bytes, (x) => x.toString(16).padStart(2, "0")).join(" ");
    const ascii = Array.from(bytes, (x) =>
      x >= 32 && x < 127 ? String.fromCharCode(x) : ".",
    ).join("");
    const address = (offset + i).toString(16).padStart(digits, "0");
    lines.push(address + gap + gap + hex.padEnd(3 * columns) + gap + ascii);
  }
  return lines.join("\n");
}

export type GeobufDecoder = (bytes: Uint8Array) => unknown | Promise<unknown>;
interface Geometry {
  fromGeobuf(data: Uint8Array): void;
  toGeoJSON(): unknown;
  delete(): void;
}
let loaded: Promise<{ RawGeometry: { fromJSON: (s: string) => Geometry } }> | undefined;
export async function decodeGeobuf(bytes: Uint8Array): Promise<unknown> {
  if (!bytes.length) throw new Error("Empty Geobuf file");
  const ns = await (loaded ??= import("@cubao/notshapely")
    .then((lib) => lib.default())
    .catch(() => {
      loaded = undefined;
      throw new Error(
        "Install @cubao/notshapely or pass decodeGeobuf to the viewer to read Geobuf.",
      );
    }));
  const geom = ns.RawGeometry.fromJSON('{"type":"Point","coordinates":[0,0]}');
  try {
    geom.fromGeobuf(bytes);
    const value = geom.toGeoJSON();
    if (!value) throw new Error("Invalid Geobuf");
    return value;
  } catch {
    throw new Error("Invalid or unsupported Geobuf data");
  } finally {
    geom.delete();
  }
}
export async function unpack(data: Uint8Array) {
  const { decode } = await import("@msgpack/msgpack");
  return pretty(
    decode(data, { useBigInt64: true, maxArrayLength: 1_000_000, maxMapLength: 500_000 }),
  );
}

/** A small RFC 4180 reader with a bounded display; never execute formula cells. */
export function delimited(text: string, delimiter = ",", limit = 5000) {
  const rows: string[][] = [];
  let row: string[] = [],
    cell = "",
    quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (ch === '"' && !cell) quoted = true;
    else if (ch === delimiter) {
      if (row.length >= 1024) throw new Error("Too many columns for preview");
      row.push(cell);
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      if (rows.length >= limit) return { rows, more: i < text.length - 1 };
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (quoted) throw new Error("Unclosed quoted cell");
  if (row.length || cell || text.endsWith('""')) rows.push(cell ? [...row, cell] : [...row, ""]);
  return { rows, more: false };
}
