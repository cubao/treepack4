import { directory, type Entry, type Tree } from "@cubao/treepack4";
import { ChevronRight } from "lucide";
import { el, icon, message, notice } from "./dom.js";
import { fileIcon } from "./icons.js";
import { dirname, join, parents, sortEntries } from "./paths.js";
import { merged, type Pair, type Status } from "./compare.js";

interface Line {
  key: string;
  entry: Pair;
  depth: number;
}
const rowHeight = 32;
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
  private surface = el("div", "file-rows");
  private current = "";
  private observer: ResizeObserver;
  readonly expanded = new Set<string>();
  constructor(
    private host: HTMLElement,
    private a: Tree,
    private b: Tree | undefined,
    private choose: (path: string) => void,
    private changed: () => void,
  ) {
    host.setAttribute("role", "tree");
    host.setAttribute("aria-label", "Files");
    host.tabIndex = 0;
    host.onscroll = () => this.paint();
    host.onkeydown = (event) => this.keydown(event);
    host.replaceChildren(this.surface);
    host.scrollTop = 0;
    this.observer = new ResizeObserver(() => this.paint());
    this.observer.observe(host);
  }
  dispose() {
    this.active = false;
    this.epoch++;
    this.observer.disconnect();
    this.host.onscroll = this.host.onkeydown = null;
  }
  async load(path: string, parent?: Pair) {
    const prior = this.pending.get(path);
    if (prior) return prior;
    const load = async () => {
      const [left, right] = await Promise.all([
        !parent || directory(parent.left?.type) ? this.a.listDir(path, { resolveRefs: true }) : [],
        this.b && (!parent || directory(parent.right?.type))
          ? this.b.listDir(path, { resolveRefs: true })
          : [],
      ]);
      const entries: Pair[] = this.b
        ? merged(left, right)
        : sortEntries(left).map((entry) => ({ ...entry, left: entry, status: "?" }));
      this.children.set(path, entries);
      this.failures.delete(path);
      return entries;
    };
    const task = load();
    this.pending.set(path, task);
    try {
      return await task;
    } catch (error) {
      this.failures.set(path, message(error));
      throw error;
    } finally {
      this.pending.delete(path);
    }
  }
  async start(): Promise<Entry[]> {
    const root = await this.load("");
    if (this.active) this.flatten();
    return root;
  }
  async reveal(path: string, extra?: string[]) {
    const epoch = ++this.epoch;
    this.current = path;
    const requests = new Set<string>([
      ...parents(path),
      ...(extra ?? []).flatMap((p) => [...parents(p), p]),
    ]);
    if (extra) this.expanded.clear();
    for (const key of requests) {
      if (!this.active || this.epoch !== epoch) return;
      const parent = this.children
        .get(dirname(key))
        ?.find((e) => join(dirname(key), e.name) === key);
      if (!parent || !directory(parent.type)) continue;
      this.expanded.add(key);
      if (!this.children.has(key)) {
        try {
          await this.load(key, parent);
        } catch {
          /* Display the error inline. */
        }
      }
    }
    if (!this.active || this.epoch !== epoch) return;
    this.flatten();
    this.focus = this.rows.findIndex((row) => row.key === path);
    this.scroll();
  }
  collapse() {
    this.epoch++;
    this.expanded.clear();
    this.focus = -1;
    this.flatten();
    this.changed();
  }
  status(path: string, value: Status) {
    this.statuses.set(path, value);
    this.paint();
  }
  private async toggle(line: Line) {
    const { entry, key } = line;
    if (!directory(entry.type)) {
      this.choose(key);
      return;
    }
    this.epoch++;
    if (this.expanded.has(key)) this.expanded.delete(key);
    else {
      this.expanded.add(key);
      if (!this.children.has(key) || this.a.version === "live" || this.b?.version === "live") {
        this.failures.delete(key);
        const task = this.load(key, entry);
        this.flatten();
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
  private flatten() {
    this.rows = [];
    const walk = (path: string, level: number) => {
      for (const entry of this.children.get(path) ?? []) {
        const key = join(path, entry.name);
        this.rows.push({ entry, key, depth: level });
        if (this.expanded.has(key) && !this.failures.has(key)) walk(key, level + 1);
      }
    };
    walk("", 0);
    if (!this.rows.length) {
      this.surface.style.height = "";
      this.surface.replaceChildren(notice("This archive is empty."));
    } else {
      this.surface.style.height = this.rows.length * rowHeight + "px";
      this.paint();
    }
  }
  private scroll() {
    const top = this.focus * rowHeight;
    if (
      top >= 0 &&
      (top < this.host.scrollTop || top + rowHeight > this.host.scrollTop + this.host.clientHeight)
    )
      this.host.scrollTop = Math.max(0, top - this.host.clientHeight / 2);
    this.paint();
  }
  private paint() {
    if (!this.rows.length || !this.active) return;
    const first = Math.max(0, Math.floor(this.host.scrollTop / rowHeight) - 6);
    const last = Math.min(
      this.rows.length,
      Math.ceil((this.host.scrollTop + this.host.clientHeight) / rowHeight) + 6,
    );
    const fragment = document.createDocumentFragment();
    this.host.removeAttribute("aria-activedescendant");
    for (let i = first; i < last; i++) {
      const line = this.rows[i],
        { entry, key, depth } = line;
      const dir = directory(entry.type),
        open = this.expanded.has(key);
      const failure = this.failures.get(key);
      const active = this.current === key;
      const row = el(
        "div",
        "file-row" +
          (active ? " selected" : "") +
          (i === this.focus ? " focused" : "") +
          (open ? " open" : ""),
      );
      row.id = "tree-row-" + i;
      row.style.transform = "translateY(" + i * rowHeight + "px)";
      row.style.paddingInlineStart = 10 + depth * 17 + "px";
      row.dataset.path = key;
      row.title = failure ?? key;
      row.setAttribute("role", "treeitem");
      row.setAttribute("aria-level", String(depth + 1));
      row.setAttribute("aria-selected", String(active));
      row.setAttribute("aria-label", key);
      if (i === this.focus) this.host.setAttribute("aria-activedescendant", row.id);
      if (dir) row.setAttribute("aria-expanded", String(open));
      row.append(
        el("span", "toggle", dir && icon(ChevronRight, 14)),
        fileIcon(entry.name, entry.type, open),
        el("span", "row-name", entry.name),
      );
      if (this.pending.has(key)) row.append(el("span", "spinner"));
      else if (failure && open) row.append(el("span", "warning", "!"));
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
      fragment.append(row);
    }
    this.surface.replaceChildren(fragment);
  }
  private keydown(event: KeyboardEvent) {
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
      case "ArrowRight":
        if (row && directory(row.entry.type) && !this.expanded.has(row.key)) void this.toggle(row);
        else if (row && this.rows[this.focus + 1]?.depth > row.depth) this.focus++;
        break;
      case "ArrowLeft":
        if (row && this.expanded.has(row.key)) void this.toggle(row);
        else if (row) this.focus = this.rows.findIndex((r) => r.key === dirname(row.key));
        break;
      case "Enter":
        if (row) void this.toggle(row);
        break;
      default:
        return;
    }
    event.preventDefault();
    this.scroll();
  }
}
