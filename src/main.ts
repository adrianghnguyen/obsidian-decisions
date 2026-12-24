import { Notice, Plugin, TFile, type App } from "obsidian";
import {
  DecisionsAbortError,
  isFatalDecisionsError,
} from "./core/decisions-client";
import { applyDefaultTriageModes } from "./core/diff";
import { buildLiveAgentGuide } from "./plugin/agent-skill";
import { AutoRunQueue } from "./plugin/auto-run-queue";
import {
  BulkApplyProgressModal,
  BulkDryRunProgressModal,
  BulkReviewModal,
  BulkRunConfigModal,
  ChainedBulkApplyProgressModal,
} from "./plugin/bulk-modals";
import { registerDecisionsCliHandlers } from "./plugin/cli-handlers";
import { DecisionsPreviewModal } from "./plugin/preview-modal";
import {
  RulesetPickerModal,
  RulesetPopover,
  type RulesetPanelActions,
  type RulesetPanelState,
} from "./plugin/ruleset-popover";
import { DecisionsRunner, type LoadConfigResult } from "./plugin/runner";
import {
  createStarterRuleset,
  DEFAULT_SETTINGS,
  getDeviceAutoRunEnabled,
  resolveApiKey,
  type DecisionsPluginSettings,
} from "./plugin/settings";
import { DecisionsSettingTab } from "./plugin/settings-tab";

const CONFIG_RELOAD_DEBOUNCE_MS = 400;

export default class DecisionsPlugin extends Plugin {
  settings: DecisionsPluginSettings = { ...DEFAULT_SETTINGS };
  runner!: DecisionsRunner;
  private statusBarEl: HTMLElement | null = null;
  private activePopover: RulesetPopover | null = null;
  private cachedConfig: LoadConfigResult | null = null;
  private activeJobText: string | null = null;
  private configReloadTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly modifyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private autoRunQueue: AutoRunQueue<TFile> | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.runner = new DecisionsRunner(this.app, () => this.settings);
    this.autoRunQueue = new AutoRunQueue<TFile>({
      process: (file, signal) => this.runAutoClassify(file, signal),
      isFatalError: isFatalDecisionsError,
      onFatalError: (err, droppedCount) => {
        const detail = err instanceof Error ? err.message : String(err);
        const suffix =
          droppedCount > 0 ? ` Cleared ${droppedCount} queued note(s).` : "";
        new Notice(`Decisions auto-run paused: ${detail}.${suffix}`, 10_000);
      },
      onError: (file, err) => {
        if (this.settings.debugMode) {
          console.warn(`[obsidian-decisions] auto-run failed for ${file.path}:`, err);
        }
      },
    });

    this.addSettingTab(new DecisionsSettingTab(this.app, this));
    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass("decisions-status-bar");
    this.statusBarEl.setAttr("aria-label", "Open Decisions rulesets");
    this.statusBarEl.setText("Decisions");
    this.statusBarEl.addEventListener("click", () => {
      void this.toggleStatusBarPopover();
    });

    registerDecisionsCliHandlers(this);

    // 3 focused commands (A5): full parity with desktop status-bar popover,
    // including mobile where no status bar exists.
    this.addCommand({
      id: "run-ruleset",
      name: "Open Decisions panel",
      callback: () => {
        void this.openRulesetPickerModal();
      },
    });

    this.addCommand({
      id: "classify-active",
      name: "Classify current note (preview)",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
        if (!checking) {
          void this.previewActiveFile(file);
        }
        return true;
      },
    });

    this.addCommand({
      id: "open-ruleset-note",
      name: "Open rules note",
      callback: () => {
        void this.openRulesetNote();
      },
    });

    this.addCommand({
      id: "init-ruleset",
      name: "Create starter rules note",
      callback: () => {
        void this.initRuleset();
      },
    });

    // Warm config once layout & metadataCache are ready.
    this.app.workspace.onLayoutReady(() => {
      void this.refreshConfig();
    });

    // Live refresh (A6): debounced reload on ruleset file edits.
    this.registerEvent(
      this.app.vault.on("modify", (abstractFile) => {
        if (!(abstractFile instanceof TFile)) {
          return;
        }
        if (abstractFile.path === this.settings.rulesetPath) {
          this.scheduleConfigReload();
        }
        if (abstractFile.extension === "md" && getDeviceAutoRunEnabled()) {
          this.scheduleAutoRun(abstractFile);
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("create", (abstractFile) => {
        if (abstractFile.path === this.settings.rulesetPath) {
          this.scheduleConfigReload();
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("delete", (abstractFile) => {
        if (abstractFile.path === this.settings.rulesetPath) {
          this.scheduleConfigReload();
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("rename", (abstractFile, oldPath) => {
        if (
          abstractFile.path === this.settings.rulesetPath ||
          oldPath === this.settings.rulesetPath
        ) {
          this.scheduleConfigReload();
        }
      })
    );

    // Sync active-note badge on tab switch or frontmatter change.
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        this.updateStatusBar();
      })
    );

    this.registerEvent(
      this.app.metadataCache.on("changed", (file) => {
        const active = this.app.workspace.getActiveFile();
        if (active && file.path === active.path) {
          this.updateStatusBar();
        }
      })
    );
  }

  onunload(): void {
    this.activePopover?.close();
    this.activePopover = null;
    if (this.configReloadTimer) {
      clearTimeout(this.configReloadTimer);
      this.configReloadTimer = null;
    }
    for (const timer of this.modifyTimers.values()) {
      clearTimeout(timer);
    }
    this.modifyTimers.clear();
    this.autoRunQueue?.dispose();
    this.autoRunQueue = null;
  }

  async loadSettings(): Promise<void> {
    const saved = (await this.loadData()) as Record<string, unknown> | null;
    if (saved) {
      delete saved.bulkConcurrency;
      delete saved.bulkParallelThreshold;
    }
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...((saved as Partial<DecisionsPluginSettings> | null) ?? {}),
    };
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  async refreshConfig(): Promise<LoadConfigResult> {
    const loaded = await this.runner.loadConfig();
    if (loaded.config) {
      await this.runner.getRuleHashes(loaded.config);
    }
    this.cachedConfig = loaded;
    this.updateStatusBar();
    return loaded;
  }

  private scheduleConfigReload(): void {
    if (this.configReloadTimer) {
      clearTimeout(this.configReloadTimer);
    }
    this.configReloadTimer = setTimeout(() => {
      this.configReloadTimer = null;
      void this.refreshConfig();
    }, CONFIG_RELOAD_DEBOUNCE_MS);
  }

  private setJobStatus(text: string | null): void {
    this.activeJobText = text;
    this.updateStatusBar();
  }

  private updateStatusBar(): void {
    const el = this.statusBarEl;
    if (!el) return;

    el.removeClass("is-match", "is-error");

    if (this.activeJobText) {
      el.setText(`Decisions · ${this.activeJobText}`);
      el.setAttr("title", this.activeJobText);
      return;
    }

    const loaded = this.cachedConfig;
    if (!loaded) {
      el.setText("Decisions");
      el.setAttr("title", "Click to open Decisions rulesets");
      return;
    }

    if (!loaded.exists) {
      el.setText("Decisions · setup");
      el.setAttr("title", "No rules note found — click to set up");
      return;
    }

    if (!loaded.config) {
      el.addClass("is-error");
      el.setText("Decisions · !");
      el.setAttr("title", loaded.errors[0] ?? "Problem in your rules note — click to see details");
      return;
    }

    const activeFile = this.app.workspace.getActiveFile();
    const statuses = this.runner.getActiveFileRulesetStatuses(
      activeFile,
      loaded.config,
      { includeCounts: false }
    );
    this.renderStatusBarFromStatuses(el, statuses);

    if (activeFile) {
      const targetPath = activeFile.path;
      const targetConfig = loaded.config;
      void this.runner
        .getActiveFileRulesetStatusesAsync(activeFile, targetConfig, {
          includeCounts: false,
        })
        .then((asyncStatuses) => {
          const current = this.app.workspace.getActiveFile();
          if (
            this.activeJobText ||
            !current ||
            current.path !== targetPath ||
            this.cachedConfig?.config !== targetConfig
          ) {
            return;
          }
          el.removeClass("is-match", "is-error");
          this.renderStatusBarFromStatuses(el, asyncStatuses);
        })
        .catch(() => {
          // Ignore background status-bar hash errors
        });
    }
  }

  private renderStatusBarFromStatuses(
    el: HTMLElement,
    statuses: ReturnType<DecisionsRunner["getActiveFileRulesetStatuses"]>
  ): void {
    if (statuses.length === 0) {
      el.setText("Decisions · setup");
      el.setAttr("title", "No rulesets defined yet");
      return;
    }

    const matchCount = statuses.filter(
      (s) =>
        s.activeState === "new" ||
        s.activeState === "note_changed" ||
        s.activeState === "rule_changed"
    ).length;
    if (matchCount > 0) {
      el.addClass("is-match");
      el.setText(
        `Decisions · ${matchCount} ${matchCount === 1 ? "match" : "matches"}`
      );
      el.setAttr(
        "title",
        `${matchCount} ${matchCount === 1 ? "ruleset is" : "rulesets are"} ready to run on this note`
      );
      return;
    }

    const hasUpToDate = statuses.some((s) => s.activeState === "up_to_date");
    if (hasUpToDate) {
      el.setText("Decisions · checked");
      el.setAttr("title", "This note has already been checked by all matching rulesets");
      return;
    }

    const hasFiltered = statuses.some(
      (s) => s.activeState === "filtered_out" || s.activeState === "opt_out"
    );
    if (hasFiltered) {
      el.setText("Decisions · skipped");
      el.setAttr("title", "This note is in a watched folder, but your rule filters skipped it");
      return;
    }

    el.setText(
      `Decisions · ${statuses.length} ${statuses.length === 1 ? "rule" : "rules"}`
    );
    el.setAttr("title", "Click to view and run Decisions rulesets");
  }

  private async buildPanelState(): Promise<RulesetPanelState> {
    const loaded = await this.refreshConfig();
    const activeFile = this.app.workspace.getActiveFile();
    const statuses = loaded.config
      ? await this.runner.getActiveFileRulesetStatusesAsync(activeFile, loaded.config, {
          includeCounts: true,
        })
      : [];
    return {
      rulesetPath: this.settings.rulesetPath,
      activeFile,
      config: loaded.config,
      configExists: loaded.exists,
      hasApiKey: Boolean(resolveApiKey(this.app, this.settings.apiKeySecretId)),
      errors: loaded.errors,
      statuses,
    };
  }

  private buildPanelActions(): RulesetPanelActions {
    return {
      onPreviewActive: (rulesetId) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) {
          new Notice("Open a note first to preview this ruleset.");
          return;
        }
        void this.previewActiveFile(file, rulesetId ? { rulesetId } : undefined);
      },
      onApplyActive: (rulesetId) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) {
          new Notice("Open a note first to apply this ruleset.");
          return;
        }
        void this.applyActiveFile(file, rulesetId ? { rulesetId } : undefined);
      },
      onForcePreviewActive: (rulesetId) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) {
          new Notice("Open a note first to preview this ruleset.");
          return;
        }
        void this.previewActiveFile(file, {
          ...(rulesetId ? { rulesetId } : {}),
          force: true,
          ignoreFilters: true,
        });
      },
      onOpenBulk: (rulesetId) => {
        void this.openBulkConfigModal(rulesetId);
      },
      onInitRuleset: () => {
        void this.initRuleset();
      },
      onOpenRulesetNote: () => {
        void this.openRulesetNote();
      },
      onValidate: () => {
        void this.validateRulesetsNotice();
      },
      onOpenSettings: () => {
        const appWithSetting = this.app as App & {
          setting?: { open(): void; openTabById(id: string): void };
        };
        appWithSetting.setting?.open();
        appWithSetting.setting?.openTabById(this.manifest.id);
      },
    };
  }

  private async toggleStatusBarPopover(): Promise<void> {
    if (this.activePopover) {
      this.activePopover.close();
      this.activePopover = null;
      return;
    }
    if (!this.statusBarEl) {
      await this.openRulesetPickerModal();
      return;
    }
    const state = await this.buildPanelState();
    const popover = new RulesetPopover(
      this.statusBarEl,
      state,
      this.buildPanelActions(),
      () => {
        if (this.activePopover === popover) {
          this.activePopover = null;
        }
      }
    );
    this.activePopover = popover;
    popover.open();
  }

  private async openRulesetPickerModal(): Promise<void> {
    const state = await this.buildPanelState();
    new RulesetPickerModal(this.app, state, this.buildPanelActions()).open();
  }

  private async initRuleset(): Promise<void> {
    try {
      const res = await createStarterRuleset(this.app, this.settings.rulesetPath);
      await this.app.workspace.openLinkText(res.path, "", false);
      await this.refreshConfig();
      new Notice(
        res.created
          ? `Created starter rules note at "${res.path}".`
          : `Rules note already exists at "${res.path}" — opened it.`
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      new Notice(`Couldn't create starter rules note: ${message}`);
    }
  }

  private async openRulesetNote(): Promise<void> {
    const path = this.settings.rulesetPath;
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (!existing) {
      new Notice(
        `Rules note not found at "${path}". Create or pick one in Settings → Decisions.`
      );
      return;
    }
    await this.app.workspace.openLinkText(path, "", false);
  }

  private async validateRulesetsNotice(): Promise<void> {
    const loaded = await this.refreshConfig();
    if (loaded.config) {
      const ids = Object.keys(loaded.config.rulesets);
      new Notice(
        `Decisions: your rules look good (${ids.length} ${ids.length === 1 ? "rule" : "rules"}: ${ids.join(", ")}).`
      );
    } else {
      new Notice(`Problem in your rules note:\n${loaded.errors.join("\n")}`, 8000);
    }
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

  private async previewActiveFile(
    file: TFile,
    options?: {
      rulesetId?: string;
      force?: boolean;
      ignoreFilters?: boolean;
      existingMode?: "respect_rules" | "review_overwrites" | "overwrite_changed";
    }
  ): Promise<void> {
    this.setJobStatus(`checking ${file.basename}…`);
    try {
      const result = await this.runner.evaluateFile(file, {
        ...options,
        onRetry: (info) => {
          const seconds = Math.max(1, Math.ceil(info.delayMs / 1000));
          this.setJobStatus(
            `retrying ${file.basename} in ${seconds}s (${info.attempt}/${info.maxAttempts})…`
          );
        },
      });
      this.setJobStatus(null);
      const isAlreadyShowingProposals =
        options?.existingMode === "review_overwrites" ||
        options?.existingMode === "overwrite_changed";
      new DecisionsPreviewModal(
        this.app,
        result,
        async (plansToApply) => {
          await this.runner.applyPlans(file, plansToApply);
          this.updateStatusBar();
        },
        {
          onForcePreview:
            options?.force && options?.ignoreFilters
              ? undefined
              : () => {
                  void this.previewActiveFile(file, {
                    rulesetId: options?.rulesetId,
                    force: true,
                    ignoreFilters: true,
                    existingMode: options?.existingMode,
                  });
                },
          onReevaluateProposals: isAlreadyShowingProposals
            ? undefined
            : () => {
                void this.previewActiveFile(file, {
                  rulesetId: options?.rulesetId,
                  force: true,
                  ignoreFilters: options?.ignoreFilters,
                  existingMode: "review_overwrites",
                });
              },
          onSaveThreshold: async (rulesetId, newThreshold, field) => {
            const res = await this.runner.updateRulesetThreshold(
              rulesetId,
              newThreshold,
              field
            );
            if (res.saved) {
              void this.refreshConfig();
            }
            return res;
          },
        }
      ).open();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.setJobStatus(null);
      new Notice(`Decisions error: ${message}`);
    }
  }

  private async applyActiveFile(
    file: TFile,
    options?: { rulesetId?: string }
  ): Promise<void> {
    this.setJobStatus(`classifying ${file.basename}...`);
    try {
      const result = await this.runner.evaluateFile(file, {
        ...options,
        onRetry: (info) => {
          const seconds = Math.max(1, Math.ceil(info.delayMs / 1000));
          this.setJobStatus(
            `retrying ${file.basename} in ${seconds}s (${info.attempt}/${info.maxAttempts})…`
          );
        },
      });
      if (result.skippedReason === "no_match") {
        new Notice("No ruleset matched this note.");
      } else if (result.skippedReason === "decisions_skip") {
        new Notice("Skipped: this note has decisions_skip turned on in its Properties.");
      } else if (result.skippedReason === "filtered_out") {
        new Notice("Skipped by your rule filters.");
      } else if (result.skippedReason === "up_to_date") {
        new Notice("This note is already checked and up to date.");
      } else {
        await this.runner.applyPlans(file, applyDefaultTriageModes(result.plans));
        new Notice(`Applied ${result.plans.length} ruleset(s) to ${file.basename}.`);
      }
      this.setJobStatus(null);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.setJobStatus(null);
      new Notice(`Decisions error: ${message}`);
    }
  }

  private async openBulkConfigModal(initialRulesetId?: string): Promise<void> {
    try {
      const loaded = await this.refreshConfig();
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
        this.settings.defaultTriageMode,
        (options) => {
          const onContinueToRuleset = (downstreamId: string) => {
            void this.openBulkConfigModal(downstreamId);
          };
          if (options.chainedStageOrder && options.chainedStageOrder.length > 1) {
            this.setJobStatus("running multi-step rules…");
            new ChainedBulkApplyProgressModal(
              this.app,
              this.runner,
              config,
              options,
              options.chainedStageOrder,
              () => {
                this.setJobStatus(null);
                void this.refreshConfig();
              }
            ).open();
            return;
          }
          if (options.skipDryRun) {
            this.setJobStatus("applying classifications…");
            new BulkApplyProgressModal(
              this.app,
              this.runner,
              config,
              { runOptions: options },
              () => {
                this.setJobStatus(null);
                void this.refreshConfig();
              },
              onContinueToRuleset
            ).open();
            return;
          }
          this.setJobStatus("checking notes…");
          new BulkDryRunProgressModal(
            this.app,
            this.runner,
            config,
            options,
            (result) => {
              this.setJobStatus(null);
              new BulkReviewModal(
                this.app,
                this.runner,
                result,
                config,
                options,
                () => {
                  void this.refreshConfig();
                },
                onContinueToRuleset
              ).open();
            }
          ).open();
        },
        initialRulesetId
      ).open();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.setJobStatus(null);
      new Notice(`Decisions error: ${message}`);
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
      this.autoRunQueue?.enqueue(file.path, file);
    }, delayMs);
    this.modifyTimers.set(file.path, timer);
  }

  private async runAutoClassify(file: TFile, signal: AbortSignal): Promise<void> {
    if (!getDeviceAutoRunEnabled() || signal.aborted) {
      return;
    }
    try {
      const result = await this.runner.evaluateFile(file, { signal });
      if (signal.aborted) {
        return;
      }
      if (result.plans.length > 0) {
        await this.runner.applyPlans(file, applyDefaultTriageModes(result.plans));
        this.updateStatusBar();
        if (this.settings.debugMode) {
          console.debug(
            `[obsidian-decisions] auto-applied ${result.plans.length} plan(s) to ${file.path}`
          );
        }
      }
    } catch (err) {
      if (err instanceof DecisionsAbortError || signal.aborted) {
        return;
      }
      throw err;
    }
  }
}
