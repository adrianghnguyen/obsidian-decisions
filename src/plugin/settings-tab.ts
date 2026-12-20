import { Notice, PluginSettingTab, SecretComponent, Setting, type App } from "obsidian";
import type DecisionsPlugin from "../main";
import {
  getDeviceAutoRunEnabled,
  setDeviceAutoRunEnabled,
  STARTER_RULESET_YAML,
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
      .setDesc("Overridden if `model:` is set in your decisions.yaml file.")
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

    new Setting(containerEl)
      .setName("Ruleset file path")
      .setDesc("Vault-relative path to your YAML ruleset definition (syncs with your vault).")
      .addText((text) =>
        text
          .setPlaceholder("decisions.yaml")
          .setValue(this.plugin.settings.rulesetPath)
          .onChange(async (value) => {
            this.plugin.settings.rulesetPath = value.trim() || "decisions.yaml";
            await this.plugin.saveSettings();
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
          const path = this.plugin.settings.rulesetPath;
          const existing = this.app.vault.getAbstractFileByPath(path);
          if (existing) {
            new Notice(`File already exists at "${path}".`);
            return;
          }
          await this.app.vault.create(path, STARTER_RULESET_YAML);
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
