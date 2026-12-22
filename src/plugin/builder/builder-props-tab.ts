import { setIcon } from "obsidian";
import type { FieldRule } from "../../core/types";
import type { BuilderRuleEntry } from "./builder-state";
import { createInfoIconButton, setTechHoverAttrs } from "./builder-tech-popover";

function parseScoreNum(level: string, idx: number): string {
  const m = level.trim().match(/^(-?\d+)\b/);
  return m ? m[1] : String(idx);
}

function getScoreRangeLabel(criteria: string[]): string {
  if (criteria.length === 0) return "Rating scale";
  const first = parseScoreNum(criteria[0], 0);
  const last = parseScoreNum(criteria[criteria.length - 1], criteria.length - 1);
  return first !== last ? `Rating ${first}–${last}` : "Rating scale";
}

export interface PropsTabOptions {
  rule: BuilderRuleEntry;
  expandedKeys: Set<string>;
  advancedOpenKeys: Set<string>;
  onToggleExpand: (fieldKey: string) => void;
  onToggleAdvanced: (fieldKey: string) => void;
  onMutate: (structural?: boolean) => void;
}

export function renderPropsTab(container: HTMLElement, opts: PropsTabOptions): void {
  container.empty();
  const rs = opts.rule.config;
  const wrap = container.createDiv({ cls: "decisions-builder-max-w decisions-builder-stack" });

  // Top bar
  const topBar = wrap.createDiv({ cls: "decisions-builder-row-between" });
  topBar.createDiv({
    cls: "decisions-builder-muted",
    text: "Choose which Obsidian Properties AI should fill in for each note.",
  });
  const addBtns = topBar.createDiv({ cls: "decisions-builder-chips" });

  const makeNewField = (type: FieldRule["type"]) => {
    const existingKeys = new Set(Object.keys(rs.fields));
    let n = existingKeys.size + 1;
    const prefix = type === "noul" ? "check" : type === "score" ? "rating" : "label";
    while (existingKeys.has(`${prefix}_${n}`)) n += 1;
    const key = `${prefix}_${n}`;
    if (type === "choice") {
      rs.fields[key] = {
        type: "choice",
        write_mode: "fill_if_empty",
        instructions: "Pick the best option for this note.",
        criteria: { option_a: "First option", option_b: "Second option" },
      };
    } else if (type === "score") {
      rs.fields[key] = {
        type: "score",
        write_mode: "fill_if_empty",
        instructions: "Rate this note on the scale.",
        criteria: [
          "1 - Very low",
          "2 - Low",
          "3 - Neutral",
          "4 - Good",
          "5 - Great",
        ],
      };
    } else {
      rs.fields[key] = {
        type: "noul",
        write_mode: "update",
        instructions: "Does this note mention this?",
      };
    }
    opts.expandedKeys.add(`${opts.rule.uid}:${key}`);
    opts.onMutate(true);
  };

  for (const [type, label, yamlHint, descHint] of [
    [
      "choice",
      "+ Single choice",
      "type: choice",
      "Single-select map of 2–255 option IDs to descriptions. Writes the winning ID.",
    ],
    [
      "score",
      "+ Rating scale",
      "type: score",
      "Ordered rubric array of 2–255 levels. Writes the leading integer (or 0-based index).",
    ],
    [
      "noul",
      "+ Yes / No",
      "type: noul",
      "Yes/no probability check. Supports standard threshold or asymmetric flag_above.",
    ],
  ] as const) {
    const btn = addBtns.createEl("button", {
      cls: "decisions-builder-btn is-sm",
      text: label,
      attr: { type: "button" },
    });
    setTechHoverAttrs(btn, { yaml: yamlHint, desc: descHint, target: "ruleset:fields" });
    btn.addEventListener("click", () => makeNewField(type));
  }

  const entries = Object.entries(rs.fields);
  if (entries.length === 0) {
    wrap.createDiv({
      cls: "decisions-builder-empty-dashed decisions-builder-p-lg",
      text: "No properties yet. Add a Single choice, Rating scale, or Yes / No property above.",
    });
    return;
  }

  const rsPct = Math.round((rs.auto_apply_threshold ?? 0.85) * 100);
  const stack = wrap.createDiv({ cls: "decisions-builder-stack-sm" });

  entries.forEach(([fieldKey, field], idx) => {
    const expandId = `${opts.rule.uid}:${fieldKey}`;
    const expanded = opts.expandedKeys.has(expandId);
    const card = stack.createDiv({ cls: "decisions-builder-card is-flush" });

    // Collapsed header
    const hdr = card.createDiv({ cls: "decisions-builder-prop-hdr" });
    hdr.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest(".decisions-builder-card-actions")) return;
      opts.onToggleExpand(fieldKey);
    });

    const left = hdr.createDiv({ cls: "decisions-builder-prop-left" });
    const chev = left.createSpan({ cls: "decisions-builder-inline-icon" });
    setIcon(chev, expanded ? "chevron-down" : "chevron-right");

    const meta = left.createDiv({ cls: "decisions-builder-min-w-0" });
    const titleRow = meta.createDiv({ cls: "decisions-builder-label-row decisions-builder-wrap" });
    const nameSpan = titleRow.createSpan({
      cls: "decisions-builder-label-sm",
      text: fieldKey || "Untitled property",
    });

    if (field.type === "choice") {
      titleRow.createSpan({ cls: "decisions-builder-pill is-accent", text: "Single choice" });
    } else if (field.type === "score") {
      titleRow.createSpan({
        cls: "decisions-builder-pill is-primary",
        text: getScoreRangeLabel(field.criteria),
      });
    } else if (field.flag_above !== undefined) {
      titleRow.createSpan({
        cls: "decisions-builder-pill is-error",
        text: `Safety check · ≥${Math.round(field.flag_above * 100)}%`,
      });
    } else {
      titleRow.createSpan({ cls: "decisions-builder-pill is-muted", text: "Yes / No" });
    }

    if (field.write_mode === "update" && !(field.type === "noul" && field.flag_above !== undefined)) {
      titleRow.createSpan({ cls: "decisions-builder-pill is-warn", text: "Updates on edit" });
    }
    if (field.threshold !== undefined && !(field.type === "noul" && field.flag_above !== undefined)) {
      titleRow.createSpan({
        cls: "decisions-builder-pill is-primary",
        text: `Custom ${Math.round(field.threshold * 100)}%`,
      });
    }

    if (!expanded && field.instructions.trim()) {
      meta.createDiv({
        cls: "decisions-builder-muted decisions-builder-truncate",
        text: field.instructions,
      });
    }

    const actions = hdr.createDiv({ cls: "decisions-builder-card-actions is-always" });
    const reorderFields = (dir: -1 | 1) => {
      const targetIdx = idx + dir;
      if (targetIdx < 0 || targetIdx >= entries.length) return;
      const reordered = [...entries];
      const [moved] = reordered.splice(idx, 1);
      reordered.splice(targetIdx, 0, moved);
      rs.fields = Object.fromEntries(reordered);
      opts.onMutate(true);
    };

    const upBtn = actions.createEl("button", {
      cls: "decisions-builder-icon-btn",
      text: "↑",
      attr: { type: "button", title: "Move up" },
    });
    upBtn.disabled = idx === 0;
    upBtn.addEventListener("click", () => reorderFields(-1));

    const downBtn = actions.createEl("button", {
      cls: "decisions-builder-icon-btn",
      text: "↓",
      attr: { type: "button", title: "Move down" },
    });
    downBtn.disabled = idx === entries.length - 1;
    downBtn.addEventListener("click", () => reorderFields(1));

    const delBtn = actions.createEl("button", {
      cls: "decisions-builder-icon-btn",
      attr: { type: "button", title: "Remove property", "aria-label": "Remove property" },
    });
    setIcon(delBtn, "trash-2");
    delBtn.addEventListener("click", () => {
      delete rs.fields[fieldKey];
      opts.expandedKeys.delete(expandId);
      opts.onMutate(true);
    });

    if (!expanded) return;

    // Expanded editor body
    const body = card.createDiv({ cls: "decisions-builder-accordion-body decisions-builder-stack" });

    // Row 1: Property name + Answer type
    const r1 = body.createDiv({ cls: "decisions-builder-grid-2" });
    const kWrap = r1.createDiv({ cls: "decisions-builder-stack-xs" });
    kWrap.createSpan({ cls: "decisions-builder-label-sm", text: "Property name" });
    const kInput = kWrap.createEl("input", {
      cls: "decisions-builder-input is-sm",
      attr: { type: "text", value: fieldKey, placeholder: "e.g. mood" },
    });
    kWrap.createDiv({
      cls: "decisions-builder-muted",
      text: "Name of the property in Obsidian",
    });
    let currentKey = fieldKey;
    kInput.addEventListener("change", () => {
      const nextKey = kInput.value.trim();
      if (!nextKey || nextKey === currentKey || nextKey in rs.fields) {
        kInput.value = currentKey;
        return;
      }
      const rebuilt: Record<string, FieldRule> = {};
      for (const [k, v] of Object.entries(rs.fields)) {
        rebuilt[k === currentKey ? nextKey : k] = v;
      }
      rs.fields = rebuilt;
      opts.expandedKeys.delete(`${opts.rule.uid}:${currentKey}`);
      opts.expandedKeys.add(`${opts.rule.uid}:${nextKey}`);
      currentKey = nextKey;
      nameSpan.setText(nextKey);
      opts.onMutate(true);
    });

    const tWrap = r1.createDiv({ cls: "decisions-builder-stack-xs" });
    const tHdr = tWrap.createDiv({ cls: "decisions-builder-label-row" });
    tHdr.createSpan({ cls: "decisions-builder-label-sm", text: "Answer type" });
    createInfoIconButton(tHdr, "prop-type", "Technical details for question types", fieldKey);
    const tSel = tWrap.createEl("select", { cls: "decisions-builder-input is-sm" });
    for (const [val, label] of [
      ["choice", "Single choice — Pick one option"],
      ["score", "Rating scale — Number scale (like 1–5)"],
      ["noul", "Yes / No check — Checkbox property"],
    ] as const) {
      const o = tSel.createEl("option", { value: val, text: label });
      if (field.type === val) o.selected = true;
    }
    tSel.addEventListener("change", () => {
      const nextType = tSel.value as FieldRule["type"];
      if (nextType === field.type) return;
      if (nextType === "choice") {
        rs.fields[fieldKey] = {
          type: "choice",
          write_mode: field.write_mode,
          threshold: field.threshold,
          instructions: field.instructions,
          criteria: { option_a: "First option", option_b: "Second option" },
        };
      } else if (nextType === "score") {
        rs.fields[fieldKey] = {
          type: "score",
          write_mode: field.write_mode,
          threshold: field.threshold,
          instructions: field.instructions,
          criteria: ["1 - Very low", "2 - Low", "3 - Neutral", "4 - Good", "5 - Great"],
        };
      } else {
        rs.fields[fieldKey] = {
          type: "noul",
          write_mode: field.write_mode,
          threshold: field.threshold,
          instructions: field.instructions,
        };
      }
      opts.onMutate(true);
    });

    // Row 2: Instructions
    const instWrap = body.createDiv({ cls: "decisions-builder-stack-xs" });
    instWrap.createSpan({ cls: "decisions-builder-label-sm", text: "What should AI look for?" });
    const instArea = instWrap.createEl("textarea", {
      cls: "decisions-builder-input decisions-builder-textarea",
      attr: { rows: "2", placeholder: "Explain in plain English what to decide." },
    });
    instArea.value = field.instructions;
    instArea.addEventListener("input", () => {
      field.instructions = instArea.value;
      opts.onMutate(false);
    });

    // Row 3: Type-specific editor
    if (field.type === "choice") {
      const cWrap = body.createDiv({ cls: "decisions-builder-stack-sm" });
      const cHdr = cWrap.createDiv({ cls: "decisions-builder-row-between" });
      cHdr.createSpan({ cls: "decisions-builder-label-sm", text: "Allowed options" });
      const addOptBtn = cHdr.createEl("button", {
        cls: "decisions-builder-btn is-sm",
        text: "+ Add option",
        attr: { type: "button" },
      });
      addOptBtn.addEventListener("click", () => {
        let n = Object.keys(field.criteria).length + 1;
        while (`option_${n}` in field.criteria) n += 1;
        field.criteria[`option_${n}`] = "";
        opts.onMutate(true);
      });

      for (const [optKey, optDesc] of Object.entries(field.criteria)) {
        const optRow = cWrap.createDiv({ cls: "decisions-builder-opt-row" });
        let curOpt = optKey;
        const okIn = optRow.createEl("input", {
          cls: "decisions-builder-input is-sm decisions-builder-opt-key",
          attr: { type: "text", value: optKey, placeholder: "Value saved" },
        });
        okIn.addEventListener("change", () => {
          const nextOpt = okIn.value.trim();
          if (!nextOpt || nextOpt === curOpt || nextOpt in field.criteria) {
            okIn.value = curOpt;
            return;
          }
          const rebuilt: Record<string, string> = {};
          for (const [k, v] of Object.entries(field.criteria)) {
            rebuilt[k === curOpt ? nextOpt : k] = v;
          }
          field.criteria = rebuilt;
          curOpt = nextOpt;
          opts.onMutate(true);
        });
        const odIn = optRow.createEl("input", {
          cls: "decisions-builder-input is-sm is-grow",
          attr: { type: "text", value: optDesc, placeholder: "When to choose it" },
        });
        odIn.addEventListener("input", () => {
          field.criteria[curOpt] = odIn.value;
          opts.onMutate(false);
        });
        const delOpt = optRow.createEl("button", {
          cls: "decisions-builder-btn is-ghost is-sm",
          text: "×",
          attr: { type: "button", title: "Remove option" },
        });
        delOpt.addEventListener("click", () => {
          delete field.criteria[curOpt];
          opts.onMutate(true);
        });
      }
    } else if (field.type === "score") {
      const sWrap = body.createDiv({ cls: "decisions-builder-stack-sm" });
      const sHdr = sWrap.createDiv({ cls: "decisions-builder-row-between decisions-builder-wrap" });
      sHdr.createSpan({ cls: "decisions-builder-label-sm", text: "Rating levels" });
      const sBtns = sHdr.createDiv({ cls: "decisions-builder-chips" });
      const b15 = sBtns.createEl("button", {
        cls: "decisions-builder-btn is-sm",
        text: "1–5 Scale",
        attr: { type: "button" },
      });
      b15.addEventListener("click", () => {
        field.criteria = [
          "1 - Very low",
          "2 - Low",
          "3 - Neutral",
          "4 - Good",
          "5 - Great",
        ];
        opts.onMutate(true);
      });
      const b03 = sBtns.createEl("button", {
        cls: "decisions-builder-btn is-sm",
        text: "0–3 Scale",
        attr: { type: "button" },
      });
      b03.addEventListener("click", () => {
        field.criteria = ["0 - None", "1 - Low", "2 - Medium", "3 - High"];
        opts.onMutate(true);
      });
      const addLvl = sBtns.createEl("button", {
        cls: "decisions-builder-btn is-sm",
        text: "+ Add level",
        attr: { type: "button" },
      });
      addLvl.addEventListener("click", () => {
        field.criteria.push(`${field.criteria.length + 1} - New level`);
        opts.onMutate(true);
      });

      field.criteria.forEach((lvl, lIdx) => {
        const lRow = sWrap.createDiv({ cls: "decisions-builder-score-row" });
        const upL = lRow.createEl("button", {
          cls: "decisions-builder-icon-btn",
          text: "↑",
          attr: { type: "button", title: "Move up" },
        });
        upL.disabled = lIdx === 0;
        upL.addEventListener("click", () => {
          const [it] = field.criteria.splice(lIdx, 1);
          field.criteria.splice(lIdx - 1, 0, it);
          opts.onMutate(true);
        });
        const dnL = lRow.createEl("button", {
          cls: "decisions-builder-icon-btn",
          text: "↓",
          attr: { type: "button", title: "Move down" },
        });
        dnL.disabled = lIdx === field.criteria.length - 1;
        dnL.addEventListener("click", () => {
          const [it] = field.criteria.splice(lIdx, 1);
          field.criteria.splice(lIdx + 1, 0, it);
          opts.onMutate(true);
        });
        const lvlIn = lRow.createEl("input", {
          cls: "decisions-builder-input is-sm is-grow",
          attr: { type: "text", value: lvl, placeholder: "e.g. 1 - Very low" },
        });
        const savePill = lRow.createSpan({
          cls: "decisions-builder-pill is-accent",
          text: `Saves ${parseScoreNum(lvl, lIdx)}`,
        });
        lvlIn.addEventListener("input", () => {
          field.criteria[lIdx] = lvlIn.value;
          savePill.setText(`Saves ${parseScoreNum(lvlIn.value, lIdx)}`);
          opts.onMutate(false);
        });
        const delL = lRow.createEl("button", {
          cls: "decisions-builder-btn is-ghost is-sm",
          text: "×",
          attr: { type: "button", title: "Remove level" },
        });
        delL.addEventListener("click", () => {
          field.criteria.splice(lIdx, 1);
          opts.onMutate(true);
        });
      });
    } else {
      // Noul: Safety check mode box
      const isSafety = field.flag_above !== undefined;
      const faPct = Math.round((field.flag_above ?? 0.15) * 100);
      const box = body.createDiv({
        cls: `decisions-builder-safety-box ${isSafety ? "is-risk" : ""}`,
      });
      const boxTop = box.createDiv({ cls: "decisions-builder-row-between" });
      const info = boxTop.createDiv();
      const sLbl = info.createDiv({ cls: "decisions-builder-label-row" });
      sLbl.createSpan({ cls: "decisions-builder-label-sm", text: "Safety check mode" });
      createInfoIconButton(sLbl, "prop-safety", "Technical details for flag_above", fieldKey);
      info.createDiv({
        cls: "decisions-builder-muted",
        text: "Flag as Yes if there's even a small chance (great for privacy, PII, or secrets).",
      });

      const sw = boxTop.createEl("button", {
        cls: `decisions-builder-switch ${isSafety ? "is-risk-on" : ""}`,
        attr: { type: "button", role: "switch", "aria-checked": String(isSafety) },
      });
      sw.createSpan({ cls: "decisions-builder-switch-knob" });
      setTechHoverAttrs(sw, {
        yaml: isSafety ? `flag_above: ${(field.flag_above ?? 0.15).toFixed(2)}` : "type: noul · standard threshold",
        desc: isSafety
          ? `Writes true whenever P(true) >= ${faPct}% (otherwise false).`
          : "Turn on to flag as true at a low probability cutoff (flag_above).",
        target: "field:flag_above,field:type",
        field: fieldKey,
      });
      sw.addEventListener("click", () => {
        if (isSafety) {
          delete field.flag_above;
        } else {
          field.flag_above = 0.15;
          delete field.threshold;
          field.write_mode = "update";
        }
        opts.onMutate(true);
      });

      if (isSafety) {
        const sBody = box.createDiv({ cls: "decisions-builder-stack-sm decisions-builder-divider-top" });
        sBody.createDiv({ cls: "decisions-builder-label-sm", text: "How sensitive should this check be?" });
        const presets = sBody.createDiv({ cls: "decisions-builder-chips" });
        for (const [val, label] of [
          [0.1, "Very cautious (10%)"],
          [0.15, "Cautious (15%)"],
          [0.25, "Moderate (25%)"],
        ] as const) {
          const pb = presets.createEl("button", {
            cls: `decisions-builder-preset-btn ${Math.round(val * 100) === faPct ? "is-risk-active" : ""}`,
            text: label,
            attr: { type: "button" },
          });
          setTechHoverAttrs(pb, {
            yaml: `type: noul · flag_above: ${val.toFixed(2)}`,
            desc: `Writes true if AI estimates >= ${Math.round(val * 100)}% probability (otherwise false).`,
            target: "field:flag_above",
            field: fieldKey,
          });
          pb.addEventListener("click", () => {
            field.flag_above = val;
            opts.onMutate(true);
          });
        }
        const slRow = sBody.createDiv({ cls: "decisions-builder-slider-row" });
        const sl = slRow.createEl("input", {
          cls: "decisions-builder-slider is-risk is-grow",
          attr: { type: "range", min: "5", max: "95", step: "5", value: String(faPct) },
        });
        const pill = slRow.createSpan({
          cls: "decisions-builder-pill is-error",
          text: `Flag ≥ ${faPct}%`,
        });
        sl.addEventListener("input", () => {
          const p = Number.parseInt(sl.value, 10);
          field.flag_above = p / 100;
          pill.setText(`Flag ≥ ${p}%`);
          opts.onMutate(false);
        });
      }
    }

    // Row 4: Write mode
    const wmWrap = body.createDiv({ cls: "decisions-builder-stack-sm" });
    const wmHdr = wmWrap.createDiv({ cls: "decisions-builder-label-row" });
    wmHdr.createSpan({ cls: "decisions-builder-label-sm", text: "If this property is already filled in" });
    createInfoIconButton(wmHdr, "prop-writemode", "Technical details for write_mode", fieldKey);
    const wmGrid = wmWrap.createDiv({ cls: "decisions-builder-grid-2" });
    const curWm = field.write_mode ?? "fill_if_empty";
    for (const [val, title, desc, techDesc] of [
      [
        "fill_if_empty",
        "Keep my edits",
        "Only fill in if blank",
        "Skips writing if the property already has a non-empty value, preserving manual edits.",
      ],
      [
        "update",
        "Keep up to date",
        "Overwrite if the note changes",
        "Overwrites the property whenever the note is re-evaluated and AI meets threshold.",
      ],
    ] as const) {
      const btn = wmGrid.createEl("button", {
        cls: `decisions-builder-choice-card ${curWm === val ? "is-selected" : ""}`,
        attr: { type: "button" },
      });
      setTechHoverAttrs(btn, {
        yaml: `write_mode: ${val}`,
        desc: techDesc,
        target: "field:write_mode",
        field: fieldKey,
      });
      btn.createDiv({ cls: "decisions-builder-label-sm", text: title });
      btn.createDiv({ cls: "decisions-builder-muted", text: desc });
      btn.addEventListener("click", () => {
        field.write_mode = val;
        opts.onMutate(true);
      });
    }

    // Row 5: Per-property Advanced options
    const advId = `${opts.rule.uid}:${fieldKey}`;
    const advOpen = opts.advancedOpenKeys.has(advId);
    const hasCustomAdv =
      field.threshold !== undefined ||
      (field.type === "noul" &&
        (Boolean(field.criteria?.true_description?.trim()) ||
          Boolean(field.criteria?.false_description?.trim())));

    const advWrap = body.createDiv({ cls: "decisions-builder-nested-accordion" });
    const advHdr = advWrap.createDiv({ cls: "decisions-builder-accordion-row is-compact" });
    const advBtn = advHdr.createEl("button", {
      cls: "decisions-builder-accordion-hdr is-grow is-compact",
      attr: { type: "button" },
    });
    const aLeft = advBtn.createDiv({ cls: "decisions-builder-label-row" });
    aLeft.createSpan({ text: "Advanced options" });
    if (hasCustomAdv) {
      aLeft.createSpan({ cls: "decisions-builder-pill is-primary", text: "Customized" });
    }
    advBtn.createSpan({ cls: "decisions-builder-muted", text: advOpen ? "Hide" : "Show" });
    advBtn.addEventListener("click", () => opts.onToggleAdvanced(fieldKey));
    createInfoIconButton(advHdr, "prop-advanced", "Technical details for overrides", fieldKey);

    if (advOpen) {
      const aBody = advWrap.createDiv({
        cls: "decisions-builder-accordion-body is-compact decisions-builder-stack-sm",
      });
      if (field.type === "noul" && field.flag_above !== undefined) {
        aBody.createDiv({
          cls: "decisions-builder-muted",
          text: "Safety check sensitivity is controlled above. Turn off Safety check mode to use a standard confidence threshold.",
        });
      } else {
        const thRow = aBody.createDiv({ cls: "decisions-builder-row-between decisions-builder-wrap" });
        thRow.createSpan({ cls: "decisions-builder-label-sm", text: "Confidence for this property" });
        const modeBtns = thRow.createDiv({ cls: "decisions-builder-chips" });
        const inhBtn = modeBtns.createEl("button", {
          cls: `decisions-builder-pill is-clickable ${field.threshold === undefined ? "is-primary" : "is-muted"}`,
          text: `Use rule default (${rsPct}%)`,
          attr: { type: "button" },
        });
        inhBtn.addEventListener("click", () => {
          delete field.threshold;
          opts.onMutate(true);
        });
        const cusBtn = modeBtns.createEl("button", {
          cls: `decisions-builder-pill is-clickable ${field.threshold !== undefined ? "is-primary" : "is-muted"}`,
          text: "Custom",
          attr: { type: "button" },
        });
        cusBtn.addEventListener("click", () => {
          if (field.threshold === undefined) {
            field.threshold = rs.auto_apply_threshold ?? 0.85;
            opts.onMutate(true);
          }
        });
        if (field.threshold !== undefined) {
          const curP = Math.round(field.threshold * 100);
          const slRow = aBody.createDiv({ cls: "decisions-builder-slider-row" });
          const sl = slRow.createEl("input", {
            cls: "decisions-builder-slider is-grow",
            attr: { type: "range", min: "0", max: "100", step: "5", value: String(curP) },
          });
          const pEl = slRow.createSpan({ cls: "decisions-builder-pill is-primary", text: `${curP}%` });
          sl.addEventListener("input", () => {
            const p = Number.parseInt(sl.value, 10);
            field.threshold = p / 100;
            pEl.setText(`${p}%`);
            opts.onMutate(false);
          });
        }
      }

      if (field.type === "noul") {
        const g2 = aBody.createDiv({ cls: "decisions-builder-grid-2 decisions-builder-divider-top" });
        const tB = g2.createDiv({ cls: "decisions-builder-stack-xs" });
        tB.createSpan({ cls: "decisions-builder-label-sm", text: "Count as Yes when…" });
        const tIn = tB.createEl("input", {
          cls: "decisions-builder-input is-sm",
          attr: {
            type: "text",
            placeholder: "Optional guidance",
            value: field.criteria?.true_description ?? "",
          },
        });
        tIn.addEventListener("input", () => {
          field.criteria = { ...(field.criteria ?? {}), true_description: tIn.value };
          opts.onMutate(false);
        });

        const fB = g2.createDiv({ cls: "decisions-builder-stack-xs" });
        fB.createSpan({ cls: "decisions-builder-label-sm", text: "Count as No when…" });
        const fIn = fB.createEl("input", {
          cls: "decisions-builder-input is-sm",
          attr: {
            type: "text",
            placeholder: "Optional guidance",
            value: field.criteria?.false_description ?? "",
          },
        });
        fIn.addEventListener("input", () => {
          field.criteria = { ...(field.criteria ?? {}), false_description: fIn.value };
          opts.onMutate(false);
        });
      }
    }
  });
}
