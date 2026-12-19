/** Table tools for instant-rendering mode. Wysiwyg has its own floating strip
    over the table; here the same commands join the main toolbar while the caret
    is inside a table. The icons are the ones Vditor draws on that strip. */

type Align = "left" | "center" | "right";

type TableCommand =
  | `align-${Align}`
  | "insert-row-above"
  | "insert-row-below"
  | "insert-column-left"
  | "insert-column-right"
  | "delete-row"
  | "delete-column";

const COMMANDS: { command: TableCommand; label: string; icon: string }[][] = [
  [
    { command: "align-left", label: "本列左对齐", icon: "align-left" },
    { command: "align-center", label: "本列居中对齐", icon: "align-center" },
    { command: "align-right", label: "本列右对齐", icon: "align-right" },
  ],
  [
    { command: "insert-row-above", label: "在上方插入行", icon: "insert-rowb" },
    { command: "insert-row-below", label: "在下方插入行", icon: "insert-row" },
    { command: "insert-column-left", label: "在左侧插入列", icon: "insert-columnb" },
    { command: "insert-column-right", label: "在右侧插入列", icon: "insert-column" },
  ],
  [
    { command: "delete-row", label: "删除行", icon: "delete-row" },
    { command: "delete-column", label: "删除列", icon: "delete-column" },
  ],
];

interface TableCell {
  table: HTMLTableElement;
  row: HTMLTableRowElement;
  cell: HTMLTableCellElement;
}

export interface TableToolbarControls {
  readOnly: () => boolean;
  recordHistory: () => void;
  persist: () => void;
}

function cellAtCaret(root: HTMLElement): TableCell | null {
  const node = document.getSelection()?.focusNode;
  if (!node || !root.contains(node)) return null;
  const element = node instanceof Element ? node : node.parentElement;
  const cell = element?.closest<HTMLTableCellElement>("td, th");
  const row = cell?.closest("tr");
  const table = cell?.closest("table");
  // Raw HTML tables are rendered into a preview; only Markdown tables are editable.
  if (!cell || !row || table?.dataset.type !== "table" || !table.closest(".vditor-ir")) return null;
  return { table, row, cell };
}

function placeCaret(cell: Element | null | undefined) {
  if (!cell) return;
  const range = document.createRange();
  range.selectNodeContents(cell);
  range.collapse(false);
  const selection = document.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function emptyCell(tag: "td" | "th", align: string | null) {
  const cell = document.createElement(tag);
  if (align) cell.setAttribute("align", align);
  cell.textContent = " ";
  return cell;
}

/** An empty row with the column count and alignment of `source`. */
function emptyRowLike(source: HTMLTableRowElement, tag: "td" | "th") {
  const row = document.createElement("tr");
  row.append(...Array.from(source.cells, (cell) => emptyCell(tag, cell.getAttribute("align"))));
  return row;
}

function firstBody(table: HTMLTableElement) {
  return table.tBodies[0] ?? table.createTBody();
}

function setColumnAlign(table: HTMLTableElement, column: number, align: Align | null) {
  for (const row of table.rows) {
    const cell = row.cells[column];
    if (align) cell?.setAttribute("align", align);
    else cell?.removeAttribute("align");
  }
}

function insertRow({ table, row, cell }: TableCell, above: boolean) {
  if (cell.tagName !== "TH") {
    row.insertAdjacentElement(above ? "beforebegin" : "afterend", emptyRowLike(row, "td"));
    return;
  }
  if (!above) {
    firstBody(table).prepend(emptyRowLike(row, "td"));
    return;
  }
  // Markdown allows one header row, so the old header becomes the first body row.
  const column = cell.cellIndex;
  const demoted = emptyRowLike(row, "td");
  Array.from(row.cells).forEach((source, index) => {
    demoted.cells[index].replaceChildren(...source.childNodes);
  });
  row.replaceWith(emptyRowLike(row, "th"));
  firstBody(table).prepend(demoted);
  placeCaret(demoted.cells[column]);
}

function insertColumn({ table, cell }: TableCell, before: boolean) {
  const column = cell.cellIndex;
  for (const row of table.rows) {
    const tag = row.parentElement?.tagName === "THEAD" ? "th" : "td";
    row.cells[column]?.insertAdjacentElement(before ? "beforebegin" : "afterend", emptyCell(tag, null));
  }
}

function deleteRow({ table, row, cell }: TableCell) {
  const column = cell.cellIndex;
  const body = row.parentElement;
  const next = table.rows[row.rowIndex + 1] ?? table.rows[row.rowIndex - 1];
  row.remove();
  if (body?.tagName === "TBODY" && !body.childElementCount) body.remove();
  placeCaret(next?.cells[column]);
}

function deleteColumn({ table, row, cell }: TableCell) {
  const column = cell.cellIndex;
  const next = cell.nextElementSibling ?? cell.previousElementSibling;
  for (const item of Array.from(table.rows)) item.cells[column]?.remove();
  placeCaret(next ?? row.cells[0]);
}

function runCommand(command: TableCommand, target: TableCell) {
  switch (command) {
    case "align-left":
    case "align-center":
    case "align-right": {
      const align = command.slice("align-".length) as Align;
      // Pressing the active alignment again returns the column to plain `---`.
      const current = target.cell.getAttribute("align");
      setColumnAlign(target.table, target.cell.cellIndex, current === align ? null : align);
      return;
    }
    case "insert-row-above": return insertRow(target, true);
    case "insert-row-below": return insertRow(target, false);
    case "insert-column-left": return insertColumn(target, true);
    case "insert-column-right": return insertColumn(target, false);
    case "delete-row": return deleteRow(target);
    case "delete-column": return deleteColumn(target);
  }
}

function isDisabled(command: TableCommand, { row, cell }: TableCell) {
  if (command === "delete-row") return cell.tagName === "TH";
  if (command === "delete-column") return row.cells.length === 1;
  return false;
}

function divider() {
  const element = document.createElement("div");
  element.className = "vditor-toolbar__divider";
  return element;
}

export function installTableToolbar(root: HTMLElement, controls: TableToolbarControls) {
  const toolbar = root.querySelector<HTMLElement>(".vditor-toolbar");
  const buttons = new Map<TableCommand, HTMLButtonElement>();
  const group = document.createElement("div");
  group.className = "hyperspace-table-tools";
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "表格");
  group.hidden = true;

  const refresh = () => {
    const target = controls.readOnly() ? null : cellAtCaret(root);
    group.hidden = !target;
    toolbar?.classList.toggle("is-in-table", Boolean(target));
    if (!target) return;
    const align = target.cell.getAttribute("align");
    for (const [command, button] of buttons) {
      const disabled = isDisabled(command, target);
      button.classList.toggle("vditor-menu--disabled", disabled);
      button.setAttribute("aria-disabled", String(disabled));
      if (command.startsWith("align-")) {
        const current = command === `align-${align}`;
        button.classList.toggle("vditor-menu--current", current);
        button.setAttribute("aria-pressed", String(current));
      }
    }
  };

  const run = (command: TableCommand) => {
    if (controls.readOnly()) return;
    // Typing reaches the undo stack on a delay. Flush it first so undo takes
    // back this command alone.
    controls.recordHistory();
    const target = cellAtCaret(root);
    if (!target || isDisabled(command, target)) return;
    runCommand(command, target);
    controls.recordHistory();
    controls.persist();
    refresh();
  };

  for (const commands of COMMANDS) {
    group.append(divider());
    for (const { command, label, icon } of commands) {
      const item = document.createElement("div");
      item.className = "vditor-toolbar__item";
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.tableCommand = command;
      button.setAttribute("aria-label", label);
      button.title = label;
      button.innerHTML = `<svg aria-hidden="true"><use xlink:href="#vditor-icon-${icon}"></use></svg>`;
      button.addEventListener("click", () => run(command));
      item.append(button);
      group.append(item);
      buttons.set(command, button);
    }
  }

  // Keep the caret in the cell while a tool is pressed.
  group.addEventListener("mousedown", (event) => event.preventDefault());
  // Sit before the flexible gap, so showing the group moves no other button.
  const undo = toolbar?.querySelector('button[data-type="undo"]')?.closest(".vditor-toolbar__item");
  toolbar?.insertBefore(group, undo?.previousElementSibling ?? null);
  document.addEventListener("selectionchange", refresh);
  refresh();

  return {
    refresh,
    remove: () => {
      document.removeEventListener("selectionchange", refresh);
      group.remove();
    },
  };
}
