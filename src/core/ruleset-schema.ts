import { parse as parseYaml, parseDocument } from "yaml";
import { parseCalendarDateUtc } from "./filter";
import type {
  ChoiceFieldRule,
  DecisionsConfig,
  FieldRule,
  FilterClause,
  FilterOperatorCondition,
  FilterScalar,
  NoulFieldRule,
  RulesetConfig,
  ScoreFieldRule,
  TagRulesConfig,
  TriageMode,
  WriteMode,
} from "./types";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isProbability(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function isWriteMode(value: unknown): value is WriteMode {
  return value === "fill_if_empty" || value === "update";
}

function isTriageMode(value: unknown): value is TriageMode {
  return (
    value === "write_flags" ||
    value === "skip_flags" ||
    value === "apply_best_guess"
  );
}

function validateDescription(
  raw: unknown,
  path: string,
  errors: string[]
): string | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== "string") {
    errors.push(`${path}.description must be a string.`);
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const ALLOWED_FILTER_OPERATORS = new Set<keyof FilterOperatorCondition>([
  "eq",
  "not_eq",
  "in",
  "not_in",
  "contains",
  "contains_any",
  "not_contains",
  "not_contains_any",
  "exists",
  "before",
  "on_or_before",
  "after",
  "on_or_after",
  "lt",
  "lte",
  "gt",
  "gte",
]);

function isFilterScalar(value: unknown): value is FilterScalar {
  return (
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    typeof value === "boolean"
  );
}

function validateExcludeGlobs(
  raw: unknown,
  path: string,
  errors: string[]
): string[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    errors.push(`${path} must be an array of non-empty glob strings.`);
    return undefined;
  }
  const result: string[] = [];
  raw.forEach((entry, idx) => {
    if (typeof entry !== "string" || !entry.trim()) {
      errors.push(`${path}[${idx}] must be a non-empty string.`);
    } else {
      result.push(entry.trim());
    }
  });
  return result.length > 0 ? result : undefined;
}

export function validateFilterClause(
  raw: unknown,
  path: string,
  errors: string[]
): FilterClause | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isRecord(raw)) {
    errors.push(`${path} must be a mapping of field name -> operator object.`);
    return undefined;
  }

  const clause: FilterClause = {};
  for (const [field, rawCond] of Object.entries(raw)) {
    if (!field.trim()) {
      errors.push(`${path} contains an empty field name.`);
      continue;
    }
    const fieldPath = `${path}.${field}`;
    if (field === "$date" || field === "$filename_date" || field === "$mtime") {
      errors.push(
        `${fieldPath}: "${field}" was replaced by "file.${field.slice(1)}" (Obsidian Bases syntax).`
      );
      continue;
    }
    if (!isRecord(rawCond) || Object.keys(rawCond).length === 0) {
      errors.push(`${fieldPath} must be a non-empty operator object.`);
      continue;
    }

    const cond: FilterOperatorCondition = {};
    for (const [op, val] of Object.entries(rawCond)) {
      const opPath = `${fieldPath}.${op}`;
      if (!ALLOWED_FILTER_OPERATORS.has(op as keyof FilterOperatorCondition)) {
        errors.push(`${opPath} uses unknown filter operator "${op}".`);
        continue;
      }

      switch (op) {
        case "eq":
        case "not_eq":
          if (!isFilterScalar(val)) {
            errors.push(`${opPath} must be a string, number, or boolean.`);
          } else {
            cond[op] = val;
          }
          break;
        case "in":
        case "not_in":
          if (!Array.isArray(val) || val.length === 0) {
            errors.push(`${opPath} must be a non-empty array of scalars.`);
          } else if (!val.every(isFilterScalar)) {
            errors.push(`${opPath} entries must be strings, numbers, or booleans.`);
          } else {
            cond[op] = val;
          }
          break;
        case "contains":
        case "not_contains":
          if (typeof val !== "string" || !val.trim()) {
            errors.push(`${opPath} must be a non-empty string.`);
          } else {
            cond[op] = val.trim();
          }
          break;
        case "contains_any":
        case "not_contains_any":
          if (!Array.isArray(val) || val.length === 0) {
            errors.push(`${opPath} must be a non-empty array of non-empty strings.`);
          } else if (!val.every((item) => typeof item === "string" && item.trim().length > 0)) {
            errors.push(`${opPath} entries must be non-empty strings.`);
          } else {
            cond[op] = val.map((item) => (item as string).trim());
          }
          break;
        case "exists":
          if (typeof val !== "boolean") {
            errors.push(`${opPath} must be a boolean.`);
          } else {
            cond.exists = val;
          }
          break;
        case "before":
        case "on_or_before":
        case "after":
        case "on_or_after": {
          const parsedDate = parseCalendarDateUtc(val);
          if (parsedDate === null) {
            errors.push(
              `${opPath} must be a valid YYYY-MM-DD, ISO date, "today", or relative offset like "-30d" (got "${String(val)}").`
            );
          } else {
            cond[op] =
              val instanceof Date
                ? val.toISOString().slice(0, 10)
                : (val as string).trim();
          }
          break;
        }
        case "lt":
        case "lte":
        case "gt":
        case "gte":
          if (typeof val !== "number" || !Number.isFinite(val)) {
            errors.push(`${opPath} must be a finite number.`);
          } else {
            cond[op] = val;
          }
          break;
      }
    }

    // Check contradictory date ranges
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
      errors.push(`${fieldPath} has a contradictory date range.`);
    }

    // Check contradictory numeric ranges
    if (
      (cond.gt !== undefined && cond.lt !== undefined && cond.gt >= cond.lt) ||
      (cond.gt !== undefined && cond.lte !== undefined && cond.gt >= cond.lte) ||
      (cond.gte !== undefined && cond.lt !== undefined && cond.gte >= cond.lt) ||
      (cond.gte !== undefined && cond.lte !== undefined && cond.gte > cond.lte)
    ) {
      errors.push(`${fieldPath} has a contradictory numeric range.`);
    }

    clause[field] = cond;
  }

  return Object.keys(clause).length > 0 ? clause : undefined;
}

function validateTagRules(
  raw: unknown,
  path: string,
  errors: string[]
): TagRulesConfig | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isRecord(raw)) {
    errors.push(`${path} must be an object.`);
    return undefined;
  }

  const description = validateDescription(raw.description, path, errors);

  let threshold: number | undefined;
  if (raw.threshold !== undefined) {
    if (!isProbability(raw.threshold)) {
      errors.push(`${path}.threshold must be a number between 0 and 1.`);
    } else {
      threshold = raw.threshold;
    }
  }

  let writeMode: "append_tags" | undefined;
  if (raw.write_mode !== undefined) {
    if (raw.write_mode !== "append_tags") {
      errors.push(`${path}.write_mode must be "append_tags".`);
    } else {
      writeMode = raw.write_mode;
    }
  }

  if (!isRecord(raw.candidates) || Object.keys(raw.candidates).length === 0) {
    errors.push(`${path}.candidates must be a non-empty map of tag -> description.`);
    return undefined;
  }

  const candidates: Record<string, string> = {};
  for (const [tag, desc] of Object.entries(raw.candidates)) {
    if (!tag.trim()) {
      errors.push(`${path}.candidates contains an empty tag key.`);
      continue;
    }
    if (typeof desc !== "string" || !desc.trim()) {
      errors.push(`${path}.candidates["${tag}"] must be a non-empty string description.`);
      continue;
    }
    candidates[tag] = desc.trim();
  }

  if (Object.keys(candidates).length === 0) {
    return undefined;
  }

  return {
    ...(description !== undefined ? { description } : {}),
    threshold,
    write_mode: writeMode,
    candidates,
  };
}

function validateFieldRule(
  raw: unknown,
  path: string,
  errors: string[]
): FieldRule | undefined {
  if (!isRecord(raw)) {
    errors.push(`${path} must be an object.`);
    return undefined;
  }

  const type = raw.type;
  if (type !== "noul" && type !== "choice" && type !== "score") {
    errors.push(`${path}.type must be "noul", "choice", or "score".`);
    return undefined;
  }

  const description = validateDescription(raw.description, path, errors);

  if (typeof raw.instructions !== "string" || !raw.instructions.trim()) {
    errors.push(`${path}.instructions must be a non-empty string.`);
  }

  let writeMode: WriteMode | undefined;
  if (raw.write_mode !== undefined) {
    if (!isWriteMode(raw.write_mode)) {
      errors.push(`${path}.write_mode must be "fill_if_empty" or "update".`);
    } else {
      writeMode = raw.write_mode;
    }
  }

  let threshold: number | undefined;
  if (raw.threshold !== undefined) {
    if (!isProbability(raw.threshold)) {
      errors.push(`${path}.threshold must be a number between 0 and 1.`);
    } else {
      threshold = raw.threshold;
    }
  }

  let triageMode: TriageMode | undefined;
  if (raw.triage_mode !== undefined) {
    if (!isTriageMode(raw.triage_mode)) {
      errors.push(
        `${path}.triage_mode must be "write_flags", "skip_flags", or "apply_best_guess".`
      );
    } else {
      triageMode = raw.triage_mode;
    }
  }

  if (raw.flag_above !== undefined) {
    errors.push(
      `${path}.flag_above is no longer supported; use threshold with standard noul evaluation instead.`
    );
  }

  if (type === "noul") {
    let criteria: NoulFieldRule["criteria"];
    if (raw.criteria !== undefined) {
      if (!isRecord(raw.criteria)) {
        errors.push(`${path}.criteria must be an object with true_description/false_description.`);
      } else {
        criteria = {};
        if (raw.criteria.true_description !== undefined) {
          if (typeof raw.criteria.true_description !== "string") {
            errors.push(`${path}.criteria.true_description must be a string.`);
          } else {
            criteria.true_description = raw.criteria.true_description;
          }
        }
        if (raw.criteria.false_description !== undefined) {
          if (typeof raw.criteria.false_description !== "string") {
            errors.push(`${path}.criteria.false_description must be a string.`);
          } else {
            criteria.false_description = raw.criteria.false_description;
          }
        }
      }
    }

    return {
      type: "noul",
      ...(description !== undefined ? { description } : {}),
      instructions: typeof raw.instructions === "string" ? raw.instructions.trim() : "",
      write_mode: writeMode,
      threshold,
      ...(triageMode !== undefined ? { triage_mode: triageMode } : {}),
      criteria,
    } satisfies NoulFieldRule;
  }

  if (type === "choice") {
    if (!isRecord(raw.criteria)) {
      errors.push(`${path}.criteria must be a map of option ID -> description with at least 2 options.`);
      return undefined;
    }
    const entries = Object.entries(raw.criteria);
    if (entries.length < 2) {
      errors.push(`${path}.criteria must contain at least 2 options.`);
    }
    if (entries.length > 255) {
      errors.push(`${path}.criteria must contain at most 255 options.`);
    }
    const criteria: Record<string, string> = {};
    for (const [opt, desc] of entries) {
      if (!opt.trim()) {
        errors.push(`${path}.criteria contains an empty option key.`);
        continue;
      }
      if (typeof desc !== "string" || !desc.trim()) {
        errors.push(`${path}.criteria["${opt}"] must be a non-empty string description.`);
        continue;
      }
      criteria[opt] = desc.trim();
    }
    return {
      type: "choice",
      ...(description !== undefined ? { description } : {}),
      instructions: typeof raw.instructions === "string" ? raw.instructions.trim() : "",
      criteria,
      write_mode: writeMode,
      threshold,
      ...(triageMode !== undefined ? { triage_mode: triageMode } : {}),
    } satisfies ChoiceFieldRule;
  }

  // score
  if (!Array.isArray(raw.criteria)) {
    errors.push(`${path}.criteria must be an array of at least 2 rubric level strings.`);
    return undefined;
  }
  if (raw.criteria.length < 2) {
    errors.push(`${path}.criteria must contain at least 2 rubric levels.`);
  }
  if (raw.criteria.length > 255) {
    errors.push(`${path}.criteria must contain at most 255 rubric levels.`);
  }
  const criteria: string[] = [];
  raw.criteria.forEach((level, idx) => {
    if (typeof level !== "string" || !level.trim()) {
      errors.push(`${path}.criteria[${idx}] must be a non-empty string.`);
    } else {
      criteria.push(level.trim());
    }
  });
  return {
    type: "score",
    ...(description !== undefined ? { description } : {}),
    instructions: typeof raw.instructions === "string" ? raw.instructions.trim() : "",
    criteria,
    write_mode: writeMode,
    threshold,
    ...(triageMode !== undefined ? { triage_mode: triageMode } : {}),
  } satisfies ScoreFieldRule;
}

function validateParsedDocument(
  raw: unknown,
  errors: string[]
): DecisionsConfig | null {
  if (!isRecord(raw)) {
    errors.push("Root YAML value must be a mapping object.");
    return null;
  }

  let model: string | undefined;
  if (raw.model !== undefined) {
    if (typeof raw.model !== "string" || !raw.model.trim()) {
      errors.push("model must be a non-empty string.");
    } else {
      model = raw.model.trim();
    }
  }

  let globalTriageMode: TriageMode | undefined;
  if (raw.triage_mode !== undefined) {
    if (!isTriageMode(raw.triage_mode)) {
      errors.push(
        'triage_mode must be "write_flags", "skip_flags", or "apply_best_guess".'
      );
    } else {
      globalTriageMode = raw.triage_mode;
    }
  }

  const globalDateFields = validateDateFields(raw.date_fields, "date_fields", errors);
  const globalExclude = validateExcludeGlobs(raw.exclude, "exclude", errors);
  const globalWhere = validateFilterClause(raw.where, "where", errors);
  const globalExcludeWhere = validateFilterClause(
    raw.exclude_where,
    "exclude_where",
    errors
  );

  if (!isRecord(raw.rulesets) || Object.keys(raw.rulesets).length === 0) {
    errors.push("rulesets must be a non-empty mapping of ruleset id -> configuration.");
    return null;
  }

  const rulesets: Record<string, RulesetConfig> = {};

  for (const [rulesetId, rawRuleset] of Object.entries(raw.rulesets)) {
    const base = `rulesets.${rulesetId}`;
    if (!rulesetId.trim()) {
      errors.push("rulesets contains an empty ruleset ID.");
      continue;
    }
    if (!isRecord(rawRuleset)) {
      errors.push(`${base} must be an object.`);
      continue;
    }

    if (typeof rawRuleset.glob !== "string" || !rawRuleset.glob.trim()) {
      errors.push(`${base}.glob must be a non-empty string.`);
    }

    if (
      rawRuleset.version !== undefined &&
      (typeof rawRuleset.version !== "number" ||
        !Number.isInteger(rawRuleset.version) ||
        rawRuleset.version < 1)
    ) {
      errors.push(`${base}.version must be a positive integer.`);
    }

    let trackBodyHash: boolean | undefined;
    if (rawRuleset.track_body_hash !== undefined) {
      if (typeof rawRuleset.track_body_hash !== "boolean") {
        errors.push(`${base}.track_body_hash must be a boolean.`);
      } else {
        trackBodyHash = rawRuleset.track_body_hash;
      }
    }

    let autoApplyThreshold: number | undefined;
    if (rawRuleset.auto_apply_threshold !== undefined) {
      if (!isProbability(rawRuleset.auto_apply_threshold)) {
        errors.push(`${base}.auto_apply_threshold must be a number between 0 and 1.`);
      } else {
        autoApplyThreshold = rawRuleset.auto_apply_threshold;
      }
    }

    let triageMode: TriageMode | undefined;
    if (rawRuleset.triage_mode !== undefined) {
      if (!isTriageMode(rawRuleset.triage_mode)) {
        errors.push(
          `${base}.triage_mode must be "write_flags", "skip_flags", or "apply_best_guess".`
        );
      } else {
        triageMode = rawRuleset.triage_mode;
      }
    }

    const fields: Record<string, FieldRule> = {};
    if (rawRuleset.fields !== undefined) {
      if (!isRecord(rawRuleset.fields)) {
        errors.push(`${base}.fields must be an object.`);
      } else {
        for (const [fieldName, rawField] of Object.entries(rawRuleset.fields)) {
          if (!fieldName.trim()) {
            errors.push(`${base}.fields contains an empty field name.`);
            continue;
          }
          const validated = validateFieldRule(rawField, `${base}.fields.${fieldName}`, errors);
          if (validated) {
            fields[fieldName] = validated;
          }
        }
      }
    }

    const tagRules = validateTagRules(rawRuleset.tag_rules, `${base}.tag_rules`, errors);

    if (Object.keys(fields).length === 0 && !tagRules) {
      errors.push(`${base} must define at least one field or tag_rules.`);
    }

    const description = validateDescription(rawRuleset.description, base, errors);
    const exclude = validateExcludeGlobs(rawRuleset.exclude, `${base}.exclude`, errors);
    const where = validateFilterClause(rawRuleset.where, `${base}.where`, errors);
    const excludeWhere = validateFilterClause(
      rawRuleset.exclude_where,
      `${base}.exclude_where`,
      errors
    );

    rulesets[rulesetId] = {
      ...(description !== undefined ? { description } : {}),
      glob: typeof rawRuleset.glob === "string" ? rawRuleset.glob.trim() : "",
      exclude,
      where,
      exclude_where: excludeWhere,
      version: typeof rawRuleset.version === "number" ? rawRuleset.version : 1,
      track_body_hash: trackBodyHash,
      auto_apply_threshold: autoApplyThreshold,
      triage_mode: triageMode,
      fields,
      tag_rules: tagRules,
    };
  }

  if (errors.length > 0) {
    return null;
  }

  return {
    model,
    triage_mode: globalTriageMode,
    ...(globalDateFields ? { date_fields: globalDateFields } : {}),
    exclude: globalExclude,
    where: globalWhere,
    exclude_where: globalExcludeWhere,
    rulesets,
  };
}

export function parseRulesetYaml(yamlText: string): {
  config: DecisionsConfig | null;
  errors: string[];
} {
  const errors: string[] = [];
  let raw: unknown;

  try {
    raw = parseYaml(yamlText);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { config: null, errors: [`YAML parse error: ${message}`] };
  }

  const config = validateParsedDocument(raw, errors);
  return { config, errors };
}

const FENCED_BLOCK_RE = /```[ \t]*(yaml|yml|decisions)[ \t]*\r?\n([\s\S]*?)```/gi;
const FRONTMATTER_RE = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

function validateDateFields(
  raw: unknown,
  path: string,
  errors: string[]
): string[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    errors.push(`${path} must be a non-empty array of Property names.`);
    return undefined;
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item !== "string" || !item.trim()) {
      errors.push(`${path}[${i}] must be a non-empty string.`);
      continue;
    }
    const trimmed = item.trim();
    if (trimmed.startsWith("file.") || trimmed.startsWith("$")) {
      errors.push(
        `${path}[${i}] ("${trimmed}") cannot use a built-in "file.*" key — list note Property names instead.`
      );
      continue;
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out.length > 0 ? out : undefined;
}

function mergeRulesets(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  errors: string[]
): void {
  for (const [id, value] of Object.entries(source)) {
    if (id in target) {
      errors.push(`Duplicate ruleset ID "${id}".`);
      continue;
    }
    target[id] = value;
  }
}

/**
 * Parses either a pure Markdown ruleset note (optional YAML frontmatter + one
 * or more fenced ```yaml / ```yml / ```decisions code blocks) or a raw YAML
 * ruleset file.
 */
export function parseRulesetDocument(
  content: string,
  filePath?: string
): {
  config: DecisionsConfig | null;
  errors: string[];
} {
  const isMarkdownPath = filePath?.toLowerCase().endsWith(".md") ?? false;
  FENCED_BLOCK_RE.lastIndex = 0;
  const hasFencedBlock = FENCED_BLOCK_RE.test(content);
  FENCED_BLOCK_RE.lastIndex = 0;

  if (!isMarkdownPath && !hasFencedBlock) {
    return parseRulesetYaml(content);
  }

  const errors: string[] = [];
  let model: unknown = undefined;
  let globalTriageMode: unknown = undefined;
  let globalDateFields: unknown = undefined;
  let globalExclude: unknown = undefined;
  let globalWhere: unknown = undefined;
  let globalExcludeWhere: unknown = undefined;
  const combinedRulesets: Record<string, unknown> = {};

  function applyGlobalConfig(
    source: Record<string, unknown>,
    label: string
  ): void {
    if (source.date_fields !== undefined) {
      if (globalDateFields !== undefined) {
        errors.push(
          `${label} defines duplicate global \`date_fields\`. Define global \`date_fields\` in one place only (frontmatter or a single block).`
        );
      } else {
        globalDateFields = source.date_fields;
      }
    }
    if (source.exclude !== undefined) {
      if (globalExclude === undefined) {
        globalExclude = source.exclude;
      } else if (Array.isArray(globalExclude) && Array.isArray(source.exclude)) {
        globalExclude = [...globalExclude, ...source.exclude];
      } else {
        errors.push(`${label} defines duplicate global \`exclude\` that cannot be merged.`);
      }
    }
    if (source.where !== undefined) {
      if (globalWhere !== undefined) {
        errors.push(
          `${label} defines duplicate global \`where\`. Define global \`where\` in one place only (frontmatter or a single block).`
        );
      } else {
        globalWhere = source.where;
      }
    }
    if (source.exclude_where !== undefined) {
      if (globalExcludeWhere !== undefined) {
        errors.push(
          `${label} defines duplicate global \`exclude_where\`. Define global \`exclude_where\` in one place only (frontmatter or a single block).`
        );
      } else {
        globalExcludeWhere = source.exclude_where;
      }
    }
  }

  // 1. Optional frontmatter (`model`, `exclude`, `where`, `exclude_where`, and/or `rulesets`)
  const fmMatch = content.match(FRONTMATTER_RE);
  if (fmMatch) {
    try {
      const fmRaw = parseYaml(fmMatch[1]);
      if (isRecord(fmRaw)) {
        if (fmRaw.model !== undefined) {
          model = fmRaw.model;
        }
        if (fmRaw.triage_mode !== undefined) {
          globalTriageMode = fmRaw.triage_mode;
        }
        applyGlobalConfig(fmRaw, "Frontmatter");
        if (fmRaw.rulesets !== undefined) {
          if (isRecord(fmRaw.rulesets)) {
            mergeRulesets(combinedRulesets, fmRaw.rulesets, errors);
          } else {
            errors.push("Frontmatter `rulesets` must be a mapping object.");
          }
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      errors.push(`Frontmatter YAML parse error: ${message}`);
    }
  }

  // 2. Fenced ```yaml / ```yml / ```decisions blocks
  const body = fmMatch ? content.slice(fmMatch[0].length) : content;
  let blockIndex = 0;
  let match: RegExpExecArray | null;
  FENCED_BLOCK_RE.lastIndex = 0;

  while ((match = FENCED_BLOCK_RE.exec(body)) !== null) {
    blockIndex += 1;
    const blockText = match[2];
    if (!blockText.trim()) {
      continue;
    }

    let blockRaw: unknown;
    try {
      blockRaw = parseYaml(blockText);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      errors.push(`Code block #${blockIndex} YAML parse error: ${message}`);
      continue;
    }

    if (blockRaw === null || blockRaw === undefined) {
      continue;
    }
    if (!isRecord(blockRaw)) {
      errors.push(`Code block #${blockIndex} must contain a YAML mapping object.`);
      continue;
    }

    if (blockRaw.model !== undefined) {
      model = blockRaw.model;
    }
    if (blockRaw.triage_mode !== undefined) {
      globalTriageMode = blockRaw.triage_mode;
    }
    applyGlobalConfig(blockRaw, `Code block #${blockIndex}`);

    if (blockRaw.rulesets !== undefined) {
      if (isRecord(blockRaw.rulesets)) {
        mergeRulesets(combinedRulesets, blockRaw.rulesets, errors);
      } else {
        errors.push(`Code block #${blockIndex} \`rulesets\` must be a mapping object.`);
      }
    } else {
      const shorthand: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(blockRaw)) {
        if (
          key === "model" ||
          key === "triage_mode" ||
          key === "date_fields" ||
          key === "exclude" ||
          key === "where" ||
          key === "exclude_where"
        ) {
          continue;
        }
        shorthand[key] = value;
      }
      mergeRulesets(combinedRulesets, shorthand, errors);
    }
  }

  if (Object.keys(combinedRulesets).length === 0) {
    if (errors.length === 0) {
      errors.push(
        "No fenced ```yaml``` or ```decisions``` code blocks with rulesets found in Markdown file."
      );
    }
    return { config: null, errors };
  }

  const assembled: Record<string, unknown> = {
    ...(model !== undefined ? { model } : {}),
    ...(globalTriageMode !== undefined ? { triage_mode: globalTriageMode } : {}),
    ...(globalDateFields !== undefined ? { date_fields: globalDateFields } : {}),
    ...(globalExclude !== undefined ? { exclude: globalExclude } : {}),
    ...(globalWhere !== undefined ? { where: globalWhere } : {}),
    ...(globalExcludeWhere !== undefined ? { exclude_where: globalExcludeWhere } : {}),
    rulesets: combinedRulesets,
  };

  const config = validateParsedDocument(assembled, errors);
  return { config, errors };
}

/**
 * Surgically updates `auto_apply_threshold` (or a specific field's `threshold`)
 * for `rulesetId` inside a raw YAML ruleset file or a Markdown note's matching
 * fenced YAML block (or frontmatter), preserving surrounding prose, comments,
 * and sibling rulesets. Re-validates the full document before returning.
 */
export function updateRulesetThresholdInDocument(
  content: string,
  rulesetId: string,
  newThreshold: number,
  filePath?: string,
  field?: { name: string; key: "threshold" }
): { updated: string; changed: boolean; errors: string[] } {
  const rounded = Math.round(newThreshold * 100) / 100;
  if (!isProbability(rounded)) {
    return {
      updated: content,
      changed: false,
      errors: [`Threshold must be between 0 and 1 (got "${String(newThreshold)}").`],
    };
  }

  const updateYamlSnippet = (
    yamlText: string,
    allowShorthand: boolean
  ): { found: boolean; changed: boolean; text: string; errors: string[] } => {
    const doc = parseDocument(yamlText);
    if (doc.errors.length > 0) {
      return {
        found: false,
        changed: false,
        text: yamlText,
        errors: doc.errors.map((e) => e.message),
      };
    }

    let pathPrefix: string[] | null = null;
    if (doc.hasIn(["rulesets", rulesetId])) {
      pathPrefix = ["rulesets", rulesetId];
    } else if (
      allowShorthand &&
      rulesetId !== "model" &&
      rulesetId !== "triage_mode" &&
      rulesetId !== "exclude" &&
      rulesetId !== "where" &&
      rulesetId !== "exclude_where" &&
      doc.has(rulesetId)
    ) {
      pathPrefix = [rulesetId];
    }

    if (!pathPrefix) {
      return { found: false, changed: false, text: yamlText, errors: [] };
    }

    if (field) {
      const fieldPath = [...pathPrefix, "fields", field.name];
      if (!doc.hasIn(fieldPath)) {
        return {
          found: true,
          changed: false,
          text: yamlText,
          errors: [`Field "${field.name}" not found in ruleset "${rulesetId}".`],
        };
      }
      const keyPath = [...fieldPath, field.key];
      const current = doc.getIn(keyPath);
      if (typeof current === "number" && Math.abs(current - rounded) < 1e-9) {
        return { found: true, changed: false, text: yamlText, errors: [] };
      }
      doc.setIn(keyPath, rounded);
      return { found: true, changed: true, text: doc.toString(), errors: [] };
    }

    const current = doc.getIn([...pathPrefix, "auto_apply_threshold"]);
    if (typeof current === "number" && Math.abs(current - rounded) < 1e-9) {
      return { found: true, changed: false, text: yamlText, errors: [] };
    }

    doc.setIn([...pathPrefix, "auto_apply_threshold"], rounded);
    return { found: true, changed: true, text: doc.toString(), errors: [] };
  };

  const isMarkdownPath = filePath?.toLowerCase().endsWith(".md") ?? false;
  FENCED_BLOCK_RE.lastIndex = 0;
  const hasFencedBlock = FENCED_BLOCK_RE.test(content);
  FENCED_BLOCK_RE.lastIndex = 0;

  if (!isMarkdownPath && !hasFencedBlock) {
    const res = updateYamlSnippet(content, false);
    if (res.errors.length > 0) {
      return { updated: content, changed: false, errors: res.errors };
    }
    if (!res.found) {
      return {
        updated: content,
        changed: false,
        errors: [`Ruleset "${rulesetId}" not found in file.`],
      };
    }
    if (!res.changed) {
      return { updated: content, changed: false, errors: [] };
    }
    const validation = parseRulesetDocument(res.text, filePath);
    if (!validation.config) {
      return { updated: content, changed: false, errors: validation.errors };
    }
    return { updated: res.text, changed: true, errors: [] };
  }

  // Markdown: scan fenced blocks first
  const fmMatch = content.match(FRONTMATTER_RE);
  const bodyOffset = fmMatch ? fmMatch[0].length : 0;
  const body = content.slice(bodyOffset);

  const blockRe = /(```[ \t]*(?:yaml|yml|decisions)[ \t]*\r?\n)([\s\S]*?)(```)/gi;
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(body)) !== null) {
    const opener = match[1];
    const blockText = match[2];
    const res = updateYamlSnippet(blockText, true);
    if (res.errors.length > 0) {
      return { updated: content, changed: false, errors: res.errors };
    }
    if (res.found) {
      if (!res.changed) {
        return { updated: content, changed: false, errors: [] };
      }
      const absStart = bodyOffset + match.index + opener.length;
      const absEnd = absStart + blockText.length;
      const updated = content.slice(0, absStart) + res.text + content.slice(absEnd);
      const validation = parseRulesetDocument(updated, filePath);
      if (!validation.config) {
        return { updated: content, changed: false, errors: validation.errors };
      }
      return { updated, changed: true, errors: [] };
    }
  }

  // Fallback: check frontmatter `rulesets.<rulesetId>`
  if (fmMatch) {
    const fullFm = fmMatch[0];
    const fmYaml = fmMatch[1];
    const innerOffset = fullFm.indexOf(fmYaml);
    const res = updateYamlSnippet(fmYaml, false);
    if (res.errors.length > 0) {
      return { updated: content, changed: false, errors: res.errors };
    }
    if (res.found) {
      if (!res.changed) {
        return { updated: content, changed: false, errors: [] };
      }
      const absEnd = innerOffset + fmYaml.length;
      const updated =
        content.slice(0, innerOffset) + res.text.trimEnd() + content.slice(absEnd);
      const validation = parseRulesetDocument(updated, filePath);
      if (!validation.config) {
        return { updated: content, changed: false, errors: validation.errors };
      }
      return { updated, changed: true, errors: [] };
    }
  }

  return {
    updated: content,
    changed: false,
    errors: [`Ruleset "${rulesetId}" not found in ruleset file.`],
  };
}

/**
 * Surgically updates `triage_mode` on a ruleset or an individual field inside a
 * raw YAML ruleset file or a Markdown note's matching fenced YAML block (or
 * frontmatter), preserving surrounding prose, comments, and sibling rulesets.
 * Passing `newMode: null` with a `fieldName` deletes the field override so it
 * inherits the ruleset default. Re-validates the full document before returning.
 */
export function updateRulesetTriageModeInDocument(
  content: string,
  rulesetId: string,
  newMode: TriageMode | null,
  filePath?: string,
  fieldName?: string
): { updated: string; changed: boolean; errors: string[] } {
  if (fieldName === undefined && newMode === null) {
    return {
      updated: content,
      changed: false,
      errors: ['Ruleset triage_mode must be "write_flags", "skip_flags", or "apply_best_guess".'],
    };
  }
  if (newMode !== null && !isTriageMode(newMode)) {
    return {
      updated: content,
      changed: false,
      errors: [
        `triage_mode must be "write_flags", "skip_flags", or "apply_best_guess" (got "${String(newMode)}").`,
      ],
    };
  }

  const updateYamlSnippet = (
    yamlText: string,
    allowShorthand: boolean
  ): { found: boolean; changed: boolean; text: string; errors: string[] } => {
    const doc = parseDocument(yamlText);
    if (doc.errors.length > 0) {
      return {
        found: false,
        changed: false,
        text: yamlText,
        errors: doc.errors.map((e) => e.message),
      };
    }

    let pathPrefix: string[] | null = null;
    if (doc.hasIn(["rulesets", rulesetId])) {
      pathPrefix = ["rulesets", rulesetId];
    } else if (
      allowShorthand &&
      rulesetId !== "model" &&
      rulesetId !== "triage_mode" &&
      rulesetId !== "exclude" &&
      rulesetId !== "where" &&
      rulesetId !== "exclude_where" &&
      doc.has(rulesetId)
    ) {
      pathPrefix = [rulesetId];
    }

    if (!pathPrefix) {
      return { found: false, changed: false, text: yamlText, errors: [] };
    }

    if (fieldName !== undefined) {
      const fieldPath = [...pathPrefix, "fields", fieldName];
      if (!doc.hasIn(fieldPath)) {
        return {
          found: true,
          changed: false,
          text: yamlText,
          errors: [`Field "${fieldName}" not found in ruleset "${rulesetId}".`],
        };
      }
      const keyPath = [...fieldPath, "triage_mode"];
      const current = doc.getIn(keyPath);
      if (newMode === null) {
        if (current === undefined) {
          return { found: true, changed: false, text: yamlText, errors: [] };
        }
        doc.deleteIn(keyPath);
        return { found: true, changed: true, text: doc.toString(), errors: [] };
      }
      if (current === newMode) {
        return { found: true, changed: false, text: yamlText, errors: [] };
      }
      doc.setIn(keyPath, newMode);
      return { found: true, changed: true, text: doc.toString(), errors: [] };
    }

    const keyPath = [...pathPrefix, "triage_mode"];
    const current = doc.getIn(keyPath);
    if (current === newMode) {
      return { found: true, changed: false, text: yamlText, errors: [] };
    }
    doc.setIn(keyPath, newMode);
    return { found: true, changed: true, text: doc.toString(), errors: [] };
  };

  const isMarkdownPath = filePath?.toLowerCase().endsWith(".md") ?? false;
  FENCED_BLOCK_RE.lastIndex = 0;
  const hasFencedBlock = FENCED_BLOCK_RE.test(content);
  FENCED_BLOCK_RE.lastIndex = 0;

  if (!isMarkdownPath && !hasFencedBlock) {
    const res = updateYamlSnippet(content, false);
    if (res.errors.length > 0) {
      return { updated: content, changed: false, errors: res.errors };
    }
    if (!res.found) {
      return {
        updated: content,
        changed: false,
        errors: [`Ruleset "${rulesetId}" not found in file.`],
      };
    }
    if (!res.changed) {
      return { updated: content, changed: false, errors: [] };
    }
    const validation = parseRulesetDocument(res.text, filePath);
    if (!validation.config) {
      return { updated: content, changed: false, errors: validation.errors };
    }
    return { updated: res.text, changed: true, errors: [] };
  }

  // Markdown: scan fenced blocks first
  const fmMatch = content.match(FRONTMATTER_RE);
  const bodyOffset = fmMatch ? fmMatch[0].length : 0;
  const body = content.slice(bodyOffset);

  const blockRe = /(```[ \t]*(?:yaml|yml|decisions)[ \t]*\r?\n)([\s\S]*?)(```)/gi;
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(body)) !== null) {
    const opener = match[1];
    const blockText = match[2];
    const res = updateYamlSnippet(blockText, true);
    if (res.errors.length > 0) {
      return { updated: content, changed: false, errors: res.errors };
    }
    if (res.found) {
      if (!res.changed) {
        return { updated: content, changed: false, errors: [] };
      }
      const absStart = bodyOffset + match.index + opener.length;
      const absEnd = absStart + blockText.length;
      const updated = content.slice(0, absStart) + res.text + content.slice(absEnd);
      const validation = parseRulesetDocument(updated, filePath);
      if (!validation.config) {
        return { updated: content, changed: false, errors: validation.errors };
      }
      return { updated, changed: true, errors: [] };
    }
  }

  // Fallback: check frontmatter `rulesets.<rulesetId>`
  if (fmMatch) {
    const fullFm = fmMatch[0];
    const fmYaml = fmMatch[1];
    const innerOffset = fullFm.indexOf(fmYaml);
    const res = updateYamlSnippet(fmYaml, false);
    if (res.errors.length > 0) {
      return { updated: content, changed: false, errors: res.errors };
    }
    if (res.found) {
      if (!res.changed) {
        return { updated: content, changed: false, errors: [] };
      }
      const absEnd = innerOffset + fmYaml.length;
      const updated =
        content.slice(0, innerOffset) + res.text.trimEnd() + content.slice(absEnd);
      const validation = parseRulesetDocument(updated, filePath);
      if (!validation.config) {
        return { updated: content, changed: false, errors: validation.errors };
      }
      return { updated, changed: true, errors: [] };
    }
  }

  return {
    updated: content,
    changed: false,
    errors: [`Ruleset "${rulesetId}" not found in ruleset file.`],
  };
}
