import { Modal, Notice, Setting, type App } from "obsidian";
import {
  applyOverwriteSelections,
  buildFrontmatterDiff,
  formatFieldChangeLabel,
  makeOverwriteKey,
  renderBulkDryRunMarkdownReport,
  summarizeBulkDryRun,
} from "../core/diff";
import {
  isAsymmetricFlagClear,
  isOverwriteEligibleEvaluation,
  shouldPrecheckOverwrite,
} from "../core/evaluator";
import type { DecisionsConfig, ExistingValueMode } from "../core/types";
import type {
  BulkDryRunResult,
  DecisionsRunner,
  DryRunFileItem,
} from "./runner";

const PAGE_SIZE = 50;
const UNCAPPED_WARNING_THRESHOLD = 200;

export interface BulkRunOptions {
  rulesetId?: string;
  onlyField?: string;
  limit: number; // 0 = uncapped
  force: boolean;
  existingMode: ExistingValueMode;
}

function formatTimestampForFilename(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}-${pad(date.getMinutes())}`
  );
}

export class BulkRunConfigModal extends Modal {
  private readonly runner: DecisionsRunner;
  private readonly config: DecisionsConfig;
  private readonly defaultLimit: number;
  private readonly onStart: (options: BulkRunOptions) => void;

  private selectedRulesetId = "";
  private selectedField = "";
  private selectedLimit: number;
  private force = false;
  private existingMode: ExistingValueMode = "respect_rules";

  constructor(
    app: App,
    runner: DecisionsRunner,
    config: DecisionsConfig,
    defaultLimit: number,
    onStart: (options: BulkRunOptions) => void,
    initialRulesetId?: string
  ) {
    super(app);
    this.runner = runner;
    this.config = config;
    this.defaultLimit = defaultLimit;
    this.selectedLimit = defaultLimit;
    this.onStart = onStart;
    if (initialRulesetId && initialRulesetId in config.rulesets) {
      this.selectedRulesetId = initialRulesetId;
    }
  }

  onOpen(): void {
    this.render();
  }

  private render(): void {
    const { contentEl, modalEl } = this;
    modalEl.addClass("decisions-bulk-modal");
    contentEl.empty();

    const title = this.selectedRulesetId
      ? `Bulk classify — ${this.selectedRulesetId}`
      : "Bulk classify / backfill (dry run)";
    contentEl.createEl("h2", { text: title });

    const preflight = this.runner.getRulesetPreflight(
      this.config,
      this.selectedRulesetId || undefined
    );
    const funnel = contentEl.createDiv({ cls: "decisions-preflight-funnel" });
    funnel.createDiv({
      cls: "decisions-preflight-label",
      text: "Pre-flight (local, 0 API tokens)",
    });
    const skippedParts: string[] = [];
    if (preflight.filteredOut > 0) {
      skippedParts.push(`${preflight.filteredOut} excluded/filtered`);
    }
    if (preflight.optOut > 0) {
      skippedParts.push(`${preflight.optOut} opted out`);
    }
    const skippedText =
      skippedParts.length > 0 ? skippedParts.join(", ") : "0 excluded/filtered";
    funnel.createDiv({
      cls: "decisions-preflight-numbers",
      text: `${preflight.totalGlobMatched} glob matched  →  ${skippedText}  →  ${preflight.eligible} eligible`,
    });
    if (preflight.samplePaths.length > 0) {
      const details = funnel.createEl("details", { cls: "decisions-preflight-sample" });
      const shownLabel =
        preflight.eligible > preflight.samplePaths.length
          ? `Show first ${preflight.samplePaths.length} of ${preflight.eligible} eligible notes`
          : `Show ${preflight.samplePaths.length} eligible ${preflight.samplePaths.length === 1 ? "note" : "notes"}`;
      details.createEl("summary", { text: shownLabel });
      const list = details.createEl("ul");
      for (const path of preflight.samplePaths) {
        list.createEl("li", { text: path });
      }
    }

    new Setting(contentEl)
      .setName("Ruleset")
      .setDesc("Limit the dry run to one ruleset or scan all matching rulesets.")
      .addDropdown((dropdown) => {
        dropdown.addOption("", "All rulesets");
        for (const id of Object.keys(this.config.rulesets)) {
          dropdown.addOption(id, id);
        }
        dropdown.setValue(this.selectedRulesetId).onChange((value) => {
          this.selectedRulesetId = value;
          this.selectedField = "";
          this.render();
        });
      });

    if (this.selectedRulesetId) {
      const ruleset = this.config.rulesets[this.selectedRulesetId];
      const fieldNames = Object.keys(ruleset?.fields ?? {});
      if (fieldNames.length > 0) {
        new Setting(contentEl)
          .setName("Field backfill (optional)")
          .setDesc(
            "Backfill a single field across matching notes without advancing the full ruleset stamp."
          )
          .addDropdown((dropdown) => {
            dropdown.addOption("", "All fields + tags");
            for (const name of fieldNames) {
              dropdown.addOption(name, name);
            }
            dropdown.setValue(this.selectedField).onChange((value) => {
              this.selectedField = value;
            });
          });
      }
    }

    new Setting(contentEl)
      .setName("Batch cap")
      .setDesc(
        "Maximum pending notes to evaluate in this batch. Capped batches resume cleanly via decisions_state stamps."
      )
      .addDropdown((dropdown) => {
        dropdown
          .addOption("20", "20 notes")
          .addOption("50", "50 notes")
          .addOption("100", "100 notes")
          .addOption("250", "250 notes")
          .addOption("0", "All (uncapped)")
          .setValue(String(this.selectedLimit))
          .onChange((value) => {
            this.selectedLimit = Number.parseInt(value, 10) || 0;
            this.render();
          });
      });

    new Setting(contentEl)
      .setName("Force re-run")
      .setDesc("Ignore stamps and cooldown only (does not overwrite existing YAML values).")
      .addToggle((toggle) =>
        toggle.setValue(this.force).onChange((value) => {
          this.force = value;
        })
      );

    new Setting(contentEl)
      .setName("Existing values")
      .setDesc(
        "Per-run handling for fill_if_empty fields that already have a value. Resets to Respect YAML rules on every open."
      )
      .addDropdown((dropdown) => {
        dropdown
          .addOption("respect_rules", "Respect YAML rules")
          .addOption("review_overwrites", "Review overwrites (unchecked)")
          .addOption("overwrite_changed", "Overwrite changed (pre-checked)")
          .setValue(this.existingMode)
          .onChange((value) => {
            this.existingMode = value as ExistingValueMode;
          });
      });

    if (this.selectedLimit === 0 && preflight.eligible > UNCAPPED_WARNING_THRESHOLD) {
      contentEl.createDiv({
        cls: "decisions-warning-box",
        text: `Uncapped run selected across ${preflight.eligible} eligible files. Consider starting with a batch of 50 to sanity-check your rubric before evaluating everything.`,
      });
    }

    const footer = contentEl.createDiv({ cls: "decisions-preview-footer" });
    const cancelBtn = footer.createEl("button", { text: "Cancel" });
    cancelBtn.addEventListener("click", () => this.close());

    const startBtn = footer.createEl("button", {
      text: "Run dry run",
      cls: "mod-cta",
    });
    startBtn.disabled = preflight.eligible === 0;
    startBtn.addEventListener("click", () => {
      const opts: BulkRunOptions = {
        rulesetId: this.selectedRulesetId || undefined,
        onlyField: this.selectedField || undefined,
        limit: this.selectedLimit,
        force: this.force,
        existingMode: this.existingMode,
      };
      this.close();
      this.onStart(opts);
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export class BulkDryRunProgressModal extends Modal {
  private readonly runner: DecisionsRunner;
  private readonly config: DecisionsConfig;
  private readonly options: BulkRunOptions;
  private readonly onComplete: (result: BulkDryRunResult) => void;
  private readonly abortController = new AbortController();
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

    contentEl.createEl("h2", { text: "Running Decisions dry run…" });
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

    const footer = contentEl.createDiv({ cls: "decisions-preview-footer" });
    const cancelBtn = footer.createEl("button", { text: "Cancel & review partial" });
    cancelBtn.addEventListener("click", () => {
      cancelBtn.disabled = true;
      cancelBtn.setText("Stopping…");
      this.abortController.abort();
    });

    void this.runner
      .runBulkDryRun({
        rulesetId: this.options.rulesetId,
        onlyField: this.options.onlyField,
        limit: this.options.limit,
        force: this.options.force,
        existingMode: this.options.existingMode,
        config: this.config,
        signal: this.abortController.signal,
        onProgress: (p) => {
          const capLabel = p.cap !== null ? ` / ${p.cap}` : "";
          statusEl.setText(
            `Evaluated ${p.evaluated}${capLabel} pending notes · Scanned ${p.scanned} / ${p.totalCandidates}`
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
        this.finished = true;
        this.close();
        this.onComplete(result);
      })
      .catch((err) => {
        this.finished = true;
        const message = err instanceof Error ? err.message : String(err);
        new Notice(`Decisions dry run failed: ${message}`);
        this.close();
      });
  }

  onClose(): void {
    if (!this.finished) {
      this.abortController.abort();
    }
    this.contentEl.empty();
  }
}

export class BulkReviewModal extends Modal {
  private readonly runner: DecisionsRunner;
  private readonly result: BulkDryRunResult;
  private readonly selectedPaths = new Set<string>();
  private readonly checkedOverwrites = new Map<string, Set<string>>();
  private readonly expandedPaths = new Set<string>();
  private changedOnly = false;
  private aboveThresholdOnly = false;
  private flaggedOnly = false;
  private page = 0;

  constructor(app: App, runner: DecisionsRunner, result: BulkDryRunResult) {
    super(app);
    this.runner = runner;
    this.result = result;
    for (const item of result.items) {
      if (item.hasChanges) {
        this.selectedPaths.add(item.path);
      }
      const overwriteSet = new Set<string>();
      for (const plan of item.plans) {
        for (const ev of plan.fieldEvaluations) {
          if (shouldPrecheckOverwrite(ev, result.existingMode)) {
            overwriteSet.add(makeOverwriteKey(plan.rulesetId, ev.field));
          }
        }
      }
      this.checkedOverwrites.set(item.path, overwriteSet);
    }
  }

  private getOverwriteSet(path: string): Set<string> {
    let set = this.checkedOverwrites.get(path);
    if (!set) {
      set = new Set<string>();
      this.checkedOverwrites.set(path, set);
    }
    return set;
  }

  private getFilteredItems(): DryRunFileItem[] {
    return this.result.items.filter((item) => {
      if (this.changedOnly && !item.hasWouldChange) return false;
      if (this.aboveThresholdOnly && !item.hasAboveThreshold) return false;
      if (this.flaggedOnly && !item.hasTriageOrRisk) return false;
      return true;
    });
  }

  private getAdjustedItem(item: DryRunFileItem): DryRunFileItem {
    const overwriteSet = this.getOverwriteSet(item.path);
    const adjustedPlans = applyOverwriteSelections(
      item.plans,
      this.result.existingMode,
      overwriteSet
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
    modalEl.addClass("decisions-bulk-modal");
    contentEl.empty();

    const stats = summarizeBulkDryRun(this.result.items);
    const evaluatedCount = this.result.items.length;
    const wouldChangeCount = this.result.items.filter((i) => i.hasWouldChange).length;
    const unchangedCount = evaluatedCount - wouldChangeCount;
    const flaggedCount = this.result.items.filter((i) => i.hasTriageOrRisk).length;

    contentEl.createEl("h2", {
      text: this.result.cancelled
        ? "Decisions dry-run review (cancelled partial)"
        : "Decisions dry-run review",
    });

    // Summary strip
    const summaryBar = contentEl.createDiv({ cls: "decisions-summary-bar" });
    summaryBar.createDiv({
      text:
        `${evaluatedCount} evaluated · ` +
        `${wouldChangeCount} would change · ` +
        `${unchangedCount} unchanged · ` +
        `${stats.filesWithTriage} triage · ` +
        `${this.result.errors.length} errors`,
    });
    summaryBar.createDiv({
      cls: "decisions-preview-meta",
      text:
        `${stats.filesToModify} to update · ` +
        `${stats.totalFieldUpdates} field writes · ` +
        `${stats.totalTagsToAdd} tags · ` +
        `${stats.filesWithRiskFlags} risk flags · ` +
        `${stats.totalInputTokens} input tokens`,
    });

    if (this.result.remainingAfterCap > 0) {
      contentEl.createDiv({
        cls: "decisions-preview-meta",
        text: `${this.result.remainingAfterCap} more pending notes remain beyond this batch cap — run again after approving to continue.`,
      });
    }

    if (this.result.errors.length > 0) {
      contentEl.createDiv({
        cls: "decisions-warning-box",
        text: `${this.result.errors.length} file(s) failed during dry run. First error: ${this.result.errors[0].path}: ${this.result.errors[0].message}`,
      });
    }

    // Value distributions
    if (stats.distributions.length > 0) {
      const distBox = contentEl.createDiv({ cls: "decisions-preview-section" });
      distBox.createEl("strong", { text: "Value distributions" });
      const distList = distBox.createDiv({ cls: "decisions-dist-list" });
      for (const dist of stats.distributions.slice(0, 12)) {
        const line = distList.createDiv({ cls: "decisions-dist-row" });
        line.createEl("code", { text: dist.field });
        const summary = dist.counts
          .slice(0, 6)
          .map((c) => `${c.label} ${c.count}`)
          .join(" · ");
        line.createSpan({ text: ` ${summary}` });
      }
      if (stats.distributions.length > 12) {
        distList.createDiv({
          cls: "decisions-preview-meta",
          text: `+ ${stats.distributions.length - 12} more fields (export report for full list).`,
        });
      }
    }

    // Toolbar: quick filter toggles + select all/clear visible
    const toolbar = contentEl.createDiv({ cls: "decisions-toolbar" });
    const filterGroup = toolbar.createDiv({ cls: "decisions-filter-group" });

    const changedBtn = filterGroup.createEl("button", {
      text: `Changed only (${wouldChangeCount})`,
      cls: this.changedOnly ? "mod-cta" : "",
    });
    changedBtn.addEventListener("click", () => {
      this.changedOnly = !this.changedOnly;
      this.page = 0;
      this.render();
    });

    const thresholdBtn = filterGroup.createEl("button", {
      text: "Above threshold only",
      cls: this.aboveThresholdOnly ? "mod-cta" : "",
    });
    thresholdBtn.addEventListener("click", () => {
      this.aboveThresholdOnly = !this.aboveThresholdOnly;
      this.page = 0;
      this.render();
    });

    const flaggedBtn = filterGroup.createEl("button", {
      text: `Triage / Risk (${flaggedCount})`,
      cls: this.flaggedOnly ? "mod-cta" : "",
    });
    flaggedBtn.addEventListener("click", () => {
      this.flaggedOnly = !this.flaggedOnly;
      this.page = 0;
      this.render();
    });

    const selectGroup = toolbar.createDiv({ cls: "decisions-filter-group" });
    const filtered = this.getFilteredItems();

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
                ev.meetsThreshold &&
                !isAsymmetricFlagClear(ev)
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

    // Paginated collapsed rows with lazy diff mounting
    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    if (this.page >= totalPages) {
      this.page = totalPages - 1;
    }
    const start = this.page * PAGE_SIZE;
    const pageItems = filtered.slice(start, start + PAGE_SIZE);

    const listEl = contentEl.createDiv({ cls: "decisions-file-list" });
    if (pageItems.length === 0) {
      listEl.createDiv({
        cls: "decisions-preview-meta",
        text: "No notes match the current filter.",
      });
    } else {
      for (const item of pageItems) {
        this.renderFileRow(listEl, item);
      }
    }

    if (totalPages > 1) {
      const pager = contentEl.createDiv({ cls: "decisions-pagination" });
      const prevBtn = pager.createEl("button", { text: "Previous" });
      prevBtn.disabled = this.page === 0;
      prevBtn.addEventListener("click", () => {
        this.page -= 1;
        this.render();
      });

      pager.createSpan({
        cls: "decisions-preview-meta",
        text: `Page ${this.page + 1} of ${totalPages} (${filtered.length} files)`,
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
        text: `This will overwrite ${overwriteCount} existing frontmatter ${overwriteCount === 1 ? "value" : "values"}.`,
      });
    }

    // Footer actions
    const footer = contentEl.createDiv({ cls: "decisions-preview-footer" });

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

    const cancelBtn = footer.createEl("button", { text: "Cancel" });
    cancelBtn.addEventListener("click", () => this.close());

    const applyBtn = footer.createEl("button", {
      text: `Approve & Apply (${this.selectedPaths.size} selected)`,
      cls: "mod-cta",
    });
    applyBtn.disabled = this.selectedPaths.size === 0;
    applyBtn.addEventListener("click", async () => {
      const approved = this.result.items
        .filter((item) => this.selectedPaths.has(item.path))
        .map((item) => this.getAdjustedItem(item));
      if (approved.length === 0) return;

      applyBtn.disabled = true;
      applyBtn.setText(`Applying 0/${approved.length}…`);
      try {
        const summary = await this.runner.applyApprovedItems(
          approved,
          (done, total) => {
            applyBtn.setText(`Applying ${done}/${total}…`);
          }
        );
        const parts = [`Applied ${summary.applied} note(s)`];
        if (summary.skippedStale.length > 0) {
          parts.push(`skipped ${summary.skippedStale.length} modified since dry run`);
        }
        if (summary.errors.length > 0) {
          parts.push(`${summary.errors.length} error(s)`);
        }
        new Notice(`Decisions: ${parts.join(", ")}.`, 7000);
        this.close();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        new Notice(`Bulk apply failed: ${message}`);
        applyBtn.disabled = false;
        applyBtn.setText(`Approve & Apply (${this.selectedPaths.size} selected)`);
      }
    });
  }

  private renderFileRow(container: HTMLElement, item: DryRunFileItem): void {
    const row = container.createDiv({ cls: "decisions-file-row" });
    const header = row.createDiv({ cls: "decisions-file-row-header" });

    const checkbox = header.createEl("input", { type: "checkbox" });
    checkbox.checked = this.selectedPaths.has(item.path);
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) {
        this.selectedPaths.add(item.path);
      } else {
        this.selectedPaths.delete(item.path);
      }
      this.render();
    });

    const isExpanded = this.expandedPaths.has(item.path);
    const toggleBtn = header.createEl("button", {
      cls: "decisions-expand-btn",
      text: isExpanded ? "▾" : "▸",
    });

    header.createSpan({
      cls: "decisions-file-path",
      text: item.path,
    });

    const overwriteSet = this.getOverwriteSet(item.path);
    const adjustedItem = this.getAdjustedItem(item);
    let adjustedFieldWrites = 0;
    for (const p of adjustedItem.plans) {
      adjustedFieldWrites += Object.keys(p.fieldPatches).length;
    }

    const deltaParts: string[] = [];
    if (adjustedFieldWrites > 0) {
      deltaParts.push(`+${adjustedFieldWrites} field${adjustedFieldWrites === 1 ? "" : "s"}`);
    }
    if (item.tagAddCount > 0) {
      deltaParts.push(`+${item.tagAddCount} tag${item.tagAddCount === 1 ? "" : "s"}`);
    }
    if (item.proposedOverwriteCount > 0 && this.result.existingMode === "respect_rules") {
      deltaParts.push(`${item.proposedOverwriteCount} differs (kept)`);
    }
    if (deltaParts.length === 0) {
      deltaParts.push("stamp only");
    }
    header.createSpan({
      cls: "decisions-preview-meta",
      text: deltaParts.join(", "),
    });

    if (item.hasTriageOrRisk) {
      header.createSpan({
        cls: "decisions-badge decisions-badge-triage",
        text: "Triage / Risk",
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
          label.createSpan({
            text: `: ${formatFieldChangeLabel(ev, { overwriteSelectable: true })}`,
          });
          if (isAsymmetricFlagClear(ev)) {
            label.createSpan({
              cls: "decisions-preview-meta",
              text: " (manual clear)",
            });
          } else if (ev.detail) {
            label.createSpan({
              cls: "decisions-preview-meta",
              text: ` · ${ev.detail}`,
            });
          }
        }
      }
    }

    const diffHost = row.createDiv({ cls: "decisions-diff-host" });
    const mountDiff = (): void => {
      diffHost.empty();
      const diffLines = buildFrontmatterDiff(
        item.frontmatterSnapshot,
        adjustedItem.plans
      );
      const block = diffHost.createDiv({ cls: "decisions-diff-block" });
      if (diffLines.length === 0) {
        block.createDiv({
          cls: "decisions-diff-line",
          text: "  (no frontmatter changes)",
        });
        return;
      }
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
    };

    if (isExpanded) {
      mountDiff();
    }

    toggleBtn.addEventListener("click", () => {
      if (this.expandedPaths.has(item.path)) {
        this.expandedPaths.delete(item.path);
        toggleBtn.setText("▸");
        diffHost.empty();
      } else {
        this.expandedPaths.add(item.path);
        toggleBtn.setText("▾");
        mountDiff();
      }
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
