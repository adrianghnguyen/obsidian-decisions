import {
  createFilterRowId,
  FILTER_OPERATOR_META,
  filterClauseToRows,
  getFilterOperatorMeta,
  parseTypedScalarInput,
  rowsToFilterClause,
  serializeScalarListForInput,
  type FilterRow,
  type FilterUiOperator,
} from "../../core/ruleset-builder-helpers";
import type { FilterClause } from "../../core/types";

const GROUPS: Array<"Values" | "Text & Lists" | "Presence" | "Dates" | "Numbers"> = [
  "Values",
  "Text & Lists",
  "Presence",
  "Dates",
  "Numbers",
];

export function renderExcludeFolderChips(
  parent: HTMLElement,
  folders: string[],
  placeholder: string,
  onChange: (next: string[] | undefined) => void
): void {
  const wrap = parent.createDiv({ cls: "decisions-builder-stack-sm" });
  const chipsRow = wrap.createDiv({ cls: "decisions-builder-chips" });

  if (folders.length === 0) {
    chipsRow.createSpan({
      cls: "decisions-builder-muted",
      text: "No skipped folders yet.",
    });
  } else {
    folders.forEach((entry, idx) => {
      const chip = chipsRow.createSpan({ cls: "decisions-builder-pill is-muted" });
      chip.createSpan({
        text: entry.replace(/\/\*\*$/, "").replace(/\/\*\.md$/, ""),
      });
      const rm = chip.createEl("button", {
        cls: "decisions-builder-chip-x",
        text: "×",
        attr: { type: "button", title: "Remove skipped folder" },
      });
      rm.addEventListener("click", () => {
        const next = folders.filter((_, i) => i !== idx);
        onChange(next.length > 0 ? next : undefined);
      });
    });
  }

  const addRow = wrap.createDiv({ cls: "decisions-builder-inline-row" });
  const input = addRow.createEl("input", {
    cls: "decisions-builder-input is-sm is-grow",
    attr: { type: "text", placeholder },
  });
  const addBtn = addRow.createEl("button", {
    cls: "decisions-builder-btn is-sm",
    text: "Skip folder",
    attr: { type: "button" },
  });

  const submit = () => {
    let val = input.value.trim();
    if (!val) return;
    if (!val.includes("*") && !val.endsWith(".md")) {
      val = `${val.replace(/^\/+|\/+$/g, "")}/**`;
    }
    if (!folders.includes(val)) {
      onChange([...folders, val]);
    }
    input.value = "";
  };
  addBtn.addEventListener("click", submit);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      submit();
    }
  });
}

export function renderFilterClauseEditor(
  parent: HTMLElement,
  opts: {
    heading: string;
    helper: string;
    clause: FilterClause | undefined;
    isExcludeWhere: boolean;
    onUpdateClause: (next: FilterClause | undefined, errors: string[]) => void;
    onStructuralChange: () => void;
  }
): void {
  const wrap = parent.createDiv({ cls: "decisions-builder-stack-sm" });
  const hdr = wrap.createDiv({ cls: "decisions-builder-row-between" });
  const titleBox = hdr.createDiv();
  titleBox.createDiv({ cls: "decisions-builder-label-sm", text: opts.heading });
  titleBox.createDiv({ cls: "decisions-builder-muted", text: opts.helper });

  const rows: FilterRow[] = filterClauseToRows(opts.clause);

  const errBox = wrap.createDiv({ cls: "decisions-builder-inline-error is-hidden" });
  const warnBox = wrap.createDiv({ cls: "decisions-builder-inline-warn is-hidden" });

  const updateOrHint = () => {
    if (!opts.isExcludeWhere) {
      warnBox.addClass("is-hidden");
      return;
    }
    const counts = new Map<string, number>();
    for (const r of rows) {
      const f = r.field.trim();
      if (!f) continue;
      counts.set(f, (counts.get(f) ?? 0) + 1);
    }
    const multi = Array.from(counts.entries()).find(([, c]) => c > 1);
    if (multi) {
      warnBox.setText(
        `Heads up: in "Skip notes where…", multiple conditions on "${multi[0]}" are OR'd (any match skips the note).`
      );
      warnBox.removeClass("is-hidden");
    } else {
      warnBox.addClass("is-hidden");
    }
  };

  const commit = () => {
    const res = rowsToFilterClause(rows);
    if (res.errors.length > 0) {
      errBox.setText(res.errors[0]);
      errBox.removeClass("is-hidden");
    } else {
      errBox.addClass("is-hidden");
    }
    updateOrHint();
    opts.onUpdateClause(res.clause, res.errors);
  };

  const addBtn = hdr.createEl("button", {
    cls: "decisions-builder-btn is-sm",
    text: "+ Add condition",
    attr: { type: "button" },
  });
  addBtn.addEventListener("click", () => {
    rows.push({
      id: createFilterRowId(),
      field: "status",
      uiOp: "eq",
      value: "draft",
    });
    commit();
    opts.onStructuralChange();
  });

  if (rows.length === 0) {
    wrap.createDiv({
      cls: "decisions-builder-empty-dashed",
      text: "No conditions yet.",
    });
    return;
  }

  const list = wrap.createDiv({ cls: "decisions-builder-stack-sm" });
  rows.forEach((row, idx) => {
    const meta = getFilterOperatorMeta(row.uiOp);
    const rowEl = list.createDiv({ cls: "decisions-builder-filter-row" });

    const fieldInput = rowEl.createEl("input", {
      cls: "decisions-builder-input is-sm decisions-builder-filter-field",
      attr: { type: "text", placeholder: "Property (e.g. status)", value: row.field },
    });
    fieldInput.addEventListener("input", () => {
      row.field = fieldInput.value;
      commit();
    });

    const opSelect = rowEl.createEl("select", {
      cls: "decisions-builder-input is-sm decisions-builder-filter-op",
    });
    for (const grp of GROUPS) {
      const og = opSelect.createEl("optgroup", { attr: { label: grp } });
      for (const m of FILTER_OPERATOR_META.filter((x) => x.group === grp)) {
        const optEl = og.createEl("option", { text: m.label, value: m.value });
        if (m.value === row.uiOp) optEl.selected = true;
      }
    }
    opSelect.addEventListener("change", () => {
      row.uiOp = opSelect.value as FilterUiOperator;
      const nextMeta = getFilterOperatorMeta(row.uiOp);
      if (nextMeta.kind === "none") {
        row.value = undefined;
      } else if (nextMeta.kind === "scalar_list" || nextMeta.kind === "string_list") {
        row.value = Array.isArray(row.value) ? row.value : row.value ? [String(row.value)] : [""];
      } else if (nextMeta.kind === "number") {
        row.value = typeof row.value === "number" ? row.value : 0;
      } else if (nextMeta.kind === "date") {
        row.value = typeof row.value === "string" && /^\d{4}-\d{2}-\d{2}/.test(row.value) ? row.value : "2026-01-01";
      } else {
        row.value = Array.isArray(row.value) ? row.value.join(", ") : String(row.value ?? "");
      }
      commit();
      opts.onStructuralChange();
    });

    if (meta.kind === "none") {
      rowEl.createSpan({
        cls: "decisions-builder-muted is-grow decisions-builder-italic",
        text: "no value needed",
      });
    } else if (meta.kind === "date") {
      const valInput = rowEl.createEl("input", {
        cls: "decisions-builder-input is-sm is-grow",
        attr: { type: "date", value: typeof row.value === "string" ? row.value : "" },
      });
      valInput.addEventListener("input", () => {
        row.value = valInput.value;
        commit();
      });
    } else if (meta.kind === "number") {
      const valInput = rowEl.createEl("input", {
        cls: "decisions-builder-input is-sm is-grow",
        attr: {
          type: "number",
          step: "any",
          placeholder: meta.placeholder ?? "0",
          value: row.value !== undefined ? String(row.value) : "",
        },
      });
      valInput.addEventListener("input", () => {
        row.value = valInput.value === "" ? undefined : Number(valInput.value);
        commit();
      });
    } else if (meta.kind === "scalar_list" || meta.kind === "string_list") {
      const valInput = rowEl.createEl("input", {
        cls: "decisions-builder-input is-sm is-grow",
        attr: {
          type: "text",
          placeholder: meta.placeholder ?? "a, b",
          value: serializeScalarListForInput(row.value),
        },
      });
      valInput.addEventListener("input", () => {
        const parts = valInput.value
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
        row.value =
          meta.kind === "scalar_list"
            ? parts.map((p) => parseTypedScalarInput(p))
            : parts;
        commit();
      });
    } else {
      const valInput = rowEl.createEl("input", {
        cls: "decisions-builder-input is-sm is-grow",
        attr: {
          type: "text",
          placeholder: meta.placeholder ?? "value",
          value: row.value !== undefined ? String(row.value) : "",
        },
      });
      valInput.addEventListener("input", () => {
        row.value =
          meta.kind === "scalar"
            ? parseTypedScalarInput(valInput.value)
            : valInput.value;
        commit();
      });
    }

    const delBtn = rowEl.createEl("button", {
      cls: "decisions-builder-btn is-ghost is-sm",
      text: "×",
      attr: { type: "button", title: "Remove condition" },
    });
    delBtn.addEventListener("click", () => {
      rows.splice(idx, 1);
      commit();
      opts.onStructuralChange();
    });
  });

  updateOrHint();
}
