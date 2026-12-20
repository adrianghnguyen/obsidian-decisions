import { upsertStateStamp, formatStateStamp } from "./state";
import type {
  ChoiceApiAnswer,
  DecisionsApiQuestion,
  DecisionsApiResponse,
  EvaluationPlan,
  FieldEvaluation,
  FieldRule,
  RulesetConfig,
  TagEvaluation,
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
  onlyField?: string;
}

export function buildQuestionsForRuleset(
  ruleset: RulesetConfig,
  options?: { onlyField?: string }
): BuildQuestionsResult {
  const questions: Record<string, DecisionsApiQuestion> = {};
  const tagKeyMap: Record<string, string> = {};

  for (const [fieldName, rule] of Object.entries(ruleset.fields)) {
    if (options?.onlyField && fieldName !== options.onlyField) {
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

  if (!options?.onlyField && ruleset.tag_rules) {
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

function isNonEmptyValue(value: unknown): boolean {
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
  response: DecisionsApiResponse
): FieldEvaluation {
  const writeMode = rule.write_mode ?? "fill_if_empty";
  const existingValue = frontmatter[fieldName];
  const answer = response.answers[fieldName];

  if (writeMode === "fill_if_empty" && isNonEmptyValue(existingValue)) {
    return {
      field: fieldName,
      type: rule.type,
      status: "skip_existing",
      existingValue,
      probabilityOrConfidence: answer ? answer.confidence : 0,
      thresholdUsed:
        rule.type === "noul" && rule.flag_above !== undefined
          ? rule.flag_above
          : rule.threshold ?? rulesetDefaultThreshold,
      detail: "Preserved existing value (fill_if_empty)",
    };
  }

  if (!answer) {
    return {
      field: fieldName,
      type: rule.type,
      status: "missing_answer",
      existingValue,
      probabilityOrConfidence: 0,
      thresholdUsed: rule.threshold ?? rulesetDefaultThreshold,
      detail: "No answer returned by API",
    };
  }

  if (rule.type === "noul" && answer.type === "noul") {
    if (rule.flag_above !== undefined) {
      const flagged = answer.noul >= rule.flag_above;
      return {
        field: fieldName,
        type: "noul",
        status: flagged ? "risk_flagged" : "apply",
        proposedValue: flagged,
        existingValue,
        probabilityOrConfidence: answer.noul,
        thresholdUsed: rule.flag_above,
        detail: `p(true)=${formatProb(answer.noul)} (flag_above=${formatProb(rule.flag_above)})`,
        triageMessage: flagged
          ? `${fieldName}: flagged (p=${formatProb(answer.noul)} >= ${formatProb(rule.flag_above)})`
          : undefined,
      };
    }

    const threshold = rule.threshold ?? rulesetDefaultThreshold;
    const value = answer.noul >= 0.5;
    if (answer.confidence >= threshold) {
      return {
        field: fieldName,
        type: "noul",
        status: "apply",
        proposedValue: value,
        existingValue,
        probabilityOrConfidence: answer.confidence,
        thresholdUsed: threshold,
        detail: `p(true)=${formatProb(answer.noul)}, conf=${formatProb(answer.confidence)}`,
      };
    }

    return {
      field: fieldName,
      type: "noul",
      status: "triage",
      proposedValue: value,
      existingValue,
      probabilityOrConfidence: answer.confidence,
      thresholdUsed: threshold,
      detail: `p(true)=${formatProb(answer.noul)}, conf=${formatProb(answer.confidence)}`,
      triageMessage: `${fieldName}: ${String(value)} (p(true)=${formatProb(answer.noul)}, conf=${formatProb(answer.confidence)})`,
    };
  }

  if (rule.type === "choice" && answer.type === "choice") {
    const threshold = rule.threshold ?? rulesetDefaultThreshold;
    const summary = formatTopChoices(answer);
    if (answer.confidence >= threshold) {
      return {
        field: fieldName,
        type: "choice",
        status: "apply",
        proposedValue: answer.choice,
        existingValue,
        probabilityOrConfidence: answer.confidence,
        thresholdUsed: threshold,
        detail: summary,
      };
    }

    return {
      field: fieldName,
      type: "choice",
      status: "triage",
      proposedValue: answer.choice,
      existingValue,
      probabilityOrConfidence: answer.confidence,
      thresholdUsed: threshold,
      detail: summary,
      triageMessage: `${fieldName}: ${summary}`,
    };
  }

  if (rule.type === "score" && answer.type === "score") {
    const threshold = rule.threshold ?? rulesetDefaultThreshold;
    const numericValue = parseScoreRubricValue(rule.criteria, answer.score);
    const detail = `expected=${formatProb(answer.score)}, value=${numericValue}, conf=${formatProb(answer.confidence)}`;
    if (answer.confidence >= threshold) {
      return {
        field: fieldName,
        type: "score",
        status: "apply",
        proposedValue: numericValue,
        existingValue,
        probabilityOrConfidence: answer.confidence,
        thresholdUsed: threshold,
        detail,
      };
    }

    return {
      field: fieldName,
      type: "score",
      status: "triage",
      proposedValue: numericValue,
      existingValue,
      probabilityOrConfidence: answer.confidence,
      thresholdUsed: threshold,
      detail,
      triageMessage: `${fieldName}: ${numericValue} (${detail})`,
    };
  }

  return {
    field: fieldName,
    type: rule.type,
    status: "missing_answer",
    existingValue,
    probabilityOrConfidence: answer.confidence ?? 0,
    thresholdUsed: rule.threshold ?? rulesetDefaultThreshold,
    detail: `Mismatched answer type: expected ${rule.type}, got ${answer.type}`,
  };
}

export function evaluateRulesetResponse(options: EvaluateOptions): EvaluationPlan {
  const { rulesetId, ruleset, frontmatter, response, tagKeyMap, bodyHash, onlyField } =
    options;
  const defaultThreshold = ruleset.auto_apply_threshold ?? DEFAULT_AUTO_APPLY_THRESHOLD;
  const effectiveHash = ruleset.track_body_hash === false ? undefined : bodyHash;
  const stateStamp = formatStateStamp(rulesetId, ruleset.version, effectiveHash);

  const fieldEvaluations: FieldEvaluation[] = [];
  const fieldPatches: Record<string, unknown> = {};
  const triageSuggestions: string[] = [];

  for (const [fieldName, rule] of Object.entries(ruleset.fields)) {
    if (onlyField && fieldName !== onlyField) {
      continue;
    }
    const evaluation = evaluateField(
      fieldName,
      rule,
      defaultThreshold,
      frontmatter,
      response
    );
    fieldEvaluations.push(evaluation);

    if (evaluation.status === "apply" || evaluation.status === "risk_flagged") {
      fieldPatches[fieldName] = evaluation.proposedValue;
    }
    if (evaluation.triageMessage) {
      triageSuggestions.push(evaluation.triageMessage);
    }
  }

  const tagEvaluations: TagEvaluation[] = [];
  const tagsToAdd: string[] = [];
  if (!onlyField && ruleset.tag_rules) {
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
  const nextDecisionsState = onlyField
    ? undefined
    : upsertStateStamp(frontmatter, rulesetId, ruleset.version, effectiveHash);

  return {
    rulesetId,
    version: ruleset.version,
    bodyHash: effectiveHash,
    stateStamp,
    fieldEvaluations,
    tagEvaluations,
    fieldPatches,
    tagsToAdd,
    triageSuggestions,
    nextDecisionsState,
    usageMetadata: response.usageMetadata,
  };
}
