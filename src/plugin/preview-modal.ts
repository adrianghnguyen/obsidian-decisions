import { Modal, Notice, type App } from "obsidian";
import type { FieldEvaluationStatus } from "../core/types";
import type { FileEvaluationResult } from "./runner";

function statusLabel(status: FieldEvaluationStatus): string {
  switch (status) {
    case "apply":
      return "Apply";
    case "risk_flagged":
      return "Risk Flag";
    case "triage":
      return "Triage";
    case "skip_existing":
      return "Keep Existing";
    case "missing_answer":
      return "Missing";
  }
}

function badgeClass(status: FieldEvaluationStatus): string {
  switch (status) {
    case "apply":
      return "decisions-badge decisions-badge-apply";
    case "risk_flagged":
      return "decisions-badge decisions-badge-risk";
    case "triage":
      return "decisions-badge decisions-badge-triage";
    case "skip_existing":
    case "missing_answer":
      return "decisions-badge decisions-badge-skip";
  }
}

export class DecisionsPreviewModal extends Modal {
  private readonly result: FileEvaluationResult;
  private readonly onApply: () => Promise<void>;
  private readonly onForcePreview?: () => void;

  constructor(
    app: App,
    result: FileEvaluationResult,
    onApply: () => Promise<void>,
    onForcePreview?: () => void
  ) {
    super(app);
    this.result = result;
    this.onApply = onApply;
    this.onForcePreview = onForcePreview;
  }

  onOpen(): void {
    const { contentEl, modalEl } = this;
    modalEl.addClass("decisions-preview-modal");
    contentEl.empty();

    contentEl.createEl("h2", { text: "Decisions dry-run preview" });
    contentEl.createDiv({
      cls: "decisions-preview-meta",
      text: `Note: ${this.result.file.path}`,
    });

    if (this.result.skippedReason === "no_match") {
      contentEl.createEl("p", {
        text: "No ruleset globs in your ruleset file matched this note.",
      });
    } else if (this.result.skippedReason === "decisions_skip") {
      contentEl.createEl("p", {
        text: "This note is opted out via `decisions_skip: true`. Use the Force re-classify command to preview anyway.",
      });
    } else if (this.result.skippedReason === "filtered_out") {
      contentEl.createEl("p", {
        text: "Skipped by ruleset exclusion/filter rules:",
      });
      const ul = contentEl.createEl("ul");
      for (const item of this.result.filteredRulesets) {
        ul.createEl("li", { text: `${item.rulesetId}: ${item.detail}` });
      }
    } else if (this.result.upToDateRulesets.length > 0) {
      contentEl.createDiv({
        cls: "decisions-preview-meta",
        text: `Already up to date: ${this.result.upToDateRulesets.join(", ")}`,
      });
    }

    for (const plan of this.result.plans) {
      const section = contentEl.createDiv({ cls: "decisions-preview-section" });
      const header = section.createDiv({ cls: "decisions-preview-section-header" });
      header.createEl("h3", { text: plan.rulesetId });

      const metaParts = [plan.stateStamp];
      const tokens = plan.usageMetadata?.totalTokenCount ?? plan.usageMetadata?.promptTokenCount;
      if (typeof tokens === "number") {
        metaParts.push(`${tokens} input tokens`);
      }
      header.createSpan({
        cls: "decisions-preview-meta",
        text: metaParts.join(" · "),
      });

      if (plan.fieldEvaluations.length > 0) {
        const table = section.createEl("table", { cls: "decisions-preview-table" });
        const thead = table.createEl("thead");
        const headerRow = thead.createEl("tr");
        headerRow.createEl("th", { text: "Field" });
        headerRow.createEl("th", { text: "Proposed Value" });
        headerRow.createEl("th", { text: "Confidence / Prob" });
        headerRow.createEl("th", { text: "Action" });

        const tbody = table.createEl("tbody");
        for (const ev of plan.fieldEvaluations) {
          const row = tbody.createEl("tr");
          row.createEl("td", { text: ev.field });

          const valueText =
            ev.status === "skip_existing"
              ? `${String(ev.existingValue)} (kept)`
              : ev.proposedValue !== undefined
                ? String(ev.proposedValue)
                : "—";
          row.createEl("td", { text: valueText });

          const probCell = row.createEl("td");
          probCell.createDiv({
            text: `${ev.probabilityOrConfidence.toFixed(2)} (thr ${ev.thresholdUsed.toFixed(2)})`,
          });
          if (ev.detail) {
            probCell.createDiv({
              cls: "decisions-preview-meta",
              text: ev.detail,
            });
          }

          const actionCell = row.createEl("td");
          actionCell.createSpan({
            cls: badgeClass(ev.status),
            text: statusLabel(ev.status),
          });
        }
      }

      if (plan.tagsToAdd.length > 0) {
        section.createDiv({
          cls: "decisions-preview-tags",
          text: `Tags to append: ${plan.tagsToAdd.map((t) => `#${t}`).join(", ")}`,
        });
      }

      if (plan.triageSuggestions.length > 0) {
        const triageDiv = section.createDiv({ cls: "decisions-preview-triage" });
        triageDiv.createEl("strong", { text: "Will set needs_triage: true with:" });
        const list = triageDiv.createEl("ul");
        for (const msg of plan.triageSuggestions) {
          list.createEl("li", { text: msg });
        }
      }
    }

    const footer = contentEl.createDiv({ cls: "decisions-preview-footer" });
    if (
      this.onForcePreview &&
      (this.result.skippedReason === "up_to_date" ||
        this.result.skippedReason === "decisions_skip" ||
        this.result.skippedReason === "filtered_out")
    ) {
      const forceBtn = footer.createEl("button", { text: "Force preview" });
      forceBtn.addEventListener("click", () => {
        this.close();
        this.onForcePreview?.();
      });
    }
    const closeBtn = footer.createEl("button", { text: "Close" });
    closeBtn.addEventListener("click", () => this.close());

    const applyBtn = footer.createEl("button", {
      text: "Apply to note",
      cls: "mod-cta",
    });
    applyBtn.disabled = this.result.plans.length === 0;
    applyBtn.addEventListener("click", async () => {
      applyBtn.disabled = true;
      try {
        await this.onApply();
        new Notice(`Decisions applied to ${this.result.file.basename}`);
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
