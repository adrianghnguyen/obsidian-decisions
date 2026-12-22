import { describe, expect, it } from "vitest";
import {
  buildPresetRuleset,
  filterClauseToRows,
  hasSemanticRulesetChange,
  parseGlobToTarget,
  RESERVED_RULESET_IDS,
  rowsToFilterClause,
  serializeTargetToGlob,
  STARTER_PRESET_IDS,
  validateBuilderConfig,
  validateRulesetId,
  type FilterRow,
} from "../ruleset-builder-helpers";
import { parseRulesetYaml } from "../ruleset-schema";
import type { DecisionsConfig, FilterClause, RulesetConfig } from "../types";

describe("Glob <-> Folder bijection", () => {
  const folderCases: Array<[string, { mode: "folder"; folder: string; includeSubfolders: boolean }]> = [
    ["*.md", { mode: "folder", folder: "", includeSubfolders: false }],
    ["**/*.md", { mode: "folder", folder: "", includeSubfolders: true }],
    ["Inbox/*.md", { mode: "folder", folder: "Inbox", includeSubfolders: false }],
    [
      "Private/daily_notes/*.md",
      { mode: "folder", folder: "Private/daily_notes", includeSubfolders: false },
    ],
    [
      "Meetings/**/*.md",
      { mode: "folder", folder: "Meetings", includeSubfolders: true },
    ],
    [
      "a/b/c/**/*.md",
      { mode: "folder", folder: "a/b/c", includeSubfolders: true },
    ],
    [
      "Daily Notes/*.md",
      { mode: "folder", folder: "Daily Notes", includeSubfolders: false },
    ],
  ];

  it.each(folderCases)("maps %s <-> %o losslessly", (glob, expected) => {
    const parsed = parseGlobToTarget(glob);
    expect(parsed).toEqual(expected);
    expect(serializeTargetToGlob(parsed)).toBe(glob);
  });

  const customCases = [
    "Notes/2026-*.md",
    "{Notes,Inbox}/**/*.md",
    "Logs/2026-12-??.md",
    "Notes/**",
    "Notes/exact.md",
    "**/Templates/**",
    "./Notes/*.md",
    "Notes/*.{md,canvas}",
    "/Leading/Slash/*.md",
    "Notes//Double/*.md",
    "Notes\\Backslash/*.md",
    "Notes/./Sub/*.md",
    "Notes/../Other/*.md",
  ];

  it.each(customCases)("preserves custom glob %s verbatim without mutation", (glob) => {
    const parsed = parseGlobToTarget(glob);
    expect(parsed).toEqual({ mode: "custom", pattern: glob });
    expect(serializeTargetToGlob(parsed)).toBe(glob);
  });
});

describe("FilterClause <-> FilterRow[] bijection", () => {
  it("round-trips all 17 operators losslessly", () => {
    const clause: FilterClause = {
      status: { eq: "draft", not_eq: "archived" },
      kind: { in: ["note", "guide"], not_in: ["stub", "temp"] },
      tags: {
        contains: "#work",
        contains_any: ["#a", "#b"],
        not_contains: "#private",
        not_contains_any: ["#x", "#y"],
      },
      summary: { exists: true },
      legacy: { exists: false },
      "file-created": {
        after: "2026-01-01",
        on_or_after: "2026-01-02",
        before: "2026-12-31",
        on_or_before: "2026-12-30",
      },
      mood: { gt: 1, gte: 2, lt: 5, lte: 4 },
    };

    const rows = filterClauseToRows(clause);
    expect(rows.find((r) => r.field === "summary")?.uiOp).toBe("exists_true");
    expect(rows.find((r) => r.field === "legacy")?.uiOp).toBe("exists_false");

    const rebuilt = rowsToFilterClause(rows);
    expect(rebuilt.errors).toEqual([]);
    expect(rebuilt.clause).toEqual(clause);
  });

  it("preserves scalar JS types (string vs number vs boolean) in eq/not_eq/in/not_in", () => {
    const clause: FilterClause = {
      strNum: { eq: "10" },
      realNum: { eq: 10 },
      strBool: { not_eq: "true" },
      realBool: { not_eq: true },
      mixedIn: { in: ["1", 1, true, "true"] },
      mixedNotIn: { not_in: [0, "0", false, "false"] },
    };

    const rows = filterClauseToRows(clause);
    const rebuilt = rowsToFilterClause(rows);
    expect(rebuilt.errors).toEqual([]);
    expect(rebuilt.clause).toEqual(clause);
    expect(typeof rebuilt.clause?.strNum.eq).toBe("string");
    expect(typeof rebuilt.clause?.realNum.eq).toBe("number");
    expect(typeof rebuilt.clause?.strBool.not_eq).toBe("string");
    expect(typeof rebuilt.clause?.realBool.not_eq).toBe("boolean");
  });

  it("returns undefined for empty rows", () => {
    const res = rowsToFilterClause([]);
    expect(res.errors).toEqual([]);
    expect(res.clause).toBeUndefined();
  });

  it("rejects duplicate (field, op) pairs in the same clause", () => {
    const rows: FilterRow[] = [
      { id: "1", field: "status", uiOp: "eq", value: "draft" },
      { id: "2", field: "status", uiOp: "eq", value: "review" },
    ];
    const res = rowsToFilterClause(rows);
    expect(res.errors.length).toBeGreaterThan(0);
    expect(res.errors[0]).toContain("status");
    expect(res.errors[0]).toContain("eq");
  });

  it("rejects contradictory ranges and accepts valid inclusive point ranges", () => {
    const validPoint: FilterRow[] = [
      { id: "1", field: "file-created", uiOp: "on_or_after", value: "2026-05-01" },
      { id: "2", field: "file-created", uiOp: "on_or_before", value: "2026-05-01" },
      { id: "3", field: "mood", uiOp: "gte", value: 3 },
      { id: "4", field: "mood", uiOp: "lte", value: 3 },
    ];
    expect(rowsToFilterClause(validPoint).errors).toEqual([]);

    const badDate: FilterRow[] = [
      { id: "1", field: "file-created", uiOp: "after", value: "2026-05-01" },
      { id: "2", field: "file-created", uiOp: "on_or_before", value: "2026-05-01" },
    ];
    expect(rowsToFilterClause(badDate).errors.some((e) => e.includes("date range"))).toBe(true);

    const badNum: FilterRow[] = [
      { id: "1", field: "mood", uiOp: "gt", value: 5 },
      { id: "2", field: "mood", uiOp: "lte", value: 5 },
    ];
    expect(rowsToFilterClause(badNum).errors.some((e) => e.includes("numeric range"))).toBe(true);
  });
});

describe("hasSemanticRulesetChange", () => {
  const baseRuleset = (): RulesetConfig => ({
    glob: "Daily/*.md",
    version: 1,
    track_body_hash: true,
    auto_apply_threshold: 0.85,
    fields: {
      theme: {
        type: "choice",
        write_mode: "fill_if_empty",
        instructions: "Pick the main theme.",
        criteria: { work: "Job", personal: "Life" },
      },
      mood: {
        type: "score",
        write_mode: "fill_if_empty",
        instructions: "Rate mood.",
        criteria: ["1 - Low", "2 - High"],
      },
      blocker: {
        type: "noul",
        write_mode: "update",
        instructions: "Any blocker?",
      },
    },
    tag_rules: {
      threshold: 0.8,
      write_mode: "append_tags",
      candidates: { "#idea": "New idea" },
    },
  });

  it("returns false for operational, routing, whitespace, empty noul criteria, or already-bumped version", () => {
    const before = baseRuleset();
    const operational = baseRuleset();
    operational.glob = "Journal/**/*.md";
    operational.exclude = ["Journal/Archive/**"];
    operational.where = { status: { eq: "final" } };
    operational.exclude_where = { draft: { eq: true } };
    operational.track_body_hash = false;
    operational.auto_apply_threshold = 0.7;
    operational.triage_mode = "skip_flags";
    operational.fields.theme.write_mode = "update";
    operational.fields.theme.threshold = 0.9;
    operational.fields.blocker = {
      ...operational.fields.blocker,
      type: "noul",
      flag_above: 0.15,
      instructions: "  Any blocker?  ",
      criteria: {},
    };
    operational.tag_rules!.threshold = 0.9;
    expect(hasSemanticRulesetChange(before, operational)).toBe(false);

    const bumped = baseRuleset();
    bumped.version = 2;
    bumped.fields.theme.instructions = "Completely different prompt.";
    expect(hasSemanticRulesetChange(before, bumped)).toBe(false);
  });

  it("returns true for rubric, field, type, instructions, and tag candidate changes", () => {
    const cases: Array<(rs: RulesetConfig) => void> = [
      (rs) => {
        rs.fields.extra = { type: "noul", instructions: "New?" };
      },
      (rs) => {
        delete rs.fields.blocker;
      },
      (rs) => {
        rs.fields.main_theme = rs.fields.theme;
        delete rs.fields.theme;
      },
      (rs) => {
        rs.fields.blocker = {
          type: "choice",
          instructions: "Any blocker?",
          criteria: { yes: "Yes", no: "No" },
        };
      },
      (rs) => {
        rs.fields.theme.instructions = "Pick the dominant theme.";
      },
      (rs) => {
        if (rs.fields.blocker.type === "noul") {
          rs.fields.blocker.criteria = { true_description: "Has stuck task" };
        }
      },
      (rs) => {
        if (rs.fields.theme.type === "choice") {
          rs.fields.theme.criteria.health = "Health";
        }
      },
      (rs) => {
        if (rs.fields.theme.type === "choice") {
          rs.fields.theme.criteria.work = "Career and meetings";
        }
      },
      (rs) => {
        if (rs.fields.mood.type === "score") {
          rs.fields.mood.criteria = ["2 - High", "1 - Low"];
        }
      },
      (rs) => {
        delete rs.tag_rules;
      },
      (rs) => {
        rs.tag_rules!.candidates["#decision"] = "Records a decision";
      },
      (rs) => {
        rs.tag_rules!.candidates["#idea"] = "Updated desc";
      },
    ];

    for (const mutate of cases) {
      const before = baseRuleset();
      const after = baseRuleset();
      mutate(after);
      expect(hasSemanticRulesetChange(before, after)).toBe(true);
    }
  });
});

describe("Reserved IDs, presets, and friendly validation", () => {
  it("flags reserved global keys and decisions_state collision characters", () => {
    for (const reserved of RESERVED_RULESET_IDS) {
      const err = validateRulesetId(reserved);
      expect(err).not.toBeNull();
    }
    expect(validateRulesetId("daily@v2")).not.toBeNull();
    expect(validateRulesetId("daily:notes")).not.toBeNull();
    expect(validateRulesetId("daily-notes")).toBeNull();
  });

  it("produces valid starter presets matching schema", () => {
    for (const presetId of STARTER_PRESET_IDS) {
      const preset = buildPresetRuleset(presetId);
      const yaml = JSON.stringify({ rulesets: { [preset.id]: preset.config } });
      const parsed = parseRulesetYaml(yaml);
      expect(parsed.errors).toEqual([]);
      expect(parsed.config?.rulesets[preset.id]).toBeDefined();
    }
  });

  it("returns plain-English validation issues with click-to-jump targets", () => {
    const config: DecisionsConfig = {
      model: "gemini-decision-2",
      rulesets: {
        "daily-notes": {
          glob: "",
          version: 1,
          fields: {
            mood: {
              type: "score",
              instructions: "",
              criteria: ["1 - Low"],
            },
          },
        },
      },
    };
    const issues = validateBuilderConfig(config, { "daily-notes": "Daily Notes" });
    expect(issues.some((i) => i.tab === "notes" && i.rulesetId === "daily-notes")).toBe(true);
    expect(
      issues.some((i) => i.tab === "props" && i.fieldKey === "mood" && i.message.includes("look for"))
    ).toBe(true);
    expect(
      issues.some((i) => i.tab === "props" && i.fieldKey === "mood" && i.message.includes("2 levels"))
    ).toBe(true);
  });
});
