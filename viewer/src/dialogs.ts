import { ArrowUpRight, FileUp, FolderOpen, LockKeyhole, Search } from "lucide";
import { button, dialog, el, icon, message, notice } from "./dom.js";
import { archiveURL, basename, dirname, fromURL, fuzzy } from "./paths.js";
import { fileIcon } from "./icons.js";
import type { ViewerSource } from "./navigation.js";

export function shortcuts(root: HTMLElement) {
  const { inner } = dialog(root, "Keyboard shortcuts");
  const keys = [
    ["Find a file", "Space"],
    ["Find a file", "⌘ / Ctrl K"],
    ["Toggle file tree", "⌘ / Ctrl B"],
    ["Move in the tree", "↑ ↓  Home  End"],
    ["Expand / collapse", "→ ←"],
    ["Open or retry", "Enter"],
    ["Document outline", "T"],
    ["Notes", "R"],
    ["Compare archives", "D"],
    ["Shortcuts", "?"],
    ["Dismiss", "Esc"],
    ["Wrap code", "Alt Z"],
    ["Toggle minimap", "⌘ / Ctrl M"],
  ];
  for (const [label, key] of keys) inner.append(el("div", "shortcut", label, el("kbd", "", key)));
}

export function unlock(root: HTMLElement, name: string, retry: boolean, signal: AbortSignal) {
  return new Promise<string | undefined>((resolve) => {
    const { modal, inner } = dialog(root, "Unlock archive");
    const pass = el("input");
    pass.type = "password";
    pass.required = true;
    pass.autocomplete = "off";
    pass.placeholder = "Passcode";
    pass.setAttribute("aria-label", "Passcode");
    const submit = button("Unlock", LockKeyhole, () => {}, "primary", "Unlock");
    submit.type = "submit";
    const form = el(
      "form",
      "form",
      el("strong", "filename", name),
      retry && el("span", "warning", "Passcode rejected or archive damaged."),
      pass,
      submit,
    );
    form.onsubmit = (e) => {
      e.preventDefault();
      if (pass.value) {
        resolve(pass.value);
        pass.value = "";
        modal.close();
      }
    };
    inner.append(form);
    pass.focus();
    const cancel = () => modal.close();
    signal.addEventListener("abort", cancel, { once: true });
    modal.onclose = () => {
      pass.value = "";
      signal.removeEventListener("abort", cancel);
      resolve(undefined);
    };
  });
}
export interface Recent {
  name: string;
  source: ViewerSource;
  live: boolean;
  path: string;
}
export function openDialog(
  root: HTMLElement,
  load: (s: ViewerSource, live: boolean, path?: string) => void,
  recents: Recent[],
  left?: string,
) {
  const { modal, inner } = dialog(root, left ? "Compare archives" : "Open archive");
  const area = el(
    "div",
    "drop-target",
    icon(FileUp, 24),
    el("strong", "", "Choose a local file"),
    el("span", "muted", "or drop a TreePack archive here"),
  );
  const input = el("input");
  input.type = "file";
  input.hidden = true;
  input.onchange = () => {
    if (input.files?.length) {
      modal.close();
      load(input.files[0], false);
    }
  };
  area.onclick = () => input.click();
  area.tabIndex = 0;
  area.setAttribute("role", "button");
  area.setAttribute("aria-label", "Choose a local file");
  area.onkeydown = (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      input.click();
    }
  };
  const url = el("input");
  url.placeholder = "https://…/example.treepack";
  url.required = true;
  url.setAttribute("aria-label", "Archive URL");
  url.autocomplete = "off";
  const live = el("input");
  live.type = "checkbox";
  const status = el("span", "warning");
  const submit = button(
    left ? "Compare" : "Open URL",
    FolderOpen,
    () => {},
    "primary",
    left ? "Compare" : "Open URL",
  );
  submit.type = "submit";
  const form = el(
    "form",
    "form",
    url,
    el("div", "row", el("label", "row", live, "Live directory"), submit),
    status,
  );
  form.onsubmit = (event) => {
    event.preventDefault();
    try {
      const value = archiveURL(url.value);
      fromURL(value);
      modal.close();
      load(value, live.checked);
    } catch {
      status.textContent = "Enter an HTTP(S) archive or viewer URL.";
    }
  };
  if (left) inner.append(el("p", "muted", "Compare " + left + " with"));
  inner.append(area, input, el("div", "or", "or open a URL"), form);
  if (recents.length) {
    inner.append(el("div", "section-label", "Recent in this tab"));
    for (const entry of recents.slice(0, 5)) {
      const item = button(
        entry.name,
        ArrowUpRight,
        () => {
          modal.close();
          load(entry.source, entry.live, entry.path);
        },
        "recent",
        entry.name,
      );
      inner.append(item);
    }
  }
}
export function search(
  root: HTMLElement,
  files: () => Promise<string[]>,
  choose: (path: string) => void,
  load: (url: string) => void,
  history: () => void,
) {
  const { inner, modal } = dialog(root, "Find a file", "finder");
  const input = el("input");
  input.type = "search";
  input.placeholder = "Search names and paths…";
  input.setAttribute("aria-label", "Search paths");
  const list = el("div", "results", notice("Reading directories…"));
  const field = el("label", "search-field", icon(Search, 18), input, el("kbd", "", "Esc"));
  inner.append(
    field,
    list,
    el("footer", "search-foot", "↑ ↓ Navigate   ·   ↵ Open   ·   > URL   ·   ? Recent"),
  );
  let all: string[] | undefined,
    index = 0;
  let results: HTMLButtonElement[] = [];
  function pick(path: string) {
    modal.close();
    choose(path);
  }
  function focus(n: number) {
    index = n;
    results.forEach((b, i) => b.classList.toggle("current", index === i));
    results[n]?.scrollIntoView({ block: "nearest" });
  }
  function update() {
    const query = input.value.trim();
    if (query.startsWith(">") || query === "?") {
      results = [];
      list.replaceChildren(
        notice(query === "?" ? "Enter to open recent archives" : "Enter to open this address"),
      );
      return;
    }
    if (!all) return;
    results = fuzzy(all, query).paths.map((path) => {
      const b = button(path, null, () => pick(path), "match", "");
      b.append(
        fileIcon(basename(path)),
        el("strong", "", basename(path)),
        el("span", "muted", dirname(path)),
      );
      return b;
    });
    if (results.length) {
      list.replaceChildren(...results);
      focus(0);
    } else list.replaceChildren(notice("No matching paths"));
  }
  input.oninput = update;
  input.onkeydown = (e) => {
    const query = input.value.trim();
    if (e.key === "Enter") {
      e.preventDefault();
      if (query === "?") {
        modal.close();
        history();
      } else if (query.startsWith(">")) {
        try {
          const url = archiveURL(query.slice(1));
          fromURL(url);
          modal.close();
          load(url);
        } catch {
          list.replaceChildren(notice("Invalid archive URL"));
        }
      } else results[index]?.click();
    }
    if (["ArrowDown", "ArrowUp"].includes(e.key) && results.length) {
      e.preventDefault();
      focus((index + (e.key === "ArrowDown" ? 1 : -1) + results.length) % results.length);
    }
  };
  input.focus();
  void files()
    .then((value) => {
      if (modal.open) {
        all = value;
        update();
      }
    })
    .catch((e) => list.replaceChildren(notice(message(e))));
}
