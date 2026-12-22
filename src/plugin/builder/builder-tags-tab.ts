import type { BuilderRuleEntry } from "./builder-state";
import { createInfoIconButton, setTechHoverAttrs } from "./builder-tech-popover";

export interface TagsTabOptions {
  rule: BuilderRuleEntry;
  customThresholdOpen: boolean;
  onToggleCustomThreshold: (open: boolean) => void;
  onMutate: (structural?: boolean) => void;
}

export function renderTagsTab(container: HTMLElement, opts: TagsTabOptions): void {
  container.empty();
  const rs = opts.rule.config;
  const wrap = container.createDiv({ cls: "decisions-builder-max-w" });
  const card = wrap.createDiv({ cls: "decisions-builder-card decisions-builder-stack" });

  const enabled = rs.tag_rules !== undefined;
  const hdr = card.createDiv({ cls: "decisions-builder-row-between" });
  const left = hdr.createDiv();
  const titleRow = left.createDiv({ cls: "decisions-builder-label-row" });
  titleRow.createSpan({ cls: "decisions-builder-label", text: "Auto-Tags" });
  createInfoIconButton(titleRow, "tag-rules", "Technical details for tag_rules");
  left.createDiv({
    cls: "decisions-builder-muted",
    text: "Automatically add matching tags to a note. Existing tags are never removed.",
  });

  const sw = hdr.createEl("button", {
    cls: `decisions-builder-switch ${enabled ? "is-on" : ""}`,
    attr: { type: "button", role: "switch", "aria-checked": String(enabled) },
  });
  sw.createSpan({ cls: "decisions-builder-switch-knob" });
  setTechHoverAttrs(sw, {
    yaml: "tag_rules · write_mode: append_tags",
    desc: "Evaluates each candidate tag as a batched noul check, strips leading #, and appends passing tags to YAML tags.",
    target: "ruleset:tag_rules",
  });
  sw.addEventListener("click", () => {
    if (enabled) {
      delete rs.tag_rules;
    } else {
      rs.tag_rules = {
        threshold: 0.8,
        write_mode: "append_tags",
        candidates: { "#idea": "Proposes a new project or experiment" },
      };
    }
    opts.onMutate(true);
  });

  if (!rs.tag_rules) return;

  const tr = rs.tag_rules;
  const body = card.createDiv({ cls: "decisions-builder-stack decisions-builder-divider-top" });

  const listHdr = body.createDiv({ cls: "decisions-builder-row-between" });
  listHdr.createSpan({ cls: "decisions-builder-label-sm", text: "Tags to consider" });
  const addBtn = listHdr.createEl("button", {
    cls: "decisions-builder-btn is-sm",
    text: "+ Add tag",
    attr: { type: "button" },
  });
  addBtn.addEventListener("click", () => {
    let n = Object.keys(tr.candidates).length + 1;
    while (`#tag-${n}` in tr.candidates) n += 1;
    tr.candidates[`#tag-${n}`] = "";
    opts.onMutate(true);
  });

  const entries = Object.entries(tr.candidates);
  if (entries.length === 0) {
    body.createDiv({
      cls: "decisions-builder-empty-dashed",
      text: "No tags yet. Click + Add tag to get started.",
    });
  } else {
    const tableWrap = body.createDiv({ cls: "decisions-builder-table-wrap" });
    const table = tableWrap.createEl("table", { cls: "decisions-builder-table" });
    const thead = table.createEl("thead").createEl("tr");
    thead.createEl("th", { text: "Tag" });
    thead.createEl("th", { text: "Add this tag when…" });
    thead.createEl("th", { text: "" });

    const tbody = table.createEl("tbody");
    for (const [tag, desc] of entries) {
      const row = tbody.createEl("tr");
      let curTag = tag;
      const keyCell = row.createEl("td");
      const keyIn = keyCell.createEl("input", {
        cls: "decisions-builder-input is-sm is-full",
        attr: { type: "text", value: tag, placeholder: "#idea" },
      });
      keyIn.addEventListener("change", () => {
        const nextTag = keyIn.value.trim();
        if (!nextTag || nextTag === curTag || nextTag in tr.candidates) {
          keyIn.value = curTag;
          return;
        }
        const rebuilt: Record<string, string> = {};
        for (const [k, v] of Object.entries(tr.candidates)) {
          rebuilt[k === curTag ? nextTag : k] = v;
        }
        tr.candidates = rebuilt;
        curTag = nextTag;
        opts.onMutate(true);
      });

      const descCell = row.createEl("td");
      const descIn = descCell.createEl("input", {
        cls: "decisions-builder-input is-sm is-full",
        attr: { type: "text", value: desc, placeholder: "Describe when to apply it" },
      });
      descIn.addEventListener("input", () => {
        tr.candidates[curTag] = descIn.value;
        opts.onMutate(false);
      });

      const delCell = row.createEl("td");
      const delBtn = delCell.createEl("button", {
        cls: "decisions-builder-btn is-ghost is-sm",
        text: "×",
        attr: { type: "button", title: "Remove tag" },
      });
      delBtn.addEventListener("click", () => {
        delete tr.candidates[curTag];
        opts.onMutate(true);
      });
    }
  }

  // Threshold presets
  const thSec = body.createDiv({ cls: "decisions-builder-stack-sm decisions-builder-divider-top" });
  thSec.createDiv({
    cls: "decisions-builder-label-sm",
    text: "How sure should AI be before adding a tag?",
  });
  const effTh = tr.threshold ?? 0.8;
  const pctVal = Math.round(effTh * 100);
  const is70 = pctVal === 70 && !opts.customThresholdOpen;
  const is80 = pctVal === 80 && !opts.customThresholdOpen;
  const is90 = pctVal === 90 && !opts.customThresholdOpen;
  const isCustom = opts.customThresholdOpen || (!is70 && !is80 && !is90);

  const presets = thSec.createDiv({ cls: "decisions-builder-chips" });
  for (const [val, label, active] of [
    [0.7, "Relaxed (70%)", is70],
    [0.8, "Balanced (80%)", is80],
    [0.9, "Strict (90%)", is90],
  ] as const) {
    const btn = presets.createEl("button", {
      cls: `decisions-builder-preset-btn ${active ? "is-active" : ""}`,
      text: label,
      attr: { type: "button" },
    });
    setTechHoverAttrs(btn, {
      yaml: `tag_rules.threshold: ${val.toFixed(2)}`,
      desc: `Appends candidate tags whose noul probability is >= ${val.toFixed(2)}.`,
      target: "tag_rules:threshold",
    });
    btn.addEventListener("click", () => {
      tr.threshold = val;
      opts.onToggleCustomThreshold(false);
      opts.onMutate(true);
    });
  }

  const cusBtn = presets.createEl("button", {
    cls: `decisions-builder-preset-btn ${isCustom ? "is-active" : ""}`,
    text: "Custom…",
    attr: { type: "button" },
  });
  setTechHoverAttrs(cusBtn, {
    yaml: `tag_rules.threshold: ${effTh.toFixed(2)}`,
    desc: "Opens a slider to set any tag cutoff between 0% and 100%.",
    target: "tag_rules:threshold",
  });
  cusBtn.addEventListener("click", () => opts.onToggleCustomThreshold(true));

  if (isCustom) {
    const slRow = thSec.createDiv({ cls: "decisions-builder-slider-row" });
    const sl = slRow.createEl("input", {
      cls: "decisions-builder-slider is-grow",
      attr: { type: "range", min: "0", max: "100", step: "5", value: String(pctVal) },
    });
    const pEl = slRow.createSpan({ cls: "decisions-builder-pill is-primary", text: `${pctVal}%` });
    sl.addEventListener("input", () => {
      const p = Number.parseInt(sl.value, 10);
      tr.threshold = p / 100;
      pEl.setText(`${p}%`);
      opts.onMutate(false);
    });
  }
}
