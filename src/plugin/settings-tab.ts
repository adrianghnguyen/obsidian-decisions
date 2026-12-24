import { Notice, PluginSettingTab, SecretComponent, Setting, type App } from "obsidian";
import type { TriageMode } from "../core/types";
import type DecisionsPlugin from "../main";
import {
  getBundledAgentSkill,
  installVaultAgentSkill,
  VAULT_AGENT_SKILL_PATH,
} from "./agent-skill";
import { RulesetFileModal, RulesetFileSuggest } from "./file-suggest";
import {
  createStarterRuleset,
  DEFAULT_AUTO_PARALLEL_WORKERS,
  DEFAULT_BULK_PARALLEL_THRESHOLD,
  getDeviceAutoRunEnabled,
  setDeviceAutoRunEnabled,
  YAML_OPERATOR_REFERENCE_GROUPS,
  YAML_SNIPPET_TEMPLATES,
  type BulkConcurrencySetting,
  type YamlOperatorExample,
} from "./settings";

export class DecisionsSettingTab extends PluginSettingTab {
  private readonly plugin: DecisionsPlugin;

  constructor(app: App, plugin: DecisionsPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl).setName("Gemini Decisions API").setHeading();

    new Setting(containerEl)
      .setName("Gemini API Key")
      .setDesc(
        "Select an Obsidian Keychain secret containing your Google AI Studio API key. Create or manage secrets in Settings → General → Keychain."
      )
      .addComponent((el) =>
        new SecretComponent(this.app, el)
          .setValue(this.plugin.settings.apiKeySecretId)
          .onChange(async (value) => {
            this.plugin.settings.apiKeySecretId = value ?? "gemini-api-key";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Default model")
      .setDesc("Overridden if `model:` is set in your ruleset note or YAML file.")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("gemini-decision-2", "gemini-decision-2 (recommended)")
          .addOption("gemini-decision-1", "gemini-decision-1")
          .setValue(this.plugin.settings.model)
          .onChange(async (value) => {
            this.plugin.settings.model = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl).setName("Ruleset configuration").setHeading();

    const validationContainer = containerEl.createDiv();
    let rulesetInputEl: HTMLInputElement | null = null;

    new Setting(containerEl)
      .setClass("decisions-settings-wrap")
      .setName("Ruleset file path")
      .setDesc(
        "Note in your vault containing your classification rules (.md or .yaml). Syncs across devices."
      )
      .addText((text) => {
        rulesetInputEl = text.inputEl;
        text
          .setPlaceholder("decision-plugin.md")
          .setValue(this.plugin.settings.rulesetPath)
          .onChange(async (value) => {
            this.plugin.settings.rulesetPath = value.trim() || "decision-plugin.md";
            await this.plugin.saveSettings();
            void this.plugin.refreshConfig();
          });

        new RulesetFileSuggest(this.app, text.inputEl, async (pickedPath) => {
          this.plugin.settings.rulesetPath = pickedPath;
          await this.plugin.saveSettings();
          void this.plugin.refreshConfig();
        });
      })
      .addButton((button) =>
        button.setButtonText("Browse").onClick(() => {
          new RulesetFileModal(this.app, async (pickedPath) => {
            this.plugin.settings.rulesetPath = pickedPath;
            if (rulesetInputEl) {
              rulesetInputEl.value = pickedPath;
            }
            await this.plugin.saveSettings();
            void this.plugin.refreshConfig();
          }).open();
        })
      );

    new Setting(containerEl)
      .setClass("decisions-settings-wrap")
      .setName("Ruleset actions")
      .setDesc(
        "Open your ruleset note, check for errors, or create a starter file."
      )
      .addButton((button) =>
        button
          .setButtonText("Open ruleset")
          .setCta()
          .onClick(async () => {
            const path = this.plugin.settings.rulesetPath.trim() || "decision-plugin.md";
            const existing = this.app.vault.getAbstractFileByPath(path);
            if (!existing) {
              new Notice(
                `No ruleset file found at "${path}". Click "Create example" to start one.`
              );
              return;
            }
            await this.app.workspace.openLinkText(path, "", true);
          })
      )
      .addButton((button) =>
        button.setButtonText("Check rules").onClick(async () => {
          validationContainer.empty();
          const result = await this.plugin.runner.loadConfig();
          const box = validationContainer.createDiv({
            cls: `decisions-settings-validation ${result.config ? "is-valid" : "is-invalid"}`,
          });
          if (result.config) {
            const names = Object.keys(result.config.rulesets);
            box.setText(
              `Valid ruleset file (${names.length} rulesets: ${names.join(", ")}).`
            );
          } else {
            box.createDiv({ text: "Validation errors:" });
            const ul = box.createEl("ul");
            for (const err of result.errors) {
              ul.createEl("li", { text: err });
            }
          }
        })
      )
      .addButton((button) =>
        button.setButtonText("Create example").onClick(async () => {
          const outcome = await createStarterRuleset(
            this.app,
            this.plugin.settings.rulesetPath
          );
          if (!outcome.created) {
            new Notice(`File already exists at "${outcome.path}".`);
            return;
          }
          await this.app.workspace.openLinkText(outcome.path, "", true);
          void this.plugin.refreshConfig();
          new Notice(`Created starter ruleset at "${outcome.path}".`);
        })
      );

    // Move validation output immediately below Ruleset actions
    containerEl.appendChild(validationContainer);

    // Copyable YAML templates for every rule type & filter block
    new Setting(containerEl).setName("YAML templates").setHeading();
    this.renderYamlTemplatesCard(containerEl);

    new Setting(containerEl).setName("Classification defaults").setHeading();

    new Setting(containerEl)
      .setName("When AI isn't confident")
      .setDesc(
        "Default fallback when a property falls below its confidence threshold. Skip keeps frontmatter clean; Flag adds needs_triage with suggestions; Best guesses applies the top guess anyway. Rulesets and individual fields can override this default via triage_mode."
      )
      .addDropdown((dropdown) =>
        dropdown
          .addOption("skip_flags", "Skip review flags (leave blank)")
          .addOption("write_flags", "Flag for review (below threshold)")
          .addOption("apply_best_guess", "Apply best guesses (below threshold)")
          .setValue(this.plugin.settings.defaultTriageMode)
          .onChange(async (value) => {
            this.plugin.settings.defaultTriageMode = value as TriageMode;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl).setName("Auto-run on edit").setHeading();

    const deviceAutoRunEnabled = getDeviceAutoRunEnabled();
    const cooldownNote = deviceAutoRunEnabled
      ? "Wait this many seconds after you stop editing a note before checking it automatically."
      : "Wait this many seconds after you stop editing (synced setting — currently paused on this device because auto-run is off).";

    const autoRunSetting = new Setting(containerEl)
      .setName("Auto-run on edit (this device only)")
      .setDesc(
        "Saved only on this device (not synced). Turn this on for one main desktop and leave other devices manual so they don't overwrite each other."
      );
    const cooldownSubrow = containerEl.createDiv({
      cls: `decisions-settings-subrow${deviceAutoRunEnabled ? "" : " is-muted"}`,
    });
    const cooldownSetting = new Setting(cooldownSubrow)
      .setName("Wait after editing (seconds)")
      .setDesc(cooldownNote)
      .addText((text) => {
        text.inputEl.setAttr("inputmode", "numeric");
        text
          .setPlaceholder("45")
          .setValue(String(this.plugin.settings.cooldownSeconds))
          .onChange(async (value) => {
            const parsed = Number.parseInt(value, 10);
            if (Number.isFinite(parsed) && parsed >= 0) {
              this.plugin.settings.cooldownSeconds = parsed;
              await this.plugin.saveSettings();
            }
          });
      });
    autoRunSetting.addToggle((toggle) =>
      toggle.setValue(deviceAutoRunEnabled).onChange((value) => {
        setDeviceAutoRunEnabled(value);
        cooldownSubrow.toggleClass("is-muted", !value);
        cooldownSetting.setDesc(
          value
            ? "Wait this many seconds after you stop editing a note before checking it automatically."
            : "Wait this many seconds after you stop editing (synced setting — currently paused on this device because auto-run is off)."
        );
        new Notice(
          value
            ? "Auto-run enabled on this device."
            : "Auto-run disabled on this device."
        );
      })
    );

    new Setting(containerEl).setName("Bulk runs").setHeading();

    new Setting(containerEl)
      .setName("Preview before applying to multiple notes")
      .setDesc(
        "Show a summary with value charts and diffs so you can approve changes before anything is written."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.requireBulkApproval)
          .onChange(async (value) => {
            this.plugin.settings.requireBulkApproval = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Default sample size")
      .setDesc(
        "Maximum notes checked per dry run. Larger folders can be processed a batch at a time."
      )
      .addDropdown((dropdown) => {
        const allowedLimits = [0, 5, 10, 20, 50, 100];
        const savedLimit = this.plugin.settings.defaultBulkBatchLimit;
        const normalizedLimit = allowedLimits.includes(savedLimit)
          ? savedLimit
          : savedLimit > 100
            ? 100
            : 10;
        dropdown
          .addOption("5", "5 notes")
          .addOption("10", "10 notes (recommended)")
          .addOption("20", "20 notes")
          .addOption("50", "50 notes")
          .addOption("100", "100 notes")
          .addOption("0", "All (uncapped)")
          .setValue(String(normalizedLimit))
          .onChange(async (value) => {
            const parsed = Number.parseInt(value, 10);
            if (Number.isFinite(parsed) && parsed >= 0) {
              this.plugin.settings.defaultBulkBatchLimit = parsed;
              await this.plugin.saveSettings();
            }
          });
      });

    const normalizedThreshold =
      Number.isFinite(this.plugin.settings.bulkParallelThreshold) &&
      this.plugin.settings.bulkParallelThreshold >= 1
        ? Math.floor(this.plugin.settings.bulkParallelThreshold)
        : DEFAULT_BULK_PARALLEL_THRESHOLD;

    const concurrencySetting = new Setting(containerEl)
      .setName("Bulk concurrency")
      .setDesc(
        `How many API requests can run in parallel during bulk runs. Auto uses ${DEFAULT_AUTO_PARALLEL_WORKERS} workers at ${normalizedThreshold}+ pending notes and steps down automatically on 429 rate limits.`
      );
    let autoOptionEl: HTMLOptionElement | null = null;
    concurrencySetting.addDropdown((dropdown) => {
      dropdown
        .addOption(
          "auto",
          `Auto (${DEFAULT_AUTO_PARALLEL_WORKERS} parallel at ${normalizedThreshold}+ notes)`
        )
        .addOption("1", "1 (sequential)")
        .addOption("2", "2 parallel")
        .addOption("4", "4 parallel")
        .addOption("6", "6 parallel")
        .addOption("8", "8 parallel")
        .setValue(this.plugin.settings.bulkConcurrency)
        .onChange(async (value) => {
          this.plugin.settings.bulkConcurrency = value as BulkConcurrencySetting;
          await this.plugin.saveSettings();
          this.display();
        });
      autoOptionEl = dropdown.selectEl.querySelector('option[value="auto"]');
    });

    if (this.plugin.settings.bulkConcurrency === "auto") {
      const thresholdSubrow = containerEl.createDiv({
        cls: "decisions-settings-subrow",
      });
      new Setting(thresholdSubrow)
        .setName("Parallel threshold (notes)")
        .setDesc(
          `Switch from sequential to ${DEFAULT_AUTO_PARALLEL_WORKERS} parallel requests automatically when a bulk run has at least this many pending notes.`
        )
        .addText((text) => {
          text.inputEl.setAttr("inputmode", "numeric");
          text
            .setPlaceholder(String(DEFAULT_BULK_PARALLEL_THRESHOLD))
            .setValue(String(normalizedThreshold))
            .onChange(async (value) => {
              const parsed = Number.parseInt(value, 10);
              if (Number.isFinite(parsed) && parsed >= 1) {
                this.plugin.settings.bulkParallelThreshold = parsed;
                concurrencySetting.setDesc(
                  `How many API requests can run in parallel during bulk runs. Auto uses ${DEFAULT_AUTO_PARALLEL_WORKERS} workers at ${parsed}+ pending notes and steps down automatically on 429 rate limits.`
                );
                if (autoOptionEl) {
                  autoOptionEl.textContent = `Auto (${DEFAULT_AUTO_PARALLEL_WORKERS} parallel at ${parsed}+ notes)`;
                }
                await this.plugin.saveSettings();
              }
            });
        });
    }

    new Setting(containerEl).setName("Agent & CLI integration").setHeading();

    new Setting(containerEl)
      .setClass("decisions-settings-wrap")
      .setName("Agent skill")
      .setDesc(
        `Install the bundled SKILL.md to ${VAULT_AGENT_SKILL_PATH} (auto-discovered vault-wide by AI agents). Pairs with \`obsidian decisions:help\`, \`decisions:validate\`, \`decisions:dry-run\`, and \`decisions:apply\`.`
      )
      .addButton((button) =>
        button.setButtonText("Install / Update skill").onClick(async () => {
          try {
            const outcome = await installVaultAgentSkill(this.app);
            new Notice(
              `${outcome.updated ? "Updated" : "Installed"} Agent Skill at ${outcome.path}`
            );
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            new Notice(`Failed to install Agent Skill: ${message}`);
          }
        })
      )
      .addButton((button) =>
        button.setButtonText("Copy skill").onClick(async () => {
          try {
            await navigator.clipboard.writeText(getBundledAgentSkill());
            new Notice("Copied Decisions Agent Skill to clipboard.");
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            new Notice(`Failed to copy skill: ${message}`);
          }
        })
      );

    new Setting(containerEl).setName("Advanced").setHeading();

    new Setting(containerEl)
      .setName("Debug logging")
      .setDesc(
        "Write detailed plugin activity to Obsidian's developer console for troubleshooting."
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.debugMode).onChange(async (value) => {
          this.plugin.settings.debugMode = value;
          await this.plugin.saveSettings();
        })
      );
  }

  private renderYamlTemplatesCard(containerEl: HTMLElement): void {
    const card = containerEl.createDiv({ cls: "decisions-yaml-card" });
    const tabsEl = card.createDiv({
      cls: "decisions-yaml-tabs",
      attr: { role: "tablist", "aria-label": "YAML rule templates" },
    });
    const panelId = "decisions-yaml-tabpanel";
    const panelEl = card.createDiv({
      cls: "decisions-yaml-panel",
      attr: { id: panelId, role: "tabpanel", tabindex: "0" },
    });
    const headerEl = panelEl.createDiv({ cls: "decisions-yaml-header" });
    const metaEl = headerEl.createDiv({ cls: "decisions-yaml-meta" });
    const summaryEl = metaEl.createDiv({ cls: "decisions-yaml-summary" });
    const hintEl = metaEl.createDiv({ cls: "decisions-yaml-hint" });

    let resetTimer: number | null = null;
    let activeTemplate = YAML_SNIPPET_TEMPLATES[0];

    const copyBtn = headerEl.createEl("button", {
      text: "Copy YAML",
      cls: "mod-cta decisions-yaml-copy-btn",
      attr: { type: "button" },
    });
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(activeTemplate.yaml);
        new Notice(`Copied ${activeTemplate.label} YAML template.`);
        copyBtn.setText("Copied!");
        if (resetTimer !== null) window.clearTimeout(resetTimer);
        resetTimer = window.setTimeout(() => {
          copyBtn.setText("Copy YAML");
          resetTimer = null;
        }, 1600);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        new Notice(`Failed to copy YAML: ${message}`);
      }
    });

    const preEl = panelEl.createEl("pre", { cls: "decisions-yaml-code" });
    const codeEl = preEl.createEl("code");
    this.renderYamlReferenceDisclosure(card);
    const tabBtns = new Map<string, HTMLButtonElement>();

    const selectTemplate = (templateId: string, focusTab = false): void => {
      const next =
        YAML_SNIPPET_TEMPLATES.find((t) => t.id === templateId) ??
        YAML_SNIPPET_TEMPLATES[0];
      activeTemplate = next;
      for (const [id, btn] of tabBtns.entries()) {
        const isActive = id === next.id;
        btn.toggleClass("is-active", isActive);
        btn.setAttr("aria-selected", String(isActive));
        btn.setAttr("tabindex", isActive ? "0" : "-1");
        if (isActive) {
          panelEl.setAttr("aria-labelledby", btn.id);
          if (focusTab) btn.focus();
        }
      }
      summaryEl.setText(next.summary);
      hintEl.setText(next.pasteHint);
      codeEl.setText(next.yaml);
      if (resetTimer !== null) {
        window.clearTimeout(resetTimer);
        resetTimer = null;
      }
      copyBtn.setText("Copy YAML");
    };

    YAML_SNIPPET_TEMPLATES.forEach((tpl, idx) => {
      const tabId = `decisions-yaml-tab-${tpl.id}`;
      const btn = tabsEl.createEl("button", {
        text: tpl.label,
        cls: "decisions-yaml-tab",
        attr: {
          id: tabId,
          type: "button",
          role: "tab",
          "aria-selected": "false",
          "aria-controls": panelId,
          tabindex: "-1",
        },
      });
      btn.addEventListener("click", () => selectTemplate(tpl.id));
      btn.addEventListener("keydown", (e: KeyboardEvent) => {
        const total = YAML_SNIPPET_TEMPLATES.length;
        let nextIdx = -1;
        if (e.key === "ArrowRight") nextIdx = (idx + 1) % total;
        else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + total) % total;
        else if (e.key === "Home") nextIdx = 0;
        else if (e.key === "End") nextIdx = total - 1;
        if (nextIdx >= 0) {
          e.preventDefault();
          selectTemplate(YAML_SNIPPET_TEMPLATES[nextIdx].id, true);
        }
      });
      tabBtns.set(tpl.id, btn);
    });

    selectTemplate(YAML_SNIPPET_TEMPLATES[0].id);
  }

  private renderYamlReferenceDisclosure(card: HTMLElement): void {
    const details = card.createEl("details", { cls: "decisions-yaml-ref" });
    const summary = details.createEl("summary", {
      cls: "decisions-yaml-ref-summary",
    });
    summary.createSpan({ text: "Operators & dependency rules" });
    summary.createSpan({
      cls: "decisions-yaml-ref-summary-hint",
      text: "Click chip for YAML",
    });

    const body = details.createDiv({ cls: "decisions-yaml-ref-body" });
    const grid = body.createEl("dl", { cls: "decisions-yaml-ref-grid" });

    const exampleBox = body.createDiv({ cls: "decisions-yaml-ref-example" });
    const exampleHeader = exampleBox.createDiv({
      cls: "decisions-yaml-ref-example-header",
    });
    const exampleMeta = exampleHeader.createDiv({
      cls: "decisions-yaml-ref-example-meta",
    });
    const exampleTitle = exampleMeta.createEl("code", {
      cls: "decisions-yaml-ref-example-title",
    });
    const exampleBadge = exampleMeta.createSpan({
      cls: "decisions-yaml-ref-badge",
    });
    const exampleNote = exampleMeta.createSpan({
      cls: "decisions-yaml-ref-example-note",
    });

    const allExamples = YAML_OPERATOR_REFERENCE_GROUPS.flatMap((g) => g.items);
    let activeExample: YamlOperatorExample = allExamples[0];
    let resetCopyTimer: number | null = null;

    const copyBtn = exampleHeader.createEl("button", {
      text: "Copy",
      cls: "decisions-yaml-ref-copy-btn",
      attr: { type: "button", "aria-label": "Copy YAML example" },
    });
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(activeExample.yaml);
        new Notice(`Copied ${activeExample.label} YAML example.`);
        copyBtn.setText("Copied!");
        if (resetCopyTimer !== null) window.clearTimeout(resetCopyTimer);
        resetCopyTimer = window.setTimeout(() => {
          copyBtn.setText("Copy");
          resetCopyTimer = null;
        }, 1400);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        new Notice(`Failed to copy YAML example: ${message}`);
      }
    });

    const examplePre = exampleBox.createEl("pre", {
      cls: "decisions-yaml-ref-example-code",
    });
    const exampleCode = examplePre.createEl("code");

    const chipBtns = new Map<string, HTMLButtonElement>();
    const selectExample = (example: YamlOperatorExample): void => {
      activeExample = example;
      for (const [id, btn] of chipBtns.entries()) {
        const isActive = id === example.id;
        btn.toggleClass("is-active", isActive);
        btn.setAttr("aria-pressed", String(isActive));
      }
      exampleTitle.setText(example.label);
      exampleBadge.setText(example.badge);
      exampleNote.setText(example.note);
      exampleCode.setText(example.yaml);
      copyBtn.setAttr("aria-label", `Copy ${example.label} YAML example`);
      if (resetCopyTimer !== null) {
        window.clearTimeout(resetCopyTimer);
        resetCopyTimer = null;
      }
      copyBtn.setText("Copy");
    };

    for (const group of YAML_OPERATOR_REFERENCE_GROUPS) {
      grid.createEl("dt", { text: group.label });
      const dd = grid.createEl("dd");
      for (const item of group.items) {
        const btn = dd.createEl("button", {
          cls: "decisions-yaml-ref-chip",
          text: item.label,
          attr: {
            type: "button",
            "aria-pressed": "false",
            title: `Preview and copy ${item.label} YAML example`,
          },
        });
        btn.addEventListener("click", () => selectExample(item));
        chipBtns.set(item.id, btn);
      }
    }

    selectExample(allExamples[0]);

    const rules = body.createEl("ul", { cls: "decisions-yaml-ref-rules" });
    const addRule = (parts: Array<string | { tag: "code" | "strong"; text: string }>) => {
      const li = rules.createEl("li");
      for (const part of parts) {
        if (typeof part === "string") {
          li.appendText(part);
        } else {
          li.createEl(part.tag, { text: part.text });
        }
      }
    };

    addRule([
      { tag: "code", text: "where" },
      " conditions are ANDed (global + ruleset) and fail closed when a property is missing — except ",
      { tag: "code", text: "exists: false" },
      ", ",
      { tag: "code", text: "not_contains" },
      ", and ",
      { tag: "code", text: "not_contains_any" },
      ".",
    ]);
    addRule([
      { tag: "code", text: "exclude_where" },
      " conditions are ORed and fail open when a property is missing (missing values never exclude a note).",
    ]);
    addRule([
      "Normalization: ",
      { tag: "code", text: "tags" },
      " strips ",
      { tag: "code", text: "#" },
      " and compares case-insensitively; wikilinks (",
      { tag: "code", text: "[[Target|Alias]]" },
      ") match ",
      { tag: "code", text: "Target" },
      ".",
    ]);
    addRule([
      { tag: "strong", text: "Inferred dependencies:" },
      " there is no ",
      { tag: "code", text: "depends_on" },
      " key. Referencing another ruleset's output field in a fail-closed ",
      { tag: "code", text: "where" },
      " clause automatically makes it an upstream prerequisite, surfacing ",
      { tag: "strong", text: "Needs backfill" },
      " and chained multi-stage runs.",
    ]);
  }
}
