import { beforeEach, describe, expect, it, vi } from "vitest";
import { TFile, type App } from "obsidian";
import { type AdaptivePoolOptions } from "../../core/concurrency";
import { type DecisionsRetryOptions } from "../../core/decisions-client";
import { formatStateStamp, hashBody, hashRuleset } from "../../core/state";
import type { DecisionsConfig } from "../../core/types";
import { DecisionsRunner } from "../runner";
import {
  BULK_PARALLEL_THRESHOLD,
  createStarterRuleset,
  resolveBulkExecutionConfig,
  STARTER_RULESET_MARKDOWN,
  STARTER_RULESET_YAML,
  type DecisionsPluginSettings,
} from "../settings";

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
  files: Array<{ file: TFile; frontmatter?: Record<string, unknown>; content?: string }>,
  retry?: DecisionsRetryOptions,
  settingsOverrides?: Partial<DecisionsPluginSettings>,
  pool?: Pick<AdaptivePoolOptions, "now" | "sleep">
) {
  const fileMap = new Map(files.map((f) => [f.file.path, f]));
  const writtenFrontmatters = new Map<string, Record<string, unknown>>();
  for (const f of files) {
    writtenFrontmatters.set(f.file.path, { ...(f.frontmatter ?? {}) });
  }

  const cachedRead = vi.fn(async (file: TFile) => fileMap.get(file.path)?.content ?? "Body");
  const processFrontMatter = vi.fn(
    async (file: TFile, fn: (fm: Record<string, unknown>) => void) => {
      const fm = writtenFrontmatters.get(file.path) ?? {};
      fn(fm);
      writtenFrontmatters.set(file.path, fm);
      // Keep metadataCache view in sync with written frontmatter for resume tests
      const entry = fileMap.get(file.path);
      if (entry) {
        entry.frontmatter = { ...fm };
      }
    }
  );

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
      processFrontMatter,
    },
  } as unknown as App;

  const settings: DecisionsPluginSettings = {
    apiKeySecretId: "gemini-api-key",
    rulesetPath: "decision-plugin.md",
    model: "gemini-decision-2",
    cooldownSeconds: 0,
    requireBulkApproval: true,
    defaultBulkBatchLimit: 10,
    defaultTriageMode: "skip_flags",
    bulkSpeedPreset: "tier1",
    customBulkConcurrency: 24,
    customBulkPacing: "tier1",
    debugMode: false,
    ...(settingsOverrides ?? {}),
  };

  const runner = new DecisionsRunner(
    app,
    () => settings,
    retry || pool ? { retry, pool } : undefined
  );
  return { runner, app, cachedRead, processFrontMatter, writtenFrontmatters, settings };
}

describe("createStarterRuleset", () => {
  it("creates markdown starter at default path when empty", async () => {
    const create = vi.fn(async () => ({}));
    const createFolder = vi.fn(async () => ({}));
    const app = {
      vault: {
        getAbstractFileByPath: () => null,
        create,
        createFolder,
      },
    } as unknown as App;

    const result = await createStarterRuleset(app, "  ");
    expect(result).toEqual({ created: true, path: "decision-plugin.md" });
    expect(createFolder).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledWith("decision-plugin.md", STARTER_RULESET_MARKDOWN);
  });

  it("creates parent folders and YAML starter for .yaml/.yml paths", async () => {
    const existingFolders = new Set<string>();
    const create = vi.fn(async () => ({}));
    const createFolder = vi.fn(async (p: string) => {
      existingFolders.add(p);
    });
    const app = {
      vault: {
        getAbstractFileByPath: (p: string) => (existingFolders.has(p) ? {} : null),
        create,
        createFolder,
      },
    } as unknown as App;

    const result = await createStarterRuleset(app, "Admin/Decisions/rules.yaml");
    expect(result).toEqual({ created: true, path: "Admin/Decisions/rules.yaml" });
    expect(createFolder).toHaveBeenNthCalledWith(1, "Admin");
    expect(createFolder).toHaveBeenNthCalledWith(2, "Admin/Decisions");
    expect(create).toHaveBeenCalledWith("Admin/Decisions/rules.yaml", STARTER_RULESET_YAML);
  });

  it("returns created: false without overwriting when file exists", async () => {
    const create = vi.fn(async () => ({}));
    const app = {
      vault: {
        getAbstractFileByPath: (p: string) => (p === "decision-plugin.md" ? {} : null),
        create,
        createFolder: vi.fn(),
      },
    } as unknown as App;

    const result = await createStarterRuleset(app, "decision-plugin.md");
    expect(result).toEqual({ created: false, path: "decision-plugin.md" });
    expect(create).not.toHaveBeenCalled();
  });
});

describe("DecisionsRunner.runBulkApply", () => {
  beforeEach(() => {
    mockTransport.mockReset();
    mockTransport.mockResolvedValue({
      status: 200,
      text: JSON.stringify({
        answers: {
          flag: { type: "noul", noul: 0.88, confidence: 0.88 },
        },
      }),
    });
  });

  const baseConfig: DecisionsConfig = {
    rulesets: {
      demo: {
        glob: "Notes/**/*.md",
        version: 1,
        auto_apply_threshold: 0.8,
        fields: {
          flag: {
            type: "noul",
            instructions: "Check?",
            write_mode: "fill_if_empty",
          },
        },
      },
    },
  };

  it("skips paths listed in excludePaths without reading or calling API", async () => {
    const a = makeFile("Notes/a.md");
    const b = makeFile("Notes/b.md");
    const { runner, cachedRead, writtenFrontmatters } = makeHarness([
      { file: a },
      { file: b },
    ]);

    const summary = await runner.runBulkApply({
      config: baseConfig,
      excludePaths: new Set(["Notes/a.md"]),
      triageMode: "skip_flags",
    });

    expect(summary.applied).toBe(1);
    expect(summary.skippedExcluded).toBe(1);
    expect(summary.cancelled).toBe(false);
    expect(cachedRead).toHaveBeenCalledTimes(2); // local stamp check + evaluateFile for Notes/b.md only
    expect(mockTransport).toHaveBeenCalledTimes(1);
    expect(writtenFrontmatters.get("Notes/a.md")?.flag).toBeUndefined();
    expect(writtenFrontmatters.get("Notes/b.md")?.flag).toBe(true);
  });

  it("carries threshold overrides into applied plans", async () => {
    const a = makeFile("Notes/a.md");
    const { runner, writtenFrontmatters } = makeHarness([{ file: a }]);

    // Confidence is 0.88; raising ruleset threshold to 0.95 with skip_flags should leave flag blank.
    const summary = await runner.runBulkApply({
      config: baseConfig,
      thresholdOverrides: new Map([["demo", 0.95]]),
      triageMode: "skip_flags",
    });

    expect(summary.applied).toBe(1);
    expect(writtenFrontmatters.get("Notes/a.md")?.flag).toBeUndefined();
  });

  it("coerces review_overwrites to respect_rules so existing values are preserved", async () => {
    const a = makeFile("Notes/a.md");
    const { runner, writtenFrontmatters } = makeHarness([
      { file: a, frontmatter: { flag: false } },
    ]);

    const summary = await runner.runBulkApply({
      config: baseConfig,
      existingMode: "review_overwrites",
      triageMode: "skip_flags",
    });

    expect(summary.applied).toBe(1);
    expect(writtenFrontmatters.get("Notes/a.md")?.flag).toBe(false);
  });

  it("stops cleanly when AbortSignal is aborted", async () => {
    const files = [makeFile("Notes/1.md"), makeFile("Notes/2.md"), makeFile("Notes/3.md")];
    const { runner } = makeHarness(files.map((file) => ({ file })));
    const controller = new AbortController();

    const summary = await runner.runBulkApply({
      config: baseConfig,
      signal: controller.signal,
      triageMode: "skip_flags",
      onProgress: (p) => {
        if (p.applied === 1) {
          controller.abort();
        }
      },
    });

    expect(summary.applied).toBe(1);
    expect(summary.cancelled).toBe(true);
    expect(mockTransport).toHaveBeenCalledTimes(1);
  });

  it("respects limit cap for direct skip-dry-run runs", async () => {
    const files = [makeFile("Notes/1.md"), makeFile("Notes/2.md"), makeFile("Notes/3.md")];
    const { runner } = makeHarness(files.map((file) => ({ file })));

    const summary = await runner.runBulkApply({
      config: baseConfig,
      limit: 2,
      triageMode: "skip_flags",
    });

    expect(summary.applied).toBe(2);
    expect(summary.cancelled).toBe(false);
    expect(mockTransport).toHaveBeenCalledTimes(2);
  });
});

describe("DecisionsRunner.runBulkDryRun randomize", () => {
  beforeEach(() => {
    mockTransport.mockReset();
    mockTransport.mockResolvedValue({
      status: 200,
      text: JSON.stringify({
        answers: {
          flag: { type: "noul", noul: 0.9, confidence: 0.9 },
        },
      }),
    });
  });

  const baseConfig: DecisionsConfig = {
    rulesets: {
      demo: {
        glob: "Notes/**/*.md",
        version: 1,
        auto_apply_threshold: 0.8,
        fields: {
          flag: {
            type: "noul",
            instructions: "Check?",
            write_mode: "fill_if_empty",
          },
        },
      },
    },
  };

  it("shuffles matched files deterministically and reports remainingAfterCap", async () => {
    const files = ["a", "b", "c", "d", "e"].map((name) => makeFile(`Notes/${name}.md`));
    const { runner } = makeHarness(files.map((file) => ({ file })));

    // rng always returns 0 -> Fisher-Yates rotates [a,b,c,d,e] -> [b,c,d,e,a]
    const result = await runner.runBulkDryRun({
      config: baseConfig,
      limit: 2,
      randomize: true,
      rng: () => 0,
    });

    expect(result.items.map((i) => i.path)).toEqual(["Notes/b.md", "Notes/c.md"]);
    expect(result.remainingAfterCap).toBe(3);
  });

  it("filters by timeRange while keeping randomized sample order", async () => {
    const today = new Date();
    const fmt = (d: Date) => d.toISOString().slice(0, 10);
    const oldDate = new Date(today.getTime() - 40 * 86_400_000);

    const files = [
      { file: makeFile("Notes/old.md"), frontmatter: { "file-created": fmt(oldDate) } },
      { file: makeFile("Notes/r1.md"), frontmatter: { "file-created": fmt(today) } },
      { file: makeFile("Notes/r2.md"), frontmatter: { "file-created": fmt(today) } },
      { file: makeFile("Notes/r3.md"), frontmatter: { "file-created": fmt(today) } },
    ];
    const { runner } = makeHarness(files);

    // rng = 0 rotates [old, r1, r2, r3] -> [r1, r2, r3, old]; old is filtered out.
    const result = await runner.runBulkDryRun({
      config: baseConfig,
      limit: 2,
      randomize: true,
      rng: () => 0,
      timeRange: { preset: "last_7d", source: "frontmatter", frontmatterField: "file-created" },
    });

    expect(result.items.map((i) => i.path)).toEqual(["Notes/r1.md", "Notes/r2.md"]);
    expect(result.remainingAfterCap).toBe(1);
    expect(result.skippedFiltered).toBe(1);
  });
});

describe("DecisionsRunner rule-hash states & includeRuleChanged", () => {
  beforeEach(() => {
    mockTransport.mockReset();
    mockTransport.mockResolvedValue({
      status: 200,
      text: JSON.stringify({
        answers: {
          flag: { type: "noul", noul: 0.9, confidence: 0.9 },
        },
      }),
    });
  });

  const baseConfig: DecisionsConfig = {
    rulesets: {
      demo: {
        glob: "Notes/**/*.md",
        version: 1,
        auto_apply_threshold: 0.8,
        fields: {
          flag: {
            type: "noul",
            instructions: "Check?",
            write_mode: "fill_if_empty",
          },
        },
      },
    },
  };

  it("skips rule_changed notes when includeRuleChanged is false while running unseen and note_changed", async () => {
    const body = "Body";
    const bh = await hashBody(body);
    const rh = await hashRuleset(baseConfig.rulesets.demo, "gemini-decision-2");

    const unseen = makeFile("Notes/unseen.md");
    const upToDate = makeFile("Notes/uptodate.md");
    const noteChanged = makeFile("Notes/notechanged.md");
    const ruleChanged = makeFile("Notes/rulechanged.md");

    const { runner } = makeHarness([
      { file: unseen, content: body },
      {
        file: upToDate,
        content: body,
        frontmatter: { decisions_state: [formatStateStamp("demo", 1, bh, rh)] },
      },
      {
        file: noteChanged,
        content: body,
        frontmatter: { decisions_state: [formatStateStamp("demo", 1, "00000000", rh)] },
      },
      {
        file: ruleChanged,
        content: body,
        frontmatter: { decisions_state: [formatStateStamp("demo", 1, bh, "deadbeef")] },
      },
    ]);

    const resExcluded = await runner.runBulkDryRun({
      config: baseConfig,
      includeRuleChanged: false,
    });
    expect(resExcluded.items.map((i) => i.path).sort()).toEqual([
      "Notes/notechanged.md",
      "Notes/unseen.md",
    ]);
    expect(resExcluded.skippedUpToDate).toBe(1);
    expect(resExcluded.skippedRuleChanged).toBe(1);

    const resIncluded = await runner.runBulkApply({
      config: baseConfig,
      includeRuleChanged: true,
    });
    expect(resIncluded.applied).toBe(3);
    expect(resIncluded.skippedUpToDate).toBe(1);
    expect(resIncluded.skippedRuleChanged).toBe(0);
  });

  it("reports new, up_to_date, note_changed, and rule_changed in getActiveFileRulesetStatusesAsync", async () => {
    const body = "Hello";
    const bh = await hashBody(body);
    const rh = await hashRuleset(baseConfig.rulesets.demo, "gemini-decision-2");

    const fNew = makeFile("Notes/new.md");
    const fOk = makeFile("Notes/ok.md");
    const fNote = makeFile("Notes/note.md");
    const fRule = makeFile("Notes/rule.md");

    const { runner } = makeHarness([
      { file: fNew, content: body },
      {
        file: fOk,
        content: body,
        frontmatter: { decisions_state: [formatStateStamp("demo", 1, bh, rh)] },
      },
      {
        file: fNote,
        content: body,
        frontmatter: { decisions_state: [formatStateStamp("demo", 1, "11111111", rh)] },
      },
      {
        file: fRule,
        content: body,
        frontmatter: { decisions_state: [formatStateStamp("demo", 1, bh, "22222222")] },
      },
    ]);

    expect((await runner.getActiveFileRulesetStatusesAsync(fNew, baseConfig))[0].activeState).toBe("new");
    expect((await runner.getActiveFileRulesetStatusesAsync(fOk, baseConfig))[0].activeState).toBe("up_to_date");
    expect((await runner.getActiveFileRulesetStatusesAsync(fNote, baseConfig))[0].activeState).toBe("note_changed");
    expect((await runner.getActiveFileRulesetStatusesAsync(fRule, baseConfig))[0].activeState).toBe("rule_changed");
  });
});

describe("DecisionsRunner graceful failure & early-stop", () => {
  const fastRetry: DecisionsRetryOptions = {
    maxRetries: 2,
    baseDelayMs: 0,
    maxDelayMs: 0,
    sleep: async () => {},
    random: () => 0,
  };

  const baseConfig: DecisionsConfig = {
    rulesets: {
      demo: {
        glob: "Notes/**/*.md",
        version: 1,
        auto_apply_threshold: 0.8,
        fields: {
          flag: {
            type: "noul",
            instructions: "Check?",
            write_mode: "fill_if_empty",
          },
        },
      },
    },
  };

  const okRes = {
    status: 200,
    text: JSON.stringify({
      answers: { flag: { type: "noul", noul: 0.9, confidence: 0.9 } },
    }),
  };

  beforeEach(() => {
    mockTransport.mockReset();
  });

  it("stops runBulkDryRun immediately on 401/403 auth error and preserves prior notes", async () => {
    const files = [1, 2, 3, 4, 5].map((n) => makeFile(`Notes/${n}.md`));
    const { runner } = makeHarness(files.map((file) => ({ file })), fastRetry);

    mockTransport
      .mockResolvedValueOnce(okRes)
      .mockResolvedValueOnce(okRes)
      .mockResolvedValueOnce({
        status: 403,
        text: JSON.stringify({ error: { message: "API key invalid" } }),
      });

    const result = await runner.runBulkDryRun({ config: baseConfig });

    expect(result.items.map((i) => i.path)).toEqual(["Notes/1.md", "Notes/2.md"]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].path).toBe("Notes/3.md");
    expect(result.stoppedReason?.kind).toBe("auth");
    expect(mockTransport).toHaveBeenCalledTimes(3);
  });

  it("stops runBulkApply immediately on 429 daily quota exhaustion and preserves prior writes", async () => {
    const files = [1, 2, 3, 4, 5].map((n) => makeFile(`Notes/${n}.md`));
    const { runner, writtenFrontmatters } = makeHarness(
      files.map((file) => ({ file })),
      fastRetry
    );

    mockTransport
      .mockResolvedValueOnce(okRes)
      .mockResolvedValueOnce(okRes)
      .mockResolvedValueOnce({
        status: 429,
        text: JSON.stringify({
          error: {
            message: "Quota exhausted",
            details: [
              {
                "@type": "type.googleapis.com/google.rpc.QuotaFailure",
                violations: [{ quotaId: "RequestsPerDayPerProjectPerModel" }],
              },
            ],
          },
        }),
      });

    const summary = await runner.runBulkApply({ config: baseConfig });

    expect(summary.applied).toBe(2);
    expect(summary.stoppedReason?.kind).toBe("quota_exhausted");
    expect(writtenFrontmatters.get("Notes/1.md")?.flag).toBe(true);
    expect(writtenFrontmatters.get("Notes/2.md")?.flag).toBe(true);
    expect(writtenFrontmatters.get("Notes/3.md")?.flag).toBeUndefined();
    expect(mockTransport).toHaveBeenCalledTimes(3);
  });

  it("recovers from transient 429/503 retries with zero errors and emits onRetry", async () => {
    const files = [1, 2].map((n) => makeFile(`Notes/${n}.md`));
    const { runner } = makeHarness(files.map((file) => ({ file })), fastRetry);
    const onRetry = vi.fn();

    mockTransport
      .mockResolvedValueOnce({
        status: 429,
        text: JSON.stringify({ error: { message: "RPM hit" } }),
      })
      .mockResolvedValueOnce(okRes)
      .mockResolvedValueOnce({
        status: 503,
        text: JSON.stringify({ error: { message: "Overloaded" } }),
      })
      .mockResolvedValueOnce(okRes);

    const result = await runner.runBulkDryRun({ config: baseConfig, onRetry });

    expect(result.items).toHaveLength(2);
    expect(result.errors).toHaveLength(0);
    expect(result.stoppedReason).toBeUndefined();
    expect(onRetry).toHaveBeenCalledTimes(2);
    expect(onRetry.mock.calls[0][0].path).toBe("Notes/1.md");
    expect(onRetry.mock.calls[1][0].path).toBe("Notes/2.md");
  });

  it("trips circuit breaker after 2 consecutive retry-exhausted transient failures", async () => {
    const files = [1, 2, 3, 4, 5].map((n) => makeFile(`Notes/${n}.md`));
    const { runner } = makeHarness(files.map((file) => ({ file })), fastRetry);

    // Note 1 succeeds; notes 2 and 3 exhaust all 3 attempts each (503) -> stops before 4 and 5
    mockTransport.mockResolvedValueOnce(okRes).mockResolvedValue({
      status: 503,
      text: JSON.stringify({ error: { message: "Down" } }),
    });

    const result = await runner.runBulkDryRun({ config: baseConfig });

    expect(result.items.map((i) => i.path)).toEqual(["Notes/1.md"]);
    expect(result.errors).toHaveLength(2);
    expect(result.stoppedReason?.kind).toBe("transient");
    expect(mockTransport).toHaveBeenCalledTimes(1 + 3 + 3);
  });

  it("resets consecutive failure counter on an intervening success", async () => {
    const files = [1, 2, 3, 4].map((n) => makeFile(`Notes/${n}.md`));
    const { runner } = makeHarness(files.map((file) => ({ file })), fastRetry);
    const err503 = {
      status: 503,
      text: JSON.stringify({ error: { message: "Blip" } }),
    };

    mockTransport
      .mockResolvedValueOnce(err503)
      .mockResolvedValueOnce(err503)
      .mockResolvedValueOnce(err503)
      .mockResolvedValueOnce(okRes) // resets counter
      .mockResolvedValueOnce(err503)
      .mockResolvedValueOnce(err503)
      .mockResolvedValueOnce(err503)
      .mockResolvedValueOnce(okRes);

    const result = await runner.runBulkDryRun({ config: baseConfig });

    expect(result.items.map((i) => i.path)).toEqual(["Notes/2.md", "Notes/4.md"]);
    expect(result.errors).toHaveLength(2);
    expect(result.stoppedReason).toBeUndefined();
  });

  it("continues remaining notes after a single 400 invalid_request error", async () => {
    const files = [1, 2, 3].map((n) => makeFile(`Notes/${n}.md`));
    const { runner } = makeHarness(files.map((file) => ({ file })), fastRetry);

    mockTransport
      .mockResolvedValueOnce(okRes)
      .mockResolvedValueOnce({
        status: 400,
        text: JSON.stringify({ error: { message: "Input too large" } }),
      })
      .mockResolvedValueOnce(okRes);

    const summary = await runner.runBulkApply({ config: baseConfig });

    expect(summary.applied).toBe(2);
    expect(summary.errors).toHaveLength(1);
    expect(summary.errors[0].path).toBe("Notes/2.md");
    expect(summary.stoppedReason).toBeUndefined();
  });

  it("treats abort during retry backoff as cancelled with zero bogus file errors", async () => {
    const files = [1, 2].map((n) => makeFile(`Notes/${n}.md`));
    const controller = new AbortController();
    const { runner } = makeHarness(files.map((file) => ({ file })), {
      maxRetries: 3,
      baseDelayMs: 5000,
      maxDelayMs: 5000,
      random: () => 0,
    });

    mockTransport.mockResolvedValueOnce({
      status: 429,
      text: JSON.stringify({ error: { message: "RPM" } }),
    });

    const result = await runner.runBulkDryRun({
      config: baseConfig,
      signal: controller.signal,
      onRetry: () => {
        setTimeout(() => controller.abort(), 10);
      },
    });

    expect(result.cancelled).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.stoppedReason).toBeUndefined();
  });
});

describe("resolveBulkExecutionConfig & parallel bulk runs", () => {
  const fastRetry: DecisionsRetryOptions = {
    maxRetries: 2,
    baseDelayMs: 0,
    maxDelayMs: 0,
    sleep: async () => {},
    random: () => 0,
  };

  const baseConfig: DecisionsConfig = {
    rulesets: {
      demo: {
        glob: "Notes/**/*.md",
        version: 1,
        auto_apply_threshold: 0.8,
        fields: {
          flag: {
            type: "noul",
            instructions: "Check?",
            write_mode: "fill_if_empty",
          },
        },
      },
    },
  };

  const okRes = {
    status: 200,
    text: JSON.stringify({
      answers: { flag: { type: "noul", noul: 0.9, confidence: 0.9 } },
    }),
  };

  beforeEach(() => {
    mockTransport.mockReset();
  });

  it("resolves Tier 1, Free, and Custom presets with 10-note parallel threshold", () => {
    expect(BULK_PARALLEL_THRESHOLD).toBe(10);

    expect(
      resolveBulkExecutionConfig(9, {
        bulkSpeedPreset: "tier1",
        customBulkConcurrency: 24,
        customBulkPacing: "tier1",
      })
    ).toEqual({
      maxConcurrency: 1,
      pacing: {
        label: "Tier 1",
        maxRequestsPerMinute: 3600,
        maxTokensPerMinute: 2_400_000,
      },
    });

    expect(
      resolveBulkExecutionConfig(10, {
        bulkSpeedPreset: "tier1",
        customBulkConcurrency: 24,
        customBulkPacing: "tier1",
      })
    ).toEqual({
      maxConcurrency: 24,
      pacing: {
        label: "Tier 1",
        maxRequestsPerMinute: 3600,
        maxTokensPerMinute: 2_400_000,
      },
    });

    expect(
      resolveBulkExecutionConfig(9, {
        bulkSpeedPreset: "free",
        customBulkConcurrency: 24,
        customBulkPacing: "tier1",
      }).maxConcurrency
    ).toBe(1);

    expect(
      resolveBulkExecutionConfig(10, {
        bulkSpeedPreset: "free",
        customBulkConcurrency: 24,
        customBulkPacing: "tier1",
      })
    ).toEqual({
      maxConcurrency: 4,
      pacing: {
        label: "Free",
        maxRequestsPerMinute: 160,
        maxTokensPerMinute: 40_000,
      },
    });

    expect(
      resolveBulkExecutionConfig(1, {
        bulkSpeedPreset: "custom",
        customBulkConcurrency: 48,
        customBulkPacing: "off",
      })
    ).toEqual({
      maxConcurrency: 48,
      pacing: null,
    });

    expect(
      resolveBulkExecutionConfig(500, {
        bulkSpeedPreset: "custom",
        customBulkConcurrency: 1,
        customBulkPacing: "free",
      })
    ).toEqual({
      maxConcurrency: 1,
      pacing: {
        label: "Free",
        maxRequestsPerMinute: 160,
        maxTokensPerMinute: 40_000,
      },
    });
  });

  it("switches from sequential to 4 parallel workers when pending notes reach threshold", async () => {
    const nineFiles = Array.from({ length: 9 }, (_, i) => makeFile(`Notes/s${i + 1}.md`));

    let activeSeq = 0;
    let maxSeq = 0;
    mockTransport.mockImplementation(async () => {
      activeSeq += 1;
      maxSeq = Math.max(maxSeq, activeSeq);
      await new Promise((r) => setTimeout(r, 5));
      activeSeq -= 1;
      return okRes;
    });

    const seqHarness = makeHarness(
      nineFiles.map((file) => ({ file })),
      fastRetry,
      { bulkSpeedPreset: "free" }
    );
    await seqHarness.runner.runBulkDryRun({ config: baseConfig });
    expect(maxSeq).toBe(1);

    const tenFiles = Array.from({ length: 10 }, (_, i) => makeFile(`Notes/p${i + 1}.md`));
    let activePar = 0;
    let maxPar = 0;
    mockTransport.mockImplementation(async () => {
      activePar += 1;
      maxPar = Math.max(maxPar, activePar);
      await new Promise((r) => setTimeout(r, 15));
      activePar -= 1;
      return okRes;
    });

    const parHarness = makeHarness(
      tenFiles.map((file) => ({ file })),
      fastRetry,
      { bulkSpeedPreset: "free" }
    );
    await parHarness.runner.runBulkDryRun({ config: baseConfig });
    expect(maxPar).toBe(4);
  });

  it("preserves deterministic input order in parallel runBulkDryRun under reversed latency", async () => {
    const files = [1, 2, 3, 4, 5, 6].map((n) => makeFile(`Notes/${n}.md`, 1000, ));
    const harness = makeHarness(
      files.map((file, idx) => ({ file, content: `body-${idx + 1}` })),
      fastRetry,
      { bulkSpeedPreset: "custom", customBulkConcurrency: 4, customBulkPacing: "off" }
    );

    mockTransport.mockImplementation(async (req: { body: string }) => {
      const payload = JSON.parse(req.body) as { input: string };
      const num = Number(payload.input.replace("body-", ""));
      await new Promise((r) => setTimeout(r, (7 - num) * 5));
      return okRes;
    });

    const result = await harness.runner.runBulkDryRun({ config: baseConfig });
    expect(result.items.map((i) => i.path)).toEqual(files.map((f) => f.path));
  });

  it("steps down concurrency on 429 in parallel runBulkDryRun and finishes cleanly", async () => {
    const files = [1, 2, 3, 4, 5, 6].map((n) => makeFile(`Notes/${n}.md`));
    const seenConcurrency: number[] = [];
    let nowMs = 0;
    const harness = makeHarness(
      files.map((file) => ({ file })),
      fastRetry,
      { bulkSpeedPreset: "custom", customBulkConcurrency: 4, customBulkPacing: "off" },
      {
        now: () => nowMs,
        sleep: async (ms) => {
          nowMs += ms;
        },
      }
    );

    let first = true;
    mockTransport.mockImplementation(async () => {
      if (first) {
        first = false;
        return {
          status: 429,
          text: JSON.stringify({ error: { message: "RPM hit" } }),
          headers: { "retry-after": "1" },
        };
      }
      await new Promise((r) => setTimeout(r, 5));
      return okRes;
    });

    const result = await harness.runner.runBulkDryRun({
      config: baseConfig,
      onProgress: (p) => {
        if (p.activeConcurrency !== undefined) {
          seenConcurrency.push(p.activeConcurrency);
        }
      },
    });

    expect(result.items).toHaveLength(6);
    expect(result.errors).toHaveLength(0);
    expect(seenConcurrency).toContain(4);
    expect(seenConcurrency).toContain(2);
  });

  it("stops parallel workers immediately on fatal auth error", async () => {
    const files = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => makeFile(`Notes/${n}.md`));
    const harness = makeHarness(
      files.map((file) => ({ file })),
      fastRetry,
      { bulkSpeedPreset: "custom", customBulkConcurrency: 2, customBulkPacing: "off" }
    );

    mockTransport.mockImplementation(async () => ({
      status: 403,
      text: JSON.stringify({ error: { message: "Invalid key" } }),
    }));

    const result = await harness.runner.runBulkDryRun({ config: baseConfig });
    expect(result.stoppedReason?.kind).toBe("auth");
    // Only the initial concurrent wave runs; remaining notes are never dispatched
    expect(mockTransport.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it("runs API evaluations concurrently in runBulkApply while serializing frontmatter writes", async () => {
    const files = [1, 2, 3, 4, 5, 6].map((n) => makeFile(`Notes/${n}.md`));
    const harness = makeHarness(
      files.map((file) => ({ file })),
      fastRetry,
      { bulkSpeedPreset: "custom", customBulkConcurrency: 4, customBulkPacing: "off" }
    );

    let activeApi = 0;
    let maxApi = 0;
    mockTransport.mockImplementation(async () => {
      activeApi += 1;
      maxApi = Math.max(maxApi, activeApi);
      await new Promise((r) => setTimeout(r, 15));
      activeApi -= 1;
      return okRes;
    });

    let activeWrites = 0;
    let maxWrites = 0;
    harness.processFrontMatter.mockImplementation(
      async (file: TFile, fn: (fm: Record<string, unknown>) => void) => {
        activeWrites += 1;
        maxWrites = Math.max(maxWrites, activeWrites);
        await new Promise((r) => setTimeout(r, 10));
        const fm = harness.writtenFrontmatters.get(file.path) ?? {};
        fn(fm);
        harness.writtenFrontmatters.set(file.path, fm);
        activeWrites -= 1;
      }
    );

    const summary = await harness.runner.runBulkApply({ config: baseConfig });
    expect(summary.applied).toBe(6);
    expect(maxApi).toBeGreaterThan(1);
    expect(maxWrites).toBe(1);
  });

  it("resumes cleanly after quota_exhausted stop-early without re-calling API for saved notes", async () => {
    const files = [1, 2, 3, 4, 5].map((n) => makeFile(`Notes/${n}.md`));
    const harness = makeHarness(
      files.map((file) => ({ file })),
      fastRetry,
      { bulkSpeedPreset: "custom", customBulkConcurrency: 1, customBulkPacing: "off" }
    );

    mockTransport
      .mockResolvedValueOnce(okRes)
      .mockResolvedValueOnce(okRes)
      .mockResolvedValueOnce({
        status: 429,
        text: JSON.stringify({
          error: {
            message: "Daily quota exhausted",
            details: [
              {
                "@type": "type.googleapis.com/google.rpc.QuotaFailure",
                violations: [{ quotaId: "RequestsPerDayPerProjectPerModel" }],
              },
            ],
          },
        }),
      });

    const firstRun = await harness.runner.runBulkApply({ config: baseConfig });
    expect(firstRun.applied).toBe(2);
    expect(firstRun.stoppedReason?.kind).toBe("quota_exhausted");
    expect(firstRun.remainingUnprocessed).toBe(2);
    expect(mockTransport).toHaveBeenCalledTimes(3);
    expect(Array.isArray(harness.writtenFrontmatters.get("Notes/1.md")?.decisions_state)).toBe(true);
    expect(Array.isArray(harness.writtenFrontmatters.get("Notes/2.md")?.decisions_state)).toBe(true);
    expect(harness.writtenFrontmatters.get("Notes/3.md")?.decisions_state).toBeUndefined();

    // Second run skips Notes/1.md and Notes/2.md via decisions_state and calls API only 3 times
    mockTransport.mockReset();
    mockTransport.mockResolvedValue(okRes);

    const secondRun = await harness.runner.runBulkApply({ config: baseConfig });
    expect(secondRun.applied).toBe(3);
    expect(secondRun.skippedUpToDate).toBe(2);
    expect(secondRun.stoppedReason).toBeUndefined();
    expect(mockTransport).toHaveBeenCalledTimes(3);
  });

  it("threads per-field and ruleset triage mode overrides through runBulkApply", async () => {
    const file = makeFile("Notes/mixed.md");
    const harness = makeHarness([{ file }], fastRetry, {
      bulkSpeedPreset: "custom",
      customBulkConcurrency: 1,
      customBulkPacing: "off",
    });
    const mixedConfig: DecisionsConfig = {
      rulesets: {
        demo: {
          glob: "Notes/**/*.md",
          version: 1,
          auto_apply_threshold: 0.85,
          triage_mode: "skip_flags",
          fields: {
            mood: {
              type: "choice",
              instructions: "Mood?",
              criteria: { calm: "Calm", stressed: "Stressed" },
            },
            status: {
              type: "choice",
              instructions: "Status?",
              criteria: { todo: "Todo", done: "Done" },
            },
            category: {
              type: "choice",
              instructions: "Category?",
              criteria: { work: "Work", home: "Home" },
            },
          },
        },
      },
    };

    mockTransport.mockResolvedValue({
      status: 200,
      text: JSON.stringify({
        answers: {
          mood: { type: "choice", choice: "calm", probabilities: { calm: 0.7, stressed: 0.3 }, confidence: 0.7 },
          status: { type: "choice", choice: "todo", probabilities: { todo: 0.72, done: 0.28 }, confidence: 0.72 },
          category: { type: "choice", choice: "work", probabilities: { work: 0.75, home: 0.25 }, confidence: 0.75 },
        },
      }),
    });

    const summary = await harness.runner.runBulkApply({
      config: mixedConfig,
      triageMode: "skip_flags",
      fieldTriageModeOverrides: new Map([
        ["demo::mood", "apply_best_guess"],
        ["demo::status", "write_flags"],
      ]),
    });

    expect(summary.applied).toBe(1);
    const fm = harness.writtenFrontmatters.get("Notes/mixed.md");
    expect(fm?.mood).toBe("calm");
    expect(fm?.status).toBeUndefined();
    expect(fm?.category).toBeUndefined();
    expect(fm?.needs_triage).toBe(true);
    expect(fm?.triage_suggestions).toEqual([
      expect.stringContaining("status:"),
    ]);
  });
});
