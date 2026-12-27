import { Viewer } from "./viewer.js";
import type { ViewerOptions, ViewerSource } from "./navigation.js";
export { Viewer };
export { decodeGeobuf, type GeobufDecoder } from "./data.js";
export type { ViewerOptions, ViewerSource, LoadOptions } from "./navigation.js";
export type { Theme, Role } from "./paths.js";

export function mountViewer(target: HTMLElement, options: ViewerOptions = {}) {
  return new Viewer(target, options);
}

export interface TreePackElement extends HTMLElement {
  viewer?: Viewer;
  source?: ViewerSource;
  options: ViewerOptions;
}

/** Explicit opt-in to avoid changing the host application's global registry on import. */
export function defineViewer(tag = "treepack-viewer") {
  if (typeof customElements === "undefined" || customElements.get(tag)) return;
  class Element extends HTMLElement implements TreePackElement {
    static observedAttributes = ["src", "path", "live", "theme", "compare-with"];
    viewer?: Viewer;
    private value?: ViewerSource;
    private settings: ViewerOptions = {};
    private queued = false;
    get source() {
      return this.value ?? this.getAttribute("src") ?? this.settings.source;
    }
    set source(value: ViewerSource | undefined) {
      this.value = value;
      this.update();
    }
    get options() {
      return this.settings;
    }
    set options(value: ViewerOptions) {
      this.settings = value;
      this.update();
    }
    connectedCallback() {
      this.update();
    }
    disconnectedCallback() {
      this.viewer?.destroy();
      this.viewer = undefined;
    }
    attributeChangedCallback(name: string, before: string | null, after: string | null) {
      if (before === after) return;
      if (name === "path" && this.viewer?.reader && !this.queued) {
        void this.viewer.select(after ?? "").catch(() => {});
      } else this.update();
    }
    private update() {
      if (!this.isConnected || this.queued) return;
      this.queued = true;
      queueMicrotask(() => {
        this.queued = false;
        if (!this.isConnected) return;
        const theme = this.getAttribute("theme");
        this.viewer?.destroy();
        this.viewer = mountViewer(this, {
          ...this.settings,
          source: this.source ?? this.settings.source,
          live: this.hasAttribute("live") || this.settings.live,
          compareWith: this.getAttribute("compare-with") ?? this.settings.compareWith,
          theme:
            theme === "dark" || theme === "light" || theme === "system"
              ? theme
              : this.settings.theme,
          path: this.getAttribute("path") ?? this.settings.path,
        });
        this.dispatchEvent(new CustomEvent("treepack-mount", { detail: { viewer: this.viewer } }));
      });
    }
  }
  customElements.define(tag, Element);
}
