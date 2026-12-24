import { describe, expect, it } from "vitest";
import {
  applyDefaultTriageModes,
  applyOverwriteSelections,
  applyThresholdOverride,
  applyTriageMode,
  buildFrontmatterDiff,
  classifyDistributionEntry,
  countEvaluationsMeetingThreshold,
  formatFieldChangeLabel,
  getWrittenFieldConfidence,
  isGuessSelectableEvaluation,
  makeOverwriteKey,
  renderBulkDryRunMarkdownReport,
  sortFieldValueLabels,
  summarizeBulkDryRun,
  summarizeBulkFieldOverviews,
  summarizeFieldEvaluations,
} from "../diff";
import type { EvaluationPlan } from "../types";

function makePlan(overrides?: Partial<EvaluationPlan>): EvaluationPlan {
  return {
    rulesetId: "daily-notes",
    version: 2,
    bodyHash: "a4f9c12b",
    stateStamp: "daily-notes@v2:a4f9c12b",
    fieldEvaluations: [],
    tagEvaluations: [],
    fieldPatches: {},
    proposedOverwrites: {},
    tagsToAdd: [],
    triageSuggestions: [],
    nextDecisionsState: ["daily-notes@v2:a4f9c12b"],
    ...overrides,
  };
}

describe("diff helpers", () => {
  it("computes concise frontmatter diffs for scalars, tags, triage, and decisions_state", () => {
    const existing = {
      title: "2026-12-20",
      has_open_blockers: true,
      tags: ["daily"],
      decisions_state: ["daily-notes@v1:8c12ab00", "publish-guard@v1:11111111"],
    };

    const plan = makePlan({
      fieldPatches: {
        primary_theme: "work",
        mood: 4,
        has_open_blockers: false,
      },
      tagsToAdd: ["decision", "Daily"],
      triageSuggestions: ["energy: low confidence"],
    });

    const lines = buildFrontmatterDiff(existing, [plan]);
    expect(lines).toContainEqual({ kind: "add", text: "primary_theme: work" });
    expect(lines).toContainEqual({ kind: "add", text: "mood: 4" });
    expect(lines).toContainEqual({ kind: "remove", text: "has_open_blockers: true" });
    expect(lines).toContainEqual({ kind: "add", text: "has_open_blockers: false" });
    expect(lines).toContainEqual({ kind: "context", text: "  - daily" });
    expect(lines).toContainEqual({ kind: "add", text: "  - decision" });
    expect(lines).toContainEqual({ kind: "add", text: "needs_triage: true" });
    expect(lines).toContainEqual({
      kind: "remove",
      text: '  - "daily-notes@v1:8c12ab00"',
    });
    expect(lines).toContainEqual({
      kind: "add",
      text: '  - "daily-notes@v2:a4f9c12b"',
    });
    // Untouched title key omitted
    expect(lines.some((l) => l.text.includes("title:"))).toBe(false);
    // Sibling ruleset preserved as context
    expect(lines).toContainEqual({
      kind: "context",
      text: '  - "publish-guard@v1:11111111"',
    });
  });

  it("chains multiple plans on the same file without losing earlier stamps", () => {
    const existing = { decisions_state: [] };
    const planA = makePlan({
      rulesetId: "daily-notes",
      version: 1,
      bodyHash: "aaaaaaaa",
      fieldPatches: { mood: 4 },
    });
    const planB = makePlan({
      rulesetId: "publish-guard",
      version: 1,
      bodyHash: "bbbbbbbb",
      fieldPatches: { contains_pii: false },
    });

    const lines = buildFrontmatterDiff(existing, [planA, planB]);
    expect(lines).toContainEqual({ kind: "add", text: '  - "daily-notes@v1:aaaaaaaa"' });
    expect(lines).toContainEqual({
      kind: "add",
      text: '  - "publish-guard@v1:bbbbbbbb"',
    });
  });

  it("summarizes bulk totals and per-field value distributions", () => {
    const items = [
      {
        plans: [
          makePlan({
            fieldPatches: { primary_theme: "work", contains_pii: true },
            tagsToAdd: ["idea"],
            fieldEvaluations: [
              {
                field: "primary_theme",
                type: "choice",
                status: "apply",
                proposedValue: "work",
                wouldChange: true,
                meetsThreshold: true,
                probabilityOrConfidence: 0.9,
                thresholdUsed: 0.85,
              },
              {
                field: "contains_pii",
                type: "noul",
                status: "apply",
                proposedValue: true,
                wouldChange: true,
                meetsThreshold: true,
                probabilityOrConfidence: 0.9,
                thresholdUsed: 0.85,
              },
            ],
            usageMetadata: { totalTokenCount: 100 },
          }),
        ],
      },
      {
        plans: [
          makePlan({
            fieldPatches: {},
            tagsToAdd: [],
            triageSuggestions: ["primary_theme: work (0.55) vs personal (0.40)"],
            fieldEvaluations: [
              {
                field: "primary_theme",
                type: "choice",
                status: "triage",
                proposedValue: "work",
                wouldChange: true,
                meetsThreshold: false,
                probabilityOrConfidence: 0.55,
                thresholdUsed: 0.85,
              },
            ],
            usageMetadata: { promptTokenCount: 80 },
          }),
        ],
      },
    ];

    const stats = summarizeBulkDryRun(items);
    expect(stats.totalFiles).toBe(2);
    expect(stats.filesToModify).toBe(2);
    expect(stats.totalFieldUpdates).toBe(2);
    expect(stats.totalTagsToAdd).toBe(1);
    expect(stats.filesWithTriage).toBe(1);
    expect(stats.totalInputTokens).toBe(180);
    expect(stats.distributions.find((d) => d.field === "primary_theme")?.counts).toEqual([
      { label: "work", count: 1 },
      { label: "(triage)", count: 1 },
    ]);
  });

  it("caps detailed diffs in exported Markdown reports", () => {
    const items = Array.from({ length: 3 }, (_, idx) => ({
      path: `Daily/note-${idx}.md`,
      frontmatterSnapshot: {},
      plans: [makePlan({ fieldPatches: { mood: 3 + (idx % 2) } })],
    }));
    const stats = summarizeBulkDryRun(items);
    const md = renderBulkDryRunMarkdownReport(items, stats, {
      maxDetailedDiffs: 2,
      remainingAfterCap: 12,
    });

    expect(md).toContain("Remaining pending after batch cap:** 12");
    expect(md).toContain("Daily/note-0.md");
    expect(md).toContain("Daily/note-1.md");
    expect(md).not.toContain("Daily/note-2.md");
    expect(md).toContain("1 additional files omitted from report");
  });

  it("formats value changes consistently for kept, same, and overwrite rows", () => {
    expect(
      formatFieldChangeLabel({
        field: "mood",
        type: "score",
        status: "skip_existing",
        existingValue: 5,
        proposedValue: 5,
        wouldChange: false,
        meetsThreshold: true,
        delta: 0,
        probabilityOrConfidence: 0.9,
        thresholdUsed: 0.75,
      })
    ).toBe("5 (kept · same)");

    expect(
      formatFieldChangeLabel({
        field: "life_alignment",
        type: "score",
        status: "skip_existing",
        existingValue: 7,
        proposedValue: 6,
        wouldChange: true,
        meetsThreshold: true,
        delta: -1,
        probabilityOrConfidence: 0.84,
        thresholdUsed: 0.75,
      })
    ).toBe("7 → 6 (kept · -1)");

    expect(
      formatFieldChangeLabel({
        field: "meditation",
        type: "noul",
        status: "skip_existing",
        existingValue: false,
        proposedValue: true,
        wouldChange: true,
        meetsThreshold: true,
        probabilityOrConfidence: 0.92,
        thresholdUsed: 0.75,
      })
    ).toBe("false → true (kept)");

    expect(
      formatFieldChangeLabel({
        field: "life_alignment",
        type: "score",
        status: "apply",
        existingValue: 7,
        proposedValue: 6,
        wouldChange: true,
        meetsThreshold: true,
        delta: -1,
        probabilityOrConfidence: 0.84,
        thresholdUsed: 0.75,
      })
    ).toBe("7 → 6 (-1)");
  });

  it("preserves nextDecisionsState when rejecting a proposed overwrite on a full ruleset run", () => {
    const plan = makePlan({
      rulesetId: "monthly-pulse",
      fieldPatches: { life_alignment: 6, mood: 4 },
      fieldEvaluations: [
        {
          field: "life_alignment",
          type: "score",
          status: "apply",
          existingValue: 7,
          proposedValue: 6,
          wouldChange: true,
          meetsThreshold: true,
          delta: -1,
          probabilityOrConfidence: 0.84,
          thresholdUsed: 0.75,
        },
        {
          field: "mood",
          type: "score",
          status: "apply",
          existingValue: 5,
          proposedValue: 4,
          wouldChange: true,
          meetsThreshold: true,
          delta: -1,
          probabilityOrConfidence: 0.9,
          thresholdUsed: 0.75,
        },
      ],
      nextDecisionsState: ["monthly-pulse@v2:a4f9c12b"],
    });

    const selected = new Set([makeOverwriteKey("monthly-pulse", "mood")]);
    const [adjusted] = applyOverwriteSelections([plan], "overwrite_changed", selected);
    expect(adjusted.fieldPatches).toEqual({ mood: 4 });
    expect(adjusted.nextDecisionsState).toEqual(["monthly-pulse@v2:a4f9c12b"]);

    const summary = summarizeFieldEvaluations([plan]);
    expect(summary).toEqual({
      evaluated: 2,
      wouldChange: 2,
      unchanged: 0,
      triage: 0,
      apply: 2,
      kept: 0,
    });
  });

  it("applies write_flags, skip_flags, and apply_best_guess while keeping existing fill_if_empty intact", () => {
    const plan = makePlan({
      fieldPatches: { rating: 5 },
      triageSuggestions: [
        "exercise: false (p(true)=0.32, conf=0.68)",
        "existing_note: work (0.55) vs personal (0.40)",
      ],
      fieldEvaluations: [
        {
          field: "rating",
          type: "score",
          status: "apply",
          writeMode: "fill_if_empty",
          proposedValue: 5,
          wouldChange: true,
          meetsThreshold: true,
          probabilityOrConfidence: 0.89,
          thresholdUsed: 0.75,
        },
        {
          field: "exercise",
          type: "noul",
          status: "triage",
          writeMode: "fill_if_empty",
          proposedValue: false,
          wouldChange: true,
          meetsThreshold: false,
          probabilityOrConfidence: 0.68,
          thresholdUsed: 0.75,
          triageMessage: "exercise: false (p(true)=0.32, conf=0.68)",
        },
        {
          field: "existing_note",
          type: "choice",
          status: "triage",
          writeMode: "fill_if_empty",
          existingValue: "personal",
          proposedValue: "work",
          wouldChange: true,
          meetsThreshold: false,
          probabilityOrConfidence: 0.55,
          thresholdUsed: 0.75,
          triageMessage: "existing_note: work (0.55) vs personal (0.40)",
        },
      ],
    });

    // write_flags returns plan untouched
    expect(applyTriageMode([plan], "write_flags")[0]).toBe(plan);

    // skip_flags strips low-conf messages and leaves fields blank
    const [skipped] = applyTriageMode([plan], "skip_flags");
    expect(skipped.fieldPatches).toEqual({ rating: 5 });
    expect(skipped.triageSuggestions).toEqual([]);
    expect(skipped.fieldEvaluations.find((e) => e.field === "exercise")?.triageSkipped).toBe(true);
    const skippedStats = summarizeBulkDryRun([{ plans: [skipped] }]);
    expect(skippedStats.filesWithTriage).toBe(0);
    expect(skippedStats.distributions.find((d) => d.field === "exercise")?.counts).toEqual([
      { label: "(skipped)", count: 1 },
    ]);

    // apply_best_guess writes empty uncertain fields and protects existing fill_if_empty
    const [guessed] = applyTriageMode([plan], "apply_best_guess");
    expect(guessed.fieldPatches).toEqual({ rating: 5, exercise: false });
    expect(guessed.triageSuggestions).toEqual([]);
    expect(guessed.fieldEvaluations.find((e) => e.field === "exercise")?.appliedBestGuess).toBe(true);
    expect(guessed.fieldEvaluations.find((e) => e.field === "existing_note")?.triageSkipped).toBe(true);

    const diffLines = buildFrontmatterDiff({ existing_note: "personal" }, [guessed]);
    expect(diffLines).toContainEqual({ kind: "add", text: "exercise: false" });
    expect(diffLines.some((l) => l.text.startsWith("existing_note:"))).toBe(false);

    // applyDefaultTriageModes applies each plan's own defaultTriageMode
    const [defaultApplied] = applyDefaultTriageModes([
      { ...plan, defaultTriageMode: "skip_flags" },
    ]);
    expect(defaultApplied.triageSuggestions).toEqual([]);
  });

  it("sorts numeric distributions ascending and classifies display labels", () => {
    const items = [
      { score: 5 },
      { score: 7 },
      { score: 5 },
      { score: 4 },
      { score: 6 },
    ].map((row) => ({
      plans: [
        makePlan({
          fieldPatches: { rating: row.score },
          fieldEvaluations: [
            {
              field: "rating",
              type: "score",
              status: "apply",
              proposedValue: row.score,
              wouldChange: true,
              meetsThreshold: true,
              probabilityOrConfidence: 0.9,
              thresholdUsed: 0.75,
            },
          ],
        }),
      ],
    }));

    const stats = summarizeBulkDryRun(items);
    expect(stats.distributions.find((d) => d.field === "rating")?.counts).toEqual([
      { label: "4", count: 1 },
      { label: "5", count: 2 },
      { label: "6", count: 1 },
      { label: "7", count: 1 },
    ]);

    expect(classifyDistributionEntry("(triage)")).toEqual({
      displayLabel: "Needs review",
      kind: "triage",
    });
    expect(classifyDistributionEntry("(skipped)")).toEqual({
      displayLabel: "Skipped",
      kind: "skip",
    });
    expect(classifyDistributionEntry("5")).toEqual({
      displayLabel: "5",
      kind: "value",
    });
  });

  it("supports selective acceptedGuessKeys in skip_flags and write_flags modes", () => {
    const plan = makePlan({
      rulesetId: "daily",
      fieldPatches: { rating: 5 },
      triageSuggestions: [
        "exercise: false (p=0.32)",
        "meditation: false (p=0.39)",
        "existing_note: work (0.55) vs personal (0.40)",
      ],
      fieldEvaluations: [
        {
          field: "exercise",
          type: "noul",
          status: "triage",
          writeMode: "fill_if_empty",
          proposedValue: false,
          wouldChange: true,
          meetsThreshold: false,
          probabilityOrConfidence: 0.68,
          thresholdUsed: 0.75,
          triageMessage: "exercise: false (p=0.32)",
        },
        {
          field: "meditation",
          type: "noul",
          status: "triage",
          writeMode: "fill_if_empty",
          proposedValue: false,
          wouldChange: true,
          meetsThreshold: false,
          probabilityOrConfidence: 0.61,
          thresholdUsed: 0.75,
          triageMessage: "meditation: false (p=0.39)",
        },
        {
          field: "existing_note",
          type: "choice",
          status: "triage",
          writeMode: "fill_if_empty",
          existingValue: "personal",
          proposedValue: "work",
          wouldChange: true,
          meetsThreshold: false,
          probabilityOrConfidence: 0.55,
          thresholdUsed: 0.75,
          triageMessage: "existing_note: work (0.55) vs personal (0.40)",
        },
      ],
    });

    expect(isGuessSelectableEvaluation(plan.fieldEvaluations[0])).toBe(true);
    expect(isGuessSelectableEvaluation(plan.fieldEvaluations[2])).toBe(false);

    const accepted = new Set([
      makeOverwriteKey("daily", "exercise"),
      makeOverwriteKey("daily", "existing_note"), // should still be blocked
    ]);

    const [skipRes] = applyTriageMode([plan], "skip_flags", accepted);
    expect(skipRes.fieldPatches).toEqual({ rating: 5, exercise: false });
    expect(skipRes.triageSuggestions).toEqual([]);
    expect(skipRes.fieldEvaluations[0].appliedBestGuess).toBe(true);
    expect(skipRes.fieldEvaluations[1].triageSkipped).toBe(true);
    expect(skipRes.fieldEvaluations[2].triageSkipped).toBe(true);

    const [flagRes] = applyTriageMode([plan], "write_flags", accepted);
    expect(flagRes.fieldPatches).toEqual({ rating: 5, exercise: false });
    expect(flagRes.triageSuggestions).toEqual([
      "meditation: false (p=0.39)",
      "existing_note: work (0.55) vs personal (0.40)",
    ]);
  });

  it("re-gates thresholds up and down while protecting custom thresholds", () => {
    const plan = makePlan({
      rulesetId: "daily",
      rulesetThreshold: 0.75,
      fieldPatches: { rating: 5, custom_field: "yes" },
      triageSuggestions: ["exercise: false (p(true)=0.32, conf=0.68)"],
      fieldEvaluations: [
        {
          field: "rating",
          type: "score",
          status: "apply",
          writeMode: "fill_if_empty",
          proposedValue: 5,
          wouldChange: true,
          meetsThreshold: true,
          probabilityOrConfidence: 0.8,
          thresholdUsed: 0.75,
        },
        {
          field: "exercise",
          type: "noul",
          status: "triage",
          writeMode: "fill_if_empty",
          proposedValue: false,
          wouldChange: true,
          meetsThreshold: false,
          probabilityOrConfidence: 0.68,
          thresholdUsed: 0.75,
          detail: "p(true)=0.32, conf=0.68",
          triageMessage: "exercise: false (p(true)=0.32, conf=0.68)",
        },
        {
          field: "custom_field",
          type: "choice",
          status: "apply",
          writeMode: "fill_if_empty",
          hasCustomThreshold: true,
          proposedValue: "yes",
          wouldChange: true,
          meetsThreshold: true,
          probabilityOrConfidence: 0.6,
          thresholdUsed: 0.5,
        },
      ],
    });

    // Lower threshold to 0.65: exercise promotes to apply; custom untouched
    const [lowered] = applyThresholdOverride(
      [plan],
      new Map([["daily", 0.65]]),
      "respect_rules"
    );
    expect(lowered.fieldPatches).toEqual({
      rating: 5,
      exercise: false,
      custom_field: "yes",
    });
    expect(lowered.triageSuggestions).toEqual([]);
    expect(lowered.fieldEvaluations[1].thresholdUsed).toBe(0.65);
    expect(lowered.fieldEvaluations[2].thresholdUsed).toBe(0.5);

    // Raise threshold to 0.85: rating drops to triage with a generated message; custom stays applied
    const [raised] = applyThresholdOverride(
      [plan],
      new Map([["daily", 0.85]]),
      "respect_rules"
    );
    expect(raised.fieldPatches).toEqual({ custom_field: "yes" });
    expect(raised.fieldEvaluations[0].status).toBe("triage");
    expect(raised.triageSuggestions.some((s) => s.startsWith("rating: 5"))).toBe(true);
    expect(raised.triageSuggestions.some((s) => s.startsWith("exercise:"))).toBe(true);
  });

  it("supports per-field threshold overrides for custom thresholds", () => {
    const plan = makePlan({
      rulesetId: "daily",
      rulesetThreshold: 0.85,
      fieldPatches: { rating: 5 },
      triageSuggestions: ["meditation: false (p(true)=0.39, conf=0.61)"],
      fieldEvaluations: [
        {
          field: "rating",
          type: "score",
          status: "apply",
          writeMode: "fill_if_empty",
          proposedValue: 5,
          wouldChange: true,
          meetsThreshold: true,
          probabilityOrConfidence: 0.9,
          thresholdUsed: 0.85,
        },
        {
          field: "meditation",
          type: "noul",
          status: "triage",
          writeMode: "fill_if_empty",
          hasCustomThreshold: true,
          proposedValue: false,
          wouldChange: true,
          meetsThreshold: false,
          probabilityOrConfidence: 0.61,
          thresholdUsed: 0.9,
          detail: "p(true)=0.39, conf=0.61",
          triageMessage: "meditation: false (p(true)=0.39, conf=0.61)",
        },
      ],
    });

    const fieldOverrides = new Map<string, number>([
      [makeOverwriteKey("daily", "meditation"), 0.6],
    ]);

    const [updated] = applyThresholdOverride(
      [plan],
      new Map(),
      "respect_rules",
      fieldOverrides
    );

    // meditation promoted despite hasCustomThreshold; rating untouched
    expect(updated.fieldPatches).toEqual({
      rating: 5,
      meditation: false,
    });
    expect(updated.fieldEvaluations[1]).toMatchObject({
      status: "apply",
      meetsThreshold: true,
      thresholdUsed: 0.6,
    });
    expect(updated.triageSuggestions).toEqual([]);
  });

  it("compares unrounded confidence against threshold (0.896 < 0.90)", () => {
    expect(countEvaluationsMeetingThreshold([0.896, 0.9, 0.901], 0.9)).toBe(2);

    const plan = makePlan({
      rulesetId: "daily",
      rulesetThreshold: 0.85,
      fieldPatches: { rating: 6 },
      fieldEvaluations: [
        {
          field: "rating",
          type: "score",
          status: "apply",
          writeMode: "fill_if_empty",
          proposedValue: 6,
          wouldChange: true,
          meetsThreshold: true,
          probabilityOrConfidence: 0.896,
          thresholdUsed: 0.85,
        },
      ],
    });

    const [regat] = applyThresholdOverride(
      [plan],
      new Map([["daily", 0.9]]),
      "respect_rules"
    );
    expect(regat.fieldEvaluations[0].status).toBe("triage");
    expect(regat.fieldEvaluations[0].meetsThreshold).toBe(false);

    const [overview] = summarizeBulkFieldOverviews([{ plans: [regat] }]);
    expect(overview.writtenCount).toBe(0);
    expect(overview.belowCount).toBe(1);
    expect(overview.flaggedCount).toBe(1);
    expect(overview.appliedEntries).toEqual([]);
  });

  it("excludes skip_existing from eligible counts and scales applied entries to true 0-100%", () => {
    const items = [
      // 3 preserved existing ratings
      ...["6", "4", "5"].map((val) => ({
        plans: [
          makePlan({
            rulesetId: "daily",
            fieldPatches: {},
            fieldEvaluations: [
              {
                field: "rating",
                type: "score",
                status: "skip_existing",
                writeMode: "fill_if_empty",
                existingValue: Number(val),
                proposedValue: Number(val),
                wouldChange: false,
                meetsThreshold: true,
                probabilityOrConfidence: 0.88,
                thresholdUsed: 0.85,
              },
            ],
          }),
        ],
      })),
      // 6 written 5s, 6 written 6s, 3 written 7s = 15 written (40% / 40% / 20%)
      ...[5, 5, 5, 5, 5, 5, 6, 6, 6, 6, 6, 6, 7, 7, 7].map((val) => ({
        plans: [
          makePlan({
            rulesetId: "daily",
            fieldPatches: { rating: val },
            fieldEvaluations: [
              {
                field: "rating",
                type: "score",
                status: "apply",
                writeMode: "fill_if_empty",
                proposedValue: val,
                wouldChange: true,
                meetsThreshold: true,
                probabilityOrConfidence: 0.92,
                thresholdUsed: 0.85,
              },
            ],
          }),
        ],
      })),
      // 2 below threshold
      ...[4, 5].map((val) => ({
        plans: [
          makePlan({
            rulesetId: "daily",
            fieldPatches: {},
            fieldEvaluations: [
              {
                field: "rating",
                type: "score",
                status: "triage",
                writeMode: "fill_if_empty",
                proposedValue: val,
                wouldChange: true,
                meetsThreshold: false,
                probabilityOrConfidence: 0.72,
                thresholdUsed: 0.85,
                triageSkipped: true,
              },
            ],
          }),
        ],
      })),
    ];

    const [overview] = summarizeBulkFieldOverviews(items);
    expect(overview.alreadyFilledCount).toBe(3);
    expect(overview.eligibleCount).toBe(17);
    expect(overview.writtenCount).toBe(15);
    expect(overview.belowCount).toBe(2);
    expect(overview.flaggedCount).toBe(0);
    expect(overview.coveragePct).toBe(88);
    expect(overview.appliedEntries.map((e) => [e.label, e.count, e.pct])).toEqual([
      ["5", 6, 40],
      ["6", 6, 40],
      ["7", 3, 20],
    ]);
    expect(overview.distinctProposedValues).toEqual(["4", "5", "6", "7"]);
    expect(sortFieldValueLabels(["false", "true"])).toEqual(["true", "false"]);
  });

  it("tracks best-guess promotions in writtenCount and appliedEntries", () => {
    const plan = makePlan({
      rulesetId: "daily",
      fieldPatches: {},
      triageSuggestions: ["meditation: false (p=0.39)"],
      fieldEvaluations: [
        {
          field: "meditation",
          type: "noul",
          status: "triage",
          writeMode: "fill_if_empty",
          proposedValue: false,
          wouldChange: true,
          meetsThreshold: false,
          probabilityOrConfidence: 0.61,
          thresholdUsed: 0.9,
          triageMessage: "meditation: false (p=0.39)",
        },
      ],
    });
    const [promoted] = applyTriageMode([plan], "apply_best_guess");
    const [overview] = summarizeBulkFieldOverviews([{ plans: [promoted] }]);
    expect(overview.writtenCount).toBe(1);
    expect(overview.confidentCount).toBe(0);
    expect(overview.bestGuessCount).toBe(1);
    expect(overview.belowCount).toBe(0);
    expect(overview.appliedEntries).toEqual([
      {
        label: "false",
        count: 1,
        pct: 100,
        exactPct: 100,
        guessCount: 1,
      },
    ]);
  });

  it("propagates field descriptions into BulkFieldOverview", () => {
    const plan = makePlan({
      rulesetId: "daily",
      fieldPatches: { mood: 6 },
      fieldEvaluations: [
        {
          field: "mood",
          type: "score",
          description: "Overall emotional tone from 1 to 10.",
          status: "apply",
          writeMode: "fill_if_empty",
          proposedValue: 6,
          wouldChange: true,
          meetsThreshold: true,
          probabilityOrConfidence: 0.9,
          thresholdUsed: 0.85,
        },
      ],
    });
    const [overview] = summarizeBulkFieldOverviews([{ plans: [plan] }]);
    expect(overview.description).toBe("Overall emotional tone from 1 to 10.");
  });

  it("applies per-field triage_mode overrides, null inherit reset, and applyDefaultTriageModes", () => {
    const plan = makePlan({
      rulesetId: "daily",
      defaultTriageMode: "skip_flags",
      fieldPatches: {},
      triageSuggestions: [
        "mood: calm (0.72)",
        "status: todo (0.74)",
        "category: work (0.79)",
      ],
      fieldEvaluations: [
        {
          field: "mood",
          type: "choice",
          status: "triage",
          fieldTriageMode: "apply_best_guess",
          writeMode: "fill_if_empty",
          proposedValue: "calm",
          wouldChange: true,
          meetsThreshold: false,
          probabilityOrConfidence: 0.72,
          thresholdUsed: 0.85,
          triageMessage: "mood: calm (0.72)",
        },
        {
          field: "status",
          type: "choice",
          status: "triage",
          writeMode: "fill_if_empty",
          proposedValue: "todo",
          wouldChange: true,
          meetsThreshold: false,
          probabilityOrConfidence: 0.74,
          thresholdUsed: 0.85,
          triageMessage: "status: todo (0.74)",
        },
        {
          field: "category",
          type: "choice",
          status: "triage",
          writeMode: "fill_if_empty",
          proposedValue: "work",
          wouldChange: true,
          meetsThreshold: false,
          probabilityOrConfidence: 0.79,
          thresholdUsed: 0.85,
          triageMessage: "category: work (0.79)",
        },
      ],
    });

    // applyDefaultTriageModes respects saved fieldTriageMode while others inherit skip_flags
    const [defaultApplied] = applyDefaultTriageModes([plan]);
    expect(defaultApplied.fieldPatches).toEqual({ mood: "calm" });
    expect(defaultApplied.fieldEvaluations.find((e) => e.field === "mood")?.appliedBestGuess).toBe(true);
    expect(defaultApplied.fieldEvaluations.find((e) => e.field === "status")?.triageSkipped).toBe(true);
    expect(defaultApplied.fieldEvaluations.find((e) => e.field === "category")?.triageSkipped).toBe(true);
    expect(defaultApplied.triageSuggestions).toEqual([]);

    // Explicit field override + null reset to inherit ruleset override
    const fieldModes = new Map([
      [makeOverwriteKey("daily", "mood"), null],
      [makeOverwriteKey("daily", "status"), "write_flags" as const],
    ]);
    const rulesetModes = new Map([["daily", "skip_flags" as const]]);
    const [overridden] = applyTriageMode(
      [plan],
      "apply_best_guess",
      undefined,
      fieldModes,
      rulesetModes
    );
    expect(overridden.fieldPatches).toEqual({});
    expect(overridden.fieldEvaluations.find((e) => e.field === "mood")?.triageSkipped).toBe(true);
    expect(overridden.fieldEvaluations.find((e) => e.field === "status")?.triageSkipped).toBeUndefined();
    expect(overridden.fieldEvaluations.find((e) => e.field === "category")?.triageSkipped).toBe(true);
    expect(overridden.triageSuggestions).toEqual(["status: todo (0.74)"]);
  });

  it("matches written field values 1:1 with summarizeBulkFieldOverviews via getWrittenFieldConfidence", () => {
    const items = [
      // Confident apply (true, 0.94)
      {
        path: "a.md",
        plans: [
          makePlan({
            rulesetId: "notes",
            fieldPatches: { is_work: true },
            fieldEvaluations: [
              {
                field: "is_work",
                type: "noul",
                status: "apply",
                writeMode: "fill_if_empty",
                proposedValue: true,
                wouldChange: true,
                meetsThreshold: true,
                probabilityOrConfidence: 0.94,
                thresholdUsed: 0.85,
              },
            ],
          }),
        ],
      },
      // Best-guess promotion (true, 0.68)
      {
        path: "b.md",
        plans: [
          makePlan({
            rulesetId: "notes",
            fieldPatches: { is_work: true },
            fieldEvaluations: [
              {
                field: "is_work",
                type: "noul",
                status: "triage",
                appliedBestGuess: true,
                writeMode: "fill_if_empty",
                proposedValue: true,
                wouldChange: true,
                meetsThreshold: false,
                probabilityOrConfidence: 0.68,
                thresholdUsed: 0.85,
              },
            ],
          }),
        ],
      },
      // Existing preserved (skip_existing) — must NOT match
      {
        path: "c.md",
        plans: [
          makePlan({
            rulesetId: "notes",
            fieldPatches: { is_work: true },
            fieldEvaluations: [
              {
                field: "is_work",
                type: "noul",
                status: "skip_existing",
                writeMode: "fill_if_empty",
                existingValue: true,
                proposedValue: true,
                wouldChange: false,
                meetsThreshold: true,
                probabilityOrConfidence: 0.99,
                thresholdUsed: 0.85,
              },
            ],
          }),
        ],
      },
      // Below threshold, NOT written — must NOT match
      {
        path: "d.md",
        plans: [
          makePlan({
            rulesetId: "notes",
            fieldPatches: {},
            fieldEvaluations: [
              {
                field: "is_work",
                type: "noul",
                status: "triage",
                triageSkipped: true,
                writeMode: "fill_if_empty",
                proposedValue: true,
                wouldChange: true,
                meetsThreshold: false,
                probabilityOrConfidence: 0.61,
                thresholdUsed: 0.85,
              },
            ],
          }),
        ],
      },
      // Missing answer — must NOT match
      {
        path: "e.md",
        plans: [
          makePlan({
            rulesetId: "notes",
            fieldPatches: { is_work: true },
            fieldEvaluations: [
              {
                field: "is_work",
                type: "noul",
                status: "missing_answer",
                writeMode: "fill_if_empty",
                proposedValue: true,
                wouldChange: false,
                meetsThreshold: false,
                probabilityOrConfidence: 0.5,
                thresholdUsed: 0.85,
              },
            ],
          }),
        ],
      },
      // Different ruleset with same field name — must NOT match "notes"
      {
        path: "f.md",
        plans: [
          makePlan({
            rulesetId: "other",
            fieldPatches: { is_work: true },
            fieldEvaluations: [
              {
                field: "is_work",
                type: "noul",
                status: "apply",
                writeMode: "fill_if_empty",
                proposedValue: true,
                wouldChange: true,
                meetsThreshold: true,
                probabilityOrConfidence: 0.91,
                thresholdUsed: 0.85,
              },
            ],
          }),
        ],
      },
      // Different written value (false)
      {
        path: "g.md",
        plans: [
          makePlan({
            rulesetId: "notes",
            fieldPatches: { is_work: false },
            fieldEvaluations: [
              {
                field: "is_work",
                type: "noul",
                status: "apply",
                writeMode: "fill_if_empty",
                proposedValue: false,
                wouldChange: true,
                meetsThreshold: true,
                probabilityOrConfidence: 0.88,
                thresholdUsed: 0.85,
              },
            ],
          }),
        ],
      },
    ];

    expect(getWrittenFieldConfidence(items[0], "notes", "is_work", "true")).toBe(0.94);
    expect(getWrittenFieldConfidence(items[1], "notes", "is_work", "true")).toBe(0.68);
    expect(getWrittenFieldConfidence(items[2], "notes", "is_work", "true")).toBeNull();
    expect(getWrittenFieldConfidence(items[3], "notes", "is_work", "true")).toBeNull();
    expect(getWrittenFieldConfidence(items[4], "notes", "is_work", "true")).toBeNull();
    expect(getWrittenFieldConfidence(items[5], "notes", "is_work", "true")).toBeNull();
    expect(getWrittenFieldConfidence(items[6], "notes", "is_work", "true")).toBeNull();
    expect(getWrittenFieldConfidence(items[6], "notes", "is_work", "false")).toBe(0.88);

    const overviews = summarizeBulkFieldOverviews(items);
    const notesOverview = overviews.find(
      (o) => o.rulesetId === "notes" && o.field === "is_work"
    );
    expect(notesOverview).toBeDefined();
    for (const entry of notesOverview!.appliedEntries) {
      const matched = items.filter(
        (it) => getWrittenFieldConfidence(it, "notes", "is_work", entry.label) !== null
      );
      expect(matched.length).toBe(entry.count);
    }

    // Verify ascending confidence sort surfaces borderline best-guess first
    const sortedTrue = items
      .map((it) => ({
        path: it.path,
        conf: getWrittenFieldConfidence(it, "notes", "is_work", "true"),
      }))
      .filter((x): x is { path: string; conf: number } => x.conf !== null)
      .sort((a, b) => a.conf - b.conf || a.path.localeCompare(b.path));
    expect(sortedTrue.map((x) => x.path)).toEqual(["b.md", "a.md"]);
  });
});
