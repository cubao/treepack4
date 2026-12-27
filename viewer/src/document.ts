import DOMPurify from "dompurify";
import { Marked, type Tokens } from "marked";
import { Link as LinkIcon } from "lucide";
import { button, el, Scope } from "./dom.js";
import { linkTarget, extension } from "./paths.js";
import { decoded, mediaType } from "./data.js";
import { lightbox } from "./media.js";
import { tableView } from "./table.js";

export interface DocumentOptions {
  root: HTMLElement;
  path: string;
  scope: Scope;
  load: (path: string) => Promise<Uint8Array | null>;
  go: (path: string, anchor: string) => void;
  anchor: string;
}
export function slug(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_\s-]/gu, "")
    .replace(/\s+/g, "-");
}
function sanitized(source: string, html = false) {
  // Parse in an inert template and move only allow-listed nodes. All URL-bearing
  // attributes are handled synchronously before connecting anything to the page.
  const template = el("template");
  template.innerHTML = source;
  return (
    DOMPurify.sanitize(template.content, {
      RETURN_DOM_FRAGMENT: true,
      ALLOWED_TAGS: (
        "a abbr b blockquote br code del details div em figcaption figure h1 h2 h3 h4 h5 h6 hr i img kbd li mark ol p pre s samp small span strong sub summary sup table tbody td tfoot th thead tr ul video audio source input " +
        (html ? "style link header footer aside section article nav main" : "")
      ).split(" "),
      ALLOWED_ATTR: (
        "href src alt title colspan rowspan checked type disabled start open poster width height controls " +
        (html ? "style class id rel" : "")
      ).split(" "),
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
    }) ?? document.createDocumentFragment()
  );
}
function markup(source: string) {
  const formulas: { tex: string; display: boolean }[] = [];
  const parser = new Marked({ gfm: true, async: false });
  parser.use({
    extensions: [
      {
        name: "math",
        level: "inline",
        start(src) {
          return src.search(/\$|\\[([]/);
        },
        tokenizer(src) {
          const match =
            /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\((.+?)\\\)|\$(?![\s$])([^\n$]+?)(?<!\s)\$(?!\d))/.exec(
              src,
            );
          if (!match) return;
          const tex = match[1] ?? match[2] ?? match[3] ?? match[4];
          const id = formulas.push({ tex, display: !!(match[1] || match[2]) }) - 1;
          return { type: "math", raw: match[0], id };
        },
        renderer(token) {
          return '<span title="treepack-math-' + token.id + '"></span>';
        },
      },
    ],
    renderer: {
      del(this, token: Tokens.Del) {
        const inner = this.parser.parseInline(token.tokens);
        return token.raw.startsWith("~~") ? "<del>" + inner + "</del>" : "~" + inner + "~";
      },
    },
  });
  const body = parser.parse(source, { async: false });
  const fragment = sanitized(body);
  return { fragment, formulas };
}
async function math(
  root: HTMLElement,
  formulas: ReturnType<typeof markup>["formulas"],
  scope: Scope,
) {
  if (!formulas.length) return;
  const { default: katex } = await import("katex");
  if (!scope.active) return;
  for (const tag of root.querySelectorAll<HTMLElement>('span[title^="treepack-math-"]')) {
    const formula = formulas[Number(tag.title.slice(14))];
    if (!formula) continue;
    tag.title = formula.tex;
    try {
      katex.render(formula.tex, tag, {
        displayMode: formula.display,
        output: "mathml",
        throwOnError: false,
        trust: false,
        maxExpand: 300,
        maxSize: 20,
      });
    } catch {
      tag.textContent = formula.tex;
    }
  }
}

function safeInputs(root: ParentNode) {
  for (const input of root.querySelectorAll("input")) {
    if (input.type !== "checkbox") {
      input.remove();
      continue;
    }
    input.disabled = true;
  }
}
function assets(root: ParentNode, opts: DocumentOptions, inline: boolean) {
  const { scope, path, load } = opts;
  const tasks: (() => Promise<void>)[] = [];
  const cache = new Map<string, Promise<string>>();
  let total = 0;
  function read(name: string, type: string) {
    const key = name + "\n" + type;
    if (!cache.has(key)) {
      cache.set(
        key,
        (async () => {
          const data = await load(name);
          if (!data || !scope.active) throw new Error("Resource unavailable");
          total += data.length;
          if (total > 64 * 1024 * 1024) throw new Error("Preview resource limit exceeded");
          if (!inline) return scope.url(data, type);
          const blob = new Blob([Uint8Array.from(data)], { type });
          return new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(blob);
          });
        })(),
      );
    }
    return cache.get(key)!;
  }
  async function style(text: string, base: string) {
    // Resolve common url() references against the stylesheet's own directory.
    // The frame CSP also applies to unsupported CSS expressions and escapes.
    const css = text.replace(/@import\b[^;]*;?/gi, "").replace(/<\/style/gi, "");
    const pattern = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]*))\s*\)/gi;
    let result = "",
      offset = 0;
    for (const match of css.matchAll(pattern)) {
      const target = linkTarget(base, match[1] ?? match[2] ?? match[3]);
      let link = "";
      if (target && cache.size < 500 && scope.active) {
        const ext = extension(target.path);
        const mime =
          mediaType(target.path) ??
          (["woff", "woff2", "ttf", "otf"].includes(ext) ? "font/" + ext : undefined);
        if (mime)
          try {
            link = await read(target.path, mime);
          } catch {
            /* Omit missing resources. */
          }
      }
      result += css.slice(offset, match.index) + (link ? 'url("' + link + '")' : "none");
      offset = match.index + match[0].length;
      if (result.length > 16 * 1024 * 1024) return "";
    }
    return result + css.slice(offset);
  }
  if (inline) {
    for (const tag of root.querySelectorAll("style, [style]")) {
      const block = tag.tagName === "STYLE";
      const css = block ? tag.textContent : tag.getAttribute("style");
      if (!css) continue;
      if (block) tag.textContent = "";
      else tag.removeAttribute("style");
      if (tasks.length < 500)
        tasks.push(async () => {
          const output = await style(css, path);
          if (block) tag.textContent = output;
          else tag.setAttribute("style", output);
        });
    }
  }
  for (const tag of root.querySelectorAll<HTMLElement>("[src], [poster]")) {
    const media = tag.matches("img,video,audio,source");
    for (const attr of ["src", "poster"]) {
      const value = tag.getAttribute(attr);
      tag.removeAttribute(attr);
      if (!value || !media || tasks.length >= 500) continue;
      const target = linkTarget(path, value);
      const type = target && mediaType(target.path);
      if (!target || !type) continue;
      tasks.push(async () => {
        try {
          const src = await read(target.path, type);
          if (scope.active) {
            tag.setAttribute(attr, src);
            if (tag.tagName === "SOURCE" && tag.parentElement instanceof HTMLMediaElement)
              tag.parentElement.load();
          }
        } catch {
          tag.title = "Resource unavailable";
        }
      });
    }
  }
  for (const tag of root.querySelectorAll("video,audio")) tag.setAttribute("controls", "");
  for (const tag of root.querySelectorAll("link")) {
    const target = linkTarget(path, tag.getAttribute("href") ?? "");
    tag.removeAttribute("href");
    if (
      inline &&
      target &&
      tag.rel === "stylesheet" &&
      extension(target.path) === "css" &&
      tasks.length < 500
    ) {
      tasks.push(async () => {
        try {
          const data = await load(target.path);
          if (data && scope.active && data.length < 2_000_000)
            tag.replaceWith(el("style", "", await style(decoded(data), target.path)));
        } catch {
          tag.remove();
        }
      });
    } else tag.remove();
  }
  return async () => {
    let i = 0;
    await Promise.all(
      Array.from({ length: Math.min(4, tasks.length) }, async () => {
        while (i < tasks.length && scope.active) await tasks[i++]();
      }),
    );
  };
}

export async function markdown(host: HTMLElement, text: string, opts: DocumentOptions) {
  const { path, scope, root, go } = opts;
  const article = el("article", "markdown");
  const toc = el("nav", "outline", el("strong", "", "On this page"));
  toc.setAttribute("aria-label", "On this page");
  const front = /^---\r?\n([\s\S]{1,4096}?)\r?\n---[ \t]*\r?\n/.exec(text);
  if (front) {
    const list = el("dl", "frontmatter");
    for (const row of front[1].split(/\r?\n/)) {
      const pos = row.indexOf(":");
      if (pos > 0)
        list.append(el("dt", "", row.slice(0, pos)), el("dd", "", row.slice(pos + 1).trim()));
    }
    if (list.childElementCount) {
      article.append(list);
      text = text.slice(front[0].length);
    }
  }
  const { fragment, formulas } = markup(text);
  safeInputs(fragment);
  const load = assets(fragment, opts, false);
  for (const link of fragment.querySelectorAll<HTMLElement>("[href]")) {
    const href = link.getAttribute("href") || "";
    link.removeAttribute("href");
    if (!(link instanceof HTMLAnchorElement)) continue;
    const target = linkTarget(path, href);
    if (target) {
      link.href = "#";
      link.onclick = (e) => {
        e.preventDefault();
        const heading = findHeading(article, target.anchor);
        if (target.path === path && target.anchor && !heading) return;
        go(target.path, heading?.id ?? target.anchor);
      };
    } else if (/^https?:\/\//i.test(href)) {
      link.href = href;
      link.rel = "noopener noreferrer";
      link.target = "_blank";
    }
  }
  article.append(fragment);
  const used = new Set<string>();
  const headings = Array.from(article.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6"));
  const links: HTMLButtonElement[] = [];
  for (const heading of headings) {
    const value = heading.textContent ?? "";
    const explicit = /\s*\{#([^\s}]+)\}\s*$/.exec(value);
    const title = explicit ? value.slice(0, explicit.index) : value;
    if (explicit) heading.textContent = title;
    const base = explicit?.[1] ?? (slug(title) || "section");
    let id = base,
      i = 0;
    while (used.has(id)) id = base + "-" + ++i;
    used.add(id);
    heading.id = id;
    const read = () => go(path, id);
    const link = button(title, null, read, "toc-link");
    link.style.paddingInlineStart =
      Math.max(0, Number(heading.tagName.slice(1)) - 2) * 12 + 12 + "px";
    links.push(link);
    toc.append(link);
    heading.append(button("Link to " + title, LinkIcon, read, "heading-anchor"));
  }
  for (const table of article.querySelectorAll("table")) {
    const marker = document.createComment("wrapper");
    table.before(marker);
    marker.replaceWith(tableView(root, table, scope));
  }
  for (const img of article.querySelectorAll("img")) {
    img.ondblclick = (ev) => {
      ev.preventDefault();
      lightbox(
        root,
        Array.from(article.querySelectorAll<HTMLImageElement>("img[src]")),
        img,
        scope,
      );
    };
  }
  const scroller = el("div", "prose-scroll", article);
  host.replaceChildren(el("div", "document", scroller, headings.length > 0 && toc));
  function track() {
    const top = scroller.getBoundingClientRect().top + 60;
    const active = Math.max(
      0,
      headings.findLastIndex((h) => h.getBoundingClientRect().top < top),
    );
    links.forEach((link, i) => link.classList.toggle("current", i === active));
  }
  scroller.onscroll = track;
  track();
  await Promise.all([load(), math(article, formulas, scope)]);
  if (opts.anchor && scope.active)
    findHeading(article, opts.anchor)?.scrollIntoView({ block: "start" });
}
export function findHeading(host: HTMLElement, anchor: string) {
  return Array.from(
    host.querySelectorAll<HTMLElement>(
      ".markdown [id], h1[id], h2[id], h3[id], h4[id], h5[id], h6[id]",
    ),
  ).find((h) => h.id === anchor || slug(h.id) === slug(anchor));
}

export async function htmlPreview(host: HTMLElement, text: string, opts: DocumentOptions) {
  const fragment = sanitized(text, true);
  safeInputs(fragment);
  const load = assets(fragment, opts, true);
  for (const node of fragment.querySelectorAll("[href]")) node.removeAttribute("href");
  await load();
  if (!opts.scope.active) return;
  const content = el("div", "", fragment);
  const frame = el("iframe", "html-frame");
  frame.title = opts.path;
  frame.setAttribute("sandbox", "");
  frame.referrerPolicy = "no-referrer";
  const policy =
    "default-src 'none'; base-uri 'none'; form-action 'none'; img-src data:; media-src data:; font-src data:; style-src 'unsafe-inline'";
  frame.srcdoc =
    '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' +
    policy +
    '"><style>body{font:16px/1.6 system-ui;margin:2em}img{max-width:100%}</style>' +
    content.innerHTML;
  host.replaceChildren(frame);
}
