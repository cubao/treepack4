import { ChevronLeft, ChevronRight } from "lucide";
import { button, el, message, notice, options, Scope } from "./dom.js";
import { decoded, decodeGeobuf, format, hexLines, unpack, type GeobufDecoder } from "./data.js";
import { extension, pretty, type Panel } from "./paths.js";
import { media } from "./media.js";
import type { CodeOptions } from "./editor.js";
import type { DocumentOptions } from "./document.js";

export interface PreviewOptions extends CodeOptions, DocumentOptions {
  decodeGeobuf?: GeobufDecoder;
}
export function tabs(path: string, data: Uint8Array): [Panel, string][] {
  const kind = format(path, data);
  const labels: [Panel, string][] = [];
  if (kind !== "text")
    labels.push(["preview", kind === "geo" ? "GeoJSON" : kind === "msgpack" ? "JSON" : "Preview"]);
  const binary =
    ["binary", "msgpack", "array"].includes(kind) ||
    (kind === "geo" && extension(path) === "geobuf") ||
    (kind === "media" && extension(path) !== "svg");
  labels.push(["source", binary ? "Bytes" : "Source"], ["properties", "Properties"]);
  return labels;
}

function hex(data: Uint8Array) {
  const out = el("pre", "hex");
  const position = el("span", "");
  const pages = Math.max(1, Math.ceil(data.length / 4096));
  let current = 0;
  const prev = button("Previous page", ChevronLeft, () => show(current - 1));
  const next = button("Next page", ChevronRight, () => show(current + 1));
  function show(page: number) {
    current = page;
    prev.disabled = page === 0;
    next.disabled = page + 1 >= pages;
    position.textContent = page + 1 + " / " + pages;
    out.textContent = hexLines(data, page * 4096, Math.min(data.length, (page + 1) * 4096));
    out.scrollTop = 0;
  }
  show(0);
  return el("div", "hex-pane", el("div", "code-bar", position, prev, next), out);
}
async function code(host: HTMLElement, name: string, text: string, opts: CodeOptions) {
  const { showCode } = await import("./editor.js");
  if (opts.scope.active) await showCode(host, name, text, opts);
}
async function geography(host: HTMLElement, value: unknown, opts: PreviewOptions) {
  const { mapPreview } = await import("./geo.js");
  if (!opts.scope.active) return;
  const source = el("div", "geo-text");
  const panel = el("div", "geo-panel");
  try {
    const plot = mapPreview(value);
    if (plot) panel.append(plot);
  } catch (e) {
    panel.append(el("div", "warning", message(e)));
  }
  panel.append(source);
  host.replaceChildren(panel);
  await code(source, "geometry.geojson", pretty(value), opts);
}
function binary(host: HTMLElement, data: Uint8Array, opts: PreviewOptions) {
  let scope = new Scope();
  opts.scope.defer(() => scope.dispose());
  const body = el("div", "binary-content");
  const select = options(
    "Interpret bytes as",
    [
      ["text", "UTF-8"],
      ["geo", "Geobuf"],
      ["msgpack", "MessagePack"],
    ],
    "text",
    choose,
  );
  async function choose(mode: string) {
    scope.dispose();
    scope = new Scope();
    const nested = { ...opts, scope },
      mine = scope;
    body.replaceChildren(notice("Decoding…"));
    try {
      if (mode === "geo")
        return await geography(body, await (opts.decodeGeobuf ?? decodeGeobuf)(data), nested);
      const text = mode === "text" ? decoded(data.subarray(0, 20_000_000)) : await unpack(data);
      await code(body, mode === "text" ? "text.txt" : "data.json", text, nested);
    } catch (e) {
      if (mine.active) body.replaceChildren(notice(message(e)));
    }
  }
  host.replaceChildren(
    el("div", "binary-view", el("div", "code-bar", "Interpret as", select), body),
  );
  void choose("text");
}
export async function preview(
  host: HTMLElement,
  data: Uint8Array,
  panel: Panel,
  opts: PreviewOptions,
) {
  const { path, scope, root } = opts;
  const kind = format(path, data),
    ext = extension(path);
  if (panel === "source") {
    if (tabs(path, data).some(([p, s]) => p === "source" && s === "Bytes")) {
      host.replaceChildren(hex(data));
      return;
    }
    return code(host, path, decoded(data.subarray(0, 20_000_000)), opts);
  }
  if (["html", "markdown", "table"].includes(kind) && data.length > 8 * 1024 * 1024)
    throw new Error("This document exceeds the 8 MiB preview limit. Open Source or download it.");
  switch (kind) {
    case "markdown":
    case "html": {
      const doc = await import("./document.js");
      if (scope.active)
        await (kind === "markdown" ? doc.markdown : doc.htmlPreview)(host, decoded(data), opts);
      break;
    }
    case "table": {
      const { csv } = await import("./table.js");
      if (scope.active)
        host.replaceChildren(csv(root, decoded(data), ext === "csv" ? "," : "\t", scope));
      break;
    }
    case "array": {
      const { arrays } = await import("./arrays.js");
      const result = await arrays(data, ext === "npz");
      if (scope.active) host.replaceChildren(result);
      break;
    }
    case "geo": {
      const value =
        ext === "geobuf"
          ? await (opts.decodeGeobuf ?? decodeGeobuf)(data)
          : JSON.parse(decoded(data));
      await geography(host, value, opts);
      break;
    }
    case "msgpack":
      await code(host, path + ".json", await unpack(data), opts);
      break;
    case "media":
      host.replaceChildren(media(root, path, data, scope));
      break;
    case "binary":
      binary(host, data, opts);
      break;
    default:
      await code(host, path, decoded(data), opts);
  }
}
