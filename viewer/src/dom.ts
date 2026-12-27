import { createElement, type IconNode, X } from "lucide";

type Child = Node | string | null | false | undefined;
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", ...children: Child[]) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  for (const child of children) if (child != null && child !== false) node.append(child);
  return node;
}
export function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attributes: Record<string, string | number> = {},
) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
  return node;
}
export function icon(name: IconNode, size = 16) {
  return createElement(name, {
    width: size,
    height: size,
    "stroke-width": 1.75,
    "aria-hidden": "true",
  });
}
export function button(
  label: string,
  symbol: IconNode | null,
  run: (event: MouseEvent) => void,
  cls = "icon",
  text?: string,
) {
  const b = el("button", cls, symbol && icon(symbol), text ?? (!symbol ? label : null));
  b.type = "button";
  b.title = label;
  b.setAttribute("aria-label", label);
  b.onclick = run;
  return b;
}
export function options<T extends string>(
  name: string,
  choices: readonly (readonly [T, string])[],
  value: T,
  change: (v: T) => void,
) {
  const sel = el("select");
  sel.setAttribute("aria-label", name);
  for (const [key, text] of choices) sel.append(new Option(text, key, false, key === value));
  sel.onchange = () => change(sel.value as T);
  return sel;
}
export function message(error: unknown) {
  return error instanceof Error ? error.message : "Unable to display this item";
}
export function notice(text: string, ...extra: Child[]) {
  const box = el("div", "notice", el("p", "", text), ...extra);
  box.setAttribute("role", "status");
  return box;
}
export function download(data: Uint8Array, name: string, type = "application/octet-stream") {
  const link = el("a");
  const url = URL.createObjectURL(new Blob([Uint8Array.from(data)], { type }));
  link.href = url;
  link.download = name.replace(/[/\\]/g, "_");
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
export function dialog(root: HTMLElement, title: string, cls = "") {
  const modal = el("dialog", cls);
  modal.setAttribute("aria-label", title);
  const inner = el("div", "dialog-body");
  const header = el(
    "header",
    "dialog-head",
    el("strong", "", title),
    button("Close", X, () => modal.close()),
  );
  modal.append(header, inner);
  modal.addEventListener("click", (e) => {
    if (e.target === modal) {
      const r = modal.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)
        modal.close();
    }
  });
  modal.addEventListener("close", () => modal.remove(), { once: true });
  root.append(modal);
  modal.showModal();
  return { modal, inner };
}
export function stored(key: string, value?: string) {
  try {
    if (value !== undefined) localStorage.setItem("treepack4." + key, value);
    return localStorage.getItem("treepack4." + key);
  } catch {
    return null;
  }
}

/** Owns every object URL, editor and transient event in one preview. */
export class Scope {
  private controller = new AbortController();
  get signal() {
    return this.controller.signal;
  }
  get active() {
    return !this.signal.aborted;
  }
  defer(cleanup: () => void) {
    if (this.active) this.signal.addEventListener("abort", cleanup, { once: true });
    else cleanup();
  }
  url(bytes: Uint8Array, mime: string) {
    const url = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: mime }));
    this.defer(() => URL.revokeObjectURL(url));
    return url;
  }
  dispose() {
    this.controller.abort();
  }
}
