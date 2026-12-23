import { upsertStateStamp, formatStateStamp } from "./state";
import type {
  ChoiceApiAnswer,
  DecisionsApiQuestion,
  DecisionsApiResponse,
  EvaluationPlan,
  ExistingValueMode,
  FieldEvaluation,
  FieldRule,
  RulesetConfig,
  TagEvaluation,
  TriageMode,
} from "./types";

export const DEFAULT_AUTO_APPLY_THRESHOLD = 0.85;
export const DEFAULT_TAG_THRESHOLD = 0.8;

export interface BuildQuestionsResult {
  questions: Record<string, DecisionsApiQuestion>;
  tagKeyMap: Record<string, string>;
}

export interface EvaluateOptions {
  rulesetId: string;
  ruleset: RulesetConfig;
  frontmatter: Record<string, unknown>;
  response: DecisionsApiResponse;
  tagKeyMap: Record<string, string>;
  bodyHash?: string;
  ruleHash?: string;
  onlyField?: string;
  fieldsFilter?: string[];
  existingMode?: ExistingValueMode;
  defaultTriageMode?: TriageMode;
}

export function resolveFieldsFilterSet(
  onlyField?: string,
  fieldsFilter?: string[]
): Set<string> | null {
  const combined: string[] = [];
  if (fieldsFilter && fieldsFilter.length > 0) {
    for (const raw of fieldsFilter) {
      const trimmed = raw.trim();
      if (trimmed) combined.push(trimmed);
    }
  } else if (onlyField && onlyField.trim()) {
    combined.push(onlyField.trim());
  }
  return combined.length > 0 ? new Set(combined) : null;
}

export function buildQuestionsForRuleset(
  ruleset: RulesetConfig,
  options?: { onlyField?: string; fieldsFilter?: string[] }
): BuildQuestionsResult {
  const questions: Record<string, DecisionsApiQuestion> = {};
  const tagKeyMap: Record<string, string> = {};
  const allowedFields = resolveFieldsFilterSet(options?.onlyField, options?.fieldsFilter);

  for (const [fieldName, rule] of Object.entries(ruleset.fields)) {
    if (allowedFields && !allowedFields.has(fieldName)) {
      continue;
    }

    if (rule.type === "noul") {
      questions[fieldName] = {
        type: "noul",
        instructions: rule.instructions,
        ...(rule.criteria ? { criteria: rule.criteria } : {}),
      };
    } else if (rule.type === "choice") {
      questions[fieldName] = {
        type: "choice",
        instructions: rule.instructions,
        criteria: rule.criteria,
      };
    } else {
      questions[fieldName] = {
        type: "score",
        instructions: rule.instructions,
        criteria: rule.criteria,
      };
    }
  }

  if (!allowedFields && ruleset.tag_rules) {
    let idx = 0;
    for (const [tag, description] of Object.entries(ruleset.tag_rules.candidates)) {
      const key = `__tag__${idx}`;
      idx += 1;
      tagKeyMap[key] = tag;
      questions[key] = {
        type: "noul",
        instructions: `Should this note be tagged ${tag}? Criteria: ${description}`,
      };
    }
  }

  return { questions, tagKeyMap };
}

/**
 * Strips leading `#` and trims whitespace so Obsidian YAML `tags` entries are
 * formatted cleanly (e.g., `"#idea"` -> `"idea"`).
 */
export function normalizeTagName(tag: string): string {
  return tag.trim().replace(/^#+/, "");
}

export function isNonEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) {
    return false;
  }
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  return true;
}

/**
 * Strict equality check where type differences count as changes
 * (e.g., `true` vs `1` or `"6"` vs `6` are NOT equal).
 */
export function valuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((item, idx) => Object.is(item, b[idx]));
  }
  return false;
}

export function isAsymmetricFlagClear(ev: FieldEvaluation): boolean {
  return (
    ev.type === "noul" &&
    ev.existingValue === true &&
    ev.proposedValue === false &&
    ev.wouldChange &&
    !ev.meetsThreshold &&
    ev.status === "skip_existing" &&
    (ev.detail?.includes("thr=") ?? false)
  );
}

export function isOverwriteEligibleEvaluation(
  ev: FieldEvaluation,
  existingMode: ExistingValueMode
): boolean {
  if (existingMode === "respect_rules") return false;
  if (!isNonEmptyValue(ev.existingValue) || !ev.wouldChange || ev.proposedValue === undefined) {
    return false;
  }
  if (ev.meetsThreshold && (ev.status === "apply" || ev.status === "risk_flagged")) {
    return true;
  }
  // Allow explicit manual check for asymmetric noul true -> false in review_overwrites only
  // (never pre-checked in either mode).
  if (isAsymmetricFlagClear(ev)) {
    return true;
  }
  return false;
}

export function shouldPrecheckOverwrite(
  ev: FieldEvaluation,
  existingMode: ExistingValueMode
): boolean {
  if (existingMode !== "overwrite_changed") return false;
  if (!isNonEmptyValue(ev.existingValue) || !ev.wouldChange || ev.proposedValue === undefined) {
    return false;
  }
  if (isAsymmetricFlagClear(ev)) return false;
  return ev.meetsThreshold && (ev.status === "apply" || ev.status === "risk_flagged");
}

function computeScoreDelta(
  ruleType: FieldRule["type"],
  existingValue: unknown,
  proposedValue: unknown
): number | undefined {
  if (
    ruleType === "score" &&
    typeof existingValue === "number" &&
    typeof proposedValue === "number" &&
    Number.isFinite(existingValue) &&
    Number.isFinite(proposedValue)
  ) {
    return Number((proposedValue - existingValue).toFixed(4));
  }
  return undefined;
}

/**
 * Maps a Decisions API score result back to a YAML number. If the winning
 * rubric label begins with an integer (e.g., `"1 - Very low"` or `"0 - Stub"`),
 * that parsed integer is returned; otherwise the clamped 0-based index is used.
 */
export function parseScoreRubricValue(
  criteria: string[],
  weightedScore: number
): number {
  const maxIndex = Math.max(0, criteria.length - 1);
  const clampedIndex = Math.min(maxIndex, Math.max(0, Math.round(weightedScore)));
  const label = criteria[clampedIndex] ?? "";
  const leadingInt = label.match(/^\s*(-?\d+)\b/);
  if (leadingInt) {
    return Number.parseInt(leadingInt[1], 10);
  }
  return clampedIndex;
}

function formatProb(value: number): string {
  return value.toFixed(2);
}

function formatTopChoices(answer: ChoiceApiAnswer, count = 2): string {
  const sorted = Object.entries(answer.probabilities ?? {})
    .sort(([, a], [, b]) => b - a)
    .slice(0, count);
  if (sorted.length === 0) {
    return `${answer.choice} (${formatProb(answer.confidence)})`;
  }
  return sorted.map(([opt, prob]) => `${opt} (${formatProb(prob)})`).join(" vs ");
}

function extractExistingTags(frontmatter: Record<string, unknown>): Set<string> {
  const raw = frontmatter.tags;
  const result = new Set<string>();
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry === "string") {
        result.add(normalizeTagName(entry).toLowerCase());
      }
    }
  } else if (typeof raw === "string") {
    for (const part of raw.split(/[,\s]+/)) {
      const normalized = normalizeTagName(part);
      if (normalized) {
        result.add(normalized.toLowerCase());
      }
    }
  }
  return result;
}

function evaluateField(
  fieldName: string,
  rule: FieldRule,
  rulesetDefaultThreshold: number,
  frontmatter: Record<string, unknown>,
  response: DecisionsApiResponse,
  existingMode: ExistingValueMode
): FieldEvaluation {
  const writeMode = rule.write_mode ?? "fill_if_empty";
  const existingValue = frontmatter[fieldName];
  const hasExisting = isNonEmptyValue(existingValue);
  const answer = response.answers[fieldName];
  const defaultThr =
    rule.type === "noul" && rule.flag_above !== undefined
      ? rule.flag_above
      : rule.threshold ?? rulesetDefaultThreshold;

  if (!answer) {
    return {
      field: fieldName,
      type: rule.type,
      ...(rule.description ? { description: rule.description } : {}),
      status: "missing_answer",
      writeMode,
      existingValue,
      wouldChange: false,
      meetsThreshold: false,
      probabilityOrConfidence: 0,
      thresholdUsed: defaultThr,
      detail: "No answer returned by API",
    };
  }

  let proposedValue: boolean | string | number;
  let probabilityOrConfidence: number;
  let thresholdUsed: number;
  let meetsThreshold: boolean;
  let detail: string;
  const isFlagAbove = rule.type === "noul" && rule.flag_above !== undefined;
  const hasCustomThreshold = !isFlagAbove && rule.threshold !== undefined;
  let baseTriageMessage: string | undefined;

  if (rule.type === "noul" && answer.type === "noul") {
    if (rule.flag_above !== undefined) {
      const flagged = answer.noul >= rule.flag_above;
      proposedValue = flagged;
      probabilityOrConfidence = answer.noul;
      thresholdUsed = rule.flag_above;
      meetsThreshold = flagged;
      detail = `p(true)=${formatProb(answer.noul)}, thr=${formatProb(rule.flag_above)}`;
      if (flagged) {
        baseTriageMessage = `${fieldName}: flagged (p=${formatProb(answer.noul)} >= ${formatProb(rule.flag_above)})`;
      }
    } else {
      thresholdUsed = rule.threshold ?? rulesetDefaultThreshold;
      proposedValue = answer.noul >= 0.5;
      probabilityOrConfidence = answer.confidence;
      meetsThreshold = answer.confidence >= thresholdUsed;
      detail = `p(true)=${formatProb(answer.noul)}, conf=${formatProb(answer.confidence)}`;
      if (!meetsThreshold) {
        baseTriageMessage = `${fieldName}: ${String(proposedValue)} (${detail})`;
      }
    }
  } else if (rule.type === "choice" && answer.type === "choice") {
    thresholdUsed = rule.threshold ?? rulesetDefaultThreshold;
    proposedValue = answer.choice;
    probabilityOrConfidence = answer.confidence;
    meetsThreshold = answer.confidence >= thresholdUsed;
    detail = formatTopChoices(answer);
    if (!meetsThreshold) {
      baseTriageMessage = `${fieldName}: ${detail}`;
    }
  } else if (rule.type === "score" && answer.type === "score") {
    thresholdUsed = rule.threshold ?? rulesetDefaultThreshold;
    proposedValue = parseScoreRubricValue(rule.criteria, answer.score);
    probabilityOrConfidence = answer.confidence;
    meetsThreshold = answer.confidence >= thresholdUsed;
    detail = `expected=${formatProb(answer.score)}, value=${proposedValue}, conf=${formatProb(answer.confidence)}`;
    if (!meetsThreshold) {
      baseTriageMessage = `${fieldName}: ${proposedValue} (${detail})`;
    }
  } else {
    return {
      field: fieldName,
      type: rule.type,
      ...(rule.description ? { description: rule.description } : {}),
      status: "missing_answer",
      writeMode,
      ...(isFlagAbove ? { isFlagAbove: true } : {}),
      ...(hasCustomThreshold ? { hasCustomThreshold: true } : {}),
      existingValue,
      wouldChange: false,
      meetsThreshold: false,
      probabilityOrConfidence: answer.confidence ?? 0,
      thresholdUsed: defaultThr,
      detail: `Mismatched answer type: expected ${rule.type}, got ${answer.type}`,
    };
  }

  const wouldChange = !valuesEqual(existingValue, proposedValue);
  const delta = computeScoreDelta(rule.type, existingValue, proposedValue);
  const metaFlags = {
    writeMode,
    ...(rule.description ? { description: rule.description } : {}),
    ...(isFlagAbove ? { isFlagAbove: true } : {}),
    ...(hasCustomThreshold ? { hasCustomThreshold: true } : {}),
  };

  if (writeMode === "fill_if_empty" && hasExisting) {
    if (existingMode === "respect_rules") {
      return {
        field: fieldName,
        type: rule.type,
        status: "skip_existing",
        ...metaFlags,
        existingValue,
        proposedValue,
        wouldChange,
        meetsThreshold,
        ...(delta !== undefined ? { delta } : {}),
        probabilityOrConfidence,
        thresholdUsed,
        detail,
      };
    }

    // review_overwrites or overwrite_changed
    if (!wouldChange) {
      return {
        field: fieldName,
        type: rule.type,
        status: "skip_existing",
        ...metaFlags,
        existingValue,
        proposedValue,
        wouldChange: false,
        meetsThreshold,
        ...(delta !== undefined ? { delta } : {}),
        probabilityOrConfidence,
        thresholdUsed,
        detail,
      };
    }

    if (isFlagAbove) {
      return {
        field: fieldName,
        type: "noul",
        status: meetsThreshold ? "risk_flagged" : "skip_existing",
        ...metaFlags,
        existingValue,
        proposedValue,
        wouldChange: true,
        meetsThreshold,
        probabilityOrConfidence,
        thresholdUsed,
        detail,
        triageMessage: meetsThreshold ? baseTriageMessage : undefined,
      };
    }

    if (meetsThreshold) {
      return {
        field: fieldName,
        type: rule.type,
        status: "apply",
        ...metaFlags,
        existingValue,
        proposedValue,
        wouldChange: true,
        meetsThreshold: true,
        ...(delta !== undefined ? { delta } : {}),
        probabilityOrConfidence,
        thresholdUsed,
        detail,
      };
    }

    // Below threshold on an existing value in overwrite mode: mark triage for inspection,
    // but omit triageMessage so we don't clobber or pollute triage_suggestions.
    return {
      field: fieldName,
      type: rule.type,
      status: "triage",
      ...metaFlags,
      existingValue,
      proposedValue,
      wouldChange: true,
      meetsThreshold: false,
      ...(delta !== undefined ? { delta } : {}),
      probabilityOrConfidence,
      thresholdUsed,
      detail,
    };
  }

  // Empty field or write_mode: update
  if (isFlagAbove) {
    return {
      field: fieldName,
      type: "noul",
      status: meetsThreshold ? "risk_flagged" : "apply",
      ...metaFlags,
      existingValue,
      proposedValue,
      wouldChange,
      meetsThreshold,
      probabilityOrConfidence,
      thresholdUsed,
      detail,
      triageMessage: meetsThreshold ? baseTriageMessage : undefined,
    };
  }

  return {
    field: fieldName,
    type: rule.type,
    status: meetsThreshold ? "apply" : "triage",
    ...metaFlags,
    existingValue,
    proposedValue,
    wouldChange,
    meetsThreshold,
    ...(delta !== undefined ? { delta } : {}),
    probabilityOrConfidence,
    thresholdUsed,
    detail,
    triageMessage: meetsThreshold ? undefined : baseTriageMessage,
  };
}

export function evaluateRulesetResponse(options: EvaluateOptions): EvaluationPlan {
  const {
    rulesetId,
    ruleset,
    frontmatter,
    response,
    tagKeyMap,
    bodyHash,
    ruleHash,
    onlyField,
    fieldsFilter,
    existingMode = "respect_rules",
    defaultTriageMode,
  } = options;
  const allowedFields = resolveFieldsFilterSet(onlyField, fieldsFilter);
  const defaultThreshold = ruleset.auto_apply_threshold ?? DEFAULT_AUTO_APPLY_THRESHOLD;
  const effectiveHash = ruleset.track_body_hash === false ? undefined : bodyHash;
  const stateStamp = formatStateStamp(rulesetId, ruleset.version, effectiveHash, ruleHash);

  const fieldEvaluations: FieldEvaluation[] = [];
  const fieldPatches: Record<string, unknown> = {};
  const proposedOverwrites: Record<string, unknown> = {};
  const triageSuggestions: string[] = [];

  for (const [fieldName, rule] of Object.entries(ruleset.fields)) {
    if (allowedFields && !allowedFields.has(fieldName)) {
      continue;
    }
    const evaluation = evaluateField(
      fieldName,
      rule,
      defaultThreshold,
      frontmatter,
      response,
      existingMode
    );
    fieldEvaluations.push(evaluation);

    if (evaluation.status === "apply" || evaluation.status === "risk_flagged") {
      fieldPatches[fieldName] = evaluation.proposedValue;
    } else if (
      existingMode === "respect_rules" &&
      evaluation.status === "skip_existing" &&
      evaluation.wouldChange &&
      evaluation.meetsThreshold &&
      evaluation.proposedValue !== undefined
    ) {
      proposedOverwrites[fieldName] = evaluation.proposedValue;
    }
    if (evaluation.triageMessage) {
      triageSuggestions.push(evaluation.triageMessage);
    }
  }

  const tagEvaluations: TagEvaluation[] = [];
  const tagsToAdd: string[] = [];
  if (!allowedFields && ruleset.tag_rules) {
    const tagThreshold = ruleset.tag_rules.threshold ?? DEFAULT_TAG_THRESHOLD;
    const existingTags = extractExistingTags(frontmatter);

    for (const [apiKey, rawTag] of Object.entries(tagKeyMap)) {
      const normalized = normalizeTagName(rawTag);
      const answer = response.answers[apiKey];
      if (!answer || answer.type !== "noul") {
        tagEvaluations.push({
          tag: normalized,
          probability: 0,
          thresholdUsed: tagThreshold,
          status: "missing_answer",
        });
        continue;
      }

      if (existingTags.has(normalized.toLowerCase())) {
        tagEvaluations.push({
          tag: normalized,
          probability: answer.noul,
          thresholdUsed: tagThreshold,
          status: "already_present",
        });
        continue;
      }

      if (answer.noul >= tagThreshold) {
        tagEvaluations.push({
          tag: normalized,
          probability: answer.noul,
          thresholdUsed: tagThreshold,
          status: "add",
        });
        tagsToAdd.push(normalized);
      } else {
        tagEvaluations.push({
          tag: normalized,
          probability: answer.noul,
          thresholdUsed: tagThreshold,
          status: "below_threshold",
        });
      }
    }
  }

  // Only advance the full-ruleset stamp when running the full ruleset.
  const nextDecisionsState = allowedFields
    ? undefined
    : upsertStateStamp(frontmatter, rulesetId, ruleset.version, effectiveHash, ruleHash);

  return {
    rulesetId,
    ...(ruleset.description ? { description: ruleset.description } : {}),
    version: ruleset.version,
    bodyHash: effectiveHash,
    stateStamp,
    fieldEvaluations,
    tagEvaluations,
    fieldPatches,
    proposedOverwrites,
    tagsToAdd,
    triageSuggestions,
    ...(defaultTriageMode !== undefined ? { defaultTriageMode } : {}),
    rulesetThreshold: defaultThreshold,
    nextDecisionsState,
    usageMetadata: response.usageMetadata,
  };
}
