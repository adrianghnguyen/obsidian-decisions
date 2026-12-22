import {
  parseGlobToTarget,
  serializeTargetToGlob,
  validateRulesetId,
} from "../../core/ruleset-builder-helpers";
import type { TriageMode } from "../../core/types";
import type { RulesetPreflightStats } from "../runner";
import { renderExcludeFolderChips, renderFilterClauseEditor } from "./builder-filter-ui";
import type { BuilderRuleEntry } from "./builder-state";
import { createInfoIconButton, setTechHoverAttrs } from "./builder-tech-popover";

const TRIAGE_DESC: Record<TriageMode, string> = {
  write_flags: "ask you to review",
  skip_flags: "skip silently",
  apply_best_guess: "fill in the best guess",
};

export interface NotesTabOptions {
  rule: BuilderRuleEntry;
  globalTriageMode: TriageMode;
  vaultFolders: string[];
  preflight: RulesetPreflightStats;
  examplesOpen: boolean;
  customThresholdOpen: boolean;
  filtersOpen: boolean;
  advOpen: boolean;
  onToggleExamples: () => void;
  onToggleCustomThreshold: (open: boolean) => void;
  onToggleFilters: () => void;
  onToggleAdv: () => void;
  onMutate: (structural?: boolean) => void;
  onRefreshMatchOnly: () => RulesetPreflightStats;
}

export function renderNotesTab(container: HTMLElement, opts: NotesTabOptions): void {
  container.empty();
  const rs = opts.rule.config;
  const wrap = container.createDiv({ cls: "decisions-builder-max-w decisions-builder-stack" });

  // Card 1: Target Folder / Glob
  const folderCard = wrap.createDiv({ cls: "decisions-builder-card decisions-builder-stack-sm" });
  const target = parseGlobToTarget(rs.glob);
  const fHdr = folderCard.createDiv({ cls: "decisions-builder-row-between" });
  const fLabel = fHdr.createDiv({ cls: "decisions-builder-label-row" });
  fLabel.createSpan({ cls: "decisions-builder-label", text: "Which folder should this rule watch?" });
  createInfoIconButton(fLabel, "folder-glob", "Technical details for glob matching");

  const toggleCustomBtn = fHdr.createEl("button", {
    cls: "decisions-builder-link-btn",
    text: target.mode === "custom" ? "Use simple folder picker" : "Use custom pattern",
    attr: { type: "button" },
  });
  setTechHoverAttrs(toggleCustomBtn, {
    yaml: `glob: "${rs.glob}"`,
    desc: "Switches between the folder picker and a raw glob pattern written to glob in YAML.",
    target: "ruleset:glob",
  });
  toggleCustomBtn.addEventListener("click", () => {
    if (target.mode === "custom") {
      rs.glob = "Notes/*.md";
    } else {
      // Force custom mode using a harmless explicit pattern only if empty
      rs.glob = target.folder ? `${target.folder}/**/*.md` : "**/*.md";
      // Toggle custom view by storing a flag on container? Better: if user clicks custom, render raw input with current glob.
      folderCard.dataset.forceCustom = "true";
      renderCustomInput();
      return;
    }
    opts.onMutate(true);
  });

  const inputSlot = folderCard.createDiv();
  const renderMatchBox = (stats: RulesetPreflightStats) => {
    matchText.empty();
    matchDot.removeClass("is-ok", "is-warn");
    matchDot.addClass(stats.eligible > 0 ? "is-ok" : "is-warn");
    matchText.setText(
      stats.eligible === stats.totalGlobMatched
        ? `Matches ${stats.eligible} ${stats.eligible === 1 ? "note" : "notes"}`
        : `Matches ${stats.eligible} eligible (${stats.totalGlobMatched} by path)`
    );
    examplesBox.empty();
    if (stats.samplePaths.length === 0) {
      examplesBox.createDiv({
        cls: "decisions-builder-muted",
        text: "No notes in your vault match this pattern yet.",
      });
    } else {
      for (const p of stats.samplePaths.slice(0, 6)) {
        const parts = p.split("/");
        const name = (parts.pop() ?? p).replace(/\.md$/, "");
        const dir = parts.join("/");
        const row = examplesBox.createDiv({ cls: "decisions-builder-sample-row" });
        row.createSpan({ cls: "decisions-builder-truncate decisions-builder-label-sm", text: name });
        row.createSpan({ cls: "decisions-builder-muted decisions-builder-truncate", text: dir });
      }
    }
  };

  const renderCustomInput = () => {
    inputSlot.empty();
    const globInput = inputSlot.createEl("input", {
      cls: "decisions-builder-input decisions-builder-mono is-full",
      attr: { type: "text", placeholder: "e.g. Private/daily_notes/*.md", value: rs.glob },
    });
    inputSlot.createDiv({
      cls: "decisions-builder-muted decisions-builder-mt-xs",
      text: "Custom path pattern (glob). Use * for one folder or ** for subfolders.",
    });
    globInput.addEventListener("input", () => {
      rs.glob = globInput.value;
      opts.onMutate(false);
      renderMatchBox(opts.onRefreshMatchOnly());
    });
    toggleCustomBtn.setText("Use simple folder picker");
    toggleCustomBtn.onclick = () => {
      rs.glob = serializeTargetToGlob({
        mode: "folder",
        folder: target.mode === "folder" ? target.folder : "",
        includeSubfolders: target.mode === "folder" ? target.includeSubfolders : false,
      });
      opts.onMutate(true);
    };
  };

  if (target.mode === "custom") {
    renderCustomInput();
  } else {
    const row = inputSlot.createDiv({ cls: "decisions-builder-folder-row" });
    const listId = `decisions-folders-${opts.rule.uid}`;
    const folderInput = row.createEl("input", {
      cls: "decisions-builder-input is-grow",
      attr: {
        type: "text",
        list: listId,
        placeholder: "Entire vault (leave blank)",
        value: target.folder,
      },
    });
    const datalist = row.createEl("datalist", { attr: { id: listId } });
    for (const f of opts.vaultFolders) {
      datalist.createEl("option", { attr: { value: f } });
    }

    const chkLabel = row.createEl("label", { cls: "decisions-builder-checkbox-label" });
    const chk = chkLabel.createEl("input", { attr: { type: "checkbox" } });
    chk.checked = target.includeSubfolders;
    chkLabel.createSpan({ text: "Include subfolders" });

    const syncFolder = () => {
      rs.glob = serializeTargetToGlob({
        mode: "folder",
        folder: folderInput.value,
        includeSubfolders: chk.checked,
      });
      opts.onMutate(false);
      renderMatchBox(opts.onRefreshMatchOnly());
    };
    folderInput.addEventListener("input", syncFolder);
    chk.addEventListener("change", syncFolder);
  }

  // Live Match Strip
  const matchStrip = folderCard.createDiv({ cls: "decisions-builder-match-strip" });
  const matchTop = matchStrip.createDiv({ cls: "decisions-builder-row-between" });
  const matchLeft = matchTop.createSpan({ cls: "decisions-builder-label-row" });
  const matchDot = matchLeft.createSpan({ cls: "decisions-builder-dot is-ok" });
  const matchText = matchLeft.createSpan();
  const examplesBtn = matchTop.createEl("button", {
    cls: "decisions-builder-link-btn",
    text: opts.examplesOpen ? "Hide examples" : "See examples",
    attr: { type: "button" },
  });
  examplesBtn.addEventListener("click", opts.onToggleExamples);
  const examplesBox = matchStrip.createDiv({
    cls: `decisions-builder-sample-list ${opts.examplesOpen ? "" : "is-hidden"}`,
  });
  renderMatchBox(opts.preflight);

  // Card 2: Behavior & Confidence
  const behavCard = wrap.createDiv({ cls: "decisions-builder-card decisions-builder-stack" });

  // When to re-check a note
  const recheckSection = behavCard.createDiv({ cls: "decisions-builder-stack-sm" });
  const rHdr = recheckSection.createDiv({ cls: "decisions-builder-label-row" });
  rHdr.createSpan({ cls: "decisions-builder-label", text: "When to re-check a note" });
  createInfoIconButton(rHdr, "recheck-hash", "Technical details for track_body_hash");

  const recheckGrid = recheckSection.createDiv({ cls: "decisions-builder-grid-2" });
  const trackOn = rs.track_body_hash !== false;
  const editBtn = recheckGrid.createEl("button", {
    cls: `decisions-builder-choice-card ${trackOn ? "is-selected" : ""}`,
    attr: { type: "button" },
  });
  setTechHoverAttrs(editBtn, {
    yaml: "track_body_hash: true (default)",
    desc: `Hashes the note body (excluding Properties) and stamps decisions_state: ${opts.rule.id}@v${rs.version}:<8-char-hash>. Re-runs only when body text changes.`,
    target: "ruleset:track_body_hash",
  });
  editBtn.createDiv({ cls: "decisions-builder-label-sm", text: "When I edit the note" });
  editBtn.createDiv({
    cls: "decisions-builder-muted",
    text: "Re-runs automatically if you change the note text.",
  });
  editBtn.addEventListener("click", () => {
    rs.track_body_hash = true;
    opts.onMutate(true);
  });

  const onceBtn = recheckGrid.createEl("button", {
    cls: `decisions-builder-choice-card ${!trackOn ? "is-selected" : ""}`,
    attr: { type: "button" },
  });
  setTechHoverAttrs(onceBtn, {
    yaml: "track_body_hash: false",
    desc: `Stamps decisions_state: ${opts.rule.id}@v${rs.version} with no hash. Future edits never re-trigger this rule unless its version is bumped.`,
    target: "ruleset:track_body_hash",
  });
  onceBtn.createDiv({ cls: "decisions-builder-label-sm", text: "Only run once" });
  onceBtn.createDiv({
    cls: "decisions-builder-muted",
    text: "Best for Inbox triage — never runs twice on the same note.",
  });
  onceBtn.addEventListener("click", () => {
    rs.track_body_hash = false;
    opts.onMutate(true);
  });

  // Confidence presets
  const confSection = behavCard.createDiv({
    cls: "decisions-builder-stack-sm decisions-builder-divider-top",
  });
  const cHdr = confSection.createDiv({ cls: "decisions-builder-label-row" });
  cHdr.createSpan({
    cls: "decisions-builder-label",
    text: "How sure should AI be before filling in a property?",
  });
  createInfoIconButton(cHdr, "rule-threshold", "Technical details for auto_apply_threshold");

  const effTh = rs.auto_apply_threshold ?? 0.85;
  const pctVal = Math.round(effTh * 100);
  const is70 = pctVal === 70 && !opts.customThresholdOpen;
  const is85 = pctVal === 85 && !opts.customThresholdOpen;
  const is90 = pctVal === 90 && !opts.customThresholdOpen;
  const isCustom = opts.customThresholdOpen || (!is70 && !is85 && !is90);

  const presetsRow = confSection.createDiv({ cls: "decisions-builder-chips" });
  for (const [val, label, active] of [
    [0.7, "Relaxed (70%)", is70],
    [0.85, "Balanced (85%)", is85],
    [0.9, "Strict (90%)", is90],
  ] as const) {
    const pBtn = presetsRow.createEl("button", {
      cls: `decisions-builder-preset-btn ${active ? "is-active" : ""}`,
      text: label,
      attr: { type: "button" },
    });
    setTechHoverAttrs(pBtn, {
      yaml: `auto_apply_threshold: ${val.toFixed(2)}`,
      desc: `Auto-writes properties when calibrated confidence is >= ${val.toFixed(2)}; lower scores follow triage_mode.`,
      target: "ruleset:auto_apply_threshold",
    });
    pBtn.addEventListener("click", () => {
      rs.auto_apply_threshold = val;
      opts.onToggleCustomThreshold(false);
      opts.onMutate(true);
    });
  }

  const customBtn = presetsRow.createEl("button", {
    cls: `decisions-builder-preset-btn ${isCustom ? "is-active" : ""}`,
    text: "Custom…",
    attr: { type: "button" },
  });
  setTechHoverAttrs(customBtn, {
    yaml: `auto_apply_threshold: ${effTh.toFixed(2)}`,
    desc: "Opens a slider to choose any confidence cutoff between 0% and 100%.",
    target: "ruleset:auto_apply_threshold",
  });
  customBtn.addEventListener("click", () => opts.onToggleCustomThreshold(true));

  const helperEl = confSection.createDiv({ cls: "decisions-builder-muted" });
  const effTriage = rs.triage_mode ?? opts.globalTriageMode;
  const renderThHelper = (p: number) => {
    helperEl.empty();
    helperEl.appendText(`If AI is less than ${p}% sure, Decisions will `);
    const link = helperEl.createEl("button", {
      cls: "decisions-builder-link-btn",
      text: TRIAGE_DESC[effTriage],
      attr: { type: "button" },
    });
    link.addEventListener("click", () => {
      if (!opts.advOpen) opts.onToggleAdv();
    });
    helperEl.appendText(".");
  };

  if (isCustom) {
    const slRow = confSection.createDiv({ cls: "decisions-builder-slider-row" });
    const slider = slRow.createEl("input", {
      cls: "decisions-builder-slider is-grow",
      attr: { type: "range", min: "0", max: "100", step: "5", value: String(pctVal) },
    });
    const pctPill = slRow.createSpan({
      cls: "decisions-builder-pill is-primary",
      text: `${pctVal}%`,
    });
    slider.addEventListener("input", () => {
      const p = Number.parseInt(slider.value, 10);
      rs.auto_apply_threshold = Math.round(p) / 100;
      pctPill.setText(`${p}%`);
      renderThHelper(p);
      opts.onMutate(false);
    });
  }
  renderThHelper(pctVal);

  // Card 3: Filters & Exclusions (Optional)
  const filterCount =
    Object.keys(rs.where ?? {}).length + Object.keys(rs.exclude_where ?? {}).length;
  const exclCount = rs.exclude?.length ?? 0;
  const summary = [
    exclCount ? `${exclCount} skipped` : "",
    filterCount ? `${filterCount} ${filterCount === 1 ? "filter" : "filters"}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  const filterCard = wrap.createDiv({ cls: "decisions-builder-card is-flush" });
  const filterHdr = filterCard.createDiv({ cls: "decisions-builder-accordion-row" });
  const filterToggle = filterHdr.createEl("button", {
    cls: "decisions-builder-accordion-hdr is-grow",
    attr: { type: "button" },
  });
  const ftLeft = filterToggle.createDiv({ cls: "decisions-builder-label-row" });
  ftLeft.createSpan({ cls: "decisions-builder-label-sm", text: "Filters & Exclusions (Optional)" });
  if (summary) {
    ftLeft.createSpan({ cls: "decisions-builder-pill is-primary", text: summary });
  }
  filterToggle.createSpan({
    cls: "decisions-builder-muted",
    text: opts.filtersOpen ? "Hide" : "Show",
  });
  filterToggle.addEventListener("click", opts.onToggleFilters);
  createInfoIconButton(filterHdr, "rule-filters", "Technical details for exclude and filters");

  if (opts.filtersOpen) {
    const fBody = filterCard.createDiv({
      cls: "decisions-builder-accordion-body decisions-builder-stack",
    });
    const exSec = fBody.createDiv({ cls: "decisions-builder-stack-xs" });
    exSec.createDiv({ cls: "decisions-builder-label-sm", text: "Skip folders or files" });
    exSec.createDiv({
      cls: "decisions-builder-muted",
      text: "Never run this rule on notes inside these folders.",
    });
    renderExcludeFolderChips(exSec, rs.exclude ?? [], "e.g. Archive", (next) => {
      rs.exclude = next;
      opts.onMutate(true);
    });

    const clauseSec = fBody.createDiv({
      cls: "decisions-builder-stack decisions-builder-divider-top",
    });
    renderFilterClauseEditor(clauseSec, {
      heading: "Only run on notes where…",
      helper: "All of these property conditions must match.",
      clause: rs.where,
      isExcludeWhere: false,
      onUpdateClause: (next) => {
        rs.where = next;
        opts.onMutate(false);
        renderMatchBox(opts.onRefreshMatchOnly());
      },
      onStructuralChange: () => opts.onMutate(true),
    });
    renderFilterClauseEditor(clauseSec, {
      heading: "Skip notes where…",
      helper: "Skip a note if any of these match.",
      clause: rs.exclude_where,
      isExcludeWhere: true,
      onUpdateClause: (next) => {
        rs.exclude_where = next;
        opts.onMutate(false);
        renderMatchBox(opts.onRefreshMatchOnly());
      },
      onStructuralChange: () => opts.onMutate(true),
    });
  }

  // Card 4: Advanced Rule Settings
  const advCard = wrap.createDiv({ cls: "decisions-builder-card is-flush" });
  const advToggle = advCard.createEl("button", {
    cls: "decisions-builder-accordion-hdr",
    attr: { type: "button" },
  });
  const advLeft = advToggle.createDiv({ cls: "decisions-builder-label-row" });
  advLeft.createSpan({ cls: "decisions-builder-label-sm", text: "Advanced rule settings" });
  if (rs.triage_mode) {
    advLeft.createSpan({ cls: "decisions-builder-pill is-muted", text: "Custom override" });
  }
  advToggle.createSpan({
    cls: "decisions-builder-muted",
    text: opts.advOpen ? "Hide" : "Show",
  });
  advToggle.addEventListener("click", opts.onToggleAdv);

  if (opts.advOpen) {
    const aBody = advCard.createDiv({
      cls: "decisions-builder-accordion-body decisions-builder-stack",
    });

    const trWrap = aBody.createDiv({ cls: "decisions-builder-stack-xs" });
    const trHdr = trWrap.createDiv({ cls: "decisions-builder-label-row" });
    trHdr.createSpan({ cls: "decisions-builder-label-sm", text: "When AI isn't sure (override for this rule)" });
    createInfoIconButton(trHdr, "rule-triage", "Technical details for triage_mode override");
    const trSel = trWrap.createEl("select", { cls: "decisions-builder-input is-full" });
    const trOpts: Array<[string, string]> = [
      ["", `Use vault default (${TRIAGE_DESC[opts.globalTriageMode]})`],
      ["write_flags", "Ask me to review"],
      ["skip_flags", "Skip silently"],
      ["apply_best_guess", "Fill in best guess anyway"],
    ];
    for (const [val, label] of trOpts) {
      const o = trSel.createEl("option", { value: val, text: label });
      if ((rs.triage_mode ?? "") === val) o.selected = true;
    }
    trSel.addEventListener("change", () => {
      rs.triage_mode = (trSel.value || undefined) as TriageMode | undefined;
      opts.onMutate(true);
    });

    const idGrid = aBody.createDiv({
      cls: "decisions-builder-grid-2 decisions-builder-divider-top",
    });
    const idWrap = idGrid.createDiv({ cls: "decisions-builder-stack-xs" });
    const idHdr = idWrap.createDiv({ cls: "decisions-builder-label-row" });
    idHdr.createSpan({ cls: "decisions-builder-label-sm", text: "Rule ID (YAML key)" });
    createInfoIconButton(idHdr, "rule-id-ver", "Technical details for Rule ID and version");
    const idInput = idWrap.createEl("input", {
      cls: "decisions-builder-input is-sm decisions-builder-mono",
      attr: { type: "text", value: opts.rule.id },
    });
    const idErrEl = idWrap.createDiv({ cls: "decisions-builder-inline-error is-hidden" });
    idWrap.createDiv({
      cls: "decisions-builder-muted",
      text: "Changing Rule ID resets processing history for this rule.",
    });
    idInput.addEventListener("input", () => {
      const err = validateRulesetId(idInput.value);
      if (err) {
        idErrEl.setText(err);
        idErrEl.removeClass("is-hidden");
      } else {
        idErrEl.addClass("is-hidden");
      }
      opts.rule.id = idInput.value.trim();
      opts.rule.autoSlug = false;
      opts.onMutate(false);
    });

    const verWrap = idGrid.createDiv({ cls: "decisions-builder-stack-xs" });
    verWrap.createSpan({ cls: "decisions-builder-label-sm", text: "Re-check version" });
    const verRow = verWrap.createDiv({ cls: "decisions-builder-inline-row" });
    const verInput = verRow.createEl("input", {
      cls: "decisions-builder-input is-sm decisions-builder-mono decisions-builder-w-20",
      attr: { type: "number", min: "1", step: "1", value: String(rs.version) },
    });
    verInput.addEventListener("input", () => {
      const parsed = Number.parseInt(verInput.value, 10);
      if (Number.isInteger(parsed) && parsed >= 1) {
        rs.version = parsed;
        opts.onMutate(false);
      }
    });
    const bumpBtn = verRow.createEl("button", {
      cls: "decisions-builder-btn is-sm",
      text: "+1",
      attr: { type: "button" },
    });
    setTechHoverAttrs(bumpBtn, {
      yaml: `version: ${rs.version + 1}`,
      desc: `Increments version so older decisions_state stamps (${opts.rule.id}@v${rs.version}) are invalidated on next catch-up.`,
      target: "ruleset:version",
    });
    bumpBtn.addEventListener("click", () => {
      rs.version = Math.max(1, rs.version + 1);
      opts.onMutate(true);
    });
  }
}
