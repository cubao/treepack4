import { el, notice } from "./dom.js";

const rowHeight = 32;
const buffer = 6;

/** A fixed-height window. Structural changes reset the row numbers. While
 * scrolling, keep the overlap mounted in document order, including icons. */
export class TreeViewport {
  private surface = el("div", "file-rows");
  private visible = new Map<number, HTMLElement>();
  private length = 0;
  private observer: ResizeObserver;
  private focus = -1;
  private selected = -1;

  constructor(
    private host: HTMLElement,
    private create: (index: number) => HTMLElement,
  ) {
    host.replaceChildren(this.surface);
    host.scrollTop = 0;
    host.onscroll = () => this.paint();
    host.onfocus = () => {
      if (host.matches(":focus-visible")) this.paint(true);
    };
    let hidden = !host.clientHeight;
    this.observer = new ResizeObserver(() => {
      this.paint(hidden);
      hidden = !host.clientHeight;
    });
    this.observer.observe(host);
  }
  dispose() {
    this.observer.disconnect();
    this.host.onscroll = this.host.onfocus = null;
    this.host.removeAttribute("aria-activedescendant");
  }
  reset(length: number) {
    this.length = length;
    this.visible.clear();
    this.surface.style.height = length ? length * rowHeight + "px" : "";
    if (length) this.surface.replaceChildren();
    else this.surface.replaceChildren(notice("This archive is empty."));
  }
  invalidate(index: number) {
    this.visible.get(index)?.remove();
    this.visible.delete(index);
  }
  update(focus: number, selected: number, reveal = false) {
    this.focus = focus;
    this.selected = selected;
    this.paint(reveal);
  }
  get pageSize() {
    return Math.max(1, Math.floor(this.host.clientHeight / rowHeight) - 1);
  }
  private paint(reveal = false) {
    const { host, focus } = this;
    const height = host.clientHeight;
    if (reveal && focus >= 0 && height) {
      const top = focus * rowHeight;
      if (top < host.scrollTop || top + rowHeight > host.scrollTop + height)
        host.scrollTop = Math.max(0, top - height / 2);
    }
    const first = Math.max(0, Math.floor(host.scrollTop / rowHeight) - buffer);
    const last = Math.min(this.length, Math.ceil((host.scrollTop + height) / rowHeight) + buffer);
    for (const index of this.visible.keys()) {
      if (index < first || index >= last) this.invalidate(index);
    }
    let next = this.surface.firstElementChild;
    for (let i = first; i < last; i++) {
      let row = this.visible.get(i);
      if (!row) {
        row = this.create(i);
        row.id = "tree-row-" + i;
        row.style.transform = "translateY(" + i * rowHeight + "px)";
        this.visible.set(i, row);
        this.surface.insertBefore(row, next);
      } else next = row.nextElementSibling;
      row.classList.toggle("focused", i === focus);
      const selected = i === this.selected;
      row.classList.toggle("selected", selected);
      if (row.getAttribute("aria-selected") !== String(selected))
        row.setAttribute("aria-selected", String(selected));
    }
    const active = this.visible.get(focus);
    if (!active) host.removeAttribute("aria-activedescendant");
    else if (host.getAttribute("aria-activedescendant") !== active.id)
      host.setAttribute("aria-activedescendant", active.id);
  }
}
