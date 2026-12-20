import { describe, expect, it } from "vitest";
import {
  buildFrontmatterDiff,
  renderBulkDryRunMarkdownReport,
  summarizeBulkDryRun,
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
                probabilityOrConfidence: 0.9,
                thresholdUsed: 0.85,
              },
              {
                field: "contains_pii",
                type: "noul",
                status: "risk_flagged",
                proposedValue: true,
                probabilityOrConfidence: 0.25,
                thresholdUsed: 0.15,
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
    expect(stats.filesWithRiskFlags).toBe(1);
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
});
