import { SourceChanged } from "@cubao/treepack4";
import {
  Archive as Package,
  BookOpen,
  ChevronRight,
  ChevronsDownUp,
  CircleHelp,
  Copy,
  Download,
  FolderOpen,
  GitCompareArrows,
  Info,
  List,
  LockKeyhole,
  MessageSquareText,
  Moon,
  PanelLeft,
  RefreshCw,
  Search,
  Sun,
  X,
} from "lucide";
import styles from "./styles.js";
import { button, download, el, icon, message, notice, Scope, stored } from "./dom.js";
import {
  address,
  hashState,
  label,
  writeHash,
  type Archive,
  type LoadOptions,
  type ViewerOptions,
  type ViewerSource,
} from "./navigation.js";
import {
  basename,
  cleanPath,
  extension,
  initialFile,
  pretty,
  size,
  version,
  type Panel,
  type Theme,
} from "./paths.js";
import { type DiffMode, type Pair, compare } from "./compare.js";
import { openDialog, shortcuts, unlock, type Recent } from "./dialogs.js";
import { fileIcon, logo } from "./icons.js";
import { hexPane } from "./bytes.js";
import { FileSelection } from "./selection.js";
import { search } from "./finder.js";
import { Opening } from "./opening.js";
import { directoryEntries, FileTree } from "./tree.js";
import { preview } from "./preview.js";
import { notes, review } from "./notes.js";

interface OpenBehavior {
  method?: "push" | "replace";
  retain?: boolean;
  after?: (tree: FileTree) => void;
}

const noop = () => {};
const isInput = (item: EventTarget | undefined) =>
  item instanceof HTMLElement &&
  (item.matches("textarea,input,select") ||
    item.isContentEditable ||
    item.closest(".monaco-editor"));
export class Viewer {
  readonly ready: Promise<void>;
  private readonly lifetime = new Scope();
  private pending?: Opening;
  private display = new Scope();
  private selection = new FileSelection();
  private revision = 0;
  private current?: Archive;
  private other?: Archive;
  private tree?: FileTree;
  private history: Recent[] = [];
  private sessions = new Map<ViewerSource, ReturnType<typeof notes>>();
  private copied?: number;
  private mode: DiffMode = "split";
  private panel: Panel = "preview";
  private highlight = "";
  private anchor = "";
  private theme: Theme;
  private wide = true;
  private sidebar = true;
  private outline = false;
  private reviewing = false;
  private root = el("div", "tp");
  private title = el("div", "archive-title");
  private tools = el("header", "topbar");
  private list = el("div", "files");
  private status = el("footer", "tree-status");
  private bar = el("div", "file-bar");
  private content = el("div", "content");
  private details = el("aside", "review");
  private toast = el("div", "toast");
  private searchButton = button("Find a file", Search, () => this.find(), "find", "Find a file");
  private compareButton = button(
    "Compare archives",
    GitCompareArrows,
    () => this.ask(true),
    "action",
    "Compare",
  );
  private notesButton = button(
    "Toggle notes",
    MessageSquareText,
    () => this.toggleNotes(),
    "action",
    "Notes",
  );
  private themeButton = button("Switch theme", Moon, () => this.toggleTheme());
  private sidebarButton = button("Toggle file tree", PanelLeft, () => this.toggleSidebar());
  private compact = el("button", "scrim");
  private shadow: ShadowRoot;

  constructor(
    private readonly host: HTMLElement,
    private readonly opts: ViewerOptions = {},
  ) {
    this.shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
    if (this.shadow.querySelector(".tp"))
      throw new Error("A viewer is already mounted on this element.");
    const system = matchMedia("(prefers-color-scheme: dark)");
    const last = stored("theme");
    this.theme =
      opts.theme && opts.theme !== "system"
        ? opts.theme
        : !opts.theme && (last === "light" || last === "dark")
          ? last
          : system.matches
            ? "dark"
            : "light";
    this.wide = host.clientWidth > 760;
    this.sidebar = opts.sidebar ?? this.wide;
    this.outline = opts.toc ?? false;
    this.reviewing = opts.review ?? false;
    this.layout();
    const state = opts.useHash ? hashState(location.hash) : undefined;
    if (state) this.settings(state);
    const initial = state?.source ?? opts.source;
    const base: LoadOptions = state?.source ? {} : opts;
    const right = state?.right ?? opts.compareWith;
    const args: LoadOptions = {
      name: base.name,
      live: state?.live ?? base.live,
      passcode: base.passcode,
      path: state?.path ?? base.path,
      expanded: state?.expanded ?? base.expanded,
      preview: state?.preview ?? base.preview,
      anchor: state?.anchor ?? base.anchor,
      highlight: state?.highlight ?? base.highlight,
    };
    if (initial) {
      this.ready = this.load(
        initial,
        args,
        right,
        state?.right ? { live: state.rightLive } : opts.right,
        { method: "replace" },
      );
    } else {
      this.welcome();
      this.ready = Promise.resolve();
    }
    void this.ready.catch(noop);
  }
  get path() {
    return this.selection.path;
  }
  get reader() {
    return this.current?.tree;
  }
  get comparing() {
    return !!this.other;
  }
  private layout() {
    const heading = button("Archive details", null, () => this.goto(""), "wordmark", "");
    heading.append(logo(), el("span", "", "TreePack"));
    this.root.tabIndex = -1;
    this.root.dataset.theme = this.theme;
    this.title.append(el("span", "muted", "Viewer"));
    this.searchButton.append(
      el("kbd", "", /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ K" : "Ctrl K"),
    );
    this.tools.append(
      heading,
      this.sidebarButton,
      el("span", "rule"),
      this.title,
      this.searchButton,
      this.compareButton,
      this.notesButton,
      this.themeButton,
      button("Open archive", FolderOpen, () => this.ask(), "primary open-button", "Open"),
    );
    const side = el(
      "aside",
      "sidebar",
      el(
        "header",
        "section-head",
        el("strong", "", "Files"),
        button("Collapse all folders", ChevronsDownUp, () => this.tree?.collapse()),
        button("Archive information", Info, () => this.goto("")),
        button("Close file tree", X, () => this.toggleSidebar(), "icon mobile-only"),
      ),
      this.list,
      this.status,
    );
    const grip = el("div", "grip");
    grip.setAttribute("role", "separator");
    grip.setAttribute("aria-orientation", "vertical");
    grip.setAttribute("aria-label", "Resize file tree");
    grip.tabIndex = 0;
    const width = (px: number) => {
      const n = Math.floor(Math.max(200, Math.min(px, this.host.clientWidth * 0.55 || 440, 640)));
      this.root.style.setProperty("--tree-width", n + "px");
      grip.setAttribute("aria-valuenow", String(n));
      return n;
    };
    const remembered = Number(stored("sidebar-width"));
    if (remembered > 0) width(remembered);
    grip.onpointerdown = (ev) => {
      grip.setPointerCapture(ev.pointerId);
      this.root.classList.add("resizing");
    };
    grip.onpointermove = (ev) => {
      if (grip.hasPointerCapture(ev.pointerId))
        width(ev.clientX - this.root.getBoundingClientRect().left);
    };
    grip.onlostpointercapture = () => {
      this.root.classList.remove("resizing");
      stored("sidebar-width", String(side.clientWidth));
    };
    grip.onkeydown = (e) => {
      if (e.key === "ArrowLeft" || e.key === "ArrowRight")
        stored(
          "sidebar-width",
          String(width(side.clientWidth + (e.key === "ArrowLeft" ? -20 : 20))),
        );
    };
    this.compact.type = "button";
    this.compact.setAttribute("aria-label", "Dismiss sidebar");
    this.compact.onclick = () => {
      this.sidebar = false;
      this.reviewing = false;
      this.refresh();
    };
    const stage = el("main", "stage", this.bar, this.content);
    this.toast.setAttribute("role", "status");
    this.root.append(
      this.tools,
      el("div", "workspace", this.compact, side, grip, stage, this.details),
      this.toast,
    );
    this.shadow.replaceChildren(el("style", "", styles), this.root);
    this.status.append(button("Keyboard shortcuts", CircleHelp, () => shortcuts(this.root)));
    const { signal } = this.lifetime;
    const observer = new ResizeObserver(() => {
      const wide = this.host.clientWidth > 760;
      if (wide !== this.wide) {
        this.wide = wide;
        this.sidebar = wide;
        this.refresh();
      }
      this.root.classList.toggle("compact", !this.wide);
    });
    observer.observe(this.host);
    this.lifetime.defer(() => observer.disconnect());
    const target = this.opts.globalShortcuts ? window : this.root;
    target.addEventListener("keydown", this.keydown as EventListener, { signal });
    this.root.addEventListener("dragover", (e) => {
      if (e.dataTransfer?.types.includes("Files")) {
        e.preventDefault();
        this.root.classList.add("dragging");
      }
    });
    this.root.addEventListener("dragleave", (e) => {
      if (!this.root.contains(e.relatedTarget as Node)) this.root.classList.remove("dragging");
    });
    this.root.addEventListener("drop", (e) => {
      this.root.classList.remove("dragging");
      const file = e.dataTransfer?.files[0];
      if (!file) return;
      e.preventDefault();
      const comparing = this.root.querySelector("dialog[aria-label='Compare archives']") !== null;
      this.root.querySelector("dialog")?.close();
      this.userLoad(file, {}, comparing);
    });
    if (this.opts.useHash)
      window.addEventListener("hashchange", () => void this.restore().catch(noop), { signal });
    this.refresh(false);
  }
  private welcome() {
    this.content.replaceChildren(
      el(
        "div",
        "welcome",
        logo(),
        el("h2", "", "Open a TreePack archive"),
        el("p", "", "Drop a local file here or connect to an archive URL or a live directory."),
        button("Choose an archive", FolderOpen, () => this.ask(), "primary", "Choose an archive"),
      ),
    );
  }
  private toastText(text: string) {
    clearTimeout(this.copied);
    this.toast.textContent = text;
    this.copied = window.setTimeout(() => {
      this.toast.textContent = "";
    }, 2400);
  }
  private showStatus() {
    const a = this.current;
    if (!a) return;
    const detail = a.tree.version === "live" ? "Live session" : size(a.tree.size);
    const dot = el("span", "online");
    const summary = el("span", "", dot, detail);
    summary.title = size(a.tree.bytesRead) + " read";
    this.status.replaceChildren(
      summary,
      button("Keyboard shortcuts", CircleHelp, () => shortcuts(this.root)),
    );
    this.title.replaceChildren(el("strong", "", a.name), el("span", "version", version(a.tree)));
    if (a.tree.encrypted) this.title.append(icon(LockKeyhole, 14));
    if (this.other)
      this.title.append(icon(GitCompareArrows, 14), el("strong", "", this.other.name));
  }
  private refresh(sync = true) {
    this.root.dataset.theme = this.theme;
    this.root.classList.toggle("hide-tree", !this.sidebar);
    this.root.classList.toggle("compact", !this.wide);
    this.root.classList.toggle("outline-open", this.outline);
    this.root.classList.toggle("review-open", this.reviewing && !!this.current);
    this.sidebarButton.setAttribute("aria-expanded", String(this.sidebar));
    this.notesButton.setAttribute("aria-pressed", String(this.reviewing));
    this.compareButton.setAttribute("aria-pressed", String(this.comparing));
    this.searchButton.disabled =
      this.notesButton.disabled =
      this.compareButton.disabled =
        !this.current;
    this.themeButton.replaceChildren(icon(this.theme === "dark" ? Sun : Moon));
    this.bar
      .querySelector('[aria-label="Document outline"]')
      ?.setAttribute("aria-pressed", String(this.outline));
    this.showStatus();
    if (sync) this.sync("replace");
  }
  private settings(state: ReturnType<typeof hashState>) {
    this.sidebar = state.sidebar ?? this.sidebar;
    this.reviewing = state.review ?? this.reviewing;
    this.outline = state.toc ?? this.outline;
    this.mode = state.mode;
    if (this.reviewing && !this.wide) this.sidebar = false;
    this.refresh(false);
  }
  private sync(method: "replace" | "push") {
    if (!this.opts.useHash || !this.current) return;
    const hash = writeHash({
      source: address(this.current.source),
      right: address(this.other?.source),
      live: this.current.live,
      rightLive: this.other?.live,
      path: this.path,
      highlight: this.highlight,
      anchor: this.anchor,
      preview: this.panel === "source" ? false : undefined,
      sidebar: this.sidebar,
      toc: this.outline,
      review: this.reviewing,
      expanded: [...(this.tree?.expanded ?? [])],
      mode: this.mode,
    });
    if (hash !== location.hash) {
      try {
        if (method === "push") history.pushState(history.state, "", hash);
        else history.replaceState(history.state, "", hash);
      } catch {
        /* Embedders may disallow history writes. */
      }
    }
  }
  private async restore() {
    const state = hashState(location.hash);
    this.settings(state);
    const source = state.source ?? this.opts.source ?? this.current?.source;
    if (!source) return;
    if (
      (state.source && state.source !== address(this.current?.source)) ||
      address(this.other?.source) !== (state.right ?? "") ||
      !!state.live !== !!this.current?.live ||
      !!state.rightLive !== !!this.other?.live
    ) {
      return this.load(
        source,
        state,
        state.right,
        { live: state.rightLive },
        { method: "replace" },
      );
    }
    await this.navigate(state.path ?? "", { ...state, expanded: state.expanded ?? [] }, "replace");
  }
  private keydown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || this.root.querySelector("dialog[open]")) return;
    const target = event.composedPath()[0];
    if (isInput(target) || event.altKey) return;
    const key = event.key.toLowerCase();
    if (event.ctrlKey || event.metaKey) {
      if (key === "k") this.find();
      else if (key === "b") this.toggleSidebar();
      else return;
    } else if (key === "?" || key === "f1") shortcuts(this.root);
    else if (key === " " && !(target instanceof HTMLButtonElement)) this.find();
    else if (key === "r") this.toggleNotes();
    else if (key === "t") this.toggleOutline();
    else if (key === "d") this.ask(true);
    else if (key === "escape" && this.reviewing) this.toggleNotes();
    else if (key === "escape" && !this.wide && this.sidebar) this.toggleSidebar();
    else return;
    event.preventDefault();
  };
  private toggleTheme() {
    this.theme = this.theme === "light" ? "dark" : "light";
    stored("theme", this.theme);
    this.refresh();
    if (this.content.querySelector(".monaco-editor")) void this.present(this.panel);
  }
  private toggleSidebar() {
    this.sidebar = !this.sidebar;
    if (!this.wide && this.sidebar) this.reviewing = false;
    this.refresh();
  }
  private toggleOutline() {
    this.outline = !this.outline;
    this.refresh();
  }
  private toggleNotes() {
    if (!this.current) return;
    this.reviewing = !this.reviewing;
    if (!this.wide && this.reviewing) this.sidebar = false;
    if (this.reviewing) this.drawNotes();
    this.refresh();
  }
  private drawNotes() {
    if (!this.reviewing || !this.current) return;
    const source = this.current.source;
    if (!this.sessions.has(source)) this.sessions.set(source, notes());
    review(this.details, {
      state: this.sessions.get(source)!,
      path: this.path,
      close: () => this.toggleNotes(),
      quote: () => {
        const selected =
          (
            this.shadow as ShadowRoot & { getSelection?: () => Selection | null }
          ).getSelection?.() ?? window.getSelection();
        return selected?.anchorNode && this.content.contains(selected.anchorNode)
          ? selected.toString()
          : "";
      },
      go: async (path, quote) => {
        if (path !== this.path) await this.select(path);
        if (!this.wide) this.toggleNotes();
        if (!quote) return;
        const match = Array.from(
          this.content.querySelectorAll("p,li,td,blockquote,h1,h2,h3,h4"),
        ).find((el) => el.textContent?.includes(quote));
        if (!match) {
          this.toastText("Quoted text was not found.");
          return;
        }
        match.scrollIntoView({ block: "center" });
        match.animate([{ backgroundColor: "#f7ce69" }, { backgroundColor: "transparent" }], {
          duration: 1800,
        });
      },
    });
  }
  private ask(comparing = false) {
    openDialog(
      this.root,
      (source, live, path) => this.userLoad(source, { live, path }, comparing),
      this.history,
      comparing ? this.current?.name : undefined,
    );
  }
  private userLoad(source: ViewerSource, settings: LoadOptions, comparing = false) {
    void (
      comparing && this.current ? this.compare(source, settings) : this.open(source, settings)
    ).catch(noop);
  }
  private get canReopen() {
    return !!(address(this.current?.source) || address(this.other?.source));
  }
  private reopen(after?: (tree: FileTree) => void) {
    const a = this.current,
      b = this.other;
    if (!a || !this.tree) return;
    void this.load(
      a.source,
      {
        name: a.name,
        live: a.live,
        path: this.path,
        expanded: [...this.tree.expanded],
        preview: this.panel !== "source",
        anchor: this.anchor,
        highlight: this.highlight,
      },
      b?.source,
      { name: b?.name, live: b?.live },
      { method: "replace", after },
    ).catch(noop);
  }
  private find(query = "") {
    const tree = this.tree;
    if (!tree) return;
    search(this.root, {
      query,
      files: () => tree.paths(),
      choose: (path) => this.goto(path),
      load: (url) => this.userLoad(url, {}),
      history: () => this.ask(),
      reopen: this.canReopen ? (value) => this.reopen(() => this.find(value)) : undefined,
    });
  }
  async open(source: ViewerSource, options: LoadOptions = {}) {
    await this.load(source, options);
  }
  async compare(right: ViewerSource, options: LoadOptions = {}) {
    if (!this.current) throw new Error("Open the left archive first.");
    const { source, name, live } = this.current;
    await this.load(
      source,
      { name, live, path: this.path, expanded: [...(this.tree?.expanded ?? [])] },
      right,
      options,
      { retain: true },
    );
  }
  async closeComparison() {
    if (!this.current || !this.other) return;
    const { source, name, live } = this.current;
    await this.load(
      source,
      { name, live, path: this.path, expanded: [...(this.tree?.expanded ?? [])] },
      undefined,
      {},
      { retain: true },
    );
  }
  async select(path: string, opts: Pick<LoadOptions, "preview" | "anchor" | "highlight"> = {}) {
    if (!this.current) throw new Error("Open an archive first.");
    await this.navigate(path, opts, "push");
  }
  private goto(path: string, anchor = "") {
    if (!this.wide) this.sidebar = false;
    const line = /^L?(\d+)$/.exec(anchor);
    if (path === this.path && anchor && !line) {
      const heading = Array.from(this.content.querySelectorAll("[id]")).find(
        (node) => node.id === anchor,
      );
      if (heading) {
        this.anchor = anchor;
        heading.scrollIntoView({ block: "start" });
        this.sync("push");
        return;
      }
    }
    if (this.current)
      void this.select(
        path,
        line ? { highlight: [line[1], 1, line[1], 1].join(","), preview: false } : { anchor },
      ).catch(noop);
  }
  private cancelOpening() {
    this.pending?.cancel();
    this.pending = undefined;
  }
  private resume() {
    return this.navigate(
      this.path,
      {
        preview: this.panel !== "source",
        anchor: this.anchor,
        highlight: this.highlight,
      },
      "replace",
    );
  }
  private async load(
    source: ViewerSource,
    settings: LoadOptions,
    right?: ViewerSource,
    other: LoadOptions = {},
    { method = "push", retain = false, after }: OpenBehavior = {},
  ) {
    if (!this.lifetime.active) throw new Error("Viewer destroyed.");
    this.cancelOpening();
    const pending = new Opening(
      [this.current, this.other],
      this.opts,
      retain,
      (name, retry, signal) => unlock(this.root, name, retry, signal),
    );
    this.pending = pending;
    this.revision++;
    this.display.dispose();
    this.bar.replaceChildren();
    this.content.replaceChildren(notice("Opening " + label(source) + "…"));
    let a: Archive, b: Archive | undefined, entries: Pair[];
    try {
      a = await pending.open(source, settings, right ? "left" : "view");
      b = right ? await pending.open(right, other, "right") : undefined;
      if (this.pending !== pending) return;
      entries = await directoryEntries(a.tree, b?.tree);
    } catch (error) {
      if (this.pending !== pending) return;
      this.cancelOpening();
      if (error instanceof DOMException && error.name === "AbortError") {
        if (this.current) await this.resume();
        else this.welcome();
        return;
      }
      this.fail(
        error,
        () => {
          void this.load(
            source,
            { ...settings, passcode: undefined },
            right,
            { ...other, passcode: undefined },
            { method, retain: retain && !(error instanceof SourceChanged), after },
          ).catch(noop);
        },
        this.current ? () => void this.resume().catch(noop) : undefined,
      );
      throw error;
    }
    if (this.pending !== pending) return;
    pending.commit(a, b);
    this.pending = undefined;
    this.root.querySelector<HTMLDialogElement>("dialog.finder[open]")?.close();
    this.current = a;
    this.other = b;
    this.tree?.dispose();
    this.selection = new FileSelection();
    this.tree = new FileTree(
      this.list,
      a.tree,
      b?.tree,
      entries,
      (path) => this.goto(path),
      () => this.refresh(),
      this.canReopen ? (path) => this.reopen((tree) => tree.focusPath(path)) : undefined,
    );
    this.refresh(false);
    let path = settings.path === undefined ? initialFile(entries) : cleanPath(settings.path);
    if (!b && path.startsWith("index/") && !entries.some((e) => e.name === "index"))
      path = path.slice(6);
    this.history = [
      { source: a.source, name: a.name, path, live: a.live },
      ...this.history.filter((entry) => entry.source !== a.source),
    ].slice(0, 12);
    const navigation = this.navigate(path, settings, method);
    const revision = this.revision;
    try {
      await navigation;
    } finally {
      // A refreshed root can be searchable even if the old selection disappeared.
      if (revision === this.revision) after?.(this.tree);
    }
  }
  private fail(error: unknown, retry: () => void, back?: () => void) {
    this.content.replaceChildren(
      notice(
        message(error),
        el(
          "div",
          "row recovery",
          button("Retry", RefreshCw, retry, "subtle", "Retry"),
          button(
            "Open another archive",
            FolderOpen,
            () => this.ask(),
            "subtle",
            "Open another archive",
          ),
          back && button("Return to archive", null, back, "subtle"),
        ),
      ),
    );
    this.opts.onError?.(error);
  }
  private async navigate(rawPath: string, settings: LoadOptions, method: "push" | "replace") {
    if (!this.current || !this.tree || !this.lifetime.active) return;
    this.cancelOpening();
    const path = cleanPath(rawPath);
    const id = ++this.revision;
    this.display.dispose();
    this.display = new Scope();
    this.highlight = settings.highlight ?? "";
    this.anchor = settings.anchor ?? "";
    this.selection = new FileSelection(path);
    this.panel = settings.preview === false ? "source" : "preview";
    this.content.replaceChildren(notice("Loading…"));
    this.toolbar();
    this.refresh(false);
    this.drawNotes();
    const tree = this.tree;
    const { tree: reader } = this.current;
    const valid = () => this.lifetime.active && id === this.revision;
    try {
      const reveal = tree.reveal(path, settings.expanded);
      if (this.other) {
        const a = this.current,
          b = this.other;
        await Promise.all([
          reveal,
          compare(this.content, {
            left: [a.tree, a.name],
            right: [b.tree, b.name],
            path,
            scope: this.display,
            mode: this.mode,
            change: (mode) => {
              this.mode = mode;
              this.sync("replace");
            },
            status: (value) => tree.status(path, value),
            swap: () => {
              void this.load(
                b.source,
                { name: b.name, live: b.live, path, expanded: [...tree.expanded] },
                a.source,
                { name: a.name, live: a.live },
                { retain: true },
              ).catch(noop);
            },
            close: () => {
              void this.closeComparison().catch(noop);
            },
          }),
        ]);
      } else if (!path) {
        await reveal;
        if (valid()) this.metadata();
      } else {
        const [info] = await Promise.all([reader.stat(path, { resolveRefs: true }), reveal]);
        if (!valid()) return;
        if (!info) throw new Error("Path not found — " + path);
        await this.selection.load(reader, info, valid, this.opts.autoLoadLimit);
        if (!valid()) return;
        const source = settings.preview === false && this.selection.data;
        await this.present(source ? "source" : this.selection.tabs[0][0], false);
      }
      if (!valid()) return;
      const item = this.history.find((entry) => entry.source === this.current?.source);
      if (item) item.path = path;
      this.refresh(false);
      this.sync(method);
      this.opts.onSelect?.(path);
      this.host.dispatchEvent(new CustomEvent("treepack-select", { detail: { path } }));
    } catch (error) {
      if (!valid()) return;
      this.toolbar();
      this.readError(error);
      this.sync(method);
      throw error;
    }
  }
  private readError(error: unknown) {
    const path = this.path;
    if (error instanceof SourceChanged) {
      this.tree?.invalidate(error);
      this.display.dispose();
      this.selection = new FileSelection(path);
      this.toolbar();
    }
    this.fail(error, () => {
      if (error instanceof SourceChanged && this.canReopen) this.reopen();
      else this.goto(path);
    });
  }
  private async loadFull(save: boolean) {
    const selection = this.selection;
    if (!this.current || !selection.pages) return;
    this.display.dispose();
    const scope = (this.display = new Scope());
    this.content.replaceChildren(notice("Loading " + size(selection.pages.length) + "…"));
    try {
      const data = await selection.full(this.current.tree);
      if (!scope.active) return;
      if (save) download(data, basename(selection.path));
      else selection.show(data);
      this.showStatus();
      await this.present(save ? this.panel : selection.tabs[0][0]);
    } catch (e) {
      if (scope.active) this.readError(e);
    }
  }
  private toolbar() {
    const { path, info, data, pages } = this.selection;
    const trail = el("div", "trail");
    if (!path) trail.append(icon(Package, 16), el("strong", "", "Archive details"));
    else {
      trail.append(fileIcon(basename(path), info?.type));
      const parts = path.split("/");
      parts.forEach((name, i) => {
        if (i === parts.length - 1) trail.append(el("strong", "", name));
        else trail.append(el("span", "", name), icon(ChevronRight, 14));
      });
      trail.title = path;
    }
    this.bar.replaceChildren(trail);
    if (!this.other && path) {
      if (data || pages)
        this.bar.append(el("span", "muted file-size", size(data?.length ?? pages?.length)));
      if (info) {
        const switches = el("div", "tabs");
        for (const [id, title] of this.selection.tabs) {
          const b = button(title, null, () => void this.present(id), "tab");
          b.setAttribute("aria-pressed", String(this.panel === id));
          switches.append(b);
        }
        this.bar.append(switches);
      }
      if (this.panel === "preview" && ["md", "markdown", "mdown"].includes(extension(path))) {
        const b = button("Document outline", List, () => this.toggleOutline());
        b.setAttribute("aria-pressed", String(this.outline));
        this.bar.append(b);
      }
      this.bar.append(
        button(
          "Copy path",
          Copy,
          async () => {
            try {
              await navigator.clipboard.writeText(path);
              this.toastText("Path copied");
            } catch {
              this.toastText("Clipboard unavailable");
            }
          },
          "icon copy-path",
        ),
      );
      if (this.selection.canLoad)
        this.bar.append(
          button("Download file", Download, () =>
            data ? download(data, basename(path)) : void this.loadFull(true),
          ),
        );
    }
  }
  private metadata() {
    const { tree, name } = this.current!;
    const fields: Record<string, string> = {
      Format: version(tree),
      Size: size(tree.size),
      Encryption: tree.encrypted ? "Encrypted" : "None",
    };
    if (tree.generation !== null) fields.Generation = String(tree.generation);
    this.content.replaceChildren(this.properties(name, fields, tree.meta));
  }
  private properties(title: string, fields: Record<string, string>, data: unknown) {
    const grid = el("dl", "properties");
    for (const [key, value] of Object.entries(fields))
      grid.append(el("dt", "", key), el("dd", "", value));
    const box = el("div", "property-card", icon(BookOpen, 24), el("h2", "", title), grid);
    if (data && Object.keys(data).length)
      box.append(el("h3", "", "Metadata"), el("pre", "", pretty(data)));
    else box.append(el("p", "muted", "No custom metadata"));
    return el("div", "property-view", box);
  }
  private async present(panel: Panel, sync = true) {
    const { data, path, info, pages } = this.selection;
    if (!this.current || !path || !info) return;
    this.display.dispose();
    const scope = (this.display = new Scope());
    const tree = this.current.tree;
    this.panel = panel;
    this.toolbar();
    if (sync) this.sync("replace");
    if (pages && panel === "source") {
      try {
        await hexPane(this.content, pages, scope, {
          load: this.selection.canLoad ? () => void this.loadFull(false) : undefined,
          limit: pages.limit,
          update: () => this.showStatus(),
          error: (e) => this.readError(e),
        });
      } catch (e) {
        if (!scope.active) return;
        if (!sync) throw e;
        this.readError(e);
      }
      return;
    }
    if (!data || panel === "properties") {
      const fields: Record<string, string> = { Path: path, Type: info.type };
      if (info.range) {
        fields.Offset = String(info.range[0]);
        fields.Stored = size(info.range[1] - info.range[0]);
        fields.Compression = info.compressed ? "Zstandard" : "None";
      }
      if (data || info.original_size !== undefined)
        fields.Original = size(data?.length ?? info.original_size);
      if (info.target) fields.Target = info.target;
      this.content.replaceChildren(this.properties(basename(path), fields, info));
      return;
    }
    const view = el("div", "preview", notice("Rendering…"));
    this.content.replaceChildren(view);
    try {
      await preview(view, data, panel, {
        path,
        scope,
        theme: this.theme,
        root: this.root,
        anchor: this.anchor,
        highlight: this.highlight,
        decodeGeobuf: this.opts.decodeGeobuf,
        load: (s) => tree.readFile(s, { resolveRefs: true }),
        go: (p, a) => this.goto(p, a),
        selected: (range) => {
          if (scope.active) {
            this.highlight = range;
            this.sync("replace");
          }
        },
      });
      if (scope.active) this.showStatus();
    } catch (e) {
      if (scope.active) {
        view.replaceChildren(
          notice(
            message(e),
            button(
              "View source bytes or text",
              null,
              () => void this.present("source"),
              "subtle",
              "Open source",
            ),
          ),
        );
        this.opts.onError?.(e);
      }
    }
  }
  destroy() {
    if (!this.lifetime.active) return;
    this.cancelOpening();
    this.revision++;
    this.lifetime.dispose();
    this.display.dispose();
    this.tree?.dispose();
    for (const archive of new Set([this.current, this.other])) archive?.release();
    this.current = this.other = undefined;
    this.tree = undefined;
    this.selection = new FileSelection();
    this.sessions.clear();
    this.history.length = 0;
    clearTimeout(this.copied);
    for (const modal of this.root.querySelectorAll("dialog")) modal.close();
    this.shadow.replaceChildren();
  }
}
