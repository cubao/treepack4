import { ChevronLeft, ChevronRight } from "lucide";
import { hexLines } from "./data.js";
import { button, el, type Scope } from "./dom.js";
import { size } from "./paths.js";

export const pageSize = 4096;

export interface BytePages {
  length: number;
  pageSize: number;
  read: (start: number, end: number) => Promise<Uint8Array | null> | Uint8Array;
  current?: { index: number; bytes: Uint8Array };
}

interface Controls {
  load?: () => void;
  limit: number;
  update: () => void;
  error: (e: unknown) => void;
}

export async function hexPane(
  host: HTMLElement,
  source: BytePages | Uint8Array,
  scope: Scope,
  controls?: Controls,
) {
  const pages: BytePages =
    source instanceof Uint8Array
      ? { length: source.length, pageSize, read: (a, b) => source.subarray(a, b) }
      : source;
  const count = Math.max(1, Math.ceil(pages.length / pages.pageSize));
  const cell = el("span", "hex-cell");
  const text = document.createTextNode("");
  const out = el("pre", "hex", cell, text);
  const jump = el("input", "hex-page");
  jump.type = "number";
  jump.min = "1";
  jump.max = String(count);
  jump.style.width = Math.max(8, jump.max.length + 4) + "ch";
  jump.required = true;
  jump.setAttribute("aria-label", "Page number");
  const prev = button("Previous page", ChevronLeft, () => move(pages.current!.index - 1));
  const next = button("Next page", ChevronRight, () => move(pages.current!.index + 1));
  prev.disabled = next.disabled = jump.disabled = true;
  const position = el("span");
  position.setAttribute("role", "status");
  const nav = el("div", "row", prev, jump, "/ " + count, next);
  const bar = el("div", "code-bar hex-bar", position, nav);
  if (controls?.load)
    bar.append(
      button(
        "Load full file",
        null,
        controls.load,
        "subtle",
        "Load full file (" + size(pages.length) + ")",
      ),
    );
  else if (controls)
    bar.append(el("span", "", "Full file exceeds " + size(controls.limit) + " limit"));
  host.replaceChildren(el("div", "hex-pane", bar, out));

  let columns: 4 | 8 | 16 = 16;
  function draw(top = 0) {
    const { bytes, index } = pages.current!;
    text.data = hexLines(bytes, index * pages.pageSize, columns);
    out.scrollTop = top;
  }
  const digits = Math.max(8, (pages.length - 1).toString(16).length);
  const resize = new ResizeObserver(([entry]) => {
    const unit = cell.getBoundingClientRect().width;
    if (!unit || !scope.active) return;
    // Three characters of hex and one of ASCII per byte, plus column gaps.
    const room = entry.contentRect.width / unit - digits;
    const next = room >= 16 * 4 + 6 ? 16 : room >= 8 * 4 + 3 ? 8 : 4;
    if (next === columns) return;
    const top = (out.scrollTop * columns) / next;
    columns = next;
    if (pages.current && !jump.readOnly) draw(top);
  });
  resize.observe(out);
  scope.defer(() => resize.disconnect());

  function move(index: number) {
    if (index >= 0 && index < count && !jump.disabled && !jump.readOnly)
      void show(index).catch((e) => {
        if (scope.active) controls?.error(e);
      });
  }
  jump.onchange = () => {
    if (jump.checkValidity()) move(jump.valueAsNumber - 1);
    else jump.value = String(pages.current!.index + 1);
  };
  jump.onkeydown = (e) => {
    if (e.key === "Enter" && jump.reportValidity()) move(jump.valueAsNumber - 1);
    if (e.key === "Escape") jump.value = String(pages.current!.index + 1);
  };
  async function show(index: number) {
    const start = index * pages.pageSize;
    const end = Math.min(start + pages.pageSize, pages.length);
    jump.value = String(index + 1);
    if (pages.current?.index !== index) {
      jump.readOnly = true;
      nav.setAttribute("aria-busy", "true");
      position.textContent = "Loading page " + (index + 1) + "…";
      text.data = "";
      const bytes = await pages.read(start, end);
      if (!scope.active) return;
      if (!bytes || bytes.length !== end - start) throw new Error("Incomplete byte range.");
      pages.current = { index, bytes };
      controls?.update();
    }
    nav.removeAttribute("aria-busy");
    jump.readOnly = false;
    jump.disabled = count === 1;
    jump.value = String(index + 1);
    prev.disabled = index === 0;
    next.disabled = index + 1 === count;
    position.textContent =
      (controls ? "Partial read · " : "") +
      (pages.length
        ? "Bytes " + start.toLocaleString() + "–" + (end - 1).toLocaleString()
        : "Empty file");
    if (controls) position.title = "Only this page is loaded. The full file has not been verified.";
    draw();
  }
  await show(pages.current?.index ?? 0);
}
