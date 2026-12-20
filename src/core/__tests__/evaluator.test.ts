import { describe, expect, it } from "vitest";
import {
  buildQuestionsForRuleset,
  evaluateRulesetResponse,
  normalizeTagName,
  parseScoreRubricValue,
} from "../evaluator";
import type { DecisionsApiResponse, RulesetConfig } from "../types";

const sampleRuleset: RulesetConfig = {
  glob: "Daily Notes/*.md",
  version: 2,
  auto_apply_threshold: 0.85,
  fields: {
    primary_theme: {
      type: "choice",
      write_mode: "fill_if_empty",
      instructions: "Pick the main theme.",
      criteria: {
        work: "Work",
        learning: "Learning",
        personal: "Personal",
      },
    },
    mood: {
      type: "score",
      write_mode: "fill_if_empty",
      instructions: "Rate mood.",
      criteria: ["1 - Very low", "2 - Low", "3 - Neutral", "4 - Good", "5 - Great"],
    },
    has_blocker: {
      type: "noul",
      write_mode: "update",
      instructions: "Has blocker?",
    },
    contains_pii: {
      type: "noul",
      write_mode: "update",
      flag_above: 0.15,
      instructions: "Contains PII?",
    },
  },
  tag_rules: {
    threshold: 0.8,
    write_mode: "append_tags",
    candidates: {
      "#idea": "New idea",
      "#decision": "Explicit decision",
      "#howto": "Instructions",
    },
  },
};

describe("evaluator", () => {
  it("normalizes leading hashes from tags", () => {
    expect(normalizeTagName("#idea")).toBe("idea");
    expect(normalizeTagName("  ##nested/tag  ")).toBe("nested/tag");
  });

  it("parses leading integer labels from score rubric criteria", () => {
    expect(parseScoreRubricValue(["1 - Low", "2 - Mid", "3 - High"], 1.9)).toBe(3);
    expect(parseScoreRubricValue(["0 - Stub", "1 - Draft"], 0.2)).toBe(0);
    expect(parseScoreRubricValue(["Low", "Medium", "High"], 1.1)).toBe(1);
  });

  it("applies high-confidence answers, flags asymmetric risk, and deduplicates tags", () => {
    const { questions, tagKeyMap } = buildQuestionsForRuleset(sampleRuleset);
    expect(Object.keys(questions)).toContain("primary_theme");
    expect(Object.keys(questions)).toContain("__tag__0");

    const response: DecisionsApiResponse = {
      answers: {
        primary_theme: {
          type: "choice",
          choice: "work",
          probabilities: { work: 0.91, learning: 0.06, personal: 0.03 },
          confidence: 0.91,
        },
        mood: {
          type: "score",
          score: 3.1, // index 3 -> "4 - Good" -> value 4
          confidence: 0.88,
        },
        has_blocker: {
          type: "noul",
          noul: 0.94,
          confidence: 0.94,
        },
        contains_pii: {
          type: "noul",
          noul: 0.22, // >= flag_above 0.15
          confidence: 0.78,
        },
        __tag__0: { type: "noul", noul: 0.85, confidence: 0.85 }, // #idea (already exists)
        __tag__1: { type: "noul", noul: 0.88, confidence: 0.88 }, // #decision (add)
        __tag__2: { type: "noul", noul: 0.4, confidence: 0.6 }, // #howto (below)
      },
      usageMetadata: { promptTokenCount: 120, totalTokenCount: 120 },
    };

    const plan = evaluateRulesetResponse({
      rulesetId: "daily-notes",
      ruleset: sampleRuleset,
      frontmatter: { tags: ["Idea"] },
      response,
      tagKeyMap,
      bodyHash: "a4f9c12b",
    });

    expect(plan.fieldPatches).toEqual({
      primary_theme: "work",
      mood: 4,
      has_blocker: true,
      contains_pii: true,
    });
    expect(plan.tagsToAdd).toEqual(["decision"]);
    expect(plan.triageSuggestions).toHaveLength(1);
    expect(plan.triageSuggestions[0]).toContain("contains_pii: flagged");
    expect(plan.nextDecisionsState).toEqual(["daily-notes@v2:a4f9c12b"]);
  });

  it("routes low-confidence choice to triage with top-2 options and preserves fill_if_empty edits", () => {
    const { tagKeyMap } = buildQuestionsForRuleset(sampleRuleset);
    const response: DecisionsApiResponse = {
      answers: {
        primary_theme: {
          type: "choice",
          choice: "work",
          probabilities: { work: 0.58, learning: 0.37, personal: 0.05 },
          confidence: 0.58,
        },
        mood: {
          type: "score",
          score: 3.0,
          confidence: 0.9,
        },
        has_blocker: {
          type: "noul",
          noul: 0.1,
          confidence: 0.9,
        },
        contains_pii: {
          type: "noul",
          noul: 0.02,
          confidence: 0.98,
        },
        __tag__0: { type: "noul", noul: 0.1, confidence: 0.9 },
        __tag__1: { type: "noul", noul: 0.1, confidence: 0.9 },
        __tag__2: { type: "noul", noul: 0.1, confidence: 0.9 },
      },
    };

    const plan = evaluateRulesetResponse({
      rulesetId: "daily-notes",
      ruleset: sampleRuleset,
      frontmatter: { mood: 2, has_blocker: true },
      response,
      tagKeyMap,
      bodyHash: "deadbeef",
    });

    expect(plan.fieldPatches).toEqual({
      has_blocker: false, // update mode overwrites
      contains_pii: false, // below flag_above
    });
    expect(plan.fieldEvaluations.find((e) => e.field === "mood")?.status).toBe(
      "skip_existing"
    );
    expect(plan.triageSuggestions).toContain(
      "primary_theme: work (0.58) vs learning (0.37)"
    );
  });

  it("omits nextDecisionsState during single-field backfill", () => {
    const { questions, tagKeyMap } = buildQuestionsForRuleset(sampleRuleset, {
      onlyField: "mood",
    });
    expect(Object.keys(questions)).toEqual(["mood"]);
    expect(Object.keys(tagKeyMap)).toEqual([]);

    const plan = evaluateRulesetResponse({
      rulesetId: "daily-notes",
      ruleset: sampleRuleset,
      frontmatter: {},
      response: {
        answers: {
          mood: { type: "score", score: 2.0, confidence: 0.92 },
        },
      },
      tagKeyMap,
      bodyHash: "12345678",
      onlyField: "mood",
    });

    expect(plan.fieldPatches).toEqual({ mood: 3 });
    expect(plan.nextDecisionsState).toBeUndefined();
  });
});
