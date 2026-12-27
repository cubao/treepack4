import { defineViewer, type TreePackElement } from "./index.js";
defineViewer();
declare global {
  interface HTMLElementTagNameMap {
    "treepack-viewer": TreePackElement;
  }
}
