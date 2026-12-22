import { Modal, TFile, type App } from "obsidian";
import { buildFrontmatterDiff } from "../../core/diff";
import type { DecisionsConfig, EvaluationPlan } from "../../core/types";
import type { DecisionsRunner } from "../runner";

export interface BuilderPreviewModalOptions {
  ruleTitle: string;
  rulesetId: string;
  draftConfig: DecisionsConfig;
  samplePaths: string[];
  runner: DecisionsRunner;
}

export class BuilderPreviewModal extends Modal {
  private sampleIndex = 0;
  private activeTab: "note" | "tech" = "note";
  private lastPlan: EvaluationPlan | null = null;
  private lastFrontmatter: Record<string, unknown> = {};
  private lastFile: TFile | null = null;
  private lastError: string | null = null;
  private loading = false;

  constructor(
    app: App,
    private readonly opts: BuilderPreviewModalOptions
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("decisions-builder-preview-modal");
    void this.runEvaluation();
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private async runEvaluation(): Promise<void> {
    this.loading = true;
    this.lastError = null;
    this.lastPlan = null;
    this.render();

    const path = this.opts.samplePaths[this.sampleIndex % this.opts.samplePaths.length];
    const abstract = this.app.vault.getAbstractFileByPath(path);
    if (!(abstract instanceof TFile)) {
      this.loading = false;
      this.lastError = `Could not open sample note "${path}".`;
      this.render();
      return;
    }

    this.lastFile = abstract;
    this.lastFrontmatter = {
      ...(this.app.metadataCache.getFileCache(abstract)?.frontmatter ?? {}),
    };

    try {
      const result = await this.opts.runner.evaluateFile(abstract, {
        config: this.opts.draftConfig,
        rulesetId: this.opts.rulesetId,
        force: true,
        ignoreFilters: true,
      });
      this.lastPlan = result.plans[0] ?? null;
      if (!this.lastPlan) {
        this.lastError = `No evaluation returned for "${abstract.basename}".`;
      }
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    } finally {
      this.loading = false;
      this.render();
    }
  }

  private render(): void {
    const el = this.contentEl;
    el.empty();

    const hdr = el.createDiv({ cls: "decisions-builder-preview-hdr" });
    hdr.createEl("h2", { text: `Preview: ${this.opts.ruleTitle}` });

    const subRow = hdr.createDiv({ cls: "decisions-builder-row-between decisions-builder-wrap" });
    const leftGroup = subRow.createDiv({ cls: "decisions-builder-label-row" });
    const currentPath =
      this.opts.samplePaths[this.sampleIndex % this.opts.samplePaths.length] ?? "";
    leftGroup.createSpan({
      cls: "decisions-builder-pill is-muted",
      text: currentPath.split("/").pop() ?? currentPath,
      attr: { title: currentPath },
    });
    if (this.opts.samplePaths.length > 1) {
      const nextBtn = leftGroup.createEl("button", {
        cls: "decisions-builder-btn is-sm",
        text: "Try another note",
        attr: { type: "button" },
      });
      nextBtn.disabled = this.loading;
      nextBtn.addEventListener("click", () => {
        this.sampleIndex = (this.sampleIndex + 1) % this.opts.samplePaths.length;
        void this.runEvaluation();
      });
    }

    const tabs = subRow.createDiv({ cls: "decisions-builder-segmented" });
    const noteBtn = tabs.createEl("button", {
      cls: `decisions-builder-seg-btn ${this.activeTab === "note" ? "is-active" : ""}`,
      text: "Note Preview",
      attr: { type: "button" },
    });
    noteBtn.addEventListener("click", () => {
      this.activeTab = "note";
      this.render();
    });
    const techBtn = tabs.createEl("button", {
      cls: `decisions-builder-seg-btn ${this.activeTab === "tech" ? "is-active" : ""}`,
      text: "Technical Details",
      attr: { type: "button" },
    });
    techBtn.addEventListener("click", () => {
      this.activeTab = "tech";
      this.render();
    });

    const body = el.createDiv({ cls: "decisions-builder-preview-body decisions-builder-stack" });

    if (this.loading) {
      body.createDiv({
        cls: "decisions-builder-empty-dashed",
        text: "Evaluating sample note with Gemini Decisions API…",
      });
    } else if (this.lastError) {
      body.createDiv({
        cls: "decisions-settings-validation is-invalid",
        text: this.lastError,
      });
    } else if (this.lastPlan) {
      const plan = this.lastPlan;
      if (this.activeTab === "note") {
        const willAdd = plan.fieldEvaluations.filter((e) => e.status === "apply").length;
        const risk = plan.fieldEvaluations.filter((e) => e.status === "risk_flagged").length;
        const triage = plan.fieldEvaluations.filter((e) => e.status === "triage").length;
        const kept = plan.fieldEvaluations.filter((e) => e.status === "skip_existing").length;
        const tags = plan.tagsToAdd.length;
        const parts = [
          willAdd ? `${willAdd} ${willAdd === 1 ? "property" : "properties"} will be added` : "",
          risk ? `${risk} safety ${risk === 1 ? "flag" : "flags"} raised` : "",
          triage ? `${triage} ${triage === 1 ? "needs" : "need"} your review` : "",
          kept ? `${kept} kept your edit` : "",
          tags ? `${tags} ${tags === 1 ? "tag" : "tags"} added` : "",
        ].filter(Boolean);
        body.createDiv({
          cls: "decisions-builder-summary-strip",
          text:
            parts.length > 0
              ? `${parts.join(", ")}. Nothing has been changed yet.`
              : "No changes proposed for this note.",
        });

        const propsCard = body.createDiv({ cls: "decisions-builder-card is-flush" });
        const propsHdr = propsCard.createDiv({ cls: "decisions-builder-props-card-hdr" });
        propsHdr.createSpan({ text: "Properties" });
        propsHdr.createSpan({ text: this.lastFile?.name ?? "" });

        const list = propsCard.createDiv({ cls: "decisions-builder-props-list" });
        for (const ev of plan.fieldEvaluations) {
          const row = list.createDiv({ cls: "decisions-builder-prop-preview-row" });
          const left = row.createDiv({ cls: "decisions-builder-prop-preview-left" });
          left.createSpan({ cls: "decisions-builder-muted decisions-builder-prop-name", text: ev.field });
          const displayVal =
            ev.proposedValue !== undefined
              ? String(ev.proposedValue)
              : ev.existingValue !== undefined
                ? String(ev.existingValue)
                : "—";
          left.createSpan({ cls: "decisions-builder-pill is-muted", text: displayVal });

          const right = row.createDiv({ cls: "decisions-builder-label-row" });
          const pct = Math.round(ev.probabilityOrConfidence * 100);
          if (ev.status === "risk_flagged") {
            right.createSpan({ cls: "decisions-builder-pill is-error", text: "Safety flag" });
            right.createSpan({ cls: "decisions-builder-muted", text: `${pct}% risk detected` });
          } else if (ev.status === "triage") {
            right.createSpan({ cls: "decisions-builder-pill is-warn", text: "Needs review" });
            right.createSpan({ cls: "decisions-builder-muted", text: `${pct}% sure` });
          } else if (ev.status === "skip_existing") {
            right.createSpan({ cls: "decisions-builder-pill is-muted", text: "Kept your edit" });
            right.createSpan({ cls: "decisions-builder-muted", text: "already filled in" });
          } else if (ev.status === "apply") {
            right.createSpan({ cls: "decisions-builder-pill is-ok", text: "Will add" });
            right.createSpan({ cls: "decisions-builder-muted", text: `${pct}% sure` });
          } else {
            right.createSpan({ cls: "decisions-builder-pill is-muted", text: ev.status });
          }
        }

        if (plan.tagEvaluations.length > 0) {
          const tRow = list.createDiv({ cls: "decisions-builder-prop-preview-row" });
          const tLeft = tRow.createDiv({ cls: "decisions-builder-prop-preview-left decisions-builder-wrap" });
          tLeft.createSpan({ cls: "decisions-builder-muted decisions-builder-prop-name", text: "tags" });
          if (plan.tagsToAdd.length > 0) {
            for (const t of plan.tagsToAdd) {
              tLeft.createSpan({ cls: "decisions-builder-pill is-primary", text: `#${t}` });
            }
          } else {
            tLeft.createSpan({ cls: "decisions-builder-muted", text: "No new tags matched" });
          }
        }
      } else {
        // Technical Details tab
        const tblWrap = body.createDiv({ cls: "decisions-builder-table-wrap" });
        const tbl = tblWrap.createEl("table", { cls: "decisions-builder-table" });
        const th = tbl.createEl("thead").createEl("tr");
        for (const col of ["Field", "Type", "Proposed", "Probability", "Threshold", "Status"]) {
          th.createEl("th", { text: col });
        }
        const tb = tbl.createEl("tbody");
        for (const ev of plan.fieldEvaluations) {
          const tr = tb.createEl("tr");
          tr.createEl("td", { cls: "decisions-builder-mono", text: ev.field });
          tr.createEl("td", { cls: "decisions-builder-mono decisions-builder-muted", text: ev.type });
          tr.createEl("td", {
            cls: "decisions-builder-mono",
            text: ev.proposedValue !== undefined ? String(ev.proposedValue) : "—",
          });
          tr.createEl("td", {
            cls: "decisions-builder-mono",
            text: `${Math.round(ev.probabilityOrConfidence * 100)}%`,
          });
          tr.createEl("td", {
            cls: "decisions-builder-mono decisions-builder-muted",
            text: `${ev.isFlagAbove ? "flag ≥ " : "≥ "}${Math.round(ev.thresholdUsed * 100)}%`,
          });
          tr.createEl("td", { text: ev.status });
        }

        const diffLines = buildFrontmatterDiff(this.lastFrontmatter, [plan]);
        body.createDiv({
          cls: "decisions-builder-label-sm",
          text: "Proposed YAML Frontmatter Diff",
        });
        const pre = body.createEl("pre", { cls: "decisions-builder-yaml-pre decisions-builder-diff-box" });
        for (const d of diffLines) {
          const prefix = d.kind === "add" ? "+ " : d.kind === "remove" ? "- " : "  ";
          pre.createDiv({
            cls: `decisions-builder-diff-line is-${d.kind}`,
            text: `${prefix}${d.text}`,
          });
        }
      }
    }

    const footer = el.createDiv({ cls: "decisions-builder-preview-footer" });
    footer.createSpan({
      cls: "decisions-builder-muted",
      text: "Dry run preview — nothing in your vault was modified.",
    });
    const doneBtn = footer.createEl("button", {
      cls: "decisions-builder-btn is-primary",
      text: "Done",
      attr: { type: "button" },
    });
    doneBtn.addEventListener("click", () => this.close());
  }
}
