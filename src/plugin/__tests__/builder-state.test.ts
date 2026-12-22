import { describe, expect, it } from "vitest";
import { parseRulesetDocument } from "../../core/ruleset-schema";
import {
  addBuilderRuleset,
  bumpVersionsForRecheck,
  deleteBuilderRuleset,
  duplicateBuilderRuleset,
  getRulesNeedingRecheck,
  isBuilderDirty,
  loadBuilderState,
  serializeBuilderStateToDocument,
  toDecisionsConfig,
  type BuilderDocumentState,
} from "../builder/builder-state";

const SAMPLE_MD = `---
aliases:
  - Decisions Rules
model: gemini-decision-2
triage_mode: write_flags
exclude:
  - "Administrative/Templates/**"
---

# Decisions Rules

Keep this intro prose.

## Daily Notes

Classifies daily notes into a main theme and mood.

\`\`\`yaml
daily-notes:
  glob: "Private/daily_notes/*.md"
  version: 1
  auto_apply_threshold: 0.85 # balanced
  fields:
    primary_theme:
      type: choice
      write_mode: fill_if_empty
      instructions: "Pick the main theme."
      criteria:
        work: "Job and engineering"
        personal: "Life and hobbies"
    mood:
      type: score
      write_mode: fill_if_empty
      instructions: "Rate mood."
      criteria:
        - "1 - Low"
        - "2 - High"
\`\`\`
`;

describe("builder-state lifecycle & round-trip", () => {
  it("loads Markdown into BuilderDocumentState with headings, descriptions, and globals", () => {
    const state = loadBuilderState(SAMPLE_MD, "decision-plugin.md");
    expect(state.errors).toEqual([]);
    expect(state.globals.model).toBe("gemini-decision-2");
    expect(state.globals.triage_mode).toBe("write_flags");
    expect(state.globals.exclude).toEqual(["Administrative/Templates/**"]);
    expect(state.rules).toHaveLength(1);
    expect(state.rules[0].id).toBe("daily-notes");
    expect(state.rules[0].title).toBe("Daily Notes");
    expect(state.rules[0].description).toBe("Classifies daily notes into a main theme and mood.");
    expect(isBuilderDirty(state)).toBe(false);
    expect(getRulesNeedingRecheck(state)).toEqual([]);
  });

  it("tracks dirty state, detects semantic edits requiring version bump, and bumps versions cleanly", () => {
    const state: BuilderDocumentState = loadBuilderState(SAMPLE_MD, "decision-plugin.md");

    // Operational change -> dirty, does NOT require version bump
    state.rules[0].config.auto_apply_threshold = 0.75;
    expect(isBuilderDirty(state)).toBe(true);
    expect(getRulesNeedingRecheck(state)).toEqual([]);

    // Semantic change -> requires version bump
    state.rules[0].config.fields.primary_theme.instructions = "Pick the dominant theme.";
    const needing = getRulesNeedingRecheck(state);
    expect(needing).toHaveLength(1);
    expect(needing[0].id).toBe("daily-notes");

    // Bump versions -> clears recheck prompt
    bumpVersionsForRecheck(state);
    expect(state.rules[0].config.version).toBe(2);
    expect(getRulesNeedingRecheck(state)).toEqual([]);

    // Serialize back preserves prose and comments
    const out = serializeBuilderStateToDocument(state);
    expect(out.errors).toEqual([]);
    expect(out.changed).toBe(true);
    expect(out.updated).toContain("Keep this intro prose.");
    expect(out.updated).toContain("# balanced");
    expect(out.updated).toContain("aliases:\n  - Decisions Rules");

    const reparsed = parseRulesetDocument(out.updated, "decision-plugin.md");
    expect(reparsed.errors).toEqual([]);
    expect(reparsed.config?.rulesets["daily-notes"].version).toBe(2);
    expect(reparsed.config?.rulesets["daily-notes"].auto_apply_threshold).toBe(0.75);
    expect(reparsed.config?.rulesets["daily-notes"].fields.primary_theme.instructions).toBe(
      "Pick the dominant theme."
    );
  });

  it("supports add, duplicate, delete, rename, and toDecisionsConfig for unsaved draft preview", () => {
    const state = loadBuilderState(SAMPLE_MD, "decision-plugin.md");

    const added = addBuilderRuleset(state, "inbox-triage");
    expect(added.id).toBe("inbox-triage");
    expect(state.rules).toHaveLength(2);

    const dup = duplicateBuilderRuleset(state, added.uid);
    expect(dup?.id).toBe("inbox-triage-copy");
    expect(state.rules).toHaveLength(3);

    // Unsaved draft config contains all 3 rulesets
    const draft = toDecisionsConfig(state);
    expect(Object.keys(draft.rulesets)).toEqual(["daily-notes", "inbox-triage", "inbox-triage-copy"]);

    // Rename existing rule and serialize
    state.rules[0].id = "journal";
    const serialized = serializeBuilderStateToDocument(state);
    expect(serialized.errors).toEqual([]);
    const parsed = parseRulesetDocument(serialized.updated, "decision-plugin.md").config!;
    expect(parsed.rulesets.journal).toBeDefined();
    expect(parsed.rulesets["daily-notes"]).toBeUndefined();
    expect(parsed.rulesets["inbox-triage"]).toBeDefined();
    expect(parsed.rulesets["inbox-triage-copy"]).toBeDefined();

    // Delete duplicate
    expect(deleteBuilderRuleset(state, dup!.uid)).toBe(true);
    expect(state.rules).toHaveLength(2);
  });

  it("creates valid default state when ruleset file is empty or missing", () => {
    const state = loadBuilderState("", "decision-plugin.md");
    expect(state.errors).toEqual([]);
    expect(state.rules).toHaveLength(0);

    addBuilderRuleset(state, "daily-notes");
    const out = serializeBuilderStateToDocument(state);
    expect(out.errors).toEqual([]);
    expect(parseRulesetDocument(out.updated, "decision-plugin.md").config?.rulesets["daily-notes"]).toBeDefined();
  });
});
