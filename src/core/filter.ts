import { matchGlob } from "./glob";
import type {
  DecisionsConfig,
  FilterClause,
  FilterOperatorCondition,
  FilterScalar,
  RulesetConfig,
} from "./types";

export type FilterSkipReason = "excluded_path" | "filtered_out";

export type FilterResult =
  | { eligible: true }
  | { eligible: false; reason: FilterSkipReason; detail: string };

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|([+-])(\d{2}):?(\d{2}))?$/;
const WIKILINK_RE = /^\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]$/;
const NUMBER_STR_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

/**
 * Parses a YYYY-MM-DD string, ISO datetime string, or Date object into a UTC
 * calendar-day epoch timestamp (ms at 00:00:00 UTC). Returns null for any
 * malformed or impossible calendar date so invalid values never satisfy date
 * comparisons via lexicographical ordering.
 */
export function parseCalendarDateUtc(value: unknown): number | null {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      return null;
    }
    return Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate());
  }

  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  const dateMatch = trimmed.match(DATE_ONLY_RE);
  if (dateMatch) {
    const year = Number(dateMatch[1]);
    const month = Number(dateMatch[2]);
    const day = Number(dateMatch[3]);
    if (!isValidCalendarDate(year, month, day)) {
      return null;
    }
    return Date.UTC(year, month - 1, day);
  }

  const isoMatch = trimmed.match(ISO_DATETIME_RE);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    const hour = Number(isoMatch[4]);
    const minute = Number(isoMatch[5]);
    const second = isoMatch[6] !== undefined ? Number(isoMatch[6]) : 0;
    const tzHour = isoMatch[9] !== undefined ? Number(isoMatch[9]) : 0;
    const tzMinute = isoMatch[10] !== undefined ? Number(isoMatch[10]) : 0;
    if (
      !isValidCalendarDate(year, month, day) ||
      hour > 23 ||
      minute > 59 ||
      second > 59 ||
      tzHour > 23 ||
      tzMinute > 59
    ) {
      return null;
    }
    return Date.UTC(year, month - 1, day);
  }

  return null;
}

export function isValuePresent(value: unknown): boolean {
  if (value === undefined || value === null) {
    return false;
  }
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  if (Array.isArray(value)) {
    return value.some(isValuePresent);
  }
  return true;
}

function parseNumericValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (NUMBER_STR_RE.test(trimmed)) {
      const parsed = Number(trimmed);
      return Number.isFinite(parsed) ? parsed : null;
    }
  }
  return null;
}

function isTagField(field: string): boolean {
  return field.toLowerCase() === "tags";
}

/**
 * Normalizes a string token for list/tag/wikilink matching:
 * - For `tags`: strips leading `#` and lowercases.
 * - For wikilinks (`[[Target#Heading|Alias]]`): extracts `Target`.
 */
export function normalizeToken(field: string, value: string): string {
  const trimmed = value.trim();
  if (isTagField(field)) {
    return trimmed.replace(/^#+/, "").toLowerCase();
  }
  const wikilink = trimmed.match(WIKILINK_RE);
  if (wikilink) {
    return wikilink[1].trim();
  }
  return trimmed;
}

function toTokenList(field: string, raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .filter((item): item is string => typeof item === "string")
      .map((item) => normalizeToken(field, item))
      .filter(Boolean);
  }
  if (typeof raw === "string") {
    const token = normalizeToken(field, raw);
    return token ? [token] : [];
  }
  return [];
}

function scalarEquals(field: string, actual: unknown, expected: FilterScalar): boolean {
  if (typeof expected === "boolean") {
    return actual === expected;
  }
  if (typeof expected === "number") {
    const actualNum = parseNumericValue(actual);
    return actualNum !== null && actualNum === expected;
  }
  if (typeof actual !== "string") {
    return false;
  }
  return normalizeToken(field, actual) === normalizeToken(field, expected);
}

function evaluateSingleOperator(
  field: string,
  actual: unknown,
  op: keyof FilterOperatorCondition,
  expected: unknown,
  mode: "where" | "exclude_where"
): boolean {
  const present = isValuePresent(actual);

  if (op === "exists") {
    return expected === true ? present : !present;
  }

  // Missing-property semantics:
  // - exclude_where: fail-open (missing property never triggers exclusion)
  // - where: not_contains / not_contains_any pass when list is absent;
  //   all other operators fail-closed when value is absent.
  if (!present) {
    if (mode === "exclude_where") {
      return false;
    }
    return op === "not_contains" || op === "not_contains_any";
  }

  switch (op) {
    case "eq":
      return scalarEquals(field, actual, expected as FilterScalar);
    case "not_eq":
      return !scalarEquals(field, actual, expected as FilterScalar);
    case "in":
      return (expected as FilterScalar[]).some((candidate) =>
        scalarEquals(field, actual, candidate)
      );
    case "not_in":
      return !(expected as FilterScalar[]).some((candidate) =>
        scalarEquals(field, actual, candidate)
      );
    case "contains": {
      const target = normalizeToken(field, expected as string);
      return toTokenList(field, actual).includes(target);
    }
    case "contains_any": {
      const tokens = toTokenList(field, actual);
      return (expected as string[]).some((item) =>
        tokens.includes(normalizeToken(field, item))
      );
    }
    case "not_contains": {
      const target = normalizeToken(field, expected as string);
      return !toTokenList(field, actual).includes(target);
    }
    case "not_contains_any": {
      const tokens = toTokenList(field, actual);
      return !(expected as string[]).some((item) =>
        tokens.includes(normalizeToken(field, item))
      );
    }
    case "before":
    case "on_or_before":
    case "after":
    case "on_or_after": {
      const actualDate = parseCalendarDateUtc(actual);
      const expectedDate = parseCalendarDateUtc(expected);
      if (actualDate === null || expectedDate === null) {
        return false;
      }
      if (op === "before") return actualDate < expectedDate;
      if (op === "on_or_before") return actualDate <= expectedDate;
      if (op === "after") return actualDate > expectedDate;
      return actualDate >= expectedDate;
    }
    case "lt":
    case "lte":
    case "gt":
    case "gte": {
      const actualNum = parseNumericValue(actual);
      const expectedNum = expected as number;
      if (actualNum === null) {
        return false;
      }
      if (op === "lt") return actualNum < expectedNum;
      if (op === "lte") return actualNum <= expectedNum;
      if (op === "gt") return actualNum > expectedNum;
      return actualNum >= expectedNum;
    }
    default:
      return false;
  }
}

function checkWhereClause(
  clause: FilterClause | undefined,
  frontmatter: Record<string, unknown> | undefined
): string | null {
  if (!clause) {
    return null;
  }
  for (const [field, condition] of Object.entries(clause)) {
    const actual = frontmatter?.[field];
    for (const [opKey, expected] of Object.entries(condition)) {
      if (expected === undefined) continue;
      const op = opKey as keyof FilterOperatorCondition;
      if (!evaluateSingleOperator(field, actual, op, expected, "where")) {
        return `failed where ${field}.${op}`;
      }
    }
  }
  return null;
}

function checkExcludeWhereClause(
  clause: FilterClause | undefined,
  frontmatter: Record<string, unknown> | undefined
): string | null {
  if (!clause) {
    return null;
  }
  for (const [field, condition] of Object.entries(clause)) {
    const actual = frontmatter?.[field];
    for (const [opKey, expected] of Object.entries(condition)) {
      if (expected === undefined) continue;
      const op = opKey as keyof FilterOperatorCondition;
      if (evaluateSingleOperator(field, actual, op, expected, "exclude_where")) {
        return `matched exclude_where ${field}.${op}`;
      }
    }
  }
  return null;
}

function normalizePathSimple(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

/**
 * Evaluates path exclusions and frontmatter `where` / `exclude_where` rules
 * for a single ruleset, combining top-level defaults with ruleset overrides:
 * - `exclude`: union of global and ruleset path globs
 * - `where`: all global AND ruleset conditions must pass
 * - `exclude_where`: any global OR ruleset condition excludes the note
 */
export function evaluateRulesetEligibility(params: {
  filePath: string;
  frontmatter: Record<string, unknown> | undefined;
  ruleset: RulesetConfig;
  globalConfig?: Pick<DecisionsConfig, "exclude" | "where" | "exclude_where">;
  ignoredPath?: string;
}): FilterResult {
  const { filePath, frontmatter, ruleset, globalConfig, ignoredPath } = params;

  if (ignoredPath && normalizePathSimple(filePath) === normalizePathSimple(ignoredPath)) {
    return {
      eligible: false,
      reason: "excluded_path",
      detail: `is configured ruleset file "${ignoredPath}"`,
    };
  }

  const excludeGlobs = [
    ...(globalConfig?.exclude ?? []),
    ...(ruleset.exclude ?? []),
  ];
  for (const pattern of excludeGlobs) {
    if (matchGlob(pattern, filePath)) {
      return {
        eligible: false,
        reason: "excluded_path",
        detail: `matched exclude glob "${pattern}"`,
      };
    }
  }

  const globalExcludeHit = checkExcludeWhereClause(
    globalConfig?.exclude_where,
    frontmatter
  );
  if (globalExcludeHit) {
    return { eligible: false, reason: "filtered_out", detail: globalExcludeHit };
  }

  const rulesetExcludeHit = checkExcludeWhereClause(
    ruleset.exclude_where,
    frontmatter
  );
  if (rulesetExcludeHit) {
    return { eligible: false, reason: "filtered_out", detail: rulesetExcludeHit };
  }

  const globalWhereFail = checkWhereClause(globalConfig?.where, frontmatter);
  if (globalWhereFail) {
    return { eligible: false, reason: "filtered_out", detail: globalWhereFail };
  }

  const rulesetWhereFail = checkWhereClause(ruleset.where, frontmatter);
  if (rulesetWhereFail) {
    return { eligible: false, reason: "filtered_out", detail: rulesetWhereFail };
  }

  return { eligible: true };
}
