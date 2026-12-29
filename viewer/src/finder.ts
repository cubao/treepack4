import { SourceChanged } from "@cubao/treepack4";
import { Search } from "lucide";
import { button, dialog, el, icon, message, notice } from "./dom.js";
import { fileIcon } from "./icons.js";
import { archiveURL, basename, dirname, fuzzy, matchRanges } from "./paths.js";

function pathLabel(path: string, query: string) {
  const name = basename(path);
  const folder = dirname(path);
  const spans = matchRanges(path, query);
  function mark(node: HTMLElement, text: string, offset: number) {
    let previous = 0;
    for (const [start, end] of spans) {
      const a = Math.max(0, start - offset);
      const b = Math.min(text.length, end - offset);
      if (b <= a) continue;
      node.append(text.slice(previous, a), el("mark", "", text.slice(a, b)));
      previous = b;
    }
    node.append(text.slice(previous));
    return node;
  }
  return [
    fileIcon(name),
    mark(el("strong"), name, path.length - name.length),
    mark(el("span", "muted"), folder, 0),
  ];
}

interface SearchOptions {
  files: () => Promise<string[]>;
  choose: (path: string) => void;
  load: (url: string) => void;
  history: () => void;
  reopen?: (query: string) => void;
  query: string;
}

export function search(root: HTMLElement, options: SearchOptions) {
  const { files, choose, load, history, reopen } = options;
  const { inner, modal } = dialog(root, "Find a file", "finder");
  const input = el("input");
  input.type = "search";
  input.value = options.query;
  input.placeholder = "Search names and paths…";
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-label", "Search paths");
  input.setAttribute("aria-autocomplete", "list");
  const list = el("div", "results");
  list.id = "path-results";
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", "Matching paths");
  input.setAttribute("aria-controls", list.id);
  const status = el("div", "search-message");
  const total = el("span", "match-count");
  total.setAttribute("role", "status");
  const close = button("Cancel search", null, () => modal.close(), "close-search", "");
  close.append(el("kbd", "", "Esc"), el("span", "", "Cancel"));
  inner.append(
    el("div", "search-field", icon(Search, 18), input, close),
    list,
    status,
    el(
      "footer",
      "search-foot",
      el("span", "", "↑ ↓ Navigate   ·   ↵ Open   ·   > URL   ·   ? Recent"),
      total,
    ),
  );
  let all: string[] | undefined;
  let failure: { text: string; retry: () => void } | undefined;
  let results: HTMLButtonElement[] = [];
  let index = 0;
  function focus(n: number) {
    results[index]?.classList.remove("current");
    results[index]?.setAttribute("aria-selected", "false");
    index = n;
    const row = results[index];
    row.classList.add("current");
    row.setAttribute("aria-selected", "true");
    input.setAttribute("aria-activedescendant", row.id);
    row.scrollIntoView({ block: "nearest" });
  }
  function hint(text: string, retry?: () => void) {
    results = [];
    total.textContent = "";
    list.replaceChildren();
    list.hidden = true;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    status.replaceChildren(notice(text, retry && button("Retry", null, retry, "subtle")));
  }
  function update() {
    if (!modal.open) return;
    const query = input.value.trim();
    if (query === "?") return hint("Enter to open recent archives");
    if (query.startsWith(">")) return hint("Enter to open this address");
    if (failure) return hint(failure.text, failure.retry);
    if (!all) return hint("Reading directories…");
    if (!all.length) return hint("This archive has no searchable files.");
    const { paths, count } = fuzzy(all, query);
    if (!count) return hint("No matching paths. Try a shorter name or part of a folder.");
    results = paths.map((path, i) => {
      const b = button(
        path,
        null,
        () => {
          modal.close();
          choose(path);
        },
        "match",
        "",
      );
      b.id = "path-match-" + i;
      b.tabIndex = -1;
      b.setAttribute("role", "option");
      b.setAttribute("aria-selected", "false");
      b.append(...pathLabel(path, query));
      return b;
    });
    status.replaceChildren();
    const unit = query ? (count === 1 ? "match" : "matches") : count === 1 ? "file" : "files";
    const shown = paths.length < count ? paths.length + " of " : "";
    total.textContent = shown + count.toLocaleString("en") + " " + unit;
    list.replaceChildren(...results);
    list.hidden = false;
    input.setAttribute("aria-expanded", "true");
    focus(0);
  }
  async function read() {
    failure = undefined;
    update();
    input.focus();
    try {
      all = await files();
    } catch (error) {
      failure = {
        text: message(error),
        retry:
          error instanceof SourceChanged && reopen
            ? () => {
                modal.close();
                reopen(input.value);
              }
            : read,
      };
    }
    update();
  }
  input.oninput = update;
  input.onkeydown = (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    const query = input.value.trim();
    if (e.key === "Escape") {
      e.preventDefault();
      modal.close();
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (query === "?") {
        modal.close();
        history();
      } else if (query.startsWith(">")) {
        try {
          const url = archiveURL(query.slice(1));
          modal.close();
          load(url);
        } catch {
          hint("Enter a valid archive URL after >");
        }
      } else results[index]?.click();
    } else if (["ArrowDown", "ArrowUp"].includes(e.key) && results.length) {
      e.preventDefault();
      focus((index + (e.key === "ArrowDown" ? 1 : -1) + results.length) % results.length);
    }
  };
  void read();
}
