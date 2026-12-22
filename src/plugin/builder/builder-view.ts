import { ItemView, Notice, TFile, TFolder, type WorkspaceLeaf } from "obsidian";
import {
  slugifyRuleTitle,
  validateBuilderConfig,
  type BuilderValidationIssue,
  type StarterPresetId,
} from "../../core/ruleset-builder-helpers";
import {
  serializeGlobalsToFrontmatterYaml,
  serializeRulesetToYamlSnippet,
} from "../../core/ruleset-serializer";
import type DecisionsPlugin from "../../main";
import { resolveApiKey } from "../settings";
import { renderDefaultsView } from "./builder-defaults-view";
import { renderNotesTab } from "./builder-notes-tab";
import { BuilderPreviewModal } from "./builder-preview-modal";
import { renderPropsTab } from "./builder-props-tab";
import { renderBuilderSidebar } from "./builder-sidebar";
import {
  addBuilderRuleset,
  bumpVersionsForRecheck,
  deleteBuilderRuleset,
  duplicateBuilderRuleset,
  getRulesNeedingRecheck,
  isBuilderDirty,
  loadBuilderState,
  markBuilderStateSaved,
  serializeBuilderStateToDocument,
  toDecisionsConfig,
  type BuilderDocumentState,
  type BuilderRuleEntry,
} from "./builder-state";
import { renderTagsTab } from "./builder-tags-tab";
import { TechInspectorController } from "./builder-tech-popover";
import { BuilderYamlDrawer } from "./builder-yaml-drawer";

export const DECISIONS_BUILDER_VIEW_TYPE = "decisions-rule-builder";

async function ensureParentFoldersForPath(plugin: DecisionsPlugin, path: string): Promise<void> {
  const parts = path.split("/").slice(0, -1).filter(Boolean);
  let cur = "";
  for (const part of parts) {
    cur = cur ? `${cur}/${part}` : part;
    if (!plugin.app.vault.getAbstractFileByPath(cur)) {
      await plugin.app.vault.createFolder(cur);
    }
  }
}

export class DecisionsBuilderView extends ItemView {
  private readonly plugin: DecisionsPlugin;
  private state: BuilderDocumentState | null = null;
  private loadedMtime: number | null = null;

  private selectedTarget: "rule" | "defaults" = "rule";
  private selectedUid: string | null = null;
  private activeTab: "notes" | "props" | "tags" | "yaml" = "notes";
  private yamlDrawerOpen = false;
  private yamlMode: "current" | "full" = "current";
  private templateMenuOpen = false;
  private statusPopoverOpen = false;
  private mobileSidebarOpen = false;
  private examplesOpen = false;
  private customThresholdOpen = false;
  private tagCustomThresholdOpen = false;
  private filtersOpenUids = new Set<string>();
  private advOpenUids = new Set<string>();
  private defaultsAdvOpen = false;
  private expandedPropKeys = new Set<string>();
  private advPropKeys = new Set<string>();
  private saveBannerMode: "none" | "recheck" | "external_conflict" = "none";

  private sidebarEl: HTMLElement | null = null;
  private headerEl: HTMLElement | null = null;
  private bodyEl: HTMLElement | null = null;
  private yamlEl: HTMLElement | null = null;
  private bannerEl: HTMLElement | null = null;
  private statusBtn: HTMLButtonElement | null = null;
  private statusPop: HTMLElement | null = null;
  private saveDotEl: HTMLElement | null = null;
  private yamlDrawer: BuilderYamlDrawer | null = null;
  private techInspector: TechInspectorController | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: DecisionsPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return DECISIONS_BUILDER_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "Decisions Rule Builder";
  }

  getIcon(): string {
    return "sparkles";
  }

  async onOpen(): Promise<void> {
    await this.loadFromVault();
    this.buildShell();
    this.renderAll();
  }

  async onClose(): Promise<void> {
    this.techInspector?.destroy();
    this.techInspector = null;
    this.yamlDrawer = null;
    this.contentEl.empty();
  }

  private async loadFromVault(): Promise<void> {
    const path = this.plugin.settings.rulesetPath;
    const abstract = this.app.vault.getAbstractFileByPath(path);
    if (abstract instanceof TFile) {
      const content = await this.app.vault.read(abstract);
      this.loadedMtime = abstract.stat.mtime;
      this.state = loadBuilderState(content, path, this.plugin.settings.model);
    } else {
      this.loadedMtime = null;
      this.state = loadBuilderState("", path, this.plugin.settings.model);
    }

    if (this.state.rules.length > 0) {
      this.selectedTarget = "rule";
      this.selectedUid = this.state.rules[0].uid;
      const firstKey = Object.keys(this.state.rules[0].config.fields)[0];
      if (firstKey) {
        this.expandedPropKeys.add(`${this.state.rules[0].uid}:${firstKey}`);
      }
      // Auto-expand filters if populated on load
      for (const r of this.state.rules) {
        if (
          (r.config.exclude?.length ?? 0) > 0 ||
          Object.keys(r.config.where ?? {}).length > 0 ||
          Object.keys(r.config.exclude_where ?? {}).length > 0
        ) {
          this.filtersOpenUids.add(r.uid);
        }
      }
    } else {
      this.selectedTarget = "defaults";
      this.selectedUid = null;
    }
  }

  private getActiveRule(): BuilderRuleEntry | null {
    if (!this.state || this.selectedTarget !== "rule") return null;
    return this.state.rules.find((r) => r.uid === this.selectedUid) ?? this.state.rules[0] ?? null;
  }

  private getVaultFolders(): string[] {
    const folders: string[] = [];
    for (const f of this.app.vault.getAllLoadedFiles()) {
      if (f instanceof TFolder && f.path) {
        folders.push(f.path);
      }
    }
    return folders.sort((a, b) => a.localeCompare(b));
  }

  private getTitlesMap(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const r of this.state?.rules ?? []) {
      out[r.id] = r.title;
    }
    return out;
  }

  private getValidationIssues(): BuilderValidationIssue[] {
    if (!this.state) return [];
    return validateBuilderConfig(toDecisionsConfig(this.state), this.getTitlesMap());
  }

  private getCurrentYamlText(): string {
    if (!this.state) return "";
    if (this.yamlMode === "full") {
      const res = serializeBuilderStateToDocument(this.state);
      return res.errors.length === 0 ? res.updated : this.state.originalContent;
    }
    if (this.selectedTarget === "defaults") {
      return `---\n${serializeGlobalsToFrontmatterYaml(this.state.globals)}\n---`;
    }
    const rule = this.getActiveRule();
    if (!rule) return "";
    return `\`\`\`yaml\n${serializeRulesetToYamlSnippet(rule.id, rule.config).trimEnd()}\n\`\`\``;
  }

  private hasApiKey(): boolean {
    return Boolean(resolveApiKey(this.app, this.plugin.settings.apiKeySecretId));
  }

  private buildShell(): void {
    const root = this.contentEl;
    root.empty();
    root.addClass("decisions-builder-root");

    // Top bar
    const topBar = root.createDiv({ cls: "decisions-builder-topbar" });
    const left = topBar.createDiv({ cls: "decisions-builder-topbar-left" });
    const mobileMenuBtn = left.createEl("button", {
      cls: "decisions-builder-btn is-sm decisions-builder-mobile-only",
      text: "Rules",
      attr: { type: "button" },
    });
    mobileMenuBtn.addEventListener("click", () => {
      this.mobileSidebarOpen = !this.mobileSidebarOpen;
      this.sidebarEl?.toggleClass("is-mobile-open", this.mobileSidebarOpen);
    });
    left.createSpan({ cls: "decisions-builder-brand", text: "Decisions" });

    const right = topBar.createDiv({ cls: "decisions-builder-topbar-right" });
    const statusWrap = right.createDiv({ cls: "decisions-builder-relative" });
    this.statusBtn = statusWrap.createEl("button", {
      cls: "decisions-builder-pill is-clickable is-muted",
      attr: { type: "button" },
    });
    this.statusPop = statusWrap.createDiv({
      cls: "decisions-builder-status-popover is-hidden",
    });
    this.statusBtn.addEventListener("click", () => {
      this.statusPopoverOpen = !this.statusPopoverOpen;
      this.statusPop?.toggleClass("is-hidden", !this.statusPopoverOpen);
    });

    const testBtn = right.createEl("button", {
      cls: "decisions-builder-btn is-sm",
      text: "Test Rule",
      attr: { type: "button" },
    });
    testBtn.addEventListener("click", () => this.openPreviewModal());

    const yamlBtn = right.createEl("button", {
      cls: "decisions-builder-btn is-sm decisions-builder-desktop-only",
      text: "YAML",
      attr: { type: "button", title: "Toggle live YAML drawer" },
    });
    yamlBtn.addEventListener("click", () => {
      this.yamlDrawerOpen = !this.yamlDrawerOpen;
      yamlBtn.toggleClass("is-active", this.yamlDrawerOpen);
      this.yamlEl?.toggleClass("is-hidden", !this.yamlDrawerOpen);
      if (this.yamlDrawerOpen) {
        this.renderYamlDrawer();
      }
    });

    const saveBtn = right.createEl("button", {
      cls: "decisions-builder-btn is-primary is-sm",
      attr: { type: "button" },
    });
    saveBtn.createSpan({ text: "Save" });
    this.saveDotEl = saveBtn.createSpan({ cls: "decisions-builder-dot is-warn is-hidden" });
    saveBtn.addEventListener("click", () => void this.handleSaveClick());

    // Banner slot
    this.bannerEl = root.createDiv({ cls: "decisions-builder-banner is-hidden" });

    // Main workspace
    const workspace = root.createDiv({ cls: "decisions-builder-workspace" });
    this.sidebarEl = workspace.createDiv({ cls: "decisions-builder-sidebar" });
    const main = workspace.createDiv({ cls: "decisions-builder-main" });
    this.headerEl = main.createDiv({ cls: "decisions-builder-editor-hdr" });
    this.bodyEl = main.createDiv({ cls: "decisions-builder-editor-body" });
    this.yamlEl = workspace.createDiv({ cls: "decisions-builder-yaml-drawer is-hidden" });
    this.yamlDrawer = new BuilderYamlDrawer(this.yamlEl);

    this.techInspector?.destroy();
    this.techInspector = new TechInspectorController(
      root,
      () => {
        const active = this.getActiveRule();
        return {
          globalTriageMode: this.state?.globals.triage_mode ?? this.plugin.settings.defaultTriageMode,
          activeRuleId: active?.id,
          activeRuleVersion: active?.config.version,
          activeRule: active?.config,
        };
      },
      (target, fieldScope, labelHint) => {
        if (this.yamlDrawerOpen) {
          this.yamlDrawer?.highlightTargets(target, fieldScope, labelHint);
        }
      },
      () => {
        this.yamlDrawer?.clearHighlight();
      }
    );
  }

  private renderAll(): void {
    if (!this.state) return;
    if (this.state.errors.length > 0 && this.state.rules.length === 0) {
      this.renderLoadErrorState();
      return;
    }
    this.renderSidebar();
    this.renderMain();
    this.renderBanner();
    this.updateDerived();
    if (this.yamlDrawerOpen) {
      this.renderYamlDrawer();
    }
  }

  private renderLoadErrorState(): void {
    if (!this.headerEl || !this.bodyEl || !this.state) return;
    this.headerEl.empty();
    this.headerEl.createEl("h2", { cls: "decisions-builder-h2", text: "Could not parse rules file" });
    this.bodyEl.empty();
    const box = this.bodyEl.createDiv({ cls: "decisions-settings-validation is-invalid" });
    const ul = box.createEl("ul");
    for (const err of this.state.errors) {
      ul.createEl("li", { text: err });
    }
    const openBtn = this.bodyEl.createEl("button", {
      cls: "decisions-builder-btn is-primary",
      text: "Open raw rules file",
      attr: { type: "button" },
    });
    openBtn.addEventListener("click", () => {
      void this.app.workspace.openLinkText(this.plugin.settings.rulesetPath, "", false);
    });
  }

  private renderSidebar(): void {
    if (!this.sidebarEl || !this.state) return;
    const draftConfig = toDecisionsConfig(this.state);
    const matchCounts: Record<string, number> = {};
    for (const r of this.state.rules) {
      try {
        matchCounts[r.uid] = this.plugin.runner.getRulesetPreflight(draftConfig, r.id, 0).eligible;
      } catch {
        matchCounts[r.uid] = 0;
      }
    }
    const recheckUids = new Set(getRulesNeedingRecheck(this.state).map((r) => r.uid));

    renderBuilderSidebar(this.sidebarEl, {
      rules: this.state.rules,
      selectedTarget: this.selectedTarget,
      selectedUid: this.selectedUid,
      recheckUids,
      matchCounts,
      hasApiKey: this.hasApiKey(),
      templateMenuOpen: this.templateMenuOpen,
      onSelectRule: (uid) => {
        this.selectedTarget = "rule";
        this.selectedUid = uid;
        this.examplesOpen = false;
        this.customThresholdOpen = false;
        this.tagCustomThresholdOpen = false;
        this.mobileSidebarOpen = false;
        this.sidebarEl?.removeClass("is-mobile-open");
        this.renderAll();
      },
      onDuplicateRule: (uid) => {
        if (!this.state) return;
        const copy = duplicateBuilderRuleset(this.state, uid);
        if (copy) {
          this.selectedTarget = "rule";
          this.selectedUid = copy.uid;
          new Notice(`Duplicated as "${copy.title}".`);
          this.renderAll();
        }
      },
      onDeleteRule: (uid) => {
        if (!this.state) return;
        if (!deleteBuilderRuleset(this.state, uid)) {
          new Notice("You must keep at least one rule.");
          return;
        }
        if (this.selectedUid === uid) {
          this.selectedUid = this.state.rules[0]?.uid ?? null;
        }
        this.renderAll();
      },
      onSelectDefaults: () => {
        this.selectedTarget = "defaults";
        this.mobileSidebarOpen = false;
        this.sidebarEl?.removeClass("is-mobile-open");
        this.renderAll();
      },
      onToggleTemplateMenu: () => {
        this.templateMenuOpen = !this.templateMenuOpen;
        this.renderSidebar();
      },
      onAddPreset: (presetId: StarterPresetId) => {
        if (!this.state) return;
        const added = addBuilderRuleset(this.state, presetId);
        this.selectedTarget = "rule";
        this.selectedUid = added.uid;
        this.activeTab = "notes";
        this.templateMenuOpen = false;
        const firstKey = Object.keys(added.config.fields)[0];
        if (firstKey) this.expandedPropKeys.add(`${added.uid}:${firstKey}`);
        this.mobileSidebarOpen = false;
        this.sidebarEl?.removeClass("is-mobile-open");
        this.renderAll();
      },
      onCloseMobile: () => {
        this.mobileSidebarOpen = false;
        this.sidebarEl?.removeClass("is-mobile-open");
      },
    });
  }

  private renderMain(): void {
    if (!this.headerEl || !this.bodyEl || !this.state) return;

    if (this.selectedTarget === "defaults" || this.state.rules.length === 0) {
      renderDefaultsView(this.headerEl, this.bodyEl, {
        globals: this.state.globals,
        apiKeySecretId: this.plugin.settings.apiKeySecretId,
        hasApiKey: this.hasApiKey(),
        advOpen: this.defaultsAdvOpen,
        onToggleAdv: () => {
          this.defaultsAdvOpen = !this.defaultsAdvOpen;
          this.renderMain();
        },
        onMutate: (structural) => {
          if (structural) this.renderMain();
          this.renderSidebar();
          this.updateDerived();
        },
      });
      return;
    }

    const rule = this.getActiveRule();
    if (!rule) return;

    const draftConfig = toDecisionsConfig(this.state);
    const preflight = this.plugin.runner.getRulesetPreflight(draftConfig, rule.id, 10);

    // Header + tabs
    this.headerEl.empty();
    const hInner = this.headerEl.createDiv({ cls: "decisions-builder-max-w" });
    const topRow = hInner.createDiv({ cls: "decisions-builder-row-between decisions-builder-wrap" });
    const titleInput = topRow.createEl("input", {
      cls: "decisions-builder-title-input",
      attr: { type: "text", value: rule.title, placeholder: "Rule name" },
    });
    const matchPill = topRow.createSpan({
      cls: "decisions-builder-pill is-ok",
      text: `${preflight.eligible} ${preflight.eligible === 1 ? "note" : "notes"} matched`,
    });
    titleInput.addEventListener("input", () => {
      rule.title = titleInput.value;
      if (rule.autoSlug) {
        rule.id = slugifyRuleTitle(rule.title);
      }
      this.renderSidebar();
      this.updateDerived();
    });

    const descInput = hInner.createEl("input", {
      cls: "decisions-builder-desc-input",
      attr: {
        type: "text",
        value: rule.description,
        placeholder: "Optional short description of what this rule does",
      },
    });
    descInput.addEventListener("input", () => {
      rule.description = descInput.value;
      this.updateDerived();
    });

    const tabs = hInner.createDiv({ cls: "decisions-builder-tabs", attr: { role: "tablist" } });
    const propCount = Object.keys(rule.config.fields).length;
    const tagCount = rule.config.tag_rules
      ? Object.keys(rule.config.tag_rules.candidates).length
      : 0;
    const tabItems: Array<{ id: "notes" | "props" | "tags" | "yaml"; label: string; mobileOnly?: boolean }> = [
      { id: "notes", label: "1. Which Notes" },
      { id: "props", label: `2. Properties (${propCount})` },
      { id: "tags", label: `3. Auto-Tags${tagCount ? ` (${tagCount})` : ""}` },
      { id: "yaml", label: "YAML", mobileOnly: true },
    ];
    for (const t of tabItems) {
      const btn = tabs.createEl("button", {
        cls: `decisions-builder-tab ${this.activeTab === t.id ? "is-active" : ""} ${t.mobileOnly ? "decisions-builder-mobile-only" : ""}`,
        text: t.label,
        attr: { type: "button", role: "tab", "aria-selected": String(this.activeTab === t.id) },
      });
      btn.addEventListener("click", () => {
        this.activeTab = t.id;
        this.renderMain();
      });
    }

    // Body tab content
    if (this.activeTab === "notes") {
      renderNotesTab(this.bodyEl, {
        rule,
        globalTriageMode: this.state.globals.triage_mode ?? this.plugin.settings.defaultTriageMode,
        vaultFolders: this.getVaultFolders(),
        preflight,
        examplesOpen: this.examplesOpen,
        customThresholdOpen: this.customThresholdOpen,
        filtersOpen: this.filtersOpenUids.has(rule.uid),
        advOpen: this.advOpenUids.has(rule.uid),
        onToggleExamples: () => {
          this.examplesOpen = !this.examplesOpen;
          this.renderMain();
        },
        onToggleCustomThreshold: (open) => {
          this.customThresholdOpen = open;
          this.renderMain();
        },
        onToggleFilters: () => {
          if (this.filtersOpenUids.has(rule.uid)) this.filtersOpenUids.delete(rule.uid);
          else this.filtersOpenUids.add(rule.uid);
          this.renderMain();
        },
        onToggleAdv: () => {
          if (this.advOpenUids.has(rule.uid)) this.advOpenUids.delete(rule.uid);
          else this.advOpenUids.add(rule.uid);
          this.renderMain();
        },
        onMutate: (structural) => {
          if (structural) this.renderMain();
          this.renderSidebar();
          this.updateDerived();
        },
        onRefreshMatchOnly: () => {
          const stats = this.plugin.runner.getRulesetPreflight(
            toDecisionsConfig(this.state!),
            rule.id,
            10
          );
          matchPill.setText(`${stats.eligible} ${stats.eligible === 1 ? "note" : "notes"} matched`);
          return stats;
        },
      });
    } else if (this.activeTab === "props") {
      renderPropsTab(this.bodyEl, {
        rule,
        expandedKeys: this.expandedPropKeys,
        advancedOpenKeys: this.advPropKeys,
        onToggleExpand: (fk) => {
          const k = `${rule.uid}:${fk}`;
          if (this.expandedPropKeys.has(k)) this.expandedPropKeys.delete(k);
          else this.expandedPropKeys.add(k);
          this.renderMain();
        },
        onToggleAdvanced: (fk) => {
          const k = `${rule.uid}:${fk}`;
          if (this.advPropKeys.has(k)) this.advPropKeys.delete(k);
          else this.advPropKeys.add(k);
          this.renderMain();
        },
        onMutate: (structural) => {
          if (structural) this.renderMain();
          this.renderSidebar();
          this.updateDerived();
        },
      });
    } else if (this.activeTab === "tags") {
      renderTagsTab(this.bodyEl, {
        rule,
        customThresholdOpen: this.tagCustomThresholdOpen,
        onToggleCustomThreshold: (open) => {
          this.tagCustomThresholdOpen = open;
          this.renderMain();
        },
        onMutate: (structural) => {
          if (structural) this.renderMain();
          this.renderSidebar();
          this.updateDerived();
        },
      });
    } else {
      // Mobile YAML tab
      this.bodyEl.empty();
      const wrap = this.bodyEl.createDiv({ cls: "decisions-builder-max-w" });
      const card = wrap.createDiv({ cls: "decisions-builder-card is-flush" });
      const drawer = new BuilderYamlDrawer(card);
      drawer.render({
        mode: this.yamlMode,
        yamlText: this.getCurrentYamlText(),
        issueCount: this.getValidationIssues().length,
        onModeChange: (m) => {
          this.yamlMode = m;
          this.renderMain();
        },
        onClose: () => {
          this.activeTab = "notes";
          this.renderMain();
        },
      });
    }
  }

  private renderYamlDrawer(): void {
    this.yamlDrawer?.render({
      mode: this.yamlMode,
      yamlText: this.getCurrentYamlText(),
      issueCount: this.getValidationIssues().length,
      onModeChange: (m) => {
        this.yamlMode = m;
        this.renderYamlDrawer();
      },
      onClose: () => {
        this.yamlDrawerOpen = false;
        this.yamlEl?.addClass("is-hidden");
      },
    });
  }

  private renderBanner(): void {
    if (!this.bannerEl || !this.state) return;
    this.bannerEl.empty();
    if (this.saveBannerMode === "none") {
      this.bannerEl.addClass("is-hidden");
      return;
    }
    this.bannerEl.removeClass("is-hidden");

    const inner = this.bannerEl.createDiv({ cls: "decisions-builder-banner-inner" });
    if (this.saveBannerMode === "recheck") {
      const needing = getRulesNeedingRecheck(this.state);
      const names = needing.map((r) => r.title || r.id).join(", ");
      const msg = inner.createDiv();
      msg.createDiv({
        cls: "decisions-builder-label-sm",
        text: `You changed what ${names} looks for.`,
      });
      msg.createDiv({
        cls: "decisions-builder-muted",
        text: "Re-check notes Decisions already processed, or only use the updated rule on new and edited notes?",
      });
      const actions = inner.createDiv({ cls: "decisions-builder-chips" });
      const recheckBtn = actions.createEl("button", {
        cls: "decisions-builder-btn is-primary is-sm",
        text: "Re-check existing notes & Save",
        attr: { type: "button" },
      });
      recheckBtn.addEventListener("click", () => {
        if (!this.state) return;
        bumpVersionsForRecheck(this.state);
        void this.commitSave();
      });
      const keepBtn = actions.createEl("button", {
        cls: "decisions-builder-btn is-sm",
        text: "Only new & edited notes",
        attr: { type: "button" },
      });
      keepBtn.addEventListener("click", () => void this.commitSave());
      const cancelBtn = actions.createEl("button", {
        cls: "decisions-builder-btn is-ghost is-sm",
        text: "Cancel",
        attr: { type: "button" },
      });
      cancelBtn.addEventListener("click", () => {
        this.saveBannerMode = "none";
        this.renderBanner();
      });
    } else if (this.saveBannerMode === "external_conflict") {
      const msg = inner.createDiv();
      msg.createDiv({
        cls: "decisions-builder-label-sm",
        text: "This rules file was edited outside the builder.",
      });
      msg.createDiv({
        cls: "decisions-builder-muted",
        text: "Reload the latest version from disk before saving, or overwrite with your current draft.",
      });
      const actions = inner.createDiv({ cls: "decisions-builder-chips" });
      const reloadBtn = actions.createEl("button", {
        cls: "decisions-builder-btn is-primary is-sm",
        text: "Reload from file",
        attr: { type: "button" },
      });
      reloadBtn.addEventListener("click", () => {
        this.saveBannerMode = "none";
        void this.loadFromVault().then(() => this.renderAll());
      });
      const overwriteBtn = actions.createEl("button", {
        cls: "decisions-builder-btn is-sm",
        text: "Overwrite anyway",
        attr: { type: "button" },
      });
      overwriteBtn.addEventListener("click", () => void this.commitSave(true));
      const cancelBtn = actions.createEl("button", {
        cls: "decisions-builder-btn is-ghost is-sm",
        text: "Cancel",
        attr: { type: "button" },
      });
      cancelBtn.addEventListener("click", () => {
        this.saveBannerMode = "none";
        this.renderBanner();
      });
    }
  }

  private updateDerived(): void {
    if (!this.state) return;
    const issues = this.getValidationIssues();

    if (this.saveDotEl) {
      this.saveDotEl.toggleClass("is-hidden", !isBuilderDirty(this.state));
    }

    if (this.statusBtn && this.statusPop) {
      this.statusBtn.empty();
      this.statusBtn.removeClass("is-muted", "is-error");
      if (issues.length === 0) {
        this.statusBtn.addClass("is-muted");
        this.statusBtn.createSpan({ cls: "decisions-builder-dot is-ok" });
        this.statusBtn.createSpan({ text: "Ready" });
        this.statusPop.empty();
        this.statusPop.createDiv({
          cls: "decisions-builder-label-sm",
          text: "All rules look good",
        });
        this.statusPop.createDiv({
          cls: "decisions-builder-muted",
          text: `No validation issues across ${this.state.rules.length} ${this.state.rules.length === 1 ? "rule" : "rules"}.`,
        });
      } else {
        this.statusBtn.addClass("is-error");
        this.statusBtn.createSpan({ cls: "decisions-builder-dot is-err" });
        this.statusBtn.createSpan({
          text: `${issues.length} ${issues.length === 1 ? "thing" : "things"} to fix`,
        });
        this.statusPop.empty();
        this.statusPop.createDiv({
          cls: "decisions-builder-label-sm",
          text: `${issues.length} ${issues.length === 1 ? "thing" : "things"} to fix`,
        });
        const list = this.statusPop.createDiv({ cls: "decisions-builder-stack-xs" });
        for (const issue of issues) {
          const item = list.createEl("button", {
            cls: "decisions-builder-issue-item",
            attr: { type: "button" },
          });
          item.createDiv({ cls: "decisions-builder-label-sm", text: issue.label });
          item.createDiv({ cls: "decisions-builder-muted", text: issue.message });
          item.addEventListener("click", () => {
            this.statusPopoverOpen = false;
            this.statusPop?.addClass("is-hidden");
            this.jumpToIssue(issue);
          });
        }
      }
    }

    if (this.yamlDrawerOpen) {
      this.yamlDrawer?.updateText(this.getCurrentYamlText(), issues.length);
    }
  }

  private jumpToIssue(issue: BuilderValidationIssue): void {
    if (!this.state) return;
    if (issue.target === "defaults") {
      this.selectedTarget = "defaults";
      if (issue.openAdvanced) this.defaultsAdvOpen = true;
    } else if (issue.rulesetId) {
      const rule = this.state.rules.find((r) => r.id === issue.rulesetId);
      if (rule) {
        this.selectedTarget = "rule";
        this.selectedUid = rule.uid;
        if (issue.tab) this.activeTab = issue.tab;
        if (issue.openAdvanced) this.advOpenUids.add(rule.uid);
        if (issue.openFilters) this.filtersOpenUids.add(rule.uid);
        if (issue.fieldKey) this.expandedPropKeys.add(`${rule.uid}:${issue.fieldKey}`);
      }
    }
    this.renderAll();
  }

  private openPreviewModal(): void {
    if (!this.state) return;
    const rule = this.getActiveRule();
    if (!rule) {
      new Notice("Add a rule first to preview it.");
      return;
    }
    if (!this.hasApiKey()) {
      new Notice("Add your Gemini API key in Settings → Decisions before testing a rule.");
      return;
    }
    const draft = toDecisionsConfig(this.state);
    const stats = this.plugin.runner.getRulesetPreflight(draft, rule.id, 10);
    if (stats.samplePaths.length === 0) {
      new Notice(`No notes match "${rule.config.glob}". Adjust the folder pattern first.`);
      return;
    }
    new BuilderPreviewModal(this.app, {
      ruleTitle: rule.title || rule.id,
      rulesetId: rule.id,
      draftConfig: draft,
      samplePaths: stats.samplePaths,
      runner: this.plugin.runner,
    }).open();
  }

  private async handleSaveClick(): Promise<void> {
    if (!this.state) return;
    const issues = this.getValidationIssues();
    if (issues.length > 0) {
      this.statusPopoverOpen = true;
      this.statusPop?.removeClass("is-hidden");
      new Notice(`Please fix ${issues.length} ${issues.length === 1 ? "issue" : "issues"} before saving.`);
      return;
    }

    const need = getRulesNeedingRecheck(this.state);
    if (need.length > 0) {
      this.saveBannerMode = "recheck";
      this.renderBanner();
      return;
    }

    await this.commitSave(false);
  }

  private async commitSave(ignoreConflict = false): Promise<void> {
    if (!this.state) return;
    const path = this.plugin.settings.rulesetPath;
    const existing = this.app.vault.getAbstractFileByPath(path);

    if (
      !ignoreConflict &&
      existing instanceof TFile &&
      this.loadedMtime !== null &&
      existing.stat.mtime !== this.loadedMtime
    ) {
      this.saveBannerMode = "external_conflict";
      this.renderBanner();
      return;
    }

    const res = serializeBuilderStateToDocument(this.state);
    if (res.errors.length > 0) {
      new Notice(`Could not save rules:\n${res.errors.join("\n")}`, 8000);
      return;
    }

    if (existing instanceof TFile) {
      if (res.changed) {
        await this.app.vault.modify(existing, res.updated);
      }
      this.loadedMtime = existing.stat.mtime;
    } else {
      await ensureParentFoldersForPath(this.plugin, path);
      const created = await this.app.vault.create(path, res.updated);
      this.loadedMtime = created.stat.mtime;
    }

    markBuilderStateSaved(this.state, res.updated);
    this.saveBannerMode = "none";
    await this.plugin.refreshConfig();
    this.renderAll();
    new Notice(`Saved rules to "${path}".`);
  }
}
