import { Modal, Notice, setIcon, type App } from "obsidian";
import {
  applyOverwriteSelections,
  applyThresholdOverride,
  applyTriageMode,
  buildFrontmatterDiff,
  formatFieldChangeLabel,
  isGuessSelectableEvaluation,
  makeOverwriteKey,
} from "../core/diff";
import {
  isAsymmetricFlagClear,
  isOverwriteEligibleEvaluation,
  shouldPrecheckOverwrite,
} from "../core/evaluator";
import type {
  EvaluationPlan,
  FieldEvaluation,
  TriageMode,
} from "../core/types";
import { renderDescriptionHint } from "./description-tooltip";
import type { FileEvaluationResult } from "./runner";

function getBadgeInfo(ev: FieldEvaluation): {
  label: string;
  cls: string;
  tooltip: string;
} {
  if (ev.appliedBestGuess) {
    return {
      label: "Best guess",
      cls: "decisions-badge decisions-badge-guess",
      tooltip: "Below confidence threshold — top guess will be applied without review flags",
    };
  }
  if (ev.triageSkipped) {
    return {
      label: "Skipped",
      cls: "decisions-badge decisions-badge-skip",
      tooltip: "Below confidence threshold — left blank and no review flag is added",
    };
  }
  switch (ev.status) {
    case "apply":
      return {
        label: "Apply",
        cls: "decisions-badge decisions-badge-apply",
        tooltip: "Met your confidence threshold and will be written",
      };
    case "risk_flagged":
      return {
        label: "Risk alert",
        cls: "decisions-badge decisions-badge-risk",
        tooltip: "Sensitive-content check crossed its alert threshold — marks true and flags the note",
      };
    case "triage":
      return {
        label: "Needs review",
        cls: "decisions-badge decisions-badge-triage",
        tooltip: "Below confidence threshold — property stays blank and is flagged for review",
      };
    case "skip_existing":
      return {
        label: "Keep existing",
        cls: "decisions-badge decisions-badge-skip",
        tooltip: "Existing property value preserved",
      };
    case "missing_answer":
      return {
        label: "No answer",
        cls: "decisions-badge decisions-badge-skip",
        tooltip: "No matching answer returned by the API",
      };
  }
}

export interface DecisionsPreviewModalOptions {
  onForcePreview?: () => void;
  onReevaluateProposals?: () => void;
  onSaveThreshold?: (
    rulesetId: string,
    newThreshold: number,
    field?: { name: string; key: "threshold" | "flag_above" }
  ) => Promise<{ saved: boolean; changed: boolean; error?: string }>;
}

export class DecisionsPreviewModal extends Modal {
  private readonly result: FileEvaluationResult;
  private readonly onApply: (plans: EvaluationPlan[]) => Promise<void>;
  private readonly onForcePreview?: () => void;
  private readonly onReevaluateProposals?: () => void;
  private readonly onSaveThreshold?: DecisionsPreviewModalOptions["onSaveThreshold"];
  private readonly checkedOverwrites = new Set<string>();
  private readonly checkedGuesses = new Set<string>();
  private readonly savedThresholds = new Map<string, number>();
  private readonly thresholdOverrides = new Map<string, number>();
  private readonly savedFieldThresholds = new Map<
    string,
    {
      rulesetId: string;
      field: string;
      value: number;
      isFlagAbove: boolean;
      hasCustomThreshold: boolean;
    }
  >();
  private readonly fieldThresholdOverrides = new Map<string, number>();
  private editingInlineFieldKey: string | null = null;
  private saveThresholdsOnApprove = false;
  private triageMode: TriageMode;
  private showHelp = false;

  constructor(
    app: App,
    result: FileEvaluationResult,
    onApply: (plans: EvaluationPlan[]) => Promise<void>,
    options?: DecisionsPreviewModalOptions
  ) {
    super(app);
    this.result = result;
    this.onApply = onApply;
    this.onForcePreview = options?.onForcePreview;
    this.onReevaluateProposals = options?.onReevaluateProposals;
    this.onSaveThreshold = options?.onSaveThreshold;
    this.triageMode = result.defaultTriageMode ?? "skip_flags";

    for (const plan of result.plans) {
      if (typeof plan.rulesetThreshold === "number") {
        this.savedThresholds.set(plan.rulesetId, plan.rulesetThreshold);
      }
      for (const ev of plan.fieldEvaluations) {
        if (ev.status !== "missing_answer") {
          const key = makeOverwriteKey(plan.rulesetId, ev.field);
          if (!this.savedFieldThresholds.has(key)) {
            this.savedFieldThresholds.set(key, {
              rulesetId: plan.rulesetId,
              field: ev.field,
              value: ev.thresholdUsed,
              isFlagAbove: ev.isFlagAbove === true,
              hasCustomThreshold: ev.hasCustomThreshold === true,
            });
          }
        }
        if (shouldPrecheckOverwrite(ev, result.existingMode)) {
          this.checkedOverwrites.add(makeOverwriteKey(plan.rulesetId, ev.field));
        }
      }
    }
  }

  private getEffectiveFieldThreshold(fieldKey: string): number {
    const info = this.savedFieldThresholds.get(fieldKey);
    if (!info) return 0.85;
    const fieldOverride = this.fieldThresholdOverrides.get(fieldKey);
    if (fieldOverride !== undefined) return fieldOverride;
    if (!info.isFlagAbove && !info.hasCustomThreshold) {
      const rulesetOverride = this.thresholdOverrides.get(info.rulesetId);
      if (rulesetOverride !== undefined) return rulesetOverride;
    }
    return info.value;
  }

  private isFieldThresholdModified(fieldKey: string): boolean {
    const info = this.savedFieldThresholds.get(fieldKey);
    if (!info) return false;
    return (
      Math.round(this.getEffectiveFieldThreshold(fieldKey) * 100) !==
      Math.round(info.value * 100)
    );
  }

  private getActiveInheritedFields(plan: EvaluationPlan): string[] {
    return plan.fieldEvaluations
      .filter((ev) => {
        if (ev.status === "missing_answer" || ev.status === "skip_existing") {
          return false;
        }
        const info = this.savedFieldThresholds.get(makeOverwriteKey(plan.rulesetId, ev.field));
        if (!info) return !ev.hasCustomThreshold && !ev.isFlagAbove;
        return !info.hasCustomThreshold && !info.isFlagAbove;
      })
      .map((ev) => ev.field);
  }

  private getAllModifiedThresholdChanges(): Array<{
    label: string;
    rulesetId: string;
    nextValue: number;
    field?: { name: string; key: "threshold" | "flag_above" };
    overrideKind: "ruleset" | "field";
    overrideKey: string;
  }> {
    const changes: Array<{
      label: string;
      rulesetId: string;
      nextValue: number;
      field?: { name: string; key: "threshold" | "flag_above" };
      overrideKind: "ruleset" | "field";
      overrideKey: string;
    }> = [];

    for (const [rulesetId, override] of this.thresholdOverrides.entries()) {
      const plan = this.result.plans.find((p) => p.rulesetId === rulesetId);
      if (!plan || this.getActiveInheritedFields(plan).length === 0) continue;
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
            key: info.isFlagAbove ? "flag_above" : "threshold",
          },
          overrideKind: "field",
          overrideKey: fieldKey,
        });
      }
    }

    return changes;
  }

  private async saveThresholdChange(
    rulesetId: string,
    nextVal: number,
    overrideKind: "ruleset" | "field",
    overrideKey: string,
    field?: { name: string; key: "threshold" | "flag_above" }
  ): Promise<boolean> {
    if (!this.onSaveThreshold) return false;
    const res = await this.onSaveThreshold(rulesetId, nextVal, field);
    if (!res.saved) {
      new Notice(`Failed to save threshold: ${res.error ?? "Unknown error"}`);
      return false;
    }
    const pct = Math.round(nextVal * 100);
    if (overrideKind === "ruleset") {
      this.savedThresholds.set(rulesetId, nextVal);
      this.thresholdOverrides.delete(rulesetId);
      for (const info of this.savedFieldThresholds.values()) {
        if (info.rulesetId === rulesetId && !info.hasCustomThreshold && !info.isFlagAbove) {
          info.value = nextVal;
        }
      }
      new Notice(`Updated ${rulesetId} default threshold to ${pct}%.`);
    } else {
      const info = this.savedFieldThresholds.get(overrideKey);
      if (info) {
        info.value = nextVal;
        if (!info.isFlagAbove) {
          info.hasCustomThreshold = true;
        }
      }
      this.fieldThresholdOverrides.delete(overrideKey);
      new Notice(`Updated ${field?.name ?? overrideKey} threshold to ${pct}%.`);
    }
    return true;
  }

  private countSelectedOverwrites(): number {
    let count = 0;
    for (const plan of this.result.plans) {
      for (const ev of plan.fieldEvaluations) {
        if (
          isOverwriteEligibleEvaluation(ev, this.result.existingMode) &&
          this.checkedOverwrites.has(makeOverwriteKey(plan.rulesetId, ev.field))
        ) {
          count += 1;
        }
      }
    }
    return count;
  }

  onOpen(): void {
    this.render();
  }

  private render(): void {
    const { contentEl, modalEl } = this;
    modalEl.addClass("decisions-preview-modal");
    contentEl.empty();

    const titleRow = contentEl.createDiv({ cls: "decisions-modal-title-row" });
    titleRow.createEl("h2", { text: "Dry-run preview" });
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

    const metaRow = contentEl.createDiv({ cls: "decisions-single-meta-row" });
    metaRow.createSpan({
      cls: "decisions-preview-meta",
      text: "Preview only — nothing has been written to this note yet.",
    });
    metaRow.createEl("code", {
      cls: "decisions-single-note-path",
      text: this.result.file.path,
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
      readyCol.createSpan({ cls: "decisions-help-label is-apply", text: "Apply" });
      readyCol.createDiv({
        cls: "decisions-help-desc",
        text: "The AI met your confidence threshold and will save this property when you click Apply to note.",
      });

      const triageCol = helpGrid.createDiv({ cls: "decisions-help-item" });
      triageCol.createSpan({
        cls: "decisions-help-label is-triage",
        text: "Below threshold",
      });
      triageCol.createDiv({
        cls: "decisions-help-desc",
        text: "The AI wasn't sure enough. Leave it blank, flag it for review, or apply its top guess — or drag the blue tick to adjust the cutoff.",
      });

      const riskCol = helpGrid.createDiv({ cls: "decisions-help-item" });
      riskCol.createSpan({ cls: "decisions-help-label is-risk", text: "Risk alert" });
      riskCol.createDiv({
        cls: "decisions-help-desc",
        text: "A sensitive-content check crossed its alert threshold, so the note is marked true and flagged for review.",
      });
    }

    if (this.result.skippedReason === "no_match") {
      contentEl.createEl("p", {
        text: "None of your rulesets match this note's folder or filename.",
      });
    } else if (this.result.skippedReason === "decisions_skip") {
      contentEl.createEl("p", {
        text: "This note is marked to be skipped (decisions_skip: true). Click Preview anyway below to check it.",
      });
    } else if (this.result.skippedReason === "filtered_out") {
      contentEl.createEl("p", {
        text: "Skipped by your ruleset filters:",
      });
      const ul = contentEl.createEl("ul");
      for (const item of this.result.filteredRulesets) {
        ul.createEl("li", { text: `${item.rulesetId}: ${item.detail}` });
      }
    } else if (this.result.upToDateRulesets.length > 0) {
      contentEl.createDiv({
        cls: "decisions-preview-meta",
        text: `Already checked: ${this.result.upToDateRulesets.join(", ")}`,
      });
    }

    const frontmatterSnapshot =
      this.result.frontmatterSnapshot ??
      ((this.app.metadataCache.getFileCache(this.result.file)?.frontmatter ??
        {}) as Record<string, unknown>);

    const regatedPlans = applyThresholdOverride(
      this.result.plans,
      this.thresholdOverrides,
      this.result.existingMode,
      this.fieldThresholdOverrides
    );
    const adjustedPlans = applyTriageMode(
      applyOverwriteSelections(
        regatedPlans,
        this.result.existingMode,
        this.checkedOverwrites
      ),
      this.triageMode,
      this.checkedGuesses
    );

    for (let planIdx = 0; planIdx < regatedPlans.length; planIdx += 1) {
      const rawPlan = regatedPlans[planIdx];
      const plan = adjustedPlans[planIdx];
      const section = contentEl.createDiv({
        cls: "decisions-preview-section decisions-proposed-box",
      });

      // Ruleset header (no raw state stamp)
      const header = section.createDiv({ cls: "decisions-single-ruleset-header" });
      const titleGroup = header.createDiv({ cls: "decisions-preview-title-group" });
      titleGroup.createEl("h3", { text: plan.rulesetId });
      renderDescriptionHint(titleGroup, plan.description);
      const tokens =
        plan.usageMetadata?.totalTokenCount ?? plan.usageMetadata?.promptTokenCount;
      if (typeof tokens === "number") {
        titleGroup.createSpan({
          cls: "decisions-preview-meta",
          text: `${tokens} tokens`,
        });
      }

      const triageControl = header.createDiv({ cls: "decisions-triage-inline" });
      triageControl.createSpan({
        cls: "decisions-preview-meta",
        text: "Uncertain fields",
      });
      const triageSelect = triageControl.createEl("select", {
        cls: "dropdown decisions-triage-select",
        attr: { "aria-label": "How to handle low-confidence fields" },
      });
      const triageOptions: Array<[TriageMode, string]> = [
        ["skip_flags", "Skip review flags (leave blank)"],
        ["write_flags", "Flag for review (below threshold)"],
        ["apply_best_guess", "Apply best guesses (below threshold)"],
      ];
      for (const [value, label] of triageOptions) {
        const opt = triageSelect.createEl("option", { value, text: label });
        if (value === this.triageMode) {
          opt.selected = true;
        }
      }
      triageSelect.addEventListener("change", () => {
        this.triageMode = triageSelect.value as TriageMode;
        this.render();
      });

      // Conditional Ruleset default bar (auto-hides when all active properties use custom thresholds)
      const savedThr = this.savedThresholds.get(plan.rulesetId);
      const inheritedFields = this.getActiveInheritedFields(rawPlan);
      if (typeof savedThr === "number" && inheritedFields.length > 0) {
        const customFields = rawPlan.fieldEvaluations
          .filter((ev) => {
            if (ev.status === "missing_answer" || ev.status === "skip_existing") {
              return false;
            }
            const info = this.savedFieldThresholds.get(
              makeOverwriteKey(plan.rulesetId, ev.field)
            );
            return info ? info.hasCustomThreshold || info.isFlagAbove : false;
          })
          .map((ev) => ev.field);

        const currentThr = this.thresholdOverrides.get(plan.rulesetId) ?? savedThr;
        const currentPct = Math.round(currentThr * 100);
        const savedPct = Math.round(savedThr * 100);
        const isModified = currentPct !== savedPct;

        const defaultBar = section.createDiv({ cls: "decisions-single-default-bar" });
        const topRow = defaultBar.createDiv({ cls: "decisions-single-default-top" });
        const labelCol = topRow.createDiv({ cls: "decisions-single-default-label" });
        labelCol.createSpan({
          cls: "decisions-triage-label",
          text: "Ruleset default",
        });
        let scopeDesc = `Applies to ${inheritedFields.join(", ")}.`;
        if (customFields.length > 0) {
          scopeDesc += ` Custom properties (${customFields.join(", ")}) stay separate.`;
        }
        labelCol.createDiv({
          cls: "decisions-scope-hint",
          text: scopeDesc,
        });

        const sliderWrap = topRow.createDiv({ cls: "decisions-threshold-controls" });
        const clampedPct = Math.min(99, Math.max(50, currentPct));
        const slider = sliderWrap.createEl("input", {
          type: "range",
          cls: "decisions-threshold-slider",
          attr: {
            min: "50",
            max: "99",
            step: "1",
            value: String(clampedPct),
            "aria-label": `Ruleset default minimum confidence for ${plan.rulesetId}`,
          },
        });
        const readout = sliderWrap.createSpan({
          cls: "decisions-threshold-readout",
          text: `${currentPct}%`,
        });
        slider.addEventListener("input", () => {
          readout.setText(`${slider.value}%`);
        });
        slider.addEventListener("change", () => {
          const nextPct = Number.parseInt(slider.value, 10);
          if (nextPct === savedPct) {
            this.thresholdOverrides.delete(plan.rulesetId);
          } else {
            this.thresholdOverrides.set(plan.rulesetId, nextPct / 100);
          }
          this.render();
        });

        if (isModified) {
          const actionRow = defaultBar.createDiv({
            cls: "decisions-single-default-actions",
          });
          const resetBtn = actionRow.createEl("button", {
            text: "Reset",
            cls: "decisions-btn-ghost",
            attr: { type: "button" },
          });
          resetBtn.addEventListener("click", () => {
            this.thresholdOverrides.delete(plan.rulesetId);
            this.render();
          });

          if (this.onSaveThreshold) {
            const saveBtn = actionRow.createEl("button", {
              text: `Save ${currentPct}% to ruleset`,
              cls: "mod-cta",
              attr: { type: "button" },
            });
            saveBtn.addEventListener("click", async () => {
              saveBtn.disabled = true;
              const ok = await this.saveThresholdChange(
                plan.rulesetId,
                currentPct / 100,
                "ruleset",
                plan.rulesetId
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

      // Upgraded property breakdown grid with inline draggable confidence meters
      if (plan.fieldEvaluations.length > 0) {
        const propWrap = section.createDiv({ cls: "decisions-single-prop-wrap" });
        const propHead = propWrap.createDiv({ cls: "decisions-single-prop-head" });
        propHead.createSpan({ text: "Property" });
        propHead.createSpan({ text: "Proposed value" });
        propHead.createSpan({ text: "Confidence vs cutoff" });
        const actHead = propHead.createSpan({ text: "Action" });
        actHead.addClass("is-right");

        let hasAnyMeter = false;

        for (let evIdx = 0; evIdx < plan.fieldEvaluations.length; evIdx += 1) {
          const rawEv = rawPlan.fieldEvaluations[evIdx];
          const ev = plan.fieldEvaluations[evIdx];
          const row = propWrap.createDiv({ cls: "decisions-single-prop-row" });

          const propCell = row.createDiv({ cls: "decisions-single-prop-name" });
          propCell.createEl("code", { text: ev.field });
          renderDescriptionHint(propCell, ev.description);

          const overwriteSelectable = isOverwriteEligibleEvaluation(
            rawEv,
            this.result.existingMode
          );
          const valueCell = row.createDiv({ cls: "decisions-single-prop-val" });
          let valueText = formatFieldChangeLabel(ev, { overwriteSelectable });
          if (ev.status === "triage" && !ev.appliedBestGuess) {
            valueText = `${valueText} (not written)`;
          }

          const guessSelectable =
            !overwriteSelectable &&
            this.triageMode !== "apply_best_guess" &&
            isGuessSelectableEvaluation(rawEv);

          if (overwriteSelectable) {
            const key = makeOverwriteKey(plan.rulesetId, rawEv.field);
            const labelEl = valueCell.createEl("label", {
              cls: "decisions-overwrite-label",
            });
            const checkbox = labelEl.createEl("input", { type: "checkbox" });
            checkbox.checked = this.checkedOverwrites.has(key);
            checkbox.addEventListener("change", () => {
              if (checkbox.checked) {
                this.checkedOverwrites.add(key);
              } else {
                this.checkedOverwrites.delete(key);
              }
              this.render();
            });
            labelEl.createSpan({ text: valueText });
            if (isAsymmetricFlagClear(rawEv)) {
              labelEl.createSpan({
                cls: "decisions-preview-meta",
                text: " (manual clear)",
              });
            }
          } else if (guessSelectable) {
            const key = makeOverwriteKey(plan.rulesetId, rawEv.field);
            const labelEl = valueCell.createEl("label", {
              cls: "decisions-overwrite-label",
              attr: { "aria-label": "Use this AI guess for this note" },
            });
            const checkbox = labelEl.createEl("input", { type: "checkbox" });
            checkbox.checked = this.checkedGuesses.has(key);
            checkbox.addEventListener("change", () => {
              if (checkbox.checked) {
                this.checkedGuesses.add(key);
              } else {
                this.checkedGuesses.delete(key);
              }
              this.render();
            });
            labelEl.createSpan({ text: valueText });
          } else {
            valueCell.setText(valueText);
          }

          // Confidence meter cell (no raw p(true)=... text)
          const confCell = row.createDiv({ cls: "decisions-single-prop-conf" });
          const fieldKey = makeOverwriteKey(plan.rulesetId, ev.field);
          const fieldInfo = this.savedFieldThresholds.get(fieldKey);
          const isRisk = fieldInfo?.isFlagAbove === true;
          const isMod = this.isFieldThresholdModified(fieldKey);
          const isInlineOpen = this.editingInlineFieldKey === fieldKey;

          if (ev.status === "skip_existing" && !overwriteSelectable) {
            confCell.createSpan({
              cls: "decisions-preview-meta",
              text: "Already filled — preserved",
            });
          } else if (fieldInfo && ev.status !== "missing_answer") {
            hasAnyMeter = true;
            const spanMin = isRisk ? 0 : 50;
            const spanMax = 100;
            const minPct = isRisk ? 5 : 50;
            const maxPct = isRisk ? 95 : 99;
            const savedPct = Math.round(fieldInfo.value * 100);
            const curPct = Math.round(this.getEffectiveFieldThreshold(fieldKey) * 100);
            const confPctDisplay = Math.round(ev.probabilityOrConfidence * 100);
            const fillPct = Math.min(
              100,
              Math.max(
                2,
                ((ev.probabilityOrConfidence * 100 - spanMin) / (spanMax - spanMin)) * 100
              )
            );
            const cutPos = (pctVal: number): number =>
              Math.min(99, Math.max(0, ((pctVal - spanMin) / (spanMax - spanMin)) * 100));

            const fillKindCls = (meets: boolean): string => {
              if (isRisk) return meets ? "is-risk" : "is-skip";
              if (meets) return "is-apply";
              if (ev.appliedBestGuess) return "is-guess";
              if (this.triageMode === "write_flags") return "is-triage";
              if (this.triageMode === "apply_best_guess") return "is-guess";
              return "is-skip";
            };

            const meterRow = confCell.createDiv({ cls: "decisions-meter-row" });
            meterRow.createSpan({
              cls: "decisions-meter-pct",
              text: `${confPctDisplay}%`,
            });

            const trackEl = meterRow.createDiv({
              cls: "decisions-meter-track",
              attr: {
                role: "slider",
                tabindex: "0",
                "aria-label": isRisk
                  ? `Alert threshold for ${ev.field}`
                  : `Minimum confidence for ${ev.field}`,
                "aria-valuemin": String(minPct),
                "aria-valuemax": String(maxPct),
                "aria-valuenow": String(curPct),
                title: `Click or drag the blue tick to adjust ${ev.field}`,
              },
            });
            const fillEl = trackEl.createDiv({
              cls: `decisions-meter-fill ${fillKindCls(ev.probabilityOrConfidence >= curPct / 100)}`,
            });
            fillEl.style.width = `${fillPct}%`;

            if (isMod) {
              const savedTick = trackEl.createDiv({ cls: "decisions-meter-saved-tick" });
              savedTick.style.left = `${cutPos(savedPct)}%`;
              savedTick.setAttr("title", `Saved ${savedPct}%`);
            }
            const cutTick = trackEl.createDiv({ cls: "decisions-meter-cutoff-tick" });
            cutTick.style.left = `${cutPos(curPct)}%`;

            const pillTip = isRisk
              ? "Risk alert threshold — click to adjust"
              : fieldInfo.hasCustomThreshold
                ? "Custom threshold — click to adjust"
                : "Uses ruleset default — click to customize";
            const pillBtn = meterRow.createEl("button", {
              cls: `decisions-min-pill${isMod ? " is-modified" : isInlineOpen ? " is-selected" : ""}`,
              text: isRisk ? `risk ≥${curPct}%` : `min ${curPct}%`,
              attr: { type: "button", "aria-label": pillTip },
            });
            pillBtn.addEventListener("click", () => {
              this.editingInlineFieldKey = isInlineOpen ? null : fieldKey;
              this.render();
            });

            const commitFieldPct = (nextPct: number): void => {
              const base =
                !isRisk && !fieldInfo.hasCustomThreshold
                  ? this.thresholdOverrides.get(plan.rulesetId) ?? fieldInfo.value
                  : fieldInfo.value;
              if (nextPct === Math.round(base * 100)) {
                this.fieldThresholdOverrides.delete(fieldKey);
              } else {
                this.fieldThresholdOverrides.set(fieldKey, nextPct / 100);
              }
              this.render();
            };

            const previewMeter = (pctVal: number): void => {
              cutTick.style.left = `${cutPos(pctVal)}%`;
              pillBtn.setText(isRisk ? `risk ≥${pctVal}%` : `min ${pctVal}%`);
              trackEl.setAttr("aria-valuenow", String(pctVal));
              fillEl.className = `decisions-meter-fill ${fillKindCls(
                ev.probabilityOrConfidence >= pctVal / 100
              )}`;
            };

            let dragging = false;
            let lastDragPct = curPct;
            const pctFromClientX = (clientX: number): number => {
              const rect = trackEl.getBoundingClientRect();
              if (rect.width <= 0) return curPct;
              const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
              return Math.min(
                maxPct,
                Math.max(minPct, Math.round(spanMin + ratio * (spanMax - spanMin)))
              );
            };
            trackEl.addEventListener("pointerdown", (evt) => {
              dragging = true;
              if (trackEl.setPointerCapture) {
                try {
                  trackEl.setPointerCapture(evt.pointerId);
                } catch {
                  // ignore synthetic events
                }
              }
              lastDragPct = pctFromClientX(evt.clientX);
              previewMeter(lastDragPct);
            });
            trackEl.addEventListener("pointermove", (evt) => {
              if (!dragging) return;
              lastDragPct = pctFromClientX(evt.clientX);
              previewMeter(lastDragPct);
            });
            const finishDrag = (evt: PointerEvent): void => {
              if (!dragging) return;
              dragging = false;
              if (
                trackEl.releasePointerCapture &&
                trackEl.hasPointerCapture?.(evt.pointerId)
              ) {
                trackEl.releasePointerCapture(evt.pointerId);
              }
              commitFieldPct(lastDragPct);
            };
            trackEl.addEventListener("pointerup", finishDrag);
            trackEl.addEventListener("pointercancel", finishDrag);
            trackEl.addEventListener("keydown", (evt) => {
              if (evt.key === "ArrowLeft" || evt.key === "ArrowDown") {
                evt.preventDefault();
                commitFieldPct(Math.max(minPct, curPct - 1));
              } else if (evt.key === "ArrowRight" || evt.key === "ArrowUp") {
                evt.preventDefault();
                commitFieldPct(Math.min(maxPct, curPct + 1));
              }
            });

            if (isInlineOpen) {
              const inlineBar = confCell.createDiv({ cls: "decisions-inline-threshold" });
              inlineBar.createSpan({
                cls: "decisions-preview-meta",
                text: isRisk ? `Alert for ${ev.field}:` : `Min for ${ev.field}:`,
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
                commitFieldPct(Number.parseInt(slider.value, 10));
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
                  this.render();
                });
                if (this.onSaveThreshold) {
                  const saveBtn = inlineActions.createEl("button", {
                    text: `Save ${curPct}% to ruleset`,
                    cls: "mod-cta",
                    attr: { type: "button" },
                  });
                  saveBtn.addEventListener("click", async () => {
                    saveBtn.disabled = true;
                    const ok = await this.saveThresholdChange(
                      plan.rulesetId,
                      curPct / 100,
                      "field",
                      fieldKey,
                      {
                        name: fieldInfo.field,
                        key: isRisk ? "flag_above" : "threshold",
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
          } else {
            confCell.createSpan({
              text: `${Math.round(ev.probabilityOrConfidence * 100)}%`,
            });
          }

          const actionCell = row.createDiv({ cls: "decisions-single-prop-action" });
          const badge = getBadgeInfo(ev);
          actionCell.createSpan({
            cls: badge.cls,
            text: badge.label,
            attr: { "aria-label": badge.tooltip },
          });
        }

        if (hasAnyMeter) {
          const propFoot = propWrap.createDiv({ cls: "decisions-single-prop-foot" });
          propFoot.createSpan();
          propFoot.createSpan();
          const caption = propFoot.createDiv({ cls: "decisions-meter-caption" });
          caption.createSpan({ text: "← Less confident" });
          caption.createSpan({ text: "More confident →" });
          propFoot.createSpan();
        }
      }

      // Live Proposed property changes diff + tags + review flags / clean banner
      const diffWrap = section.createDiv({ cls: "decisions-single-diff-wrap" });
      diffWrap.createDiv({
        cls: "decisions-pane-section-title",
        text: "Proposed property changes",
      });
      const diffLines = buildFrontmatterDiff(frontmatterSnapshot, [plan]);
      const diffBlock = diffWrap.createDiv({ cls: "decisions-diff-block is-pane" });
      if (diffLines.length === 0) {
        diffBlock.createDiv({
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
          diffBlock.createDiv({ cls, text: `${prefix}${dl.text}` });
        }
      }

      if (plan.tagsToAdd.length > 0) {
        diffWrap.createDiv({
          cls: "decisions-preview-tags",
          text: `Tags to add: ${plan.tagsToAdd.map((t) => `#${t}`).join(", ")}`,
        });
      }

      const rawHadLowConfTriage = rawPlan.fieldEvaluations.some(
        (ev) => ev.status === "triage"
      );
      if (plan.triageSuggestions.length > 0) {
        const triageDiv = diffWrap.createDiv({ cls: "decisions-preview-triage" });
        triageDiv.createEl("strong", { text: "Will flag for review with:" });
        const list = triageDiv.createEl("ul");
        for (const msg of plan.triageSuggestions) {
          list.createEl("li", { text: msg });
        }
      } else if (rawHadLowConfTriage && this.triageMode !== "write_flags") {
        diffWrap.createDiv({
          cls: "decisions-clean-banner",
          text:
            this.triageMode === "skip_flags"
              ? "No review flags will be added — uncertain fields stay blank and frontmatter stays clean."
              : "No review flags will be added — best guesses will be written and frontmatter stays clean.",
        });
      }
    }

    const overwriteCount = this.countSelectedOverwrites();
    if (overwriteCount > 0) {
      contentEl.createDiv({
        cls: "decisions-warning-box",
        text: `This will replace ${overwriteCount} existing property ${overwriteCount === 1 ? "value" : "values"}.`,
      });
    }

    // Footer with colocated Save threshold changes checkbox beside Apply to note
    const footer = contentEl.createDiv({
      cls: "decisions-preview-footer decisions-footer-split",
    });
    const footerLeft = footer.createDiv({ cls: "decisions-footer-buttons" });
    if (this.onReevaluateProposals) {
      const proposalBtn = footerLeft.createEl("button", {
        text: "Compare against existing values",
        cls: "decisions-btn-ghost",
        attr: {
          "aria-label":
            "Re-check this note and show AI suggestions next to properties you already filled in",
        },
      });
      proposalBtn.addEventListener("click", () => {
        this.close();
        this.onReevaluateProposals?.();
      });
    }
    if (
      this.onForcePreview &&
      (this.result.skippedReason === "up_to_date" ||
        this.result.skippedReason === "decisions_skip" ||
        this.result.skippedReason === "filtered_out")
    ) {
      const forceBtn = footerLeft.createEl("button", { text: "Preview anyway" });
      forceBtn.addEventListener("click", () => {
        this.close();
        this.onForcePreview?.();
      });
    }

    const footerRight = footer.createDiv({ cls: "decisions-footer-right" });
    const modifiedChanges = this.getAllModifiedThresholdChanges();
    if (this.onSaveThreshold && modifiedChanges.length > 0) {
      const saveCbLabel = footerRight.createEl("label", {
        cls: "decisions-threshold-save-cb",
        attr: {
          "aria-label": `Will update: ${modifiedChanges.map((c) => c.label).join(", ")}`,
        },
      });
      const saveCb = saveCbLabel.createEl("input", { type: "checkbox" });
      saveCb.checked = this.saveThresholdsOnApprove;
      saveCb.addEventListener("change", () => {
        this.saveThresholdsOnApprove = saveCb.checked;
      });
      saveCbLabel.createSpan({ text: "Save threshold changes to ruleset" });
    }

    const footerBtns = footerRight.createDiv({ cls: "decisions-footer-buttons" });
    const closeBtn = footerBtns.createEl("button", { text: "Close" });
    closeBtn.addEventListener("click", () => this.close());

    const applyBtn = footerBtns.createEl("button", {
      text: "Apply to note",
      cls: "mod-cta",
    });
    applyBtn.disabled = this.result.plans.length === 0;
    applyBtn.addEventListener("click", async () => {
      applyBtn.disabled = true;
      try {
        const plansToApply = applyTriageMode(
          applyOverwriteSelections(
            applyThresholdOverride(
              this.result.plans,
              this.thresholdOverrides,
              this.result.existingMode,
              this.fieldThresholdOverrides
            ),
            this.result.existingMode,
            this.checkedOverwrites
          ),
          this.triageMode,
          this.checkedGuesses
        );
        await this.onApply(plansToApply);
        const parts = [`Applied to ${this.result.file.basename}`];
        if (this.saveThresholdsOnApprove && this.onSaveThreshold) {
          const pending = this.getAllModifiedThresholdChanges();
          let savedCount = 0;
          for (const change of pending) {
            const ok = await this.saveThresholdChange(
              change.rulesetId,
              change.nextValue,
              change.overrideKind,
              change.overrideKey,
              change.field
            );
            if (ok) savedCount += 1;
          }
          if (savedCount > 0) {
            parts.push(`saved ${savedCount} threshold change(s)`);
          }
        }
        new Notice(`Decisions: ${parts.join(", ")}.`);
        this.close();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        new Notice(`Failed to apply decisions: ${message}`);
        applyBtn.disabled = false;
      }
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
