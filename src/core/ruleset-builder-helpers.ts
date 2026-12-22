import { parseCalendarDateUtc } from "./filter";
import type {
  DecisionsConfig,
  FieldRule,
  FilterClause,
  FilterOperatorCondition,
  FilterScalar,
  RulesetConfig,
} from "./types";

export const RESERVED_RULESET_IDS = [
  "model",
  "triage_mode",
  "exclude",
  "where",
  "exclude_where",
  "rulesets",
] as const;

const RESERVED_ID_SET = new Set<string>(RESERVED_RULESET_IDS);

export type GlobTarget =
  | { mode: "folder"; folder: string; includeSubfolders: boolean }
  | { mode: "custom"; pattern: string };

const SHALLOW_FOLDER_GLOB_RE = /^([^/*?{}\\]+(?:\/[^/*?{}\\]+)*)\/\*\.md$/;
const DEEP_FOLDER_GLOB_RE = /^([^/*?{}\\]+(?:\/[^/*?{}\\]+)*)\/\*\*\/\*\.md$/;

function hasDotSegment(folder: string): boolean {
  return folder.split("/").some((seg) => seg === "." || seg === ".." || seg.length === 0);
}

/**
 * Losslessly converts a ruleset glob string into either a simple folder target
 * (`folder` + `includeSubfolders`) or a verbatim `custom` pattern.
 *
 * Invariant: `serializeTargetToGlob(parseGlobToTarget(g)) === g`.
 */
export function parseGlobToTarget(glob: string): GlobTarget {
  if (glob === "*.md") {
    return { mode: "folder", folder: "", includeSubfolders: false };
  }
  if (glob === "**/*.md") {
    return { mode: "folder", folder: "", includeSubfolders: true };
  }
  if (
    glob.startsWith("/") ||
    glob.startsWith("./") ||
    glob.includes("\\") ||
    glob.includes("//")
  ) {
    return { mode: "custom", pattern: glob };
  }

  const deepMatch = glob.match(DEEP_FOLDER_GLOB_RE);
  if (deepMatch && !hasDotSegment(deepMatch[1])) {
    return { mode: "folder", folder: deepMatch[1], includeSubfolders: true };
  }

  const shallowMatch = glob.match(SHALLOW_FOLDER_GLOB_RE);
  if (shallowMatch && !hasDotSegment(shallowMatch[1])) {
    return { mode: "folder", folder: shallowMatch[1], includeSubfolders: false };
  }

  return { mode: "custom", pattern: glob };
}

export function serializeTargetToGlob(target: GlobTarget): string {
  if (target.mode === "custom") {
    return target.pattern;
  }
  const clean = target.folder.trim().replace(/^\/+|\/+$/g, "");
  if (!clean) {
    return target.includeSubfolders ? "**/*.md" : "*.md";
  }
  return target.includeSubfolders ? `${clean}/**/*.md` : `${clean}/*.md`;
}

export function describeGlobTarget(glob: string): string {
  const target = parseGlobToTarget(glob);
  if (target.mode === "custom") {
    return glob || "(custom pattern)";
  }
  if (!target.folder) {
    return target.includeSubfolders ? "Entire vault" : "Root folder";
  }
  return target.includeSubfolders ? `${target.folder} (and subfolders)` : target.folder;
}

export type FilterUiOperator =
  | "eq"
  | "not_eq"
  | "in"
  | "not_in"
  | "contains"
  | "contains_any"
  | "not_contains"
  | "not_contains_any"
  | "exists_true"
  | "exists_false"
  | "before"
  | "on_or_before"
  | "after"
  | "on_or_after"
  | "lt"
  | "lte"
  | "gt"
  | "gte";

export interface FilterOperatorMeta {
  value: FilterUiOperator;
  label: string;
  group: "Values" | "Text & Lists" | "Presence" | "Dates" | "Numbers";
  kind: "scalar" | "scalar_list" | "string" | "string_list" | "none" | "date" | "number";
  schemaOp: keyof FilterOperatorCondition;
  fixedVal?: boolean;
  placeholder?: string;
}

export const FILTER_OPERATOR_META: FilterOperatorMeta[] = [
  { value: "eq", label: "is", group: "Values", kind: "scalar", schemaOp: "eq", placeholder: "draft" },
  { value: "not_eq", label: "is not", group: "Values", kind: "scalar", schemaOp: "not_eq", placeholder: "archived" },
  { value: "in", label: "is one of", group: "Values", kind: "scalar_list", schemaOp: "in", placeholder: "draft, review" },
  { value: "not_in", label: "is not one of", group: "Values", kind: "scalar_list", schemaOp: "not_in", placeholder: "archived, done" },
  { value: "contains", label: "contains", group: "Text & Lists", kind: "string", schemaOp: "contains", placeholder: "#work" },
  { value: "not_contains", label: "does not contain", group: "Text & Lists", kind: "string", schemaOp: "not_contains", placeholder: "#private" },
  { value: "contains_any", label: "contains any of", group: "Text & Lists", kind: "string_list", schemaOp: "contains_any", placeholder: "#work, #meeting" },
  { value: "not_contains_any", label: "contains none of", group: "Text & Lists", kind: "string_list", schemaOp: "not_contains_any", placeholder: "#private, #secret" },
  { value: "exists_true", label: "is filled in", group: "Presence", kind: "none", schemaOp: "exists", fixedVal: true },
  { value: "exists_false", label: "is empty", group: "Presence", kind: "none", schemaOp: "exists", fixedVal: false },
  { value: "before", label: "is before", group: "Dates", kind: "date", schemaOp: "before", placeholder: "YYYY-MM-DD" },
  { value: "on_or_before", label: "is on or before", group: "Dates", kind: "date", schemaOp: "on_or_before", placeholder: "YYYY-MM-DD" },
  { value: "after", label: "is after", group: "Dates", kind: "date", schemaOp: "after", placeholder: "YYYY-MM-DD" },
  { value: "on_or_after", label: "is on or after", group: "Dates", kind: "date", schemaOp: "on_or_after", placeholder: "YYYY-MM-DD" },
  { value: "lt", label: "is less than", group: "Numbers", kind: "number", schemaOp: "lt", placeholder: "5" },
  { value: "lte", label: "is at most", group: "Numbers", kind: "number", schemaOp: "lte", placeholder: "5" },
  { value: "gt", label: "is greater than", group: "Numbers", kind: "number", schemaOp: "gt", placeholder: "1" },
  { value: "gte", label: "is at least", group: "Numbers", kind: "number", schemaOp: "gte", placeholder: "1" },
];

const OPERATOR_META_BY_UI = new Map<FilterUiOperator, FilterOperatorMeta>(
  FILTER_OPERATOR_META.map((m) => [m.value, m])
);

export interface FilterRow {
  id: string;
  field: string;
  uiOp: FilterUiOperator;
  value: FilterScalar | FilterScalar[] | string[] | undefined;
}

let nextFilterRowId = 1;
export function createFilterRowId(): string {
  return `fr-${nextFilterRowId++}`;
}

export function getFilterOperatorMeta(uiOp: FilterUiOperator): FilterOperatorMeta {
  return OPERATOR_META_BY_UI.get(uiOp) ?? FILTER_OPERATOR_META[0];
}

export function filterClauseToRows(clause: FilterClause | undefined): FilterRow[] {
  if (!clause) return [];
  const rows: FilterRow[] = [];
  for (const [field, cond] of Object.entries(clause)) {
    for (const [op, val] of Object.entries(cond)) {
      if (val === undefined) continue;
      if (op === "exists") {
        rows.push({
          id: createFilterRowId(),
          field,
          uiOp: val === false ? "exists_false" : "exists_true",
          value: undefined,
        });
        continue;
      }
      const cloned = Array.isArray(val) ? [...val] : val;
      rows.push({
        id: createFilterRowId(),
        field,
        uiOp: op as FilterUiOperator,
        value: cloned as FilterRow["value"],
      });
    }
  }
  return rows;
}

function isValidScalar(v: unknown): v is FilterScalar {
  return (
    typeof v === "string" ||
    (typeof v === "number" && Number.isFinite(v)) ||
    typeof v === "boolean"
  );
}

export function rowsToFilterClause(rows: FilterRow[]): {
  clause: FilterClause | undefined;
  errors: string[];
} {
  if (rows.length === 0) {
    return { clause: undefined, errors: [] };
  }

  const errors: string[] = [];
  const clause: FilterClause = {};
  const seenPairs = new Set<string>();

  for (const row of rows) {
    const field = row.field.trim();
    if (!field) {
      errors.push("Enter a property name for every filter row.");
      continue;
    }

    const meta = getFilterOperatorMeta(row.uiOp);
    const pairKey = `${field}\0${meta.schemaOp}`;
    if (seenPairs.has(pairKey)) {
      errors.push(
        `"${field}" already has a "${meta.schemaOp}" filter — combine values with "is one of" / "contains any of" instead.`
      );
      continue;
    }
    seenPairs.add(pairKey);

    if (!clause[field]) {
      clause[field] = {};
    }
    const cond = clause[field];

    switch (meta.schemaOp) {
      case "exists":
        cond.exists = meta.fixedVal ?? true;
        break;
      case "eq":
      case "not_eq":
        if (!isValidScalar(row.value) || (typeof row.value === "string" && !row.value.trim())) {
          errors.push(`"${field}" (${meta.label}) needs a value.`);
        } else {
          cond[meta.schemaOp] = row.value;
        }
        break;
      case "in":
      case "not_in":
        if (!Array.isArray(row.value) || row.value.length === 0) {
          errors.push(`"${field}" (${meta.label}) needs at least one value.`);
        } else if (!row.value.every(isValidScalar)) {
          errors.push(`"${field}" (${meta.label}) values must be text, numbers, or true/false.`);
        } else {
          cond[meta.schemaOp] = [...row.value] as FilterScalar[];
        }
        break;
      case "contains":
      case "not_contains":
        if (typeof row.value !== "string" || !row.value.trim()) {
          errors.push(`"${field}" (${meta.label}) needs a value.`);
        } else {
          cond[meta.schemaOp] = row.value.trim();
        }
        break;
      case "contains_any":
      case "not_contains_any": {
        if (!Array.isArray(row.value) || row.value.length === 0) {
          errors.push(`"${field}" (${meta.label}) needs at least one value.`);
        } else {
          const cleaned = row.value
            .map((v) => String(v).trim())
            .filter((v) => v.length > 0);
          if (cleaned.length === 0) {
            errors.push(`"${field}" (${meta.label}) needs at least one non-empty value.`);
          } else {
            cond[meta.schemaOp] = cleaned;
          }
        }
        break;
      }
      case "before":
      case "on_or_before":
      case "after":
      case "on_or_after": {
        const raw = typeof row.value === "string" ? row.value.trim() : "";
        if (!raw || parseCalendarDateUtc(raw) === null) {
          errors.push(`"${field}" (${meta.label}) needs a valid YYYY-MM-DD date.`);
        } else {
          cond[meta.schemaOp] = raw;
        }
        break;
      }
      case "lt":
      case "lte":
      case "gt":
      case "gte": {
        const num =
          typeof row.value === "number"
            ? row.value
            : typeof row.value === "string" && row.value.trim() !== ""
              ? Number(row.value)
              : Number.NaN;
        if (!Number.isFinite(num)) {
          errors.push(`"${field}" (${meta.label}) needs a valid number.`);
        } else {
          cond[meta.schemaOp] = num;
        }
        break;
      }
    }
  }

  // Contradictory range validation
  for (const [field, cond] of Object.entries(clause)) {
    const afterMs = cond.after !== undefined ? parseCalendarDateUtc(cond.after) : null;
    const onOrAfterMs =
      cond.on_or_after !== undefined ? parseCalendarDateUtc(cond.on_or_after) : null;
    const beforeMs = cond.before !== undefined ? parseCalendarDateUtc(cond.before) : null;
    const onOrBeforeMs =
      cond.on_or_before !== undefined ? parseCalendarDateUtc(cond.on_or_before) : null;

    if (
      (afterMs !== null && beforeMs !== null && afterMs >= beforeMs) ||
      (afterMs !== null && onOrBeforeMs !== null && afterMs >= onOrBeforeMs) ||
      (onOrAfterMs !== null && beforeMs !== null && onOrAfterMs >= beforeMs) ||
      (onOrAfterMs !== null && onOrBeforeMs !== null && onOrAfterMs > onOrBeforeMs)
    ) {
      errors.push(`"${field}" has a contradictory date range.`);
    }

    if (
      (cond.gt !== undefined && cond.lt !== undefined && cond.gt >= cond.lt) ||
      (cond.gt !== undefined && cond.lte !== undefined && cond.gt >= cond.lte) ||
      (cond.gte !== undefined && cond.lt !== undefined && cond.gte >= cond.lt) ||
      (cond.gte !== undefined && cond.lte !== undefined && cond.gte > cond.lte)
    ) {
      errors.push(`"${field}" has a contradictory numeric range.`);
    }
  }

  return {
    clause: Object.keys(clause).length > 0 ? clause : undefined,
    errors,
  };
}

/**
 * Formats a scalar value for display inside a text input while distinguishing
 * strings from numbers/booleans cleanly when edited.
 */
export function parseTypedScalarInput(raw: string, preserveString = false): FilterScalar {
  const trimmed = raw.trim();
  if (preserveString) return raw;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  return trimmed;
}

export function serializeScalarListForInput(value: FilterRow["value"]): string {
  if (!Array.isArray(value)) return "";
  return value.map((item) => String(item)).join(", ");
}

function normalizeSemanticField(rule: FieldRule): Record<string, unknown> {
  if (rule.type === "noul") {
    const t = rule.criteria?.true_description?.trim() ?? "";
    const f = rule.criteria?.false_description?.trim() ?? "";
    const criteria = t || f ? { true_description: t, false_description: f } : null;
    return {
      type: "noul",
      instructions: rule.instructions.trim(),
      criteria,
    };
  }
  if (rule.type === "choice") {
    const entries = Object.entries(rule.criteria)
      .map(([k, v]) => [k, v.trim()] as const)
      .sort(([a], [b]) => a.localeCompare(b));
    return {
      type: "choice",
      instructions: rule.instructions.trim(),
      criteria: entries,
    };
  }
  return {
    type: "score",
    instructions: rule.instructions.trim(),
    criteria: rule.criteria.map((lvl) => lvl.trim()),
  };
}

function semanticFingerprint(rs: RulesetConfig): string {
  const fields = Object.entries(rs.fields)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => [k, normalizeSemanticField(v)]);

  const tagCandidates = rs.tag_rules
    ? Object.entries(rs.tag_rules.candidates)
        .map(([k, v]) => [k, v.trim()] as const)
        .sort(([a], [b]) => a.localeCompare(b))
    : null;

  return JSON.stringify({ fields, tagCandidates });
}

/**
 * Returns true if semantic classification meaning changed relative to `before`
 * AND `after.version` has not already been bumped above `before.version`.
 */
export function hasSemanticRulesetChange(
  before: RulesetConfig,
  after: RulesetConfig
): boolean {
  if (after.version > before.version) {
    return false;
  }
  return semanticFingerprint(before) !== semanticFingerprint(after);
}

export function validateRulesetId(id: string): string | null {
  const trimmed = id.trim();
  if (!trimmed) {
    return "Rule ID cannot be empty.";
  }
  if (RESERVED_ID_SET.has(trimmed)) {
    return `"${trimmed}" is a reserved global key and cannot be used as a rule ID.`;
  }
  if (trimmed.includes("@v") || trimmed.includes(":")) {
    return `Rule ID "${trimmed}" cannot contain "@v" or ":" (reserved for decisions_state stamps).`;
  }
  return null;
}

export function slugifyRuleTitle(title: string): string {
  const slug = title
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug || RESERVED_ID_SET.has(slug)) {
    return slug ? `${slug}-rule` : "new-rule";
  }
  return slug;
}

export const STARTER_PRESET_IDS = [
  "daily-notes",
  "inbox-triage",
  "publish-guard",
  "blank",
] as const;

export type StarterPresetId = (typeof STARTER_PRESET_IDS)[number];

export interface StarterPreset {
  id: string;
  title: string;
  description: string;
  subtitle: string;
  config: RulesetConfig;
}

export function buildPresetRuleset(presetId: StarterPresetId): StarterPreset {
  switch (presetId) {
    case "daily-notes":
      return {
        id: "daily-notes",
        title: "Daily Notes",
        subtitle: "Theme, mood rating, and open blockers",
        description: "Classifies daily notes into a main theme, mood score, and live blocker flag.",
        config: {
          glob: "Private/daily_notes/*.md",
          version: 1,
          auto_apply_threshold: 0.85,
          fields: {
            primary_theme: {
              type: "choice",
              write_mode: "fill_if_empty",
              instructions: "Pick the main theme of this daily note.",
              criteria: {
                work: "Mostly job, engineering, or meetings",
                health: "Mostly exercise, sleep, medical, or nutrition",
                personal: "Family, errands, hobbies, or reflection",
                learning: "Reading, courses, or research",
              },
            },
            mood: {
              type: "score",
              write_mode: "fill_if_empty",
              instructions: "Rate overall mood from the tone and events.",
              criteria: [
                "1 - Very low",
                "2 - Low",
                "3 - Neutral",
                "4 - Good",
                "5 - Great",
              ],
            },
            has_open_blockers: {
              type: "noul",
              write_mode: "update",
              instructions: "Does the note mention an unresolved blocker or stuck task?",
            },
          },
        },
      };

    case "inbox-triage":
      return {
        id: "inbox-triage",
        title: "Inbox Triage",
        subtitle: "Sort into areas, urgency, and auto-tags",
        description: "Run-once classification and controlled multi-label tagging for incoming captures.",
        config: {
          glob: "Inbox/*.md",
          version: 1,
          track_body_hash: false,
          auto_apply_threshold: 0.9,
          fields: {
            target_area: {
              type: "choice",
              write_mode: "fill_if_empty",
              instructions: "Which PARA area does this note belong to?",
              criteria: {
                Projects: "Tied to an active deliverable with a deadline or outcome",
                Areas: "Ongoing responsibility (health, finances, career, home)",
                Resources: "Reference material, articles, how-tos, or general interest",
                Archive: "Completed, obsolete, or no longer relevant",
              },
            },
            actionability: {
              type: "score",
              write_mode: "update",
              instructions: "How immediately actionable is this note?",
              criteria: [
                "0 - Pure reference, no action needed",
                "1 - Someday/maybe idea",
                "2 - Concrete next step needed this week",
                "3 - Urgent / time-sensitive",
              ],
            },
          },
          tag_rules: {
            threshold: 0.8,
            write_mode: "append_tags",
            candidates: {
              "#idea": "Proposes a new project, product, or experiment",
              "#decision": "Records a choice made or options being weighed",
              "#person": "Primarily about a specific person or relationship",
              "#howto": "Step-by-step instructions, commands, or troubleshooting",
              "#buy": "Something to purchase or compare before buying",
            },
          },
        },
      };

    case "publish-guard":
      return {
        id: "publish-guard",
        title: "Publish Safety Check",
        subtitle: "Catch private info, names, or secrets before sharing",
        description: "Asymmetric low-threshold safety checks before publishing notes publicly.",
        config: {
          glob: "Public/**/*.md",
          version: 1,
          fields: {
            contains_pii: {
              type: "noul",
              flag_above: 0.15,
              write_mode: "update",
              instructions:
                "Contains personal addresses, phone numbers, emails, or financial/medical details?",
            },
            mentions_private_names: {
              type: "noul",
              flag_above: 0.2,
              write_mode: "update",
              instructions:
                "Names private individuals (colleagues, friends, family) in non-public context?",
            },
            work_confidential: {
              type: "noul",
              flag_above: 0.15,
              write_mode: "update",
              instructions:
                "Contains internal employer metrics, unreleased plans, or proprietary details?",
            },
            contains_secrets: {
              type: "noul",
              flag_above: 0.1,
              write_mode: "update",
              instructions: "Looks like an API key, token, password, or private URL?",
            },
            has_broken_private_context: {
              type: "noul",
              flag_above: 0.7,
              write_mode: "update",
              instructions:
                "Relies on unexplained private wikilinks or TODOs that would confuse outside readers?",
            },
          },
        },
      };

    case "blank":
      return {
        id: "new-rule",
        title: "New Rule",
        subtitle: "One blank property to customize",
        description: "Describe what this rule helps organize.",
        config: {
          glob: "Notes/*.md",
          version: 1,
          auto_apply_threshold: 0.85,
          fields: {
            category: {
              type: "choice",
              write_mode: "fill_if_empty",
              instructions: "Pick the main category for this note.",
              criteria: {
                concept: "Explains a general idea or mental model",
                project: "Tracks active work with a concrete outcome",
              },
            },
          },
        },
      };
  }
}

export interface BuilderValidationIssue {
  target: "defaults" | "rule";
  rulesetId?: string;
  tab?: "notes" | "props" | "tags";
  fieldKey?: string;
  openAdvanced?: boolean;
  openFilters?: boolean;
  label: string;
  message: string;
}

export function validateBuilderConfig(
  config: DecisionsConfig,
  titles?: Record<string, string>
): BuilderValidationIssue[] {
  const issues: BuilderValidationIssue[] = [];

  if (config.model !== undefined && !config.model.trim()) {
    issues.push({
      target: "defaults",
      openAdvanced: true,
      label: "Vault Defaults → AI Model",
      message: "Choose an AI model in Advanced Vault Settings.",
    });
  }

  const entries = Object.entries(config.rulesets);
  if (entries.length === 0) {
    issues.push({
      target: "defaults",
      label: "Your Rules",
      message: "Add at least one rule before saving.",
    });
    return issues;
  }

  for (const [rulesetId, rs] of entries) {
    const title = titles?.[rulesetId] || rulesetId || "Untitled rule";
    const idErr = validateRulesetId(rulesetId);
    if (idErr) {
      issues.push({
        target: "rule",
        rulesetId,
        tab: "notes",
        openAdvanced: true,
        label: `${title} → Rule ID`,
        message: idErr,
      });
    }

    if (!rs.glob.trim()) {
      issues.push({
        target: "rule",
        rulesetId,
        tab: "notes",
        label: `${title} → Folder`,
        message: "Choose a folder or path pattern for this rule.",
      });
    }

    if (!Number.isInteger(rs.version) || rs.version < 1) {
      issues.push({
        target: "rule",
        rulesetId,
        tab: "notes",
        openAdvanced: true,
        label: `${title} → Re-check version`,
        message: "Version must be a whole number of 1 or higher.",
      });
    }

    if (
      rs.auto_apply_threshold !== undefined &&
      (!Number.isFinite(rs.auto_apply_threshold) ||
        rs.auto_apply_threshold < 0 ||
        rs.auto_apply_threshold > 1)
    ) {
      issues.push({
        target: "rule",
        rulesetId,
        tab: "notes",
        label: `${title} → Confidence`,
        message: "Confidence threshold must be between 0% and 100%.",
      });
    }

    const fieldEntries = Object.entries(rs.fields);
    if (fieldEntries.length === 0 && !rs.tag_rules) {
      issues.push({
        target: "rule",
        rulesetId,
        tab: "props",
        label: title,
        message: "Add at least one property or turn on Auto-Tags.",
      });
    }

    for (const [fieldKey, field] of fieldEntries) {
      const propLabel = `${title} → ${fieldKey || "Property"}`;
      if (!fieldKey.trim()) {
        issues.push({
          target: "rule",
          rulesetId,
          tab: "props",
          fieldKey,
          label: propLabel,
          message: "Give this property a name.",
        });
      }
      if (!field.instructions.trim()) {
        issues.push({
          target: "rule",
          rulesetId,
          tab: "props",
          fieldKey,
          label: propLabel,
          message: "Tell AI what to look for.",
        });
      }
      if (field.type === "choice") {
        const optEntries = Object.entries(field.criteria);
        if (optEntries.length < 2) {
          issues.push({
            target: "rule",
            rulesetId,
            tab: "props",
            fieldKey,
            label: propLabel,
            message: "Single choice needs at least 2 options.",
          });
        } else if (optEntries.length > 255) {
          issues.push({
            target: "rule",
            rulesetId,
            tab: "props",
            fieldKey,
            label: propLabel,
            message: "Single choice supports at most 255 options.",
          });
        }
        for (const [optKey, desc] of optEntries) {
          if (!optKey.trim()) {
            issues.push({
              target: "rule",
              rulesetId,
              tab: "props",
              fieldKey,
              label: propLabel,
              message: "One of the choice values is blank.",
            });
          }
          if (!desc.trim()) {
            issues.push({
              target: "rule",
              rulesetId,
              tab: "props",
              fieldKey,
              label: propLabel,
              message: `Add a short description for "${optKey || "option"}".`,
            });
          }
        }
      } else if (field.type === "score") {
        if (field.criteria.length < 2) {
          issues.push({
            target: "rule",
            rulesetId,
            tab: "props",
            fieldKey,
            label: propLabel,
            message: "Rating scale needs at least 2 levels.",
          });
        } else if (field.criteria.length > 255) {
          issues.push({
            target: "rule",
            rulesetId,
            tab: "props",
            fieldKey,
            label: propLabel,
            message: "Rating scale supports at most 255 levels.",
          });
        }
        field.criteria.forEach((lvl) => {
          if (!lvl.trim()) {
            issues.push({
              target: "rule",
              rulesetId,
              tab: "props",
              fieldKey,
              label: propLabel,
              message: "One of the rating levels is blank.",
            });
          }
        });
      }
    }

    if (rs.tag_rules) {
      const tagEntries = Object.entries(rs.tag_rules.candidates);
      if (tagEntries.length === 0) {
        issues.push({
          target: "rule",
          rulesetId,
          tab: "tags",
          label: `${title} → Auto-Tags`,
          message: "Add at least one tag or turn Auto-Tags off.",
        });
      }
      for (const [tag, desc] of tagEntries) {
        if (!tag.trim()) {
          issues.push({
            target: "rule",
            rulesetId,
            tab: "tags",
            label: `${title} → Auto-Tags`,
            message: "One of the tag names is blank.",
          });
        }
        if (!desc.trim()) {
          issues.push({
            target: "rule",
            rulesetId,
            tab: "tags",
            label: `${title} → Auto-Tags`,
            message: `Describe when to add "${tag || "this tag"}".`,
          });
        }
      }
    }
  }

  return issues;
}
