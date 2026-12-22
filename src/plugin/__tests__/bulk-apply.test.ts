import { beforeEach, describe, expect, it, vi } from "vitest";
import { TFile, type App } from "obsidian";
import { formatStateStamp, hashBody, hashRuleset } from "../../core/state";
import type { DecisionsConfig } from "../../core/types";
import { DecisionsRunner } from "../runner";
import {
  createStarterRuleset,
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
  files: Array<{ file: TFile; frontmatter?: Record<string, unknown>; content?: string }>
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
    debugMode: false,
  };

  const runner = new DecisionsRunner(app, () => settings);
  return { runner, app, cachedRead, processFrontMatter, writtenFrontmatters };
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
