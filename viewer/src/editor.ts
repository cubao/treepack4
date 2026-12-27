import { Copy, Search, WrapText, Map as Minimap } from "lucide";
import { button, el, Scope } from "./dom.js";
import { extension, type Theme } from "./paths.js";

type Monaco = typeof import("modern-monaco/editor-core");
type Model = import("modern-monaco/editor-core").editor.ITextModel;
export interface CodeOptions {
  scope: Scope;
  theme: Theme;
  highlight?: string;
  selected?: (range: string) => void;
}
const maxChars = 5_000_000;
export function truncate(text: string) {
  let cut = 0;
  const value = text.slice(0, maxChars).replace(/[^\r\n]+/g, (line) => {
    if (line.length <= 10000) return line;
    cut++;
    return line.slice(0, 10000) + " … [" + (line.length - 10000) + " more characters]";
  });
  const info = [
    text.length > maxChars ? "Showing the first 5 million characters" : "",
    cut ? cut + " long line" + (cut > 1 ? "s" : "") + " shortened" : "",
  ];
  return { value, info: info.filter(Boolean).join(" · ") };
}

function register(api: Monaco, path: string) {
  const ext = extension(path);
  const kind = /^(json|jsonc|geojson|ipynb)$/.test(ext)
    ? "json"
    : /^(html?|xml|svg|vue|svelte)$/.test(ext)
      ? "markup"
      : /^(md|markdown|readme)$/.test(ext)
        ? "markdown"
        : /^(py|pyi|sh|zsh|bash|rb|pl|ya?ml|makefile|dockerfile|toml|ini|txt-cmake)$/.test(ext)
          ? "hash"
          : /^(js|jsx|ts|tsx|mjs|cjs|cpp|cc|h|hpp|c|rs|go|php|cs|css|java|swift|kt|sql|glsl|scala)$/.test(
                ext,
              )
            ? "code"
            : "";
  if (!kind) return "plaintext";
  const id = "treepack-" + kind;
  if (!api.languages.getLanguages().some((lang) => lang.id === id)) {
    api.languages.register({ id });
    api.languages.setMonarchTokensProvider(id, {
      keywords: [
        "async",
        "await",
        "break",
        "case",
        "catch",
        "class",
        "const",
        "continue",
        "def",
        "default",
        "delete",
        "do",
        "elif",
        "else",
        "enum",
        "export",
        "extends",
        "except",
        "false",
        "False",
        "finally",
        "fn",
        "for",
        "from",
        "function",
        "if",
        "impl",
        "import",
        "in",
        "interface",
        "is",
        "let",
        "match",
        "mut",
        "namespace",
        "new",
        "None",
        "null",
        "of",
        "package",
        "pass",
        "private",
        "public",
        "raise",
        "return",
        "struct",
        "switch",
        "self",
        "static",
        "this",
        "throw",
        "true",
        "True",
        "try",
        "type",
        "typeof",
        "undefined",
        "using",
        "var",
        "void",
        "while",
        "with",
        "yield",
      ],
      tokenizer: {
        root: [
          [kind === "hash" ? /#.*$/ : /\/\/.*$/, "comment"],
          [/\/\*/, "comment", "@block"],
          [kind === "markdown" ? /^#{1,6}\s.*$/ : /<\/?[\w.:-]+/, "tag"],
          [/"(?:[^"\\]|\\.)*"(?=\s*:)/, "key"],
          [/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\x60(?:[^\x60\\]|\\.)*\x60/, "string"],
          [/[a-zA-Z_$][\w$]*/, { cases: { "@keywords": "keyword", "@default": "identifier" } }],
          [/-?\b(?:0x[\da-f]+|\d+\.?\d*(?:[eE][+-]?\d+)?)/, "number"],
          [/[{}()[\]]/, "@brackets"],
          [/[.:;,]/, "delimiter"],
        ],
        block: [
          [/[^*]+/, "comment"],
          [/\*\//, "comment", "@pop"],
          [/\*/, "comment"],
        ],
      },
    });
  }
  return id;
}
async function locate(api: Monaco, model: Model, highlight?: string) {
  if (!highlight) return;
  if (highlight.startsWith("/")) {
    const { parseTree, findNodeAtLocation } = await import("jsonc-parser");
    if (model.isDisposed()) return;
    let node = parseTree(model.getValue());
    for (const part of highlight.slice(1).split("/")) {
      if (!node) return;
      const s = part.replace(/~1/g, "/").replace(/~0/g, "~");
      const key = node.type === "array" && /^(0|[1-9]\d*)$/.test(s) ? Number(s) : s;
      node = findNodeAtLocation(node, [key]);
    }
    if (node)
      return api.Range.fromPositions(
        model.getPositionAt(node.offset),
        model.getPositionAt(node.offset + node.length),
      );
  } else {
    const n = highlight.split(",").map(Number);
    if (n.length === 4 && n.every((x) => Number.isSafeInteger(x) && x > 0))
      return model.validateRange(new api.Range(n[0], n[1], n[2], n[3]));
  }
}

export async function showCode(host: HTMLElement, path: string, text: string, opts: CodeOptions) {
  const { value, info } = truncate(text);
  const { scope } = opts;
  const wrap = el("div", "source-pane");
  const tools = el(
    "div",
    "code-bar",
    el("span", "", info || value.split("\n").length.toLocaleString() + " lines"),
  );
  const mount = el("div", "editor-host");
  const fallback = el("pre", "source-fallback", value.slice(0, 100_000));
  mount.append(fallback);
  wrap.append(tools, mount);
  host.replaceChildren(wrap);
  const api = await import("modern-monaco/editor-core");
  if (!scope.active) return;
  // Use a module-worker entry so bundlers also include its relative imports.
  // Applications with their own Monaco setup retain their worker factory.
  globalThis.MonacoEnvironment ??= {
    getWorker: () =>
      new Worker(new URL("./worker.js", import.meta.url), {
        type: "module",
        name: "treepack-editor",
      }),
  };
  const root = host.getRootNode() as ShadowRoot;
  if (!root.querySelector("style[data-monaco]")) {
    const css = el("style", "", (api as Monaco & { cssBundle: string }).cssBundle);
    css.dataset.monaco = "true";
    root.append(css);
  }
  mount.replaceChildren();
  // Give each pane an independent URI. modern-monaco's implicit file naming
  // otherwise assumes that the host initialized its global environment.
  const uri = api.Uri.parse("inmemory://treepack/" + crypto.randomUUID());
  const model = api.editor.createModel(value, register(api, path), uri);
  const editor = api.editor.create(mount, {
    model,
    readOnly: true,
    domReadOnly: true,
    ariaLabel: path,
    automaticLayout: true,
    theme: opts.theme === "dark" ? "vs-dark" : "vs",
    minimap: { enabled: false },
    fontSize: 13,
    lineHeight: 21,
    padding: { top: 14, bottom: 16 },
    lineNumbersMinChars: 3,
    fontFamily: "SFMono-Regular, Consolas, 'Liberation Mono', monospace",
    scrollBeyondLastLine: false,
    renderLineHighlight: "none",
    links: false,
    colorDecorators: false,
    stickyScroll: { enabled: false },
    occurrencesHighlight: "off",
    unicodeHighlight: { ambiguousCharacters: false },
    guides: { indentation: true },
    contextmenu: true,
    wordWrap: "off",
  });
  scope.defer(() => {
    editor.dispose();
    model.dispose();
  });
  let wrapping = false,
    mini = false;
  function toggleWrap() {
    wrapping = !wrapping;
    editor.updateOptions({ wordWrap: wrapping ? "on" : "off" });
  }
  function toggleMini() {
    mini = !mini;
    editor.updateOptions({ minimap: { enabled: mini } });
  }
  editor.addCommand(api.KeyMod.Alt | api.KeyCode.KeyZ, toggleWrap);
  editor.addCommand(api.KeyMod.CtrlCmd | api.KeyCode.KeyM, toggleMini);
  tools.append(
    button("Find in file", Search, () => {
      editor.focus();
      void editor.getAction("actions.find")?.run();
    }),
    button("Toggle word wrap", WrapText, toggleWrap),
    button("Toggle minimap", Minimap, toggleMini),
    button("Copy text", Copy, async (ev) => {
      const btn = ev.currentTarget as HTMLButtonElement;
      try {
        await navigator.clipboard.writeText(text);
        btn.title = "Copied";
      } catch {
        btn.title = "Clipboard unavailable";
      }
    }),
  );
  const range = await locate(api, model, opts.highlight);
  if (!scope.active) return;
  if (range) {
    editor.setSelection(range);
    editor.revealRangeInCenter(range);
  }
  editor.onDidChangeCursorSelection(({ selection }) => {
    if (!scope.active) return;
    opts.selected?.(
      selection.isEmpty()
        ? ""
        : [
            selection.startLineNumber,
            selection.startColumn,
            selection.endLineNumber,
            selection.endColumn,
          ].join(","),
    );
  });
}
