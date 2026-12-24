import { describe, expect, it } from "vitest";
import {
  evaluateRulesetEligibility,
  evaluateRulesetEligibilityDetailed,
  extractFilenameDateUtc,
  matchesBulkTimeRange,
  parseCalendarDateUtc,
  resolveNoteDateUtc,
} from "../filter";
import type { DecisionsConfig, RulesetConfig } from "../types";

function makeRuleset(overrides: Partial<RulesetConfig> = {}): RulesetConfig {
  return {
    glob: "Notes/**/*.md",
    version: 1,
    fields: {
      flag: {
        type: "noul",
        instructions: "Test?",
      },
    },
    ...overrides,
  };
}

describe("evaluateRulesetEligibility", () => {
  describe("negative options (exclusions & negation)", () => {
    it("excludes paths matching ruleset exclude globs", () => {
      const ruleset = makeRuleset({ exclude: ["Notes/Books/**"] });
      const res = evaluateRulesetEligibility({
        filePath: "Notes/Books/Foo.md",
        frontmatter: {},
        ruleset,
      });
      expect(res.eligible).toBe(false);
      if (!res.eligible) {
        expect(res.reason).toBe("excluded_path");
      }
    });

    it("excludes paths matching any of multiple exclude globs", () => {
      const ruleset = makeRuleset({
        glob: "**/*.md",
        exclude: ["**/Templates/**", "Private/**"],
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/Templates/T.md",
          frontmatter: {},
          ruleset,
        }).eligible
      ).toBe(false);
      expect(
        evaluateRulesetEligibility({
          filePath: "Private/secret.md",
          frontmatter: {},
          ruleset,
        }).eligible
      ).toBe(false);
    });

    it("unions global and per-ruleset exclude globs", () => {
      const globalConfig: Pick<DecisionsConfig, "exclude" | "where" | "exclude_where"> = {
        exclude: ["Storage/**"],
      };
      const ruleset = makeRuleset({
        glob: "**/*.md",
        exclude: ["Notes/Archive/**"],
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Storage/old.md",
          frontmatter: {},
          ruleset,
          globalConfig,
        }).eligible
      ).toBe(false);
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/Archive/x.md",
          frontmatter: {},
          ruleset,
          globalConfig,
        }).eligible
      ).toBe(false);
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/Active/keep.md",
          frontmatter: {},
          ruleset,
          globalConfig,
        }).eligible
      ).toBe(true);
    });

    it("treats exclude_where as OR across fields", () => {
      const ruleset = makeRuleset({
        exclude_where: {
          status: { in: ["done", "dropped"] },
          tags: { contains: "admin/private" },
        },
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/a.md",
          frontmatter: { status: "done", tags: ["public"] },
          ruleset,
        }).eligible
      ).toBe(false);
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/b.md",
          frontmatter: { status: "todo", tags: ["admin/private"] },
          ruleset,
        }).eligible
      ).toBe(false);
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/c.md",
          frontmatter: { status: "todo", tags: ["notes"] },
          ruleset,
        }).eligible
      ).toBe(true);
    });

    it("supports not_eq and not_in in where", () => {
      const ruleset = makeRuleset({
        where: {
          kind: { not_eq: "template" },
          status: { not_in: ["done", "dropped"] },
        },
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/a.md",
          frontmatter: { kind: "template", status: "todo" },
          ruleset,
        }).eligible
      ).toBe(false);
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/b.md",
          frontmatter: { kind: "concept", status: "done" },
          ruleset,
        }).eligible
      ).toBe(false);
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/c.md",
          frontmatter: { kind: "concept", status: "todo" },
          ruleset,
        }).eligible
      ).toBe(true);
    });

    it("supports not_contains and not_contains_any on wikilinks and tags", () => {
      const ruleset = makeRuleset({
        where: {
          categories: { not_contains: "Books" },
          tags: { not_contains_any: ["admin/private", "archive"] },
        },
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/a.md",
          frontmatter: { categories: ["[[Books|Books]]"], tags: [] },
          ruleset,
        }).eligible
      ).toBe(false);
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/b.md",
          frontmatter: { categories: [], tags: ["#Archive"] },
          ruleset,
        }).eligible
      ).toBe(false);
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/c.md",
          frontmatter: { categories: ["[[Projects|Projects]]"], tags: ["notes"] },
          ruleset,
        }).eligible
      ).toBe(true);
    });

    it("supports exists: false accurately", () => {
      const ruleset = makeRuleset({
        where: {
          reviewed: { exists: false },
        },
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/a.md",
          frontmatter: { reviewed: "2026-01-01" },
          ruleset,
        }).eligible
      ).toBe(false);
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/b.md",
          frontmatter: {},
          ruleset,
        }).eligible
      ).toBe(true);
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/c.md",
          frontmatter: { reviewed: null },
          ruleset,
        }).eligible
      ).toBe(true);
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/d.md",
          frontmatter: { reviewed: "   " },
          ruleset,
        }).eligible
      ).toBe(true);
    });

    it("evaluates global where AND ruleset where even on the same field", () => {
      const globalConfig = {
        where: {
          "file-created": { on_or_after: "2025-01-01" },
        },
      };
      const ruleset = makeRuleset({
        where: {
          "file-created": { on_or_before: "2026-06-01" },
        },
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/too-old.md",
          frontmatter: { "file-created": "2024-12-31" },
          ruleset,
          globalConfig,
        }).eligible
      ).toBe(false);
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/too-new.md",
          frontmatter: { "file-created": "2026-06-02" },
          ruleset,
          globalConfig,
        }).eligible
      ).toBe(false);
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/in-window.md",
          frontmatter: { "file-created": "2026-01-15" },
          ruleset,
          globalConfig,
        }).eligible
      ).toBe(true);
    });

    it("enforces global exclude_where alongside ruleset exclude_where", () => {
      const globalConfig = {
        exclude_where: {
          tags: { contains: "admin/private" },
        },
      };
      const ruleset = makeRuleset({
        exclude_where: {
          status: { eq: "dropped" },
        },
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/priv.md",
          frontmatter: { tags: ["admin/private"], status: "todo" },
          ruleset,
          globalConfig,
        }).eligible
      ).toBe(false);
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/drop.md",
          frontmatter: { tags: [], status: "dropped" },
          ruleset,
          globalConfig,
        }).eligible
      ).toBe(false);
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/ok.md",
          frontmatter: { tags: [], status: "todo" },
          ruleset,
          globalConfig,
        }).eligible
      ).toBe(true);
    });

    it("isolates exclusions per ruleset", () => {
      const rulesetA = makeRuleset({
        where: { "file-created": { on_or_after: "2026-01-01" } },
      });
      const rulesetB = makeRuleset();
      const fm = { "file-created": "2025-06-01" };
      expect(
        evaluateRulesetEligibility({ filePath: "Notes/a.md", frontmatter: fm, ruleset: rulesetA })
          .eligible
      ).toBe(false);
      expect(
        evaluateRulesetEligibility({ filePath: "Notes/a.md", frontmatter: fm, ruleset: rulesetB })
          .eligible
      ).toBe(true);
    });
  });

  describe("false positives (must NOT match)", () => {
    it("does not treat exclude glob as a substring prefix", () => {
      const ruleset = makeRuleset({ exclude: ["Notes/Book/**"] });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/Books/x.md",
          frontmatter: {},
          ruleset,
        }).eligible
      ).toBe(true);
    });

    it("does not match partial tag prefixes", () => {
      const ruleset = makeRuleset({
        exclude_where: { tags: { contains: "work" } },
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/a.md",
          frontmatter: { tags: ["workout", "network"] },
          ruleset,
        }).eligible
      ).toBe(true);
    });

    it("does not match partial wikilink targets", () => {
      const ruleset = makeRuleset({
        where: { categories: { contains: "Book" } },
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/a.md",
          frontmatter: { categories: ["[[Books|Books]]"] },
          ruleset,
        }).eligible
      ).toBe(false);
    });

    it("does not match substring in eq", () => {
      const ruleset = makeRuleset({
        where: { status: { eq: "do" } },
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/a.md",
          frontmatter: { status: "done" },
          ruleset,
        }).eligible
      ).toBe(false);
    });

    it("enforces strict after and before date boundaries", () => {
      const afterRule = makeRuleset({
        where: { "file-created": { after: "2026-01-01" } },
      });
      const beforeRule = makeRuleset({
        where: { "file-created": { before: "2026-01-01" } },
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/a.md",
          frontmatter: { "file-created": "2026-01-01" },
          ruleset: afterRule,
        }).eligible
      ).toBe(false);
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/a.md",
          frontmatter: { "file-created": "2026-01-01" },
          ruleset: beforeRule,
        }).eligible
      ).toBe(false);
    });

    it("rejects malformed or impossible date strings instead of lexicographical compare", () => {
      const ruleset = makeRuleset({
        where: { "file-created": { on_or_after: "2026-01-01" } },
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/a.md",
          frontmatter: { "file-created": "not-a-date" },
          ruleset,
        }).eligible
      ).toBe(false);
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/b.md",
          frontmatter: { "file-created": "2026-13-45" },
          ruleset,
        }).eligible
      ).toBe(false);
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/c.md",
          frontmatter: { "file-created": "2026-02-30" },
          ruleset,
        }).eligible
      ).toBe(false);
    });

    it("treats false and 0 as existing values", () => {
      const boolRule = makeRuleset({ where: { flag: { exists: false } } });
      const numRule = makeRuleset({ where: { count: { exists: false } } });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/a.md",
          frontmatter: { flag: false },
          ruleset: boolRule,
        }).eligible
      ).toBe(false);
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/b.md",
          frontmatter: { count: 0 },
          ruleset: numRule,
        }).eligible
      ).toBe(false);
    });

    it("catches case and # differences when excluding tags", () => {
      const ruleset = makeRuleset({
        exclude_where: { tags: { contains: "admin/private" } },
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/a.md",
          frontmatter: { tags: ["#Admin/Private"] },
          ruleset,
        }).eligible
      ).toBe(false);
    });

    it("matches wikilink target rather than display alias when excluding", () => {
      const ruleset = makeRuleset({
        exclude_where: { topics: { contains: "Private" } },
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/a.md",
          frontmatter: { topics: ["[[Private|Personal]]"] },
          ruleset,
        }).eligible
      ).toBe(false);
    });

    it("compares numeric strings numerically, not lexicographically", () => {
      const ruleset = makeRuleset({
        where: { mood: { gt: 2 } },
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/ten.md",
          frontmatter: { mood: "10" },
          ruleset,
        }).eligible
      ).toBe(true);
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/two.md",
          frontmatter: { mood: "2" },
          ruleset,
        }).eligible
      ).toBe(false);
    });

    it("fails closed when a required where date property is missing", () => {
      const ruleset = makeRuleset({
        where: { "file-created": { on_or_after: "2026-01-01" } },
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/legacy.md",
          frontmatter: {},
          ruleset,
        }).eligible
      ).toBe(false);
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/none.md",
          frontmatter: undefined,
          ruleset,
        }).eligible
      ).toBe(false);
    });
  });

  describe("false negatives (must NOT accidentally skip)", () => {
    it("strips leading # on both rule and note tags", () => {
      const ruleset = makeRuleset({
        where: { tags: { contains: "#work" } },
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/a.md",
          frontmatter: { tags: ["work"] },
          ruleset,
        }).eligible
      ).toBe(true);
    });

    it("treats scalar YAML tags as a single-element list", () => {
      const ruleset = makeRuleset({
        where: { tags: { contains: "work" } },
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/a.md",
          frontmatter: { tags: "work" },
          ruleset,
        }).eligible
      ).toBe(true);
    });

    it("matches aliased, bare, and plain wikilink targets", () => {
      const ruleset = makeRuleset({
        where: { categories: { contains: "Books" } },
      });
      for (const value of [["[[Books|My Books]]"], ["[[Books]]"], ["Books"], ["[[Books#Intro|Intro]]"]]) {
        expect(
          evaluateRulesetEligibility({
            filePath: "Notes/a.md",
            frontmatter: { categories: value },
            ruleset,
          }).eligible
        ).toBe(true);
      }
    });

    it("treats on_or_after and on_or_before as inclusive on exact date", () => {
      const ruleset = makeRuleset({
        where: {
          "file-created": { on_or_after: "2026-01-01", on_or_before: "2026-01-01" },
        },
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/a.md",
          frontmatter: { "file-created": "2026-01-01" },
          ruleset,
        }).eligible
      ).toBe(true);
    });

    it("compares ISO timestamps by calendar date against YYYY-MM-DD rules", () => {
      const ruleset = makeRuleset({
        where: { "file-created": { on_or_before: "2026-01-01" } },
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/a.md",
          frontmatter: { "file-created": "2026-01-01T18:30:00Z" },
          ruleset,
        }).eligible
      ).toBe(true);
    });

    it("normalizes Windows backslashes when evaluating exclude globs", () => {
      const ruleset = makeRuleset({
        exclude: ["Notes/Archive/**"],
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes\\Active\\a.md",
          frontmatter: {},
          ruleset,
        }).eligible
      ).toBe(true);
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes\\Archive\\old.md",
          frontmatter: {},
          ruleset,
        }).eligible
      ).toBe(false);
    });

    it("compares tags case-insensitively", () => {
      const ruleset = makeRuleset({
        where: { tags: { contains: "Health" } },
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/a.md",
          frontmatter: { tags: ["health"] },
          ruleset,
        }).eligible
      ).toBe(true);
    });

    it("fails open in exclude_where when the property is missing (including not_in)", () => {
      const ruleset = makeRuleset({
        exclude_where: {
          status: { eq: "dropped" },
          stage: { not_in: ["draft"] },
        },
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/a.md",
          frontmatter: {},
          ruleset,
        }).eligible
      ).toBe(true);
    });

    it("passes where.not_contains and where.not_contains_any when the array is missing", () => {
      const ruleset = makeRuleset({
        where: {
          categories: { not_contains: "Books" },
          tags: { not_contains_any: ["private"] },
        },
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/a.md",
          frontmatter: {},
          ruleset,
        }).eligible
      ).toBe(true);
    });

    it("handles Date objects produced by YAML parsing", () => {
      const ruleset = makeRuleset({
        where: { "file-created": { after: "2025-12-31" } },
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/a.md",
          frontmatter: { "file-created": new Date("2026-01-01T00:00:00Z") },
          ruleset,
        }).eligible
      ).toBe(true);
    });

    it("treats empty arrays and arrays of blank strings as absent for exists checks", () => {
      const absentRule = makeRuleset({ where: { tags: { exists: false } } });
      const presentRule = makeRuleset({ where: { tags: { exists: true } } });

      for (const fm of [{ tags: [] }, { tags: ["", "   "] }]) {
        expect(
          evaluateRulesetEligibility({
            filePath: "Notes/a.md",
            frontmatter: fm,
            ruleset: absentRule,
          }).eligible
        ).toBe(true);
        expect(
          evaluateRulesetEligibility({
            filePath: "Notes/a.md",
            frontmatter: fm,
            ruleset: presentRule,
          }).eligible
        ).toBe(false);
      }
    });

    it("validates leap years and ISO timezone offset bounds", () => {
      const ruleset = makeRuleset({
        where: { "file-created": { on_or_after: "2024-01-01" } },
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/leap.md",
          frontmatter: { "file-created": "2024-02-29" },
          ruleset,
        }).eligible
      ).toBe(true);
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/non-leap.md",
          frontmatter: { "file-created": "2025-02-29" },
          ruleset,
        }).eligible
      ).toBe(false);
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/bad-tz.md",
          frontmatter: { "file-created": "2026-01-01T12:00:00+99:99" },
          ruleset,
        }).eligible
      ).toBe(false);
    });

    it("normalizes slashes when comparing against ignoredPath", () => {
      const ruleset = makeRuleset({ glob: "**/*.md" });
      expect(
        evaluateRulesetEligibility({
          filePath: "Admin\\decision-plugin.md",
          frontmatter: {},
          ruleset,
          ignoredPath: "Admin/decision-plugin.md",
        }).eligible
      ).toBe(false);
    });
  });

  describe("relative dates, virtual date keys, and bulk time ranges", () => {
    const fixedNow = Date.UTC(2026, 11, 21, 15, 0, 0); // 2026-12-21T15:00:00Z

    it("parses relative date expressions against nowMs", () => {
      expect(parseCalendarDateUtc("today", fixedNow)).toBe(Date.UTC(2026, 11, 21));
      expect(parseCalendarDateUtc("YESTERDAY", fixedNow)).toBe(Date.UTC(2026, 11, 20));
      expect(parseCalendarDateUtc("-7d", fixedNow)).toBe(Date.UTC(2026, 11, 14));
      expect(parseCalendarDateUtc("-2w", fixedNow)).toBe(Date.UTC(2026, 11, 7));
      expect(parseCalendarDateUtc("-1m", fixedNow)).toBe(Date.UTC(2026, 10, 21));
      expect(parseCalendarDateUtc("-1y", fixedNow)).toBe(Date.UTC(2025, 11, 21));
      expect(parseCalendarDateUtc("+3d", fixedNow)).toBe(Date.UTC(2026, 11, 24));
      expect(parseCalendarDateUtc("2026-02-30", fixedNow)).toBeNull();
      expect(parseCalendarDateUtc("-7x", fixedNow)).toBeNull();
    });

    it("extracts valid YYYY-MM-DD dates from filenames and rejects invalid dates", () => {
      expect(extractFilenameDateUtc("Daily/2026-12-20.md")).toBe(Date.UTC(2026, 11, 20));
      expect(extractFilenameDateUtc("Notes/2026-05-01 meeting.md")).toBe(
        Date.UTC(2026, 4, 1)
      );
      expect(extractFilenameDateUtc("Daily/2025-02-29.md")).toBeNull();
      expect(extractFilenameDateUtc("Notes/no-date.md")).toBeNull();
    });

    it("resolves note dates via auto fallback ladder: filename -> frontmatter -> mtime", () => {
      const mtime = Date.UTC(2026, 0, 5, 12, 0, 0);
      expect(
        resolveNoteDateUtc({
          filePath: "Daily/2026-12-10.md",
          frontmatter: { "file-created": "2026-11-01" },
          fileMtime: mtime,
        })
      ).toBe(Date.UTC(2026, 11, 10));

      expect(
        resolveNoteDateUtc({
          filePath: "Notes/no-date.md",
          frontmatter: { "file-created": "2026-11-01" },
          fileMtime: mtime,
        })
      ).toBe(Date.UTC(2026, 10, 1));

      expect(
        resolveNoteDateUtc({
          filePath: "Notes/no-date.md",
          frontmatter: {},
          fileMtime: mtime,
        })
      ).toBe(Date.UTC(2026, 0, 5));

      expect(
        resolveNoteDateUtc({
          filePath: "Notes/no-date.md",
          frontmatter: { custom_dt: "2026-08-15" },
          fileMtime: mtime,
          source: "frontmatter",
          frontmatterField: "custom_dt",
        })
      ).toBe(Date.UTC(2026, 7, 15));
    });

    it("supports file.date, file.mtime, and file.filename_date with relative bounds in where clauses", () => {
      const rulesetAuto = makeRuleset({ where: { "file.date": { on_or_after: "-7d" } } });
      expect(
        evaluateRulesetEligibility({
          filePath: "Daily/2026-12-18.md",
          frontmatter: {},
          ruleset: rulesetAuto,
          nowMs: fixedNow,
        }).eligible
      ).toBe(true);
      expect(
        evaluateRulesetEligibility({
          filePath: "Daily/2026-12-01.md",
          frontmatter: {},
          ruleset: rulesetAuto,
          nowMs: fixedNow,
        }).eligible
      ).toBe(false);

      const rulesetMtime = makeRuleset({ where: { "file.mtime": { on_or_after: "-3d" } } });
      expect(
        evaluateRulesetEligibility({
          filePath: "Daily/2020-01-01.md",
          frontmatter: {},
          ruleset: rulesetMtime,
          fileMtime: Date.UTC(2026, 11, 20, 8, 0, 0),
          nowMs: fixedNow,
        }).eligible
      ).toBe(true);

      const rulesetFname = makeRuleset({
        where: { "file.filename_date": { on_or_after: "2026-12-01" } },
      });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/no-date.md",
          frontmatter: { "file-created": "2026-12-20" },
          ruleset: rulesetFname,
          nowMs: fixedNow,
        }).eligible
      ).toBe(false);
    });

    it("evaluates bulk time-range presets and custom bounds accurately", () => {
      expect(
        matchesBulkTimeRange({
          filePath: "Daily/2026-12-15.md",
          range: { preset: "last_7d" },
          nowMs: fixedNow,
        })
      ).toBe(true);
      expect(
        matchesBulkTimeRange({
          filePath: "Daily/2026-12-10.md",
          range: { preset: "last_7d" },
          nowMs: fixedNow,
        })
      ).toBe(false);
      expect(
        matchesBulkTimeRange({
          filePath: "Daily/2026-11-25.md",
          range: { preset: "last_30d" },
          nowMs: fixedNow,
        })
      ).toBe(true);
      expect(
        matchesBulkTimeRange({
          filePath: "Daily/2026-10-01.md",
          range: { preset: "last_90d" },
          nowMs: fixedNow,
        })
      ).toBe(true);
      expect(
        matchesBulkTimeRange({
          filePath: "Daily/2026-01-01.md",
          range: { preset: "this_year" },
          nowMs: fixedNow,
        })
      ).toBe(true);
      expect(
        matchesBulkTimeRange({
          filePath: "Daily/2025-12-31.md",
          range: { preset: "this_year" },
          nowMs: fixedNow,
        })
      ).toBe(false);
      expect(
        matchesBulkTimeRange({
          filePath: "Daily/2026-05-10.md",
          range: { preset: "custom", from: "2026-05-01", to: "2026-05-31" },
          nowMs: fixedNow,
        })
      ).toBe(true);
      expect(
        matchesBulkTimeRange({
          filePath: "Daily/2026-06-01.md",
          range: { preset: "custom", from: "2026-05-01", to: "2026-05-31" },
          nowMs: fixedNow,
        })
      ).toBe(false);
    });

    it("supports broadened default date properties and custom date_fields overrides", () => {
      const mtime = Date.UTC(2026, 0, 1, 0, 0, 0);

      // Broadened default fallback picks up created_at and date_created
      expect(
        resolveNoteDateUtc({
          filePath: "Notes/no-date.md",
          frontmatter: { created_at: "2026-10-12" },
          fileMtime: mtime,
        })
      ).toBe(Date.UTC(2026, 9, 12));

      expect(
        resolveNoteDateUtc({
          filePath: "Notes/no-date.md",
          frontmatter: { date_created: "2026-11-05" },
          fileMtime: mtime,
        })
      ).toBe(Date.UTC(2026, 10, 5));

      // Custom date_fields overrides default priority order
      expect(
        resolveNoteDateUtc({
          filePath: "Notes/no-date.md",
          frontmatter: { date: "2020-01-01", published_on: "2026-12-19" },
          fileMtime: mtime,
          dateFields: ["published_on", "date"],
        })
      ).toBe(Date.UTC(2026, 11, 19));

      // Threaded through evaluateRulesetEligibility & evaluateRulesetEligibilityDetailed
      const ruleset = makeRuleset({ where: { "file.date": { on_or_after: "-7d" } } });
      expect(
        evaluateRulesetEligibility({
          filePath: "Notes/no-date.md",
          frontmatter: { date: "2020-01-01", published_on: "2026-12-19" },
          ruleset,
          globalConfig: { date_fields: ["published_on"] },
          fileMtime: mtime,
          nowMs: fixedNow,
        }).eligible
      ).toBe(true);

      expect(
        evaluateRulesetEligibilityDetailed({
          filePath: "Notes/no-date.md",
          frontmatter: { date: "2026-12-19", published_on: "2020-01-01" },
          ruleset,
          globalConfig: { date_fields: ["published_on"] },
          fileMtime: mtime,
          nowMs: fixedNow,
        }).eligible
      ).toBe(false);

      // Threaded through matchesBulkTimeRange
      expect(
        matchesBulkTimeRange({
          filePath: "Notes/no-date.md",
          frontmatter: { date: "2020-01-01", published_on: "2026-12-19" },
          range: { preset: "last_7d" },
          dateFields: ["published_on"],
          fileMtime: mtime,
          nowMs: fixedNow,
        })
      ).toBe(true);
    });
  });
});

describe("evaluateRulesetEligibilityDetailed", () => {
  it("collects all missing_field failures and distinguishes them from value_mismatch", () => {
    const ruleset = makeRuleset({
      where: {
        work_sensitive: { eq: false },
        people_sensitive: { eq: false },
        public_exposure_risk: { lte: 0 },
      },
    });

    const missingRes = evaluateRulesetEligibilityDetailed({
      filePath: "Notes/a.md",
      frontmatter: {},
      ruleset,
    });
    expect(missingRes.eligible).toBe(false);
    if (!missingRes.eligible) {
      expect(missingRes.failures.map((f) => [f.kind, f.field])).toEqual([
        ["missing_field", "work_sensitive"],
        ["missing_field", "people_sensitive"],
        ["missing_field", "public_exposure_risk"],
      ]);
    }

    const mismatchRes = evaluateRulesetEligibilityDetailed({
      filePath: "Notes/b.md",
      frontmatter: {
        work_sensitive: true,
        people_sensitive: false,
        public_exposure_risk: 2,
      },
      ruleset,
    });
    expect(mismatchRes.eligible).toBe(false);
    if (!mismatchRes.eligible) {
      expect(mismatchRes.failures.map((f) => [f.kind, f.label])).toEqual([
        ["value_mismatch", "work_sensitive != false"],
        ["value_mismatch", "public_exposure_risk > 0"],
      ]);
    }
  });
});
