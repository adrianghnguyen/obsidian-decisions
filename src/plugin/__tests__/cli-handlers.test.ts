import { describe, expect, it } from "vitest";
import type { RulesetConfig } from "../../core/types";
import {
  parseExistingModeArg,
  parseFieldsArg,
  parseLimitArg,
  validateFieldsAgainstRulesets,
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
});
