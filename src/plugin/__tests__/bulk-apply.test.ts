import { beforeEach, describe, expect, it, vi } from "vitest";
import { TFile, type App } from "obsidian";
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
