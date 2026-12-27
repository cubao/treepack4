import { ChevronLeft, ChevronRight, RotateCcw, ZoomIn, ZoomOut, Maximize2 } from "lucide";
import { button, dialog, el, Scope } from "./dom.js";
import { mediaType } from "./data.js";

export function panZoom(viewport: HTMLElement, item: HTMLElement | SVGElement) {
  let scale = 1,
    x = 0,
    y = 0;
  const percent = el("span", "zoom-label");
  const apply = () => {
    item.style.transform = "translate(" + x + "px, " + y + "px) scale(" + scale + ")";
    percent.textContent = Math.round(scale * 100) + "%";
  };
  const zoom = (factor: number, dx = 0, dy = 0) => {
    const next = Math.max(0.25, Math.min(24, scale * factor));
    x = dx - ((dx - x) * next) / scale;
    y = dy - ((dy - y) * next) / scale;
    scale = next;
    apply();
  };
  const reset = () => {
    scale = 1;
    x = y = 0;
    apply();
  };
  let last: [number, number] | null = null;
  viewport.onpointerdown = (ev) => {
    if (ev.button !== 0) return;
    viewport.setPointerCapture(ev.pointerId);
    last = [ev.clientX, ev.clientY];
  };
  viewport.onpointermove = (ev) => {
    if (!last) return;
    x += ev.clientX - last[0];
    y += ev.clientY - last[1];
    last = [ev.clientX, ev.clientY];
    apply();
  };
  viewport.onlostpointercapture = () => {
    last = null;
  };
  viewport.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      const rect = viewport.getBoundingClientRect();
      zoom(
        event.deltaY < 0 ? 1.2 : 1 / 1.2,
        event.clientX - rect.left - rect.width / 2,
        event.clientY - rect.top - rect.height / 2,
      );
    },
    { passive: false },
  );
  viewport.ondblclick = reset;
  reset();
  return {
    reset,
    navigation: el(
      "div",
      "zoom-tools",
      button("Zoom out", ZoomOut, () => zoom(1 / 1.3)),
      percent,
      button("Zoom in", ZoomIn, () => zoom(1.3)),
      button("Reset zoom", RotateCcw, reset),
    ),
  };
}

export function lightbox(
  root: HTMLElement,
  images: HTMLImageElement[],
  selected: HTMLImageElement,
  scope: Scope,
) {
  if (!images.length) return;
  let index = Math.max(0, images.indexOf(selected));
  const { modal, inner } = dialog(root, "Image preview", "lightbox");
  scope.defer(() => modal.close());
  const picture = el("img");
  picture.draggable = false;
  const viewport = el("div", "pan", picture);
  const { reset, navigation } = panZoom(viewport, picture);
  const label = el("span", "");
  function show(n: number) {
    index = (n + images.length) % images.length;
    picture.src = images[index].src;
    picture.alt = images[index].alt;
    label.textContent =
      picture.alt + (images.length > 1 ? " · " + (index + 1) + " / " + images.length : "");
    reset();
  }
  show(index);
  inner.append(
    viewport,
    el(
      "footer",
      "lightbox-foot",
      images.length > 1 && button("Previous image", ChevronLeft, () => show(index - 1)),
      label,
      images.length > 1 && button("Next image", ChevronRight, () => show(index + 1)),
      navigation,
    ),
  );
  modal.onkeydown = (e) => {
    if (e.key === "ArrowLeft") show(index - 1);
    if (e.key === "ArrowRight") show(index + 1);
  };
}
export function media(root: HTMLElement, path: string, data: Uint8Array, scope: Scope) {
  const type = mediaType(path)!;
  const source = scope.url(data, type);
  const box = el("div", "media");
  if (type.startsWith("image/")) {
    const img = el("img");
    img.src = source;
    img.alt = path;
    const expand = () => lightbox(root, [img], img, scope);
    img.ondblclick = expand;
    box.append(img, button("Expand image", Maximize2, expand));
  } else {
    const player = el(type.startsWith("audio/") ? "audio" : "video");
    player.src = source;
    player.controls = true;
    scope.defer(() => {
      player.pause();
      player.removeAttribute("src");
      player.load();
    });
    box.append(player);
  }
  return box;
}
