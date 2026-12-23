import { describe, expect, it } from "vitest";
import type { RulesetConfig } from "../types";
import {
  classifyStampState,
  formatStateStamp,
  hasMatchingStamp,
  hashBody,
  hashRuleset,
  isNoteSkipped,
  parseStateStamp,
  stripFrontmatter,
  upsertStateStamp,
} from "../state";

describe("state helpers", () => {
  it("strips LF and CRLF YAML frontmatter", () => {
    expect(stripFrontmatter("---\ntitle: A\n---\n\nHello")).toBe("Hello");
    expect(stripFrontmatter("---\r\ntitle: A\r\n---\r\n\r\nHello")).toBe("Hello");
    expect(stripFrontmatter("No frontmatter here")).toBe("No frontmatter here");
  });

  it("produces identical body hashes when only YAML changes", async () => {
    const a = "---\nmood: 3\n---\n\nToday was productive.";
    const b = "---\nmood: 5\ndecisions_state:\n  - daily@v1:abc\n---\nToday was productive.";
    const c = "---\nmood: 5\n---\nToday was very productive.";

    const ha = await hashBody(a);
    const hb = await hashBody(b);
    const hc = await hashBody(c);

    expect(ha).toMatch(/^[0-9a-f]{8}$/);
    expect(ha).toBe(hb);
    expect(ha).not.toBe(hc);
  });

  it("hashes rulesets canonically, ignoring filters/version/key-order and changing on semantic edits", async () => {
    const base: RulesetConfig = {
      glob: "Notes/**/*.md",
      exclude: ["Notes/Archive/**"],
      version: 1,
      auto_apply_threshold: 0.85,
      fields: {
        flag: { type: "noul", instructions: "Check?", threshold: 0.9 },
        kind: {
          type: "choice",
          instructions: "Pick one",
          criteria: { a: "Alpha", b: "Beta" },
        },
      },
    };
    const reorderedAndRefiltered: RulesetConfig = {
      glob: "Different/**/*.md",
      where: { status: { eq: "active" } },
      version: 3,
      track_body_hash: false,
      auto_apply_threshold: 0.85,
      fields: {
        kind: {
          criteria: { b: "Beta", a: "Alpha" },
          type: "choice",
          instructions: "Pick one",
        },
        flag: { threshold: 0.9, instructions: "Check?", type: "noul" },
      },
    };
    const instructionChanged: RulesetConfig = {
      ...base,
      fields: {
        ...base.fields,
        flag: { type: "noul", instructions: "Check carefully?", threshold: 0.9 },
      },
    };

    const h1 = await hashRuleset(base, "gemini-decision-2");
    const h2 = await hashRuleset(reorderedAndRefiltered, "gemini-decision-2");
    const h3 = await hashRuleset(instructionChanged, "gemini-decision-2");
    const h4 = await hashRuleset(base, "gemini-decision-1");

    expect(h1).toMatch(/^[0-9a-f]{8}$/);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(h1).not.toBe(h4);
  });

  it("formats and parses legacy and rule-hashed stamps", () => {
    expect(formatStateStamp("daily-notes", 2, "a4f9c12b")).toBe("daily-notes@v2:a4f9c12b");
    expect(formatStateStamp("inbox-triage", 1)).toBe("inbox-triage@v1");
    expect(formatStateStamp("daily-notes", 2, "a4f9c12b", "9f8e7d6c")).toBe(
      "daily-notes@v2#9f8e7d6c:a4f9c12b"
    );
    expect(formatStateStamp("inbox-triage", 1, undefined, "9f8e7d6c")).toBe(
      "inbox-triage@v1#9f8e7d6c"
    );

    expect(parseStateStamp("daily-notes@v2#9f8e7d6c:a4f9c12b")).toEqual({
      rulesetId: "daily-notes",
      version: 2,
      ruleHash: "9f8e7d6c",
      bodyHash: "a4f9c12b",
    });
    expect(parseStateStamp("daily-notes@v1:11111111")).toEqual({
      rulesetId: "daily-notes",
      version: 1,
      bodyHash: "11111111",
    });
    expect(parseStateStamp("invalid")).toBeNull();
  });

  it("classifies all 4 stamp states including legacy compatibility", () => {
    // Unseen
    expect(
      classifyStampState({}, "daily", 1, { ruleHash: "aaaa1111", bodyHash: "bbbb2222" })
    ).toBe("unseen");

    // New format
    const newFm = { decisions_state: ["daily@v1#aaaa1111:bbbb2222"] };
    expect(
      classifyStampState(newFm, "daily", 1, { ruleHash: "aaaa1111", bodyHash: "bbbb2222" })
    ).toBe("up_to_date");
    expect(
      classifyStampState(newFm, "daily", 1, { ruleHash: "aaaa1111", bodyHash: "cccc3333" })
    ).toBe("note_changed");
    expect(
      classifyStampState(newFm, "daily", 1, { ruleHash: "dddd4444", bodyHash: "bbbb2222" })
    ).toBe("rule_changed");
    expect(
      classifyStampState(newFm, "daily", 1, { ruleHash: "dddd4444", bodyHash: "cccc3333" })
    ).toBe("rule_changed");
    expect(
      classifyStampState(newFm, "daily", 2, { ruleHash: "aaaa1111", bodyHash: "bbbb2222" })
    ).toBe("rule_changed");

    // Legacy format (no #ruleHash): treated as up_to_date while version & bodyHash match
    const legacyFm = { decisions_state: ["daily@v1:bbbb2222"] };
    expect(
      classifyStampState(legacyFm, "daily", 1, {
        ruleHash: "dddd4444",
        bodyHash: "bbbb2222",
      })
    ).toBe("up_to_date");
    expect(
      classifyStampState(legacyFm, "daily", 1, {
        ruleHash: "dddd4444",
        bodyHash: "cccc3333",
      })
    ).toBe("note_changed");
    expect(
      classifyStampState(legacyFm, "daily", 2, {
        ruleHash: "dddd4444",
        bodyHash: "bbbb2222",
      })
    ).toBe("rule_changed");

    // track_body_hash: false (bodyHash undefined)
    const noBodyFm = { decisions_state: ["inbox@v1#aaaa1111"] };
    expect(classifyStampState(noBodyFm, "inbox", 1, { ruleHash: "aaaa1111" })).toBe(
      "up_to_date"
    );
    expect(classifyStampState(noBodyFm, "inbox", 1, { ruleHash: "dddd4444" })).toBe(
      "rule_changed"
    );
  });

  it("checks matching stamps and updates only the target ruleset", () => {
    const fm = {
      decisions_state: ["daily-notes@v1:11111111", "publish-guard@v1:22222222"],
    };

    expect(hasMatchingStamp(fm, "daily-notes", 1, "11111111")).toBe(true);
    expect(hasMatchingStamp(fm, "daily-notes", 2, "11111111")).toBe(false);
    expect(hasMatchingStamp(fm, "daily-notes", 1, "99999999")).toBe(false);

    const updated = upsertStateStamp(fm, "daily-notes", 2, "aaaaaaaa", "bbbbbbbb");
    expect(updated).toEqual([
      "publish-guard@v1:22222222",
      "daily-notes@v2#bbbbbbbb:aaaaaaaa",
    ]);
  });

  it("respects decisions_skip boolean opt-out", () => {
    expect(isNoteSkipped({ decisions_skip: true })).toBe(true);
    expect(isNoteSkipped({ decisions_skip: false })).toBe(false);
    expect(isNoteSkipped({})).toBe(false);
    expect(isNoteSkipped(undefined)).toBe(false);
  });

  it("excludes free-text description from hashRuleset so doc edits do not invalidate stamps", async () => {
    const base = {
      glob: "Daily/*.md",
      version: 1,
      fields: {
        meditation: {
          type: "noul" as const,
          instructions: "Did the author meditate?",
        },
      },
      tag_rules: {
        candidates: {
          idea: "Contains an idea.",
        },
      },
    };
    const withDesc = {
      ...base,
      description: "Overall daily journal classifier.",
      fields: {
        meditation: {
          ...base.fields.meditation,
          description: "Tracks mindfulness habit.",
        },
      },
      tag_rules: {
        ...base.tag_rules,
        description: "Auto-tag key themes.",
      },
    };
    const hashA = await hashRuleset(base, "gemini-decision-1");
    const hashB = await hashRuleset(withDesc, "gemini-decision-1");
    expect(hashB).toBe(hashA);
  });
});
