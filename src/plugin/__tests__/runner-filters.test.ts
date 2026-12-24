import { beforeEach, describe, expect, it, vi } from "vitest";
import { TFile, type App } from "obsidian";
import type { DecisionsConfig } from "../../core/types";
import { DecisionsRunner } from "../runner";
import type { DecisionsPluginSettings } from "../settings";

const mockTransport = vi.fn();

vi.mock("../transport", () => ({
  createObsidianTransport: () => mockTransport,
}));

function makeFile(path: string, mtime = 1_000): TFile {
  const file = new TFile();
  file.path = path;
  file.basename = path.split("/").pop()?.replace(/\.md$/, "") ?? path;
  file.extension = "md";
  file.stat = { mtime, ctime: 0, size: 0 };
  return file;
}

function makeHarness(
  files: Array<{ file: TFile; frontmatter?: Record<string, unknown>; content?: string }>
) {
  const fileMap = new Map(files.map((f) => [f.file.path, f]));
  const cachedRead = vi.fn(async (file: TFile) => fileMap.get(file.path)?.content ?? "Body");

  const app = {
    vault: {
      getMarkdownFiles: () => files.map((f) => f.file),
      getAbstractFileByPath: (path: string) => fileMap.get(path)?.file ?? null,
      cachedRead,
    },
    metadataCache: {
      getFileCache: (file: TFile) => ({
        frontmatter: fileMap.get(file.path)?.frontmatter,
      }),
    },
    secretStorage: {
      getSecret: () => "fake-api-key",
    },
    fileManager: {
      processFrontMatter: vi.fn(async () => {}),
    },
  } as unknown as App;

  const settings: DecisionsPluginSettings = {
    apiKeySecretId: "gemini-api-key",
    rulesetPath: "decision-plugin.md",
    model: "gemini-decision-2",
    cooldownSeconds: 0,
    requireBulkApproval: true,
    defaultBulkBatchLimit: 50,
    defaultTriageMode: "write_flags",
    bulkSpeedPreset: "tier1",
    customBulkConcurrency: 24,
    customBulkPacing: "tier1",
    debugMode: false,
  };

  const runner = new DecisionsRunner(app, () => settings);
  return { runner, app, cachedRead, settings };
}

describe("DecisionsRunner filters", () => {
  beforeEach(() => {
    mockTransport.mockReset();
    mockTransport.mockResolvedValue({
      status: 200,
      text: JSON.stringify({
        answers: {
          flag: { type: "noul", noul: 0.95, confidence: 0.95 },
        },
      }),
    });
  });

  it("skips excluded notes with zero cachedRead and zero API calls", async () => {
    const oldNote = makeFile("Notes/old.md");
    const bookNote = makeFile("Notes/Books/dune.md");
    const { runner, cachedRead } = makeHarness([
      { file: oldNote, frontmatter: { "file-created": "2024-01-01" } },
      { file: bookNote, frontmatter: { "file-created": "2026-02-01" } },
    ]);

    const config: DecisionsConfig = {
      rulesets: {
        backfill: {
          glob: "Notes/**/*.md",
          exclude: ["Notes/Books/**"],
          version: 1,
          where: { "file-created": { on_or_after: "2026-01-01" } },
          fields: { flag: { type: "noul", instructions: "Check?" } },
        },
      },
    };

    const resOld = await runner.evaluateFile(oldNote, { config });
    expect(resOld.skippedReason).toBe("filtered_out");
    expect(resOld.filteredRulesets).toHaveLength(1);
    expect(resOld.filteredRulesets[0].reason).toBe("filtered_out");

    const resBook = await runner.evaluateFile(bookNote, { config });
    expect(resBook.skippedReason).toBe("filtered_out");
    expect(resBook.filteredRulesets[0].reason).toBe("excluded_path");

    expect(cachedRead).not.toHaveBeenCalled();
    expect(mockTransport).not.toHaveBeenCalled();
  });

  it("preserves batch cap and separates skippedFiltered from skippedUpToDate", async () => {
    const files = [
      ...Array.from({ length: 5 }, (_, i) => ({
        file: makeFile(`Notes/old-${i}.md`),
        frontmatter: { "file-created": "2024-01-01" },
      })),
      {
        file: makeFile("Notes/new-1.md"),
        frontmatter: { "file-created": "2026-02-01" },
      },
      {
        file: makeFile("Notes/new-2.md"),
        frontmatter: { "file-created": "2026-02-02" },
      },
    ];

    const { runner, cachedRead } = makeHarness(files);
    const config: DecisionsConfig = {
      rulesets: {
        backfill: {
          glob: "Notes/**/*.md",
          version: 1,
          where: { "file-created": { on_or_after: "2026-01-01" } },
          fields: { flag: { type: "noul", instructions: "Check?" } },
        },
      },
    };

    const result = await runner.runBulkDryRun({ config, limit: 2 });
    expect(result.skippedFiltered).toBe(5);
    expect(result.skippedUpToDate).toBe(0);
    expect(result.items.map((item) => item.path)).toEqual([
      "Notes/new-1.md",
      "Notes/new-2.md",
    ]);
    expect(result.remainingAfterCap).toBe(0);
    expect(mockTransport).toHaveBeenCalledTimes(2);
    // Filtered notes should never be read (only eligible notes are read: hash + evaluate)
    const readPaths = cachedRead.mock.calls.map(([f]) => (f as TFile).path);
    expect(readPaths.some((p) => p.includes("old-"))).toBe(false);
  });

  it("keeps filters enforced during bulk force runs", async () => {
    const files = [
      {
        file: makeFile("Notes/old.md"),
        frontmatter: { "file-created": "2024-01-01" },
      },
      {
        file: makeFile("Notes/new.md"),
        frontmatter: {
          "file-created": "2026-02-01",
          decisions_state: ["backfill@v1:deadbeef"],
        },
      },
    ];
    const { runner } = makeHarness(files);
    const config: DecisionsConfig = {
      rulesets: {
        backfill: {
          glob: "Notes/**/*.md",
          version: 1,
          where: { "file-created": { on_or_after: "2026-01-01" } },
          fields: { flag: { type: "noul", instructions: "Check?" } },
        },
      },
    };

    const result = await runner.runBulkDryRun({ config, force: true });
    expect(result.skippedFiltered).toBe(1);
    expect(result.items.map((i) => i.path)).toEqual(["Notes/new.md"]);
  });

  it("evaluates eligible sibling ruleset when another ruleset filters the note out", async () => {
    const note = makeFile("Notes/a.md");
    const { runner } = makeHarness([
      { file: note, frontmatter: { "file-created": "2024-01-01" } },
    ]);
    const config: DecisionsConfig = {
      rulesets: {
        recentOnly: {
          glob: "Notes/**/*.md",
          version: 1,
          where: { "file-created": { on_or_after: "2026-01-01" } },
          fields: { flag: { type: "noul", instructions: "Recent?" } },
        },
        always: {
          glob: "Notes/**/*.md",
          version: 1,
          fields: { flag: { type: "noul", instructions: "Always?" } },
        },
      },
    };

    const result = await runner.evaluateFile(note, { config });
    expect(result.skippedReason).toBeUndefined();
    expect(result.filteredRulesets.map((f) => f.rulesetId)).toEqual(["recentOnly"]);
    expect(result.plans.map((p) => p.rulesetId)).toEqual(["always"]);
    expect(mockTransport).toHaveBeenCalledTimes(1);
  });

  it("allows single-note evaluateFile to bypass filters only when ignoreFilters is true", async () => {
    const note = makeFile("Notes/old.md");
    const { runner } = makeHarness([
      { file: note, frontmatter: { "file-created": "2024-01-01" } },
    ]);
    const config: DecisionsConfig = {
      rulesets: {
        backfill: {
          glob: "Notes/**/*.md",
          version: 1,
          where: { "file-created": { on_or_after: "2026-01-01" } },
          fields: { flag: { type: "noul", instructions: "Check?" } },
        },
      },
    };

    const normal = await runner.evaluateFile(note, { config, force: true });
    expect(normal.skippedReason).toBe("filtered_out");

    const bypassed = await runner.evaluateFile(note, {
      config,
      force: true,
      ignoreFilters: true,
    });
    expect(bypassed.plans).toHaveLength(1);
  });

  it("computes synchronous zero-read preflight funnel stats", () => {
    const files = [
      { file: makeFile("Notes/keep-1.md"), frontmatter: { "file-created": "2026-02-01" } },
      { file: makeFile("Notes/keep-2.md"), frontmatter: { "file-created": "2026-03-01" } },
      { file: makeFile("Notes/old.md"), frontmatter: { "file-created": "2024-01-01" } },
      { file: makeFile("Notes/Books/dune.md"), frontmatter: { "file-created": "2026-02-01" } },
      {
        file: makeFile("Notes/skip.md"),
        frontmatter: { "file-created": "2026-02-01", decisions_skip: true },
      },
      { file: makeFile("Other/ignore.md"), frontmatter: { "file-created": "2026-02-01" } },
    ];
    const { runner, cachedRead } = makeHarness(files);
    const config: DecisionsConfig = {
      rulesets: {
        backfill: {
          glob: "Notes/**/*.md",
          exclude: ["Notes/Books/**"],
          version: 1,
          where: { "file-created": { on_or_after: "2026-01-01" } },
          fields: { flag: { type: "noul", instructions: "Check?" } },
        },
      },
    };

    const stats = runner.getRulesetPreflight(config, "backfill");
    expect(stats).toEqual({
      totalGlobMatched: 5,
      filteredOut: 2,
      optOut: 1,
      outsideTimeRange: 0,
      unseen: 2,
      ruleChanged: 0,
      missingFields: 0,
      upToDate: 0,
      pending: 2,
      hasBodyHashTracking: true,
      eligible: 2,
      samplePaths: ["Notes/keep-1.md", "Notes/keep-2.md"],
      sampleItems: [
        { path: "Notes/keep-1.md", reason: "new" },
        { path: "Notes/keep-2.md", reason: "new" },
      ],
      blockedByPrerequisites: [],
      prerequisiteStageOrder: [],
      exclusionReasons: [
        {
          kind: "value_mismatch",
          label: "file-created before 2026-01-01",
          noteCount: 1,
        },
        {
          kind: "excluded_path",
          label: 'exclude glob "Notes/Books/**"',
          noteCount: 1,
        },
      ],
    });
    expect(cachedRead).not.toHaveBeenCalled();
  });

  it("reports per-ruleset active file states synchronously with optional vault counts", () => {
    const okNote = makeFile("Notes/ok.md");
    const filteredNote = makeFile("Notes/old.md");
    const skipNote = makeFile("Notes/skip.md");
    const doneNote = makeFile("Inbox/done.md");

    const { runner, cachedRead } = makeHarness([
      { file: okNote, frontmatter: { "file-created": "2026-02-01" } },
      { file: filteredNote, frontmatter: { "file-created": "2024-01-01" } },
      { file: skipNote, frontmatter: { "file-created": "2026-02-01", decisions_skip: true } },
      { file: doneNote, frontmatter: { decisions_state: ["inbox@v1"] } },
    ]);
    const config: DecisionsConfig = {
      rulesets: {
        backfill: {
          glob: "Notes/**/*.md",
          version: 1,
          where: { "file-created": { on_or_after: "2026-01-01" } },
          fields: { flag: { type: "noul", instructions: "Check?" } },
        },
        inbox: {
          glob: "Inbox/*.md",
          version: 1,
          track_body_hash: false,
          fields: { flag: { type: "noul", instructions: "Inbox?" } },
        },
      },
    };

    const okStatuses = runner.getActiveFileRulesetStatuses(okNote, config, {
      includeCounts: true,
    });
    expect(okStatuses[0]).toMatchObject({
      rulesetId: "backfill",
      activeState: "new",
      eligibleCount: 1,
      pendingCount: 1,
    });
    expect(okStatuses[1]).toMatchObject({
      rulesetId: "inbox",
      activeState: "no_match",
      eligibleCount: 1,
      pendingCount: 0,
    });

    const filteredStatuses = runner.getActiveFileRulesetStatuses(filteredNote, config);
    expect(filteredStatuses[0].activeState).toBe("filtered_out");
    expect(filteredStatuses[0].activeDetail).toContain("file-created.on_or_after");

    const skipStatuses = runner.getActiveFileRulesetStatuses(skipNote, config);
    expect(skipStatuses[0].activeState).toBe("opt_out");

    const doneStatuses = runner.getActiveFileRulesetStatuses(doneNote, config);
    expect(doneStatuses[1].activeState).toBe("up_to_date");

    const noFileStatuses = runner.getActiveFileRulesetStatuses(null, config);
    expect(noFileStatuses.every((s) => s.activeState === "no_file")).toBe(true);

    expect(cachedRead).not.toHaveBeenCalled();
  });

  it("enforces decisions_skip when respectOptOut is true even with force=true", async () => {
    const skipNote = makeFile("Notes/skip.md");
    const { runner } = makeHarness([
      { file: skipNote, frontmatter: { decisions_skip: true } },
    ]);
    const config: DecisionsConfig = {
      rulesets: {
        all: {
          glob: "Notes/**/*.md",
          version: 1,
          fields: { flag: { type: "noul", instructions: "Check?" } },
        },
      },
    };

    const res = await runner.evaluateFile(skipNote, {
      config,
      force: true,
      respectOptOut: true,
    });
    expect(res.skippedReason).toBe("decisions_skip");
    expect(mockTransport).not.toHaveBeenCalled();

    const bulk = await runner.runBulkDryRun({
      config,
      force: true,
      respectOptOut: true,
    });
    expect(bulk.skippedOptOut).toBe(1);
    expect(bulk.items).toHaveLength(0);
  });

  it("never overwrites fill_if_empty on force=true with default existingMode", async () => {
    const note = makeFile("Notes/existing.md");
    const { runner } = makeHarness([
      { file: note, frontmatter: { flag: false } },
    ]);
    const config: DecisionsConfig = {
      rulesets: {
        all: {
          glob: "Notes/**/*.md",
          version: 1,
          fields: {
            flag: {
              type: "noul",
              write_mode: "fill_if_empty",
              instructions: "Check?",
            },
          },
        },
      },
    };

    const res = await runner.evaluateFile(note, {
      config,
      force: true,
    });
    expect(res.existingMode).toBe("respect_rules");
    expect(res.plans[0].fieldPatches).toEqual({});
    expect(res.plans[0].proposedOverwrites).toEqual({ flag: true });
    expect(res.plans[0].fieldEvaluations[0]).toMatchObject({
      status: "skip_existing",
      existingValue: false,
      proposedValue: true,
      wouldChange: true,
      meetsThreshold: true,
    });
  });

  it("bypasses stamp check and omits nextDecisionsState for fieldsFilter runs", async () => {
    const note = makeFile("Notes/stamped.md");
    const { runner } = makeHarness([
      {
        file: note,
        content: "Body",
        frontmatter: {
          decisions_state: ["all@v1:deadbeef"],
        },
      },
    ]);
    const config: DecisionsConfig = {
      rulesets: {
        all: {
          glob: "Notes/**/*.md",
          version: 1,
          track_body_hash: false,
          fields: {
            flag: { type: "noul", instructions: "Check?" },
          },
        },
      },
    };
    // Make stamp match track_body_hash: false
    (note as unknown as { path: string }).path = "Notes/stamped.md";
    const res = await runner.evaluateFile(note, {
      config,
      fieldsFilter: ["flag"],
    });
    expect(res.plans).toHaveLength(1);
    expect(res.plans[0].nextDecisionsState).toBeUndefined();
    expect(res.fieldsFilter).toEqual(["flag"]);
  });

  it("resolves triage_mode precedence: ruleset -> root config -> plugin setting -> write_flags", async () => {
    const note = makeFile("Notes/triage-mode.md");
    const { runner, settings } = makeHarness([
      { file: note, content: "Body", frontmatter: {} },
    ]);
    settings.defaultTriageMode = "apply_best_guess";

    const config: DecisionsConfig = {
      triage_mode: "skip_flags",
      rulesets: {
        inherited: {
          glob: "Notes/**/*.md",
          version: 1,
          fields: { flag: { type: "noul", instructions: "Check?" } },
        },
        overridden: {
          glob: "Notes/**/*.md",
          version: 1,
          triage_mode: "write_flags",
          fields: { flag: { type: "noul", instructions: "Check?" } },
        },
      },
    };

    const resInherited = await runner.evaluateFile(note, {
      config,
      rulesetId: "inherited",
    });
    expect(resInherited.defaultTriageMode).toBe("skip_flags");
    expect(resInherited.plans[0].defaultTriageMode).toBe("skip_flags");

    const resOverridden = await runner.evaluateFile(note, {
      config,
      rulesetId: "overridden",
    });
    expect(resOverridden.defaultTriageMode).toBe("write_flags");
    expect(resOverridden.plans[0].defaultTriageMode).toBe("write_flags");

    // Without root/ruleset override, falls back to plugin setting
    const settingsOnlyConfig: DecisionsConfig = {
      rulesets: {
        fallback: {
          glob: "Notes/**/*.md",
          version: 1,
          fields: { flag: { type: "noul", instructions: "Check?" } },
        },
      },
    };
    const resSetting = await runner.evaluateFile(note, {
      config: settingsOnlyConfig,
      rulesetId: "fallback",
    });
    expect(resSetting.defaultTriageMode).toBe("apply_best_guess");
  });

  it("filters preflight counts and sorts bulk dry runs newest-first for time ranges", async () => {
    const oldNote = makeFile("Daily/2025-01-01.md");
    const midNote = makeFile("Daily/2026-05-10.md");
    const newNote = makeFile("Daily/2026-05-20.md");
    const { runner } = makeHarness([
      { file: oldNote, content: "Old entry", frontmatter: {} },
      { file: midNote, content: "Mid entry", frontmatter: {} },
      { file: newNote, content: "New entry", frontmatter: {} },
    ]);
    const config: DecisionsConfig = {
      rulesets: {
        daily: {
          glob: "Daily/*.md",
          version: 1,
          fields: { flag: { type: "noul", instructions: "Check?" } },
        },
      },
    };

    const range = {
      preset: "custom" as const,
      from: "2026-05-01",
      to: "2026-05-31",
      source: "filename" as const,
    };

    const preflight = runner.getRulesetPreflight(config, "daily", 25, range);
    expect(preflight).toEqual({
      totalGlobMatched: 3,
      filteredOut: 0,
      optOut: 0,
      outsideTimeRange: 1,
      unseen: 2,
      ruleChanged: 0,
      missingFields: 0,
      upToDate: 0,
      pending: 2,
      hasBodyHashTracking: true,
      eligible: 2,
      samplePaths: ["Daily/2026-05-10.md", "Daily/2026-05-20.md"],
      sampleItems: [
        { path: "Daily/2026-05-10.md", reason: "new" },
        { path: "Daily/2026-05-20.md", reason: "new" },
      ],
      blockedByPrerequisites: [],
      prerequisiteStageOrder: [],
      exclusionReasons: [],
    });

    const bulk = await runner.runBulkDryRun({
      config,
      rulesetId: "daily",
      timeRange: range,
      limit: 1,
      force: true,
    });
    expect(bulk.skippedFiltered).toBe(1); // 2025-01-01 outside time range
    expect(bulk.remainingAfterCap).toBe(1); // 2026-05-10 pending after cap
    expect(bulk.items).toHaveLength(1);
    expect(bulk.items[0].path).toBe("Daily/2026-05-20.md");
  });

  it("partitions preflight counts and honors includeMissingFields across evaluate/dry-run/apply", async () => {
    const newNote = makeFile("Books/new.md");
    const ruleChangedNote = makeFile("Books/old-rule.md");
    const missingNote = makeFile("Books/missing.md");
    const completeNote = makeFile("Books/complete.md");

    const { runner, cachedRead } = makeHarness([
      { file: newNote, content: "New", frontmatter: {} },
      {
        file: ruleChangedNote,
        content: "Old rule",
        frontmatter: { decisions_state: ["books@v1"], rating: 4, genre: "sci-fi" },
      },
      {
        file: missingNote,
        content: "Missing field",
        frontmatter: { decisions_state: ["books@v2"], rating: 4 },
      },
      {
        file: completeNote,
        content: "Complete",
        frontmatter: { decisions_state: ["books@v2"], rating: 5, genre: "fiction" },
      },
    ]);

    const config: DecisionsConfig = {
      rulesets: {
        books: {
          glob: "Books/*.md",
          version: 2,
          track_body_hash: false,
          fields: {
            rating: { type: "noul", instructions: "Good?" },
            genre: { type: "noul", instructions: "Sci-fi?" },
          },
        },
      },
    };

    // Default: includeRuleChanged=true, includeMissingFields=false
    const defaultPf = runner.getRulesetPreflight(config, "books");
    expect(defaultPf).toEqual({
      totalGlobMatched: 4,
      filteredOut: 0,
      optOut: 0,
      outsideTimeRange: 0,
      unseen: 1,
      ruleChanged: 1,
      missingFields: 1,
      upToDate: 2,
      pending: 2,
      hasBodyHashTracking: false,
      eligible: 4,
      samplePaths: ["Books/new.md", "Books/old-rule.md"],
      sampleItems: [
        { path: "Books/new.md", reason: "new" },
        { path: "Books/old-rule.md", reason: "rule_changed" },
      ],
      blockedByPrerequisites: [],
      prerequisiteStageOrder: [],
      exclusionReasons: [],
    });

    // Exclude rule_changed, include missing_fields
    const missingOnlyPf = runner.getRulesetPreflight(config, "books", 25, undefined, {
      includeRuleChanged: false,
      includeMissingFields: true,
    });
    expect(missingOnlyPf.pending).toBe(2);
    expect(missingOnlyPf.sampleItems).toEqual([
      { path: "Books/new.md", reason: "new" },
      { path: "Books/missing.md", reason: "missing_fields", missingFields: ["genre"] },
    ]);

    // Single field filter targets all eligible notes
    const onlyFieldPf = runner.getRulesetPreflight(config, "books", 25, undefined, {
      onlyField: "rating",
    });
    expect(onlyFieldPf.pending).toBe(4);
    expect(onlyFieldPf.sampleItems.map((i) => i.reason)).toEqual([
      "new",
      "rule_changed",
      "recheck",
      "recheck",
    ]);

    // Force includes all eligible notes
    const forcePf = runner.getRulesetPreflight(config, "books", 25, undefined, {
      force: true,
    });
    expect(forcePf.pending).toBe(4);
    expect(forcePf.sampleItems).toEqual([
      { path: "Books/new.md", reason: "new" },
      { path: "Books/old-rule.md", reason: "rule_changed" },
      { path: "Books/missing.md", reason: "missing_fields", missingFields: ["genre"] },
      { path: "Books/complete.md", reason: "recheck" },
    ]);
    expect(cachedRead).not.toHaveBeenCalled();

    // evaluateFile: skips missingNote by default, evaluates when includeMissingFields: true
    mockTransport.mockResolvedValue({
      status: 200,
      text: JSON.stringify({
        answers: {
          rating: { type: "noul", noul: 0.9, confidence: 0.9 },
          genre: { type: "noul", noul: 0.85, confidence: 0.9 },
        },
      }),
    });

    const evalSkipped = await runner.evaluateFile(missingNote, {
      config,
      rulesetId: "books",
    });
    expect(evalSkipped.skippedReason).toBe("up_to_date");

    const evalIncluded = await runner.evaluateFile(missingNote, {
      config,
      rulesetId: "books",
      includeMissingFields: true,
    });
    expect(evalIncluded.plans).toHaveLength(1);

    // runBulkDryRun respects includeMissingFields
    const dryDefault = await runner.runBulkDryRun({
      config,
      rulesetId: "books",
      includeRuleChanged: false,
      includeMissingFields: false,
    });
    expect(dryDefault.items.map((i) => i.path)).toEqual(["Books/new.md"]);

    const dryMissing = await runner.runBulkDryRun({
      config,
      rulesetId: "books",
      includeRuleChanged: false,
      includeMissingFields: true,
    });
    expect(dryMissing.items.map((i) => i.path)).toEqual([
      "Books/new.md",
      "Books/missing.md",
    ]);

    // runBulkApply respects includeMissingFields
    const applyMissing = await runner.runBulkApply({
      config,
      rulesetId: "books",
      includeRuleChanged: false,
      includeMissingFields: true,
    });
    expect(applyMissing.applied).toBe(2);
    expect(applyMissing.skippedUpToDate).toBe(1); // completeNote
    expect(applyMissing.skippedRuleChanged).toBe(1); // ruleChangedNote
  });

  it("reports prerequisite blockers and exclusion reasons in preflight and active statuses", () => {
    const unaudited1 = makeFile("Notes/unaudited-1.md");
    const unaudited2 = makeFile("Notes/unaudited-2.md");
    const sensitiveNote = makeFile("Notes/sensitive.md");
    const readyNote = makeFile("Notes/ready.md");

    const { runner } = makeHarness([
      { file: unaudited1, frontmatter: {} },
      { file: unaudited2, frontmatter: {} },
      {
        file: sensitiveNote,
        frontmatter: {
          work_sensitive: true,
          people_sensitive: false,
          not_public_safe: false,
          public_exposure_risk: 0,
        },
      },
      {
        file: readyNote,
        frontmatter: {
          work_sensitive: false,
          people_sensitive: false,
          not_public_safe: false,
          public_exposure_risk: 0,
        },
      },
    ]);

    const config: DecisionsConfig = {
      rulesets: {
        "notes-sensitivity-audit": {
          glob: "Notes/**/*.md",
          version: 1,
          fields: {
            work_sensitive: { type: "noul", instructions: "Work sensitive?" },
            people_sensitive: { type: "noul", instructions: "People sensitive?" },
            not_public_safe: { type: "noul", instructions: "Not public safe?" },
            public_exposure_risk: {
              type: "score",
              instructions: "Risk?",
              criteria: ["0", "1", "2"],
            },
          },
        },
        "notes-publish-gate": {
          glob: "Notes/**/*.md",
          version: 1,
          where: {
            work_sensitive: { eq: false },
            people_sensitive: { eq: false },
            not_public_safe: { eq: false },
            public_exposure_risk: { lte: 0 },
          },
          fields: {
            publish_ready: { type: "noul", instructions: "Publish ready?" },
          },
        },
      },
    };

    const preflight = runner.getRulesetPreflight(config, "notes-publish-gate");
    expect(preflight.totalGlobMatched).toBe(4);
    expect(preflight.eligible).toBe(1);
    expect(preflight.filteredOut).toBe(3);
    expect(preflight.prerequisiteStageOrder).toEqual([
      "notes-sensitivity-audit",
      "notes-publish-gate",
    ]);
    expect(preflight.blockedByPrerequisites).toHaveLength(1);
    expect(preflight.blockedByPrerequisites[0]).toMatchObject({
      rulesetId: "notes-sensitivity-audit",
      blockedNoteCount: 2,
      blockedPaths: ["Notes/unaudited-1.md", "Notes/unaudited-2.md"],
      upstreamPendingCount: 4,
    });

    // In-memory frontmatterOverrides immediately reflect newly unlocked notes in preflight
    const overrides = new Map<string, Record<string, unknown>>([
      [
        "Notes/unaudited-1.md",
        {
          work_sensitive: false,
          people_sensitive: false,
          not_public_safe: false,
          public_exposure_risk: 0,
        },
      ],
    ]);
    const preflightAfter = runner.getRulesetPreflight(
      config,
      "notes-publish-gate",
      0,
      undefined,
      { frontmatterOverrides: overrides }
    );
    expect(preflightAfter.eligible).toBe(2);
    expect(preflightAfter.pending).toBe(2);
    expect(preflightAfter.blockedByPrerequisites[0].blockedNoteCount).toBe(1);
    expect(preflight.exclusionReasons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "missing_prerequisite",
          producerRulesetId: "notes-sensitivity-audit",
          noteCount: 2,
        }),
        expect.objectContaining({
          kind: "value_mismatch",
          label: "work_sensitive != false",
          noteCount: 1,
        }),
      ])
    );

    const statuses = runner.getActiveFileRulesetStatuses(unaudited1, config, {
      includeCounts: true,
    });
    const gateStatus = statuses.find((s) => s.rulesetId === "notes-publish-gate");
    expect(gateStatus?.totalGlobMatched).toBe(4);
    expect(gateStatus?.blockedByPrerequisites?.[0]?.rulesetId).toBe(
      "notes-sensitivity-audit"
    );
  });

  it("runs chained backfill across stages and propagates frontmatter overrides + cooldown bypass", async () => {
    const noteA = makeFile("Notes/a.md", Date.now());
    const noteB = makeFile("Notes/b.md", Date.now());
    const { runner, settings } = makeHarness([
      { file: noteA, frontmatter: {}, content: "Safe public note" },
      { file: noteB, frontmatter: {}, content: "Private work note" },
    ]);
    // Enable cooldown to verify Stage 2 bypasses cooldown for Stage 1 writes
    settings.cooldownSeconds = 300;

    // Stage 1: noteA gets work_sensitive=false; noteB gets work_sensitive=true
    // Stage 2: only noteA passes where: work_sensitive == false and gets publish_ready=true
    mockTransport.mockImplementation(async (req: { body: string }) => {
      const parsed = JSON.parse(req.body) as {
        input: string;
        questions: Record<string, unknown>;
      };
      if ("work_sensitive" in parsed.questions) {
        const isWork = parsed.input.includes("Private work");
        return {
          status: 200,
          text: JSON.stringify({
            answers: {
              work_sensitive: {
                type: "noul",
                noul: isWork ? 0.95 : 0.05,
                confidence: 0.95,
              },
            },
          }),
        };
      }
      return {
        status: 200,
        text: JSON.stringify({
          answers: {
            publish_ready: { type: "noul", noul: 0.95, confidence: 0.95 },
          },
        }),
      };
    });

    const config: DecisionsConfig = {
      rulesets: {
        "notes-sensitivity-audit": {
          glob: "Notes/**/*.md",
          version: 1,
          fields: {
            work_sensitive: { type: "noul", instructions: "Work sensitive?" },
          },
        },
        "notes-publish-gate": {
          glob: "Notes/**/*.md",
          version: 1,
          where: { work_sensitive: { eq: false } },
          fields: {
            publish_ready: { type: "noul", instructions: "Publish ready?" },
          },
        },
      },
    };

    const result = await runner.runChainedBulkApply({
      stageOrder: ["notes-sensitivity-audit", "notes-publish-gate"],
      config,
      force: true,
    });

    expect(result.cancelled).toBe(false);
    expect(result.errors).toHaveLength(0);
    expect(result.stages).toHaveLength(2);
    expect(result.stages[0]).toMatchObject({
      rulesetId: "notes-sensitivity-audit",
      summary: expect.objectContaining({ applied: 2 }),
    });
    expect(result.stages[1]).toMatchObject({
      rulesetId: "notes-publish-gate",
      summary: expect.objectContaining({ applied: 1, skippedFiltered: 1 }),
    });
    expect(result.totalApplied).toBe(3);
  });

  it("supports runtime extraWhere and whereMode (and, replace, ignore) while keeping exclusions and stamps intact", async () => {
    const oldNote = makeFile("Notes/old.md", Date.UTC(2024, 0, 10));
    const recentNote = makeFile("Notes/recent.md", Date.UTC(2026, 5, 10));
    const privateNote = makeFile("Notes/private.md", Date.UTC(2026, 5, 10));
    const excludedPathNote = makeFile("Notes/Templates/tpl.md", Date.UTC(2026, 5, 10));
    const optOutNote = makeFile("Notes/optout.md", Date.UTC(2024, 0, 10));

    const { runner } = makeHarness([
      { file: oldNote, frontmatter: { "file-created": "2024-01-10", priority: 2 } },
      { file: recentNote, frontmatter: { "file-created": "2026-06-10", priority: 5 } },
      {
        file: privateNote,
        frontmatter: { "file-created": "2026-06-10", priority: 5, tags: ["private"] },
      },
      { file: excludedPathNote, frontmatter: { "file-created": "2026-06-10", priority: 5 } },
      {
        file: optOutNote,
        frontmatter: { "file-created": "2024-01-10", priority: 5, decisions_skip: true },
      },
    ]);

    const config: DecisionsConfig = {
      where: { priority: { gte: 2 } },
      exclude: ["Notes/Templates/**"],
      exclude_where: { tags: { contains: "private" } },
      rulesets: {
        rolling: {
          glob: "Notes/**/*.md",
          version: 1,
          where: { "file-created": { on_or_after: "2026-01-01" } },
          fields: { flag: { type: "noul", instructions: "Check?" } },
        },
      },
    };

    // and mode: narrows existing where (even on the same property `priority`)
    const narrowed = await runner.runBulkDryRun({
      config,
      rulesetId: "rolling",
      extraWhere: { priority: { lte: 4 } },
      whereMode: "and",
    });
    expect(narrowed.items).toHaveLength(0);
    expect(narrowed.skippedFiltered).toBe(4); // old, recent, private, Templates

    // ignore mode: drops global + ruleset where for historical backfill, keeps exclude / exclude_where / decisions_skip
    const ignored = await runner.runBulkDryRun({
      config,
      rulesetId: "rolling",
      whereMode: "ignore",
    });
    expect(ignored.items.map((i) => i.path)).toEqual(["Notes/old.md", "Notes/recent.md"]);
    expect(ignored.skippedOptOut).toBe(1);
    expect(ignored.skippedFiltered).toBe(2); // private + Templates

    // replace mode: replaces global + ruleset where with extraWhere while keeping safety exclusions
    const replaced = await runner.runBulkDryRun({
      config,
      rulesetId: "rolling",
      extraWhere: { "file-created": { before: "2025-01-01" } },
      whereMode: "replace",
    });
    expect(replaced.items.map((i) => i.path)).toEqual(["Notes/old.md"]);
    expect(replaced.skippedOptOut).toBe(1);
    expect(replaced.skippedFiltered).toBe(3);

    // evaluateFile also enforces whereMode="ignore" while still skipping decisions_skip when respectOptOut=true
    const evalOld = await runner.evaluateFile(oldNote, {
      config,
      rulesetId: "rolling",
      whereMode: "ignore",
    });
    expect(evalOld.plans).toHaveLength(1);

    const evalOptOut = await runner.evaluateFile(optOutNote, {
      config,
      rulesetId: "rolling",
      whereMode: "ignore",
      force: true,
      respectOptOut: true,
    });
    expect(evalOptOut.skippedReason).toBe("decisions_skip");

    // Existing stamps remain up_to_date under whereMode="ignore" (where is not part of ruleHash)
    const { hashBody, hashRuleset, formatStateStamp } = await import("../../core/state");
    const bodyHash = await hashBody("Body");
    const ruleHash = await hashRuleset(config.rulesets.rolling, "gemini-decision-2");
    const stampedOld = makeFile("Notes/stamped-old.md", Date.UTC(2024, 0, 10));
    const { runner: stampedRunner } = makeHarness([
      {
        file: stampedOld,
        content: "Body",
        frontmatter: {
          "file-created": "2024-01-10",
          decisions_state: [formatStateStamp("rolling", 1, bodyHash, ruleHash)],
        },
      },
    ]);
    const stampedRes = await stampedRunner.evaluateFile(stampedOld, {
      config,
      rulesetId: "rolling",
      whereMode: "ignore",
    });
    expect(stampedRes.skippedReason).toBe("up_to_date");
  });
});
