import { describe, expect, it } from "vitest";
import { parseRulesetDocument, parseRulesetYaml } from "../ruleset-schema";

describe("parseRulesetYaml", () => {
  it("parses a valid multi-ruleset configuration", () => {
    const yaml = `
model: gemini-decision-2
rulesets:
  daily-notes:
    glob: "Daily Notes/*.md"
    version: 2
    auto_apply_threshold: 0.85
    fields:
      primary_theme:
        type: choice
        write_mode: fill_if_empty
        instructions: "Pick the main theme."
        criteria:
          work: "Mostly work"
          personal: "Mostly personal"
      mood:
        type: score
        write_mode: fill_if_empty
        instructions: "Rate mood."
        criteria:
          - "1 - Low"
          - "2 - Neutral"
          - "3 - High"
      has_blocker:
        type: noul
        write_mode: update
        instructions: "Mentions a blocker?"
  inbox:
    glob: "Inbox/*.md"
    version: 1
    track_body_hash: false
    tag_rules:
      threshold: 0.8
      write_mode: append_tags
      candidates:
        "#idea": "Proposes something new"
`;
    const result = parseRulesetYaml(yaml);
    expect(result.errors).toEqual([]);
    expect(result.config?.model).toBe("gemini-decision-2");
    expect(Object.keys(result.config?.rulesets ?? {})).toEqual(["daily-notes", "inbox"]);
    expect(result.config?.rulesets.inbox.track_body_hash).toBe(false);
  });

  it("rejects choice with fewer than 2 options", () => {
    const yaml = `
rulesets:
  test:
    glob: "*.md"
    version: 1
    fields:
      kind:
        type: choice
        instructions: "Pick one."
        criteria:
          only_one: "Only option"
`;
    const result = parseRulesetYaml(yaml);
    expect(result.config).toBeNull();
    expect(result.errors.some((e) => e.includes("at least 2 options"))).toBe(true);
  });

  it("rejects score with fewer than 2 levels", () => {
    const yaml = `
rulesets:
  test:
    glob: "*.md"
    version: 1
    fields:
      rating:
        type: score
        instructions: "Rate it."
        criteria:
          - "1 - Only level"
`;
    const result = parseRulesetYaml(yaml);
    expect(result.config).toBeNull();
    expect(result.errors.some((e) => e.includes("at least 2 rubric levels"))).toBe(true);
  });

  it("rejects out-of-range thresholds, invalid write_mode, and missing glob/version", () => {
    const yaml = `
rulesets:
  bad:
    version: 0
    auto_apply_threshold: 1.5
    fields:
      flag:
        type: noul
        instructions: "Check"
        flag_above: -0.1
        write_mode: overwrite
`;
    const result = parseRulesetYaml(yaml);
    expect(result.config).toBeNull();
    expect(result.errors.some((e) => e.includes("bad.glob"))).toBe(true);
    expect(result.errors.some((e) => e.includes("bad.version"))).toBe(true);
    expect(result.errors.some((e) => e.includes("auto_apply_threshold"))).toBe(true);
    expect(result.errors.some((e) => e.includes("flag_above"))).toBe(true);
    expect(result.errors.some((e) => e.includes("write_mode"))).toBe(true);
  });

  it("reports YAML syntax errors cleanly", () => {
    const result = parseRulesetYaml("rulesets: [unclosed");
    expect(result.config).toBeNull();
    expect(result.errors[0]).toContain("YAML parse error");
  });
});

describe("parseRulesetDocument (Markdown)", () => {
  it("parses frontmatter model and multiple shorthand yaml code blocks", () => {
    const md = `---
model: gemini-decision-2
---

# My Rules

## Daily Notes

\`\`\`yaml
daily-notes:
  glob: "Daily Notes/*.md"
  version: 1
  fields:
    has_blocker:
      type: noul
      write_mode: update
      instructions: "Mentions a blocker?"
\`\`\`

## Inbox

\`\`\`yaml
inbox-triage:
  glob: "Inbox/*.md"
  version: 2
  track_body_hash: false
  tag_rules:
    threshold: 0.8
    candidates:
      "#idea": "New idea"
\`\`\`
`;
    const result = parseRulesetDocument(md, "decision-plugin.md");
    expect(result.errors).toEqual([]);
    expect(result.config?.model).toBe("gemini-decision-2");
    expect(Object.keys(result.config?.rulesets ?? {})).toEqual([
      "daily-notes",
      "inbox-triage",
    ]);
    expect(result.config?.rulesets["inbox-triage"].track_body_hash).toBe(false);
  });

  it("supports ```decisions blocks with explicit rulesets wrapper", () => {
    const md = `# Rules

\`\`\`decisions
model: gemini-decision-1
rulesets:
  clippings:
    glob: "Clippings/*.md"
    version: 1
    fields:
      worth_summary:
        type: noul
        instructions: "Worth summarizing?"
\`\`\`
`;
    const result = parseRulesetDocument(md, "Rules.md");
    expect(result.errors).toEqual([]);
    expect(result.config?.model).toBe("gemini-decision-1");
    expect(Object.keys(result.config?.rulesets ?? {})).toEqual(["clippings"]);
  });

  it("rejects duplicate ruleset IDs across code blocks", () => {
    const md = `
\`\`\`yaml
daily:
  glob: "Daily/*.md"
  version: 1
  fields:
    a:
      type: noul
      instructions: "First?"
\`\`\`

\`\`\`yaml
daily:
  glob: "Daily/*.md"
  version: 1
  fields:
    b:
      type: noul
      instructions: "Second?"
\`\`\`
`;
    const result = parseRulesetDocument(md, "Rules.md");
    expect(result.config).toBeNull();
    expect(result.errors.some((e) => e.includes('Duplicate ruleset ID "daily"'))).toBe(
      true
    );
  });

  it("reports clear error when Markdown note has no yaml/decisions blocks", () => {
    const result = parseRulesetDocument("# Just prose\n\nNo rules here.", "Rules.md");
    expect(result.config).toBeNull();
    expect(result.errors[0]).toContain("No fenced");
  });

  it("falls back to raw YAML parsing for .yaml files", () => {
    const yaml = `
rulesets:
  notes:
    glob: "Notes/*.md"
    version: 1
    fields:
      stale:
        type: noul
        instructions: "Is this note stale?"
`;
    const result = parseRulesetDocument(yaml, "decisions.yaml");
    expect(result.errors).toEqual([]);
    expect(Object.keys(result.config?.rulesets ?? {})).toEqual(["notes"]);
  });
});
