import { setIcon } from "obsidian";
import {
  buildPresetRuleset,
  describeGlobTarget,
  STARTER_PRESET_IDS,
  type StarterPresetId,
} from "../../core/ruleset-builder-helpers";
import type { BuilderRuleEntry } from "./builder-state";

export interface SidebarOptions {
  rules: BuilderRuleEntry[];
  selectedTarget: "rule" | "defaults";
  selectedUid: string | null;
  recheckUids: Set<string>;
  matchCounts: Record<string, number>;
  hasApiKey: boolean;
  templateMenuOpen: boolean;
  onSelectRule: (uid: string) => void;
  onDuplicateRule: (uid: string) => void;
  onDeleteRule: (uid: string) => void;
  onSelectDefaults: () => void;
  onToggleTemplateMenu: () => void;
  onAddPreset: (presetId: StarterPresetId) => void;
  onCloseMobile?: () => void;
}

export function renderBuilderSidebar(
  container: HTMLElement,
  opts: SidebarOptions
): void {
  container.empty();

  const mobileHdr = container.createDiv({ cls: "decisions-builder-sidebar-mobile-hdr" });
  mobileHdr.createSpan({ cls: "decisions-builder-label-sm", text: "Your Rules" });
  if (opts.onCloseMobile) {
    const closeBtn = mobileHdr.createEl("button", {
      cls: "decisions-builder-btn is-ghost is-sm",
      text: "Close",
      attr: { type: "button" },
    });
    closeBtn.addEventListener("click", opts.onCloseMobile);
  }

  const scroll = container.createDiv({ cls: "decisions-builder-sidebar-scroll" });
  const sectionHdr = scroll.createDiv({ cls: "decisions-builder-row-between" });
  sectionHdr.createSpan({ cls: "decisions-builder-sidebar-label", text: "Your Rules" });
  sectionHdr.createSpan({
    cls: "decisions-builder-muted",
    text: String(opts.rules.length),
  });

  const list = scroll.createDiv({ cls: "decisions-builder-stack-sm" });
  for (const rule of opts.rules) {
    const selected = opts.selectedTarget === "rule" && opts.selectedUid === rule.uid;
    const card = list.createDiv({
      cls: `decisions-builder-rule-card ${selected ? "is-selected" : ""}`,
      attr: { role: "button", tabindex: "0" },
    });
    card.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest(".decisions-builder-card-actions")) return;
      opts.onSelectRule(rule.uid);
    });
    card.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        opts.onSelectRule(rule.uid);
      }
    });

    const top = card.createDiv({ cls: "decisions-builder-row-between" });
    const titleWrap = top.createDiv({ cls: "decisions-builder-rule-title-wrap" });
    if (opts.recheckUids.has(rule.uid)) {
      titleWrap.createSpan({
        cls: "decisions-builder-dot is-warn",
        attr: { title: "Edited — Save will ask whether to re-check existing notes" },
      });
    }
    titleWrap.createSpan({
      cls: "decisions-builder-rule-title",
      text: rule.title || rule.id || "Untitled rule",
    });

    const actions = top.createDiv({ cls: "decisions-builder-card-actions" });
    const dupBtn = actions.createEl("button", {
      cls: "decisions-builder-icon-btn",
      attr: { type: "button", title: "Duplicate rule", "aria-label": "Duplicate rule" },
    });
    setIcon(dupBtn, "copy");
    dupBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      opts.onDuplicateRule(rule.uid);
    });

    const delBtn = actions.createEl("button", {
      cls: "decisions-builder-icon-btn",
      attr: { type: "button", title: "Delete rule", "aria-label": "Delete rule" },
    });
    delBtn.disabled = opts.rules.length <= 1;
    setIcon(delBtn, "trash-2");
    delBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      opts.onDeleteRule(rule.uid);
    });

    const folderRow = card.createDiv({ cls: "decisions-builder-rule-folder" });
    const iconSpan = folderRow.createSpan({ cls: "decisions-builder-inline-icon" });
    setIcon(iconSpan, "folder");
    folderRow.createSpan({
      cls: "decisions-builder-truncate",
      text: describeGlobTarget(rule.config.glob),
    });

    const propCount = Object.keys(rule.config.fields).length;
    const tagCount = rule.config.tag_rules
      ? Object.keys(rule.config.tag_rules.candidates).length
      : 0;
    const notesCount = opts.matchCounts[rule.uid] ?? 0;
    const summaryParts = [
      `${propCount} ${propCount === 1 ? "property" : "properties"}`,
      tagCount > 0 ? `+ ${tagCount} ${tagCount === 1 ? "tag" : "tags"}` : "",
    ].filter(Boolean);
    card.createDiv({
      cls: "decisions-builder-rule-meta",
      text: `${summaryParts.join(" ")} · ${notesCount} ${notesCount === 1 ? "note" : "notes"}`,
    });
  }

  // + New rule template picker
  const newWrap = scroll.createDiv({ cls: "decisions-builder-new-rule-wrap" });
  const newBtn = newWrap.createEl("button", {
    cls: "decisions-builder-btn is-full",
    text: "+ New rule",
    attr: { type: "button" },
  });
  newBtn.addEventListener("click", opts.onToggleTemplateMenu);

  if (opts.templateMenuOpen) {
    const menu = newWrap.createDiv({ cls: "decisions-builder-template-menu" });
    menu.createDiv({
      cls: "decisions-builder-muted decisions-builder-menu-hdr",
      text: "Choose a starting template",
    });
    for (const presetId of STARTER_PRESET_IDS) {
      const preset = buildPresetRuleset(presetId);
      const item = menu.createEl("button", {
        cls: "decisions-builder-template-item",
        attr: { type: "button" },
      });
      item.createDiv({ cls: "decisions-builder-label-sm", text: preset.title });
      item.createDiv({ cls: "decisions-builder-muted", text: preset.subtitle });
      item.addEventListener("click", () => opts.onAddPreset(presetId));
    }
  }

  // Footer: Vault Defaults button
  const footer = container.createDiv({ cls: "decisions-builder-sidebar-footer" });
  const defaultsBtn = footer.createEl("button", {
    cls: `decisions-builder-defaults-btn ${opts.selectedTarget === "defaults" ? "is-selected" : ""}`,
    attr: { type: "button" },
  });
  const left = defaultsBtn.createSpan({ cls: "decisions-builder-defaults-left" });
  const gear = left.createSpan({ cls: "decisions-builder-inline-icon" });
  setIcon(gear, "settings");
  left.createSpan({ text: "Vault Defaults" });

  const status = defaultsBtn.createSpan({
    cls: "decisions-builder-defaults-status",
    attr: {
      title: opts.hasApiKey
        ? "Gemini API key configured in Keychain"
        : "No Gemini API key found — configure in Settings → Decisions",
    },
  });
  status.createSpan({
    cls: `decisions-builder-dot ${opts.hasApiKey ? "is-ok" : "is-warn"}`,
  });
  status.createSpan({ text: opts.hasApiKey ? "Ready" : "Key missing" });
  defaultsBtn.addEventListener("click", opts.onSelectDefaults);
}
