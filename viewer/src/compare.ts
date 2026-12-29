import {
  ArrowLeftRight,
  ChevronLeft,
  ChevronRight,
  Download,
  SkipBack,
  SkipForward,
  X,
} from "lucide";
import { directory, SourceChanged, type Descriptor, type Entry, type Tree } from "@cubao/treepack4";
import { decoded, isText, mediaType } from "./data.js";
import { basename, pretty, size, sortEntries } from "./paths.js";
import { button, download, el, message, notice, options, type Scope } from "./dom.js";

export type Status = "A" | "D" | "M" | "?" | "=";
export interface Pair extends Entry {
  left?: Entry;
  right?: Entry;
  status: Status;
}
export function merged(a: Entry[], b: Entry[]): Pair[] {
  const left = new Map(a.map((e) => [e.name, e]));
  const right = new Map(b.map((e) => [e.name, e]));
  const items = sortEntries(
    Array.from(new Set([...left.keys(), ...right.keys()])).map((name) => {
      const x = left.get(name),
        y = right.get(name);
      return (x && directory(x.type) ? x : y) ?? x!;
    }),
  );
  return items.map((entry) => {
    const x = left.get(entry.name),
      y = right.get(entry.name);
    const same = x?.type === y?.type || (directory(x?.type) && directory(y?.type));
    return { ...entry, left: x, right: y, status: !x ? "A" : !y ? "D" : !same ? "M" : "?" };
  });
}
const block = 128;
export function differences(a: Uint8Array, b: Uint8Array) {
  let first = -1,
    count = 0;
  const length = Math.max(a.length, b.length);
  const pages = Math.max(1, Math.ceil(length / block));
  const changed = new Uint8Array(pages);
  for (let i = 0; i < length; i++)
    if (a[i] !== b[i]) {
      count++;
      if (first < 0) first = i;
      changed[Math.floor(i / block)] = 1;
    }
  return { count, first, changed, pages, length };
}

function bytes(a: Uint8Array, b: Uint8Array, summary: ReturnType<typeof differences>) {
  let page = 0;
  const { changed, pages, length } = summary;
  const content = el("div", "diff-bytes");
  const position = el("span");
  const prev = button("Previous page", ChevronLeft, () => show(page - 1));
  const next = button("Next page", ChevronRight, () => show(page + 1));
  const earlier = button("Previous difference", SkipBack, () =>
    show(changed.lastIndexOf(1, page - 1)),
  );
  const later = button("Next difference", SkipForward, () => show(changed.indexOf(1, page + 1)));
  function show(n: number) {
    if (n < 0 || n >= pages) return;
    page = n;
    prev.disabled = n === 0;
    next.disabled = n === pages - 1;
    earlier.disabled = n === 0 || changed.lastIndexOf(1, n - 1) < 0;
    later.disabled = changed.indexOf(1, n + 1) < 0;
    position.textContent = page + 1 + " / " + pages;
    content.replaceChildren();
    for (const [idx, side] of [a, b].entries()) {
      const pre = el("pre", idx === 0 ? "left" : "right");
      const end = Math.min(length, (n + 1) * block);
      for (let i = n * block; i < end; i += 16) {
        pre.append(el("span", "muted", i.toString(16).padStart(8, "0") + "   "));
        let ascii = "";
        for (let j = i; j < i + 16; j++) {
          const v = side[j];
          const hex = v == null ? (j >= end ? "  " : "--") : v.toString(16).padStart(2, "0");
          pre.append(el("span", a[j] === b[j] ? "" : "delta", hex), " ");
          ascii += v == null ? " " : v >= 32 && v <= 126 ? String.fromCharCode(v) : ".";
        }
        pre.append(" " + ascii + "\n");
      }
      content.append(pre);
    }
  }
  show(Math.max(0, Math.floor(summary.first / block)));
  return el(
    "div",
    "byte-view",
    el("div", "byte-nav", earlier, prev, position, next, later),
    content,
  );
}

async function lines(a: string, b: string, split: boolean) {
  const { diffLines } = await import("diff");
  const changes = diffLines(a, b, { timeout: 700, maxEditLength: 2500 });
  if (!changes)
    return notice("Too many changes for a line comparison. Select Bytes for exact differences.");
  const result = el("div", "line-diff " + (split ? "split" : "unified"));
  let oldNumber = 1,
    newNumber = 1;
  function column(text: string | undefined, number: number, style: string) {
    return el(
      "div",
      "diff-line " + style,
      el("span", "", text === undefined ? "" : String(number)),
      el("code", "", text ?? ""),
    );
  }
  const parts = (value: string) => value.replace(/\n$/, "").split("\n");
  const limit = 20_000;
  for (let i = 0; i < changes.length; i++) {
    const change = changes[i];
    const before = change.added ? [] : parts(change.value);
    let after = change.removed ? [] : parts(change.value);
    if (split && change.removed && changes[i + 1]?.added) after = parts(changes[++i].value);
    for (let j = 0; j < Math.max(before.length, after.length); j++) {
      if (result.childElementCount >= limit) {
        result.append(notice("Line preview truncated. Select Bytes for all differences."));
        return result;
      }
      const old = before[j],
        next = after[j];
      if (split) {
        result.append(
          column(old, oldNumber, change.removed && old !== undefined ? "deleted" : ""),
          column(
            next,
            newNumber,
            (change.added || change.removed) && next !== undefined ? "added" : "",
          ),
        );
      } else
        result.append(
          column(
            change.removed ? "− " + old : change.added ? "+ " + next : "  " + next,
            change.removed ? oldNumber : newNumber,
            change.added ? "added" : change.removed ? "deleted" : "",
          ),
        );
      if (old !== undefined) oldNumber++;
      if (next !== undefined) newNumber++;
    }
  }
  return result;
}
interface Side {
  name: string;
  entry: Descriptor | null;
  data: Uint8Array | null;
  error?: string;
}
async function side(tree: Tree, name: string, path: string): Promise<Side> {
  try {
    const entry = path
      ? await tree.stat(path, { resolveRefs: true })
      : { ...tree.meta, type: "dir" as const };
    if (!entry) return { name, entry: null, data: null };
    if (!path || directory(entry.type) || entry.type === "treepack_ref")
      return { name, entry, data: new TextEncoder().encode(pretty(entry)) };
    const data = await tree.readFile(path, { resolveRefs: true });
    if (!data) throw new Error("File data unavailable");
    return { name, entry, data };
  } catch (e) {
    if (e instanceof SourceChanged) throw e;
    return { name, entry: null, data: null, error: message(e) };
  }
}
export type DiffMode = "bytes" | "images" | "split" | "unified";
interface CompareOptions {
  path: string;
  left: [Tree, string];
  right: [Tree, string];
  scope: Scope;
  mode: DiffMode;
  change: (mode: DiffMode) => void;
  status: (s: Status) => void;
  swap: () => void;
  close: () => void;
}
export async function compare(host: HTMLElement, opts: CompareOptions) {
  const { scope, path } = opts;
  const [left, right] = await Promise.all([side(...opts.left, path), side(...opts.right, path)]);
  if (!scope.active) return;
  const names = el("div", "diff-names");
  for (const s of [left, right]) {
    const data = s.data;
    names.append(
      el(
        "div",
        "side-title",
        el("strong", "", s.name),
        el("span", "muted", s.error ?? (!s.entry ? "Missing" : size(data?.length))),
        data &&
          path &&
          !directory(s.entry?.type) &&
          button("Download " + s.name, Download, () => download(data, basename(path))),
      ),
    );
  }
  const view = el("div", "compare-content");
  const info = el("div", "compare-bar");
  info.append(
    button("Swap sides", ArrowLeftRight, opts.swap),
    button("Close comparison", X, opts.close),
  );
  host.replaceChildren(el("div", "compare-view", info, names, view));
  if (left.error || right.error || (!left.entry && !right.entry)) {
    view.append(
      notice(
        left.error || right.error
          ? "Could not compare this entry. Check the error for each side."
          : "File not found on either side.",
      ),
    );
    opts.status("?");
    return;
  }
  const a = left.data ?? new Uint8Array(),
    b = right.data ?? new Uint8Array();
  const stats = differences(a, b);
  const status: Status = !left.entry
    ? "A"
    : !right.entry
      ? "D"
      : left.entry.type !== right.entry.type || stats.count
        ? "M"
        : "=";
  opts.status(status);
  const summary = ({ A: "Added", D: "Removed", M: "Modified", "=": "Identical" } as const)[status];
  info.prepend(
    el("strong", "", summary),
    el(
      "span",
      "muted",
      stats.count
        ? stats.count.toLocaleString() +
            " byte differences · first at " +
            stats.first +
            " · Δ " +
            (b.length - a.length)
        : "",
    ),
  );
  const choices: [DiffMode, string][] = [];
  const type = mediaType(path);
  if (type?.startsWith("image/")) choices.push(["images", "Images"]);
  if (a.length + b.length < 4 * 1024 * 1024 && isText(a) && isText(b))
    choices.push(["split", "Split"], ["unified", "Unified"]);
  choices.push(["bytes", "Bytes"]);
  const mode = choices.some(([key]) => key === opts.mode) ? opts.mode : choices[0][0];
  let current = 0;
  async function select(kind: DiffMode) {
    const id = ++current;
    const result =
      kind === "bytes"
        ? bytes(a, b, stats)
        : kind === "images"
          ? el(
              "div",
              "diff-images",
              ...[left, right].map(({ data }) => {
                if (!data) return notice("Missing");
                const img = el("img");
                img.src = scope.url(data, type!);
                img.alt = path;
                return img;
              }),
            )
          : await lines(decoded(a), decoded(b), kind === "split");
    if (scope.active && id === current) view.replaceChildren(result);
  }
  info.insertBefore(
    options("Comparison", choices, mode, (next) => {
      opts.change(next);
      void select(next);
    }),
    info.children[2],
  );
  await select(mode);
}
