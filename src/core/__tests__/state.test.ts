import { describe, expect, it } from "vitest";
import {
  formatStateStamp,
  hasMatchingStamp,
  hashBody,
  isNoteSkipped,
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

  it("formats stamps with and without body hash", () => {
    expect(formatStateStamp("daily-notes", 2, "a4f9c12b")).toBe("daily-notes@v2:a4f9c12b");
    expect(formatStateStamp("inbox-triage", 1)).toBe("inbox-triage@v1");
  });

  it("checks matching stamps and updates only the target ruleset", () => {
    const fm = {
      decisions_state: ["daily-notes@v1:11111111", "publish-guard@v1:22222222"],
    };

    expect(hasMatchingStamp(fm, "daily-notes", 1, "11111111")).toBe(true);
    expect(hasMatchingStamp(fm, "daily-notes", 2, "11111111")).toBe(false);
    expect(hasMatchingStamp(fm, "daily-notes", 1, "99999999")).toBe(false);

    const updated = upsertStateStamp(fm, "daily-notes", 2, "aaaaaaaa");
    expect(updated).toEqual(["publish-guard@v1:22222222", "daily-notes@v2:aaaaaaaa"]);
  });

  it("respects decisions_skip boolean opt-out", () => {
    expect(isNoteSkipped({ decisions_skip: true })).toBe(true);
    expect(isNoteSkipped({ decisions_skip: false })).toBe(false);
    expect(isNoteSkipped({})).toBe(false);
    expect(isNoteSkipped(undefined)).toBe(false);
  });
});
