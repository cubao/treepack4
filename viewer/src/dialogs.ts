import { ArrowUpRight, FileUp, FolderOpen, LockKeyhole } from "lucide";
import { button, dialog, el, icon } from "./dom.js";
import { archiveURL } from "./paths.js";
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
