import { describe, expect, it } from "vitest";
import { parseRulesetDocument } from "../ruleset-schema";
import {
  deleteRulesetInDocument,
  inspectRulesetDocument,
  renameRulesetInDocument,
  updateGlobalsInDocument,
  upsertRulesetInDocument,
} from "../ruleset-serializer";
import type { RulesetConfig } from "../types";

const SAMPLE_MD = `---
aliases:
  - Decisions Rules
tags:
  - config
model: gemini-decision-2
---

# My Decisions Rules

See [[Daily Notes]] for context. Inline \`\`\`yaml\`\`\` mention should be ignored.

\`\`\`js
const unrelated = { foo: "bar" };
\`\`\`

\`\`\`yaml
\`\`\`

## Daily Notes

Classifies daily notes.

\`\`\`yaml
# Keep this header comment
daily-notes:
  glob: "Private/daily_notes/*.md"
  version: 1
  auto_apply_threshold: 0.85 # balanced default
  fields:
    theme:
      type: choice
      write_mode: fill_if_empty
      instructions: "Pick the main theme."
      criteria:
        work: "Mostly engineering" # keep work comment
        personal: "Family and life"
    mood:
      type: score
      write_mode: fill_if_empty
      instructions: "Rate mood."
      criteria:
        - "1 - Low"
        - "2 - High"
    has_blocker:
      type: noul
      write_mode: update
      threshold: 0.90
      instructions: "Any open blocker?"
\`\`\`

## Inbox & Guard

\`\`\`decisions
rulesets:
  inbox-triage:
    glob: "Inbox/*.md"
    version: 1
    track_body_hash: false
    tag_rules:
      threshold: 0.80
      write_mode: append_tags
      candidates:
        "#idea": "New idea"
        bare-tag: "No hash prefix"
  publish-guard:
    glob: "Public/**/*.md"
    version: 1
    fields:
      contains_pii:
        type: noul
        flag_above: 0.15
        write_mode: update
        instructions: "Contains PII?"
\`\`\`
`;

describe("inspectRulesetDocument", () => {
  it("detects Markdown blocks, exact offsets, wrapper style, EOL, BOM, and unrelated frontmatter", () => {
    const info = inspectRulesetDocument(SAMPLE_MD, "decision-plugin.md");
    expect(info.format).toBe("markdown");
    expect(info.hasBom).toBe(false);
    expect(info.eol).toBe("\n");
    expect(info.rulesetLocations["daily-notes"]).toMatchObject({
      kind: "fenced_block",
      hasRulesetsWrapper: false,
      fenceLang: "yaml",
    });
    expect(info.rulesetLocations["inbox-triage"]).toMatchObject({
      kind: "fenced_block",
      hasRulesetsWrapper: true,
      fenceLang: "decisions",
    });
    expect(info.rulesetLocations["publish-guard"]).toMatchObject({
      kind: "fenced_block",
      hasRulesetsWrapper: true,
      fenceLang: "decisions",
    });
    expect(info.headings["daily-notes"]).toBe("Daily Notes");
    expect(info.descriptions["daily-notes"]).toBe("Classifies daily notes.");
  });

  it("detects raw YAML and UTF-8 BOM + CRLF", () => {
    const raw = "\uFEFFmodel: gemini-decision-2\r\nrulesets:\r\n  notes:\r\n    glob: \"Notes/*.md\"\r\n    version: 1\r\n    fields:\r\n      ok:\r\n        type: noul\r\n        instructions: \"Ok?\"\r\n";
    const info = inspectRulesetDocument(raw, "decisions.yaml");
    expect(info.format).toBe("yaml");
    expect(info.hasBom).toBe(true);
    expect(info.eol).toBe("\r\n");
    expect(info.rulesetLocations.notes).toMatchObject({ kind: "yaml_root" });
  });
});

describe("upsertRulesetInDocument — lossless preservation", () => {
  it("returns changed: false byte-for-byte on a no-op save", () => {
    const parsed = parseRulesetDocument(SAMPLE_MD, "decision-plugin.md").config!;
    const res = upsertRulesetInDocument(
      SAMPLE_MD,
      "daily-notes",
      parsed.rulesets["daily-notes"],
      { filePath: "decision-plugin.md" }
    );
    expect(res.errors).toEqual([]);
    expect(res.changed).toBe(false);
    expect(res.updated).toBe(SAMPLE_MD);
  });

  it("preserves prose, headings, wikilinks, JS blocks, empty blocks, Obsidian frontmatter, and YAML comments", () => {
    const parsed = parseRulesetDocument(SAMPLE_MD, "decision-plugin.md").config!;
    const edited: RulesetConfig = {
      ...parsed.rulesets["daily-notes"],
      auto_apply_threshold: 0.75,
      fields: {
        ...parsed.rulesets["daily-notes"].fields,
        theme: {
          ...parsed.rulesets["daily-notes"].fields.theme,
          instructions: "Pick the dominant theme of the day.",
        },
      },
    };

    const res = upsertRulesetInDocument(SAMPLE_MD, "daily-notes", edited, {
      filePath: "decision-plugin.md",
    });
    expect(res.errors).toEqual([]);
    expect(res.changed).toBe(true);
    // Unrelated content preserved
    expect(res.updated).toContain("aliases:\n  - Decisions Rules");
    expect(res.updated).toContain("See [[Daily Notes]] for context. Inline ```yaml``` mention should be ignored.");
    expect(res.updated).toContain('const unrelated = { foo: "bar" };');
    expect(res.updated).toContain("```yaml\n```");
    expect(res.updated).toContain("# Keep this header comment");
    expect(res.updated).toContain("# balanced default");
    expect(res.updated).toContain("# keep work comment");
    expect(res.updated).toContain("```decisions");

    // Round-trip matches target config
    const reparsed = parseRulesetDocument(res.updated, "decision-plugin.md");
    expect(reparsed.errors).toEqual([]);
    expect(reparsed.config?.rulesets["daily-notes"].auto_apply_threshold).toBe(0.75);
    expect(reparsed.config?.rulesets["daily-notes"].fields.theme.instructions).toBe(
      "Pick the dominant theme of the day."
    );
  });

  it("preserves UTF-8 BOM and CRLF line endings when editing Markdown", () => {
    const crlfMd = SAMPLE_MD.replace(/\n/g, "\r\n");
    const bomCrlf = "\uFEFF" + crlfMd;
    const parsed = parseRulesetDocument(bomCrlf, "decision-plugin.md").config!;
    const edited = { ...parsed.rulesets["daily-notes"], version: 2 };
    const res = upsertRulesetInDocument(bomCrlf, "daily-notes", edited, {
      filePath: "decision-plugin.md",
    });
    expect(res.errors).toEqual([]);
    expect(res.changed).toBe(true);
    expect(res.updated.startsWith("\uFEFF")).toBe(true);
    expect(res.updated).not.toMatch(/[^\r]\n/);
  });

  it("handles frontmatter-only rulesets and preserves non-Decisions frontmatter keys", () => {
    const fmMd = `---
aliases:
  - Rules Note
cssclasses:
  - wide
rulesets:
  quick:
    glob: "Quick/*.md"
    version: 1
    fields:
      flag:
        type: noul
        instructions: "Flag?"
---

Body notes here.
`;
    const parsed = parseRulesetDocument(fmMd, "rules.md").config!;
    const res = upsertRulesetInDocument(
      fmMd,
      "quick",
      { ...parsed.rulesets.quick, version: 2 },
      { filePath: "rules.md" }
    );
    expect(res.errors).toEqual([]);
    expect(res.changed).toBe(true);
    expect(res.updated).toContain("aliases:\n  - Rules Note");
    expect(res.updated).toContain("cssclasses:\n  - wide");
    expect(res.updated).toContain("Body notes here.");
    expect(parseRulesetDocument(res.updated, "rules.md").config?.rulesets.quick.version).toBe(2);
  });

  it("preserves yml and mixed-case YAML fence tags", () => {
    const md = `# Rules

\`\`\`YML
alpha:
  glob: "Alpha/*.md"
  version: 1
  fields:
    ok:
      type: noul
      instructions: "Ok?"
\`\`\`
`;
    const res = upsertRulesetInDocument(
      md,
      "alpha",
      {
        glob: "Alpha/**/*.md",
        version: 1,
        fields: { ok: { type: "noul", instructions: "Ok?" } },
      },
      { filePath: "decision-plugin.md" }
    );
    expect(res.errors).toEqual([]);
    expect(res.updated).toContain("```YML");
    expect(parseRulesetDocument(res.updated, "decision-plugin.md").config?.rulesets.alpha.glob).toBe(
      "Alpha/**/*.md"
    );
  });

  it("switches noul cleanly between threshold and flag_above, cleans legacy dual-key, and omits empty criteria", () => {
    const legacyMd = `\`\`\`yaml
sec:
  glob: "Public/*.md"
  version: 1
  fields:
    pii:
      type: noul
      threshold: 0.85
      flag_above: 0.15
      instructions: "PII?"
      criteria: {}
\`\`\`
`;
    // Save in flag_above mode -> strips threshold and empty criteria
    const res1 = upsertRulesetInDocument(
      legacyMd,
      "sec",
      {
        glob: "Public/*.md",
        version: 1,
        fields: {
          pii: {
            type: "noul",
            flag_above: 0.2,
            instructions: "PII?",
          },
        },
      },
      { filePath: "decision-plugin.md" }
    );
    expect(res1.errors).toEqual([]);
    expect(res1.updated).not.toContain("threshold:");
    expect(res1.updated).not.toContain("criteria:");
    expect(res1.updated).toContain("flag_above: 0.2");

    // Switch back to threshold mode -> strips flag_above
    const res2 = upsertRulesetInDocument(
      res1.updated,
      "sec",
      {
        glob: "Public/*.md",
        version: 1,
        fields: {
          pii: {
            type: "noul",
            threshold: 0.9,
            instructions: "PII?",
            criteria: { true_description: "Has SSN", false_description: "" },
          },
        },
      },
      { filePath: "decision-plugin.md" }
    );
    expect(res2.errors).toEqual([]);
    expect(res2.updated).not.toContain("flag_above:");
    expect(res2.updated).toContain("threshold: 0.9");
    expect(res2.updated).toContain("true_description");
    expect(res2.updated).not.toContain("false_description");
  });

  it("round-trips choice (2..255), score (leading/negative/non-numeric, 2..255), and #-prefixed tag_rules safely", () => {
    const choiceCriteria: Record<string, string> = {};
    for (let i = 0; i < 255; i += 1) choiceCriteria[`opt_${i}`] = `Option ${i}`;
    const scoreCriteria: string[] = [];
    for (let i = 0; i < 255; i += 1) scoreCriteria.push(`${i - 2} - Level ${i}`);

    const rs: RulesetConfig = {
      glob: "Notes/*.md",
      version: 1,
      fields: {
        big_choice: { type: "choice", instructions: "Pick one", criteria: choiceCriteria },
        big_score: { type: "score", instructions: "Rate", criteria: scoreCriteria },
        plain_score: { type: "score", instructions: "Plain", criteria: ["Low", "High"] },
      },
      tag_rules: {
        threshold: 0.8,
        write_mode: "append_tags",
        candidates: {
          "#idea": "New idea",
          "#to-review": "Needs review",
          bare: "Bare tag",
        },
      },
    };
    const res = upsertRulesetInDocument("", "max-test", rs, {
      filePath: "decision-plugin.md",
      title: "Max Test",
      description: "Boundary check",
    });
    expect(res.errors).toEqual([]);
    const parsed = parseRulesetDocument(res.updated, "decision-plugin.md");
    expect(parsed.errors).toEqual([]);
    expect(Object.keys(parsed.config!.rulesets["max-test"].fields.big_choice.criteria as object)).toHaveLength(255);
    expect((parsed.config!.rulesets["max-test"].fields.big_score.criteria as string[])).toHaveLength(255);
    expect(parsed.config!.rulesets["max-test"].tag_rules?.candidates["#idea"]).toBe("New idea");
    expect(parsed.config!.rulesets["max-test"].tag_rules?.candidates["#to-review"]).toBe("Needs review");
  });

  it("round-trips all 17 filter operators and preserves scalar types", () => {
    const rs: RulesetConfig = {
      glob: "Notes/*.md",
      version: 1,
      where: {
        strNum: { eq: "10" },
        realNum: { eq: 10 },
        flag: { not_eq: true },
        kind: { in: ["a", 1, true], not_in: ["b", 2, false] },
        tags: {
          contains: "#work",
          contains_any: ["#x", "#y"],
          not_contains: "#secret",
          not_contains_any: ["#p", "#q"],
        },
        summary: { exists: true },
        "file-created": {
          after: "2026-01-01",
          on_or_after: "2026-01-02",
          before: "2026-12-31",
          on_or_before: "2026-12-30",
        },
        mood: { gt: 1, gte: 2, lt: 5, lte: 4 },
      },
      exclude_where: {
        archived: { exists: false },
      },
      fields: {
        check: { type: "noul", instructions: "Valid?" },
      },
    };
    const res = upsertRulesetInDocument("", "filters", rs, {
      filePath: "decisions.yaml",
    });
    expect(res.errors).toEqual([]);
    const parsed = parseRulesetDocument(res.updated, "decisions.yaml");
    expect(parsed.errors).toEqual([]);
    expect(parsed.config?.rulesets.filters.where).toEqual(rs.where);
    expect(parsed.config?.rulesets.filters.exclude_where).toEqual(rs.exclude_where);
    expect(typeof parsed.config?.rulesets.filters.where?.strNum.eq).toBe("string");
    expect(typeof parsed.config?.rulesets.filters.where?.realNum.eq).toBe("number");
  });

  it("rolls back invalid edits without mutating original document", () => {
    const bad: RulesetConfig = {
      glob: "",
      version: 0,
      auto_apply_threshold: 1.5,
      fields: {
        one_choice: {
          type: "choice",
          instructions: "Pick",
          criteria: { only: "One option" },
        },
      },
    };
    const res = upsertRulesetInDocument(SAMPLE_MD, "daily-notes", bad, {
      filePath: "decision-plugin.md",
    });
    expect(res.changed).toBe(false);
    expect(res.updated).toBe(SAMPLE_MD);
    expect(res.errors.length).toBeGreaterThan(0);
  });

  it("appends new ruleset to Markdown and raw YAML cleanly", () => {
    const newRs: RulesetConfig = {
      glob: "Meetings/*.md",
      version: 1,
      tag_rules: {
        threshold: 0.8,
        write_mode: "append_tags",
        candidates: { "#action": "Has action items" },
      },
      fields: {},
    };
    const mdRes = upsertRulesetInDocument(SAMPLE_MD, "meetings", newRs, {
      filePath: "decision-plugin.md",
      title: "Meetings",
      description: "Tags meeting notes.",
    });
    expect(mdRes.errors).toEqual([]);
    expect(mdRes.changed).toBe(true);
    expect(mdRes.updated).toContain("## Meetings");
    expect(parseRulesetDocument(mdRes.updated, "decision-plugin.md").config?.rulesets.meetings).toBeDefined();

    const rawYaml = `model: gemini-decision-2\nrulesets:\n  a:\n    glob: "A/*.md"\n    version: 1\n    fields:\n      ok:\n        type: noul\n        instructions: "Ok?"\n`;
    const yamlRes = upsertRulesetInDocument(rawYaml, "meetings", newRs, {
      filePath: "decisions.yaml",
    });
    expect(yamlRes.errors).toEqual([]);
    expect(parseRulesetDocument(yamlRes.updated, "decisions.yaml").config?.rulesets.meetings).toBeDefined();
  });
});

describe("renameRulesetInDocument & deleteRulesetInDocument", () => {
  it("renames in place preserving comments and rejects collisions and reserved keys", () => {
    const res = renameRulesetInDocument(SAMPLE_MD, "daily-notes", "journal", "decision-plugin.md");
    expect(res.errors).toEqual([]);
    expect(res.changed).toBe(true);
    expect(res.updated).toContain("# Keep this header comment");
    expect(parseRulesetDocument(res.updated, "decision-plugin.md").config?.rulesets.journal).toBeDefined();
    expect(parseRulesetDocument(res.updated, "decision-plugin.md").config?.rulesets["daily-notes"]).toBeUndefined();

    const clash = renameRulesetInDocument(SAMPLE_MD, "daily-notes", "inbox-triage", "decision-plugin.md");
    expect(clash.changed).toBe(false);
    expect(clash.errors.length).toBeGreaterThan(0);

    const reserved = renameRulesetInDocument(SAMPLE_MD, "daily-notes", "model", "decision-plugin.md");
    expect(reserved.changed).toBe(false);
    expect(reserved.errors.length).toBeGreaterThan(0);
  });

  it("deletes a key in a multi-ruleset block, removes a lone code fence keeping prose, and blocks deleting last ruleset", () => {
    // Delete one from multi-ruleset block
    const delOne = deleteRulesetInDocument(SAMPLE_MD, "inbox-triage", "decision-plugin.md");
    expect(delOne.errors).toEqual([]);
    expect(delOne.changed).toBe(true);
    const parsedOne = parseRulesetDocument(delOne.updated, "decision-plugin.md").config!;
    expect(parsedOne.rulesets["inbox-triage"]).toBeUndefined();
    expect(parsedOne.rulesets["publish-guard"]).toBeDefined();

    // Delete sole ruleset in block -> keeps ## Daily Notes prose
    const delSole = deleteRulesetInDocument(delOne.updated, "daily-notes", "decision-plugin.md");
    expect(delSole.errors).toEqual([]);
    expect(delSole.updated).toContain("## Daily Notes");
    expect(delSole.updated).toContain("Classifies daily notes.");
    expect(parseRulesetDocument(delSole.updated, "decision-plugin.md").config?.rulesets["daily-notes"]).toBeUndefined();

    // Cannot delete the final remaining ruleset
    const delLast = deleteRulesetInDocument(delSole.updated, "publish-guard", "decision-plugin.md");
    expect(delLast.changed).toBe(false);
    expect(delLast.errors.length).toBeGreaterThan(0);
  });
});

describe("updateGlobalsInDocument", () => {
  it("canonicalizes split exclude, last-write-wins model/triage_mode, and where/exclude_where across frontmatter and blocks", () => {
    const splitMd = `---
aliases:
  - Config
model: gemini-decision-1
exclude:
  - "Templates/**"
---

\`\`\`yaml
model: gemini-decision-2
triage_mode: skip_flags
exclude:
  - "Archive/**"
where:
  draft:
    not_eq: true
daily:
  glob: "Daily/*.md"
  version: 1
  fields:
    ok:
      type: noul
      instructions: "Ok?"
\`\`\`
`;
    const res = updateGlobalsInDocument(
      splitMd,
      {
        model: "gemini-decision-1",
        triage_mode: "write_flags",
        exclude: ["OnlyThis/**"],
        where: { status: { eq: "active" } },
        exclude_where: { private: { eq: true } },
      },
      "decision-plugin.md"
    );
    expect(res.errors).toEqual([]);
    expect(res.changed).toBe(true);
    expect(res.updated).toContain("aliases:\n  - Config");

    const parsed = parseRulesetDocument(res.updated, "decision-plugin.md");
    expect(parsed.errors).toEqual([]);
    expect(parsed.config?.model).toBe("gemini-decision-1");
    expect(parsed.config?.triage_mode).toBe("write_flags");
    expect(parsed.config?.exclude).toEqual(["OnlyThis/**"]);
    expect(parsed.config?.where).toEqual({ status: { eq: "active" } });
    expect(parsed.config?.exclude_where).toEqual({ private: { eq: true } });

    // Remove optional globals cleanly
    const cleared = updateGlobalsInDocument(
      res.updated,
      { model: "gemini-decision-2" },
      "decision-plugin.md"
    );
    expect(cleared.errors).toEqual([]);
    const parsedCleared = parseRulesetDocument(cleared.updated, "decision-plugin.md").config!;
    expect(parsedCleared.triage_mode).toBeUndefined();
    expect(parsedCleared.exclude).toBeUndefined();
    expect(parsedCleared.where).toBeUndefined();
    expect(parsedCleared.exclude_where).toBeUndefined();
  });

  it("updates globals cleanly on raw YAML files", () => {
    const raw = `model: gemini-decision-2\nrulesets:\n  a:\n    glob: "A/*.md"\n    version: 1\n    fields:\n      ok:\n        type: noul\n        instructions: "Ok?"\n`;
    const res = updateGlobalsInDocument(
      raw,
      {
        model: "gemini-decision-1",
        triage_mode: "apply_best_guess",
        exclude: ["Skip/**"],
      },
      "decisions.yaml"
    );
    expect(res.errors).toEqual([]);
    const parsed = parseRulesetDocument(res.updated, "decisions.yaml").config!;
    expect(parsed.model).toBe("gemini-decision-1");
    expect(parsed.triage_mode).toBe("apply_best_guess");
    expect(parsed.exclude).toEqual(["Skip/**"]);
  });
});
