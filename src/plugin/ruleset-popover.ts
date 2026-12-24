import { Modal, setIcon, type App, type TFile } from "obsidian";
import type { DecisionsConfig } from "../core/types";
import type { ActiveRulesetState, ActiveRulesetStatus } from "./runner";

export interface RulesetPanelActions {
  onPreviewActive: (rulesetId?: string) => void;
  onApplyActive: (rulesetId?: string) => void;
  onForcePreviewActive: (rulesetId?: string) => void;
  onOpenBulk: (rulesetId?: string) => void;
  onInitRuleset: () => void;
  onOpenRulesetNote: () => void;
  onValidate: () => void;
  onOpenSettings: () => void;
}

export interface RulesetPanelState {
  rulesetPath: string;
  activeFile: TFile | null;
  config: DecisionsConfig | null;
  configExists: boolean;
  hasApiKey: boolean;
  errors: string[];
  statuses: ActiveRulesetStatus[];
}

function isActionableState(state: ActiveRulesetState): boolean {
  return (
    state === "new" ||
    state === "note_changed" ||
    state === "rule_changed" ||
    state === "up_to_date"
  );
}

function isPendingActiveState(state: ActiveRulesetState): boolean {
  return (
    state === "new" ||
    state === "note_changed" ||
    state === "rule_changed"
  );
}

function shortStateLabel(state: ActiveRulesetState): string {
  switch (state) {
    case "new":
      return "new";
    case "note_changed":
      return "edited";
    case "rule_changed":
      return "rule changed";
    case "up_to_date":
      return "up to date";
    case "filtered_out":
      return "filtered out";
    case "opt_out":
      return "skipped by note";
    default:
      return "no match";
  }
}

function stateDotClass(state: ActiveRulesetState): string {
  switch (state) {
    case "up_to_date":
      return "decisions-status-dot is-uptodate";
    case "new":
      return "decisions-status-dot is-new";
    case "note_changed":
      return "decisions-status-dot is-note-changed";
    case "rule_changed":
      return "decisions-status-dot is-rule-changed";
    case "filtered_out":
    case "opt_out":
      return "decisions-status-dot is-filtered";
    default:
      return "decisions-status-dot is-nomatch";
  }
}

export function renderRulesetPanel(
  container: HTMLElement,
  state: RulesetPanelState,
  actions: RulesetPanelActions,
  closePanel: () => void
): void {
  container.empty();

  const totalPending = state.statuses.reduce(
    (sum, s) => sum + (typeof s.pendingCount === "number" ? s.pendingCount : 0),
    0
  );

  // Header
  const header = container.createDiv({ cls: "decisions-popover-header" });
  header.createSpan({ cls: "decisions-popover-title", text: "Decisions" });

  const headerMeta = !state.configExists
    ? "Setup required"
    : state.config
      ? `${state.statuses.length} ${state.statuses.length === 1 ? "rule" : "rules"} · ${
          totalPending > 0 ? `${totalPending} pending` : "all up to date"
        }`
      : `${state.errors.length} rule ${state.errors.length === 1 ? "error" : "errors"}`;
  header.createSpan({
    cls: `decisions-popover-meta ${state.configExists && !state.config ? "is-error" : ""}`,
    text: headerMeta,
  });

  // Body (bulk-first ruleset cards)
  const body = container.createDiv({ cls: "decisions-popover-body" });

  if (!state.configExists) {
    const card = body.createDiv({ cls: "decisions-onboarding-card" });
    card.createDiv({
      cls: "decisions-preview-meta",
      text: "Complete these two steps to start classifying notes:",
    });

    const list = card.createEl("ul", { cls: "decisions-onboarding-list" });
    const ruleItem = list.createEl("li", { cls: "decisions-onboarding-item" });
    ruleItem.createSpan({ text: `Ruleset note (${state.rulesetPath})` });
    ruleItem.createSpan({
      cls: "decisions-onboarding-status is-missing",
      text: "Missing",
    });

    const keyItem = list.createEl("li", { cls: "decisions-onboarding-item" });
    keyItem.createSpan({ text: "Gemini API key" });
    keyItem.createSpan({
      cls: `decisions-onboarding-status ${state.hasApiKey ? "is-ok" : "is-missing"}`,
      text: state.hasApiKey ? "Configured" : "Missing (Settings → General → Keychain)",
    });

    const actionsRow = card.createDiv({ cls: "decisions-onboarding-actions" });
    const initBtn = actionsRow.createEl("button", {
      text: "Create starter rules",
      cls: "mod-cta",
    });
    initBtn.addEventListener("click", () => {
      closePanel();
      actions.onInitRuleset();
    });

    if (!state.hasApiKey) {
      const keySettingsBtn = actionsRow.createEl("button", {
        text: "Open settings",
      });
      keySettingsBtn.addEventListener("click", () => {
        closePanel();
        actions.onOpenSettings();
      });
    }
  } else if (!state.config) {
    const errBox = body.createDiv({ cls: "decisions-settings-validation is-invalid" });
    if (state.errors.length === 0) {
      errBox.setText(`No valid ruleset found at "${state.rulesetPath}".`);
    } else {
      const ul = errBox.createEl("ul");
      for (const err of state.errors) {
        ul.createEl("li", { text: err });
      }
    }
  } else if (state.statuses.length === 0) {
    body.createDiv({
      cls: "decisions-preview-meta",
      text: "No rulesets configured yet. Open your ruleset note to add one.",
    });
  } else {
    for (const status of state.statuses) {
      const blockers = status.blockedByPrerequisites ?? [];
      const topBlocker = blockers[0];
      const isNeedsBackfillCard =
        (status.eligibleCount ?? 0) === 0 && Boolean(topBlocker);

      const card = body.createDiv({ cls: "decisions-ruleset-card is-bulk-first" });
      const infoCol = card.createDiv({ cls: "decisions-ruleset-info" });

      const topRow = infoCol.createDiv({ cls: "decisions-ruleset-title-row" });
      topRow.createSpan({ cls: "decisions-ruleset-id", text: status.rulesetId });
      topRow.createSpan({
        cls: "decisions-ruleset-version",
        text: `v${status.version}`,
      });

      if (
        typeof status.pendingCount === "number" ||
        typeof status.eligibleCount === "number"
      ) {
        const eligible = status.eligibleCount ?? status.pendingCount ?? 0;
        const pending = status.pendingCount ?? eligible;
        let badgeText: string;
        let badgeTooltip: string;
        let badgeExtraCls = "";
        if (eligible === 0 && topBlocker) {
          badgeText = "Waiting on rule";
          badgeTooltip = `${topBlocker.blockedNoteCount} ${
            topBlocker.blockedNoteCount === 1 ? "note is" : "notes are"
          } waiting on ${topBlocker.rulesetId} (${topBlocker.missingFields.join(", ")})`;
          badgeExtraCls = " is-needs-backfill";
        } else if (eligible === 0) {
          badgeText = "0 notes";
          badgeTooltip =
            status.totalGlobMatched && status.totalGlobMatched > 0
              ? `0 notes ready (${status.totalGlobMatched} in matching folder, all skipped by your filters)`
              : "No matching notes";
        } else if (pending === 0) {
          badgeText = "Up to date";
          badgeTooltip = `All ${eligible} matching ${eligible === 1 ? "note is" : "notes are"} up to date`;
          badgeExtraCls = " is-uptodate";
        } else {
          badgeText = `${pending} pending`;
          badgeTooltip = `${pending} pending of ${eligible} matching ${eligible === 1 ? "note" : "notes"}`;
        }
        const countEl = topRow.createSpan({
          cls: `decisions-ruleset-count${badgeExtraCls}`,
          text: badgeText,
        });
        countEl.setAttr("title", badgeTooltip);

        if (eligible > 0 && topBlocker) {
          const backfillPill = topRow.createSpan({
            cls: "decisions-ruleset-count is-needs-backfill",
            text: `+${topBlocker.blockedNoteCount} waiting`,
          });
          backfillPill.setAttr(
            "title",
            `${topBlocker.blockedNoteCount} more ${
              topBlocker.blockedNoteCount === 1 ? "note needs" : "notes need"
            } ${topBlocker.rulesetId} (${topBlocker.missingFields.join(", ")})`
          );
        }
      }

      infoCol.createDiv({
        cls: "decisions-ruleset-detail",
        text: status.glob,
      });

      if (blockers.length > 0 && topBlocker) {
        const producersLabel = blockers.map((b) => b.rulesetId).join(", ");
        const totalWaiting =
          new Set(blockers.flatMap((b) => b.blockedPaths)).size ||
          topBlocker.blockedNoteCount;
        const prefix = isNeedsBackfillCard ? "" : "more ";
        infoCol.createDiv({
          cls: "decisions-ruleset-backfill-hint",
          text: `${totalWaiting} ${prefix}${
            totalWaiting === 1 ? "note needs" : "notes need"
          } ${producersLabel}`,
        });
      }

      if (status.description) {
        infoCol.createDiv({
          cls: "decisions-ruleset-desc",
          text: status.description,
          attr: { title: status.description },
        });
      }

      const isPendingCard = (status.pendingCount ?? 0) > 0;
      const bulkBtn = card.createEl("button", {
        text: isNeedsBackfillCard ? "Run earlier rule…" : "Bulk classify",
        cls: `decisions-btn-bulk-cta${
          isNeedsBackfillCard
            ? " is-backfill"
            : isPendingCard
              ? " is-pending"
              : " is-quiet"
        }`,
        attr: {
          type: "button",
          "aria-label": `${isNeedsBackfillCard ? "Run earlier rule for" : "Bulk classify"} ${status.rulesetId}`,
        },
      });
      bulkBtn.addEventListener("click", () => {
        closePanel();
        actions.onOpenBulk(status.rulesetId);
      });
    }
  }

  // Style C: Minimalist docked "This note" bar directly above footer
  if (state.config && state.activeFile) {
    const actionable = state.statuses.filter((s) => isActionableState(s.activeState));
    const filtered = state.statuses.filter(
      (s) => s.activeState === "filtered_out" || s.activeState === "opt_out"
    );

    if (actionable.length > 0 || filtered.length > 0) {
      const isActionable = actionable.length > 0;
      const strip = container.createDiv({
        cls: `decisions-this-note-bar${isActionable ? " is-actionable" : " is-filtered"}`,
      });

      const metaCol = strip.createDiv({ cls: "decisions-this-note-meta" });
      const titleLine = metaCol.createDiv({ cls: "decisions-this-note-title" });
      const iconEl = titleLine.createSpan({ cls: "decisions-this-note-icon" });
      setIcon(iconEl, "file-text");
      titleLine.createSpan({
        cls: "decisions-this-note-label",
        text: "This note",
      });
      titleLine.createSpan({
        cls: "decisions-this-note-file",
        text: state.activeFile.name,
        attr: { title: state.activeFile.path },
      });

      const statusLine = metaCol.createDiv({ cls: "decisions-this-note-status" });
      let dotState: ActiveRulesetState;
      let statusText: string;
      const pendingMatches = actionable.filter((s) =>
        isPendingActiveState(s.activeState)
      );

      if (actionable.length === 1) {
        const s = actionable[0];
        dotState = s.activeState;
        statusText = `${s.rulesetId} · ${shortStateLabel(s.activeState)}`;
      } else if (actionable.length > 1) {
        const upToDateCount = actionable.length - pendingMatches.length;
        dotState = pendingMatches[0]?.activeState ?? "up_to_date";
        const parts: string[] = [];
        if (pendingMatches.length > 0) parts.push(`${pendingMatches.length} pending`);
        if (upToDateCount > 0) parts.push(`${upToDateCount} up to date`);
        statusText = `${actionable.length} rulesets · ${parts.join(" · ")}`;
      } else {
        const f = filtered[0];
        dotState = f.activeState;
        if (filtered.length > 1) {
          statusText = `Skipped by ${filtered.length} rulesets (${f.activeDetail ?? f.rulesetId})`;
        } else {
          statusText = f.activeDetail
            ? `Skipped · ${f.activeDetail}`
            : `Skipped by ${f.rulesetId}`;
        }
      }

      statusLine.createSpan({ cls: stateDotClass(dotState) });
      statusLine.createSpan({
        cls: "decisions-this-note-status-text",
        text: statusText,
        attr: { title: statusText },
      });

      const actionsCol = strip.createDiv({ cls: "decisions-this-note-actions" });
      if (isActionable) {
        const targetId = actionable.length === 1 ? actionable[0].rulesetId : undefined;
        const previewTargetLabel = targetId
          ? targetId
          : `${actionable.length} matching rulesets`;
        const hasPending = pendingMatches.length > 0;

        const previewBtn = actionsCol.createEl("button", {
          text: "Preview",
          attr: {
            type: "button",
            title: `Preview ${previewTargetLabel} on this note`,
          },
        });
        previewBtn.addEventListener("click", () => {
          closePanel();
          actions.onPreviewActive(targetId);
        });

        if (hasPending) {
          const applyTargetLabel =
            pendingMatches.length === 1
              ? pendingMatches[0].rulesetId
              : `${pendingMatches.length} pending rulesets`;
          const applyBtn = actionsCol.createEl("button", {
            text: "Apply",
            cls: "decisions-this-note-apply-btn",
            attr: {
              type: "button",
              title: `Apply ${applyTargetLabel} to this note`,
            },
          });
          applyBtn.addEventListener("click", () => {
            closePanel();
            actions.onApplyActive(targetId);
          });
        }
      } else {
        const targetId = filtered.length === 1 ? filtered[0].rulesetId : undefined;
        const forceTitle =
          filtered.length > 1
            ? `Preview this note anyway, ignoring filters across ${filtered.length} matching rules`
            : "Preview this note anyway, ignoring your rule filters";
        const forceBtn = actionsCol.createEl("button", {
          text: "Preview anyway",
          cls: "decisions-btn-ghost",
          attr: {
            type: "button",
            title: forceTitle,
          },
        });
        forceBtn.addEventListener("click", () => {
          closePanel();
          actions.onForcePreviewActive(targetId);
        });
      }
    }
  }

  // Footer
  const footer = container.createDiv({ cls: "decisions-popover-footer" });

  const openBtn = footer.createEl("button", { text: "Open ruleset" });
  openBtn.addEventListener("click", () => {
    closePanel();
    actions.onOpenRulesetNote();
  });

  const validateBtn = footer.createEl("button", {
    text: state.config ? "Check rules" : "Re-check rules",
  });
  validateBtn.addEventListener("click", () => {
    closePanel();
    actions.onValidate();
  });

  if (state.config && state.statuses.length > 0) {
    const bulkAllBtn = footer.createEl("button", { text: "Bulk classify all" });
    bulkAllBtn.addEventListener("click", () => {
      closePanel();
      actions.onOpenBulk(undefined);
    });
  }

  const settingsBtn = footer.createEl("button", {
    text: "Settings",
    cls: "decisions-btn-ghost",
  });
  settingsBtn.addEventListener("click", () => {
    closePanel();
    actions.onOpenSettings();
  });
}

/**
 * Floating desktop popover anchored above the status bar element.
 */
export class RulesetPopover {
  private el: HTMLDivElement | null = null;
  private readonly onKeyDown: (e: KeyboardEvent) => void;
  private readonly onPointerDown: (e: PointerEvent) => void;
  private readonly onResize: () => void;

  constructor(
    private readonly anchorEl: HTMLElement,
    private readonly state: RulesetPanelState,
    private readonly actions: RulesetPanelActions,
    private readonly onDismiss?: () => void
  ) {
    this.onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        this.close();
      }
    };
    this.onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (this.el?.contains(target) || this.anchorEl.contains(target)) {
        return;
      }
      this.close();
    };
    this.onResize = () => this.position();
  }

  open(): void {
    if (this.el) {
      return;
    }
    const popover = document.body.createDiv({ cls: "decisions-popover" });
    popover.setAttr("role", "dialog");
    popover.setAttr("aria-label", "Decisions rulesets");
    renderRulesetPanel(popover, this.state, this.actions, () => this.close());
    this.el = popover;
    this.position();

    window.addEventListener("keydown", this.onKeyDown, true);
    window.addEventListener("pointerdown", this.onPointerDown, true);
    window.addEventListener("resize", this.onResize);
  }

  close(): void {
    if (!this.el) {
      return;
    }
    window.removeEventListener("keydown", this.onKeyDown, true);
    window.removeEventListener("pointerdown", this.onPointerDown, true);
    window.removeEventListener("resize", this.onResize);
    this.el.remove();
    this.el = null;
    this.onDismiss?.();
  }

  private position(): void {
    if (!this.el) return;
    const anchorRect = this.anchorEl.getBoundingClientRect();
    const popRect = this.el.getBoundingClientRect();
    const margin = 8;

    let left = anchorRect.right - popRect.width;
    if (left < margin) {
      left = margin;
    }
    if (left + popRect.width > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - popRect.width - margin);
    }

    let top = anchorRect.top - popRect.height - margin;
    if (top < margin) {
      top = Math.max(margin, anchorRect.bottom + margin);
    }

    this.el.style.left = `${Math.round(left)}px`;
    this.el.style.top = `${Math.round(top)}px`;
  }
}

/**
 * Centered modal wrapper rendering the exact same ruleset panel for the
 * Command Palette and mobile (where no status bar exists).
 */
export class RulesetPickerModal extends Modal {
  constructor(
    app: App,
    private readonly state: RulesetPanelState,
    private readonly actions: RulesetPanelActions
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("decisions-picker-modal");
    renderRulesetPanel(this.contentEl, this.state, this.actions, () => this.close());
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
