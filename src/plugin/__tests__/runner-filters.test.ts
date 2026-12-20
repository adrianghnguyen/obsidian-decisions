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
    debugMode: false,
  };

  const runner = new DecisionsRunner(app, () => settings);
  return { runner, app, cachedRead };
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
});
