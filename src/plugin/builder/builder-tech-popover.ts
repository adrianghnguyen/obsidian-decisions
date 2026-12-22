import type { RulesetConfig } from "../../core/types";

export interface TechInfoItem {
  code: string;
  desc: string;
}

export interface TechInfoSpec {
  title: string;
  target: string;
  fieldScope?: string;
  items: TechInfoItem[];
}

export interface TechInfoContext {
  globalTriageMode: string;
  activeRuleId?: string;
  activeRuleVersion?: number;
  activeRule?: RulesetConfig;
}

export function createInfoIconButton(
  parent: HTMLElement,
  infoKey: string,
  label = "Technical details",
  fieldKey?: string
): HTMLButtonElement {
  const btn = parent.createEl("button", {
    cls: "decisions-builder-info-trigger",
    attr: {
      type: "button",
      "data-info-key": infoKey,
      "aria-label": label,
      title: label,
      ...(fieldKey !== undefined ? { "data-info-field": fieldKey } : {}),
    },
  });
  btn.textContent = "i";
  return btn;
}

export function setTechHoverAttrs(
  el: HTMLElement,
  opts: { yaml: string; desc: string; target: string; field?: string }
): void {
  el.setAttr("data-tech-yaml", opts.yaml);
  el.setAttr("data-tech-desc", opts.desc);
  el.setAttr("data-tech-target", opts.target);
  if (opts.field) {
    el.setAttr("data-tech-field", opts.field);
  }
}

export function getTechInfoSpec(
  infoKey: string,
  ctx: TechInfoContext,
  fieldKey?: string
): TechInfoSpec | null {
  const rsId = ctx.activeRuleId || "rule-id";
  const rsVer = ctx.activeRuleVersion || 1;

  const catalog: Record<string, TechInfoSpec> = {
    "vault-triage": {
      title: "Default uncertainty behavior",
      target: "frontmatter:triage_mode",
      items: [
        {
          code: "triage_mode: write_flags",
          desc: "Leaves uncertain fields blank and writes needs_triage: true + triage_suggestions.",
        },
        {
          code: "triage_mode: skip_flags",
          desc: "Leaves uncertain fields blank with no review flags added.",
        },
        {
          code: "triage_mode: apply_best_guess",
          desc: "Writes the top-ranked option even when below threshold.",
        },
      ],
    },
    "vault-exclude": {
      title: "Global exclude globs",
      target: "frontmatter:exclude",
      items: [
        {
          code: "exclude: [...]",
          desc: "Files matching any glob here are skipped by every ruleset. The ruleset file itself is always excluded.",
        },
      ],
    },
    "vault-model": {
      title: "Gemini Decisions API model",
      target: "frontmatter:model",
      items: [
        {
          code: "model: gemini-decision-2",
          desc: "Zero output-token classification model with calibrated probabilities (default).",
        },
        {
          code: "model: gemini-decision-1",
          desc: "Previous-generation Decisions API model for backward compatibility.",
        },
      ],
    },
    "folder-glob": {
      title: "Target glob pattern",
      target: "ruleset:glob",
      items: [
        {
          code: "Folder/*.md",
          desc: "Subfolders OFF — matches Markdown notes directly inside the folder.",
        },
        {
          code: "Folder/**/*.md",
          desc: "Subfolders ON — recursively matches Markdown notes in nested folders.",
        },
        {
          code: "**/*.md",
          desc: "Matches every Markdown note in the vault (except excluded paths).",
        },
      ],
    },
    "recheck-hash": {
      title: "Body-hash deduplication",
      target: "ruleset:track_body_hash",
      items: [
        {
          code: "track_body_hash: true (default)",
          desc: `Hashes the note body (excluding Properties) and stamps decisions_state: ${rsId}@v${rsVer}:<8-char-hash>. Re-runs only when body text changes.`,
        },
        {
          code: "track_body_hash: false",
          desc: `Stamps decisions_state: ${rsId}@v${rsVer} with no hash. Edits never re-trigger this rule unless its version is bumped.`,
        },
      ],
    },
    "rule-threshold": {
      title: "Confidence gate",
      target: "ruleset:auto_apply_threshold",
      items: [
        {
          code: "auto_apply_threshold: 0.00–1.00",
          desc: "Auto-writes properties when calibrated confidence is >= this value; lower scores follow triage_mode.",
        },
      ],
    },
    "rule-filters": {
      title: "Optional filters & exclusions",
      target: "ruleset:exclude,ruleset:where,ruleset:exclude_where,ruleset:filters",
      items: [
        {
          code: "exclude: [...]",
          desc: "Glob patterns skipped for this ruleset (combined with global exclude).",
        },
        {
          code: "where: { ... }",
          desc: "All conditions (including multiple ops on the same property) must match (AND).",
        },
        {
          code: "exclude_where: { ... }",
          desc: "Skips a note if ANY condition matches (OR). 'is filled in' / 'is empty' map to exists: true / false.",
        },
      ],
    },
    "rule-triage": {
      title: "Per-rule triage override",
      target: "ruleset:triage_mode",
      items: [
        {
          code: "(omitted)",
          desc: `Inherits vault default triage_mode: ${ctx.globalTriageMode}.`,
        },
        {
          code: "triage_mode: write_flags",
          desc: "Sets needs_triage: true and logs top-2 options in triage_suggestions.",
        },
        {
          code: "triage_mode: skip_flags",
          desc: "Leaves uncertain fields blank with no triage flags.",
        },
        {
          code: "triage_mode: apply_best_guess",
          desc: "Writes the winning option even below threshold.",
        },
      ],
    },
    "rule-id-ver": {
      title: "Rule ID & version stamp",
      target: "ruleset:header,ruleset:version",
      items: [
        {
          code: `${rsId}@v${rsVer}`,
          desc: "Stored in each processed note's decisions_state list. Bumping version invalidates older stamps so catch-up re-evaluates existing notes.",
        },
      ],
    },
    "prop-type": {
      title: "Question primitives",
      target: "field:type",
      fieldScope: fieldKey,
      items: [
        {
          code: "type: choice",
          desc: "Single-select map of 2–255 option IDs to descriptions. Writes the winning ID.",
        },
        {
          code: "type: score",
          desc: "Ordered rubric array of 2–255 levels. Writes the leading integer (or 0-based index).",
        },
        {
          code: "type: noul",
          desc: "Calibrated yes/no probability. Supports standard threshold or asymmetric flag_above.",
        },
      ],
    },
    "prop-safety": {
      title: "Asymmetric risk check",
      target: "field:flag_above,field:type",
      fieldScope: fieldKey,
      items: [
        {
          code: "type: noul · flag_above: 0.15",
          desc: "Writes true whenever P(true) >= 0.15 (else false). Ideal for PII, secrets, or compliance checks.",
        },
        {
          code: "OFF (standard mode)",
          desc: "Uses confidence >= threshold; uncertain scores route to triage_mode.",
        },
      ],
    },
    "prop-writemode": {
      title: "Existing value policy",
      target: "field:write_mode",
      fieldScope: fieldKey,
      items: [
        {
          code: "write_mode: fill_if_empty",
          desc: "Skips writing if the property already has a non-empty value, preserving manual edits.",
        },
        {
          code: "write_mode: update",
          desc: "Overwrites the property whenever the note is re-evaluated and AI meets threshold.",
        },
      ],
    },
    "prop-advanced": {
      title: "Per-property overrides",
      target: "field:threshold,field:criteria",
      fieldScope: fieldKey,
      items: [
        {
          code: "threshold: 0.00–1.00",
          desc: "Overrides auto_apply_threshold for this field only (mutually exclusive with flag_above).",
        },
        {
          code: "criteria.true_description / false_description",
          desc: "Optional descriptions passed to the Decisions API for noul checks.",
        },
      ],
    },
    "tag-rules": {
      title: "Controlled multi-label tagging",
      target: "tag_rules:write_mode,tag_rules:candidates,tag_rules:threshold",
      items: [
        {
          code: "tag_rules · write_mode: append_tags",
          desc: "Evaluates each candidate tag as a batched noul check, strips leading #, and appends passing tags to YAML tags with case-insensitive deduplication.",
        },
      ],
    },
  };

  return catalog[infoKey] ?? null;
}

export class TechInspectorController {
  private readonly popoverEl: HTMLDivElement;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pinnedTrigger: HTMLElement | null = null;
  private activeAnchor: HTMLElement | null = null;

  private readonly onMouseOver: (e: MouseEvent) => void;
  private readonly onMouseOut: (e: MouseEvent) => void;
  private readonly onFocusIn: (e: FocusEvent) => void;
  private readonly onFocusOut: (e: FocusEvent) => void;
  private readonly onClick: (e: MouseEvent) => void;
  private readonly onKeyDown: (e: KeyboardEvent) => void;
  private readonly onReposition: () => void;

  constructor(
    private readonly rootEl: HTMLElement,
    private readonly getContext: () => TechInfoContext,
    private readonly onHighlightYaml: (
      target: string,
      fieldScope: string,
      labelHint: string
    ) => void,
    private readonly onClearYaml: () => void
  ) {
    this.popoverEl = document.body.createDiv({
      cls: "decisions-builder-tech-popover is-hidden",
      attr: { role: "tooltip", "aria-live": "polite" },
    });

    this.onMouseOver = (e) => {
      if (this.pinnedTrigger) return;
      const target = e.target as HTMLElement | null;
      if (!target || !this.rootEl.contains(target)) return;

      const infoBtn = target.closest<HTMLElement>("[data-info-key]");
      if (infoBtn) {
        if (infoBtn === this.activeAnchor && this.timer) return;
        this.clearTimer();
        const spec = getTechInfoSpec(
          infoBtn.dataset.infoKey ?? "",
          this.getContext(),
          infoBtn.dataset.infoField
        );
        if (!spec) return;
        this.onHighlightYaml(spec.target, spec.fieldScope ?? "", spec.title);
        this.timer = setTimeout(() => {
          this.showInfoSpec(infoBtn, spec);
        }, 250);
        return;
      }

      const optEl = target.closest<HTMLElement>("[data-tech-yaml]");
      if (optEl) {
        if (optEl === this.activeAnchor && this.timer) return;
        this.clearTimer();
        const yaml = optEl.dataset.techYaml ?? "";
        const desc = optEl.dataset.techDesc ?? "";
        const t = optEl.dataset.techTarget ?? "";
        const field = optEl.dataset.techField ?? "";
        this.onHighlightYaml(t, field, yaml);
        this.timer = setTimeout(() => {
          this.showOptionSpec(optEl, yaml, desc, t, field);
        }, 380);
      }
    };

    this.onMouseOut = (e) => {
      if (this.pinnedTrigger) return;
      const target = e.target as HTMLElement | null;
      const leaving = target?.closest<HTMLElement>("[data-tech-yaml], [data-info-key]");
      if (!leaving) return;
      const related = e.relatedTarget as Node | null;
      if (related && leaving.contains(related)) return;
      this.hide(false);
    };

    this.onFocusIn = (e) => {
      if (this.pinnedTrigger) return;
      const target = e.target as HTMLElement | null;
      if (!target || !this.rootEl.contains(target)) return;
      const optEl = target.closest<HTMLElement>("[data-tech-yaml]");
      if (optEl && optEl.matches(":focus-visible")) {
        this.showOptionSpec(
          optEl,
          optEl.dataset.techYaml ?? "",
          optEl.dataset.techDesc ?? "",
          optEl.dataset.techTarget ?? "",
          optEl.dataset.techField ?? ""
        );
      }
    };

    this.onFocusOut = (e) => {
      if (this.pinnedTrigger) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-tech-yaml]")) {
        this.hide(false);
      }
    };

    this.onClick = (e) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      const infoBtn = target.closest<HTMLElement>("[data-info-key]");
      if (infoBtn && this.rootEl.contains(infoBtn)) {
        e.preventDefault();
        e.stopPropagation();
        if (this.pinnedTrigger === infoBtn) {
          this.hide(true);
          return;
        }
        this.pinnedTrigger?.removeClass("is-open");
        this.clearTimer();
        const spec = getTechInfoSpec(
          infoBtn.dataset.infoKey ?? "",
          this.getContext(),
          infoBtn.dataset.infoField
        );
        if (!spec) return;
        this.pinnedTrigger = infoBtn;
        infoBtn.addClass("is-open");
        this.showInfoSpec(infoBtn, spec);
        return;
      }
      if (this.pinnedTrigger && !this.popoverEl.contains(target)) {
        this.hide(true);
      }
    };

    this.onKeyDown = (e) => {
      if (e.key === "Escape") {
        this.hide(true);
      }
    };

    this.onReposition = () => {
      if (this.activeAnchor && !this.popoverEl.hasClass("is-hidden")) {
        this.position(this.activeAnchor);
      }
    };

    document.addEventListener("mouseover", this.onMouseOver);
    document.addEventListener("mouseout", this.onMouseOut);
    document.addEventListener("focusin", this.onFocusIn);
    document.addEventListener("focusout", this.onFocusOut);
    document.addEventListener("click", this.onClick);
    document.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("scroll", this.onReposition, true);
    window.addEventListener("resize", this.onReposition);
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private showOptionSpec(
    anchor: HTMLElement,
    yaml: string,
    desc: string,
    targetKey: string,
    fieldScope: string
  ): void {
    this.activeAnchor = anchor;
    this.popoverEl.empty();
    this.popoverEl.createDiv({ cls: "decisions-builder-tech-code", text: yaml });
    this.popoverEl.createDiv({ cls: "decisions-builder-tech-desc", text: desc });
    this.openAt(anchor);
    this.onHighlightYaml(targetKey, fieldScope, yaml);
  }

  private showInfoSpec(anchor: HTMLElement, spec: TechInfoSpec): void {
    this.activeAnchor = anchor;
    this.popoverEl.empty();
    this.popoverEl.createDiv({ cls: "decisions-builder-tech-title", text: spec.title });
    const list = this.popoverEl.createDiv({ cls: "decisions-builder-tech-list" });
    for (const item of spec.items) {
      const row = list.createDiv({ cls: "decisions-builder-tech-item" });
      row.createDiv({ cls: "decisions-builder-tech-code", text: item.code });
      row.createDiv({ cls: "decisions-builder-tech-desc", text: item.desc });
    }
    this.openAt(anchor);
    this.onHighlightYaml(spec.target, spec.fieldScope ?? "", spec.title);
  }

  private openAt(anchor: HTMLElement): void {
    this.popoverEl.removeClass("is-hidden");
    this.position(anchor);
    this.popoverEl.addClass("is-visible");
  }

  private position(anchor: HTMLElement): void {
    const rect = anchor.getBoundingClientRect();
    const popRect = this.popoverEl.getBoundingClientRect();
    const pad = 12;
    const gap = 8;
    let top = rect.top - popRect.height - gap;
    if (top < pad) {
      top = rect.bottom + gap;
    }
    if (top + popRect.height > window.innerHeight - pad) {
      top = Math.max(pad, window.innerHeight - popRect.height - pad);
    }
    let left = rect.left + rect.width / 2 - popRect.width / 2;
    left = Math.max(pad, Math.min(left, window.innerWidth - popRect.width - pad));
    this.popoverEl.style.top = `${Math.round(top)}px`;
    this.popoverEl.style.left = `${Math.round(left)}px`;
  }

  hide(force: boolean): void {
    this.clearTimer();
    if (this.pinnedTrigger && !force) return;
    if (this.pinnedTrigger) {
      this.pinnedTrigger.removeClass("is-open");
      this.pinnedTrigger = null;
    }
    this.activeAnchor = null;
    this.popoverEl.removeClass("is-visible");
    this.popoverEl.addClass("is-hidden");
    this.onClearYaml();
  }

  destroy(): void {
    this.clearTimer();
    document.removeEventListener("mouseover", this.onMouseOver);
    document.removeEventListener("mouseout", this.onMouseOut);
    document.removeEventListener("focusin", this.onFocusIn);
    document.removeEventListener("focusout", this.onFocusOut);
    document.removeEventListener("click", this.onClick);
    document.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("scroll", this.onReposition, true);
    window.removeEventListener("resize", this.onReposition);
    this.popoverEl.remove();
  }
}
