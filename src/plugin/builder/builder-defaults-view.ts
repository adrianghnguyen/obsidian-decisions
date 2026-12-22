import type { DecisionsGlobals } from "../../core/ruleset-serializer";
import type { TriageMode } from "../../core/types";
import { renderExcludeFolderChips, renderFilterClauseEditor } from "./builder-filter-ui";
import { createInfoIconButton, setTechHoverAttrs } from "./builder-tech-popover";

export interface DefaultsViewOptions {
  globals: DecisionsGlobals;
  apiKeySecretId: string;
  hasApiKey: boolean;
  advOpen: boolean;
  onToggleAdv: () => void;
  onMutate: (structural?: boolean) => void;
}

const TRIAGE_OPTIONS: Array<{
  val: TriageMode;
  title: string;
  desc: string;
  techDesc: string;
}> = [
  {
    val: "write_flags",
    title: "Ask me to review",
    desc: "Adds a review flag and suggests options on the note.",
    techDesc: "Leaves uncertain fields blank and adds needs_triage: true + triage_suggestions.",
  },
  {
    val: "skip_flags",
    title: "Skip silently",
    desc: "Leaves the property blank with no review flag.",
    techDesc: "Leaves uncertain fields blank without adding needs_triage or triage_suggestions.",
  },
  {
    val: "apply_best_guess",
    title: "Fill in best guess",
    desc: "Always writes the top answer, even when unsure.",
    techDesc: "Writes the highest-probability answer even when confidence is below threshold.",
  },
];

export function renderDefaultsView(
  headerEl: HTMLElement,
  bodyEl: HTMLElement,
  opts: DefaultsViewOptions
): void {
  headerEl.empty();
  const hInner = headerEl.createDiv({ cls: "decisions-builder-max-w" });
  hInner.createEl("h2", { cls: "decisions-builder-h2", text: "Vault Defaults" });
  hInner.createDiv({
    cls: "decisions-builder-muted",
    text: "Shared settings used by all your rules unless a rule overrides them.",
  });

  bodyEl.empty();
  const wrap = bodyEl.createDiv({ cls: "decisions-builder-max-w decisions-builder-stack" });

  // Main card
  const mainCard = wrap.createDiv({ cls: "decisions-builder-card decisions-builder-stack" });

  const triageSection = mainCard.createDiv({ cls: "decisions-builder-stack-sm" });
  const tHdr = triageSection.createDiv({ cls: "decisions-builder-label-row" });
  tHdr.createSpan({ cls: "decisions-builder-label", text: "When AI isn't sure" });
  createInfoIconButton(tHdr, "vault-triage", "Technical details for triage_mode");
  triageSection.createDiv({
    cls: "decisions-builder-muted",
    text: "What should Decisions do when confidence is below a rule's threshold?",
  });

  const currentTriage = opts.globals.triage_mode ?? "skip_flags";
  const grid = triageSection.createDiv({ cls: "decisions-builder-grid-3" });
  for (const opt of TRIAGE_OPTIONS) {
    const btn = grid.createEl("button", {
      cls: `decisions-builder-choice-card ${currentTriage === opt.val ? "is-selected" : ""}`,
      attr: { type: "button" },
    });
    setTechHoverAttrs(btn, {
      yaml: `triage_mode: ${opt.val}`,
      desc: opt.techDesc,
      target: "frontmatter:triage_mode",
    });
    btn.createDiv({ cls: "decisions-builder-label-sm", text: opt.title });
    btn.createDiv({ cls: "decisions-builder-muted", text: opt.desc });
    btn.addEventListener("click", () => {
      opts.globals.triage_mode = opt.val;
      opts.onMutate(true);
    });
  }

  const exclSection = mainCard.createDiv({
    cls: "decisions-builder-stack-sm decisions-builder-divider-top",
  });
  const eHdr = exclSection.createDiv({ cls: "decisions-builder-label-row" });
  eHdr.createSpan({ cls: "decisions-builder-label", text: "Always skip these folders" });
  createInfoIconButton(eHdr, "vault-exclude", "Technical details for global exclude globs");
  exclSection.createDiv({
    cls: "decisions-builder-muted",
    text: "Rules never run on notes inside these folders.",
  });
  renderExcludeFolderChips(
    exclSection,
    opts.globals.exclude ?? [],
    "e.g. Archive or Administrative/Templates",
    (next) => {
      opts.globals.exclude = next;
      opts.onMutate(true);
    }
  );

  // Advanced Vault Settings disclosure
  const advCard = wrap.createDiv({ cls: "decisions-builder-card is-flush" });
  const advToggle = advCard.createEl("button", {
    cls: "decisions-builder-accordion-hdr",
    attr: { type: "button" },
  });
  const advLeft = advToggle.createDiv();
  advLeft.createDiv({ cls: "decisions-builder-label-sm", text: "Advanced Vault Settings" });
  advLeft.createDiv({
    cls: "decisions-builder-muted",
    text: "AI model, global property filters, and API key status",
  });
  advToggle.createSpan({
    cls: "decisions-builder-muted",
    text: opts.advOpen ? "Hide" : "Show",
  });
  advToggle.addEventListener("click", opts.onToggleAdv);

  if (opts.advOpen) {
    const advBody = advCard.createDiv({ cls: "decisions-builder-accordion-body decisions-builder-stack" });
    const grid2 = advBody.createDiv({ cls: "decisions-builder-grid-2" });

    const modelWrap = grid2.createDiv({ cls: "decisions-builder-stack-xs" });
    const mHdr = modelWrap.createDiv({ cls: "decisions-builder-label-row" });
    mHdr.createSpan({ cls: "decisions-builder-label-sm", text: "AI Model" });
    createInfoIconButton(mHdr, "vault-model", "Technical details for AI model");
    const modelSel = modelWrap.createEl("select", { cls: "decisions-builder-input" });
    for (const [val, label] of [
      ["gemini-decision-2", "gemini-decision-2 (Recommended)"],
      ["gemini-decision-1", "gemini-decision-1"],
    ]) {
      const o = modelSel.createEl("option", { value: val, text: label });
      if ((opts.globals.model ?? "gemini-decision-2") === val) o.selected = true;
    }
    modelSel.addEventListener("change", () => {
      opts.globals.model = modelSel.value;
      opts.onMutate(false);
    });

    const keyWrap = grid2.createDiv({ cls: "decisions-builder-stack-xs" });
    keyWrap.createSpan({ cls: "decisions-builder-label-sm", text: "API Key Status" });
    const keyBox = keyWrap.createDiv({ cls: "decisions-builder-status-box" });
    const keyLeft = keyBox.createSpan({ cls: "decisions-builder-label-row" });
    keyLeft.createSpan({
      cls: `decisions-builder-dot ${opts.hasApiKey ? "is-ok" : "is-warn"}`,
    });
    keyLeft.createSpan({
      text: opts.hasApiKey ? "Connected via Keychain" : "Not configured",
    });
    keyBox.createSpan({ cls: "decisions-builder-mono decisions-builder-muted", text: opts.apiKeySecretId });

    const filterBox = advBody.createDiv({
      cls: "decisions-builder-stack decisions-builder-divider-top",
    });
    renderFilterClauseEditor(filterBox, {
      heading: "Only run on notes where…",
      helper: "All of these property conditions must match across your vault.",
      clause: opts.globals.where,
      isExcludeWhere: false,
      onUpdateClause: (next) => {
        opts.globals.where = next;
        opts.onMutate(false);
      },
      onStructuralChange: () => opts.onMutate(true),
    });
    renderFilterClauseEditor(filterBox, {
      heading: "Skip notes where…",
      helper: "Skip a note if any of these match.",
      clause: opts.globals.exclude_where,
      isExcludeWhere: true,
      onUpdateClause: (next) => {
        opts.globals.exclude_where = next;
        opts.onMutate(false);
      },
      onStructuralChange: () => opts.onMutate(true),
    });
  }
}
