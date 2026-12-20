export const DECISIONS_STATE_KEY = "decisions_state";
export const DECISIONS_SKIP_KEY = "decisions_skip";

/**
 * Strips a leading YAML frontmatter block (`--- ... ---`) and any leading
 * blank lines after it. Handles both LF and CRLF line endings.
 */
export function stripFrontmatter(markdown: string): string {
  const match = markdown.match(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!match) {
    return markdown;
  }
  return markdown.slice(match[0].length).replace(/^(?:\r?\n)+/, "");
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Computes an 8-character lowercase hex SHA-256 hash over the Markdown body
 * (with YAML frontmatter stripped). Uses Web Crypto for mobile compatibility.
 */
export async function hashBody(markdown: string): Promise<string> {
  const body = stripFrontmatter(markdown).replace(/\r\n/g, "\n");
  const encoded = new TextEncoder().encode(body);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", encoded);
  return bytesToHex(new Uint8Array(digest)).slice(0, 8);
}

/**
 * Formats a flat `decisions_state` entry:
 * - with hash: `<rulesetId>@v<version>:<8-char-hash>`
 * - run-once (no hash): `<rulesetId>@v<version>`
 */
export function formatStateStamp(
  rulesetId: string,
  version: number,
  bodyHash?: string
): string {
  const prefix = `${rulesetId}@v${version}`;
  return bodyHash ? `${prefix}:${bodyHash}` : prefix;
}

/**
 * Safely coerces a frontmatter `decisions_state` value to a flat string array.
 */
export function parseStateList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter(Boolean);
  }
  if (typeof value === "string" && value.trim()) {
    return [value.trim()];
  }
  return [];
}

export function isNoteSkipped(frontmatter: Record<string, unknown> | undefined): boolean {
  return frontmatter?.[DECISIONS_SKIP_KEY] === true;
}

export function hasMatchingStamp(
  frontmatter: Record<string, unknown> | undefined,
  rulesetId: string,
  version: number,
  bodyHash?: string
): boolean {
  const list = parseStateList(frontmatter?.[DECISIONS_STATE_KEY]);
  const expected = formatStateStamp(rulesetId, version, bodyHash);
  return list.includes(expected);
}

/**
 * Replaces any previous stamp for `rulesetId` while preserving stamps for all
 * other rulesets. Returns a new sorted-order-preserving array.
 */
export function upsertStateStamp(
  frontmatter: Record<string, unknown> | undefined,
  rulesetId: string,
  version: number,
  bodyHash?: string
): string[] {
  const existing = parseStateList(frontmatter?.[DECISIONS_STATE_KEY]);
  const prefix = `${rulesetId}@v`;
  const next = existing.filter((entry) => !entry.startsWith(prefix));
  next.push(formatStateStamp(rulesetId, version, bodyHash));
  return next;
}
