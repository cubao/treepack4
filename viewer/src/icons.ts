import {
  Archive,
  BookOpen,
  Braces,
  CodeXml,
  File,
  FileBox,
  FileText,
  Folder,
  FolderOpen,
  Image as Picture,
  Link,
  Map as Atlas,
  Music,
  NotebookText,
  Table2,
  Video,
  type IconNode,
} from "lucide";
import { directory, type EntryType } from "@cubao/treepack4";
import { icon, svg } from "./dom.js";
import { mediaType } from "./data.js";
import { extension } from "./paths.js";

export function logo() {
  const node = svg("svg", { viewBox: "0 0 32 32", width: 30, height: 30, "aria-hidden": "true" });
  node.append(svg("rect", { width: 32, height: 32, rx: 9, fill: "var(--brand)" }));
  for (const [i, color] of ["#7ad4bb", "#bbefce", "#fff"].entries()) {
    const y = 17 - i * 5;
    node.append(
      svg("path", {
        d: "M6 " + (y + 4) + "L16 " + (y - 1) + "L26 " + (y + 4) + "L16 " + (y + 9) + "Z",
        fill: color,
        stroke: "var(--brand)",
        "stroke-width": 1.4,
        "stroke-linejoin": "round",
      }),
    );
  }
  return node;
}
export function fileIcon(name: string, type?: EntryType, expanded = false) {
  const ext = extension(name);
  const media = mediaType(name);
  let symbol: IconNode = File,
    cls = "neutral";
  if (directory(type)) {
    symbol = expanded ? FolderOpen : Folder;
    cls = "folder";
  } else if (type === "symlink" || type === "external_ref") {
    symbol = Link;
    cls = "teal";
  } else if (type === "treepack_ref" || ["treepack", "tp4", "zip"].includes(ext)) {
    symbol = Archive;
    cls = "gold";
  } else if (media?.startsWith("image/")) {
    symbol = Picture;
    cls = "violet";
  } else if (media) {
    symbol = media.startsWith("audio/") ? Music : Video;
    cls = "violet";
  } else if (["md", "markdown", "readme"].includes(ext)) {
    symbol = name.toLowerCase().startsWith("readme") ? BookOpen : NotebookText;
    cls = "teal";
  } else if (["csv", "tsv", "npy", "npz"].includes(ext)) {
    symbol = Table2;
    cls = "teal";
  } else if (["json", "jsonc", "yaml", "yml", "toml"].includes(ext)) {
    symbol = Braces;
    cls = "gold";
  } else if (["geobuf", "geojson"].includes(ext)) {
    symbol = Atlas;
    cls = "teal";
  } else if (
    ["js", "ts", "py", "c", "h", "css", "html", "go", "sh", "rs", "cpp", "mjs"].includes(ext)
  ) {
    symbol = CodeXml;
    cls = "blue";
  } else if (["txt", "log"].includes(ext)) {
    symbol = FileText;
  } else if (["msgpack", "bin"].includes(ext)) {
    symbol = FileBox;
    cls = "violet";
  }
  const node = icon(symbol, 16);
  node.classList.add(cls);
  return node;
}
