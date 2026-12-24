import { matchGlob } from "./glob";
import type {
  BulkTimeRange,
  DecisionsConfig,
  FilterClause,
  FilterOperatorCondition,
  FilterScalar,
  RulesetConfig,
  TimeRangeDateSource,
  WhereFilterMode,
} from "./types";

export type FilterSkipReason = "excluded_path" | "filtered_out";

export type FilterResult =
  | { eligible: true }
  | { eligible: false; reason: FilterSkipReason; detail: string };

export type FilterFailureKind =
  | "excluded_path"
  | "exclude_where"
  | "missing_field"
  | "value_mismatch";

export interface FilterFailureDetail {
  kind: FilterFailureKind;
  field?: string;
  op?: keyof FilterOperatorCondition;
  expected?: unknown;
  detail: string;
  label: string;
}

export type DetailedFilterResult =
  | { eligible: true; failures: [] }
  | {
      eligible: false;
      reason: FilterSkipReason;
      detail: string;
      failures: FilterFailureDetail[];
    };

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|([+-])(\d{2}):?(\d{2}))?$/;
const RELATIVE_DATE_RE = /^([+-])(\d+)([dwmy])$/i;
const FILENAME_DATE_RE = /(?:^|[^0-9])(\d{4}-\d{2}-\d{2})(?:[^0-9]|$)/;
const WIKILINK_RE = /^\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]$/;
const NUMBER_STR_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
export const DEFAULT_AUTO_DATE_FIELDS = [
  "date",
  "created",
  "file-created",
  "created_at",
  "date_created",
] as const;

function utcDayFromMs(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function addUtcMonthsClamped(
  year: number,
  month: number,
  day: number,
  deltaMonths: number
): number {
  const totalMonths = year * 12 + month + deltaMonths;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12;
  const daysInMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  return Date.UTC(targetYear, targetMonth, Math.min(day, daysInMonth));
}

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
 * Parses a YYYY-MM-DD string, ISO datetime string, Date object, or relative date
 * string (`"today"`, `"yesterday"`, `"-7d"`, `"-30d"`, `"-2w"`, `"-3m"`, `"-1y"`,
 * `"+7d"`) into a UTC calendar-day epoch timestamp (ms at 00:00:00 UTC). Returns
 * null for any malformed or impossible calendar date so invalid values never
 * satisfy date comparisons via lexicographical ordering.
 */
export function parseCalendarDateUtc(value: unknown, nowMs?: number): number | null {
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
  const lower = trimmed.toLowerCase();
  if (lower === "today") {
    return utcDayFromMs(nowMs ?? Date.now());
  }
  if (lower === "yesterday") {
    return utcDayFromMs(nowMs ?? Date.now()) - MS_PER_DAY;
  }
  const relMatch = trimmed.match(RELATIVE_DATE_RE);
  if (relMatch) {
    const sign = relMatch[1] === "-" ? -1 : 1;
    const amount = Number(relMatch[2]);
    const unit = relMatch[3].toLowerCase();
    const baseMs = utcDayFromMs(nowMs ?? Date.now());
    const baseDate = new Date(baseMs);
    if (unit === "d") {
      return baseMs + sign * amount * MS_PER_DAY;
    }
    if (unit === "w") {
      return baseMs + sign * amount * 7 * MS_PER_DAY;
    }
    if (unit === "m") {
      return addUtcMonthsClamped(
        baseDate.getUTCFullYear(),
        baseDate.getUTCMonth(),
        baseDate.getUTCDate(),
        sign * amount
      );
    }
    if (unit === "y") {
      return addUtcMonthsClamped(
        baseDate.getUTCFullYear(),
        baseDate.getUTCMonth(),
        baseDate.getUTCDate(),
        sign * amount * 12
      );
    }
    return null;
  }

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

/**
 * Extracts and validates a `YYYY-MM-DD` calendar date from a note's basename.
 */
export function extractFilenameDateUtc(filePath: string): number | null {
  const normalized = filePath.replace(/\\/g, "/");
  const baseName = normalized.split("/").pop() ?? normalized;
  const stem = baseName.replace(/\.[^.]+$/, "");
  const match = stem.match(FILENAME_DATE_RE);
  if (!match) {
    return null;
  }
  return parseCalendarDateUtc(match[1]);
}

function resolveFrontmatterDateUtc(
  frontmatter: Record<string, unknown> | undefined,
  frontmatterField?: string,
  dateFields?: readonly string[]
): number | null {
  if (!frontmatter) {
    return null;
  }
  const explicit = frontmatterField?.trim();
  if (explicit) {
    return parseCalendarDateUtc(frontmatter[explicit]);
  }
  const candidates =
    dateFields && dateFields.length > 0 ? dateFields : DEFAULT_AUTO_DATE_FIELDS;
  for (const key of candidates) {
    const parsed = parseCalendarDateUtc(frontmatter[key]);
    if (parsed !== null) {
      return parsed;
    }
  }
  return null;
}

/**
 * Resolves a note's UTC calendar-day timestamp from filename, frontmatter,
 * file modified time, or the default `auto` fallback ladder:
 * filename `YYYY-MM-DD` -> frontmatter (`dateFields` or `DEFAULT_AUTO_DATE_FIELDS`) -> `mtime`.
 */
export function resolveNoteDateUtc(params: {
  filePath: string;
  frontmatter?: Record<string, unknown>;
  fileMtime?: number;
  source?: TimeRangeDateSource;
  frontmatterField?: string;
  dateFields?: readonly string[];
}): number | null {
  const source = params.source ?? "auto";
  const mtimeUtc =
    typeof params.fileMtime === "number" && Number.isFinite(params.fileMtime)
      ? utcDayFromMs(params.fileMtime)
      : null;

  if (source === "filename") {
    return extractFilenameDateUtc(params.filePath);
  }
  if (source === "frontmatter") {
    return resolveFrontmatterDateUtc(
      params.frontmatter,
      params.frontmatterField,
      params.dateFields
    );
  }
  if (source === "mtime") {
    return mtimeUtc;
  }

  // auto: filename -> frontmatter -> mtime
  return (
    extractFilenameDateUtc(params.filePath) ??
    resolveFrontmatterDateUtc(
      params.frontmatter,
      params.frontmatterField,
      params.dateFields
    ) ??
    mtimeUtc
  );
}

/**
 * Checks whether a note falls within a bulk dry-run `BulkTimeRange`.
 */
export function matchesBulkTimeRange(params: {
  filePath: string;
  frontmatter?: Record<string, unknown>;
  fileMtime?: number;
  range?: BulkTimeRange;
  dateFields?: readonly string[];
  nowMs?: number;
}): boolean {
  const { range } = params;
  if (!range || range.preset === "all") {
    return true;
  }

  const todayUtc = utcDayFromMs(params.nowMs ?? Date.now());
  let startUtc: number | null = null;
  let endUtc: number | null = null;

  switch (range.preset) {
    case "last_7d":
      startUtc = todayUtc - 7 * MS_PER_DAY;
      endUtc = todayUtc;
      break;
    case "last_30d":
      startUtc = todayUtc - 30 * MS_PER_DAY;
      endUtc = todayUtc;
      break;
    case "last_90d":
      startUtc = todayUtc - 90 * MS_PER_DAY;
      endUtc = todayUtc;
      break;
    case "this_year": {
      const year = new Date(todayUtc).getUTCFullYear();
      startUtc = Date.UTC(year, 0, 1);
      endUtc = Date.UTC(year, 11, 31);
      break;
    }
    case "custom":
      startUtc = range.from ? parseCalendarDateUtc(range.from, params.nowMs) : null;
      endUtc = range.to ? parseCalendarDateUtc(range.to, params.nowMs) : null;
      if (startUtc === null && endUtc === null) {
        return true;
      }
      break;
  }

  const noteUtc = resolveNoteDateUtc({
    filePath: params.filePath,
    frontmatter: params.frontmatter,
    fileMtime: params.fileMtime,
    source: range.source,
    frontmatterField: range.frontmatterField,
    dateFields: params.dateFields,
  });
  if (noteUtc === null) {
    return false;
  }
  if (startUtc !== null && noteUtc < startUtc) {
    return false;
  }
  if (endUtc !== null && noteUtc > endUtc) {
    return false;
  }
  return true;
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

function resolveFilterFieldValue(
  field: string,
  context: {
    filePath: string;
    frontmatter: Record<string, unknown> | undefined;
    fileMtime?: number;
    dateFields?: readonly string[];
  }
): unknown {
  if (field === "file.date") {
    const resolved = resolveNoteDateUtc({
      filePath: context.filePath,
      frontmatter: context.frontmatter,
      fileMtime: context.fileMtime,
      source: "auto",
      dateFields: context.dateFields,
    });
    return resolved !== null ? new Date(resolved) : undefined;
  }
  if (field === "file.mtime") {
    const resolved = resolveNoteDateUtc({
      filePath: context.filePath,
      frontmatter: context.frontmatter,
      fileMtime: context.fileMtime,
      source: "mtime",
    });
    return resolved !== null ? new Date(resolved) : undefined;
  }
  if (field === "file.filename_date") {
    const resolved = extractFilenameDateUtc(context.filePath);
    return resolved !== null ? new Date(resolved) : undefined;
  }
  return context.frontmatter?.[field];
}

function evaluateSingleOperator(
  field: string,
  actual: unknown,
  op: keyof FilterOperatorCondition,
  expected: unknown,
  mode: "where" | "exclude_where",
  nowMs?: number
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
      const actualDate = parseCalendarDateUtc(actual, nowMs);
      const expectedDate = parseCalendarDateUtc(expected, nowMs);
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
  context: {
    filePath: string;
    frontmatter: Record<string, unknown> | undefined;
    fileMtime?: number;
    dateFields?: readonly string[];
    nowMs?: number;
  }
): string | null {
  if (!clause) {
    return null;
  }
  for (const [field, condition] of Object.entries(clause)) {
    const actual = resolveFilterFieldValue(field, context);
    for (const [opKey, expected] of Object.entries(condition)) {
      if (expected === undefined) continue;
      const op = opKey as keyof FilterOperatorCondition;
      if (!evaluateSingleOperator(field, actual, op, expected, "where", context.nowMs)) {
        return `failed where ${field}.${op}`;
      }
    }
  }
  return null;
}

function checkExcludeWhereClause(
  clause: FilterClause | undefined,
  context: {
    filePath: string;
    frontmatter: Record<string, unknown> | undefined;
    fileMtime?: number;
    dateFields?: readonly string[];
    nowMs?: number;
  }
): string | null {
  if (!clause) {
    return null;
  }
  for (const [field, condition] of Object.entries(clause)) {
    const actual = resolveFilterFieldValue(field, context);
    for (const [opKey, expected] of Object.entries(condition)) {
      if (expected === undefined) continue;
      const op = opKey as keyof FilterOperatorCondition;
      if (
        evaluateSingleOperator(
          field,
          actual,
          op,
          expected,
          "exclude_where",
          context.nowMs
        )
      ) {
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
  globalConfig?: Pick<DecisionsConfig, "exclude" | "where" | "exclude_where" | "date_fields">;
  ignoredPath?: string;
  fileMtime?: number;
  nowMs?: number;
  extraWhere?: FilterClause;
  whereMode?: WhereFilterMode;
}): FilterResult {
  const {
    filePath,
    frontmatter,
    ruleset,
    globalConfig,
    ignoredPath,
    fileMtime,
    nowMs,
    extraWhere,
    whereMode,
  } = params;
  const filterContext = {
    filePath,
    frontmatter,
    fileMtime,
    dateFields: globalConfig?.date_fields,
    nowMs,
  };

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
    filterContext
  );
  if (globalExcludeHit) {
    return { eligible: false, reason: "filtered_out", detail: globalExcludeHit };
  }

  const rulesetExcludeHit = checkExcludeWhereClause(
    ruleset.exclude_where,
    filterContext
  );
  if (rulesetExcludeHit) {
    return { eligible: false, reason: "filtered_out", detail: rulesetExcludeHit };
  }

  const mode = whereMode ?? "and";
  if (mode === "and") {
    const globalWhereFail = checkWhereClause(globalConfig?.where, filterContext);
    if (globalWhereFail) {
      return { eligible: false, reason: "filtered_out", detail: globalWhereFail };
    }

    const rulesetWhereFail = checkWhereClause(ruleset.where, filterContext);
    if (rulesetWhereFail) {
      return { eligible: false, reason: "filtered_out", detail: rulesetWhereFail };
    }
  }

  if (mode === "and" || mode === "replace") {
    const extraWhereFail = checkWhereClause(extraWhere, filterContext);
    if (extraWhereFail) {
      return { eligible: false, reason: "filtered_out", detail: extraWhereFail };
    }
  }

  return { eligible: true };
}

function formatExpectedValue(expected: unknown): string {
  if (Array.isArray(expected)) {
    return `[${expected.map((v) => String(v)).join(", ")}]`;
  }
  return String(expected);
}

function formatWhereMismatchLabel(
  field: string,
  op: keyof FilterOperatorCondition,
  expected: unknown
): string {
  const val = formatExpectedValue(expected);
  switch (op) {
    case "eq":
      return `${field} != ${val}`;
    case "not_eq":
      return `${field} == ${val}`;
    case "in":
      return `${field} not in ${val}`;
    case "not_in":
      return `${field} in ${val}`;
    case "contains":
      return `${field} missing ${val}`;
    case "contains_any":
      return `${field} missing any of ${val}`;
    case "not_contains":
      return `${field} contains ${val}`;
    case "not_contains_any":
      return `${field} contains ${val}`;
    case "exists":
      return expected === true ? `missing ${field}` : `${field} already exists`;
    case "lt":
      return `${field} >= ${val}`;
    case "lte":
      return `${field} > ${val}`;
    case "gt":
      return `${field} <= ${val}`;
    case "gte":
      return `${field} < ${val}`;
    case "before":
      return `${field} not before ${val}`;
    case "on_or_before":
      return `${field} after ${val}`;
    case "after":
      return `${field} not after ${val}`;
    case "on_or_after":
      return `${field} before ${val}`;
    default:
      return `${field}.${op} failed`;
  }
}

function formatExcludeWhereLabel(
  field: string,
  op: keyof FilterOperatorCondition,
  expected: unknown
): string {
  const val = formatExpectedValue(expected);
  switch (op) {
    case "eq":
      return `excluded: ${field} == ${val}`;
    case "in":
      return `excluded: ${field} in ${val}`;
    case "contains":
    case "contains_any":
      return `excluded: ${field} contains ${val}`;
    case "exists":
      return expected === true ? `excluded: ${field} exists` : `excluded: ${field} missing`;
    default:
      return `excluded: ${field}.${op} ${val}`;
  }
}

function collectExcludeWhereFailures(
  clause: FilterClause | undefined,
  context: {
    filePath: string;
    frontmatter: Record<string, unknown> | undefined;
    fileMtime?: number;
    dateFields?: readonly string[];
    nowMs?: number;
  },
  out: FilterFailureDetail[]
): void {
  if (!clause) {
    return;
  }
  for (const [field, condition] of Object.entries(clause)) {
    const actual = resolveFilterFieldValue(field, context);
    for (const [opKey, expected] of Object.entries(condition)) {
      if (expected === undefined) continue;
      const op = opKey as keyof FilterOperatorCondition;
      if (
        evaluateSingleOperator(
          field,
          actual,
          op,
          expected,
          "exclude_where",
          context.nowMs
        )
      ) {
        out.push({
          kind: "exclude_where",
          field,
          op,
          expected,
          detail: `matched exclude_where ${field}.${op}`,
          label: formatExcludeWhereLabel(field, op, expected),
        });
      }
    }
  }
}

function collectWhereFailures(
  clause: FilterClause | undefined,
  context: {
    filePath: string;
    frontmatter: Record<string, unknown> | undefined;
    fileMtime?: number;
    dateFields?: readonly string[];
    nowMs?: number;
  },
  out: FilterFailureDetail[],
  seenMissingFields: Set<string>
): void {
  if (!clause) {
    return;
  }
  for (const [field, condition] of Object.entries(clause)) {
    const actual = resolveFilterFieldValue(field, context);
    const present = isValuePresent(actual);
    for (const [opKey, expected] of Object.entries(condition)) {
      if (expected === undefined) continue;
      const op = opKey as keyof FilterOperatorCondition;
      if (!evaluateSingleOperator(field, actual, op, expected, "where", context.nowMs)) {
        const isMissing = !present && (op !== "exists" || expected === true);
        if (isMissing) {
          if (!seenMissingFields.has(field)) {
            seenMissingFields.add(field);
            out.push({
              kind: "missing_field",
              field,
              op,
              expected,
              detail: `failed where ${field}.${op}`,
              label: `missing ${field}`,
            });
          }
        } else {
          out.push({
            kind: "value_mismatch",
            field,
            op,
            expected,
            detail: `failed where ${field}.${op}`,
            label: formatWhereMismatchLabel(field, op, expected),
          });
        }
      }
    }
  }
}

/**
 * Full diagnostic variant of `evaluateRulesetEligibility` that collects all
 * failing `exclude_where` and `where` conditions and distinguishes missing
 * frontmatter properties (`missing_field`) from present properties with
 * non-matching values (`value_mismatch`).
 */
export function evaluateRulesetEligibilityDetailed(params: {
  filePath: string;
  frontmatter: Record<string, unknown> | undefined;
  ruleset: RulesetConfig;
  globalConfig?: Pick<DecisionsConfig, "exclude" | "where" | "exclude_where" | "date_fields">;
  ignoredPath?: string;
  fileMtime?: number;
  nowMs?: number;
}): DetailedFilterResult {
  const { filePath, frontmatter, ruleset, globalConfig, ignoredPath, fileMtime, nowMs } = params;
  const filterContext = {
    filePath,
    frontmatter,
    fileMtime,
    dateFields: globalConfig?.date_fields,
    nowMs,
  };

  if (ignoredPath && normalizePathSimple(filePath) === normalizePathSimple(ignoredPath)) {
    const detail = `is configured ruleset file "${ignoredPath}"`;
    return {
      eligible: false,
      reason: "excluded_path",
      detail,
      failures: [
        {
          kind: "excluded_path",
          detail,
          label: "configured ruleset file",
        },
      ],
    };
  }

  const excludeGlobs = [
    ...(globalConfig?.exclude ?? []),
    ...(ruleset.exclude ?? []),
  ];
  for (const pattern of excludeGlobs) {
    if (matchGlob(pattern, filePath)) {
      const detail = `matched exclude glob "${pattern}"`;
      return {
        eligible: false,
        reason: "excluded_path",
        detail,
        failures: [
          {
            kind: "excluded_path",
            detail,
            label: `exclude glob "${pattern}"`,
          },
        ],
      };
    }
  }

  const failures: FilterFailureDetail[] = [];
  collectExcludeWhereFailures(globalConfig?.exclude_where, filterContext, failures);
  collectExcludeWhereFailures(ruleset.exclude_where, filterContext, failures);

  const seenMissingFields = new Set<string>();
  collectWhereFailures(globalConfig?.where, filterContext, failures, seenMissingFields);
  collectWhereFailures(ruleset.where, filterContext, failures, seenMissingFields);

  if (failures.length > 0) {
    return {
      eligible: false,
      reason: "filtered_out",
      detail: failures[0].detail,
      failures,
    };
  }

  return { eligible: true, failures: [] };
}
