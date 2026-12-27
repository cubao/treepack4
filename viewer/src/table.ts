import { ArrowUpDown, Maximize2, Search } from "lucide";
import { button, dialog, el, icon, Scope } from "./dom.js";
import { delimited } from "./data.js";

const compare = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const numeric = (text: string) =>
  Number(
    /^[-+]?(?:[\d,]+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?=\s|[%a-z°]|$)/i
      .exec(text)?.[0]
      .replaceAll(",", "") ?? NaN,
  );
export function tableView(
  root: HTMLElement,
  table: HTMLTableElement,
  scope: Scope,
  expanded = false,
) {
  const tbody = table.tBodies[0];
  if (!tbody) return table;
  const rows = Array.from(tbody.rows);
  const pane = el("div", "table-wrap", table);
  const input = el("input");
  input.type = "search";
  input.placeholder = "Filter rows";
  input.setAttribute("aria-label", "Filter rows");
  const count = el("span", "muted");
  function filter() {
    const q = input.value.toLowerCase();
    let visible = 0;
    for (const row of rows) {
      row.hidden = !!q && !row.textContent?.toLowerCase().includes(q);
      if (!row.hidden) visible++;
    }
    count.textContent = visible.toLocaleString() + " row" + (visible === 1 ? "" : "s");
  }
  input.oninput = filter;
  filter();
  let order = -1,
    direction = 1;
  const headers = Array.from(table.tHead?.rows[0]?.cells ?? []);
  headers.forEach((th, col) => {
    const control = button(
      "Sort " + th.textContent,
      ArrowUpDown,
      () => {
        direction = order === col ? -direction : 1;
        order = col;
        headers.forEach((h) => h.removeAttribute("aria-sort"));
        th.setAttribute("aria-sort", direction === 1 ? "ascending" : "descending");
        const keys = rows.map((row) => {
          const key = row.cells[col]?.textContent?.trim() || "";
          return { row, key, value: numeric(key) };
        });
        keys.sort((a, b) => {
          if (!a.key || !b.key) return Number(!!b.key) - Number(!!a.key);
          const delta = a.value - b.value;
          return direction * (isNaN(delta) ? compare.compare(a.key, b.key) : delta);
        });
        const group = document.createDocumentFragment();
        for (const { row } of keys) group.append(row);
        tbody.append(group);
      },
      "sort",
    );
    th.prepend(control);
  });
  const controls = el(
    "div",
    "table-controls",
    el("label", "table-search", icon(Search, 14), input),
    count,
  );
  const frame = el("div", "table-frame", controls, pane);
  if (!expanded) {
    controls.append(
      button("Expand table", Maximize2, () => {
        const { modal, inner } = dialog(root, "Table", "table-modal");
        scope.defer(() => modal.close());
        const marker = document.createComment("table");
        frame.replaceWith(marker);
        inner.append(frame);
        modal.onclose = () => {
          marker.replaceWith(frame);
        };
        input.focus();
      }),
    );
  }
  return frame;
}
export function csv(root: HTMLElement, text: string, delimiter: string, scope: Scope) {
  const { rows, more } = delimited(text, delimiter);
  if (!rows.length) return el("div", "notice", "Empty table");
  if (rows.reduce((n, row) => n + row.length, 0) > 100_000)
    throw new Error("Too many cells to display. Select Source to read the text.");
  const table = el("table");
  const head = table.createTHead().insertRow();
  for (const label of rows[0]) head.append(el("th", "", label));
  const body = table.createTBody();
  for (const row of rows.slice(1)) {
    const tr = body.insertRow();
    for (const value of row) tr.insertCell().textContent = value;
  }
  return el(
    "div",
    "csv-view",
    more && el("p", "muted", "Showing the first 5,000 rows."),
    tableView(root, table, scope, true),
  );
}
