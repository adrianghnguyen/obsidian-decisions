import { describe, expect, it } from "vitest";
import { matchGlob } from "../glob";

describe("matchGlob", () => {
  it("matches single-segment wildcards without crossing slashes", () => {
    expect(matchGlob("Inbox/*.md", "Inbox/note.md")).toBe(true);
    expect(matchGlob("Inbox/*.md", "Inbox/sub/note.md")).toBe(false);
    expect(matchGlob("Inbox/*.md", "Other/note.md")).toBe(false);
  });

  it("matches recursive ** globs across zero or more directories", () => {
    expect(matchGlob("Meetings/**/*.md", "Meetings/standup.md")).toBe(true);
    expect(matchGlob("Meetings/**/*.md", "Meetings/2026/12/sync.md")).toBe(true);
    expect(matchGlob("Meetings/**/*.md", "Notes/Meetings/sync.md")).toBe(false);
  });

  it("matches single-character ? wildcard", () => {
    expect(matchGlob("Logs/2026-12-??.md", "Logs/2026-12-20.md")).toBe(true);
    expect(matchGlob("Logs/2026-12-??.md", "Logs/2026-12-2.md")).toBe(false);
  });

  it("supports brace expansion groups", () => {
    expect(matchGlob("attachments/*.{pdf,png,jpg}", "attachments/receipt.pdf")).toBe(true);
    expect(matchGlob("attachments/*.{pdf,png,jpg}", "attachments/diagram.png")).toBe(true);
    expect(matchGlob("attachments/*.{pdf,png,jpg}", "attachments/note.md")).toBe(false);
  });

  it("normalizes Windows backslashes and leading ./", () => {
    expect(matchGlob("Daily Notes/*.md", ".\\Daily Notes\\2026-12-20.md")).toBe(true);
  });
});
