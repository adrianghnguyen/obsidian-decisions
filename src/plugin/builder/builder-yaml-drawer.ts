import { Notice } from "obsidian";

export interface YamlDrawerOptions {
  mode: "current" | "full";
  yamlText: string;
  issueCount: number;
  onModeChange: (mode: "current" | "full") => void;
  onClose: () => void;
}

export class BuilderYamlDrawer {
  private codeEl: HTMLElement | null = null;
  private chipEl: HTMLElement | null = null;

  constructor(private readonly containerEl: HTMLElement) {}

  render(opts: YamlDrawerOptions): void {
    this.containerEl.empty();

    const header = this.containerEl.createDiv({ cls: "decisions-builder-yaml-header" });
    const tabs = header.createDiv({ cls: "decisions-builder-yaml-tabs" });

    const curBtn = tabs.createEl("button", {
      cls: `decisions-builder-pill is-clickable ${opts.mode === "current" ? "is-primary" : "is-muted"}`,
      text: "This rule",
      attr: { type: "button" },
    });
    curBtn.addEventListener("click", () => opts.onModeChange("current"));

    const fullBtn = tabs.createEl("button", {
      cls: `decisions-builder-pill is-clickable ${opts.mode === "full" ? "is-primary" : "is-muted"}`,
      text: "Full file",
      attr: { type: "button" },
    });
    fullBtn.addEventListener("click", () => opts.onModeChange("full"));

    const actions = header.createDiv({ cls: "decisions-builder-yaml-actions" });
    const copyBtn = actions.createEl("button", {
      cls: "decisions-builder-btn is-sm",
      text: "Copy",
      attr: { type: "button" },
    });
    copyBtn.addEventListener("click", () => {
      void navigator.clipboard.writeText(opts.yamlText).then(
        () => new Notice("YAML copied to clipboard."),
        () => new Notice("Could not copy YAML.")
      );
    });

    const closeBtn = actions.createEl("button", {
      cls: "decisions-builder-btn is-ghost is-sm",
      text: "×",
      attr: { type: "button", title: "Close YAML drawer", "aria-label": "Close YAML drawer" },
    });
    closeBtn.addEventListener("click", opts.onClose);

    const sub = this.containerEl.createDiv({ cls: "decisions-builder-yaml-sub" });
    sub.createDiv({
      text: "Live YAML saved inside your rules file. Hover any option to highlight its line.",
    });
    this.chipEl = sub.createDiv({
      cls: "decisions-builder-pill is-primary is-hidden",
    });

    const scroll = this.containerEl.createDiv({ cls: "decisions-builder-yaml-scroll" });
    this.codeEl = scroll.createEl("pre", { cls: "decisions-builder-yaml-pre" });
    this.renderLines(opts.yamlText);

    const footer = this.containerEl.createDiv({
      cls: `decisions-builder-yaml-footer ${opts.issueCount === 0 ? "is-valid" : "is-invalid"}`,
    });
    footer.setText(
      opts.issueCount === 0
        ? "Valid YAML — ready to save"
        : `${opts.issueCount} ${opts.issueCount === 1 ? "issue" : "issues"} to fix before saving`
    );
  }

  updateText(yamlText: string, issueCount: number): void {
    if (this.codeEl) {
      this.renderLines(yamlText);
    }
    const footer = this.containerEl.querySelector<HTMLElement>(".decisions-builder-yaml-footer");
    if (footer) {
      footer.removeClass("is-valid", "is-invalid");
      footer.addClass(issueCount === 0 ? "is-valid" : "is-invalid");
      footer.setText(
        issueCount === 0
          ? "Valid YAML — ready to save"
          : `${issueCount} ${issueCount === 1 ? "issue" : "issues"} to fix before saving`
      );
    }
  }

  clearHighlight(): void {
    this.codeEl?.querySelectorAll(".decisions-builder-yaml-line.is-highlighted").forEach((el) => {
      el.removeClass("is-highlighted");
    });
    this.chipEl?.addClass("is-hidden");
  }

  highlightTargets(targetKey: string, fieldScope = "", labelHint = ""): void {
    this.clearHighlight();
    if (!this.codeEl || !targetKey) return;
    const keys = targetKey
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const matches: HTMLElement[] = [];
    for (const k of keys) {
      const sel = fieldScope
        ? `.decisions-builder-yaml-line[data-line-key="${k}"][data-field-scope="${CSS.escape(fieldScope)}"]`
        : `.decisions-builder-yaml-line[data-line-key="${k}"]`;
      this.codeEl.querySelectorAll<HTMLElement>(sel).forEach((el) => matches.push(el));
    }

    let omittedDefault = false;
    if (matches.length === 0) {
      const fallbackSel = fieldScope
        ? `.decisions-builder-yaml-line[data-line-key="field:header"][data-field-scope="${CSS.escape(fieldScope)}"]`
        : `.decisions-builder-yaml-line[data-line-key="ruleset:header"], .decisions-builder-yaml-line[data-line-key="frontmatter:delim"]`;
      const fb = this.codeEl.querySelector<HTMLElement>(fallbackSel);
      if (fb) {
        matches.push(fb);
        omittedDefault = true;
      }
    }

    for (const el of matches) {
      el.addClass("is-highlighted");
    }
    if (matches.length > 0) {
      matches[0].scrollIntoView({ behavior: "smooth", block: "nearest" });
      if (this.chipEl) {
        const label = labelHint || keys[0].replace(/^(ruleset|field|frontmatter):/, "");
        this.chipEl.setText(
          omittedDefault
            ? `Default (omitted in YAML): ${label}`
            : `Highlighted: ${label}`
        );
        this.chipEl.removeClass("is-hidden");
      }
    }
  }

  private renderLines(text: string): void {
    if (!this.codeEl) return;
    this.codeEl.empty();

    let inFrontmatter = false;
    let inFields = false;
    let inTagRules = false;
    let currentField = "";

    for (const line of text.split("\n")) {
      let lineKey = "";
      let fieldScope = "";

      if (line.trim() === "---") {
        inFrontmatter = !inFrontmatter;
        inFields = false;
        inTagRules = false;
        currentField = "";
        lineKey = "frontmatter:delim";
      } else if (inFrontmatter) {
        const fmKey = line.match(/^([a-zA-Z0-9_-]+):/);
        if (fmKey) lineKey = `frontmatter:${fmKey[1]}`;
        else if (/^\s+-\s/.test(line)) lineKey = "frontmatter:exclude";
      } else if (/^```/.test(line) || /^#/.test(line)) {
        inFields = false;
        inTagRules = false;
        currentField = "";
      } else {
        const rsMatch = line.match(/^([a-zA-Z0-9_-]+|"[^"]+"):\s*$/);
        if (rsMatch) {
          inFields = false;
          inTagRules = false;
          currentField = "";
          lineKey = "ruleset:header";
        } else {
          const lvl2 = line.match(/^  ([a-zA-Z0-9_-]+):/);
          if (lvl2) {
            const k = lvl2[1];
            inFields = k === "fields";
            inTagRules = k === "tag_rules";
            currentField = "";
            lineKey = `ruleset:${k}`;
          } else if (inFields) {
            const lvl4 = line.match(/^    ([a-zA-Z0-9_.-]+|"[^"]+"):\s*$/);
            const lvl6 = line.match(/^      ([a-zA-Z0-9_-]+):/);
            if (lvl4) {
              currentField = lvl4[1].replace(/^"|"$/g, "");
              lineKey = "field:header";
              fieldScope = currentField;
            } else if (lvl6 && currentField) {
              lineKey = `field:${lvl6[1]}`;
              fieldScope = currentField;
            } else if (currentField && /^\s{8,}/.test(line)) {
              lineKey = "field:criteria";
              fieldScope = currentField;
            }
          } else if (inTagRules) {
            const lvl4t = line.match(/^    ([a-zA-Z0-9_-]+):/);
            if (lvl4t) lineKey = `tag_rules:${lvl4t[1]}`;
            else if (/^\s{6,}/.test(line)) lineKey = "tag_rules:candidates";
          } else if (/^\s{4,}/.test(line)) {
            lineKey = "ruleset:filters";
          }
        }
      }

      const span = this.codeEl.createEl("span", {
        cls: "decisions-builder-yaml-line",
        attr: {
          ...(lineKey ? { "data-line-key": lineKey } : {}),
          ...(fieldScope ? { "data-field-scope": fieldScope } : {}),
        },
      });

      if (/^```/.test(line) || /^---/.test(line) || /^#/.test(line)) {
        span.createSpan({ cls: "decisions-yaml-comment", text: line || " " });
      } else {
        const kv = line.match(/^(\s*)([a-zA-Z0-9_.-]+|"[^"]*")(:[ \t]*)(.*)$/);
        if (kv) {
          const [, indent, key, colon, val] = kv;
          if (indent) span.appendText(indent);
          span.createSpan({ cls: "decisions-yaml-key", text: key });
          span.appendText(colon);
          if (/^".*"$/.test(val) || val.startsWith("[")) {
            span.createSpan({ cls: "decisions-yaml-str", text: val });
          } else if (/^(true|false|null)$/.test(val)) {
            span.createSpan({ cls: "decisions-yaml-bool", text: val });
          } else if (/^-?\d+(\.\d+)?$/.test(val)) {
            span.createSpan({ cls: "decisions-yaml-num", text: val });
          } else {
            span.appendText(val);
          }
        } else {
          const listStr = line.match(/^(\s*-\s+)(".*")$/);
          if (listStr) {
            span.appendText(listStr[1]);
            span.createSpan({ cls: "decisions-yaml-str", text: listStr[2] });
          } else {
            span.setText(line || " ");
          }
        }
      }
    }
  }
}
