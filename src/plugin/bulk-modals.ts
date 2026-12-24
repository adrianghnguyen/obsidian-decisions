import { Modal, Notice, Setting, ToggleComponent, setIcon, type App } from "obsidian";
import {
  findDownstreamRulesets,
  resolveRulesetDependencies,
} from "../core/dependencies";
import {
  applyOverwriteSelections,
  applyThresholdOverride,
  applyTriageMode,
  buildFrontmatterDiff,
  formatFieldChangeLabel,
  getWrittenFieldConfidence,
  isGuessSelectableEvaluation,
  makeOverwriteKey,
  renderBulkDryRunMarkdownReport,
  sortFieldValueLabels,
  summarizeBulkDryRun,
  summarizeBulkFieldOverviews,
  type BulkFieldOverview,
} from "../core/diff";
import {
  isOverwriteEligibleEvaluation,
  shouldPrecheckOverwrite,
} from "../core/evaluator";
import { DEFAULT_AUTO_DATE_FIELDS } from "../core/filter";
import { stripFrontmatter } from "../core/state";
import type {
  BulkTimeRange,
  DecisionsConfig,
  ExistingValueMode,
  FieldEvaluation,
  TimeRangeDateSource,
  TimeRangePreset,
  TriageMode,
} from "../core/types";
import type {
  BulkDryRunResult,
  BulkRetryEvent,
  DecisionsRunner,
  DryRunFileItem,
} from "./runner";
import { renderDescriptionHint } from "./description-tooltip";

const PAGE_SIZE = 50;
const UNCAPPED_WARNING_THRESHOLD = 200;
const DOT_VIEW_MAX_NOTES = 40;
const DOT_VIEW_MAX_LANES = 6;
const VALUE_COLOR_PALETTE = [
  "var(--color-blue)",
  "var(--color-green)",
  "var(--color-purple)",
  "var(--color-orange)",
  "var(--color-cyan)",
  "var(--color-pink)",
] as const;

function getValueColorVar(
  value: string,
  allValues: ReadonlyArray<string>
): string {
  if (
    allValues.length > 0 &&
    allValues.every((v) => v === "true" || v === "false")
  ) {
    return value === "true" ? "var(--color-green)" : "var(--color-blue)";
  }
  const idx = allValues.indexOf(value);
  return VALUE_COLOR_PALETTE[(idx >= 0 ? idx : 0) % VALUE_COLOR_PALETTE.length];
}

export interface BulkRunOptions {
  rulesetId?: string;
  onlyField?: string;
  limit: number; // 0 = uncapped
  randomize?: boolean;
  includeRuleChanged?: boolean;
  includeMissingFields?: boolean;
  force: boolean;
  existingMode: ExistingValueMode;
  triageMode: TriageMode;
  timeRange?: BulkTimeRange;
  skipDryRun?: boolean;
  /** Downstream ruleset to offer a 1-click continuation to after applying this upstream backfill. */
  returnToRulesetId?: string;
  /** Optional path scope for upstream prerequisite runs so Stage 1 only processes notes waiting on downstream. */
  onlyPaths?: ReadonlySet<string>;
  /** When set, runs multiple rulesets sequentially in topological stage order. */
  chainedStageOrder?: string[];
}

const TRIAGE_MODE_OPTIONS: ReadonlyArray<{
  value: TriageMode;
  label: string;
  shortLabel: string;
  chipLabel: string;
  desc: string;
}> = [
  {
    value: "skip_flags",
    label: "Leave blank",
    shortLabel: "Leave blank",
    chipLabel: "blank",
    desc: "Leaves properties blank when the AI isn't sure enough — no review flags added.",
  },
  {
    value: "write_flags",
    label: "Flag for review",
    shortLabel: "Flag for review",
    chipLabel: "flagged",
    desc: "Adds a needs_triage property with suggestions when the AI isn't sure enough.",
  },
  {
    value: "apply_best_guess",
    label: "Apply best guess",
    shortLabel: "Apply best guess",
    chipLabel: "best guess",
    desc: "Fills in the AI's top pick even when it isn't sure enough (no review flags added).",
  },
];

function getTriageModeDesc(mode: TriageMode): string {
  return (
    TRIAGE_MODE_OPTIONS.find((opt) => opt.value === mode)?.desc ??
    TRIAGE_MODE_OPTIONS[0].desc
  );
}

function getTriageModeShortLabel(mode: TriageMode): string {
  return (
    TRIAGE_MODE_OPTIONS.find((opt) => opt.value === mode)?.shortLabel ??
    TRIAGE_MODE_OPTIONS[0].shortLabel
  );
}

function getTriageModeChipLabel(mode: TriageMode): string {
  return (
    TRIAGE_MODE_OPTIONS.find((opt) => opt.value === mode)?.chipLabel ??
    TRIAGE_MODE_OPTIONS[0].chipLabel
  );
}

function getTriageModeBadgeClass(mode: TriageMode): string {
  if (mode === "apply_best_guess") return "decisions-badge-guess";
  if (mode === "write_flags") return "decisions-badge-triage";
  return "decisions-badge-skip";
}

function formatTimestampForFilename(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}-${pad(date.getMinutes())}`
  );
}

function getPaneBadgeInfo(ev: FieldEvaluation): {
  label: string;
  cls: string;
  tooltip: string;
} {
  if (ev.appliedBestGuess) {
    return {
      label: "Best guess",
      cls: "decisions-badge decisions-badge-guess",
      tooltip: ev.detail ?? "Below confidence threshold — applying AI top guess",
    };
  }
  if (ev.triageSkipped) {
    return {
      label: "Skipped",
      cls: "decisions-badge decisions-badge-skip",
      tooltip: ev.detail ?? "Below confidence threshold — left blank without review flags",
    };
  }
  switch (ev.status) {
    case "apply":
      return {
        label: "Apply",
        cls: "decisions-badge decisions-badge-apply",
        tooltip: ev.detail ?? "Met confidence threshold and will be written",
      };
    case "triage":
      return {
        label: "Needs review",
        cls: "decisions-badge decisions-badge-triage",
        tooltip: ev.detail ?? "Below confidence threshold — logged for review",
      };
    case "skip_existing":
      return {
        label: "Keep existing",
        cls: "decisions-badge decisions-badge-skip",
        tooltip: ev.detail ?? "Existing property value preserved",
      };
    case "missing_answer":
      return {
        label: "No answer",
        cls: "decisions-badge decisions-badge-skip",
        tooltip: ev.detail ?? "No answer returned by the API",
      };
  }
}

export class BulkRunConfigModal extends Modal {
  private readonly runner: DecisionsRunner;
  private readonly config: DecisionsConfig;
  private readonly defaultLimit: number;
  private readonly defaultTriageMode: TriageMode;
  private readonly onStart: (options: BulkRunOptions) => void;

  private selectedRulesetId = "";
  private returnToRulesetId?: string;
  private includePrerequisite = false;
  private includePrerequisiteTouched = false;
  private selectedField = "";
  private selectedLimit: number;
  private randomize = true;
  private includeRuleChanged = true;
  private includeMissingFields = false;
  private force = false;
  private skipDryRun = false;
  private existingMode: ExistingValueMode = "respect_rules";
  private triageMode: TriageMode;
  private triageModeTouched = false;
  private timeRangePreset: TimeRangePreset = "all";
  private customFrom = "";
  private customTo = "";
  private dateSource: TimeRangeDateSource = "auto";
  private dateFrontmatterField = "";

  private buildTimeRange(): BulkTimeRange | undefined {
    if (this.timeRangePreset === "all") {
      return undefined;
    }
    return {
      preset: this.timeRangePreset,
      from: this.timeRangePreset === "custom" ? this.customFrom || undefined : undefined,
      to: this.timeRangePreset === "custom" ? this.customTo || undefined : undefined,
      source: this.dateSource,
      frontmatterField:
        this.dateSource === "frontmatter"
          ? this.dateFrontmatterField.trim() || undefined
          : undefined,
    };
  }

  private isInvalidCustomRange(): boolean {
    return (
      this.timeRangePreset === "custom" &&
      this.customFrom !== "" &&
      this.customTo !== "" &&
      this.customFrom > this.customTo
    );
  }

  constructor(
    app: App,
    runner: DecisionsRunner,
    config: DecisionsConfig,
    defaultLimit: number,
    defaultTriageMode: TriageMode,
    onStart: (options: BulkRunOptions) => void,
    initialRulesetId?: string
  ) {
    super(app);
    this.runner = runner;
    this.config = config;
    this.defaultLimit = defaultLimit;
    const allowedLimits = [0, 5, 10, 20, 50, 100];
    this.selectedLimit = allowedLimits.includes(defaultLimit)
      ? defaultLimit
      : defaultLimit > 100
        ? 100
        : 10;
    this.defaultTriageMode = defaultTriageMode;
    this.onStart = onStart;
    if (initialRulesetId && initialRulesetId in config.rulesets) {
      this.selectedRulesetId = initialRulesetId;
    }
    this.triageMode = this.resolveInitialTriageMode(this.selectedRulesetId);
  }

  private resolveInitialTriageMode(rulesetId: string): TriageMode {
    return (
      (rulesetId ? this.config.rulesets[rulesetId]?.triage_mode : undefined) ??
      this.config.triage_mode ??
      this.defaultTriageMode ??
      "skip_flags"
    );
  }

  onOpen(): void {
    this.render();
  }

  private render(): void {
    const { contentEl, modalEl } = this;
    const prevScrollTop =
      contentEl.querySelector<HTMLElement>(".decisions-bulk-modal-body")?.scrollTop ?? 0;
    const prevActiveId =
      document.activeElement instanceof HTMLElement &&
      contentEl.contains(document.activeElement)
        ? document.activeElement.id
        : "";
    modalEl.addClass("decisions-bulk-modal", "is-config");
    contentEl.addClass("decisions-bulk-modal-content");
    contentEl.empty();

    const title = this.selectedRulesetId
      ? `Bulk classify — ${this.selectedRulesetId}`
      : "Bulk classify notes";
    contentEl.createEl("h2", { cls: "decisions-bulk-modal-title", text: title });

    const bodyEl = contentEl.createDiv({ cls: "decisions-bulk-modal-body" });

    if (
      this.returnToRulesetId &&
      this.returnToRulesetId !== this.selectedRulesetId &&
      this.returnToRulesetId in this.config.rulesets
    ) {
      const targetId = this.returnToRulesetId;
      const ctxBanner = bodyEl.createDiv({
        cls: "decisions-backfill-context-banner",
      });
      ctxBanner.createSpan({
        text: `Running first rule so ${targetId} can run next — you'll be prompted to continue after applying.`,
      });
      const backBtn = ctxBanner.createEl("button", {
        text: `← Back to ${targetId}`,
        cls: "decisions-btn-ghost",
      });
      backBtn.addEventListener("click", () => {
        this.selectedRulesetId = targetId;
        this.returnToRulesetId = undefined;
        this.includePrerequisiteTouched = false;
        this.selectedField = "";
        if (!this.triageModeTouched) {
          this.triageMode = this.resolveInitialTriageMode(targetId);
        }
        this.render();
      });
    }

    const activeTimeRange = this.buildTimeRange();
    const preflight = this.runner.getRulesetPreflight(
      this.config,
      this.selectedRulesetId || undefined,
      25,
      activeTimeRange,
      {
        includeRuleChanged: this.includeRuleChanged,
        includeMissingFields: this.includeMissingFields,
        force: this.force,
        onlyField: this.selectedField || undefined,
      }
    );

    const hasPrereqBlockers =
      Boolean(this.selectedRulesetId) && preflight.blockedByPrerequisites.length > 0;
    if (!this.includePrerequisiteTouched) {
      this.includePrerequisite = hasPrereqBlockers && preflight.eligible === 0;
    } else if (!hasPrereqBlockers) {
      this.includePrerequisite = false;
    }

    const scopedBlockedPaths = new Set<string>();
    for (const b of preflight.blockedByPrerequisites) {
      for (const p of b.blockedPaths) {
        scopedBlockedPaths.add(p);
      }
    }
    const prereqBlockedCount = scopedBlockedPaths.size;
    const topBlocker = preflight.blockedByPrerequisites[0];

    const funnel = bodyEl.createDiv({ cls: "decisions-preflight-funnel" });
    const headlineRow = funnel.createDiv({ cls: "decisions-preflight-headline" });
    const isForceOrField = this.force || Boolean(this.selectedField);
    let primaryText: string;
    let isUpToDateHeadline = false;
    if (preflight.eligible === 0) {
      if (prereqBlockedCount > 0) {
        primaryText = `0 ready · ${prereqBlockedCount} waiting on another rule`;
      } else if (preflight.totalGlobMatched > 0) {
        primaryText = `0 ready · ${preflight.totalGlobMatched} skipped by filters`;
      } else {
        primaryText = "No matching notes";
      }
    } else if (preflight.pending === 0) {
      primaryText = `All ${preflight.eligible} ready ${preflight.eligible === 1 ? "note is" : "notes are"} up to date`;
      isUpToDateHeadline = true;
    } else if (isForceOrField) {
      primaryText = `${preflight.pending} ${preflight.pending === 1 ? "note" : "notes"} selected to check`;
    } else {
      primaryText = `${preflight.pending} ${preflight.pending === 1 ? "note" : "notes"} to classify`;
    }
    headlineRow.createDiv({
      cls: `decisions-preflight-primary${isUpToDateHeadline ? " is-uptodate" : ""}`,
      text: primaryText,
    });
    if (preflight.eligible > 0) {
      const upToDateShown = isForceOrField
        ? 0
        : Math.max(
            0,
            preflight.upToDate - (this.includeMissingFields ? preflight.missingFields : 0)
          );
      const globSuffix =
        preflight.totalGlobMatched > preflight.eligible
          ? ` · ${preflight.totalGlobMatched} in matching folder(s)`
          : "";
      const submetaText = isForceOrField
        ? `${preflight.eligible} ready${globSuffix}`
        : `${upToDateShown} up to date · ${preflight.eligible} ready${globSuffix}`;
      headlineRow.createDiv({
        cls: "decisions-preflight-submeta",
        text: submetaText,
      });
    } else if (preflight.totalGlobMatched > 0) {
      headlineRow.createDiv({
        cls: "decisions-preflight-submeta",
        text: `${preflight.totalGlobMatched} in matching folder(s)`,
      });
    }

    const pills: Array<{ text: string; cls: string; title?: string }> = [];
    if (isForceOrField && preflight.pending > 0) {
      pills.push({
        text: this.selectedField
          ? `${preflight.pending} for "${this.selectedField}"`
          : `${preflight.pending} re-check`,
        cls: "decisions-preflight-pill is-new",
      });
    } else if (!isForceOrField) {
      if (preflight.unseen > 0) {
        pills.push({
          text: `${preflight.unseen} new`,
          cls: "decisions-preflight-pill is-new",
        });
      }
      if (preflight.ruleChanged > 0) {
        const unit = preflight.ruleChanged === 1 ? "file" : "files";
        pills.push({
          text: `${preflight.ruleChanged} ${unit} since rule change${this.includeRuleChanged ? "" : " (off)"}`,
          cls: `decisions-preflight-pill ${this.includeRuleChanged ? "is-rule-changed" : "is-muted"}`,
        });
      }
      if (preflight.missingFields > 0) {
        pills.push({
          text: `${preflight.missingFields} blank properties${this.includeMissingFields ? "" : " (off)"}`,
          cls: `decisions-preflight-pill ${this.includeMissingFields ? "is-missing" : "is-muted"}`,
        });
      }
    }

    const totalExcluded =
      preflight.filteredOut + preflight.outsideTimeRange + preflight.optOut;
    const otherExcludedCount = Math.max(0, totalExcluded - prereqBlockedCount);
    if (prereqBlockedCount > 0 && topBlocker) {
      const producerList = preflight.blockedByPrerequisites
        .map((b) => `${b.rulesetId} (${b.missingFields.join(", ")})`)
        .join("; ");
      pills.push({
        text: `${prereqBlockedCount} waiting on another rule`,
        cls: "decisions-preflight-pill is-prereq",
        title: `Waiting for properties filled in by ${producerList}`,
      });
    }
    if (otherExcludedCount > 0) {
      const excludedParts: string[] = [];
      const nonPrereqFiltered = Math.max(0, preflight.filteredOut - prereqBlockedCount);
      if (nonPrereqFiltered > 0) {
        excludedParts.push(`${nonPrereqFiltered} skipped by filter`);
      }
      if (preflight.outsideTimeRange > 0) {
        excludedParts.push(`${preflight.outsideTimeRange} outside time range`);
      }
      if (preflight.optOut > 0) {
        excludedParts.push(`${preflight.optOut} skipped by note`);
      }
      pills.push({
        text: `${otherExcludedCount} skipped`,
        cls: "decisions-preflight-pill is-muted",
        title: excludedParts.join(" · "),
      });
    }

    if (pills.length > 0) {
      const pillsRow = funnel.createDiv({ cls: "decisions-preflight-pills" });
      for (const pill of pills) {
        const el = pillsRow.createSpan({ cls: pill.cls, text: pill.text });
        if (pill.title) {
          el.setAttr("title", pill.title);
        }
      }
    }

    if (hasPrereqBlockers && topBlocker) {
      const callout = funnel.createDiv({ cls: "decisions-prereq-callout" });
      const textEl = callout.createDiv({ cls: "decisions-prereq-callout-text" });
      const leadLabel =
        preflight.eligible === 0
          ? "Needs another rule first: "
          : `${prereqBlockedCount} more ${
              prereqBlockedCount === 1 ? "note needs" : "notes need"
            } an earlier rule: `;
      textEl.createEl("strong", { text: leadLabel });
      textEl.appendText(`${this.selectedRulesetId} depends on `);
      const allMissingFields = Array.from(
        new Set(preflight.blockedByPrerequisites.flatMap((b) => b.missingFields))
      );
      allMissingFields.forEach((field, idx) => {
        if (idx > 0) {
          textEl.appendText(idx === allMissingFields.length - 1 ? " and " : ", ");
        }
        textEl.createEl("code", { text: field });
      });
      textEl.appendText(", which is filled in by ");
      preflight.blockedByPrerequisites.forEach((b, idx) => {
        if (idx > 0) {
          textEl.appendText(
            idx === preflight.blockedByPrerequisites.length - 1 ? " and " : ", "
          );
        }
        textEl.createEl("strong", { text: b.rulesetId });
      });
      textEl.appendText(".");

      const toggleRow = callout.createDiv({ cls: "decisions-prereq-toggle-row" });
      const toggleTextWrap = toggleRow.createDiv({ cls: "decisions-prereq-toggle-text" });
      const upstreamNames = preflight.blockedByPrerequisites
        .map((b) => b.rulesetId)
        .join(", ");
      const toggleTitle = toggleTextWrap.createDiv({
        cls: "decisions-prereq-toggle-title",
        text: `Run ${upstreamNames} first`,
      });
      const scopeHint =
        topBlocker.upstreamPendingCount > prereqBlockedCount
          ? `${prereqBlockedCount} waiting here (${topBlocker.upstreamPendingCount} pending in ${topBlocker.rulesetId} total). `
          : `${prereqBlockedCount} ${prereqBlockedCount === 1 ? "note" : "notes"} waiting here. `;
      const modeHint = this.skipDryRun
        ? `Runs ${preflight.prerequisiteStageOrder.join(" → ")} in order without a preview.`
        : `Previews ${topBlocker.rulesetId} first, then prompts to continue to ${this.selectedRulesetId}.`;
      toggleTextWrap.createDiv({
        cls: "decisions-prereq-toggle-desc",
        text: `${scopeHint}${modeHint}`,
      });

      const toggle = new ToggleComponent(toggleRow)
        .setValue(this.includePrerequisite)
        .onChange((value) => {
          this.includePrerequisite = value;
          this.includePrerequisiteTouched = true;
          this.render();
        });
      toggleTitle.addEventListener("click", () => {
        this.includePrerequisite = !this.includePrerequisite;
        this.includePrerequisiteTouched = true;
        toggle.setValue(this.includePrerequisite);
        this.render();
      });

      const switchLinkRow = callout.createDiv({
        cls: "decisions-prereq-switch-row",
      });
      const switchBtn = switchLinkRow.createEl("button", {
        text: `Switch to ${topBlocker.rulesetId} settings →`,
        cls: "decisions-btn-ghost decisions-prereq-switch-link",
      });
      switchBtn.addEventListener("click", () => {
        this.returnToRulesetId = this.selectedRulesetId;
        this.selectedRulesetId = topBlocker.rulesetId;
        this.includePrerequisiteTouched = false;
        this.selectedField = "";
        if (!this.triageModeTouched) {
          this.triageMode = this.resolveInitialTriageMode(topBlocker.rulesetId);
        }
        this.render();
      });
    }

    if (totalExcluded > 0) {
      const exDetails = funnel.createEl("details", {
        cls: "decisions-exclusion-details",
      });
      if (preflight.eligible === 0) {
        exDetails.open = true;
      }
      const summaryLabel =
        prereqBlockedCount > 0 && otherExcludedCount > 0
          ? `Breakdown: ${prereqBlockedCount} waiting · ${otherExcludedCount} skipped`
          : prereqBlockedCount > 0
            ? `Why ${prereqBlockedCount} ${prereqBlockedCount === 1 ? "note is" : "notes are"} waiting`
            : `Why ${otherExcludedCount} ${otherExcludedCount === 1 ? "note was" : "notes were"} skipped`;
      exDetails.createEl("summary", { text: summaryLabel });
      const exList = exDetails.createEl("ul", {
        cls: "decisions-exclusion-list",
      });
      let conditionCountSum = 0;
      for (const reason of preflight.exclusionReasons) {
        conditionCountSum += reason.noteCount;
        const li = exList.createEl("li", {
          cls: `decisions-exclusion-item${
            reason.kind === "missing_prerequisite" ? " is-prereq" : ""
          }`,
        });
        li.createSpan({
          cls: "decisions-exclusion-count",
          text: String(reason.noteCount),
        });
        li.appendText(` ${reason.label}`);
      }
      if (preflight.outsideTimeRange > 0) {
        conditionCountSum += preflight.outsideTimeRange;
        const li = exList.createEl("li", { cls: "decisions-exclusion-item" });
        li.createSpan({
          cls: "decisions-exclusion-count",
          text: String(preflight.outsideTimeRange),
        });
        li.appendText(" outside selected time range");
      }
      if (preflight.optOut > 0) {
        conditionCountSum += preflight.optOut;
        const li = exList.createEl("li", { cls: "decisions-exclusion-item" });
        li.createSpan({
          cls: "decisions-exclusion-count",
          text: String(preflight.optOut),
        });
        li.appendText(" skipped by note property (decisions_skip: true)");
      }
      if (conditionCountSum > totalExcluded) {
        exDetails.createDiv({
          cls: "decisions-preflight-note",
          text: "A note can match more than one condition.",
        });
      }
    }

    if (preflight.sampleItems.length > 0) {
      const details = funnel.createEl("details", { cls: "decisions-preflight-sample" });
      const shownLabel =
        preflight.pending > preflight.sampleItems.length
          ? `Show sample notes (${preflight.sampleItems.length} of ${preflight.pending})`
          : `Show sample notes (${preflight.sampleItems.length})`;
      details.createEl("summary", { text: shownLabel });
      if (preflight.hasBodyHashTracking) {
        details.createDiv({
          cls: "decisions-preflight-note",
          text: "Quick check based on Properties — notes whose text changed will still be caught when the run starts.",
        });
      }
      const list = details.createEl("ul", { cls: "decisions-preflight-sample-list" });
      for (const item of preflight.sampleItems) {
        const row = list.createEl("li", { cls: "decisions-preflight-sample-row" });
        const pathEl = row.createSpan({
          cls: "decisions-preflight-sample-path",
          text: item.path,
        });
        pathEl.setAttr("title", item.path);
        let tagText = "new";
        let tagCls = "decisions-preflight-sample-tag is-new";
        if (item.reason === "rule_changed") {
          tagText = "since rule change";
          tagCls = "decisions-preflight-sample-tag is-rule-changed";
        } else if (item.reason === "missing_fields") {
          const fields = item.missingFields ?? [];
          const preview = fields.slice(0, 2).join(", ");
          const ellipsis = fields.length > 2 ? "…" : "";
          tagText = fields.length > 0 ? `missing: ${preview}${ellipsis}` : "missing fields";
          tagCls = "decisions-preflight-sample-tag is-missing";
        } else if (item.reason === "recheck") {
          tagText = "re-check";
          tagCls = "decisions-preflight-sample-tag is-muted";
        }
        row.createSpan({ cls: tagCls, text: tagText });
      }
    } else if (
      preflight.hasBodyHashTracking &&
      preflight.pending === 0 &&
      preflight.eligible > 0
    ) {
      funnel.createDiv({
        cls: "decisions-preflight-note",
        text: "Frontmatter check only — notes whose body was edited are still caught when the run starts.",
      });
    }

    const createConfigGroup = (
      title: string,
      opts?: { badge?: string; extraClass?: string }
    ): HTMLDivElement => {
      const group = bodyEl.createDiv({
        cls: `decisions-config-group${opts?.extraClass ? ` ${opts.extraClass}` : ""}`,
      });
      const header = group.createDiv({ cls: "decisions-config-group-header" });
      header.createDiv({ cls: "decisions-config-group-title", text: title });
      if (opts?.badge) {
        header.createSpan({ cls: "decisions-config-group-badge", text: opts.badge });
      }
      return group;
    };

    // Group 1: Scope
    const scopeGroup = createConfigGroup("Scope");

    const rulesetSetting = new Setting(scopeGroup)
      .setName("Ruleset")
      .setDesc("Check notes using one ruleset or all rulesets.")
      .addDropdown((dropdown) => {
        dropdown.addOption("", "All rulesets");
        for (const id of Object.keys(this.config.rulesets)) {
          dropdown.addOption(id, id);
        }
        dropdown.setValue(this.selectedRulesetId).onChange((value) => {
          this.selectedRulesetId = value;
          this.includePrerequisiteTouched = false;
          if (this.returnToRulesetId) {
            const deps = resolveRulesetDependencies(
              this.config,
              this.returnToRulesetId
            );
            if (!value || !deps.upstreamRulesets.includes(value)) {
              this.returnToRulesetId = undefined;
            }
          }
          this.selectedField = "";
          if (!this.triageModeTouched) {
            this.triageMode = this.resolveInitialTriageMode(value);
          }
          this.render();
        });
      });

    if (this.selectedRulesetId) {
      const selectedRs = this.config.rulesets[this.selectedRulesetId];
      if (selectedRs?.description) {
        rulesetSetting.descEl.createDiv({
          cls: "decisions-rule-desc-line",
          text: selectedRs.description,
        });
      }
    }

    if (this.selectedRulesetId && !this.includePrerequisite) {
      const ruleset = this.config.rulesets[this.selectedRulesetId];
      const fieldNames = Object.keys(ruleset?.fields ?? {});
      if (fieldNames.length > 0) {
        const fieldSetting = new Setting(scopeGroup)
          .setName("Single property (optional)")
          .setDesc(
            "Only check one property instead of every property in the ruleset."
          )
          .addDropdown((dropdown) => {
            dropdown.addOption("", "All properties & tags");
            for (const name of fieldNames) {
              dropdown.addOption(name, name);
            }
            dropdown.setValue(this.selectedField).onChange((value) => {
              this.selectedField = value;
              this.render();
            });
          });
        if (this.selectedField) {
          const selectedFieldDesc = ruleset?.fields?.[this.selectedField]?.description;
          if (selectedFieldDesc) {
            fieldSetting.descEl.createDiv({
              cls: "decisions-rule-desc-line",
              text: selectedFieldDesc,
            });
          }
        }
      }
    }

    const showRandomize = this.selectedLimit > 0 && !this.skipDryRun;
    const getTimeRangeDesc = (): string =>
      this.selectedLimit === 0
        ? "Only include notes from this time period."
        : showRandomize && this.randomize
          ? "Only include notes from this time period. Matching notes are shuffled before picking the sample."
          : "Only include notes from this time period. When a sample size is set, newest notes are checked first.";
    let timeRangeSetting: Setting | null = null;
    const sampleDesc =
      this.includePrerequisite && this.skipDryRun
        ? "Maximum notes to check in each step. You can run again later to continue with remaining notes."
        : showRandomize
          ? "Maximum notes to check in this run. Turn off Randomize for predictable order."
          : "Maximum notes to check in this run. You can run again later to continue with the remaining notes.";
    const sampleSetting = new Setting(scopeGroup)
      .setName("Sample size")
      .setDesc(sampleDesc)
      .addDropdown((dropdown) => {
        dropdown
          .addOption("5", "5 notes")
          .addOption("10", "10 notes")
          .addOption("20", "20 notes")
          .addOption("50", "50 notes")
          .addOption("100", "100 notes")
          .addOption("0", "All matching notes")
          .setValue(String(this.selectedLimit))
          .onChange((value) => {
            this.selectedLimit = Number.parseInt(value, 10) || 0;
            this.render();
          });
      });

    if (showRandomize) {
      sampleSetting.controlEl.addClass("decisions-sample-size-control");
      const randomizeWrap = sampleSetting.controlEl.createDiv({
        cls: "decisions-inline-toggle",
      });
      const labelEl = randomizeWrap.createSpan({
        cls: "decisions-inline-toggle-label",
        text: "Randomize",
      });
      const toggle = new ToggleComponent(randomizeWrap)
        .setValue(this.randomize)
        .setTooltip(
          "Shuffle matching notes before picking the sample so your preview isn't skewed by folder or date order."
        )
        .onChange((value) => {
          this.randomize = value;
          timeRangeSetting?.setDesc(getTimeRangeDesc());
        });
      labelEl.addEventListener("click", () => {
        this.randomize = !this.randomize;
        toggle.setValue(this.randomize);
        timeRangeSetting?.setDesc(getTimeRangeDesc());
      });
    }

    timeRangeSetting = new Setting(scopeGroup)
      .setName("Time range")
      .setDesc(getTimeRangeDesc())
      .addDropdown((dropdown) => {
        dropdown
          .addOption("all", "All time")
          .addOption("last_7d", "Last 7 days")
          .addOption("last_30d", "Last 30 days")
          .addOption("last_90d", "Last 90 days")
          .addOption("this_year", "This year")
          .addOption("custom", "Custom range…")
          .setValue(this.timeRangePreset)
          .onChange((value) => {
            this.timeRangePreset = value as TimeRangePreset;
            this.render();
          });
      });

    if (this.timeRangePreset !== "all") {
      const timeRangePanel = scopeGroup.createDiv({
        cls: "decisions-time-range-panel",
      });

      if (this.timeRangePreset === "custom") {
        const rangeRow = timeRangePanel.createDiv({
          cls: "decisions-time-range-dates",
        });

        const fromGroup = rangeRow.createDiv({ cls: "decisions-date-input-group" });
        fromGroup.createEl("label", {
          text: "From",
          attr: { for: "decisions-range-from" },
        });
        const fromInput = fromGroup.createEl("input", {
          type: "date",
          attr: { id: "decisions-range-from", value: this.customFrom },
        });
        fromInput.addEventListener("change", () => {
          this.customFrom = fromInput.value;
          this.render();
        });

        const toGroup = rangeRow.createDiv({ cls: "decisions-date-input-group" });
        toGroup.createEl("label", {
          text: "To",
          attr: { for: "decisions-range-to" },
        });
        const toInput = toGroup.createEl("input", {
          type: "date",
          attr: { id: "decisions-range-to", value: this.customTo },
        });
        toInput.addEventListener("change", () => {
          this.customTo = toInput.value;
          this.render();
        });

        if (this.isInvalidCustomRange()) {
          timeRangePanel.createDiv({
            cls: "decisions-warning-box decisions-time-range-warning",
            text: `"From" date (${this.customFrom}) must be on or before "To" date (${this.customTo}).`,
          });
        }
      }

      const sourceRow = timeRangePanel.createDiv({
        cls: "decisions-time-range-source",
      });
      sourceRow.createEl("label", {
        cls: "decisions-time-range-source-label",
        text: "Date source",
        attr: { for: "decisions-date-source-select" },
      });
      const sourceSelect = sourceRow.createEl("select", {
        cls: "dropdown decisions-time-range-source-select",
        attr: { id: "decisions-date-source-select" },
      });
      const sourceOptions: Array<[TimeRangeDateSource, string]> = [
        ["auto", "Auto (filename → Properties → last modified)"],
        ["filename", "Filename date (YYYY-MM-DD)"],
        ["frontmatter", "Note Property"],
        ["mtime", "File modified time"],
      ];
      for (const [value, label] of sourceOptions) {
        const opt = sourceSelect.createEl("option", { value, text: label });
        if (value === this.dateSource) {
          opt.selected = true;
        }
      }
      sourceSelect.addEventListener("change", () => {
        this.dateSource = sourceSelect.value as TimeRangeDateSource;
        this.render();
      });

      const effectiveDateFields =
        this.config.date_fields && this.config.date_fields.length > 0
          ? this.config.date_fields
          : DEFAULT_AUTO_DATE_FIELDS;

      if (this.dateSource === "frontmatter") {
        const fmInput = sourceRow.createEl("input", {
          type: "text",
          cls: "decisions-time-range-fm-input",
          attr: {
            id: "decisions-date-fm-input",
            placeholder: effectiveDateFields[0] ?? "date",
            value: this.dateFrontmatterField,
            "aria-label": "Date property name",
          },
        });
        fmInput.addEventListener("input", () => {
          this.dateFrontmatterField = fmInput.value.trim();
        });
        fmInput.addEventListener("change", () => {
          this.dateFrontmatterField = fmInput.value.trim();
          this.render();
        });
      }

      const sourceHint =
        this.dateSource === "auto"
          ? `Checks filename YYYY-MM-DD first, then Properties (${effectiveDateFields.join(", ")}), then last edited date.`
          : this.dateSource === "filename"
            ? "Only matches notes with a YYYY-MM-DD date in the filename."
            : this.dateSource === "frontmatter"
              ? `Reads a specific date property from Properties (if left blank, checks ${effectiveDateFields.join(", ")}).`
              : "Uses the date each note was last edited.";
      timeRangePanel.createDiv({
        cls: "decisions-time-range-hint",
        text: sourceHint,
      });
    }

    // Group 2: Which notes to include
    const includeGroup = createConfigGroup("Which notes to include", {
      badge: this.force ? "All eligible notes included" : undefined,
    });
    const subsumedWrap = includeGroup.createDiv({
      cls: `decisions-config-subsumed${this.force ? " is-disabled" : ""}`,
    });

    const ruleChangedHint =
      preflight.ruleChanged > 0
        ? `${preflight.ruleChanged} matching ${preflight.ruleChanged === 1 ? "note was" : "notes were"} checked before your rule changed. `
        : "";
    new Setting(subsumedWrap)
      .setName("Include notes from before rule changes")
      .setDesc(`${ruleChangedHint}Turn off to only classify new or edited notes.`)
      .addToggle((toggle) => {
        toggle
          .setValue(this.includeRuleChanged)
          .setDisabled(this.force)
          .onChange((value) => {
            this.includeRuleChanged = value;
            this.render();
          });
      });

    const missingFieldsHint =
      preflight.missingFields > 0
        ? `${preflight.missingFields} already-checked ${preflight.missingFields === 1 ? "note still has" : "notes still have"} blank properties. Re-check just those.`
        : "Re-check already-processed notes that still have blank properties.";
    new Setting(subsumedWrap)
      .setName("Include notes with blank properties")
      .setDesc(missingFieldsHint)
      .addToggle((toggle) => {
        toggle
          .setValue(this.includeMissingFields)
          .setDisabled(this.force)
          .onChange((value) => {
            this.includeMissingFields = value;
            this.render();
          });
      });

    new Setting(includeGroup)
      .setName("Re-check already processed notes")
      .setDesc(
        this.force
          ? "Overrides the two filters above so all eligible notes are re-checked. Does not overwrite existing values on its own."
          : "Include notes that were already checked before or edited recently. Does not overwrite existing property values on its own."
      )
      .addToggle((toggle) =>
        toggle.setValue(this.force).onChange((value) => {
          this.force = value;
          this.render();
        })
      );

    // Group 3: Updating notes
    const writeGroup = createConfigGroup("Updating notes");

    const existingDesc =
      this.existingMode === "respect_rules"
        ? "Keeps your existing values untouched and only fills empty properties (always resets here next time)."
        : this.existingMode === "review_overwrites"
          ? "Shows AI suggestions next to your existing values, unchecked by default so you choose which ones to replace."
          : "Pre-selects confident AI changes over your existing values — you can still uncheck any before applying.";

    new Setting(writeGroup)
      .setName("If a property already has a value")
      .setDesc(existingDesc)
      .addDropdown((dropdown) => {
        dropdown
          .addOption("respect_rules", "Preserve existing values")
          .addOption("review_overwrites", "Let me pick")
          .addOption("overwrite_changed", "Replace existing values")
          .setValue(this.existingMode)
          .onChange((value) => {
            this.existingMode = value as ExistingValueMode;
            this.render();
          });
      });

    new Setting(writeGroup)
      .setName("When AI isn't confident")
      .setDesc(getTriageModeDesc(this.triageMode))
      .addDropdown((dropdown) => {
        for (const opt of TRIAGE_MODE_OPTIONS) {
          dropdown.addOption(opt.value, opt.label);
        }
        dropdown.setValue(this.triageMode).onChange((value) => {
          this.triageMode = value as TriageMode;
          this.triageModeTouched = true;
          this.render();
        });
      });

    // Group 4: Run mode
    const runModeGroup = createConfigGroup("Run mode", {
      extraClass: this.skipDryRun ? "is-caution" : undefined,
    });

    new Setting(runModeGroup)
      .setName("Skip preview & apply immediately")
      .setDesc(
        "Previewing first is recommended so you can inspect proposed changes and adjust confidence cutoffs. Enable this only if you already trust your rules."
      )
      .addToggle((toggle) =>
        toggle.setValue(this.skipDryRun).onChange((value) => {
          this.skipDryRun = value;
          this.render();
        })
      );

    if (this.skipDryRun) {
      const cautionExtra =
        this.existingMode === "review_overwrites"
          ? " Because per-property review is skipped, existing property values will be preserved."
          : "";
      const chainedExtra =
        this.includePrerequisite && preflight.prerequisiteStageOrder.length > 1
          ? ` Both steps (${preflight.prerequisiteStageOrder.join(" → ")}) will update notes directly.`
          : "";
      runModeGroup.createDiv({
        cls: "decisions-warning-box decisions-config-group-warning",
        text: `Caution: This will update Properties directly on matching notes without showing a preview first.${chainedExtra}${cautionExtra}`,
      });
    }

    if (this.selectedLimit === 0 && preflight.pending > UNCAPPED_WARNING_THRESHOLD) {
      bodyEl.createDiv({
        cls: "decisions-warning-box",
        text: `All pending notes selected (${preflight.pending} notes). Consider starting with 10 notes to test your rules before running on everything.`,
      });
    }

    const footer = contentEl.createDiv({
      cls: "decisions-preview-footer is-sticky",
    });
    const cancelBtn = footer.createEl("button", { text: "Cancel" });
    cancelBtn.addEventListener("click", () => this.close());

    const usePrerequisiteFlow =
      this.includePrerequisite && hasPrereqBlockers && Boolean(topBlocker);
    const checkForEditedOnly =
      !usePrerequisiteFlow &&
      preflight.pending === 0 &&
      preflight.eligible > 0 &&
      preflight.hasBodyHashTracking;

    let startLabel: string;
    let startCls: string;
    let startDisabled: boolean;

    if (usePrerequisiteFlow && topBlocker) {
      const targetCount =
        this.selectedLimit > 0
          ? Math.min(this.selectedLimit, prereqBlockedCount)
          : prereqBlockedCount;
      const unit = targetCount === 1 ? "note" : "notes";
      if (this.skipDryRun && preflight.prerequisiteStageOrder.length > 1) {
        startLabel = `Run ${preflight.prerequisiteStageOrder.length}-step update now (${targetCount} ${unit})`;
        startCls = "mod-warning";
      } else {
        startLabel = `Preview ${topBlocker.rulesetId} first (${targetCount} ${unit}) →`;
        startCls = "mod-cta";
      }
      startDisabled = prereqBlockedCount === 0 || this.isInvalidCustomRange();
    } else {
      const targetCount =
        this.selectedLimit > 0
          ? Math.min(this.selectedLimit, preflight.pending)
          : preflight.pending;
      startLabel = checkForEditedOnly
        ? this.skipDryRun
          ? "Check & apply edited notes"
          : "Check for edited notes"
        : this.skipDryRun
          ? `Apply now (${targetCount} ${targetCount === 1 ? "note" : "notes"})`
          : this.selectedLimit > 0
            ? `Preview (${targetCount} ${targetCount === 1 ? "note" : "notes"})`
            : `Preview (all ${preflight.pending} ${preflight.pending === 1 ? "note" : "notes"})`;
      startCls = checkForEditedOnly
        ? ""
        : this.skipDryRun
          ? "mod-warning"
          : "mod-cta";
      startDisabled =
        preflight.eligible === 0 ||
        (preflight.pending === 0 && !preflight.hasBodyHashTracking) ||
        this.isInvalidCustomRange();
    }

    const startBtn = footer.createEl("button", {
      text: startLabel,
      cls: startCls,
    });
    startBtn.disabled = startDisabled;
    if (startDisabled && hasPrereqBlockers && !this.includePrerequisite) {
      startBtn.setAttr(
        "title",
        "Turn on 'Run ... first' above to unblock waiting notes"
      );
    }
    startBtn.addEventListener("click", () => {
      if (usePrerequisiteFlow && topBlocker) {
        if (this.skipDryRun && preflight.prerequisiteStageOrder.length > 1) {
          const opts: BulkRunOptions = {
            rulesetId: this.selectedRulesetId || undefined,
            limit: this.selectedLimit,
            randomize: false,
            includeRuleChanged: this.includeRuleChanged,
            includeMissingFields: this.includeMissingFields,
            force: this.force,
            existingMode: this.existingMode,
            triageMode: this.triageMode,
            timeRange: this.buildTimeRange(),
            skipDryRun: true,
            onlyPaths: scopedBlockedPaths,
            chainedStageOrder: preflight.prerequisiteStageOrder,
          };
          this.close();
          this.onStart(opts);
          return;
        }
        const opts: BulkRunOptions = {
          rulesetId: topBlocker.rulesetId,
          limit: this.selectedLimit,
          randomize: this.selectedLimit > 0 ? this.randomize : false,
          includeRuleChanged: this.includeRuleChanged,
          includeMissingFields: this.includeMissingFields,
          force: this.force,
          existingMode: this.existingMode,
          triageMode: this.triageMode,
          timeRange: this.buildTimeRange(),
          skipDryRun: false,
          onlyPaths: scopedBlockedPaths,
          returnToRulesetId: this.selectedRulesetId,
        };
        this.close();
        this.onStart(opts);
        return;
      }

      const opts: BulkRunOptions = {
        rulesetId: this.selectedRulesetId || undefined,
        onlyField: this.selectedField || undefined,
        limit: this.selectedLimit,
        randomize: this.selectedLimit > 0 && !this.skipDryRun ? this.randomize : false,
        includeRuleChanged: this.includeRuleChanged,
        includeMissingFields: this.includeMissingFields,
        force: this.force,
        existingMode: this.existingMode,
        triageMode: this.triageMode,
        timeRange: this.buildTimeRange(),
        skipDryRun: this.skipDryRun,
        returnToRulesetId:
          this.returnToRulesetId && this.returnToRulesetId !== this.selectedRulesetId
            ? this.returnToRulesetId
            : undefined,
      };
      this.close();
      this.onStart(opts);
    });

    if (prevScrollTop > 0) {
      bodyEl.scrollTop = prevScrollTop;
    }
    if (prevActiveId) {
      const nextFocusEl = contentEl.querySelector<HTMLElement>(`#${prevActiveId}`);
      if (nextFocusEl && !(nextFocusEl as HTMLInputElement).disabled) {
        nextFocusEl.focus({ preventScroll: true });
      }
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

function formatRetryReasonLabel(reason: BulkRetryEvent["reason"]): string {
  switch (reason) {
    case "rate_limit":
      return "Google asked to slow down";
    case "network":
      return "Network error";
    default:
      return "Temporary API error";
  }
}

class RetryCountdownController {
  private readonly el: HTMLElement;
  private timer: number | null = null;
  private deadlineMs = 0;
  private event: BulkRetryEvent | null = null;
  private pacingText = "";

  constructor(el: HTMLElement) {
    this.el = el;
  }

  start(event: BulkRetryEvent): void {
    this.stop();
    this.event = event;
    this.deadlineMs = Date.now() + Math.max(0, event.delayMs);
    this.el.removeClass("is-pacing");
    this.render();
    this.timer = window.setInterval(() => {
      if (!this.event) {
        this.stop();
        return;
      }
      const remaining = this.deadlineMs - Date.now();
      if (remaining <= 0) {
        this.stop();
        this.el.setText(
          `${formatRetryReasonLabel(event.reason)} — retrying now (attempt ${event.attempt}/${event.maxAttempts})…`
        );
        return;
      }
      this.render();
    }, 1000);
  }

  private render(): void {
    if (!this.event) {
      return;
    }
    const seconds = Math.max(1, Math.ceil((this.deadlineMs - Date.now()) / 1000));
    this.el.setText(
      `${formatRetryReasonLabel(this.event.reason)} — retrying in ${seconds}s (attempt ${this.event.attempt}/${this.event.maxAttempts})…`
    );
  }

  updatePacing(waitMs: number | undefined, tierLabel?: string): void {
    if (this.event) {
      return;
    }
    if (waitMs && waitMs > 0) {
      const seconds = Math.max(1, Math.ceil(waitMs / 1000));
      const label = tierLabel ? `${tierLabel} ` : "";
      this.pacingText = `Pacing long notes to stay within your ${label}per-minute limit (resuming in ${seconds}s)…`;
      this.el.addClass("is-pacing");
      this.el.setText(this.pacingText);
    } else if (this.pacingText) {
      this.pacingText = "";
      this.el.removeClass("is-pacing");
      this.el.setText("");
    }
  }

  clearIfCompleted(completedPath: string): void {
    if (!this.event) {
      if (!this.pacingText && this.el.textContent && Date.now() >= this.deadlineMs) {
        this.el.setText("");
      }
      return;
    }
    if (this.event.path === completedPath || Date.now() >= this.deadlineMs) {
      this.clear();
    }
  }

  clear(): void {
    this.stop();
    this.pacingText = "";
    this.el.removeClass("is-pacing");
    this.el.setText("");
  }

  stop(): void {
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
    this.event = null;
  }
}

export class BulkDryRunProgressModal extends Modal {
  private readonly runner: DecisionsRunner;
  private readonly config: DecisionsConfig;
  private readonly options: BulkRunOptions;
  private readonly onComplete: (result: BulkDryRunResult) => void;
  private readonly abortController = new AbortController();
  private retryCountdown: RetryCountdownController | null = null;
  private finished = false;

  constructor(
    app: App,
    runner: DecisionsRunner,
    config: DecisionsConfig,
    options: BulkRunOptions,
    onComplete: (result: BulkDryRunResult) => void
  ) {
    super(app);
    this.runner = runner;
    this.config = config;
    this.options = options;
    this.onComplete = onComplete;
  }

  onOpen(): void {
    const { contentEl, modalEl } = this;
    modalEl.addClass("decisions-bulk-modal");
    contentEl.empty();

    contentEl.createEl("h2", { text: "Checking notes (preview)…" });
    const statusEl = contentEl.createDiv({
      cls: "decisions-preview-meta",
      text: "Scanning vault…",
    });

    const track = contentEl.createDiv({ cls: "decisions-progress-track" });
    const fill = track.createDiv({ cls: "decisions-progress-fill" });

    const currentEl = contentEl.createDiv({
      cls: "decisions-preview-meta",
      text: "",
    });
    const retryEl = contentEl.createDiv({
      cls: "decisions-retry-status",
      text: "",
    });
    this.retryCountdown = new RetryCountdownController(retryEl);

    const footer = contentEl.createDiv({ cls: "decisions-preview-footer" });
    const cancelBtn = footer.createEl("button", { text: "Stop & preview so far" });
    cancelBtn.addEventListener("click", () => {
      cancelBtn.disabled = true;
      cancelBtn.setText("Stopping…");
      this.retryCountdown?.clear();
      this.abortController.abort();
    });

    this.abortController.signal.addEventListener(
      "abort",
      () => {
        this.retryCountdown?.clear();
      },
      { once: true }
    );

    void this.runner
      .runBulkDryRun({
        rulesetId: this.options.rulesetId,
        onlyField: this.options.onlyField,
        limit: this.options.limit,
        randomize: this.options.randomize,
        includeRuleChanged: this.options.includeRuleChanged,
        includeMissingFields: this.options.includeMissingFields,
        force: this.options.force,
        onlyPaths: this.options.onlyPaths,
        existingMode: this.options.existingMode,
        triageMode: this.options.triageMode,
        timeRange: this.options.timeRange,
        config: this.config,
        signal: this.abortController.signal,
        onRetry: (event) => {
          this.retryCountdown?.start(event);
        },
        onProgress: (p) => {
          this.retryCountdown?.clearIfCompleted(p.currentPath);
          this.retryCountdown?.updatePacing(p.pacingWaitMs, p.pacingTierLabel);
          const capLabel = p.cap !== null ? ` / ${p.cap}` : "";
          const pacingSuffix = p.pacingWaitMs && p.pacingWaitMs > 0 ? " (pacing)" : "";
          const parallelLabel =
            p.activeConcurrency && p.activeConcurrency > 1
              ? ` · ${p.activeConcurrency} at a time${pacingSuffix}`
              : pacingSuffix
                ? ` ·${pacingSuffix}`
                : "";
          statusEl.setText(
            `Checked ${p.evaluated}${capLabel} notes · Scanned ${p.scanned} of ${p.totalCandidates}${parallelLabel}`
          );
          currentEl.setText(p.currentPath);
          const ratio =
            p.cap !== null && p.cap > 0
              ? Math.min(1, p.evaluated / p.cap)
              : p.totalCandidates > 0
                ? p.scanned / p.totalCandidates
                : 0;
          fill.style.width = `${Math.round(ratio * 100)}%`;
        },
      })
      .then((result) => {
        this.retryCountdown?.clear();
        this.finished = true;
        this.close();
        this.onComplete(result);
      })
      .catch((err) => {
        this.retryCountdown?.clear();
        this.finished = true;
        const message = err instanceof Error ? err.message : String(err);
        new Notice(`Decisions dry run failed: ${message}`);
        this.close();
      });
  }

  onClose(): void {
    this.retryCountdown?.clear();
    this.retryCountdown = null;
    if (!this.finished) {
      this.abortController.abort();
    }
    this.contentEl.empty();
  }
}

export interface BulkApplyProgressParams {
  approvedSampleItems?: DryRunFileItem[];
  runOptions: BulkRunOptions;
  excludePaths?: ReadonlySet<string>;
  thresholdOverrides?: ReadonlyMap<string, number>;
  fieldThresholdOverrides?: ReadonlyMap<string, number>;
  rulesetTriageModeOverrides?: ReadonlyMap<string, TriageMode>;
  fieldTriageModeOverrides?: ReadonlyMap<string, TriageMode | null>;
  remainingEstimate?: number;
}

function resolveHandoffTarget(
  runner: DecisionsRunner,
  config: DecisionsConfig,
  runOptions: BulkRunOptions,
  frontmatterOverrides?: ReadonlyMap<string, Record<string, unknown>>
): { rulesetId: string; readyCount: number } | null {
  if (
    runOptions.returnToRulesetId &&
    runOptions.returnToRulesetId !== runOptions.rulesetId &&
    runOptions.returnToRulesetId in config.rulesets
  ) {
    const preflight = runner.getRulesetPreflight(
      config,
      runOptions.returnToRulesetId,
      0,
      runOptions.timeRange,
      { frontmatterOverrides }
    );
    return {
      rulesetId: runOptions.returnToRulesetId,
      readyCount: preflight.pending,
    };
  }
  if (runOptions.rulesetId) {
    const downstream = findDownstreamRulesets(config, runOptions.rulesetId);
    for (const downstreamId of downstream) {
      const preflight = runner.getRulesetPreflight(
        config,
        downstreamId,
        0,
        runOptions.timeRange,
        { frontmatterOverrides }
      );
      if (preflight.pending > 0) {
        return {
          rulesetId: downstreamId,
          readyCount: preflight.pending,
        };
      }
    }
  }
  return null;
}

export class BackfillHandoffModal extends Modal {
  constructor(
    app: App,
    private readonly completedRulesetId: string | undefined,
    private readonly appliedCount: number,
    private readonly targetRulesetId: string,
    private readonly readyCount: number,
    private readonly onContinue: (rulesetId: string) => void
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl, modalEl } = this;
    modalEl.addClass("decisions-bulk-modal");
    contentEl.empty();

    contentEl.createEl("h2", { text: "First rule complete" });
    const box = contentEl.createDiv({ cls: "decisions-handoff-box" });
    const sourceLabel = this.completedRulesetId ?? "rules";
    box.createDiv({
      cls: "decisions-handoff-title",
      text: `✓ Applied ${sourceLabel} to ${this.appliedCount} ${
        this.appliedCount === 1 ? "note" : "notes"
      }`,
    });
    const readyText =
      this.readyCount > 0
        ? `${this.readyCount} ${
            this.readyCount === 1 ? "note is" : "notes are"
          } now ready for ${this.targetRulesetId}.`
        : `Open ${this.targetRulesetId} to see which notes are now ready.`;
    box.createDiv({ text: readyText });

    const footer = contentEl.createDiv({ cls: "decisions-preview-footer" });
    const doneBtn = footer.createEl("button", { text: "Done" });
    doneBtn.addEventListener("click", () => this.close());

    const continueLabel =
      this.readyCount > 0
        ? `Continue to ${this.targetRulesetId} (${this.readyCount}) →`
        : `Continue to ${this.targetRulesetId} →`;
    const continueBtn = footer.createEl("button", {
      text: continueLabel,
      cls: "mod-cta",
    });
    continueBtn.addEventListener("click", () => {
      this.close();
      this.onContinue(this.targetRulesetId);
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export class ChainedBulkApplyProgressModal extends Modal {
  private readonly runner: DecisionsRunner;
  private readonly config: DecisionsConfig;
  private readonly options: BulkRunOptions;
  private readonly stageOrder: string[];
  private readonly onComplete: () => void;
  private readonly abortController = new AbortController();
  private retryCountdown: RetryCountdownController | null = null;
  private finished = false;

  constructor(
    app: App,
    runner: DecisionsRunner,
    config: DecisionsConfig,
    options: BulkRunOptions,
    stageOrder: string[],
    onComplete: () => void
  ) {
    super(app);
    this.runner = runner;
    this.config = config;
    this.options = options;
    this.stageOrder = stageOrder;
    this.onComplete = onComplete;
  }

  onOpen(): void {
    const { contentEl, modalEl } = this;
    modalEl.addClass("decisions-bulk-modal");
    contentEl.empty();

    contentEl.createEl("h2", {
      text: `Running rules in order (${this.stageOrder.length} steps)…`,
    });
    const statusEl = contentEl.createDiv({
      cls: "decisions-preview-meta",
      text: `Step 1/${this.stageOrder.length}: ${this.stageOrder[0]}…`,
    });

    const stageListEl = contentEl.createDiv({ cls: "decisions-chained-stages" });
    const stageRows = new Map<string, { row: HTMLElement; status: HTMLElement }>();
    this.stageOrder.forEach((id, idx) => {
      const row = stageListEl.createDiv({
        cls: `decisions-chained-stage-row${idx === 0 ? " is-active" : ""}`,
      });
      row.createSpan({ text: `Step ${idx + 1}: ${id}` });
      const st = row.createSpan({
        cls: "decisions-preview-meta",
        text: idx === 0 ? "Running…" : "Waiting",
      });
      stageRows.set(id, { row, status: st });
    });

    const track = contentEl.createDiv({ cls: "decisions-progress-track" });
    const fill = track.createDiv({ cls: "decisions-progress-fill" });

    const currentEl = contentEl.createDiv({
      cls: "decisions-preview-meta",
      text: "",
    });
    const retryEl = contentEl.createDiv({
      cls: "decisions-retry-status",
      text: "",
    });
    this.retryCountdown = new RetryCountdownController(retryEl);

    const footer = contentEl.createDiv({ cls: "decisions-preview-footer" });
    const stopBtn = footer.createEl("button", { text: "Stop" });
    stopBtn.addEventListener("click", () => {
      stopBtn.disabled = true;
      stopBtn.setText("Stopping…");
      this.retryCountdown?.clear();
      this.abortController.abort();
    });

    this.abortController.signal.addEventListener(
      "abort",
      () => {
        this.retryCountdown?.clear();
      },
      { once: true }
    );

    void this.runner
      .runChainedBulkApply({
        stageOrder: this.stageOrder,
        limit: this.options.limit,
        includeRuleChanged: this.options.includeRuleChanged,
        includeMissingFields: this.options.includeMissingFields,
        force: this.options.force,
        upstreamOnlyPaths: this.options.onlyPaths,
        existingMode: this.options.existingMode,
        triageMode: this.options.triageMode,
        timeRange: this.options.timeRange,
        config: this.config,
        signal: this.abortController.signal,
        onRetry: (event) => {
          this.retryCountdown?.start(event);
        },
        onProgress: (p) => {
          this.retryCountdown?.clearIfCompleted(p.stageProgress.currentPath);
          this.stageOrder.forEach((id, idx) => {
            const entry = stageRows.get(id);
            if (!entry) return;
            entry.row.removeClass("is-active", "is-done");
            if (idx < p.stageIndex) {
              entry.row.addClass("is-done");
            } else if (idx === p.stageIndex) {
              entry.row.addClass("is-active");
              entry.status.setText(
                `${p.stageProgress.applied} applied · ${p.stageProgress.scanned}/${p.stageProgress.totalCandidates} scanned`
              );
            }
          });
          const sp = p.stageProgress;
          statusEl.setText(
            `Step ${p.stageIndex + 1}/${p.totalStages} (${p.rulesetId}): Applied ${sp.applied} · Scanned ${sp.scanned}/${sp.totalCandidates}`
          );
          currentEl.setText(sp.currentPath);
          const denom =
            sp.pendingCount && sp.pendingCount > 0
              ? sp.pendingCount
              : sp.cap !== null && sp.cap > 0
                ? sp.cap
                : sp.totalCandidates;
          const stageFraction =
            denom > 0
              ? Math.min(
                  1,
                  sp.pendingCount && sp.pendingCount > 0
                    ? sp.applied / denom
                    : sp.scanned / denom
                )
              : 0;
          const overall = (p.stageIndex + stageFraction) / Math.max(1, p.totalStages);
          fill.style.width = `${Math.round(Math.min(1, overall) * 100)}%`;
        },
      })
      .then((result) => {
        this.retryCountdown?.clear();
        this.finished = true;
        fill.style.width = "100%";
        for (const st of result.stages) {
          const entry = stageRows.get(st.rulesetId);
          if (entry) {
            entry.row.removeClass("is-active");
            entry.row.addClass("is-done");
            const parts = [`${st.summary.applied} applied`];
            if (st.summary.skippedFiltered > 0) {
              parts.push(`${st.summary.skippedFiltered} skipped by filter`);
            }
            if (st.summary.skippedUpToDate > 0) {
              parts.push(`${st.summary.skippedUpToDate} up to date`);
            }
            if (st.summary.errors.length > 0) {
              parts.push(`${st.summary.errors.length} error(s)`);
            }
            entry.status.setText(parts.join(" · "));
          }
        }
        const summaryParts = result.stages.map(
          (st) => `${st.rulesetId}: ${st.summary.applied} applied`
        );
        if (result.stoppedReason) {
          new Notice(
            `Decisions multi-step run stopped: ${summaryParts.join(" → ")}. ${result.stoppedReason.message}`,
            12_000
          );
        } else if (result.cancelled) {
          new Notice(
            `Decisions multi-step run stopped early: ${summaryParts.join(" → ")}.`,
            8000
          );
        } else {
          new Notice(
            `Decisions finished running ${result.stages.length} steps: ${summaryParts.join(" → ")}.`,
            8000
          );
        }
        statusEl.setText(
          result.stoppedReason
            ? result.stoppedReason.message
            : result.cancelled
              ? "Stopped early — completed notes are saved."
              : `Done: updated ${result.totalApplied} note(s) across ${result.stages.length} step(s).`
        );
        currentEl.setText("");
        footer.empty();
        const doneBtn = footer.createEl("button", {
          text: "Done",
          cls: "mod-cta",
        });
        doneBtn.addEventListener("click", () => {
          this.close();
        });
        this.onComplete();
      })
      .catch((err) => {
        this.retryCountdown?.clear();
        this.finished = true;
        const message = err instanceof Error ? err.message : String(err);
        new Notice(`Decisions multi-step run failed: ${message}`);
        this.close();
        this.onComplete();
      });
  }

  onClose(): void {
    this.retryCountdown?.clear();
    this.retryCountdown = null;
    if (!this.finished) {
      this.abortController.abort();
    }
    this.contentEl.empty();
  }
}

export class BulkApplyProgressModal extends Modal {
  private readonly runner: DecisionsRunner;
  private readonly config: DecisionsConfig;
  private readonly params: BulkApplyProgressParams;
  private readonly onComplete: () => void;
  private readonly onContinueToRuleset?: (rulesetId: string) => void;
  private readonly abortController = new AbortController();
  private retryCountdown: RetryCountdownController | null = null;
  private finished = false;

  constructor(
    app: App,
    runner: DecisionsRunner,
    config: DecisionsConfig,
    params: BulkApplyProgressParams,
    onComplete: () => void,
    onContinueToRuleset?: (rulesetId: string) => void
  ) {
    super(app);
    this.runner = runner;
    this.config = config;
    this.params = params;
    this.onComplete = onComplete;
    this.onContinueToRuleset = onContinueToRuleset;
  }

  onOpen(): void {
    const { contentEl, modalEl } = this;
    modalEl.addClass("decisions-bulk-modal");
    contentEl.empty();

    contentEl.createEl("h2", { text: "Applying classifications…" });
    const statusEl = contentEl.createDiv({
      cls: "decisions-preview-meta",
      text: "Preparing notes…",
    });

    const track = contentEl.createDiv({ cls: "decisions-progress-track" });
    const fill = track.createDiv({ cls: "decisions-progress-fill" });

    const currentEl = contentEl.createDiv({
      cls: "decisions-preview-meta",
      text: "",
    });
    const retryEl = contentEl.createDiv({
      cls: "decisions-retry-status",
      text: "",
    });
    this.retryCountdown = new RetryCountdownController(retryEl);

    const footer = contentEl.createDiv({ cls: "decisions-preview-footer" });
    const stopBtn = footer.createEl("button", { text: "Stop" });
    stopBtn.addEventListener("click", () => {
      stopBtn.disabled = true;
      stopBtn.setText("Stopping…");
      this.retryCountdown?.clear();
      this.abortController.abort();
    });

    this.abortController.signal.addEventListener(
      "abort",
      () => {
        this.retryCountdown?.clear();
      },
      { once: true }
    );

    void this.run(statusEl, fill, currentEl);
  }

  private async run(
    statusEl: HTMLElement,
    fill: HTMLElement,
    currentEl: HTMLElement
  ): Promise<void> {
    const sampleItems = this.params.approvedSampleItems ?? [];
    const { runOptions } = this.params;
    const totalExpected =
      sampleItems.length +
      (this.params.remainingEstimate ?? (runOptions.limit > 0 ? runOptions.limit : 0));

    let totalApplied = 0;
    let totalStale = 0;
    let totalErrors = 0;
    let cancelled = false;
    let stoppedReasonMessage: string | undefined;
    const appliedFrontmatterOverrides = new Map<string, Record<string, unknown>>();

    try {
      if (sampleItems.length > 0) {
        statusEl.setText(`Applying previewed notes (0 / ${sampleItems.length})…`);
        const sampleSummary = await this.runner.applyApprovedItems(
          sampleItems,
          (done, total, path) => {
            statusEl.setText(`Applying previewed notes (${done} / ${total})…`);
            currentEl.setText(path);
            const denom = totalExpected > 0 ? totalExpected : total;
            fill.style.width = `${Math.round(Math.min(1, done / denom) * 100)}%`;
          }
        );
        const staleSet = new Set(sampleSummary.skippedStale);
        const errSet = new Set(sampleSummary.errors.map((e) => e.path));
        for (const item of sampleItems) {
          if (staleSet.has(item.path) || errSet.has(item.path)) continue;
          const merged: Record<string, unknown> = { ...item.frontmatterSnapshot };
          for (const plan of item.plans) {
            for (const [k, v] of Object.entries(plan.fieldPatches)) {
              merged[k] = v;
            }
            if (plan.nextDecisionsState !== undefined) {
              merged.decisions_state = plan.nextDecisionsState;
            }
          }
          appliedFrontmatterOverrides.set(item.path, merged);
        }
        totalApplied += sampleSummary.applied;
        totalStale += sampleSummary.skippedStale.length;
        totalErrors += sampleSummary.errors.length;
      }

      if (this.abortController.signal.aborted) {
        cancelled = true;
      } else {
        const remainingLimit = runOptions.skipDryRun ? runOptions.limit : 0;
        const runSummary = await this.runner.runBulkApply({
          rulesetId: runOptions.rulesetId,
          onlyField: runOptions.onlyField,
          limit: remainingLimit,
          includeRuleChanged: runOptions.includeRuleChanged,
          includeMissingFields: runOptions.includeMissingFields,
          force: runOptions.force,
          onlyPaths: runOptions.onlyPaths,
          existingMode: runOptions.existingMode,
          triageMode: runOptions.triageMode,
          timeRange: runOptions.timeRange,
          config: this.config,
          signal: this.abortController.signal,
          excludePaths: this.params.excludePaths,
          thresholdOverrides: this.params.thresholdOverrides,
          fieldThresholdOverrides: this.params.fieldThresholdOverrides,
          rulesetTriageModeOverrides: this.params.rulesetTriageModeOverrides,
          fieldTriageModeOverrides: this.params.fieldTriageModeOverrides,
          onFileApplied: (file, plans, fmBefore) => {
            const merged: Record<string, unknown> = {
              ...fmBefore,
              ...(appliedFrontmatterOverrides.get(file.path) ?? {}),
            };
            for (const plan of plans) {
              for (const [k, v] of Object.entries(plan.fieldPatches)) {
                merged[k] = v;
              }
              if (plan.nextDecisionsState !== undefined) {
                merged.decisions_state = plan.nextDecisionsState;
              }
            }
            appliedFrontmatterOverrides.set(file.path, merged);
          },
          onRetry: (event) => {
            this.retryCountdown?.start(event);
          },
          onProgress: (p) => {
            this.retryCountdown?.clearIfCompleted(p.currentPath);
            this.retryCountdown?.updatePacing(p.pacingWaitMs, p.pacingTierLabel);
            const doneTotal = totalApplied + p.applied;
            const denom =
              totalExpected > 0
                ? totalExpected
                : p.cap !== null && p.cap > 0
                  ? p.cap
                  : p.totalCandidates;
            const pacingSuffix = p.pacingWaitMs && p.pacingWaitMs > 0 ? " (pacing)" : "";
            const parallelLabel =
              p.activeConcurrency && p.activeConcurrency > 1
                ? ` · ${p.activeConcurrency} at a time${pacingSuffix}`
                : pacingSuffix
                  ? ` ·${pacingSuffix}`
                  : "";
            statusEl.setText(
              `Applied ${doneTotal}${denom > 0 ? ` / ${denom}` : ""} · Scanned ${p.scanned} of ${p.totalCandidates}${parallelLabel}`
            );
            currentEl.setText(p.currentPath);
            if (denom > 0) {
              const progressVal =
                totalExpected > 0
                  ? doneTotal
                  : p.cap !== null && p.cap > 0
                    ? p.applied
                    : p.scanned;
              fill.style.width = `${Math.round(Math.min(1, progressVal / denom) * 100)}%`;
            }
          },
        });
        totalApplied += runSummary.applied;
        totalErrors += runSummary.errors.length;
        cancelled = runSummary.cancelled;
        stoppedReasonMessage = runSummary.stoppedReason?.message;
      }

      const parts = [`Applied ${totalApplied} note(s)`];
      if (totalStale > 0) {
        parts.push(`skipped ${totalStale} edited since preview`);
      }
      if (totalErrors > 0) {
        parts.push(`${totalErrors} error(s)`);
      }
      if (stoppedReasonMessage) {
        const resumeHint =
          totalApplied > 0
            ? " Completed notes are saved — run Bulk classify again to resume the remaining notes."
            : "";
        new Notice(`Decisions: ${parts.join(", ")}. ${stoppedReasonMessage}${resumeHint}`, 12_000);
      } else if (cancelled) {
        parts.push("stopped early");
        const resumeHint =
          totalApplied > 0
            ? " Completed notes are saved — run Bulk classify again to resume."
            : "";
        new Notice(`Decisions: ${parts.join(", ")}.${resumeHint}`, totalApplied > 0 ? 8000 : 7000);
      } else {
        new Notice(`Decisions: ${parts.join(", ")}.`, 7000);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      new Notice(`Decisions bulk apply failed: ${message}`);
    } finally {
      this.retryCountdown?.clear();
      this.finished = true;
      const handoff =
        totalApplied > 0 &&
        !cancelled &&
        !stoppedReasonMessage &&
        this.onContinueToRuleset
          ? resolveHandoffTarget(
              this.runner,
              this.config,
              runOptions,
              appliedFrontmatterOverrides
            )
          : null;
      this.close();
      this.onComplete();
      if (handoff && this.onContinueToRuleset) {
        new BackfillHandoffModal(
          this.app,
          runOptions.rulesetId,
          totalApplied,
          handoff.rulesetId,
          handoff.readyCount,
          this.onContinueToRuleset
        ).open();
      }
    }
  }

  onClose(): void {
    this.retryCountdown?.clear();
    this.retryCountdown = null;
    if (!this.finished) {
      this.abortController.abort();
    }
    this.contentEl.empty();
  }
}

export class BulkReviewModal extends Modal {
  private readonly runner: DecisionsRunner;
  private readonly result: BulkDryRunResult;
  private readonly config: DecisionsConfig;
  private readonly runOptions: BulkRunOptions;
  private readonly onRulesetUpdated?: () => void;
  private readonly onContinueToRuleset?: (rulesetId: string) => void;
  private readonly selectedPaths = new Set<string>();
  private readonly checkedOverwrites = new Map<string, Set<string>>();
  private readonly checkedGuesses = new Map<string, Set<string>>();
  private readonly savedThresholds = new Map<string, number>();
  private readonly thresholdOverrides = new Map<string, number>();
  private readonly savedFieldThresholds = new Map<
    string,
    {
      rulesetId: string;
      field: string;
      value: number;
      hasCustomThreshold: boolean;
    }
  >();
  private readonly fieldThresholdOverrides = new Map<string, number>();
  private readonly savedTriageModes = new Map<string, TriageMode>();
  private readonly triageModeOverrides = new Map<string, TriageMode>();
  private readonly savedFieldTriageModes = new Map<string, TriageMode | undefined>();
  private readonly fieldTriageModeOverrides = new Map<string, TriageMode | null>();
  private selectedThresholdTarget = ""; // "field::<rulesetId>::<field>" | "ruleset::<rulesetId>"
  private editingInlineFieldKey: string | null = null;
  private saveThresholdsOnApprove = false;
  private activePath: string | null = null;
  private readonly contentCache = new Map<string, string>();
  private readonly rowEls = new Map<string, HTMLElement>();
  private listEl: HTMLElement | null = null;
  private previewPaneEl: HTMLElement | null = null;
  private triageMode: TriageMode;
  private showHelp = false;
  private changedOnly = false;
  private aboveThresholdOnly = false;
  private flaggedOnly = false;
  private valueFilter: {
    rulesetId: string;
    field: string;
    valueLabel: string;
  } | null = null;
  private page = 0;

  constructor(
    app: App,
    runner: DecisionsRunner,
    result: BulkDryRunResult,
    config: DecisionsConfig,
    runOptions: BulkRunOptions,
    onRulesetUpdated?: () => void,
    onContinueToRuleset?: (rulesetId: string) => void
  ) {
    super(app);
    this.runner = runner;
    this.result = result;
    this.config = config;
    this.runOptions = runOptions;
    this.onRulesetUpdated = onRulesetUpdated;
    this.onContinueToRuleset = onContinueToRuleset;
    this.triageMode = result.defaultTriageMode ?? "skip_flags";
    for (const item of result.items) {
      if (item.hasChanges) {
        this.selectedPaths.add(item.path);
      }
      const overwriteSet = new Set<string>();
      for (const plan of item.plans) {
        if (
          typeof plan.rulesetThreshold === "number" &&
          !this.savedThresholds.has(plan.rulesetId)
        ) {
          this.savedThresholds.set(plan.rulesetId, plan.rulesetThreshold);
        }
        if (!this.savedTriageModes.has(plan.rulesetId)) {
          this.savedTriageModes.set(
            plan.rulesetId,
            plan.defaultTriageMode ?? this.triageMode
          );
        }
        for (const ev of plan.fieldEvaluations) {
          if (ev.status !== "missing_answer") {
            const key = makeOverwriteKey(plan.rulesetId, ev.field);
            if (!this.savedFieldThresholds.has(key)) {
              this.savedFieldThresholds.set(key, {
                rulesetId: plan.rulesetId,
                field: ev.field,
                value: ev.thresholdUsed,
                hasCustomThreshold: ev.hasCustomThreshold === true,
              });
            }
            if (!this.savedFieldTriageModes.has(key)) {
              this.savedFieldTriageModes.set(key, ev.fieldTriageMode);
            }
          }
          if (shouldPrecheckOverwrite(ev, result.existingMode)) {
            overwriteSet.add(makeOverwriteKey(plan.rulesetId, ev.field));
          }
        }
      }
      this.checkedOverwrites.set(item.path, overwriteSet);
    }

    // Default focus to the first individual property (fallback to first ruleset default)
    const firstField = this.savedFieldThresholds.keys().next();
    if (!firstField.done) {
      this.selectedThresholdTarget = `field::${firstField.value}`;
    } else {
      const firstRuleset = this.savedThresholds.keys().next();
      if (!firstRuleset.done) {
        this.selectedThresholdTarget = `ruleset::${firstRuleset.value}`;
      }
    }
  }

  private getGuessSet(path: string): Set<string> {
    let set = this.checkedGuesses.get(path);
    if (!set) {
      set = new Set<string>();
      this.checkedGuesses.set(path, set);
    }
    return set;
  }

  private getReGatedPlans(item: DryRunFileItem) {
    return applyThresholdOverride(
      item.plans,
      this.thresholdOverrides,
      this.result.existingMode,
      this.fieldThresholdOverrides
    );
  }

  private getEffectiveFieldThreshold(fieldKey: string): number {
    const info = this.savedFieldThresholds.get(fieldKey);
    if (!info) return 0.85;
    const fieldOverride = this.fieldThresholdOverrides.get(fieldKey);
    if (fieldOverride !== undefined) return fieldOverride;
    if (!info.hasCustomThreshold) {
      const rulesetOverride = this.thresholdOverrides.get(info.rulesetId);
      if (rulesetOverride !== undefined) return rulesetOverride;
    }
    return info.value;
  }

  private isFieldThresholdModified(fieldKey: string): boolean {
    const info = this.savedFieldThresholds.get(fieldKey);
    if (!info) return false;
    return Math.round(this.getEffectiveFieldThreshold(fieldKey) * 100) !== Math.round(info.value * 100);
  }

  private getEffectiveRulesetTriageMode(rulesetId: string): TriageMode {
    return (
      this.triageModeOverrides.get(rulesetId) ??
      this.savedTriageModes.get(rulesetId) ??
      this.triageMode
    );
  }

  private getEffectiveFieldTriageMode(fieldKey: string): TriageMode {
    const info = this.savedFieldThresholds.get(fieldKey);
    const rulesetFallback = info
      ? this.getEffectiveRulesetTriageMode(info.rulesetId)
      : this.triageMode;
    if (this.fieldTriageModeOverrides.has(fieldKey)) {
      return this.fieldTriageModeOverrides.get(fieldKey) ?? rulesetFallback;
    }
    const saved = this.savedFieldTriageModes.get(fieldKey);
    return saved ?? rulesetFallback;
  }

  private getFieldTriageOverrideValue(fieldKey: string): TriageMode | "inherit" {
    if (this.fieldTriageModeOverrides.has(fieldKey)) {
      return this.fieldTriageModeOverrides.get(fieldKey) ?? "inherit";
    }
    return this.savedFieldTriageModes.get(fieldKey) ?? "inherit";
  }

  private isFieldTriageModeCustom(fieldKey: string): boolean {
    return this.getFieldTriageOverrideValue(fieldKey) !== "inherit";
  }

  private isFieldTriageModeModified(fieldKey: string): boolean {
    const saved = this.savedFieldTriageModes.get(fieldKey) ?? "inherit";
    return this.getFieldTriageOverrideValue(fieldKey) !== saved;
  }

  private isRulesetTriageModeModified(rulesetId: string): boolean {
    const saved = this.savedTriageModes.get(rulesetId) ?? this.triageMode;
    return this.getEffectiveRulesetTriageMode(rulesetId) !== saved;
  }

  private getAllModifiedTriageModeChanges(): Array<{
    label: string;
    rulesetId: string;
    nextMode: TriageMode | null;
    fieldName?: string;
    overrideKind: "ruleset" | "field";
    overrideKey: string;
  }> {
    const changes: Array<{
      label: string;
      rulesetId: string;
      nextMode: TriageMode | null;
      fieldName?: string;
      overrideKind: "ruleset" | "field";
      overrideKey: string;
    }> = [];

    for (const [rulesetId, override] of this.triageModeOverrides.entries()) {
      const saved = this.savedTriageModes.get(rulesetId) ?? this.triageMode;
      if (override !== saved) {
        changes.push({
          label: `${rulesetId} default fallback → ${getTriageModeShortLabel(override)}`,
          rulesetId,
          nextMode: override,
          overrideKind: "ruleset",
          overrideKey: rulesetId,
        });
      }
    }

    for (const [fieldKey, override] of this.fieldTriageModeOverrides.entries()) {
      const info = this.savedFieldThresholds.get(fieldKey);
      if (!info) continue;
      const saved = this.savedFieldTriageModes.get(fieldKey);
      const savedNormalized: TriageMode | null = saved ?? null;
      if (override !== savedNormalized) {
        const desc =
          override === null
            ? "use ruleset default"
            : getTriageModeShortLabel(override);
        changes.push({
          label: `${info.field} fallback → ${desc}`,
          rulesetId: info.rulesetId,
          nextMode: override,
          fieldName: info.field,
          overrideKind: "field",
          overrideKey: fieldKey,
        });
      }
    }

    return changes;
  }

  private async saveTriageModeChange(
    rulesetId: string,
    nextMode: TriageMode | null,
    overrideKind: "ruleset" | "field",
    overrideKey: string,
    fieldName?: string
  ): Promise<boolean> {
    const res = await this.runner.updateRulesetTriageMode(
      rulesetId,
      nextMode,
      fieldName
    );
    if (!res.saved) {
      new Notice(`Failed to save fallback mode: ${res.error ?? "Unknown error"}`);
      return false;
    }
    if (overrideKind === "ruleset") {
      if (nextMode !== null) {
        this.savedTriageModes.set(rulesetId, nextMode);
      }
      this.triageModeOverrides.delete(rulesetId);
      new Notice(
        `Updated ${rulesetId} default fallback to ${getTriageModeShortLabel(nextMode ?? this.triageMode)}.`
      );
    } else {
      this.savedFieldTriageModes.set(overrideKey, nextMode ?? undefined);
      this.fieldTriageModeOverrides.delete(overrideKey);
      new Notice(
        nextMode === null
          ? `Reset ${fieldName ?? overrideKey} fallback to inherit ruleset default.`
          : `Updated ${fieldName ?? overrideKey} fallback to ${getTriageModeShortLabel(nextMode)}.`
      );
    }
    this.onRulesetUpdated?.();
    return true;
  }

  private getAllModifiedThresholdChanges(): Array<{
    label: string;
    rulesetId: string;
    nextValue: number;
    field?: { name: string; key: "threshold" };
    overrideKind: "ruleset" | "field";
    overrideKey: string;
  }> {
    const changes: Array<{
      label: string;
      rulesetId: string;
      nextValue: number;
      field?: { name: string; key: "threshold" };
      overrideKind: "ruleset" | "field";
      overrideKey: string;
    }> = [];

    for (const [rulesetId, override] of this.thresholdOverrides.entries()) {
      const saved = this.savedThresholds.get(rulesetId);
      if (saved === undefined || Math.round(override * 100) !== Math.round(saved * 100)) {
        changes.push({
          label: `${rulesetId} default → ${Math.round(override * 100)}%`,
          rulesetId,
          nextValue: override,
          overrideKind: "ruleset",
          overrideKey: rulesetId,
        });
      }
    }

    for (const [fieldKey, override] of this.fieldThresholdOverrides.entries()) {
      const info = this.savedFieldThresholds.get(fieldKey);
      if (!info) continue;
      if (Math.round(override * 100) !== Math.round(info.value * 100)) {
        changes.push({
          label: `${info.field} → ${Math.round(override * 100)}%`,
          rulesetId: info.rulesetId,
          nextValue: override,
          field: {
            name: info.field,
            key: "threshold",
          },
          overrideKind: "field",
          overrideKey: fieldKey,
        });
      }
    }

    return changes;
  }

  private findFieldThresholdEntryByName(fieldName: string): {
    key: string;
    info: {
      rulesetId: string;
      field: string;
      value: number;
      hasCustomThreshold: boolean;
    };
  } | null {
    for (const [key, info] of this.savedFieldThresholds.entries()) {
      if (info.field === fieldName) {
        return { key, info };
      }
    }
    return null;
  }

  private async saveThresholdChange(
    rulesetId: string,
    nextVal: number,
    overrideKind: "ruleset" | "field",
    overrideKey: string,
    field?: { name: string; key: "threshold" }
  ): Promise<boolean> {
    const res = await this.runner.updateRulesetThreshold(rulesetId, nextVal, field);
    if (!res.saved) {
      new Notice(`Failed to save threshold: ${res.error ?? "Unknown error"}`);
      return false;
    }
    const pct = Math.round(nextVal * 100);
    if (overrideKind === "ruleset") {
      this.savedThresholds.set(rulesetId, nextVal);
      this.thresholdOverrides.delete(rulesetId);
      // Sync inherited fields whose saved value tracked the old default
      for (const info of this.savedFieldThresholds.values()) {
        if (info.rulesetId === rulesetId && !info.hasCustomThreshold) {
          info.value = nextVal;
        }
      }
      new Notice(`Updated ${rulesetId} default threshold to ${pct}%.`);
    } else {
      const info = this.savedFieldThresholds.get(overrideKey);
      if (info) {
        info.value = nextVal;
        info.hasCustomThreshold = true;
      }
      this.fieldThresholdOverrides.delete(overrideKey);
      new Notice(`Updated ${field?.name ?? overrideKey} threshold to ${pct}%.`);
    }
    this.onRulesetUpdated?.();
    return true;
  }

  private getOverwriteSet(path: string): Set<string> {
    let set = this.checkedOverwrites.get(path);
    if (!set) {
      set = new Set<string>();
      this.checkedOverwrites.set(path, set);
    }
    return set;
  }

  private hasActiveTriage(item: DryRunFileItem): boolean {
    return item.plans.some((plan) =>
      plan.fieldEvaluations.some(
        (ev) => ev.status === "triage" && !ev.triageSkipped
      )
    );
  }

  private getFilteredItems(adjustedMap: Map<string, DryRunFileItem>): DryRunFileItem[] {
    const vf = this.valueFilter;
    const confidenceByPath = new Map<string, number>();

    const matches = this.result.items.filter((item) => {
      if (this.changedOnly && !item.hasWouldChange) return false;
      if (this.aboveThresholdOnly) {
        const regatedPlans = this.getReGatedPlans(item);
        const hasConfident = regatedPlans.some((plan) =>
          plan.fieldEvaluations.some(
            (ev) =>
              ev.meetsThreshold &&
              ev.status !== "triage" &&
              ev.status !== "missing_answer"
          )
        );
        if (!hasConfident) return false;
      }
      if (this.flaggedOnly) {
        const adjusted = adjustedMap.get(item.path) ?? this.getAdjustedItem(item);
        if (!this.hasActiveTriage(adjusted)) {
          return false;
        }
      }
      if (vf) {
        const adjusted = adjustedMap.get(item.path) ?? this.getAdjustedItem(item);
        const conf = getWrittenFieldConfidence(
          adjusted,
          vf.rulesetId,
          vf.field,
          vf.valueLabel
        );
        if (conf === null) {
          return false;
        }
        confidenceByPath.set(item.path, conf);
      }
      return true;
    });

    if (vf) {
      matches.sort((a, b) => {
        const confA = confidenceByPath.get(a.path) ?? 0;
        const confB = confidenceByPath.get(b.path) ?? 0;
        return confA - confB || a.path.localeCompare(b.path);
      });
    }

    return matches;
  }

  private getAdjustedItem(item: DryRunFileItem): DryRunFileItem {
    const overwriteSet = this.getOverwriteSet(item.path);
    const guessSet = this.getGuessSet(item.path);
    const regated = this.getReGatedPlans(item);
    const withOverwrites = applyOverwriteSelections(
      regated,
      this.result.existingMode,
      overwriteSet
    );
    const adjustedPlans = applyTriageMode(
      withOverwrites,
      this.triageMode,
      guessSet,
      this.fieldTriageModeOverrides,
      this.triageModeOverrides
    );
    return { ...item, plans: adjustedPlans };
  }

  private countSelectedOverwrites(): number {
    let total = 0;
    for (const item of this.result.items) {
      if (!this.selectedPaths.has(item.path)) continue;
      const overwriteSet = this.getOverwriteSet(item.path);
      for (const plan of item.plans) {
        for (const ev of plan.fieldEvaluations) {
          if (
            isOverwriteEligibleEvaluation(ev, this.result.existingMode) &&
            overwriteSet.has(makeOverwriteKey(plan.rulesetId, ev.field))
          ) {
            total += 1;
          }
        }
      }
    }
    return total;
  }

  onOpen(): void {
    this.render();
  }

  private render(): void {
    const { contentEl, modalEl } = this;
    modalEl.addClass("decisions-bulk-modal", "is-split");
    contentEl.empty();
    this.rowEls.clear();

    const adjustedItems = this.result.items.map((item) => this.getAdjustedItem(item));
    const adjustedMap = new Map(adjustedItems.map((item) => [item.path, item]));
    const stats = summarizeBulkDryRun(adjustedItems);
    const evaluatedCount = this.result.items.length;
    const wouldChangeCount = this.result.items.filter((i) => i.hasWouldChange).length;
    const adjustedFlaggedCount = adjustedItems.filter(
      (item) => this.hasActiveTriage(item)
    ).length;

    // Header + layperson help toggle
    const titleRow = contentEl.createDiv({ cls: "decisions-modal-title-row" });
    titleRow.createEl("h2", {
      text: this.result.stoppedReason
        ? "Classification preview (stopped early)"
        : this.result.cancelled
          ? "Classification preview (partial)"
          : "Classification preview",
    });
    const infoBtn = titleRow.createEl("button", {
      cls: "decisions-info-btn",
      attr: {
        type: "button",
        "aria-label": "Plain-English guide to what this preview and its labels mean",
        "aria-expanded": String(this.showHelp),
      },
    });
    const infoIcon = infoBtn.createSpan({ cls: "decisions-info-icon" });
    setIcon(infoIcon, "info");
    infoBtn.createSpan({ text: "How this works" });
    infoBtn.addEventListener("click", () => {
      this.showHelp = !this.showHelp;
      this.render();
    });

    contentEl.createDiv({
      cls: "decisions-preview-meta",
      text: "Preview only — nothing has been written to your notes yet.",
    });

    if (this.showHelp) {
      const helpCard = contentEl.createDiv({ cls: "decisions-help-card" });
      const helpHeader = helpCard.createDiv({ cls: "decisions-help-header" });
      helpHeader.createEl("strong", { text: "What these labels mean" });
      const closeHelp = helpHeader.createEl("button", {
        text: "Close",
        cls: "decisions-btn-ghost",
        attr: { type: "button" },
      });
      closeHelp.addEventListener("click", () => {
        this.showHelp = false;
        this.render();
      });

      const helpGrid = helpCard.createDiv({ cls: "decisions-help-grid" });

      const readyCol = helpGrid.createDiv({ cls: "decisions-help-item" });
      readyCol.createSpan({
        cls: "decisions-help-label is-apply",
        text: "1. Slide the line",
      });
      readyCol.createDiv({
        cls: "decisions-help-desc",
        text: "Each dot is one note. Anything to the right of the blue line will be saved; anything to the left follows your \"When AI isn't confident\" setting.",
      });

      const triageCol = helpGrid.createDiv({ cls: "decisions-help-item" });
      triageCol.createSpan({
        cls: "decisions-help-label is-triage",
        text: "2. Check the balance",
      });
      triageCol.createDiv({
        cls: "decisions-help-desc",
        text: "The overview table shows how many notes get filled and the mix of values chosen across every property at once.",
      });

      const verifyCol = helpGrid.createDiv({ cls: "decisions-help-item" });
      verifyCol.createSpan({
        cls: "decisions-help-label",
        text: "3. Verify real notes",
      });
      verifyCol.createDiv({
        cls: "decisions-help-desc",
        text: "Click any dot in Step 1 (or any row in Step 3) to read the note and inspect exact Property changes.",
      });
    }

    // Summary strip
    const summaryBar = contentEl.createDiv({ cls: "decisions-summary-bar" });
    const summaryTop = summaryBar.createDiv({ cls: "decisions-summary-top" });
    const topParts = [
      `${stats.filesToModify} notes to update`,
      `${stats.totalFieldUpdates} property updates`,
      `${stats.filesWithTriage} flagged`,
      `${this.result.errors.length} errors`,
    ];
    summaryTop.createSpan({ text: topParts.join(" · ") });

    const fieldKeys = Array.from(this.savedFieldThresholds.keys());
    const effectiveModes = fieldKeys.map((k) => this.getEffectiveFieldTriageMode(k));
    const uniqueModes = new Set<TriageMode>(effectiveModes);
    if (uniqueModes.size === 1) {
      const onlyMode = effectiveModes[0];
      summaryTop.createSpan({
        cls: `decisions-badge ${getTriageModeBadgeClass(onlyMode)}`,
        text: `All fields: ${getTriageModeShortLabel(onlyMode)}`,
      });
    } else if (uniqueModes.size > 1) {
      const chipsWrap = summaryTop.createDiv({ cls: "decisions-summary-chips" });
      for (const [fieldKey, info] of this.savedFieldThresholds.entries()) {
        const effMode = this.getEffectiveFieldTriageMode(fieldKey);
        const chip = chipsWrap.createSpan({
          cls: `decisions-badge ${getTriageModeBadgeClass(effMode)}`,
        });
        chip.createEl("code", { text: info.field });
        chip.appendText(`: ${getTriageModeChipLabel(effMode)}`);
      }
    } else if (this.triageMode === "skip_flags") {
      summaryTop.createSpan({
        cls: "decisions-badge decisions-badge-skip",
        text: "All fields: Leave blank",
      });
    } else if (this.triageMode === "apply_best_guess") {
      summaryTop.createSpan({
        cls: "decisions-badge decisions-badge-guess",
        text: "All fields: Apply best guesses",
      });
    }

    summaryBar.createDiv({
      cls: "decisions-preview-meta",
      text:
        `${evaluatedCount} notes checked · ` +
        `${wouldChangeCount} with new values · ` +
        `${stats.totalTagsToAdd} tags · ` +
        `${stats.totalInputTokens} tokens`,
    });

    if (this.result.remainingAfterCap > 0) {
      contentEl.createDiv({
        cls: "decisions-preview-meta",
        text: `${this.result.remainingAfterCap} more matching notes weren't included in this sample — use "Apply preview + remaining" below to classify them with your current settings.`,
      });
    }

    if (this.result.stoppedReason) {
      const selectedCount = this.selectedPaths.size;
      const applyBtnLabel =
        this.result.remainingAfterCap > 0
          ? `Apply preview (${selectedCount})`
          : `Apply (${selectedCount} selected)`;
      const recoveryText =
        selectedCount > 0
          ? `${this.result.stoppedReason.message} ${evaluatedCount} checked note(s) are preserved below — click "${applyBtnLabel}" (won't re-send to AI) to save your progress, then run Bulk classify again later to pick up the remaining notes.`
          : evaluatedCount > 0
            ? `${this.result.stoppedReason.message} ${evaluatedCount} checked note(s) are preserved below.`
            : this.result.stoppedReason.message;
      contentEl.createDiv({
        cls: "decisions-warning-box",
        text: recoveryText,
      });
    }

    if (this.result.errors.length > 0) {
      contentEl.createDiv({
        cls: "decisions-warning-box",
        text: `${this.result.errors.length} note(s) failed during preview. First error: ${this.result.errors[0].path}: ${this.result.errors[0].message}`,
      });
    }

    // Compute exact per-field overviews (excludes skip_existing, unrounded threshold comparison)
    const overviews = summarizeBulkFieldOverviews(adjustedItems);
    const overviewByKey = new Map(overviews.map((o) => [o.key, o]));

    // Step 1 · AI confidence (Value Swimlanes / auto stacked-bar fallback) + Uncertain fields
    const hasTuningControls =
      this.savedFieldThresholds.size > 0 || this.savedThresholds.size > 0;
    if (hasTuningControls) {
      this.renderStep1ConfidenceSection(contentEl, adjustedItems, overviewByKey);
    }

    // Step 2 · Proposed values (aligned overview table across all properties)
    if (overviews.length > 0) {
      this.renderStep2OverviewSection(contentEl, overviews);
    }

    // Step 3 · Per-file details (filter toolbar + split view + pagination)
    const step3Box = contentEl.createDiv({
      cls: "decisions-preview-section decisions-step-section",
    });
    const step3Header = step3Box.createDiv({ cls: "decisions-step-header" });
    const step3TitleGroup = step3Header.createDiv({ cls: "decisions-step-title-group" });
    step3TitleGroup.createSpan({
      cls: "decisions-step-badge",
      text: "3 · Review notes",
    });
    step3TitleGroup.createSpan({
      cls: "decisions-preview-meta",
      text: "Review individual notes and approve what gets changed",
    });

    const filtered = this.getFilteredItems(adjustedMap);
    const selectGroup = step3Header.createDiv({ cls: "decisions-filter-group" });

    const selectAllBtn = selectGroup.createEl("button", { text: "Select all visible" });
    selectAllBtn.addEventListener("click", () => {
      for (const item of filtered) {
        this.selectedPaths.add(item.path);
        if (this.result.existingMode !== "respect_rules") {
          const overwriteSet = this.getOverwriteSet(item.path);
          for (const plan of item.plans) {
            for (const ev of plan.fieldEvaluations) {
              if (
                isOverwriteEligibleEvaluation(ev, this.result.existingMode) &&
                ev.meetsThreshold
              ) {
                overwriteSet.add(makeOverwriteKey(plan.rulesetId, ev.field));
              }
            }
          }
        }
      }
      this.render();
    });

    const clearVisibleBtn = selectGroup.createEl("button", { text: "Clear visible" });
    clearVisibleBtn.addEventListener("click", () => {
      for (const item of filtered) {
        this.selectedPaths.delete(item.path);
        this.getOverwriteSet(item.path).clear();
      }
      this.render();
    });

    const step3Body = step3Box.createDiv({ cls: "decisions-step-body" });

    // Side-by-side split view: live note preview pane (left) + filters & paginated note list (right)
    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    if (this.page >= totalPages) {
      this.page = totalPages - 1;
    }
    const start = this.page * PAGE_SIZE;
    const pageItems = filtered.slice(start, start + PAGE_SIZE);

    if (pageItems.length === 0) {
      this.activePath = null;
    } else if (!this.activePath || !pageItems.some((i) => i.path === this.activePath)) {
      this.activePath = pageItems[0].path;
    }

    const splitEl = step3Body.createDiv({ cls: "decisions-split-layout" });
    this.previewPaneEl = splitEl.createDiv({ cls: "decisions-note-pane" });
    const activeItem = this.activePath
      ? pageItems.find((i) => i.path === this.activePath) ?? null
      : null;
    this.renderNotePreviewPane(activeItem);

    const fileColumnEl = splitEl.createDiv({ cls: "decisions-file-column" });

    // Filter buttons scoped directly above the right-hand file list
    const filterBar = fileColumnEl.createDiv({ cls: "decisions-filter-group decisions-step3-filters" });
    const noSubFilter =
      !this.changedOnly &&
      !this.aboveThresholdOnly &&
      !this.flaggedOnly &&
      !this.valueFilter;

    const allModifiedBtn = filterBar.createEl("button", {
      text: `All checked (${stats.filesToModify})`,
      cls: noSubFilter ? "is-active-filter" : "",
      attr: {
        "aria-pressed": String(noSubFilter),
        "aria-label": "Show every note checked in this preview",
      },
    });
    allModifiedBtn.addEventListener("click", () => {
      this.changedOnly = false;
      this.aboveThresholdOnly = false;
      this.flaggedOnly = false;
      this.valueFilter = null;
      this.page = 0;
      this.render();
    });

    const changedBtn = filterBar.createEl("button", {
      text: `Changed only (${wouldChangeCount})`,
      cls: this.changedOnly ? "is-active-filter" : "",
      attr: {
        "aria-pressed": String(this.changedOnly),
        "aria-label": "Show only notes with a different proposed value or tag",
      },
    });
    changedBtn.addEventListener("click", () => {
      this.changedOnly = !this.changedOnly;
      this.page = 0;
      this.render();
    });

    const thresholdBtn = filterBar.createEl("button", {
      text: "Confident only",
      cls: this.aboveThresholdOnly ? "is-active-filter" : "",
      attr: {
        "aria-pressed": String(this.aboveThresholdOnly),
        "aria-label":
          "Show only notes with at least one value meeting your confidence threshold",
      },
    });
    thresholdBtn.addEventListener("click", () => {
      this.aboveThresholdOnly = !this.aboveThresholdOnly;
      this.page = 0;
      this.render();
    });

    const flaggedBtn = filterBar.createEl("button", {
      text: `Needs review (${adjustedFlaggedCount})`,
      cls: this.flaggedOnly ? "is-active-filter" : "",
      attr: {
        "aria-pressed": String(this.flaggedOnly),
        "aria-label":
          "Notes where the AI wasn't sure enough (Needs review)",
      },
    });
    flaggedBtn.addEventListener("click", () => {
      this.flaggedOnly = !this.flaggedOnly;
      this.page = 0;
      this.render();
    });

    if (this.valueFilter) {
      const vf = this.valueFilter;
      const pillBtn = filterBar.createEl("button", {
        cls: "decisions-value-filter-pill",
        attr: {
          type: "button",
          "aria-label": `Clear value filter ${vf.field} = ${vf.valueLabel}`,
          title: "Click to clear this value filter",
        },
      });
      pillBtn.createSpan({
        cls: "decisions-value-filter-pill-label",
        text: `${vf.field} = ${vf.valueLabel} (${filtered.length})`,
      });
      pillBtn.createSpan({
        cls: "decisions-value-filter-pill-sort",
        text: "· lowest confidence first",
      });
      pillBtn.createSpan({
        cls: "decisions-value-filter-pill-close",
        text: "×",
      });
      pillBtn.addEventListener("click", () => {
        this.valueFilter = null;
        this.page = 0;
        this.render();
      });
    }

    const listEl = fileColumnEl.createDiv({ cls: "decisions-file-list" });
    this.listEl = listEl;
    if (pageItems.length === 0) {
      const hasOtherFilter =
        this.changedOnly || this.aboveThresholdOnly || this.flaggedOnly;
      const emptyWrap = listEl.createDiv({ cls: "decisions-empty-filter-state" });
      emptyWrap.createDiv({
        cls: "decisions-preview-meta",
        text: this.valueFilter
          ? hasOtherFilter
            ? `No notes match ${this.valueFilter.field} = ${this.valueFilter.valueLabel} with the other active filters.`
            : `No notes currently match ${this.valueFilter.field} = ${this.valueFilter.valueLabel}.`
          : "No notes match the current filter.",
      });
      if (this.valueFilter) {
        const btnRow = emptyWrap.createDiv({ cls: "decisions-filter-group" });
        const clearBtn = btnRow.createEl("button", {
          text: "Clear value filter",
          attr: { type: "button" },
        });
        clearBtn.addEventListener("click", () => {
          this.valueFilter = null;
          this.page = 0;
          this.render();
        });
        if (hasOtherFilter) {
          const resetAllBtn = btnRow.createEl("button", {
            text: "Reset all filters",
            attr: { type: "button" },
          });
          resetAllBtn.addEventListener("click", () => {
            this.changedOnly = false;
            this.aboveThresholdOnly = false;
            this.flaggedOnly = false;
            this.valueFilter = null;
            this.page = 0;
            this.render();
          });
        }
      }
    } else {
      for (const item of pageItems) {
        this.renderFileRow(listEl, item);
      }
    }

    if (totalPages > 1) {
      const pager = fileColumnEl.createDiv({ cls: "decisions-pagination" });
      const prevBtn = pager.createEl("button", { text: "Previous" });
      prevBtn.disabled = this.page === 0;
      prevBtn.addEventListener("click", () => {
        this.page -= 1;
        this.render();
      });

      pager.createSpan({
        cls: "decisions-preview-meta",
        text: `Page ${this.page + 1} of ${totalPages} (${filtered.length} notes)`,
      });

      const nextBtn = pager.createEl("button", { text: "Next" });
      nextBtn.disabled = this.page >= totalPages - 1;
      nextBtn.addEventListener("click", () => {
        this.page += 1;
        this.render();
      });
    }

    const overwriteCount = this.countSelectedOverwrites();
    if (overwriteCount > 0) {
      contentEl.createDiv({
        cls: "decisions-warning-box",
        text: `This will replace ${overwriteCount} existing property ${overwriteCount === 1 ? "value" : "values"}.`,
      });
    }

    // Footer actions (colocated Save threshold changes checkbox beside Approve & Apply)
    const footer = contentEl.createDiv({
      cls: "decisions-preview-footer decisions-footer-split",
    });

    const exportBtn = footer.createEl("button", { text: "Export report (.md)" });
    exportBtn.disabled = this.result.items.length === 0;
    exportBtn.addEventListener("click", async () => {
      try {
        const name = `Decisions Dry Run ${formatTimestampForFilename(new Date())}.md`;
        const adjustedItems = this.result.items.map((item) => this.getAdjustedItem(item));
        const adjustedStats = summarizeBulkDryRun(adjustedItems);
        const markdown = renderBulkDryRunMarkdownReport(adjustedItems, adjustedStats, {
          remainingAfterCap: this.result.remainingAfterCap,
        });
        await this.app.vault.create(name, markdown);
        await this.app.workspace.openLinkText(name, "", true);
        new Notice(`Saved dry-run report to "${name}".`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        new Notice(`Failed to export report: ${message}`);
      }
    });

    const footerRight = footer.createDiv({ cls: "decisions-footer-right" });
    const modifiedThresholdChanges = this.getAllModifiedThresholdChanges();
    const modifiedTriageChanges = this.getAllModifiedTriageModeChanges();
    const allModifiedLabels = [
      ...modifiedThresholdChanges.map((c) => c.label),
      ...modifiedTriageChanges.map((c) => c.label),
    ];
    if (allModifiedLabels.length > 0) {
      const saveCbLabel = footerRight.createEl("label", {
        cls: "decisions-threshold-save-cb",
        attr: {
          "aria-label": `Will update: ${allModifiedLabels.join(", ")}`,
        },
      });
      const saveCb = saveCbLabel.createEl("input", { type: "checkbox" });
      saveCb.checked = this.saveThresholdsOnApprove;
      saveCb.addEventListener("change", () => {
        this.saveThresholdsOnApprove = saveCb.checked;
      });
      saveCbLabel.createSpan({
        text:
          modifiedTriageChanges.length > 0
            ? "Save rule changes to ruleset"
            : "Save threshold changes to ruleset",
      });
    }

    const footerBtns = footerRight.createDiv({ cls: "decisions-footer-buttons" });
    const cancelBtn = footerBtns.createEl("button", { text: "Cancel" });
    cancelBtn.addEventListener("click", () => this.close());

    const persistThresholdsIfChecked = async (): Promise<number> => {
      if (!this.saveThresholdsOnApprove) return 0;
      const pendingThresholds = this.getAllModifiedThresholdChanges();
      const pendingTriage = this.getAllModifiedTriageModeChanges();
      let savedCount = 0;
      for (const change of pendingThresholds) {
        const ok = await this.saveThresholdChange(
          change.rulesetId,
          change.nextValue,
          change.overrideKind,
          change.overrideKey,
          change.field
        );
        if (ok) savedCount += 1;
      }
      for (const change of pendingTriage) {
        const ok = await this.saveTriageModeChange(
          change.rulesetId,
          change.nextMode,
          change.overrideKind,
          change.overrideKey,
          change.fieldName
        );
        if (ok) savedCount += 1;
      }
      return savedCount;
    };

    const runSampleOnlyApply = async (btn: HTMLButtonElement): Promise<void> => {
      const approved = this.result.items
        .filter((item) => this.selectedPaths.has(item.path))
        .map((item) => this.getAdjustedItem(item));
      if (approved.length === 0) return;

      const idleText = btn.getText();
      btn.disabled = true;
      btn.setText(`Applying 0/${approved.length}…`);
      try {
        const summary = await this.runner.applyApprovedItems(
          approved,
          (done, total) => {
            btn.setText(`Applying ${done}/${total}…`);
          }
        );
        const parts = [`Applied ${summary.applied} note(s)`];
        if (summary.skippedStale.length > 0) {
          parts.push(`skipped ${summary.skippedStale.length} edited since preview`);
        }
        if (summary.errors.length > 0) {
          parts.push(`${summary.errors.length} error(s)`);
        }
        const savedCount = await persistThresholdsIfChecked();
        if (savedCount > 0) {
          parts.push(`saved ${savedCount} rule change(s)`);
        }
        new Notice(`Decisions: ${parts.join(", ")}.`, 7000);
        const appliedOverrides = new Map<string, Record<string, unknown>>();
        const staleSet = new Set(summary.skippedStale);
        const errSet = new Set(summary.errors.map((e) => e.path));
        for (const item of approved) {
          if (staleSet.has(item.path) || errSet.has(item.path)) continue;
          const merged: Record<string, unknown> = { ...item.frontmatterSnapshot };
          for (const plan of item.plans) {
            for (const [k, v] of Object.entries(plan.fieldPatches)) {
              merged[k] = v;
            }
            if (plan.nextDecisionsState !== undefined) {
              merged.decisions_state = plan.nextDecisionsState;
            }
          }
          appliedOverrides.set(item.path, merged);
        }
        const handoff =
          summary.applied > 0 && this.onContinueToRuleset
            ? resolveHandoffTarget(
                this.runner,
                this.config,
                this.runOptions,
                appliedOverrides
              )
            : null;
        this.close();
        this.onRulesetUpdated?.();
        if (handoff && this.onContinueToRuleset) {
          new BackfillHandoffModal(
            this.app,
            this.runOptions.rulesetId,
            summary.applied,
            handoff.rulesetId,
            handoff.readyCount,
            this.onContinueToRuleset
          ).open();
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        new Notice(`Bulk apply failed: ${message}`);
        btn.disabled = false;
        btn.setText(idleText);
      }
    };

    if (this.result.remainingAfterCap > 0) {
      const sampleBtn = footerBtns.createEl("button", {
        text: `Apply preview (${this.selectedPaths.size})`,
      });
      sampleBtn.disabled = this.selectedPaths.size === 0;
      sampleBtn.addEventListener("click", async () => {
        await runSampleOnlyApply(sampleBtn);
      });

      const remainingLabel =
        this.selectedPaths.size > 0
          ? `Apply preview + ${this.result.remainingAfterCap} remaining`
          : `Apply ${this.result.remainingAfterCap} remaining`;
      const applyAllBtn = footerBtns.createEl("button", {
        text: remainingLabel,
        cls: "mod-cta",
      });
      applyAllBtn.addEventListener("click", async () => {
        applyAllBtn.disabled = true;
        sampleBtn.disabled = true;
        const savedCount = await persistThresholdsIfChecked();
        if (savedCount > 0) {
          new Notice(`Decisions: saved ${savedCount} rule change(s).`);
        }
        const approved = this.result.items
          .filter((item) => this.selectedPaths.has(item.path))
          .map((item) => this.getAdjustedItem(item));
        const excludePaths = new Set(this.result.items.map((item) => item.path));
        const thresholdOverrides = new Map(this.thresholdOverrides);
        const fieldThresholdOverrides = new Map(this.fieldThresholdOverrides);
        const rulesetTriageModeOverrides = new Map(this.triageModeOverrides);
        const fieldTriageModeOverrides = new Map(this.fieldTriageModeOverrides);
        const nextRunOptions: BulkRunOptions = {
          ...this.runOptions,
          triageMode: this.triageMode,
          skipDryRun: false,
        };
        this.close();
        new BulkApplyProgressModal(
          this.app,
          this.runner,
          this.config,
          {
            approvedSampleItems: approved,
            runOptions: nextRunOptions,
            excludePaths,
            thresholdOverrides,
            fieldThresholdOverrides,
            rulesetTriageModeOverrides,
            fieldTriageModeOverrides,
            remainingEstimate: this.result.remainingAfterCap,
          },
          () => {
            this.onRulesetUpdated?.();
          },
          this.onContinueToRuleset
        ).open();
      });
    } else {
      const applyBtn = footerBtns.createEl("button", {
        text: `Apply (${this.selectedPaths.size} selected)`,
        cls: "mod-cta",
      });
      applyBtn.disabled = this.selectedPaths.size === 0;
      applyBtn.addEventListener("click", async () => {
        await runSampleOnlyApply(applyBtn);
      });
    }
  }

  private jumpToNote(path: string): void {
    const adjustedMap = new Map(
      this.result.items.map((item) => [item.path, this.getAdjustedItem(item)])
    );
    let filtered = this.getFilteredItems(adjustedMap);
    if (!filtered.some((i) => i.path === path)) {
      this.changedOnly = false;
      this.aboveThresholdOnly = false;
      this.flaggedOnly = false;
      this.valueFilter = null;
      filtered = this.getFilteredItems(adjustedMap);
    }
    const idx = filtered.findIndex((i) => i.path === path);
    if (idx >= 0) {
      this.page = Math.floor(idx / PAGE_SIZE);
    }
    this.activePath = path;
    this.render();

    const listEl = this.listEl;
    const rowEl = this.rowEls.get(path);
    if (listEl && rowEl) {
      rowEl.scrollIntoView({ block: "nearest" });
      rowEl.removeClass("is-flash");
      void rowEl.offsetWidth;
      rowEl.addClass("is-flash");
      window.setTimeout(() => {
        rowEl.removeClass("is-flash");
      }, 900);
    }

    const paneEl = this.previewPaneEl;
    if (paneEl) {
      paneEl.scrollIntoView({ behavior: "smooth", block: "start" });
      paneEl.removeClass("is-flash");
      // Force reflow so rapid dot clicks replay the highlight pulse
      void paneEl.offsetWidth;
      paneEl.addClass("is-flash");
      window.setTimeout(() => {
        paneEl.removeClass("is-flash");
      }, 900);
    }
  }

  private renderStep1ConfidenceSection(
    container: HTMLElement,
    adjustedItems: DryRunFileItem[],
    overviewByKey: Map<string, BulkFieldOverview>
  ): void {
    const fieldEntries = Array.from(this.savedFieldThresholds.entries());
    const rulesetIds = Array.from(this.savedThresholds.keys());
    const multiRuleset = rulesetIds.length > 1;
    const rulesetsWithInherited = rulesetIds.filter((rsId) =>
      fieldEntries.some(
        ([, info]) =>
          info.rulesetId === rsId && !info.hasCustomThreshold
      )
    );

    if (!this.selectedThresholdTarget) {
      if (fieldEntries.length > 0) {
        this.selectedThresholdTarget = `field::${fieldEntries[0][0]}`;
      } else if (rulesetsWithInherited.length > 0) {
        this.selectedThresholdTarget = `ruleset::${rulesetsWithInherited[0]}`;
      } else {
        return;
      }
    }

    const isFieldTarget = this.selectedThresholdTarget.startsWith("field::");
    const targetFieldKey = isFieldTarget ? this.selectedThresholdTarget.slice(7) : "";
    const targetRulesetId = isFieldTarget
      ? this.savedFieldThresholds.get(targetFieldKey)?.rulesetId ?? ""
      : this.selectedThresholdTarget.slice(9);
    const fieldInfo = isFieldTarget
      ? this.savedFieldThresholds.get(targetFieldKey)
      : undefined;

    const savedVal = fieldInfo
      ? fieldInfo.value
      : this.savedThresholds.get(targetRulesetId) ?? 0.85;
    const currentVal = fieldInfo
      ? this.getEffectiveFieldThreshold(targetFieldKey)
      : this.thresholdOverrides.get(targetRulesetId) ?? savedVal;
    const savedPct = Math.round(savedVal * 100);
    const currentPct = Math.round(currentVal * 100);
    const isModified = currentPct !== savedPct;
    const activeTriageMode = fieldInfo
      ? this.getEffectiveFieldTriageMode(targetFieldKey)
      : this.getEffectiveRulesetTriageMode(targetRulesetId);
    const isTriageModified = fieldInfo
      ? this.isFieldTriageModeModified(targetFieldKey)
      : this.isRulesetTriageModeModified(targetRulesetId);
    const rulesetDefaultTriageMode =
      this.getEffectiveRulesetTriageMode(targetRulesetId);

    const minPct = 50;
    const maxPct = 99;
    const spanMin = 50;
    const spanMax = 100;
    const bucketSize = 5;

    interface EligiblePoint {
      path: string;
      shortName: string;
      valueStr: string;
      rawConf: number;
      isPromotedGuess: boolean;
    }

    const eligiblePoints: EligiblePoint[] = [];
    let alreadyFilledCount = 0;

    for (const item of adjustedItems) {
      const shortName = item.path.split("/").pop() ?? item.path;
      for (const plan of item.plans) {
        if (plan.rulesetId !== targetRulesetId) continue;
        for (const ev of plan.fieldEvaluations) {
          if (ev.status === "missing_answer") continue;
          const matchesTarget = fieldInfo
            ? ev.field === fieldInfo.field
            : !ev.hasCustomThreshold;
          if (!matchesTarget) continue;
          if (ev.status === "skip_existing") {
            alreadyFilledCount += 1;
            continue;
          }
          const valueStr = String(ev.proposedValue ?? "");
          eligiblePoints.push({
            path: item.path,
            shortName,
            valueStr,
            rawConf: ev.probabilityOrConfidence,
            isPromotedGuess: ev.appliedBestGuess === true,
          });
        }
      }
    }

    const distinctValues = sortFieldValueLabels(
      eligiblePoints.map((pt) => pt.valueStr).filter((v) => v !== "")
    );
    const colorValues =
      distinctValues.length > 0 ? distinctValues : ["true", "false"];

    const useDotView =
      Boolean(fieldInfo) &&
      eligiblePoints.length > 0 &&
      eligiblePoints.length <= DOT_VIEW_MAX_NOTES &&
      distinctValues.length > 0 &&
      distinctValues.length <= DOT_VIEW_MAX_LANES;

    const section = container.createDiv({
      cls: "decisions-preview-section decisions-step-section",
    });

    // Step 1 Header: step badge + target switcher pills + interaction hint
    const headerRow = section.createDiv({ cls: "decisions-step-header" });
    const leftGroup = headerRow.createDiv({ cls: "decisions-step-title-group" });
    leftGroup.createSpan({
      cls: "decisions-step-badge",
      text: "1 · AI confidence",
    });

    const pillsWrap = leftGroup.createDiv({ cls: "decisions-target-pills" });
    for (const [fieldKey, info] of fieldEntries) {
      const ov = overviewByKey.get(fieldKey);
      const isSelected = this.selectedThresholdTarget === `field::${fieldKey}`;
      const isMod =
        this.isFieldThresholdModified(fieldKey) ||
        this.isFieldTriageModeModified(fieldKey);
      const hasCustomFallback = this.isFieldTriageModeCustom(fieldKey);
      const prefix = multiRuleset ? `${info.rulesetId} · ` : "";
      const countText = ov ? ` · ${ov.writtenCount}/${ov.eligibleCount}` : "";
      const fallbackTag = hasCustomFallback
        ? ` · ${getTriageModeChipLabel(this.getEffectiveFieldTriageMode(fieldKey))}`
        : "";
      const pill = pillsWrap.createEl("button", {
        cls: `decisions-target-pill${isSelected ? " is-selected" : isMod ? " is-modified" : ""}`,
        text: `${prefix}${info.field}${countText}${fallbackTag}${isMod ? " •" : ""}`,
        attr: {
          type: "button",
          "aria-label": `Tune confidence threshold and fallback for ${info.field}`,
        },
      });
      pill.addEventListener("click", () => {
        this.selectedThresholdTarget = `field::${fieldKey}`;
        this.render();
      });
    }

    for (const rsId of rulesetsWithInherited) {
      const isSelected = this.selectedThresholdTarget === `ruleset::${rsId}`;
      const rsOverride = this.thresholdOverrides.get(rsId);
      const rsSaved = this.savedThresholds.get(rsId) ?? 0.85;
      const isMod =
        (rsOverride !== undefined &&
          Math.round(rsOverride * 100) !== Math.round(rsSaved * 100)) ||
        this.isRulesetTriageModeModified(rsId);
      const label = multiRuleset ? `${rsId} default` : "Ruleset default";
      const pill = pillsWrap.createEl("button", {
        cls: `decisions-target-pill${isSelected ? " is-selected" : isMod ? " is-modified" : ""}`,
        text: `${label}${isMod ? " •" : ""}`,
        attr: {
          type: "button",
          "aria-label": `Tune default confidence threshold and fallback for ${rsId}`,
        },
      });
      pill.addEventListener("click", () => {
        this.selectedThresholdTarget = `ruleset::${rsId}`;
        this.render();
      });
    }

    headerRow.createSpan({
      cls: "decisions-preview-meta decisions-step-hint",
      text: useDotView
        ? "Click any dot to read · drag to move cutoff"
        : `Showing grouped bars for ${eligiblePoints.length} ${eligiblePoints.length === 1 ? "check" : "checks"} (dots shown for ≤${DOT_VIEW_MAX_NOTES} notes)`,
    });

    // 1-line plain-English scope hint
    const savedDefaultPct = Math.round(
      (this.savedThresholds.get(targetRulesetId) ?? 0.85) * 100
    );
    let scopeText = "";
    if (fieldInfo) {
      const fallbackPhrase = this.isFieldTriageModeCustom(targetFieldKey)
        ? `Custom setting for ${fieldInfo.field} only (${getTriageModeShortLabel(activeTriageMode)}).`
        : `Uses the rule's default low-confidence setting (${getTriageModeShortLabel(rulesetDefaultTriageMode)}).`;
      if (fieldInfo.hasCustomThreshold) {
        scopeText = `Custom cutoff for ${fieldInfo.field} only — overrides the ${savedDefaultPct}% rule default. ${fallbackPhrase}`;
      } else {
        scopeText = `Uses the ${savedDefaultPct}% rule default cutoff. ${fallbackPhrase}`;
      }
    } else {
      const inheritedNames = fieldEntries
        .filter(
          ([fieldKey, info]) =>
            info.rulesetId === targetRulesetId &&
            !this.isFieldTriageModeCustom(fieldKey)
        )
        .map(([, info]) => info.field);
      const customNames = fieldEntries
        .filter(
          ([fieldKey, info]) =>
            info.rulesetId === targetRulesetId &&
            this.isFieldTriageModeCustom(fieldKey)
        )
        .map(([, info]) => info.field);
      scopeText =
        inheritedNames.length > 0
          ? `Default cutoff and low-confidence setting for properties without custom rules (${inheritedNames.join(", ")}).`
          : "All properties currently have custom settings.";
      if (customNames.length > 0) {
        scopeText += ` Custom settings (${customNames.join(", ")}) stay separate.`;
      }
    }
    const targetDesc = fieldInfo
      ? this.config.rulesets[targetRulesetId]?.fields?.[fieldInfo.field]?.description
      : this.config.rulesets[targetRulesetId]?.description;
    const scopeHintEl = section.createDiv({ cls: "decisions-scope-hint" });
    scopeHintEl.createSpan({ text: scopeText });
    renderDescriptionHint(scopeHintEl, targetDesc);

    // Plot card
    const histCard = section.createDiv({ cls: "decisions-hist-card" });
    const legendRow = histCard.createDiv({ cls: "decisions-hist-header" });
    const titleSpan = legendRow.createEl("strong", {
      text: useDotView
        ? `Each dot is one eligible note (${eligiblePoints.length}${alreadyFilledCount > 0 ? ` · ${alreadyFilledCount} already filled` : ""})`
        : fieldInfo
          ? `Grouped confidence bars — ${fieldInfo.field}`
          : `Grouped confidence bars — ${targetRulesetId} default`,
    });
    titleSpan.addClass("decisions-hist-title");

    if (fieldInfo) {
      const legendWrap = legendRow.createDiv({ cls: "decisions-val-legend" });
      for (const val of colorValues) {
        const chip = legendWrap.createSpan({ cls: "decisions-val-legend-item" });
        const swatch = chip.createSpan({ cls: "decisions-val-swatch" });
        swatch.style.background = getValueColorVar(val, colorValues);
        chip.createSpan({ text: val });
      }
    } else if (alreadyFilledCount > 0) {
      legendRow.createSpan({
        cls: "decisions-preview-meta",
        text: `${alreadyFilledCount} already filled (preserved)`,
      });
    }

    const leftCutoffLabel =
      activeTriageMode === "write_flags"
        ? "← Flagged for review"
        : activeTriageMode === "apply_best_guess"
          ? "← Best guess written"
          : "← Left blank";
    const rightCutoffLabel = "Will be written →";

    const cutPosFor = (pctVal: number): number =>
      Math.min(99, Math.max(0, ((pctVal - spanMin) / (spanMax - spanMin)) * 100));
    const savedPos = cutPosFor(savedPct);

    const makeSpatialHeader = (parent: HTMLElement): ((pctVal: number) => void) => {
      const spatial = parent.createDiv({ cls: "decisions-spatial-header" });
      const leftEl = spatial.createSpan({
        cls: "decisions-spatial-left",
        text: leftCutoffLabel,
      });
      const rightEl = spatial.createSpan({
        cls: "decisions-spatial-right",
        text: rightCutoffLabel,
      });
      const update = (pctVal: number): void => {
        const pos = cutPosFor(pctVal);
        leftEl.style.display = pos >= 16 ? "" : "none";
        rightEl.style.display = pos <= 82 ? "" : "none";
      };
      update(currentPct);
      return update;
    };

    const commitPct = (nextPct: number): void => {
      if (fieldInfo) {
        const base = !fieldInfo.hasCustomThreshold
          ? this.thresholdOverrides.get(fieldInfo.rulesetId) ?? fieldInfo.value
          : fieldInfo.value;
        if (nextPct === Math.round(base * 100)) {
          this.fieldThresholdOverrides.delete(targetFieldKey);
        } else {
          this.fieldThresholdOverrides.set(targetFieldKey, nextPct / 100);
        }
      } else {
        if (nextPct === savedPct) {
          this.thresholdOverrides.delete(targetRulesetId);
        } else {
          this.thresholdOverrides.set(targetRulesetId, nextPct / 100);
        }
      }
      this.page = 0;
      this.render();
    };

    const shadeKindCls =
      activeTriageMode === "write_flags"
        ? " is-triage"
        : activeTriageMode === "apply_best_guess"
          ? " is-guess"
          : "";

    const bindPlotDragAndKeys = (
      plotEl: HTMLElement,
      onPreview: (pctVal: number) => void,
      dotClickTarget?: { path: string; startX: number; startY: number }
    ): void => {
      const pctFromClientX = (clientX: number): number => {
        const rect = plotEl.getBoundingClientRect();
        if (rect.width <= 0) return currentPct;
        const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
        const raw = spanMin + ratio * (spanMax - spanMin);
        return Math.min(maxPct, Math.max(minPct, Math.round(raw)));
      };

      let dragging = false;
      let lastDragPct = currentPct;

      const startDrag = (evt: PointerEvent): void => {
        dragging = true;
        plotEl.addClass("is-dragging");
        if (plotEl.setPointerCapture) {
          try {
            plotEl.setPointerCapture(evt.pointerId);
          } catch {
            // ignore synthetic pointer events
          }
        }
        lastDragPct = pctFromClientX(evt.clientX);
        onPreview(lastDragPct);
      };

      plotEl.addEventListener("pointerdown", (evt) => {
        if (dotClickTarget) return;
        startDrag(evt);
      });
      plotEl.addEventListener("pointermove", (evt) => {
        if (!dragging) return;
        lastDragPct = pctFromClientX(evt.clientX);
        onPreview(lastDragPct);
      });
      const finishDrag = (evt: PointerEvent): void => {
        if (!dragging) return;
        dragging = false;
        plotEl.removeClass("is-dragging");
        if (plotEl.releasePointerCapture && plotEl.hasPointerCapture?.(evt.pointerId)) {
          plotEl.releasePointerCapture(evt.pointerId);
        }
        commitPct(lastDragPct);
      };
      plotEl.addEventListener("pointerup", finishDrag);
      plotEl.addEventListener("pointercancel", finishDrag);
      plotEl.addEventListener("keydown", (evt) => {
        if (evt.key === "ArrowLeft" || evt.key === "ArrowDown") {
          evt.preventDefault();
          commitPct(Math.max(minPct, currentPct - 1));
        } else if (evt.key === "ArrowRight" || evt.key === "ArrowUp") {
          evt.preventDefault();
          commitPct(Math.min(maxPct, currentPct + 1));
        }
      });
    };

    const deltaElRef: { el: HTMLElement | null } = { el: null };
    const updateDeltaText = (pctVal: number): void => {
      const containerEl = deltaElRef.el;
      if (!containerEl) return;
      containerEl.empty();
      const thr = pctVal / 100;
      const savedThr = savedPct / 100;
      if (pctVal === savedPct) return;
      const verb =
        pctVal < savedPct
          ? `Lowering ${savedPct}% → ${pctVal}% adds:`
          : `Raising ${savedPct}% → ${pctVal}% drops:`;
      containerEl.createSpan({ cls: "decisions-delta-verb", text: verb });
      if (fieldInfo && colorValues.length <= 6) {
        for (const val of colorValues) {
          const nowC = eligiblePoints.filter(
            (p) => p.valueStr === val && p.rawConf >= thr
          ).length;
          const oldC = eligiblePoints.filter(
            (p) => p.valueStr === val && p.rawConf >= savedThr
          ).length;
          const d = nowC - oldC;
          const item = containerEl.createSpan({
            cls: `decisions-delta-item${d === 0 ? " is-zero" : ""}`,
          });
          const sw = item.createSpan({ cls: "decisions-val-swatch" });
          sw.style.background = getValueColorVar(val, colorValues);
          item.createSpan({ text: `${d > 0 ? "+" : ""}${d} ${val}` });
        }
      } else {
        const nowC = eligiblePoints.filter((p) => p.rawConf >= thr).length;
        const oldC = eligiblePoints.filter((p) => p.rawConf >= savedThr).length;
        const d = nowC - oldC;
        containerEl.createSpan({
          cls: "decisions-delta-item",
          text: `${d > 0 ? "+" : ""}${d} ${Math.abs(d) === 1 ? "check" : "checks"}`,
        });
      }
    };

    if (eligiblePoints.length === 0) {
      histCard.createDiv({
        cls: "decisions-preview-meta",
        text: "All notes already have a value for this property.",
      });
    } else if (useDotView) {
      const maxLabelChars = Math.max(0, ...distinctValues.map((v) => v.length));
      const swimLabelWidth = Math.min(
        180,
        Math.max(56, Math.round(maxLabelChars * 7.2 + 24))
      );
      histCard.style.setProperty("--decisions-swim-label-w", `${swimLabelWidth}px`);

      const spatialWrap = histCard.createDiv({ cls: "decisions-swim-spatial" });
      const updateSpatial = makeSpatialHeader(spatialWrap);

      const swimWrap = histCard.createDiv({ cls: "decisions-swim-wrap" });

      // Reverse numeric values so highest rating sits at the top; keep true above false
      const laneValues = distinctValues.every(
        (v) => v.trim() !== "" && Number.isFinite(Number(v))
      )
        ? [...distinctValues].reverse()
        : distinctValues;

      const dotRefs: Array<{
        btn: HTMLButtonElement;
        point: EligiblePoint;
        color: string;
      }> = [];
      const laneRatioRefs: Array<{
        el: HTMLElement;
        points: EligiblePoint[];
      }> = [];

      const applyDotVisual = (
        btn: HTMLButtonElement,
        point: EligiblePoint,
        color: string,
        pctVal: number
      ): void => {
        const meets = point.rawConf >= pctVal / 100;
        btn.removeClass(
          "is-above",
          "is-below-skip",
          "is-below-triage",
          "is-below-guess"
        );
        if (meets) {
          btn.addClass("is-above");
          btn.style.background = color;
          btn.style.borderColor = color;
        } else if (activeTriageMode === "write_flags") {
          btn.addClass("is-below-triage");
          btn.style.background = "var(--background-primary)";
          btn.style.borderColor = "var(--color-orange)";
        } else if (activeTriageMode === "apply_best_guess" || point.isPromotedGuess) {
          btn.addClass("is-below-guess");
          btn.style.background = `color-mix(in srgb, ${color} 42%, var(--background-primary))`;
          btn.style.borderColor = color;
        } else {
          btn.addClass("is-below-skip");
          btn.style.background = "var(--background-primary)";
          btn.style.borderColor = "var(--text-muted)";
        }
      };

      let previewFn: (pctVal: number) => void = () => {};

      for (const laneLabel of laneValues) {
        const color = getValueColorVar(laneLabel, colorValues);
        const lanePoints = eligiblePoints
          .filter((p) => p.valueStr === laneLabel)
          .sort((a, b) => a.rawConf - b.rawConf || a.path.localeCompare(b.path));

        const laneRow = swimWrap.createDiv({ cls: "decisions-swim-lane" });
        const labelEl = laneRow.createDiv({
          cls: "decisions-swim-label",
          attr: { title: laneLabel },
        });
        const swatch = labelEl.createSpan({ cls: "decisions-val-swatch" });
        swatch.style.background = color;
        labelEl.createSpan({
          cls: "decisions-swim-label-text",
          text: laneLabel,
        });

        const trackEl = laneRow.createDiv({ cls: "decisions-swim-track" });
        const placed: Array<{ x: number; yOff: number }> = [];
        const offsets = [0, -9, 9, -16, 16];

        for (const pt of lanePoints) {
          const x = Math.min(
            99,
            Math.max(1, ((pt.rawConf * 100 - spanMin) / (spanMax - spanMin)) * 100)
          );
          const neighbors = placed.filter((p) => Math.abs(p.x - x) < 3.6);
          const yOff = offsets[neighbors.length % offsets.length];
          placed.push({ x, yOff });

          const confDisplay = Math.round(pt.rawConf * 100);
          const dotBtn = trackEl.createEl("button", {
            cls: `decisions-swim-dot${pt.path === this.activePath ? " is-inspected" : ""}`,
            attr: {
              type: "button",
              "data-note-path": pt.path,
              "aria-label": `${pt.shortName}: ${pt.valueStr} (${confDisplay}%) — click to read note`,
              title: `${pt.shortName}: ${pt.valueStr} (${confDisplay}%) — click to read note`,
            },
          });
          dotBtn.style.left = `${x}%`;
          dotBtn.style.top = `calc(50% + ${yOff}px)`;
          applyDotVisual(dotBtn, pt, color, currentPct);
          dotRefs.push({ btn: dotBtn, point: pt, color });

          // Distinguish quick click (jump to note) from horizontal drag (move cutoff)
          dotBtn.addEventListener("pointerdown", (evt) => {
            evt.stopPropagation();
            const startX = evt.clientX;
            const startY = evt.clientY;
            let moved = false;
            let lastPct = currentPct;

            const onMove = (moveEvt: PointerEvent): void => {
              if (!moved && Math.hypot(moveEvt.clientX - startX, moveEvt.clientY - startY) < 4) {
                return;
              }
              moved = true;
              const rect = overlayEl.getBoundingClientRect();
              if (rect.width > 0) {
                const ratio = Math.min(1, Math.max(0, (moveEvt.clientX - rect.left) / rect.width));
                lastPct = Math.min(maxPct, Math.max(minPct, Math.round(spanMin + ratio * (spanMax - spanMin))));
                previewFn(lastPct);
              }
            };
            const onUp = (): void => {
              window.removeEventListener("pointermove", onMove);
              window.removeEventListener("pointerup", onUp);
              window.removeEventListener("pointercancel", onUp);
              if (moved) {
                commitPct(lastPct);
              } else {
                this.jumpToNote(pt.path);
              }
            };
            window.addEventListener("pointermove", onMove);
            window.addEventListener("pointerup", onUp);
            window.addEventListener("pointercancel", onUp);
          });
        }

        const ratioEl = laneRow.createSpan({ cls: "decisions-swim-ratio" });
        laneRatioRefs.push({ el: ratioEl, points: lanePoints });
      }

      const overlayEl = swimWrap.createDiv({
        cls: "decisions-swim-overlay",
        attr: {
          role: "slider",
          tabindex: "0",
          "aria-label": `Confidence cutoff line for ${fieldInfo?.field ?? targetRulesetId}`,
          "aria-valuemin": String(minPct),
          "aria-valuemax": String(maxPct),
          "aria-valuenow": String(currentPct),
        },
      });
      const shadeEl = overlayEl.createDiv({
        cls: `decisions-swim-shade${shadeKindCls}`,
      });
      const savedLine = overlayEl.createDiv({ cls: "decisions-hist-saved-line is-swim" });
      savedLine.style.left = `${savedPos}%`;
      if (isModified) {
        const savedTag = savedLine.createSpan({
          cls: "decisions-hist-saved-tag",
          text: `saved ${savedPct}%`,
        });
        if (savedPos > 74) {
          savedTag.style.right = "4px";
        } else {
          savedTag.style.left = "4px";
        }
      }
      const cutLine = overlayEl.createDiv({ cls: "decisions-hist-cutoff is-swim" });
      cutLine.createDiv({ cls: "decisions-hist-cutoff-line" });
      const cutTag = cutLine.createSpan({
        cls: "decisions-hist-cutoff-tag",
        text: `${currentPct}%`,
      });

      const updateSwimRatios = (pctVal: number): void => {
        const thr = pctVal / 100;
        for (const { el, points } of laneRatioRefs) {
          const active = points.filter(
            (p) =>
              p.rawConf >= thr ||
              activeTriageMode === "apply_best_guess" ||
              p.isPromotedGuess
          ).length;
          el.setText(`${active}/${points.length}`);
        }
      };

      previewFn = (pctVal: number): void => {
        const pos = cutPosFor(pctVal);
        cutLine.style.left = `${pos}%`;
        shadeEl.style.width = `${pos}%`;
        cutTag.setText(`${pctVal}%`);
        overlayEl.setAttr("aria-valuenow", String(pctVal));
        updateSpatial(pctVal);
        for (const { btn, point, color } of dotRefs) {
          applyDotVisual(btn, point, color, pctVal);
        }
        updateSwimRatios(pctVal);
        updateDeltaText(pctVal);
      };
      previewFn(currentPct);
      bindPlotDragAndKeys(overlayEl, previewFn);

      const axisEl = histCard.createDiv({ cls: "decisions-hist-axis is-swim" });
      const axisLabels = ["50%", "60%", "70%", "80%", "90%", "100%"];
      for (const lbl of axisLabels) {
        axisEl.createSpan({ text: lbl });
      }
      const axisCaption = histCard.createDiv({ cls: "decisions-hist-axis-caption is-swim" });
      axisCaption.createSpan({ text: "← Less confident" });
      axisCaption.createSpan({ text: "More confident →" });
    } else {
      // Grouped value-colored stacked-bar fallback (large batches >40 notes, >6 values, or Ruleset default)
      const updateSpatial = makeSpatialHeader(histCard);

      const buckets: Array<{ lo: number; hi: number; items: EligiblePoint[] }> = Array.from(
        { length: 10 },
        (_, idx) => ({
          lo: spanMin + idx * bucketSize,
          hi: idx === 9 ? spanMax : spanMin + (idx + 1) * bucketSize - 1,
          items: [],
        })
      );
      for (const pt of eligiblePoints) {
        const confPctRaw = pt.rawConf * 100;
        const idx = Math.min(
          9,
          Math.max(0, Math.floor((confPctRaw - spanMin) / bucketSize))
        );
        buckets[idx].items.push(pt);
      }

      const plotEl = histCard.createDiv({
        cls: "decisions-hist-plot",
        attr: {
          role: "slider",
          tabindex: "0",
          "aria-label": "Drag confidence threshold cutoff",
          "aria-valuemin": String(minPct),
          "aria-valuemax": String(maxPct),
          "aria-valuenow": String(currentPct),
        },
      });
      const shadeEl = plotEl.createDiv({
        cls: `decisions-swim-shade is-hist${shadeKindCls}`,
      });
      const barsEl = plotEl.createDiv({ cls: "decisions-hist-bars" });
      const maxBucket = Math.max(1, ...buckets.map((b) => b.items.length));

      const stackRefs: Array<{
        stackEl: HTMLElement;
        items: EligiblePoint[];
      }> = [];

      for (const bucket of buckets) {
        const count = bucket.items.length;
        const bucketEl = barsEl.createDiv({
          cls: "decisions-hist-bucket",
          attr: {
            "aria-label": `${bucket.lo}–${bucket.hi}%: ${count} ${count === 1 ? "check" : "checks"}`,
          },
        });
        if (count > 0) {
          bucketEl.createSpan({ cls: "decisions-hist-count", text: String(count) });
        }
        const stackEl = bucketEl.createDiv({ cls: "decisions-hist-bar-stack" });
        stackEl.style.height =
          count === 0 ? "0%" : `${Math.max(14, Math.round((count / maxBucket) * 100))}%`;
        stackRefs.push({ stackEl, items: bucket.items });
      }

      const paintBars = (pctVal: number): void => {
        const thr = pctVal / 100;
        for (const { stackEl, items } of stackRefs) {
          stackEl.empty();
          if (items.length === 0) continue;
          if (!fieldInfo) {
            const above = items.filter((p) => p.rawConf >= thr).length;
            const below = items.length - above;
            if (below > 0) {
              const seg = stackEl.createDiv({ cls: "decisions-hist-seg is-below" });
              seg.style.height = `${(below / items.length) * 100}%`;
              seg.style.background =
                activeTriageMode === "write_flags"
                  ? "var(--color-orange)"
                  : activeTriageMode === "apply_best_guess"
                    ? "var(--interactive-accent)"
                    : "var(--text-muted)";
            }
            if (above > 0) {
              const seg = stackEl.createDiv({ cls: "decisions-hist-seg" });
              seg.style.height = `${(above / items.length) * 100}%`;
              seg.style.background = "var(--color-green)";
            }
            continue;
          }
          for (const val of colorValues) {
            const group = items.filter((p) => p.valueStr === val);
            if (group.length === 0) continue;
            const color = getValueColorVar(val, colorValues);
            const above = group.filter((p) => p.rawConf >= thr).length;
            const below = group.length - above;
            if (below > 0) {
              const seg = stackEl.createDiv({ cls: "decisions-hist-seg is-below" });
              seg.style.height = `${(below / items.length) * 100}%`;
              seg.style.background = color;
              seg.style.opacity =
                activeTriageMode === "apply_best_guess" ? "0.62" : "0.3";
            }
            if (above > 0) {
              const seg = stackEl.createDiv({ cls: "decisions-hist-seg" });
              seg.style.height = `${(above / items.length) * 100}%`;
              seg.style.background = color;
            }
          }
        }
      };

      const savedLine = plotEl.createDiv({ cls: "decisions-hist-saved-line" });
      savedLine.style.left = `${savedPos}%`;
      if (isModified) {
        const savedTag = savedLine.createSpan({
          cls: "decisions-hist-saved-tag",
          text: `saved ${savedPct}%`,
        });
        if (savedPos > 74) {
          savedTag.style.right = "4px";
        } else {
          savedTag.style.left = "4px";
        }
      }

      const cutLine = plotEl.createDiv({ cls: "decisions-hist-cutoff" });
      cutLine.createDiv({ cls: "decisions-hist-cutoff-line" });
      const cutTag = cutLine.createSpan({
        cls: "decisions-hist-cutoff-tag",
        text: `${currentPct}%`,
      });

      const previewFn = (pctVal: number): void => {
        const pos = cutPosFor(pctVal);
        cutLine.style.left = `${pos}%`;
        shadeEl.style.width = `${pos}%`;
        cutTag.setText(`${pctVal}%`);
        plotEl.setAttr("aria-valuenow", String(pctVal));
        updateSpatial(pctVal);
        paintBars(pctVal);
        updateDeltaText(pctVal);
      };
      previewFn(currentPct);
      bindPlotDragAndKeys(plotEl, previewFn);

      const axisEl = histCard.createDiv({ cls: "decisions-hist-axis" });
      const axisLabels = ["50%", "60%", "70%", "80%", "90%", "100%"];
      for (const lbl of axisLabels) {
        axisEl.createSpan({ text: lbl });
      }
      const axisCaption = histCard.createDiv({ cls: "decisions-hist-axis-caption" });
      axisCaption.createSpan({ text: "← Less confident" });
      axisCaption.createSpan({ text: "More confident →" });
    }

    // Action row when threshold or fallback differs from saved: Reset · Delta/summary · Save to ruleset
    if (isModified || isTriageModified) {
      const actionRow = histCard.createDiv({ cls: "decisions-hist-actions" });
      const resetBtn = actionRow.createEl("button", {
        text: fieldInfo ? `Reset ${fieldInfo.field}` : "Reset default",
        cls: "decisions-btn-ghost",
        attr: { type: "button" },
      });
      resetBtn.addEventListener("click", () => {
        if (fieldInfo) {
          this.fieldThresholdOverrides.delete(targetFieldKey);
          this.fieldTriageModeOverrides.delete(targetFieldKey);
        } else {
          this.thresholdOverrides.delete(targetRulesetId);
          this.triageModeOverrides.delete(targetRulesetId);
        }
        this.page = 0;
        this.render();
      });

      const deltaWrap = actionRow.createDiv({ cls: "decisions-delta-summary" });
      deltaElRef.el = deltaWrap;
      if (isModified) {
        updateDeltaText(currentPct);
      } else if (fieldInfo) {
        const overrideVal = this.getFieldTriageOverrideValue(targetFieldKey);
        deltaWrap.createSpan({
          cls: "decisions-delta-verb",
          text:
            overrideVal === "inherit"
              ? `Resetting ${fieldInfo.field} fallback to ruleset default`
              : `Custom fallback for ${fieldInfo.field}: ${getTriageModeShortLabel(overrideVal)}`,
        });
      } else {
        deltaWrap.createSpan({
          cls: "decisions-delta-verb",
          text: `Default fallback: ${getTriageModeShortLabel(activeTriageMode)}`,
        });
      }

      const saveLabel =
        isModified && !isTriageModified
          ? `Save ${currentPct}% to ruleset`
          : "Save to ruleset";
      const saveBtn = actionRow.createEl("button", {
        text: saveLabel,
        cls: "mod-cta",
        attr: { type: "button" },
      });
      saveBtn.addEventListener("click", async () => {
        saveBtn.disabled = true;
        let ok = true;
        if (isModified) {
          ok =
            (await this.saveThresholdChange(
              targetRulesetId,
              currentPct / 100,
              fieldInfo ? "field" : "ruleset",
              fieldInfo ? targetFieldKey : targetRulesetId,
              fieldInfo
                ? {
                    name: fieldInfo.field,
                    key: "threshold",
                  }
                : undefined
            )) && ok;
        }
        if (isTriageModified) {
          const nextMode = fieldInfo
            ? this.fieldTriageModeOverrides.get(targetFieldKey) ?? null
            : this.triageModeOverrides.get(targetRulesetId) ?? null;
          ok =
            (await this.saveTriageModeChange(
              targetRulesetId,
              nextMode,
              fieldInfo ? "field" : "ruleset",
              fieldInfo ? targetFieldKey : targetRulesetId,
              fieldInfo ? fieldInfo.field : undefined
            )) && ok;
        }
        if (ok) {
          this.render();
        } else {
          saveBtn.disabled = false;
        }
      });
    }

    // Per-field or ruleset-default fallback row inside Step 1 directly below the chart
    const triageRow = section.createDiv({ cls: "decisions-triage-inline-row" });
    const triageLabelWrap = triageRow.createDiv({ cls: "decisions-triage-label-wrap" });
    const triageLabelEl = triageLabelWrap.createEl("label", {
      attr: { for: "decisions-bulk-triage-select" },
    });
    triageLabelEl.addClass("decisions-triage-label");
    if (fieldInfo) {
      triageLabelEl.appendText("When AI isn't confident on ");
      triageLabelEl.createEl("code", { text: fieldInfo.field });
      const overrideVal = this.getFieldTriageOverrideValue(targetFieldKey);
      triageLabelWrap.createSpan({
        cls: "decisions-preview-meta",
        text:
          overrideVal === "inherit"
            ? `Uses rule default: ${getTriageModeDesc(rulesetDefaultTriageMode)}`
            : `Custom for ${fieldInfo.field} only: ${getTriageModeDesc(overrideVal)}`,
      });
    } else {
      triageLabelEl.setText("Default when AI isn't confident");
      triageLabelWrap.createSpan({
        cls: "decisions-preview-meta",
        text: getTriageModeDesc(activeTriageMode),
      });
    }
    const triageSelect = triageRow.createEl("select", {
      cls: "dropdown decisions-triage-select",
      attr: { id: "decisions-bulk-triage-select" },
    });
    if (fieldInfo) {
      const currentOverride = this.getFieldTriageOverrideValue(targetFieldKey);
      const inheritOpt = triageSelect.createEl("option", {
        value: "inherit",
        text: `Use ruleset default (${getTriageModeShortLabel(rulesetDefaultTriageMode)})`,
      });
      if (currentOverride === "inherit") {
        inheritOpt.selected = true;
      }
      for (const optDef of TRIAGE_MODE_OPTIONS) {
        const opt = triageSelect.createEl("option", {
          value: optDef.value,
          text: optDef.shortLabel,
        });
        if (optDef.value === currentOverride) {
          opt.selected = true;
        }
      }
      triageSelect.addEventListener("change", () => {
        const selected = triageSelect.value;
        const saved = this.savedFieldTriageModes.get(targetFieldKey);
        if (selected === "inherit") {
          if (saved === undefined) {
            this.fieldTriageModeOverrides.delete(targetFieldKey);
          } else {
            this.fieldTriageModeOverrides.set(targetFieldKey, null);
          }
        } else {
          const nextMode = selected as TriageMode;
          if (saved === nextMode) {
            this.fieldTriageModeOverrides.delete(targetFieldKey);
          } else {
            this.fieldTriageModeOverrides.set(targetFieldKey, nextMode);
          }
        }
        this.page = 0;
        this.render();
      });
    } else {
      for (const optDef of TRIAGE_MODE_OPTIONS) {
        const opt = triageSelect.createEl("option", {
          value: optDef.value,
          text: optDef.shortLabel,
        });
        if (optDef.value === activeTriageMode) {
          opt.selected = true;
        }
      }
      triageSelect.addEventListener("change", () => {
        const nextMode = triageSelect.value as TriageMode;
        const saved = this.savedTriageModes.get(targetRulesetId) ?? this.triageMode;
        if (nextMode === saved) {
          this.triageModeOverrides.delete(targetRulesetId);
        } else {
          this.triageModeOverrides.set(targetRulesetId, nextMode);
        }
        this.page = 0;
        this.render();
      });
    }
  }

  private renderStep2OverviewSection(
    container: HTMLElement,
    overviews: BulkFieldOverview[]
  ): void {
    const multiRuleset = new Set(overviews.map((o) => o.rulesetId)).size > 1;
    const section = container.createDiv({
      cls: "decisions-preview-section decisions-proposed-box",
    });

    const header = section.createDiv({ cls: "decisions-step-header is-box-header" });
    const titleGroup = header.createDiv({ cls: "decisions-step-title-group" });
    titleGroup.createSpan({
      cls: "decisions-step-badge",
      text: "2 · Proposed values",
    });
    titleGroup.createSpan({
      cls: "decisions-preview-meta",
      text: "Click a row to tune its cutoff · click a value to filter Step 3",
    });
    header.createSpan({
      cls: "decisions-preview-meta",
      text: "All bars scaled 0–100%",
    });

    const colHead = section.createDiv({ cls: "decisions-overview-head" });
    colHead.createSpan({ text: "Property" });
    colHead.createSpan({ text: "Notes filled" });
    colHead.createSpan({ text: "Values chosen" });

    const body = section.createDiv({ cls: "decisions-overview-body" });
    for (const ov of overviews.slice(0, 12)) {
      const fieldKey = ov.key;
      const targetKey = `field::${fieldKey}`;
      const info = this.savedFieldThresholds.get(fieldKey);
      const isSelected =
        this.selectedThresholdTarget === targetKey ||
        (!ov.hasCustomThreshold &&
          this.selectedThresholdTarget === `ruleset::${ov.rulesetId}`);
      const isMod = this.isFieldThresholdModified(fieldKey);
      const effPct = Math.round(this.getEffectiveFieldThreshold(fieldKey) * 100);

      const row = body.createDiv({
        cls: `decisions-overview-row${isSelected ? " is-selected" : ""}`,
      });
      const activateRow = (): void => {
        if (this.savedFieldThresholds.has(fieldKey)) {
          this.selectedThresholdTarget = targetKey;
          this.render();
        }
      };
      row.addEventListener("click", activateRow);

      // Column 1: Property + min X% pill + effective fallback badge (valid sibling button)
      const propCol = row.createDiv({
        cls: "decisions-overview-col-prop",
        attr: {
          role: "button",
          tabindex: "0",
          "aria-label": `Select ${ov.field} to adjust its threshold in Step 1`,
        },
      });
      propCol.addEventListener("keydown", (evt) => {
        if (evt.key === "Enter" || evt.key === " ") {
          evt.preventDefault();
          evt.stopPropagation();
          activateRow();
        }
      });
      const propLeft = propCol.createDiv({ cls: "decisions-dist-card-title-group" });
      propLeft.createEl("code", {
        text: multiRuleset ? `${ov.rulesetId} · ${ov.field}` : ov.field,
      });
      renderDescriptionHint(propLeft, ov.description);
      if (info) {
        propLeft.createSpan({
          cls: `decisions-min-pill${isMod ? " is-modified" : isSelected ? " is-selected" : ""}`,
          text: `min ${effPct}%`,
        });
      }
      const rowTriageMode = this.getEffectiveFieldTriageMode(fieldKey);
      const rowHasCustomFallback = this.isFieldTriageModeCustom(fieldKey);
      propCol.createSpan({
        cls: rowHasCustomFallback
          ? `decisions-overview-fallback-badge ${getTriageModeBadgeClass(rowTriageMode)}`
          : "decisions-overview-fallback-badge is-inherited",
        text: rowHasCustomFallback
          ? getTriageModeChipLabel(rowTriageMode)
          : `default (${getTriageModeChipLabel(rowTriageMode)})`,
      });

      // Column 2: Notes filled (0–100% coverage bar)
      const covCol = row.createDiv({ cls: "decisions-overview-col-stack" });
      const covTrack = covCol.createDiv({ cls: "decisions-overview-cov-track" });
      const confidentPct =
        ov.eligibleCount > 0 ? (ov.confidentCount / ov.eligibleCount) * 100 : 0;
      const guessPct =
        ov.eligibleCount > 0 ? (ov.bestGuessCount / ov.eligibleCount) * 100 : 0;
      if (confidentPct > 0) {
        const covFill = covTrack.createDiv({ cls: "decisions-overview-cov-fill" });
        covFill.style.width = `${confidentPct}%`;
      }
      if (guessPct > 0) {
        const guessFill = covTrack.createDiv({ cls: "decisions-overview-cov-guess" });
        guessFill.style.width = `${guessPct}%`;
      }
      const covMeta = covCol.createDiv({ cls: "decisions-overview-meta" });
      const countSpan = covMeta.createSpan();
      countSpan.createEl("strong", { text: `${ov.writtenCount} of ${ov.eligibleCount}` });
      countSpan.appendText(` (${ov.coveragePct}%)`);

      const noteParts: string[] = [];
      if (ov.alreadyFilledCount > 0) {
        noteParts.push(`${ov.alreadyFilledCount} already filled`);
      }
      if (ov.bestGuessCount > 0) {
        noteParts.push(`${ov.bestGuessCount} best guess`);
      } else if (ov.belowCount > 0) {
        noteParts.push(
          rowTriageMode === "write_flags" && ov.flaggedCount > 0
            ? `${ov.flaggedCount} flagged`
            : `${ov.belowCount} skipped`
        );
      }
      if (noteParts.length > 0) {
        covMeta.createSpan({ text: noteParts.join(" · ") });
      }

      // Column 3: Values chosen (true 0–100% proportional segmented bar + breakdown)
      const mixCol = row.createDiv({ cls: "decisions-overview-col-stack" });
      const colorValues =
        ov.distinctProposedValues.length > 0
          ? ov.distinctProposedValues
          : ov.appliedEntries.map((e) => e.label);

      if (ov.appliedEntries.length === 0) {
        mixCol.createDiv({ cls: "decisions-overview-seg-empty" });
        mixCol.createDiv({
          cls: "decisions-overview-mix is-empty",
          text: `None written at min ${effPct}%`,
        });
      } else {
        const activeFilterInRow =
          this.valueFilter !== null &&
          this.valueFilter.rulesetId === ov.rulesetId &&
          this.valueFilter.field === ov.field
            ? this.valueFilter.valueLabel
            : null;

        const toggleValueFilter = (label: string, evt: Event): void => {
          evt.stopPropagation();
          if (
            this.valueFilter &&
            this.valueFilter.rulesetId === ov.rulesetId &&
            this.valueFilter.field === ov.field &&
            this.valueFilter.valueLabel === label
          ) {
            this.valueFilter = null;
          } else {
            this.valueFilter = {
              rulesetId: ov.rulesetId,
              field: ov.field,
              valueLabel: label,
            };
          }
          if (this.savedFieldThresholds.has(fieldKey)) {
            this.selectedThresholdTarget = targetKey;
          }
          this.page = 0;
          this.render();
        };

        const segTrack = mixCol.createDiv({ cls: "decisions-overview-seg-track" });
        for (const entry of ov.appliedEntries) {
          const isActiveVal = activeFilterInRow === entry.label;
          const isDimmedVal = activeFilterInRow !== null && !isActiveVal;
          const seg = segTrack.createDiv({
            cls: `decisions-overview-seg-fill is-clickable${isActiveVal ? " is-active-filter" : ""}${isDimmedVal ? " is-dimmed-filter" : ""}`,
            attr: {
              role: "button",
              tabindex: "0",
              "aria-pressed": String(isActiveVal),
              "aria-label": `${isActiveVal ? "Clear filter for" : "Filter Step 3 by"} ${ov.field} = ${entry.label}: ${entry.count} of ${ov.writtenCount} written (${entry.pct}%)`,
              title: `${entry.label}: ${entry.count} of ${ov.writtenCount} written (${entry.pct}%) — click to ${isActiveVal ? "clear filter" : "filter Step 3"}`,
            },
          });
          seg.style.width = `${entry.exactPct}%`;
          seg.style.background = getValueColorVar(entry.label, colorValues);
          seg.addEventListener("click", (evt) => toggleValueFilter(entry.label, evt));
          seg.addEventListener("keydown", (evt) => {
            if (evt.key === "Enter" || evt.key === " ") {
              evt.preventDefault();
              toggleValueFilter(entry.label, evt);
            }
          });
        }

        const mixRow = mixCol.createDiv({ cls: "decisions-overview-mix" });
        for (const entry of ov.appliedEntries.slice(0, 5)) {
          const isActiveVal = activeFilterInRow === entry.label;
          const isDimmedVal = activeFilterInRow !== null && !isActiveVal;
          const chip = mixRow.createEl("button", {
            cls: `decisions-overview-mix-item is-clickable${isActiveVal ? " is-active-filter" : ""}${isDimmedVal ? " is-dimmed-filter" : ""}`,
            attr: {
              type: "button",
              "aria-pressed": String(isActiveVal),
              "aria-label": `${isActiveVal ? "Clear filter for" : "Filter Step 3 by"} ${ov.field} = ${entry.label} (${entry.count} notes, ${entry.pct}%)`,
              title: isActiveVal
                ? "Click to clear value filter"
                : `Show notes where ${ov.field} = ${entry.label} (lowest confidence first)`,
            },
          });
          const sw = chip.createSpan({ cls: "decisions-val-swatch" });
          sw.style.background = getValueColorVar(entry.label, colorValues);
          chip.createSpan({
            cls: "decisions-overview-mix-val",
            text: entry.label,
          });
          chip.createSpan({
            cls: "decisions-overview-mix-pct",
            text: `(${entry.pct}%)`,
          });
          chip.addEventListener("click", (evt) => toggleValueFilter(entry.label, evt));
        }
        if (ov.appliedEntries.length > 5) {
          mixRow.createSpan({
            cls: "decisions-overview-mix-pct",
            text: `+${ov.appliedEntries.length - 5} more`,
          });
        }
      }
    }

    if (overviews.length > 12) {
      section.createDiv({
        cls: "decisions-preview-meta decisions-overview-overflow",
        text: `+ ${overviews.length - 12} more properties (export report for full list).`,
      });
    }
  }

  private selectActiveItem(item: DryRunFileItem): void {
    this.activePath = item.path;
    for (const [path, el] of this.rowEls.entries()) {
      el.toggleClass("is-active", path === item.path);
    }
    this.contentEl.querySelectorAll(".decisions-swim-dot").forEach((dot) => {
      dot.classList.toggle("is-inspected", dot.getAttribute("data-note-path") === item.path);
    });
    this.renderNotePreviewPane(item);
  }

  private renderNotePreviewPane(item: DryRunFileItem | null): void {
    const pane = this.previewPaneEl;
    if (!pane) return;
    pane.empty();

    if (!item) {
      pane.createDiv({
        cls: "decisions-preview-meta",
        text: "Select a note on the right to preview its changes and content.",
      });
      return;
    }

    const adjustedItem = this.getAdjustedItem(item);

    // Header + Open note button
    const header = pane.createDiv({ cls: "decisions-note-pane-header" });
    header.createEl("code", { text: item.path });
    const openBtn = header.createEl("button", {
      text: "Open note",
      attr: { type: "button" },
    });
    openBtn.addEventListener("click", () => {
      void this.app.workspace.openLinkText(item.path, "", true);
    });

    // AI breakdown (with inline "Use guess" checkboxes for uncertain fields)
    const regatedPlans = this.getReGatedPlans(item);
    const guessSet = this.getGuessSet(item.path);
    const evalPairs: Array<{
      rulesetId: string;
      regEv: FieldEvaluation;
      ev: FieldEvaluation;
    }> = [];
    for (let pIdx = 0; pIdx < adjustedItem.plans.length; pIdx += 1) {
      const regPlan = regatedPlans[pIdx];
      const adjPlan = adjustedItem.plans[pIdx];
      for (let eIdx = 0; eIdx < adjPlan.fieldEvaluations.length; eIdx += 1) {
        evalPairs.push({
          rulesetId: adjPlan.rulesetId,
          regEv: regPlan.fieldEvaluations[eIdx],
          ev: adjPlan.fieldEvaluations[eIdx],
        });
      }
    }
    if (evalPairs.length > 0) {
      const evalSection = pane.createDiv({ cls: "decisions-pane-section" });
      evalSection.createDiv({
        cls: "decisions-pane-section-title",
        text: "AI breakdown",
      });
      const evalList = evalSection.createDiv({ cls: "decisions-pane-eval-list" });
      for (const { rulesetId, regEv, ev } of evalPairs) {
        const fieldKey = makeOverwriteKey(rulesetId, regEv.field);
        const fieldInfo = this.savedFieldThresholds.get(fieldKey);
        const isMod = this.isFieldThresholdModified(fieldKey);
        const isInlineOpen = this.editingInlineFieldKey === fieldKey;

        const itemWrap = evalList.createDiv({ cls: "decisions-pane-eval-item" });
        const evalRow = itemWrap.createDiv({ cls: "decisions-pane-eval-row-inner" });
        evalRow.createEl("code", { text: ev.field });
        renderDescriptionHint(evalRow, ev.description);
        let valueText = formatFieldChangeLabel(ev);
        if (ev.status === "triage" && !ev.appliedBestGuess) {
          valueText = `${valueText} (not written)`;
        }

        const guessSelectable =
          this.getEffectiveFieldTriageMode(fieldKey) !== "apply_best_guess" &&
          isGuessSelectableEvaluation(regEv);
        if (guessSelectable) {
          const cbLabel = evalRow.createEl("label", {
            cls: "decisions-pane-guess-cb",
            attr: { "aria-label": "Use this AI guess for this note" },
          });
          const cb = cbLabel.createEl("input", { type: "checkbox" });
          cb.checked = guessSet.has(fieldKey);
          cb.addEventListener("change", () => {
            if (cb.checked) {
              guessSet.add(fieldKey);
              this.selectedPaths.add(item.path);
            } else {
              guessSet.delete(fieldKey);
            }
            this.render();
          });
          cbLabel.createSpan({ text: valueText });
        } else {
          evalRow.createSpan({ cls: "decisions-pane-eval-value", text: valueText });
        }

        evalRow.createSpan({
          cls: "decisions-pane-eval-conf",
          text: `${Math.round(ev.probabilityOrConfidence * 100)}%`,
        });

        if (fieldInfo) {
          const thrPct = Math.round(ev.thresholdUsed * 100);
          const pillTip = fieldInfo.hasCustomThreshold
            ? "Custom threshold — click to adjust"
            : "Using ruleset default — click to adjust or override";
          const minPill = evalRow.createEl("button", {
            cls: `decisions-min-pill${isMod ? " is-modified" : isInlineOpen ? " is-selected" : ""}`,
            text: `min ${thrPct}%`,
            attr: { type: "button", "aria-label": pillTip },
          });
          minPill.addEventListener("click", () => {
            this.editingInlineFieldKey = isInlineOpen ? null : fieldKey;
            this.selectedThresholdTarget = `field::${fieldKey}`;
            this.render();
          });
        }

        const badge = getPaneBadgeInfo(ev);
        evalRow.createSpan({
          cls: badge.cls,
          text: badge.label,
          attr: { "aria-label": badge.tooltip },
        });

        if (isInlineOpen && fieldInfo) {
          const minPct = 50;
          const maxPct = 99;
          const curPct = Math.round(this.getEffectiveFieldThreshold(fieldKey) * 100);
          const inlineBar = itemWrap.createDiv({ cls: "decisions-inline-threshold" });
          inlineBar.createSpan({
            cls: "decisions-preview-meta",
            text: `Min for ${ev.field}:`,
          });
          const slider = inlineBar.createEl("input", {
            type: "range",
            cls: "decisions-threshold-slider",
            attr: {
              min: String(minPct),
              max: String(maxPct),
              step: "1",
              value: String(Math.min(maxPct, Math.max(minPct, curPct))),
            },
          });
          const inlineReadout = inlineBar.createSpan({
            cls: "decisions-threshold-readout",
            text: `${curPct}%`,
          });
          slider.addEventListener("input", () => {
            inlineReadout.setText(`${slider.value}%`);
          });
          slider.addEventListener("change", () => {
            const nextPct = Number.parseInt(slider.value, 10);
            const base = !fieldInfo.hasCustomThreshold
              ? this.thresholdOverrides.get(rulesetId) ?? fieldInfo.value
              : fieldInfo.value;
            if (nextPct === Math.round(base * 100)) {
              this.fieldThresholdOverrides.delete(fieldKey);
            } else {
              this.fieldThresholdOverrides.set(fieldKey, nextPct / 100);
            }
            this.page = 0;
            this.render();
          });

          if (isMod) {
            const inlineActions = inlineBar.createDiv({
              cls: "decisions-inline-threshold-actions",
            });
            const resetBtn = inlineActions.createEl("button", {
              text: "Reset",
              cls: "decisions-btn-ghost",
              attr: { type: "button" },
            });
            resetBtn.addEventListener("click", () => {
              this.fieldThresholdOverrides.delete(fieldKey);
              this.page = 0;
              this.render();
            });
            const saveBtn = inlineActions.createEl("button", {
              text: `Save ${curPct}% to ruleset`,
              cls: "mod-cta",
              attr: { type: "button" },
            });
            saveBtn.addEventListener("click", async () => {
              saveBtn.disabled = true;
              const ok = await this.saveThresholdChange(
                rulesetId,
                curPct / 100,
                "field",
                fieldKey,
                {
                  name: fieldInfo.field,
                  key: "threshold",
                }
              );
              if (ok) {
                this.render();
              } else {
                saveBtn.disabled = false;
              }
            });
          }
        }
      }
    }

    // Live property diff
    const diffSection = pane.createDiv({ cls: "decisions-pane-section" });
    diffSection.createDiv({
      cls: "decisions-pane-section-title",
      text: "Proposed property changes",
    });
    const diffLines = buildFrontmatterDiff(
      item.frontmatterSnapshot,
      adjustedItem.plans
    );
    const block = diffSection.createDiv({ cls: "decisions-diff-block is-pane" });
    if (diffLines.length === 0) {
      block.createDiv({
        cls: "decisions-diff-line",
        text: "  (no property changes)",
      });
    } else {
      for (const dl of diffLines) {
        const prefix = dl.kind === "add" ? "+ " : dl.kind === "remove" ? "- " : "  ";
        const cls =
          dl.kind === "add"
            ? "decisions-diff-line is-add"
            : dl.kind === "remove"
              ? "decisions-diff-line is-remove"
              : "decisions-diff-line";
        block.createDiv({ cls, text: `${prefix}${dl.text}` });
      }
    }

    // Note body preview (what the AI read)
    const contentSection = pane.createDiv({
      cls: "decisions-pane-section is-note-content",
    });
    contentSection.createDiv({
      cls: "decisions-pane-section-title",
      text: "Note content (what the AI read)",
    });
    const bodyEl = contentSection.createEl("pre", { cls: "decisions-note-content" });
    const cached = this.contentCache.get(item.path);
    if (cached !== undefined) {
      bodyEl.setText(cached.length > 0 ? cached : "(empty note body)");
      return;
    }

    bodyEl.setText("Loading note content…");
    const targetPath = item.path;
    void this.app.vault
      .cachedRead(item.file)
      .then((raw) => {
        const stripped = stripFrontmatter(raw).trim();
        this.contentCache.set(targetPath, stripped);
        if (this.activePath === targetPath && this.previewPaneEl === pane) {
          bodyEl.setText(stripped.length > 0 ? stripped : "(empty note body)");
        }
      })
      .catch((err) => {
        if (this.activePath === targetPath && this.previewPaneEl === pane) {
          const msg = err instanceof Error ? err.message : String(err);
          bodyEl.setText(`Could not read note: ${msg}`);
        }
      });
  }

  private renderFileRow(container: HTMLElement, item: DryRunFileItem): void {
    const row = container.createDiv({
      cls: `decisions-file-row is-clickable${item.path === this.activePath ? " is-active" : ""}`,
    });
    this.rowEls.set(item.path, row);
    row.addEventListener("click", () => {
      this.selectActiveItem(item);
    });

    const header = row.createDiv({ cls: "decisions-file-row-header" });

    const checkbox = header.createEl("input", { type: "checkbox" });
    checkbox.checked = this.selectedPaths.has(item.path);
    checkbox.addEventListener("click", (evt) => evt.stopPropagation());
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) {
        this.selectedPaths.add(item.path);
      } else {
        this.selectedPaths.delete(item.path);
      }
      this.render();
    });

    header.createSpan({
      cls: "decisions-file-path",
      text: item.path,
    });

    const overwriteSet = this.getOverwriteSet(item.path);
    const adjustedItem = this.getAdjustedItem(item);
    let adjustedFieldWrites = 0;
    let hasTriageSuggestions = false;
    for (const p of adjustedItem.plans) {
      adjustedFieldWrites += Object.keys(p.fieldPatches).length;
      if (p.triageSuggestions.length > 0) hasTriageSuggestions = true;
    }

    const deltaParts: string[] = [];
    if (adjustedFieldWrites > 0) {
      deltaParts.push(`+${adjustedFieldWrites} propert${adjustedFieldWrites === 1 ? "y" : "ies"}`);
    }
    if (item.tagAddCount > 0) {
      deltaParts.push(`+${item.tagAddCount} tag${item.tagAddCount === 1 ? "" : "s"}`);
    }
    if (item.proposedOverwriteCount > 0 && this.result.existingMode === "respect_rules") {
      deltaParts.push(`${item.proposedOverwriteCount} different (kept)`);
    }
    let deltaTooltip: string | undefined;
    if (deltaParts.length === 0) {
      if (hasTriageSuggestions) {
        deltaParts.push("Review flag only");
        deltaTooltip = "Only adds a review flag with suggestions and marks this note as checked";
      } else {
        deltaParts.push("Mark checked only");
        deltaTooltip = "Marks this note as checked so it won't be re-checked unnecessarily";
      }
    }
    header.createSpan({
      cls: "decisions-preview-meta",
      text: deltaParts.join(", "),
      ...(deltaTooltip ? { attr: { "aria-label": deltaTooltip } } : {}),
    });

    if (this.hasActiveTriage(adjustedItem)) {
      header.createSpan({
        cls: "decisions-badge decisions-badge-triage",
        text: "Needs review",
        attr: {
          "aria-label":
            "One or more fields fell below your confidence threshold and will be logged in triage_suggestions",
        },
      });
    }

    // Inline per-field overwrite checkboxes (when in review_overwrites or overwrite_changed)
    if (this.result.existingMode !== "respect_rules") {
      const overwriteRows: Array<{
        rulesetId: string;
        ev: DryRunFileItem["plans"][number]["fieldEvaluations"][number];
      }> = [];
      for (const plan of item.plans) {
        for (const ev of plan.fieldEvaluations) {
          if (!isOverwriteEligibleEvaluation(ev, this.result.existingMode)) continue;
          if (this.aboveThresholdOnly && !ev.meetsThreshold) continue;
          overwriteRows.push({ rulesetId: plan.rulesetId, ev });
        }
      }

      if (overwriteRows.length > 0) {
        const overwriteList = row.createDiv({ cls: "decisions-overwrite-list" });
        overwriteList.addEventListener("click", (evt) => evt.stopPropagation());
        for (const { rulesetId, ev } of overwriteRows) {
          const key = makeOverwriteKey(rulesetId, ev.field);
          const label = overwriteList.createEl("label", {
            cls: "decisions-overwrite-label",
          });
          const fieldCb = label.createEl("input", { type: "checkbox" });
          fieldCb.checked = overwriteSet.has(key);
          fieldCb.addEventListener("change", () => {
            if (fieldCb.checked) {
              overwriteSet.add(key);
              this.selectedPaths.add(item.path);
            } else {
              overwriteSet.delete(key);
            }
            this.render();
          });
          label.createEl("code", { text: ev.field });
          renderDescriptionHint(label, ev.description);
          label.createSpan({
            text: `: ${formatFieldChangeLabel(ev, { overwriteSelectable: true })}`,
          });
          if (ev.detail) {
            label.createSpan({
              cls: "decisions-preview-meta",
              text: ` · ${ev.detail}`,
            });
          }
        }
      }
    }
  }

  onClose(): void {
    this.contentCache.clear();
    this.rowEls.clear();
    this.listEl = null;
    this.previewPaneEl = null;
    this.contentEl.empty();
  }
}
