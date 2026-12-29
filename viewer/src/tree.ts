import { directory, SourceChanged, type Tree } from "@cubao/treepack4";
import { ChevronRight } from "lucide";
import { el, icon, message } from "./dom.js";
import { fileIcon } from "./icons.js";
import { basename, dirname, join, parents, sortEntries } from "./paths.js";
import { merged, type Pair, type Status } from "./compare.js";
import { TreeViewport } from "./tree-viewport.js";

interface Line {
  key: string;
  entry: Pair;
  depth: number;
  position: number;
  siblings: number;
}
export async function directoryEntries(
  a: Tree,
  b?: Tree,
  path = "",
  parent?: Pair,
): Promise<Pair[]> {
  const [left, right] = await Promise.all([
    !parent || directory(parent.left?.type) ? a.listDir(path, { resolveRefs: true }) : [],
    b && (!parent || directory(parent.right?.type)) ? b.listDir(path, { resolveRefs: true }) : [],
  ]);
  return b
    ? merged(left, right)
    : sortEntries([...left]).map((entry) => ({ ...entry, left: entry, status: "?" }));
}

/** Materialize only expanded directories. Virtualize even a single very wide directory. */
export class FileTree {
  private children = new Map<string, Pair[]>();
  private pending = new Map<string, Promise<Pair[]>>();
  private failures = new Map<string, string>();
  private statuses = new Map<string, Status>();
  private rows: Line[] = [];
  private focus = -1;
  private active = true;
  private epoch = 0;
  private positions = new Map<string, number>();
  private current = "";
  private files?: Promise<string[]>;
  private expired?: SourceChanged;
  private viewport: TreeViewport;
  readonly expanded = new Set<string>();
  constructor(
    private host: HTMLElement,
    private a: Tree,
    private b: Tree | undefined,
    root: Pair[],
    private choose: (path: string) => void,
    private changed: () => void,
    private reopen?: (path: string) => void,
  ) {
    host.setAttribute("role", "tree");
    host.setAttribute("aria-label", "Files");
    host.tabIndex = 0;
    host.onkeydown = (event) => this.keydown(event);
    this.viewport = new TreeViewport(host, (i) => this.row(i));
    this.children.set("", root);
    this.flatten();
  }
  dispose() {
    this.active = false;
    this.epoch++;
    this.viewport.dispose();
    this.host.onkeydown = null;
  }
  invalidate(error: SourceChanged) {
    this.expired = error;
    this.files = undefined;
  }
  focusPath(key: string) {
    if (!this.active) return;
    this.focus = this.positions.get(key) ?? this.focus;
    this.host.focus({ preventScroll: true });
    this.paint(true);
  }
  /** Search is the only operation that needs a complete path list. Keep it
   * scoped to this exact archive pair and allow failed walks to be retried. */
  paths() {
    if (this.expired) return Promise.reject<string[]>(this.expired);
    if (this.files) return this.files;
    const collect = async (tree: Tree) => {
      const names: string[] = [];
      for (const entry of await tree.walk("", { resolveRefs: true }))
        if (!directory(entry.type)) names.push(entry.name);
      return names;
    };
    const left = collect(this.a);
    const pending = this.b
      ? Promise.all([left, collect(this.b)]).then(([a, b]) => {
          const names = new Set(a);
          for (const path of b) names.add(path);
          return [...names];
        })
      : left;
    this.files = pending;
    void pending.catch((error) => {
      if (error instanceof SourceChanged) this.invalidate(error);
      this.files = undefined;
    });
    return pending;
  }
  private async load(path: string, parent: Pair) {
    const prior = this.pending.get(path);
    if (prior) return prior;
    const task = directoryEntries(this.a, this.b, path, parent);
    this.pending.set(path, task);
    try {
      const entries = await task;
      this.children.set(path, entries);
      this.failures.delete(path);
      return entries;
    } catch (error) {
      if (error instanceof SourceChanged) this.invalidate(error);
      this.failures.set(path, message(error));
      throw error;
    } finally {
      this.pending.delete(path);
    }
  }
  async reveal(path: string, extra?: string[]) {
    const epoch = ++this.epoch;
    this.current = path;
    // A file already in the expanded tree needs no directory work.
    if (!extra && (!path || this.positions.has(path))) {
      this.focus = this.positions.get(path) ?? this.focus;
      this.paint(!!path);
      return;
    }
    const requests = new Set<string>([
      ...parents(path),
      ...(extra ?? []).flatMap((p) => [...parents(p), p]),
    ]);
    if (extra) this.expanded.clear();
    for (const key of requests) {
      if (!this.active || this.epoch !== epoch) return;
      const name = basename(key);
      const parent = this.children.get(dirname(key))?.find((e) => e.name === name);
      if (!parent || !directory(parent.type)) continue;
      this.expanded.add(key);
      if (!this.children.has(key)) {
        try {
          await this.load(key, parent);
        } catch {
          /* Display the error inline. */
        }
        if (this.active && this.epoch !== epoch && this.expanded.has(key)) this.flatten();
      }
    }
    if (!this.active || this.epoch !== epoch) return;
    this.flatten(path);
  }
  collapse() {
    this.epoch++;
    this.expanded.clear();
    this.flatten();
    this.changed();
  }
  status(path: string, value: Status) {
    if (!this.active || this.statuses.get(path) === value) return;
    this.statuses.set(path, value);
    this.redraw(path);
  }
  private redraw(path: string) {
    const index = this.positions.get(path);
    if (index !== undefined) {
      this.viewport.invalidate(index);
      this.paint();
    }
  }
  private async toggle(line: Line, close = false) {
    const { entry, key } = line;
    if (!directory(entry.type)) {
      this.choose(key);
      return;
    }
    this.epoch++;
    if (close || (this.expanded.has(key) && !this.failures.has(key))) this.expanded.delete(key);
    else {
      this.expanded.add(key);
      if (this.expired && this.reopen) {
        this.reopen(key);
        return;
      }
      if (!this.children.has(key) || this.a.version === "live" || this.b?.version === "live") {
        this.failures.delete(key);
        const task = this.load(key, entry);
        this.redraw(key);
        try {
          await task;
        } catch {
          /* Display the error inline. */
        }
      }
    }
    if (this.active) {
      this.flatten();
      this.changed();
    }
  }
  private flatten(target?: string) {
    // A slow directory may have inserted thousands of rows above the focus
    // while the user was moving through other entries.
    let path = target || this.rows[this.focus]?.key;
    this.rows = [];
    this.positions.clear();
    const walk = (path: string, level: number) => {
      const entries = this.children.get(path) ?? [];
      for (const [i, entry] of entries.entries()) {
        const key = join(path, entry.name);
        this.positions.set(key, this.rows.length);
        this.rows.push({ entry, key, depth: level, position: i + 1, siblings: entries.length });
        if (this.expanded.has(key) && !this.failures.has(key) && !this.pending.has(key))
          walk(key, level + 1);
      }
    };
    walk("", 0);
    this.viewport.reset(this.rows.length);
    while (path && !this.positions.has(path)) path = dirname(path);
    this.focus = this.positions.get(path) ?? (this.rows.length ? 0 : -1);
    this.paint(!!target || this.host.matches(":focus-visible"));
  }
  private paint(reveal = false) {
    if (this.active)
      this.viewport.update(this.focus, this.positions.get(this.current) ?? -1, reveal);
  }
  private row(i: number) {
    const line = this.rows[i],
      { entry, key, depth } = line;
    const dir = directory(entry.type),
      open = this.expanded.has(key);
    const failure = this.failures.get(key);
    const row = el("div", open ? "file-row open" : "file-row");
    row.style.paddingInlineStart = 10 + depth * 17 + "px";
    row.dataset.path = key;
    row.title = failure ?? key;
    row.setAttribute("role", "treeitem");
    row.setAttribute("aria-level", String(depth + 1));
    row.setAttribute("aria-posinset", String(line.position));
    row.setAttribute("aria-setsize", String(line.siblings));
    row.setAttribute("aria-label", key);
    if (dir) row.setAttribute("aria-expanded", String(open));
    row.append(
      el("span", "toggle", dir && icon(ChevronRight, 14)),
      fileIcon(entry.name, entry.type, open),
      el("span", "row-name", entry.name),
    );
    if (this.pending.has(key)) {
      row.setAttribute("aria-busy", "true");
      row.append(el("span", "spinner"));
    } else if (failure && open) {
      row.setAttribute("aria-description", failure + ". Enter to retry.");
      row.append(el("span", "warning", "Retry"));
    }
    if (this.b) {
      const status = this.statuses.get(key) ?? entry.status;
      if ((!dir || status !== "?") && status !== "=")
        row.append(el("span", "status status-" + status, status));
    }
    row.onclick = () => {
      this.host.focus({ preventScroll: true });
      this.focus = i;
      void this.toggle(line);
    };
    return row;
  }
  private keydown(event: KeyboardEvent) {
    if (!this.rows.length || event.altKey || event.metaKey || event.ctrlKey || event.isComposing)
      return;
    const row = this.rows[this.focus];
    switch (event.key) {
      case "ArrowDown":
        this.focus = Math.min(this.rows.length - 1, this.focus + 1);
        break;
      case "ArrowUp":
        this.focus = Math.max(0, this.focus - 1);
        break;
      case "Home":
        this.focus = 0;
        break;
      case "End":
        this.focus = this.rows.length - 1;
        break;
      case "PageDown":
      case "PageUp": {
        const step = this.viewport.pageSize;
        this.focus = Math.max(
          0,
          Math.min(this.rows.length - 1, this.focus + (event.key === "PageDown" ? step : -step)),
        );
        break;
      }
      case "ArrowRight":
        if (
          directory(row.entry.type) &&
          (!this.expanded.has(row.key) || this.failures.has(row.key))
        )
          void this.toggle(row);
        else if (this.rows[this.focus + 1]?.depth > row.depth) this.focus++;
        break;
      case "ArrowLeft":
        if (this.expanded.has(row.key)) void this.toggle(row, true);
        else if (row.depth) this.focus = this.positions.get(dirname(row.key))!;
        break;
      case "Enter":
        void this.toggle(row);
        break;
      default:
        return;
    }
    event.preventDefault();
    this.paint(true);
  }
}
