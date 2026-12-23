import { describe, expect, it } from "vitest";
import {
  parseRulesetDocument,
  parseRulesetYaml,
  updateRulesetThresholdInDocument,
} from "../ruleset-schema";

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

  it("allows omitting version and defaults it to 1", () => {
    const yaml = `
rulesets:
  auto_ver:
    glob: "Notes/*.md"
    fields:
      flag:
        type: noul
        instructions: "Check"
`;
    const result = parseRulesetYaml(yaml);
    expect(result.errors).toEqual([]);
    expect(result.config?.rulesets.auto_ver.version).toBe(1);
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

  it("parses global and per-ruleset exclude, where, and exclude_where in Markdown frontmatter", () => {
    const md = `---
model: gemini-decision-2
exclude:
  - "Storage/**"
where:
  file-created:
    on_or_after: "2026-01-01"
exclude_where:
  tags:
    contains_any:
      - "admin/private"
---

\`\`\`yaml
notes-backfill:
  glob: "Notes/**/*.md"
  version: 1
  exclude:
    - "Notes/Books/**"
  where:
    categories:
      not_contains: "Books"
    mood:
      gte: 1
      lte: 5
  exclude_where:
    status:
      in: ["dropped", "done"]
  fields:
    stale:
      type: noul
      instructions: "Is this note stale?"
\`\`\`
`;
    const result = parseRulesetDocument(md, "decision-plugin.md");
    expect(result.errors).toEqual([]);
    expect(result.config?.exclude).toEqual(["Storage/**"]);
    expect(result.config?.where?.["file-created"]).toEqual({ on_or_after: "2026-01-01" });
    expect(result.config?.exclude_where?.tags).toEqual({
      contains_any: ["admin/private"],
    });
    expect(result.config?.rulesets["notes-backfill"].exclude).toEqual(["Notes/Books/**"]);
    expect(result.config?.rulesets["notes-backfill"].where?.categories).toEqual({
      not_contains: "Books",
    });
  });

  it("rejects unknown operators, invalid dates, non-boolean exists, empty lists, bad exclude, and wrong operand types", () => {
    const yaml = `
exclude: "Storage/**"
rulesets:
  bad-filters:
    glob: "Notes/*.md"
    version: 1
    exclude: [""]
    where:
      file-created:
        since: "2026-01-01"
        after: "2026-13-01"
      reviewed:
        exists: "yes"
      status:
        in: []
        eq: ["a"]
      "":
        eq: "x"
      range_err:
        after: "2026-12-01"
        before: "2026-01-01"
      num_err:
        gt: 10
        lt: 2
    exclude_where: "invalid"
    fields:
      a:
        type: noul
        instructions: "Test?"
`;
    const result = parseRulesetYaml(yaml);
    expect(result.config).toBeNull();
    expect(result.errors.some((e) => e.includes("exclude must be an array"))).toBe(true);
    expect(result.errors.some((e) => e.includes("non-empty string"))).toBe(true);
    expect(result.errors.some((e) => e.includes("since"))).toBe(true);
    expect(result.errors.some((e) => e.includes("2026-13-01"))).toBe(true);
    expect(result.errors.some((e) => e.includes("exists"))).toBe(true);
    expect(result.errors.some((e) => e.includes("non-empty array"))).toBe(true);
    expect(result.errors.some((e) => e.includes("eq"))).toBe(true);
    expect(result.errors.some((e) => e.includes("empty field"))).toBe(true);
    expect(result.errors.some((e) => e.includes("contradictory"))).toBe(true);
    expect(result.errors.some((e) => e.includes("exclude_where"))).toBe(true);
  });

  it("rejects non-object where clauses and contradictory numeric ranges", () => {
    const yaml = `
rulesets:
  bad:
    glob: "Notes/*.md"
    version: 1
    where:
      mood: "happy"
    fields:
      a:
        type: noul
        instructions: "Test?"
`;
    const result = parseRulesetYaml(yaml);
    expect(result.config).toBeNull();
    expect(result.errors.some((e) => e.includes("operator object"))).toBe(true);
  });

  it("unions global exclude across frontmatter and code blocks instead of silently overwriting", () => {
    const md = `---
exclude:
  - "Storage/**"
---

\`\`\`yaml
exclude:
  - "Private/**"
notes:
  glob: "**/*.md"
  version: 1
  fields:
    a:
      type: noul
      instructions: "Test?"
\`\`\`
`;
    const result = parseRulesetDocument(md, "decision-plugin.md");
    expect(result.errors).toEqual([]);
    expect(result.config?.exclude).toEqual(["Storage/**", "Private/**"]);
  });

  it("rejects duplicate global where or exclude_where across frontmatter and code blocks", () => {
    const md = `---
where:
  file-created:
    on_or_after: "2026-01-01"
exclude_where:
  tags:
    contains: "private"
---

\`\`\`yaml
where:
  status:
    eq: "todo"
exclude_where:
  status:
    eq: "dropped"
notes:
  glob: "**/*.md"
  version: 1
  fields:
    a:
      type: noul
      instructions: "Test?"
\`\`\`
`;
    const result = parseRulesetDocument(md, "decision-plugin.md");
    expect(result.config).toBeNull();
    expect(result.errors.some((e) => e.includes("duplicate global `where`"))).toBe(true);
    expect(result.errors.some((e) => e.includes("duplicate global `exclude_where`"))).toBe(
      true
    );
  });

  it("parses valid root and per-ruleset triage_mode in YAML and Markdown", () => {
    const yaml = `
triage_mode: skip_flags
rulesets:
  a:
    glob: "A/*.md"
    version: 1
    fields:
      flag:
        type: noul
        instructions: "Check?"
  b:
    glob: "B/*.md"
    version: 1
    triage_mode: apply_best_guess
    fields:
      flag:
        type: noul
        instructions: "Check?"
`;
    const yamlRes = parseRulesetYaml(yaml);
    expect(yamlRes.errors).toEqual([]);
    expect(yamlRes.config?.triage_mode).toBe("skip_flags");
    expect(yamlRes.config?.rulesets.a.triage_mode).toBeUndefined();
    expect(yamlRes.config?.rulesets.b.triage_mode).toBe("apply_best_guess");

    const md = `---
triage_mode: write_flags
---

\`\`\`yaml
daily:
  glob: "Daily/*.md"
  version: 1
  triage_mode: skip_flags
  fields:
    flag:
      type: noul
      instructions: "Check?"
\`\`\`
`;
    const mdRes = parseRulesetDocument(md, "decision-plugin.md");
    expect(mdRes.errors).toEqual([]);
    expect(mdRes.config?.triage_mode).toBe("write_flags");
    expect(mdRes.config?.rulesets.daily.triage_mode).toBe("skip_flags");
  });

  it("rejects invalid triage_mode at root or per-ruleset", () => {
    const yaml = `
triage_mode: auto_ignore
rulesets:
  bad:
    glob: "*.md"
    version: 1
    triage_mode: guess_everything
    fields:
      flag:
        type: noul
        instructions: "Check?"
`;
    const res = parseRulesetYaml(yaml);
    expect(res.config).toBeNull();
    expect(res.errors.some((e) => e.startsWith("triage_mode must be"))).toBe(true);
    expect(res.errors.some((e) => e.includes("rulesets.bad.triage_mode must be"))).toBe(
      true
    );
  });

  it("updates auto_apply_threshold surgically in Markdown and raw YAML while preserving prose and comments", () => {
    const md = `---
model: gemini-decision-2
---

# My Rules

Keep this prose intact.

\`\`\`yaml
daily:
  glob: "Daily/*.md"
  version: 1
  auto_apply_threshold: 0.75 # tuned earlier
  fields:
    rating:
      type: score
      instructions: "Rate day."
      criteria:
        - "1 - Bad"
        - "2 - Good"
\`\`\`

\`\`\`yaml
other:
  glob: "Other/*.md"
  version: 1
  auto_apply_threshold: 0.9
  fields:
    flag:
      type: noul
      instructions: "Check?"
\`\`\`
`;

    const updatedMd = updateRulesetThresholdInDocument(
      md,
      "daily",
      0.65,
      "decision-plugin.md"
    );
    expect(updatedMd.errors).toEqual([]);
    expect(updatedMd.changed).toBe(true);
    expect(updatedMd.updated).toContain("# My Rules\n\nKeep this prose intact.");
    expect(updatedMd.updated).toContain("# tuned earlier");
    expect(updatedMd.updated).toContain("auto_apply_threshold: 0.65");
    expect(updatedMd.updated).toContain("auto_apply_threshold: 0.9");
    expect(parseRulesetDocument(updatedMd.updated, "decision-plugin.md").config?.rulesets.daily.auto_apply_threshold).toBe(0.65);

    // No-op when unchanged
    const sameRes = updateRulesetThresholdInDocument(
      updatedMd.updated,
      "daily",
      0.65,
      "decision-plugin.md"
    );
    expect(sameRes.errors).toEqual([]);
    expect(sameRes.changed).toBe(false);

    // Raw YAML
    const rawYaml = `rulesets:
  daily:
    glob: "Daily/*.md"
    version: 1
    auto_apply_threshold: 0.85
    fields:
      flag:
        type: noul
        instructions: "Check?"
`;
    const yamlRes = updateRulesetThresholdInDocument(rawYaml, "daily", 0.7, "decisions.yaml");
    expect(yamlRes.errors).toEqual([]);
    expect(yamlRes.changed).toBe(true);
    expect(parseRulesetYaml(yamlRes.updated).config?.rulesets.daily.auto_apply_threshold).toBe(0.7);

    // Missing ruleset returns error
    const missingRes = updateRulesetThresholdInDocument(
      rawYaml,
      "nonexistent",
      0.7,
      "decisions.yaml"
    );
    expect(missingRes.changed).toBe(false);
    expect(missingRes.errors[0]).toContain("not found");
  });

  it("updates per-field threshold and flag_above in Markdown and raw YAML while preserving comments", () => {
    const md = `# Rules

Intro prose.

\`\`\`yaml
daily:
  glob: "Daily/*.md"
  version: 1
  auto_apply_threshold: 0.85
  fields:
    meditation:
      type: noul
      threshold: 0.9 # strict
      instructions: "Meditated?"
    contains_pii:
      type: noul
      flag_above: 0.15
      instructions: "Contains PII?"
\`\`\`
`;

    const updatedMed = updateRulesetThresholdInDocument(
      md,
      "daily",
      0.62,
      "decision-plugin.md",
      { name: "meditation", key: "threshold" }
    );
    expect(updatedMed.errors).toEqual([]);
    expect(updatedMed.changed).toBe(true);
    expect(updatedMed.updated).toContain("Intro prose.");
    expect(updatedMed.updated).toContain("# strict");
    expect(updatedMed.updated).toContain("threshold: 0.62");
    expect(updatedMed.updated).toContain("auto_apply_threshold: 0.85");

    const updatedPii = updateRulesetThresholdInDocument(
      updatedMed.updated,
      "daily",
      0.25,
      "decision-plugin.md",
      { name: "contains_pii", key: "flag_above" }
    );
    expect(updatedPii.errors).toEqual([]);
    expect(updatedPii.changed).toBe(true);
    expect(updatedPii.updated).toContain("flag_above: 0.25");

    const parsed = parseRulesetDocument(updatedPii.updated, "decision-plugin.md").config;
    expect(parsed?.rulesets.daily.fields.meditation.threshold).toBe(0.62);
    expect(
      (parsed?.rulesets.daily.fields.contains_pii as { flag_above?: number }).flag_above
    ).toBe(0.25);

    // Missing field error
    const missingField = updateRulesetThresholdInDocument(
      md,
      "daily",
      0.7,
      "decision-plugin.md",
      { name: "nope", key: "threshold" }
    );
    expect(missingField.changed).toBe(false);
    expect(missingField.errors[0]).toContain("not found");
  });

  it("rejects empty-set date and numeric ranges (after === on_or_before, gt === lte)", () => {
    const yamlText = `
rulesets:
  range-check:
    glob: "Notes/*.md"
    version: 1
    where:
      file-created:
        after: "2026-01-01"
        on_or_before: "2026-01-01"
      mood:
        gt: 5
        lte: 5
    fields:
      flag:
        type: noul
        instructions: "Test?"
`;
    const res = parseRulesetYaml(yamlText);
    expect(res.config).toBeNull();
    expect(res.errors.some((e) => e.includes("file-created") && e.includes("contradictory"))).toBe(true);
    expect(res.errors.some((e) => e.includes("mood") && e.includes("contradictory"))).toBe(true);
  });

  it("handles preceding empty yaml blocks without skewing offsets in updateRulesetThresholdInDocument", () => {
    const md = `# Rules

\`\`\`yaml
\`\`\`

\`\`\`yaml
daily:
  glob: "Daily/*.md"
  version: 1
  auto_apply_threshold: 0.85
  fields:
    mood:
      type: noul
      instructions: "Good day?"
\`\`\`
`;
    const res = updateRulesetThresholdInDocument(md, "daily", 0.75, "decision-plugin.md");
    expect(res.errors).toEqual([]);
    expect(res.changed).toBe(true);
    expect(res.updated).toContain("```yaml\n```");
    expect(res.updated).toContain("auto_apply_threshold: 0.75");
    const parsed = parseRulesetDocument(res.updated, "decision-plugin.md");
    expect(parsed.errors).toEqual([]);
    expect(parsed.config?.rulesets.daily.auto_apply_threshold).toBe(0.75);
  });

  it("parses optional free-text description on ruleset, fields, and tag_rules", () => {
    const yamlText = `
rulesets:
  daily:
    description: "  Summarizes daily journal entries for reflection.  "
    glob: "Daily/*.md"
    version: 1
    fields:
      meditation:
        type: noul
        description: "  Checks whether I practiced mindfulness today.  "
        instructions: "Did the author meditate?"
      theme:
        type: choice
        description: "Main focus area of the day."
        instructions: "Pick the main theme."
        criteria:
          work: "Career or job"
          personal: "Home or hobbies"
      mood:
        type: score
        description: "   "
        instructions: "Rate mood."
        criteria:
          - "1 - Low"
          - "2 - High"
    tag_rules:
      description: "Optional topic tags."
      candidates:
        idea: "Contains a new idea."
`;
    const res = parseRulesetYaml(yamlText);
    expect(res.errors).toEqual([]);
    const rs = res.config?.rulesets.daily;
    expect(rs?.description).toBe("Summarizes daily journal entries for reflection.");
    expect(rs?.fields.meditation.description).toBe(
      "Checks whether I practiced mindfulness today."
    );
    expect(rs?.fields.theme.description).toBe("Main focus area of the day.");
    expect(rs?.fields.mood.description).toBeUndefined();
    expect(rs?.tag_rules?.description).toBe("Optional topic tags.");
  });

  it("rejects non-string description values", () => {
    const yamlText = `
rulesets:
  daily:
    description: 123
    glob: "Daily/*.md"
    version: 1
    fields:
      meditation:
        type: noul
        description: ["bad"]
        instructions: "Did the author meditate?"
    tag_rules:
      description: { nested: true }
      candidates:
        idea: "Contains a new idea."
`;
    const res = parseRulesetYaml(yamlText);
    expect(res.config).toBeNull();
    expect(res.errors).toContain("rulesets.daily.description must be a string.");
    expect(res.errors).toContain(
      "rulesets.daily.fields.meditation.description must be a string."
    );
    expect(res.errors).toContain(
      "rulesets.daily.tag_rules.description must be a string."
    );
  });
});
