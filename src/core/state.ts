import type { RulesetConfig } from "./types";

export const DECISIONS_STATE_KEY = "decisions_state";
export const DECISIONS_SKIP_KEY = "decisions_skip";

export type StampState = "unseen" | "up_to_date" | "note_changed" | "rule_changed";

export interface ParsedStateStamp {
  rulesetId: string;
  version: number;
  ruleHash?: string;
  bodyHash?: string;
}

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

async function sha256Hex8(input: string): Promise<string> {
  const encoded = new TextEncoder().encode(input);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", encoded);
  return bytesToHex(new Uint8Array(digest)).slice(0, 8);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const prop = (value as Record<string, unknown>)[key];
      if (prop !== undefined) {
        out[key] = canonicalize(prop);
      }
    }
    return out;
  }
  return value;
}

/**
 * Computes an 8-character lowercase hex SHA-256 hash over the Markdown body
 * (with YAML frontmatter stripped). Uses Web Crypto for mobile compatibility.
 */
export async function hashBody(markdown: string): Promise<string> {
  const body = stripFrontmatter(markdown).replace(/\r\n/g, "\n");
  return sha256Hex8(body);
}

/**
 * Computes an 8-character lowercase hex SHA-256 hash over the semantic
 * classification config of a ruleset (fields, tag_rules, thresholds,
 * triage_mode, model). Excludes eligibility-only keys (glob, exclude, where,
 * exclude_where, track_body_hash, version) so filter/comment edits never cause
 * false invalidations.
 */
export async function hashRuleset(
  ruleset: RulesetConfig,
  model?: string
): Promise<string> {
  const semanticFields: Record<string, Record<string, unknown>> = {};
  for (const [fieldName, rule] of Object.entries(ruleset.fields ?? {})) {
    const { description: _desc, ...rest } = rule;
    semanticFields[fieldName] = rest;
  }
  const { description: _tagDesc, ...semanticTagRules } = ruleset.tag_rules ?? {};
  const semanticPayload = {
    fields: semanticFields,
    tag_rules: ruleset.tag_rules ? semanticTagRules : {},
    auto_apply_threshold: ruleset.auto_apply_threshold,
    triage_mode: ruleset.triage_mode,
    model,
  };
  return sha256Hex8(JSON.stringify(canonicalize(semanticPayload)));
}

/**
 * Formats a flat `decisions_state` entry:
 * - with ruleHash + bodyHash: `<rulesetId>@v<version>#<ruleHash>:<bodyHash>`
 * - with ruleHash only: `<rulesetId>@v<version>#<ruleHash>`
 * - legacy with bodyHash: `<rulesetId>@v<version>:<bodyHash>`
 * - legacy run-once: `<rulesetId>@v<version>`
 */
export function formatStateStamp(
  rulesetId: string,
  version: number,
  bodyHash?: string,
  ruleHash?: string
): string {
  const prefix = ruleHash
    ? `${rulesetId}@v${version}#${ruleHash}`
    : `${rulesetId}@v${version}`;
  return bodyHash ? `${prefix}:${bodyHash}` : prefix;
}

/**
 * Parses a `decisions_state` entry (`<id>@v<version>[#<ruleHash>][:<bodyHash>]`).
 */
export function parseStateStamp(entry: string): ParsedStateStamp | null {
  const match = entry.match(/^(.+)@v(\d+)(?:#([a-f0-9]+))?(?::([a-f0-9]+))?$/i);
  if (!match) {
    return null;
  }
  const version = Number.parseInt(match[2], 10);
  if (!Number.isInteger(version) || version < 1) {
    return null;
  }
  return {
    rulesetId: match[1],
    version,
    ...(match[3] ? { ruleHash: match[3].toLowerCase() } : {}),
    ...(match[4] ? { bodyHash: match[4].toLowerCase() } : {}),
  };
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

/**
 * Classifies a note's stamp state for `rulesetId`:
 * - `"unseen"` — no stamp for this ruleset yet
 * - `"rule_changed"` — stored version differs, OR stored `#ruleHash` differs from current `ruleHash`
 * - `"note_changed"` — rule matches, but tracked `bodyHash` differs
 * - `"up_to_date"` — both match (legacy stamps without `#ruleHash` stay `up_to_date` when version & bodyHash match)
 */
export function classifyStampState(
  frontmatter: Record<string, unknown> | undefined,
  rulesetId: string,
  version: number,
  options?: { ruleHash?: string; bodyHash?: string }
): StampState {
  const list = parseStateList(frontmatter?.[DECISIONS_STATE_KEY]);
  let matched: ParsedStateStamp | null = null;
  for (const entry of list) {
    const parsed = parseStateStamp(entry);
    if (parsed && parsed.rulesetId === rulesetId) {
      matched = parsed;
      break;
    }
  }
  if (!matched) {
    return "unseen";
  }
  if (matched.version !== version) {
    return "rule_changed";
  }
  if (
    matched.ruleHash !== undefined &&
    options?.ruleHash !== undefined &&
    matched.ruleHash !== options.ruleHash.toLowerCase()
  ) {
    return "rule_changed";
  }
  if (
    options?.bodyHash !== undefined &&
    matched.bodyHash !== options.bodyHash.toLowerCase()
  ) {
    return "note_changed";
  }
  return "up_to_date";
}

export function hasMatchingStamp(
  frontmatter: Record<string, unknown> | undefined,
  rulesetId: string,
  version: number,
  bodyHash?: string,
  ruleHash?: string
): boolean {
  return (
    classifyStampState(frontmatter, rulesetId, version, { ruleHash, bodyHash }) ===
    "up_to_date"
  );
}

/**
 * Replaces any previous stamp for `rulesetId` while preserving stamps for all
 * other rulesets. Returns a new sorted-order-preserving array.
 */
export function upsertStateStamp(
  frontmatter: Record<string, unknown> | undefined,
  rulesetId: string,
  version: number,
  bodyHash?: string,
  ruleHash?: string
): string[] {
  const existing = parseStateList(frontmatter?.[DECISIONS_STATE_KEY]);
  const prefix = `${rulesetId}@v`;
  const next = existing.filter((entry) => !entry.startsWith(prefix));
  next.push(formatStateStamp(rulesetId, version, bodyHash, ruleHash));
  return next;
}
