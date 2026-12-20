import { Notice, Plugin, TFile } from "obsidian";
import { buildLiveAgentGuide } from "./plugin/agent-skill";
import {
  BulkDryRunProgressModal,
  BulkReviewModal,
  BulkRunConfigModal,
} from "./plugin/bulk-modals";
import { registerDecisionsCliHandlers } from "./plugin/cli-handlers";
import { DecisionsPreviewModal } from "./plugin/preview-modal";
import { DecisionsRunner } from "./plugin/runner";
import {
  DEFAULT_SETTINGS,
  getDeviceAutoRunEnabled,
  type DecisionsPluginSettings,
} from "./plugin/settings";
import { DecisionsSettingTab } from "./plugin/settings-tab";

export default class DecisionsPlugin extends Plugin {
  settings: DecisionsPluginSettings = { ...DEFAULT_SETTINGS };
  runner!: DecisionsRunner;
  private statusBarEl: HTMLElement | null = null;
  private readonly modifyTimers = new Map<string, ReturnType<typeof setTimeout>>();

  async onload(): Promise<void> {
    await this.loadSettings();
    this.runner = new DecisionsRunner(this.app, () => this.settings);

    this.addSettingTab(new DecisionsSettingTab(this.app, this));
    this.statusBarEl = this.addStatusBarItem();
    this.setStatus("Decisions: idle");
    registerDecisionsCliHandlers(this);

    this.addCommand({
      id: "classify-active-preview",
      name: "Classify active note (dry-run preview)",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
        if (!checking) {
          void this.previewActiveFile(file, false);
        }
        return true;
      },
    });

    this.addCommand({
      id: "classify-active-apply",
      name: "Classify active note (apply now)",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
        if (!checking) {
          void this.applyActiveFile(file);
        }
        return true;
      },
    });

    this.addCommand({
      id: "classify-active-force",
      name: "Force re-classify active note (preview)",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
        if (!checking) {
          void this.previewActiveFile(file, true);
        }
        return true;
      },
    });

    this.addCommand({
      id: "run-incremental-catchup",
      name: "Run incremental catch-up across vault",
      callback: () => {
        void this.runCatchUp();
      },
    });

    this.addCommand({
      id: "bulk-classify-backfill",
      name: "Bulk classify / backfill (dry-run & approve)…",
      callback: () => {
        void this.openBulkConfigModal();
      },
    });

    this.registerEvent(
      this.app.vault.on("modify", (abstractFile) => {
        if (!(abstractFile instanceof TFile) || abstractFile.extension !== "md") {
          return;
        }
        if (!getDeviceAutoRunEnabled()) {
          return;
        }
        this.scheduleAutoRun(abstractFile);
      })
    );
  }

  onunload(): void {
    for (const timer of this.modifyTimers.values()) {
      clearTimeout(timer);
    }
    this.modifyTimers.clear();
  }

  async loadSettings(): Promise<void> {
    const saved = (await this.loadData()) as Partial<DecisionsPluginSettings> | null;
    this.settings = { ...DEFAULT_SETTINGS, ...(saved ?? {}) };
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  async getAgentGuide(): Promise<{
    markdown: string;
    json: Record<string, unknown>;
  }> {
    const loaded = await this.runner.loadConfig();
    const rulesets = loaded.config
      ? Object.entries(loaded.config.rulesets).map(([id, r]) => ({
          id,
          glob: r.glob,
          version: r.version,
        }))
      : [];
    return buildLiveAgentGuide({
      version: this.manifest.version,
      rulesetPath: this.settings.rulesetPath,
      model: loaded.config?.model ?? this.settings.model,
      rulesets,
      configErrors: loaded.config ? [] : loaded.errors,
      configExists: loaded.exists,
    });
  }

  private setStatus(text: string): void {
    this.statusBarEl?.setText(text);
  }

  private async previewActiveFile(file: TFile, force: boolean): Promise<void> {
    this.setStatus(`Decisions: evaluating ${file.basename}...`);
    try {
      const result = await this.runner.evaluateFile(file, { force });
      this.setStatus("Decisions: idle");
      new DecisionsPreviewModal(this.app, result, async () => {
        await this.runner.applyPlans(file, result.plans);
      }).open();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.setStatus("Decisions: error");
      new Notice(`Decisions error: ${message}`);
    }
  }

  private async applyActiveFile(file: TFile): Promise<void> {
    this.setStatus(`Decisions: classifying ${file.basename}...`);
    try {
      const result = await this.runner.evaluateFile(file);
      if (result.skippedReason === "no_match") {
        new Notice("No ruleset matched this note.");
      } else if (result.skippedReason === "decisions_skip") {
        new Notice("Skipped: note has decisions_skip: true.");
      } else if (result.skippedReason === "filtered_out") {
        new Notice("Skipped by ruleset exclusion/filter rules.");
      } else if (result.skippedReason === "up_to_date") {
        new Notice("Already up to date for all matching rulesets.");
      } else {
        await this.runner.applyPlans(file, result.plans);
        new Notice(`Applied ${result.plans.length} ruleset(s) to ${file.basename}.`);
      }
      this.setStatus("Decisions: idle");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.setStatus("Decisions: error");
      new Notice(`Decisions error: ${message}`);
    }
  }

  private async openBulkConfigModal(): Promise<void> {
    try {
      const loaded = await this.runner.loadConfig();
      if (!loaded.config) {
        new Notice(`Decisions config error: ${loaded.errors.join("; ")}`);
        return;
      }
      const config = loaded.config;
      new BulkRunConfigModal(
        this.app,
        this.runner,
        config,
        this.settings.defaultBulkBatchLimit,
        (options) => {
          new BulkDryRunProgressModal(
            this.app,
            this.runner,
            config,
            options,
            (result) => {
              this.setStatus("Decisions: idle");
              new BulkReviewModal(this.app, this.runner, result).open();
            }
          ).open();
        }
      ).open();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      new Notice(`Decisions error: ${message}`);
    }
  }

  private async runCatchUp(): Promise<void> {
    if (this.settings.requireBulkApproval) {
      try {
        const loaded = await this.runner.loadConfig();
        if (!loaded.config) {
          new Notice(`Decisions config error: ${loaded.errors.join("; ")}`);
          return;
        }
        const config = loaded.config;
        new BulkDryRunProgressModal(
          this.app,
          this.runner,
          config,
          {
            limit: this.settings.defaultBulkBatchLimit,
            force: false,
          },
          (result) => {
            this.setStatus("Decisions: idle");
            if (result.items.length === 0 && result.errors.length === 0) {
              new Notice(
                `Decisions catch-up: nothing pending (${result.skippedUpToDate} up to date, ${result.skippedFiltered} filtered, ${result.skippedCooldown} cooling down).`
              );
              return;
            }
            new BulkReviewModal(this.app, this.runner, result).open();
          }
        ).open();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        new Notice(`Decisions catch-up failed: ${message}`);
      }
      return;
    }

    this.setStatus("Decisions: scanning vault...");
    try {
      const summary = await this.runner.runIncrementalCatchUp({
        onProgress: (done, total) => {
          this.setStatus(`Decisions: ${done}/${total}`);
        },
      });
      this.setStatus("Decisions: idle");
      const msg =
        `Decisions catch-up: ${summary.processed} updated, ` +
        `${summary.skippedUpToDate} up to date, ` +
        `${summary.skippedFiltered} filtered, ` +
        `${summary.skippedCooldown} cooling down, ` +
        `${summary.errors.length} errors.`;
      new Notice(msg, 6000);
      if (summary.errors.length > 0 && this.settings.debugMode) {
        console.warn("[obsidian-decisions] catch-up errors:", summary.errors);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.setStatus("Decisions: error");
      new Notice(`Decisions catch-up failed: ${message}`);
    }
  }

  private scheduleAutoRun(file: TFile): void {
    const existing = this.modifyTimers.get(file.path);
    if (existing) {
      clearTimeout(existing);
    }
    const delayMs = Math.max(5, this.settings.cooldownSeconds) * 1000;
    const timer = setTimeout(() => {
      this.modifyTimers.delete(file.path);
      void this.runAutoClassify(file);
    }, delayMs);
    this.modifyTimers.set(file.path, timer);
  }

  private async runAutoClassify(file: TFile): Promise<void> {
    if (!getDeviceAutoRunEnabled()) {
      return;
    }
    try {
      const result = await this.runner.evaluateFile(file);
      if (result.plans.length > 0) {
        await this.runner.applyPlans(file, result.plans);
        if (this.settings.debugMode) {
          console.debug(
            `[obsidian-decisions] auto-applied ${result.plans.length} plan(s) to ${file.path}`
          );
        }
      }
    } catch (err) {
      if (this.settings.debugMode) {
        console.warn(`[obsidian-decisions] auto-run failed for ${file.path}:`, err);
      }
    }
  }
}
