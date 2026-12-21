import { Notice, PluginSettingTab, SecretComponent, Setting, type App } from "obsidian";
import type DecisionsPlugin from "../main";
import {
  getBundledAgentSkill,
  installVaultAgentSkill,
  VAULT_AGENT_SKILL_PATH,
} from "./agent-skill";
import { RulesetFileModal, RulesetFileSuggest } from "./file-suggest";
import {
  getDeviceAutoRunEnabled,
  setDeviceAutoRunEnabled,
  STARTER_RULESET_MARKDOWN,
  STARTER_RULESET_YAML,
} from "./settings";

async function ensureParentFolders(app: App, filePath: string): Promise<void> {
  const parts = filePath.split("/").slice(0, -1).filter(Boolean);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (!app.vault.getAbstractFileByPath(current)) {
      await app.vault.createFolder(current);
    }
  }
}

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
      .setName("Ruleset file path")
      .setDesc(
        "Vault-relative path to a Markdown note (.md with fenced ```yaml``` blocks) or raw .yaml file. Syncs with your vault."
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
      )
      .addButton((button) =>
        button.setButtonText("Validate").onClick(async () => {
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
          const path = this.plugin.settings.rulesetPath.trim() || "decision-plugin.md";
          const existing = this.app.vault.getAbstractFileByPath(path);
          if (existing) {
            new Notice(`File already exists at "${path}".`);
            return;
          }
          await ensureParentFolders(this.app, path);
          const lower = path.toLowerCase();
          const starter =
            lower.endsWith(".yaml") || lower.endsWith(".yml")
              ? STARTER_RULESET_YAML
              : STARTER_RULESET_MARKDOWN;
          await this.app.vault.create(path, starter);
          await this.app.workspace.openLinkText(path, "", true);
          new Notice(`Created starter ruleset at "${path}".`);
        })
      );

    // Move validation output immediately below the ruleset path setting
    containerEl.appendChild(validationContainer);

    new Setting(containerEl).setName("Automation & multi-device safety").setHeading();

    new Setting(containerEl)
      .setName("Auto-run on edit (this device only)")
      .setDesc(
        "Stored locally in localStorage — NOT synced via data.json. Enable on one primary desktop and keep secondary/mobile devices manual-only to avoid simultaneous sync races."
      )
      .addToggle((toggle) =>
        toggle.setValue(getDeviceAutoRunEnabled()).onChange((value) => {
          setDeviceAutoRunEnabled(value);
          new Notice(
            value
              ? "Auto-run enabled on this device."
              : "Auto-run disabled on this device."
          );
        })
      );

    new Setting(containerEl)
      .setName("Edit cooldown (seconds)")
      .setDesc(
        "Skip files modified more recently than this cooldown during auto-run and incremental catch-up."
      )
      .addText((text) =>
        text
          .setPlaceholder("45")
          .setValue(String(this.plugin.settings.cooldownSeconds))
          .onChange(async (value) => {
            const parsed = Number.parseInt(value, 10);
            if (Number.isFinite(parsed) && parsed >= 0) {
              this.plugin.settings.cooldownSeconds = parsed;
              await this.plugin.saveSettings();
            }
          })
      );

    new Setting(containerEl)
      .setName("Require dry-run approval for bulk runs")
      .setDesc(
        "When enabled, incremental catch-up evaluates notes into a review modal with value distributions and lazy per-file diffs before writing anything."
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
      .setName("Default bulk batch cap")
      .setDesc(
        "Maximum pending notes evaluated per bulk dry run. Capped batches are resumable via decisions_state stamps."
      )
      .addDropdown((dropdown) =>
        dropdown
          .addOption("20", "20 notes")
          .addOption("50", "50 notes (recommended)")
          .addOption("100", "100 notes")
          .addOption("250", "250 notes")
          .addOption("0", "All (uncapped)")
          .setValue(String(this.plugin.settings.defaultBulkBatchLimit))
          .onChange(async (value) => {
            const parsed = Number.parseInt(value, 10);
            if (Number.isFinite(parsed) && parsed >= 0) {
              this.plugin.settings.defaultBulkBatchLimit = parsed;
              await this.plugin.saveSettings();
            }
          })
      );

    new Setting(containerEl).setName("Agent & CLI integration").setHeading();

    new Setting(containerEl)
      .setName("Agent skill")
      .setDesc(
        `Install the bundled SKILL.md to ${VAULT_AGENT_SKILL_PATH} (auto-discovered vault-wide by AI agents). Pairs with \`obsidian decisions:help\`, \`decisions:validate\`, and \`decisions:dry-run\`.`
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
      .setDesc("Log Decisions API evaluation activity to the developer console.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.debugMode).onChange(async (value) => {
          this.plugin.settings.debugMode = value;
          await this.plugin.saveSettings();
        })
      );
  }
}
