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
  if (text.startsWith("treepack=")) return new URLSearchParams(text).get("treepack")!;
  const url = fromURL(text);
  return new URLSearchParams(url.hash.slice(1)).get("treepack") ?? text;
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
export function fuzzy(files: readonly string[], query: string) {
  const needle = query.trim().toLowerCase();
  if (!needle) return files.slice(0, 50);
  const matches: { path: string; rank: number }[] = [];
  for (const path of files) {
    const text = path.toLowerCase();
    let score = -text.length / 10,
      pos = -1;
    for (const c of needle) {
      const next = text.indexOf(c, pos + 1);
      if (next < 0) {
        score = -Infinity;
        break;
      }
      score += next === pos + 1 ? 10 : 1;
      if (next === 0 || "/_-.".includes(text[next - 1])) score += 8;
      if (next > text.lastIndexOf("/")) score += 3;
      pos = next + c.length - 1;
    }
    if (Number.isFinite(score)) matches.push({ path, rank: score });
  }
  return matches
    .sort((a, b) => b.rank - a.rank || collator.compare(a.path, b.path))
    .slice(0, 50)
    .map((m) => m.path);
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
