import {
  Check,
  Download,
  MessageSquarePlus,
  Paperclip,
  Pencil,
  RotateCcw,
  Trash2,
  Upload,
  X,
} from "lucide";
import { button, download, el, message } from "./dom.js";
import { basename } from "./paths.js";

interface Attachment {
  id: string;
  name: string;
}
interface Note {
  id: string;
  path: string;
  quote: string;
  text: string;
  resolved: boolean;
  files: Attachment[];
}
interface Notes {
  items: Note[];
  attachments: Map<string, Uint8Array>;
}
export function notes(): Notes {
  return { items: [], attachments: new Map() };
}
const limit = 16 * 1024 * 1024;
export async function exportNotes(state: Notes) {
  const { zipSync, strToU8 } = await import("fflate");
  const files: Record<string, Uint8Array> = {
    "review.json": strToU8(JSON.stringify({ version: 1, notes: state.items }, null, 2)),
    "review.md": strToU8(
      state.items
        .map((n) =>
          [
            "## " + n.path + (n.resolved ? " (resolved)" : ""),
            n.quote ? "> " + n.quote.replaceAll("\n", "\n> ") : "",
            n.text,
            ...n.files.map((f) => "[" + f.name + "](attachments/" + f.id + ")"),
          ]
            .filter(Boolean)
            .join("\n\n"),
        )
        .join("\n\n"),
    ),
  };
  for (const [id, data] of state.attachments) files["attachments/" + id] = data;
  return zipSync(files);
}
export async function importNotes(state: Notes, bytes: Uint8Array) {
  const { unzipSync, strFromU8 } = await import("fflate");
  let length = 0,
    entries = 0;
  const files = unzipSync(bytes, {
    filter(info) {
      if (info.name !== "review.json" && !/^attachments\/[\da-f-]{36}$/.test(info.name))
        return false;
      if (++entries > 1000 || (length += info.originalSize) > limit)
        throw new Error("Review exceeds the 16 MiB import limit.");
      return true;
    },
  });
  if (!files["review.json"]) throw new Error("Missing review.json");
  const data = JSON.parse(strFromU8(files["review.json"]));
  if (data?.version !== 1 || !Array.isArray(data.notes) || data.notes.length > 1000)
    throw new Error("Invalid review data.");
  const next: Note[] = [],
    attachments = new Map(state.attachments);
  const ids = new Set(state.items.map((item) => item.id));
  for (const n of data.notes as Note[]) {
    if (
      !n ||
      ![n.id, n.path, n.quote, n.text].every((x) => typeof x === "string") ||
      typeof n.resolved !== "boolean" ||
      !Array.isArray(n.files)
    )
      throw new Error("Invalid note.");
    if (ids.has(n.id)) continue;
    const saved: Attachment[] = [];
    for (const file of n.files) {
      if (
        !file ||
        typeof file.name !== "string" ||
        typeof file.id !== "string" ||
        !/^[\da-f-]{36}$/.test(file.id)
      )
        throw new Error("Invalid attachment.");
      const value = files["attachments/" + file.id];
      if (!value) throw new Error("Missing attachment.");
      const id = attachments.has(file.id) ? crypto.randomUUID() : file.id;
      saved.push({ id, name: file.name });
      attachments.set(id, value);
    }
    ids.add(n.id);
    next.push({
      id: n.id,
      path: n.path,
      quote: n.quote,
      text: n.text,
      resolved: n.resolved,
      files: saved,
    });
  }
  if (
    Array.from(attachments.values()).reduce((n, data) => n + data.length, 0) >
    limit - 1024 * 1024
  )
    throw new Error("Review attachments exceed 15 MiB.");
  state.items.push(...next);
  state.attachments = attachments;
}

interface NoteUI {
  state: Notes;
  path: string;
  go: (path: string, quote: string) => void;
  close: () => void;
  quote: () => string;
}
export function review(host: HTMLElement, opts: NoteUI) {
  const { state, path } = opts;
  const body = el("div", "notes-body");
  const heading = el(
    "header",
    "section-head",
    el("strong", "", "Notes"),
    button("Close notes", X, opts.close),
  );
  const text = el("textarea");
  text.placeholder = "Write a note about this file…";
  text.maxLength = 10000;
  const error = el("div", "warning");
  const quote = el("blockquote", "");
  const attached = el("div", "muted");
  const picker = el("input");
  picker.type = "file";
  picker.multiple = true;
  picker.onchange = () => {
    attached.textContent = Array.from(picker.files ?? [])
      .map((f) => f.name)
      .join(", ");
  };
  const capture = () => {
    const value = opts.quote().trim().slice(0, 500);
    if (value) quote.textContent = value;
  };
  text.onfocus = capture;
  const submit = button(
    "Add note",
    MessageSquarePlus,
    async () => {
      if (!text.value.trim()) return;
      submit.disabled = true;
      try {
        const files = Array.from(picker.files ?? []);
        const used = Array.from(state.attachments.values()).reduce((n, d) => n + d.length, 0);
        if (used + files.reduce((n, f) => n + f.size, 0) > limit - 1024 * 1024)
          throw new Error("Review attachments exceed 15 MiB.");
        const items = await Promise.all(
          files.map(async (file) => ({
            id: crypto.randomUUID(),
            name: file.name,
            data: new Uint8Array(await file.arrayBuffer()),
          })),
        );
        for (const item of items) state.attachments.set(item.id, item.data);
        state.items.unshift({
          id: crypto.randomUUID(),
          path,
          text: text.value.trim(),
          quote: quote.textContent || "",
          resolved: false,
          files: items.map(({ id, name }) => ({ id, name })),
        });
        text.value =
          quote.textContent =
          attached.textContent =
          error.textContent =
          picker.value =
            "";
        render();
      } catch (e) {
        error.textContent = message(e);
      } finally {
        submit.disabled = false;
      }
    },
    "primary",
    "Add note",
  );
  const input = el("input");
  input.type = "file";
  input.accept = ".zip";
  input.onchange = async () => {
    try {
      const file = input.files?.[0];
      if (!file) return;
      if (file.size > limit + 65536) throw new Error("Review ZIP too large.");
      await importNotes(state, new Uint8Array(await file.arrayBuffer()));
      error.textContent = "";
      render();
    } catch (e) {
      error.textContent = message(e);
    } finally {
      input.value = "";
    }
  };
  const save = button(
    "Export review ZIP",
    Download,
    async () => {
      try {
        download(await exportNotes(state), "review.zip", "application/zip");
      } catch (e) {
        error.textContent = message(e);
      }
    },
    "subtle",
    "Export",
  );
  const load = button("Import review ZIP", Upload, () => input.click(), "subtle", "Import");
  const open = el("input");
  open.type = "checkbox";
  open.onchange = () => render();
  function render() {
    body.replaceChildren();
    for (const n of state.items) {
      if (open.checked && n.resolved) continue;
      const actions = el("div", "row");
      const content = el("p", "", n.text);
      const node = el(
        "div",
        "note" + (n.resolved ? " resolved" : ""),
        button(
          n.path || "Archive",
          null,
          () => opts.go(n.path, n.quote),
          "path-link",
          basename(n.path) || "Archive",
        ),
        n.quote && el("blockquote", "", n.quote),
        content,
      );
      for (const f of n.files)
        node.append(
          button(
            f.name,
            Paperclip,
            () => download(state.attachments.get(f.id)!, f.name),
            "subtle",
            f.name,
          ),
        );
      actions.append(
        button(n.resolved ? "Reopen" : "Resolve", n.resolved ? RotateCcw : Check, () => {
          n.resolved = !n.resolved;
          render();
        }),
        button("Edit note", Pencil, () => {
          const input = el("textarea");
          input.value = n.text;
          input.maxLength = 10000;
          content.replaceWith(input);
          actions.replaceChildren(
            button("Save note", Check, () => {
              if (input.value.trim()) n.text = input.value.trim();
              render();
            }),
            button("Cancel", X, render),
          );
          input.focus();
        }),
        button("Delete note", Trash2, () => {
          state.items.splice(state.items.indexOf(n), 1);
          for (const file of n.files) state.attachments.delete(file.id);
          render();
        }),
      );
      node.append(actions);
      body.append(node);
    }
    if (!body.childElementCount)
      body.append(
        el(
          "p",
          "muted",
          open.checked ? "No unresolved notes." : "Notes for this archive appear here.",
        ),
      );
  }
  capture();
  render();
  host.replaceChildren(
    heading,
    el(
      "div",
      "note-form",
      el("strong", "", basename(path) || "Archive"),
      quote,
      text,
      attached,
      el(
        "div",
        "row",
        button("Attach files", Paperclip, () => picker.click()),
        submit,
      ),
      error,
      el("label", "row", open, "Unresolved only"),
    ),
    body,
    el(
      "footer",
      "notes-footer",
      el("small", "", "Kept in this tab. Export to save a copy."),
      el("div", "row", load, save),
    ),
  );
}
