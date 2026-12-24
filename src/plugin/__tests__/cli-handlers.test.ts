import { describe, expect, it } from "vitest";
import type { RulesetConfig } from "../../core/types";
import {
  parseDateSourceArg,
  parseExistingModeArg,
  parseFieldsArg,
  parseLimitArg,
  parseTimeRangeArg,
  parseWhereArg,
  parseWhereModeArg,
  validateFieldsAgainstRulesets,
  validateWhereOptions,
} from "../cli-handlers";

const sampleRuleset: RulesetConfig = {
  glob: "Private/daily_notes/*.md",
  version: 2,
  fields: {
    life_alignment: {
      type: "score",
      instructions: "Score alignment.",
      criteria: ["1 - Low", "2 - High"],
    },
    meditation: {
      type: "noul",
      instructions: "Did meditate?",
    },
  },
};

describe("cli-handlers arg parsing and validation", () => {
  it("parses and validates existing mode flags", () => {
    expect(parseExistingModeArg(undefined, ["respect_rules", "overwrite_changed"])).toBe(
      "respect_rules"
    );
    expect(
      parseExistingModeArg("review_overwrites", [
        "respect_rules",
        "review_overwrites",
        "overwrite_changed",
      ])
    ).toBe("review_overwrites");
    expect(() =>
      parseExistingModeArg("review_overwrites", ["respect_rules", "overwrite_changed"])
    ).toThrow(/Invalid existing mode/);
    expect(() =>
      parseExistingModeArg("force_all", ["respect_rules", "overwrite_changed"])
    ).toThrow(/Invalid existing mode/);
  });

  it("parses comma-separated fields and rejects unknown fields", () => {
    expect(parseFieldsArg(undefined)).toBeUndefined();
    expect(parseFieldsArg("life_alignment, meditation, life_alignment")).toEqual([
      "life_alignment",
      "meditation",
    ]);
    expect(() => parseFieldsArg(" , ")).toThrow(/at least one field ID/);

    expect(() =>
      validateFieldsAgainstRulesets(["life_alignment"], [["monthly-pulse", sampleRuleset]])
    ).not.toThrow();
    expect(() =>
      validateFieldsAgainstRulesets(["bogus_field"], [["monthly-pulse", sampleRuleset]])
    ).toThrow(/Unknown field\(s\): bogus_field/);
  });

  it("parses limit argument strictly", () => {
    expect(parseLimitArg(undefined, 20)).toBe(20);
    expect(parseLimitArg("0", 20)).toBe(0);
    expect(parseLimitArg("50", 20)).toBe(50);
    expect(() => parseLimitArg("-5", 20)).toThrow(/Invalid limit/);
    expect(() => parseLimitArg("abc", 20)).toThrow(/Invalid limit/);
  });

  it("parses and validates where and where_mode options", () => {
    expect(parseWhereModeArg(undefined)).toBe("and");
    expect(parseWhereModeArg("REPLACE")).toBe("replace");
    expect(parseWhereModeArg("ignore")).toBe("ignore");
    expect(() => parseWhereModeArg("override")).toThrow(/Invalid where_mode/);

    expect(parseWhereArg(undefined)).toBeUndefined();
    expect(parseWhereArg('{"file.mtime":{"on_or_after":"-30d"}}')).toEqual({
      "file.mtime": { on_or_after: "-30d" },
    });
    expect(() => parseWhereArg("{bad")).toThrow(/Invalid where JSON/);
    expect(() => parseWhereArg("[]")).toThrow(/Expected a JSON object/);
    expect(() => parseWhereArg("{}")).toThrow(/at least one condition/);
    expect(() => parseWhereArg('{"$mtime":{"on_or_after":"-30d"}}')).toThrow(/replaced by "file\.mtime"/);
    expect(() => parseWhereArg('{"score":{"gt":5,"lt":2}}')).toThrow(/contradictory numeric range/);
    expect(() => parseWhereArg('{"status":{"nope":"draft"}}')).toThrow(/unknown filter operator/);

    const clause = parseWhereArg('{"tags":{"contains":"#idea"}}');
    expect(() => validateWhereOptions(clause, "and")).not.toThrow();
    expect(() => validateWhereOptions(clause, "replace")).not.toThrow();
    expect(() => validateWhereOptions(undefined, "ignore")).not.toThrow();
    expect(() => validateWhereOptions(undefined, "replace")).toThrow(/requires a `where` JSON clause/);
    expect(() => validateWhereOptions(clause, "ignore")).toThrow(/Cannot combine where_mode=ignore/);
  });

  it("parses time_range, date_source, and date_field options", () => {
    expect(parseDateSourceArg(undefined)).toBeUndefined();
    expect(parseDateSourceArg("mtime")).toBe("mtime");
    expect(() => parseDateSourceArg("ctime")).toThrow(/Invalid date_source/);

    expect(
      parseTimeRangeArg({ timeRange: undefined, dateSource: undefined, dateField: undefined })
    ).toBeUndefined();
    expect(
      parseTimeRangeArg({ timeRange: "all", dateSource: undefined, dateField: undefined })
    ).toEqual({ preset: "all" });
    expect(
      parseTimeRangeArg({ timeRange: "last_30d", dateSource: "mtime", dateField: undefined })
    ).toEqual({ preset: "last_30d", source: "mtime" });
    expect(
      parseTimeRangeArg({
        timeRange: "2026-01-01..2026-06-30",
        dateSource: "frontmatter",
        dateField: "published_on",
      })
    ).toEqual({
      preset: "custom",
      from: "2026-01-01",
      to: "2026-06-30",
      source: "frontmatter",
      frontmatterField: "published_on",
    });
    expect(
      parseTimeRangeArg({ timeRange: "-14d..", dateSource: "mtime", dateField: undefined })
    ).toEqual({ preset: "custom", from: "-14d", source: "mtime" });
    expect(
      parseTimeRangeArg({ timeRange: "..today", dateSource: undefined, dateField: undefined })
    ).toEqual({ preset: "custom", to: "today" });

    expect(() =>
      parseTimeRangeArg({ timeRange: undefined, dateSource: "mtime", dateField: undefined })
    ).toThrow(/require a non-'all' time_range/);
    expect(() =>
      parseTimeRangeArg({ timeRange: "last_30d", dateSource: "mtime", dateField: "created" })
    ).toThrow(/requires date_source=frontmatter/);
    expect(() =>
      parseTimeRangeArg({ timeRange: "last_10d", dateSource: undefined, dateField: undefined })
    ).toThrow(/Invalid time_range/);
    expect(() =>
      parseTimeRangeArg({
        timeRange: "2026-06-30..2026-01-01",
        dateSource: undefined,
        dateField: undefined,
      })
    ).toThrow(/start date is after end date/);
    expect(() =>
      parseTimeRangeArg({ timeRange: "..", dateSource: undefined, dateField: undefined })
    ).toThrow(/Provide at least one/);
  });
});
