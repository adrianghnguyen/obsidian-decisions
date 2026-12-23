import { describe, expect, it } from "vitest";
import {
  buildQuestionsForRuleset,
  evaluateRulesetResponse,
  isOverwriteEligibleEvaluation,
  normalizeTagName,
  parseScoreRubricValue,
  shouldPrecheckOverwrite,
  valuesEqual,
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
      threshold: 0.75,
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

  it("applies high-confidence answers, uses standard noul threshold, and deduplicates tags", () => {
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
          noul: 0.22, // < 0.5 -> false, confidence 0.78 >= threshold 0.75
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
      contains_pii: false,
    });
    expect(plan.tagsToAdd).toEqual(["decision"]);
    expect(plan.triageSuggestions).toHaveLength(0);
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
      contains_pii: false, // update mode overwrites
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

  it("computes proposedValue, wouldChange, meetsThreshold, delta, and proposedOverwrites for kept fill_if_empty fields", () => {
    const { tagKeyMap } = buildQuestionsForRuleset(sampleRuleset);
    const ruleset: RulesetConfig = {
      ...sampleRuleset,
      fields: {
        ...sampleRuleset.fields,
        meditation: {
          type: "noul",
          write_mode: "fill_if_empty",
          instructions: "Did user meditate?",
        },
      },
    };
    const response: DecisionsApiResponse = {
      answers: {
        primary_theme: {
          type: "choice",
          choice: "learning",
          probabilities: { work: 0.05, learning: 0.92, personal: 0.03 },
          confidence: 0.92,
        },
        mood: {
          type: "score",
          score: 1.9, // index 2 -> "3 - Neutral" -> value 3 (existing 4 -> delta -1)
          confidence: 0.89,
        },
        meditation: {
          type: "noul",
          noul: 0.95,
          confidence: 0.95,
        },
        has_blocker: { type: "noul", noul: 0.1, confidence: 0.9 },
        contains_pii: { type: "noul", noul: 0.02, confidence: 0.98 },
        __tag__0: { type: "noul", noul: 0.1, confidence: 0.9 },
        __tag__1: { type: "noul", noul: 0.1, confidence: 0.9 },
        __tag__2: { type: "noul", noul: 0.1, confidence: 0.9 },
      },
    };

    const plan = evaluateRulesetResponse({
      rulesetId: "daily-notes",
      ruleset,
      frontmatter: {
        primary_theme: "work",
        mood: 4,
        meditation: 1, // strict type mismatch against boolean true!
      },
      response,
      tagKeyMap,
      bodyHash: "abc12345",
      existingMode: "respect_rules",
    });

    // Strict equality treats boolean true !== number 1
    expect(valuesEqual(true, 1)).toBe(false);
    expect(valuesEqual(4, 4)).toBe(true);

    // None of the fill_if_empty fields enter fieldPatches under respect_rules
    expect(plan.fieldPatches).toEqual({
      has_blocker: false,
      contains_pii: false,
    });
    expect(plan.proposedOverwrites).toEqual({
      primary_theme: "learning",
      mood: 3,
      meditation: true,
    });

    const moodEv = plan.fieldEvaluations.find((e) => e.field === "mood")!;
    expect(moodEv).toMatchObject({
      status: "skip_existing",
      existingValue: 4,
      proposedValue: 3,
      wouldChange: true,
      meetsThreshold: true,
      delta: -1,
    });
    expect(moodEv.detail).toContain("expected=1.90, value=3, conf=0.89");

    const choiceEv = plan.fieldEvaluations.find((e) => e.field === "primary_theme")!;
    expect(choiceEv).toMatchObject({
      status: "skip_existing",
      existingValue: "work",
      proposedValue: "learning",
      wouldChange: true,
      meetsThreshold: true,
    });

    const medEv = plan.fieldEvaluations.find((e) => e.field === "meditation")!;
    expect(medEv).toMatchObject({
      status: "skip_existing",
      existingValue: 1,
      proposedValue: true,
      wouldChange: true,
      meetsThreshold: true,
    });
  });

  it("handles review_overwrites and overwrite_changed without clobbering unchanged or below-threshold values", () => {
    const { tagKeyMap } = buildQuestionsForRuleset(sampleRuleset);
    const response: DecisionsApiResponse = {
      answers: {
        primary_theme: {
          type: "choice",
          choice: "learning",
          probabilities: { work: 0.35, learning: 0.6, personal: 0.05 },
          confidence: 0.6, // below threshold 0.85
        },
        mood: {
          type: "score",
          score: 1.9, // value 3 (existing 4 -> delta -1)
          confidence: 0.9, // meets threshold
        },
        has_blocker: { type: "noul", noul: 0.1, confidence: 0.9 },
        contains_pii: { type: "noul", noul: 0.05, confidence: 0.95 }, // meets threshold 0.75
        __tag__0: { type: "noul", noul: 0.1, confidence: 0.9 },
        __tag__1: { type: "noul", noul: 0.1, confidence: 0.9 },
        __tag__2: { type: "noul", noul: 0.1, confidence: 0.9 },
      },
    };

    const ruleset: RulesetConfig = {
      ...sampleRuleset,
      fields: {
        ...sampleRuleset.fields,
        contains_pii: {
          ...sampleRuleset.fields.contains_pii,
          write_mode: "fill_if_empty",
        },
      },
    };

    const plan = evaluateRulesetResponse({
      rulesetId: "daily-notes",
      ruleset,
      frontmatter: {
        primary_theme: "work",
        mood: 4,
        contains_pii: true, // standard overwrite when confidence meets threshold
      },
      response,
      tagKeyMap,
      bodyHash: "abc12345",
      existingMode: "overwrite_changed",
    });

    // Eligible changed fields (mood, contains_pii) enter fieldPatches; primary_theme is triage
    expect(plan.fieldPatches).toEqual({
      mood: 3,
      has_blocker: false,
      contains_pii: false,
    });
    expect(plan.proposedOverwrites).toEqual({});
    expect(plan.triageSuggestions).toEqual([]); // don't pollute triage_suggestions on overwrite failures

    const moodEv = plan.fieldEvaluations.find((e) => e.field === "mood")!;
    expect(shouldPrecheckOverwrite(moodEv, "overwrite_changed")).toBe(true);
    expect(shouldPrecheckOverwrite(moodEv, "review_overwrites")).toBe(false);

    const themeEv = plan.fieldEvaluations.find((e) => e.field === "primary_theme")!;
    expect(themeEv.status).toBe("triage");
    expect(themeEv.meetsThreshold).toBe(false);
    expect(shouldPrecheckOverwrite(themeEv, "overwrite_changed")).toBe(false);
    expect(isOverwriteEligibleEvaluation(themeEv, "review_overwrites")).toBe(false);

    const piiEv = plan.fieldEvaluations.find((e) => e.field === "contains_pii")!;
    expect(piiEv.status).toBe("apply");
    expect(piiEv.proposedValue).toBe(false);
    expect(piiEv.wouldChange).toBe(true);
    expect(piiEv.meetsThreshold).toBe(true);
    expect(shouldPrecheckOverwrite(piiEv, "overwrite_changed")).toBe(true);
    expect(shouldPrecheckOverwrite(piiEv, "review_overwrites")).toBe(false);
    expect(isOverwriteEligibleEvaluation(piiEv, "review_overwrites")).toBe(true);
  });

  it("supports multi-field subset filter and omits tags and full ruleset stamp", () => {
    const { questions, tagKeyMap } = buildQuestionsForRuleset(sampleRuleset, {
      fieldsFilter: ["primary_theme", "mood"],
    });
    expect(Object.keys(questions)).toEqual(["primary_theme", "mood"]);
    expect(Object.keys(tagKeyMap)).toEqual([]);

    const plan = evaluateRulesetResponse({
      rulesetId: "daily-notes",
      ruleset: sampleRuleset,
      frontmatter: {},
      response: {
        answers: {
          primary_theme: {
            type: "choice",
            choice: "work",
            probabilities: { work: 0.9, learning: 0.1 },
            confidence: 0.9,
          },
          mood: { type: "score", score: 2.0, confidence: 0.92 },
        },
      },
      tagKeyMap,
      bodyHash: "12345678",
      fieldsFilter: ["primary_theme", "mood"],
    });

    expect(plan.fieldPatches).toEqual({ primary_theme: "work", mood: 3 });
    expect(plan.tagsToAdd).toEqual([]);
    expect(plan.nextDecisionsState).toBeUndefined();
  });

  it("propagates description to plan/field evaluations without sending it to the API", () => {
    const rulesetWithDesc: RulesetConfig = {
      ...sampleRuleset,
      description: "Classifies daily journal notes.",
      fields: {
        meditation: {
          type: "noul",
          description: "Did I meditate today?",
          instructions: "Did the author meditate?",
        },
        missing_field: {
          type: "noul",
          description: "Shown even when answer is missing.",
          instructions: "Is something missing?",
        },
      },
      tag_rules: undefined,
    };
    const { questions, tagKeyMap } = buildQuestionsForRuleset(rulesetWithDesc);
    expect("description" in questions.meditation).toBe(false);
    expect("description" in questions.missing_field).toBe(false);

    const plan = evaluateRulesetResponse({
      rulesetId: "daily-notes",
      ruleset: rulesetWithDesc,
      frontmatter: {},
      response: {
        answers: {
          meditation: { type: "noul", noul: 0.9, confidence: 0.92 },
        },
      },
      tagKeyMap,
    });
    expect(plan.description).toBe("Classifies daily journal notes.");
    expect(plan.fieldEvaluations[0].description).toBe("Did I meditate today?");
    expect(plan.fieldEvaluations[1].status).toBe("missing_answer");
    expect(plan.fieldEvaluations[1].description).toBe(
      "Shown even when answer is missing."
    );
  });

  it("propagates per-field triage_mode onto FieldEvaluation.fieldTriageMode", () => {
    const ruleset: RulesetConfig = {
      ...sampleRuleset,
      fields: {
        mood: {
          type: "score",
          triage_mode: "apply_best_guess",
          instructions: "Rate mood.",
          criteria: ["1 - Low", "2 - High"],
        },
        meditation: {
          type: "noul",
          instructions: "Did the author meditate?",
        },
      },
      tag_rules: undefined,
    };
    const { tagKeyMap } = buildQuestionsForRuleset(ruleset);
    const plan = evaluateRulesetResponse({
      rulesetId: "daily-notes",
      ruleset,
      frontmatter: {},
      response: {
        answers: {
          mood: { type: "score", score: 0.4, confidence: 0.6 },
          meditation: { type: "noul", noul: 0.4, confidence: 0.6 },
        },
      },
      tagKeyMap,
    });
    expect(plan.fieldEvaluations.find((e) => e.field === "mood")?.fieldTriageMode).toBe(
      "apply_best_guess"
    );
    expect(plan.fieldEvaluations.find((e) => e.field === "meditation")?.fieldTriageMode).toBeUndefined();
  });
});
