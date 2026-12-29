import { directory, type Entry, type Tree } from "@cubao/treepack4";

export const basename = (path: string) => path.split("/").at(-1) ?? "";
export const dirname = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
export const extension = (path: string) => basename(path).split(".").at(-1)!.toLowerCase();
export const join = (base: string, name: string) => (base ? base + "/" + name : name);
export function parents(path: string) {
  const parts = path.split("/");
  return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join("/"));
}
export function cleanPath(path: string) {
  return path.split("/").filter(Boolean).join("/");
}
export function fromURL(value: string) {
  const url = new URL(value, globalThis.location?.href);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw new Error("Use an HTTP or HTTPS address without login details.");
  return url;
}
export function archiveURL(value: string) {
  const text = value.trim();
  const params = new URLSearchParams(
    text.startsWith("treepack=") ? text : fromURL(text).hash.slice(1),
  );
  const address = params.get("treepack") ?? text;
  if (!address.trim()) throw new Error("Enter an archive URL.");
  fromURL(address);
  return address;
}
/** Package-relative link. Reject protocols, network paths, root escapes and invalid escapes. */
export function linkTarget(current: string, href: string) {
  const s = href.trim();
  if (!s || /^[a-z][\w+.-]*:|^[/\\]{2}|[\u0000-\u001f\\]/i.test(s)) return;
  try {
    const hash = s.indexOf("#");
    const anchor = hash < 0 ? "" : decodeURIComponent(s.slice(hash + 1));
    const name = (hash < 0 ? s : s.slice(0, hash)).split("?")[0];
    if (!name) return { path: current, anchor };
    const parts = name.startsWith("/") ? [] : current.split("/").slice(0, -1);
    for (const fragment of decodeURIComponent(name).split("/")) {
      if (!fragment || fragment === ".") continue;
      if (fragment === "..") {
        if (!parts.length) return;
        parts.pop();
      } else parts.push(fragment);
    }
    return { path: parts.join("/"), anchor };
  } catch {
    return;
  }
}
export function size(n?: number | null) {
  if (n == null) return "—";
  if (n < 1024) return n + " B";
  const unit = Math.min(Math.floor(Math.log2(n) / 10), 4);
  return parseFloat((n / 1024 ** unit).toFixed(1)) + " " + ["B", "KiB", "MiB", "GiB", "TiB"][unit];
}
const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
export function sortEntries(list: Entry[]) {
  return list.sort(
    (a, b) =>
      Number(directory(b.type)) - Number(directory(a.type)) || collator.compare(a.name, b.name),
  );
}
export function initialFile(entries: Entry[]) {
  const candidates = entries.filter((e) => !directory(e.type) && e.type !== "treepack_ref");
  for (const name of ["index.html", "index.md", "README.md", "README.txt"]) {
    if (candidates.some((e) => e.name === name)) return name;
  }
  const internal = candidates.filter((e) => e.type !== "external_ref");
  return internal.length === 1
    ? internal[0].name
    : candidates.length === 1
      ? candidates[0].name
      : "";
}
const resultLimit = 50;

function appendSpan(spans: [number, number][], start: number, end: number) {
  const last = spans.at(-1);
  if (last && last[1] === start) last[1] = end;
  else spans.push([start, end]);
}

function rank(text: string, needle: string, spans?: [number, number][]) {
  let score = -text.length / 10,
    pos = -1,
    slash = -1;
  for (const c of needle) {
    const next = text.indexOf(c, pos + 1);
    if (next < 0) return -Infinity;
    if (pos === -1) slash = text.lastIndexOf("/");
    score += next === pos + 1 ? 10 : 1;
    if (next === 0 || "/_-.".includes(text[next - 1])) score += 8;
    if (next > slash) score += 3;
    pos = next + c.length - 1;
    if (spans) appendSpan(spans, next, pos + 1);
  }
  return score;
}

/** Only displayed paths need offsets. Lowercasing can expand one character
 * into several (e.g. İ), so map matches back to complete original characters. */
export function matchRanges(path: string, query: string) {
  const text = path.toLowerCase();
  const spans: [number, number][] = [];
  if (!Number.isFinite(rank(text, query.trim().toLowerCase(), spans))) return [];
  if (text.length === path.length) return spans;
  const original: [number, number][] = [];
  let offset = 0,
    lower = 0,
    i = 0;
  for (const char of path) {
    if (i === spans.length) break;
    lower += char.toLowerCase().length;
    if (spans[i][0] < lower) appendSpan(original, offset, offset + char.length);
    while (i < spans.length && spans[i][1] <= lower) i++;
    offset += char.length;
  }
  return original;
}

type Match = { path: string; score: number };
function before(path: string, score: number, other: Match) {
  return score > other.score || (score === other.score && collator.compare(path, other.path) < 0);
}

/** Keep just the first page. Insert after ties to preserve the original
 * ordering even when the numeric, case-insensitive collator returns zero. */
export function fuzzy(files: readonly string[], query: string) {
  const needle = query.trim().toLowerCase();
  if (!needle) return { paths: files.slice(0, resultLimit), count: files.length };
  const matches: Match[] = [];
  let count = 0;
  for (const path of files) {
    const score = rank(path.toLowerCase(), needle);
    if (!Number.isFinite(score)) continue;
    count++;
    if (matches.length === resultLimit && !before(path, score, matches[resultLimit - 1])) continue;
    let lo = 0,
      hi = matches.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (before(path, score, matches[mid])) hi = mid;
      else lo = mid + 1;
    }
    matches.splice(lo, 0, { path, score });
    if (matches.length > resultLimit) matches.pop();
  }
  return { paths: matches.map((m) => m.path), count };
}
export function version(tree: Tree) {
  return tree.version === "live" ? "Live" : "v" + tree.version + (tree.isWork ? " · Work" : "");
}
export function pretty(data: unknown) {
  return JSON.stringify(
    data,
    (_k, v) =>
      typeof v === "bigint" ? String(v) : v instanceof Uint8Array ? "<" + size(v.length) + ">" : v,
    2,
  );
}
export type Theme = "light" | "dark";
export type Panel = "preview" | "source" | "properties";
export type Role = "view" | "left" | "right";
