import {
  open,
  openLive,
  type Tree,
  type Source,
  type OpenOptions,
  type HTTPOptions,
} from "@cubao/treepack4";
import { basename, fromURL, type Role, type Theme } from "./paths.js";
import type { DiffMode } from "./compare.js";
import type { GeobufDecoder } from "./data.js";

export type ViewerSource = Source | Tree;
export interface LoadOptions {
  name?: string;
  live?: boolean;
  path?: string;
  preview?: boolean;
  expanded?: string[];
  anchor?: string;
  highlight?: string;
  passcode?: string;
}
export interface ViewerOptions extends LoadOptions {
  /** Show byte pages before loading a larger, directly readable file. Default 32 MiB. */
  autoLoadLimit?: number;
  source?: ViewerSource;
  compareWith?: ViewerSource;
  right?: LoadOptions;
  theme?: Theme | "system";
  sidebar?: boolean;
  toc?: boolean;
  review?: boolean;
  /** Own the page fragment, including address, path and layout. Off for embeds. */
  useHash?: boolean;
  /** Allow page-wide keyboard shortcuts when focus is outside the component. */
  globalShortcuts?: boolean;
  /** Resolve credentials for an exact, trusted URL. Called for every HTTP request. */
  request?: (
    url: URL,
    role: Role,
  ) =>
    | Pick<HTTPOptions, "headers" | "credentials">
    | undefined
    | Promise<Pick<HTTPOptions, "headers" | "credentials"> | undefined>;
  readerOptions?: Pick<
    OpenOptions,
    | "maxFileSize"
    | "maxKdfMemory"
    | "maxFullDownload"
    | "maxIndexSize"
    | "resolveExternal"
    | "resolveMount"
    | "fetch"
    | "size"
  >;
  decodeGeobuf?: GeobufDecoder;
  onSelect?: (path: string) => void;
  onError?: (error: unknown) => void;
}
export interface Archive {
  source: ViewerSource;
  name: string;
  live: boolean;
  tree: Tree;
  release: () => void;
}
export function address(source?: ViewerSource) {
  return source instanceof URL ? source.href : typeof source === "string" ? source : "";
}
export function label(source: ViewerSource) {
  if (typeof File !== "undefined" && source instanceof File) return source.name;
  if (address(source)) {
    try {
      return decodeURIComponent(basename(fromURL(address(source)).pathname)) || "Archive";
    } catch {
      return "Archive";
    }
  }
  return "Archive";
}
export async function acquire(
  source: ViewerSource,
  settings: LoadOptions,
  opts: ViewerOptions,
  role: Role,
  signal: AbortSignal,
): Promise<Archive> {
  const name = settings.name || label(source);
  if (typeof source === "object" && "listDir" in source) {
    return { source, name, tree: source, live: source.version === "live", release: () => {} };
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal.throwIfAborted();
  signal.addEventListener("abort", cancel, { once: true });
  const config: OpenOptions = {
    ...opts.readerOptions,
    signal: controller.signal,
    passcode: settings.passcode,
  };
  const provider = opts.request;
  if (provider) {
    const request = config.fetch ?? globalThis.fetch;
    config.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      let access;
      try {
        access = await provider(new URL(url), role);
      } catch {
        throw new Error("Could not obtain access for this source.");
      }
      const headers = new Headers(access?.headers);
      headers.delete("Range");
      headers.delete("If-Match");
      new Headers(init?.headers).forEach((v, k) => headers.set(k, v));
      return request(url, {
        ...init,
        headers,
        redirect: "error",
        credentials: access?.credentials ?? "omit",
      });
    };
  }
  try {
    if (settings.live && !address(source)) throw new Error("Live sources require a URL.");
    const tree = settings.live
      ? await openLive(address(source), config)
      : await open(source, config);
    if (signal.aborted) {
      tree.close();
      signal.throwIfAborted();
    }
    return {
      source,
      name,
      tree,
      live: !!settings.live,
      release() {
        controller.abort();
        tree.close();
      },
    };
  } catch (e) {
    controller.abort();
    throw e;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
export function hashState(hash: string) {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const toggle = (name: string) =>
    params.has(name) ? !["0", "false"].includes(params.get(name)!) : undefined;
  const mode = params.get("view");
  const expanded = params.getAll("expanded");
  return {
    source: params.get("left") ?? params.get("treepack") ?? undefined,
    right: params.get("right") ?? undefined,
    live: toggle("live"),
    rightLive: toggle("rightLive"),
    path: params.get("path") ?? undefined,
    anchor: params.get("anchor") ?? undefined,
    highlight: params.get("highlight") ?? undefined,
    preview: toggle("preview"),
    sidebar: toggle("sidebar"),
    toc: toggle("toc"),
    review: toggle("review"),
    expanded: expanded.length
      ? expanded
          .flatMap((p) => p.split(",").map((v) => v.replaceAll("%2C", ",").replaceAll("%25", "%")))
          .filter(Boolean)
      : undefined,
    mode: (mode === "unified" || mode === "bytes" || mode === "images"
      ? mode
      : "split") as DiffMode,
  };
}
export function writeHash(state: ReturnType<typeof hashState>) {
  const params = new URLSearchParams();
  if (state.source) params.set(state.right ? "left" : "treepack", state.source);
  if (state.right) params.set("right", state.right);
  if (state.live) params.set("live", "1");
  if (state.rightLive) params.set("rightLive", "1");
  if (state.path !== undefined) params.set("path", state.path);
  if (state.anchor) params.set("anchor", state.anchor);
  if (state.highlight) params.set("highlight", state.highlight);
  if (state.preview !== undefined) params.set("preview", String(state.preview));
  if (state.expanded?.length)
    params.set(
      "expanded",
      state.expanded.map((p) => p.replaceAll("%", "%25").replaceAll(",", "%2C")).join(","),
    );
  for (const name of ["sidebar", "toc", "review"] as const)
    if (state[name] !== undefined) params.set(name, state[name] ? "1" : "0");
  if (state.right) params.set("view", state.mode);
  return "#" + params;
}
