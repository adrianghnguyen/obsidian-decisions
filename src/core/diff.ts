import {
  isNonEmptyValue,
  isOverwriteEligibleEvaluation,
  normalizeTagName,
  valuesEqual,
} from "./evaluator";
import { DECISIONS_STATE_KEY, upsertStateStamp } from "./state";
import type {
  EvaluationPlan,
  ExistingValueMode,
  FieldEvaluation,
  TriageMode,
} from "./types";

export interface FieldSummaryStats {
  evaluated: number;
  wouldChange: number;
  unchanged: number;
  triage: number;
  apply: number;
  kept: number;
}

export interface DiffLine {
  kind: "context" | "add" | "remove";
  text: string;
}

export interface BulkFieldDistribution {
  field: string;
  counts: Array<{ label: string; count: number }>;
}

export interface BulkSummaryStats {
  totalFiles: number;
  filesToModify: number;
  totalFieldUpdates: number;
  totalTagsToAdd: number;
  filesWithTriage: number;
  totalInputTokens: number;
  distributions: BulkFieldDistribution[];
}

function toStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string");
  }
  if (typeof value === "string" && value.trim()) {
    return value
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function cloneFrontmatter(fm: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fm)) {
    copy[key] = Array.isArray(value) ? [...value] : value;
  }
  return copy;
}

function formatScalar(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") {
    return /[:#\n]/.test(value) ? JSON.stringify(value) : value;
  }
  if (typeof value === "object") {
    return JSON.stringify(value);
  }
  return String(value);
}

/**
 * Simulates applying one or more EvaluationPlans sequentially onto a copy of
 * `existingFrontmatter` without mutating the input object.
 */
export function simulateApplyPlans(
  existingFrontmatter: Record<string, unknown>,
  plans: EvaluationPlan[]
): Record<string, unknown> {
  const next = cloneFrontmatter(existingFrontmatter);

  for (const plan of plans) {
    for (const [key, value] of Object.entries(plan.fieldPatches)) {
      next[key] = value;
    }

    if (plan.tagsToAdd.length > 0) {
      const existing = toStringArray(next.tags);
      const seen = new Set(existing.map((tag) => normalizeTagName(tag).toLowerCase()));
      const merged = [...existing];
      for (const rawTag of plan.tagsToAdd) {
        const normalized = normalizeTagName(rawTag);
        if (normalized && !seen.has(normalized.toLowerCase())) {
          seen.add(normalized.toLowerCase());
          merged.push(normalized);
        }
      }
      next.tags = merged;
    }

    if (plan.triageSuggestions.length > 0) {
      next.needs_triage = true;
      const existing = toStringArray(next.triage_suggestions);
      const seen = new Set(existing);
      const merged = [...existing];
      for (const suggestion of plan.triageSuggestions) {
        if (!seen.has(suggestion)) {
          seen.add(suggestion);
          merged.push(suggestion);
        }
      }
      next.triage_suggestions = merged;
    }

    if (plan.nextDecisionsState !== undefined) {
      next[DECISIONS_STATE_KEY] = upsertStateStamp(
        next,
        plan.rulesetId,
        plan.version,
        plan.bodyHash
      );
    }
  }

  return next;
}

const MAX_ARRAY_CONTEXT_ITEMS = 6;

/**
 * Builds a concise unified frontmatter diff containing only keys that changed
 * or were added by `plans`.
 */
export function buildFrontmatterDiff(
  existingFrontmatter: Record<string, unknown>,
  plans: EvaluationPlan[]
): DiffLine[] {
  const after = simulateApplyPlans(existingFrontmatter, plans);
  const lines: DiffLine[] = [];

  for (const key of Object.keys(after)) {
    const beforeVal = existingFrontmatter[key];
    const afterVal = after[key];

    if (valuesEqual(beforeVal, afterVal)) {
      continue;
    }

    if (Array.isArray(afterVal) && (beforeVal === undefined || Array.isArray(beforeVal))) {
      const beforeArr = Array.isArray(beforeVal) ? beforeVal.map(formatScalar) : [];
      const afterArr = afterVal.map(formatScalar);
      const beforeSet = new Set(beforeArr);
      const afterSet = new Set(afterArr);

      lines.push({ kind: "context", text: `${key}:` });

      const unchanged = beforeArr.filter((item) => afterSet.has(item));
      const shownContext = unchanged.slice(0, MAX_ARRAY_CONTEXT_ITEMS);
      for (const item of shownContext) {
        lines.push({ kind: "context", text: `  - ${item}` });
      }
      if (unchanged.length > MAX_ARRAY_CONTEXT_ITEMS) {
        lines.push({
          kind: "context",
          text: `  ... (${unchanged.length - MAX_ARRAY_CONTEXT_ITEMS} unchanged)`,
        });
      }

      for (const item of beforeArr) {
        if (!afterSet.has(item)) {
          lines.push({ kind: "remove", text: `  - ${item}` });
        }
      }
      for (const item of afterArr) {
        if (!beforeSet.has(item)) {
          lines.push({ kind: "add", text: `  - ${item}` });
        }
      }
      continue;
    }

    if (beforeVal !== undefined) {
      lines.push({ kind: "remove", text: `${key}: ${formatScalar(beforeVal)}` });
    }
    lines.push({ kind: "add", text: `${key}: ${formatScalar(afterVal)}` });
  }

  return lines;
}

export type DistributionEntryKind = "value" | "triage" | "skip";

export function classifyDistributionEntry(label: string): {
  displayLabel: string;
  kind: DistributionEntryKind;
} {
  if (label === "(triage)") {
    return { displayLabel: "Needs review", kind: "triage" };
  }
  if (label === "(skipped)") {
    return { displayLabel: "Skipped", kind: "skip" };
  }
  return { displayLabel: label, kind: "value" };
}

function isNumericDistributionLabel(label: string): boolean {
  const trimmed = label.trim();
  return trimmed !== "" && Number.isFinite(Number(trimmed));
}

function sortDistributionCounts(
  entries: Array<{ label: string; count: number }>
): Array<{ label: string; count: number }> {
  const valueEntries: Array<{ label: string; count: number }> = [];
  const specialEntries: Array<{ label: string; count: number }> = [];
  for (const entry of entries) {
    if (classifyDistributionEntry(entry.label).kind === "value") {
      valueEntries.push(entry);
    } else {
      specialEntries.push(entry);
    }
  }

  const allValuesNumeric =
    valueEntries.length > 0 &&
    valueEntries.every((entry) => isNumericDistributionLabel(entry.label));

  if (allValuesNumeric) {
    valueEntries.sort((a, b) => Number(a.label) - Number(b.label));
    specialEntries.sort((a, b) => b.count - a.count);
    return [...valueEntries, ...specialEntries];
  }

  return [...entries].sort((a, b) => b.count - a.count);
}

export function summarizeBulkDryRun(
  items: Array<{ plans: EvaluationPlan[] }>
): BulkSummaryStats {
  let filesToModify = 0;
  let totalFieldUpdates = 0;
  let totalTagsToAdd = 0;
  let filesWithTriage = 0;
  let totalInputTokens = 0;

  const distMap = new Map<string, Map<string, number>>();

  const recordDist = (field: string, label: string): void => {
    let counts = distMap.get(field);
    if (!counts) {
      counts = new Map<string, number>();
      distMap.set(field, counts);
    }
    counts.set(label, (counts.get(label) ?? 0) + 1);
  };

  for (const item of items) {
    let modifiesFile = false;
    let hasTriage = false;

    for (const plan of item.plans) {
      const fieldCount = Object.keys(plan.fieldPatches).length;
      const tagCount = plan.tagsToAdd.length;
      totalFieldUpdates += fieldCount;
      totalTagsToAdd += tagCount;
      if (fieldCount > 0 || tagCount > 0 || plan.triageSuggestions.length > 0 || plan.nextDecisionsState !== undefined) {
        modifiesFile = true;
      }

      const tokens =
        plan.usageMetadata?.totalTokenCount ?? plan.usageMetadata?.promptTokenCount ?? 0;
      totalInputTokens += tokens;

      for (const ev of plan.fieldEvaluations) {
        if (ev.status === "apply") {
          recordDist(ev.field, String(ev.proposedValue));
        } else if (ev.status === "triage") {
          if (ev.triageSkipped) {
            recordDist(ev.field, "(skipped)");
          } else {
            hasTriage = true;
            recordDist(ev.field, "(triage)");
          }
        }
      }
    }

    if (modifiesFile) filesToModify += 1;
    if (hasTriage) filesWithTriage += 1;
  }

  const distributions: BulkFieldDistribution[] = Array.from(distMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([field, counts]) => ({
      field,
      counts: sortDistributionCounts(
        Array.from(counts.entries()).map(([label, count]) => ({ label, count }))
      ),
    }));

  return {
    totalFiles: items.length,
    filesToModify,
    totalFieldUpdates,
    totalTagsToAdd,
    filesWithTriage,
    totalInputTokens,
    distributions,
  };
}

export function renderBulkDryRunMarkdownReport(
  items: Array<{
    path: string;
    frontmatterSnapshot: Record<string, unknown>;
    plans: EvaluationPlan[];
  }>,
  stats: BulkSummaryStats,
  options?: { maxDetailedDiffs?: number; remainingAfterCap?: number }
): string {
  const maxDetailed = options?.maxDetailedDiffs ?? 100;
  const lines: string[] = [];

  lines.push("# Decisions Bulk Dry-Run Report");
  lines.push("");
  lines.push(`- **Files evaluated:** ${stats.totalFiles}`);
  lines.push(`- **Files to modify:** ${stats.filesToModify}`);
  lines.push(`- **Field updates:** ${stats.totalFieldUpdates}`);
  lines.push(`- **Tags to append:** ${stats.totalTagsToAdd}`);
  lines.push(`- **Files with triage items:** ${stats.filesWithTriage}`);
  lines.push(`- **Input tokens:** ${stats.totalInputTokens}`);
  if ((options?.remainingAfterCap ?? 0) > 0) {
    lines.push(
      `- **Remaining pending after batch cap:** ${options?.remainingAfterCap}`
    );
  }
  lines.push("");

  if (stats.distributions.length > 0) {
    lines.push("## Value Distributions");
    lines.push("");
    for (const dist of stats.distributions) {
      const summary = dist.counts.map((c) => `${c.label}: ${c.count}`).join(" · ");
      lines.push(`- **${dist.field}:** ${summary}`);
    }
    lines.push("");
  }

  lines.push("## Per-File Diffs");
  lines.push("");

  const shown = items.slice(0, maxDetailed);
  for (const item of shown) {
    const diffLines = buildFrontmatterDiff(item.frontmatterSnapshot, item.plans);
    lines.push(`### \`${item.path}\``);
    lines.push("");
    if (diffLines.length === 0) {
      lines.push("_No frontmatter changes._");
    } else {
      lines.push("```diff");
      for (const dl of diffLines) {
        const prefix = dl.kind === "add" ? "+ " : dl.kind === "remove" ? "- " : "  ";
        lines.push(`${prefix}${dl.text}`);
      }
      lines.push("```");
    }
    lines.push("");
  }

  if (items.length > maxDetailed) {
    lines.push(
      `_Showing first ${maxDetailed} of ${items.length} evaluated files. ${items.length - maxDetailed} additional files omitted from report._`
    );
    lines.push("");
  }

  return lines.join("\n");
}

export function formatScoreDelta(delta: number): string {
  return delta > 0 ? `+${delta}` : String(delta);
}

export function formatFieldChangeLabel(
  ev: FieldEvaluation,
  options?: { overwriteSelectable?: boolean }
): string {
  const hasExisting = isNonEmptyValue(ev.existingValue);
  const existingStr = ev.existingValue !== undefined ? String(ev.existingValue) : "—";
  const proposedStr = ev.proposedValue !== undefined ? String(ev.proposedValue) : "—";
  const deltaStr = ev.delta !== undefined ? formatScoreDelta(ev.delta) : undefined;

  if (ev.status === "missing_answer") {
    return hasExisting ? `${existingStr} (kept)` : "—";
  }

  if (hasExisting && !ev.wouldChange) {
    return `${existingStr} (kept · same)`;
  }

  if (ev.status === "skip_existing" && ev.wouldChange) {
    if (options?.overwriteSelectable) {
      return deltaStr !== undefined
        ? `${existingStr} → ${proposedStr} (${deltaStr})`
        : `${existingStr} → ${proposedStr}`;
    }
    return deltaStr !== undefined
      ? `${existingStr} → ${proposedStr} (kept · ${deltaStr})`
      : `${existingStr} → ${proposedStr} (kept)`;
  }

  if (hasExisting && ev.wouldChange) {
    return deltaStr !== undefined
      ? `${existingStr} → ${proposedStr} (${deltaStr})`
      : `${existingStr} → ${proposedStr}`;
  }

  return proposedStr;
}

export function summarizeFieldEvaluations(
  plans: EvaluationPlan[]
): FieldSummaryStats {
  let evaluated = 0;
  let wouldChange = 0;
  let unchanged = 0;
  let triage = 0;
  let apply = 0;
  let kept = 0;

  for (const plan of plans) {
    for (const ev of plan.fieldEvaluations) {
      evaluated += 1;
      if (ev.wouldChange) {
        wouldChange += 1;
      } else {
        unchanged += 1;
      }
      if (ev.status === "triage") {
        triage += 1;
      } else if (ev.status === "apply") {
        apply += 1;
      } else if (ev.status === "skip_existing") {
        kept += 1;
      }
    }
  }

  return { evaluated, wouldChange, unchanged, triage, apply, kept };
}

export function makeOverwriteKey(rulesetId: string, fieldName: string): string {
  return `${rulesetId}::${fieldName}`;
}

/**
 * Produces shallow-cloned EvaluationPlans where eligible overwrite fields are
 * included in `fieldPatches` if and only if their `rulesetId::fieldName` key is
 * present in `checkedOverwriteKeys`. `nextDecisionsState` is preserved verbatim
 * so full-ruleset runs advance their stamp even when the user rejects an overwrite.
 */
export function applyOverwriteSelections(
  plans: EvaluationPlan[],
  existingMode: ExistingValueMode,
  checkedOverwriteKeys: Set<string>
): EvaluationPlan[] {
  if (existingMode === "respect_rules") {
    return plans;
  }

  return plans.map((plan) => {
    const nextPatches: Record<string, unknown> = { ...plan.fieldPatches };

    for (const ev of plan.fieldEvaluations) {
      if (!isOverwriteEligibleEvaluation(ev, existingMode)) {
        continue;
      }
      const key = makeOverwriteKey(plan.rulesetId, ev.field);
      if (checkedOverwriteKeys.has(key)) {
        nextPatches[ev.field] = ev.proposedValue;
      } else {
        delete nextPatches[ev.field];
      }
    }

    return {
      ...plan,
      fieldPatches: nextPatches,
    };
  });
}

export function isGuessSelectableEvaluation(ev: FieldEvaluation): boolean {
  return (
    ev.status === "triage" &&
    ev.proposedValue !== undefined &&
    (!isNonEmptyValue(ev.existingValue) || ev.writeMode === "update")
  );
}

function buildReGatedTriageMessage(ev: FieldEvaluation): string {
  if (ev.type === "choice") {
    return `${ev.field}: ${ev.detail ?? String(ev.proposedValue)}`;
  }
  return `${ev.field}: ${String(ev.proposedValue)}${ev.detail ? ` (${ev.detail})` : ""}`;
}

/**
 * Re-gates field evaluations against live per-field and/or per-ruleset
 * confidence threshold overrides with zero API calls.
 *
 * Precedence per field:
 * 1. `fieldThresholdOverrides` (`rulesetId::field`) — overrides standard and
 *    custom-threshold fields.
 * 2. `thresholdOverrides` (`rulesetId`) — overrides standard fields that do
 *    not define their own custom YAML `threshold`.
 */
export function applyThresholdOverride(
  plans: EvaluationPlan[],
  thresholdOverrides: ReadonlyMap<string, number>,
  existingMode: ExistingValueMode,
  fieldThresholdOverrides?: ReadonlyMap<string, number>
): EvaluationPlan[] {
  const hasFieldOverrides =
    fieldThresholdOverrides !== undefined && fieldThresholdOverrides.size > 0;
  if (thresholdOverrides.size === 0 && !hasFieldOverrides) {
    return plans;
  }

  return plans.map((plan) => {
    const hasRulesetOverride = thresholdOverrides.has(plan.rulesetId);
    const hasPlanFieldOverride =
      hasFieldOverrides &&
      plan.fieldEvaluations.some((ev) =>
        fieldThresholdOverrides!.has(makeOverwriteKey(plan.rulesetId, ev.field))
      );
    if (!hasRulesetOverride && !hasPlanFieldOverride) {
      return plan;
    }

    const nextPatches: Record<string, unknown> = {};
    const nextProposedOverwrites: Record<string, unknown> = {};
    const nextTriage: string[] = [];

    const nextEvaluations = plan.fieldEvaluations.map((ev): FieldEvaluation => {
      let nextEv = ev;

      if (ev.status !== "missing_answer") {
        const fieldKey = makeOverwriteKey(plan.rulesetId, ev.field);
        const fieldOverride = fieldThresholdOverrides?.get(fieldKey);
        const rulesetOverride = !ev.hasCustomThreshold
          ? thresholdOverrides.get(plan.rulesetId)
          : undefined;
        const override = fieldOverride ?? rulesetOverride;

        if (override !== undefined) {
          const meetsThreshold = ev.probabilityOrConfidence >= override;
          const hasExisting = isNonEmptyValue(ev.existingValue);
          const writeMode = ev.writeMode ?? "fill_if_empty";

          if (writeMode === "fill_if_empty" && hasExisting) {
            if (existingMode === "respect_rules") {
              nextEv = {
                ...ev,
                status: "skip_existing",
                meetsThreshold,
                thresholdUsed: override,
                triageMessage: undefined,
              };
            } else if (!ev.wouldChange) {
              nextEv = {
                ...ev,
                status: "skip_existing",
                meetsThreshold,
                thresholdUsed: override,
                triageMessage: undefined,
              };
            } else if (meetsThreshold) {
              nextEv = {
                ...ev,
                status: "apply",
                meetsThreshold: true,
                thresholdUsed: override,
                triageMessage: undefined,
              };
            } else {
              nextEv = {
                ...ev,
                status: "triage",
                meetsThreshold: false,
                thresholdUsed: override,
                triageMessage: undefined,
              };
            }
          } else {
            nextEv = {
              ...ev,
              status: meetsThreshold ? "apply" : "triage",
              meetsThreshold,
              thresholdUsed: override,
              triageMessage: meetsThreshold
                ? undefined
                : ev.triageMessage ?? buildReGatedTriageMessage(ev),
            };
          }
        }
      }

      if (nextEv.status === "apply") {
        nextPatches[nextEv.field] = nextEv.proposedValue;
      } else if (
        existingMode === "respect_rules" &&
        nextEv.status === "skip_existing" &&
        nextEv.wouldChange &&
        nextEv.meetsThreshold &&
        nextEv.proposedValue !== undefined
      ) {
        nextProposedOverwrites[nextEv.field] = nextEv.proposedValue;
      }

      if (nextEv.triageMessage) {
        nextTriage.push(nextEv.triageMessage);
      }

      return nextEv;
    });

    return {
      ...plan,
      fieldEvaluations: nextEvaluations,
      fieldPatches: nextPatches,
      proposedOverwrites: nextProposedOverwrites,
      triageSuggestions: nextTriage,
    };
  });
}

/**
 * Produces shallow-cloned EvaluationPlans applying a TriageMode to low-confidence
 * (`status === "triage"`) fields.
 * Optional `acceptedGuessKeys` (`rulesetId::field`) promotes individual uncertain
 * fields even when the resolved mode is `"skip_flags"` or `"write_flags"`.
 * Optional `fieldTriageModes` (`rulesetId::field` -> mode or `null` to inherit)
 * and `rulesetTriageModes` (`rulesetId` -> mode) override effective fallback modes
 * per field / per ruleset.
 */
export function applyTriageMode(
  plans: EvaluationPlan[],
  mode: TriageMode,
  acceptedGuessKeys?: ReadonlySet<string>,
  fieldTriageModes?: ReadonlyMap<string, TriageMode | null>,
  rulesetTriageModes?: ReadonlyMap<string, TriageMode>
): EvaluationPlan[] {
  const hasFieldOverrides = Boolean(fieldTriageModes && fieldTriageModes.size > 0);
  const hasRulesetOverrides = Boolean(rulesetTriageModes && rulesetTriageModes.size > 0);
  const hasGuesses = Boolean(acceptedGuessKeys && acceptedGuessKeys.size > 0);
  const hasFieldTriageMode = plans.some((plan) =>
    plan.fieldEvaluations.some((ev) => ev.fieldTriageMode !== undefined)
  );

  if (
    mode === "write_flags" &&
    !hasGuesses &&
    !hasFieldOverrides &&
    !hasRulesetOverrides &&
    !hasFieldTriageMode
  ) {
    return plans;
  }

  return plans.map((plan) => {
    const removedMessages = new Set<string>();
    const nextPatches: Record<string, unknown> = { ...plan.fieldPatches };
    const rulesetFallback: TriageMode =
      rulesetTriageModes?.get(plan.rulesetId) ?? mode;

    const nextEvaluations = plan.fieldEvaluations.map((ev): FieldEvaluation => {
      if (ev.status !== "triage") {
        return ev;
      }
      const key = makeOverwriteKey(plan.rulesetId, ev.field);
      let effectiveMode: TriageMode;
      if (fieldTriageModes?.has(key)) {
        effectiveMode = fieldTriageModes.get(key) ?? rulesetFallback;
      } else if (ev.fieldTriageMode) {
        effectiveMode = ev.fieldTriageMode;
      } else {
        effectiveMode = rulesetFallback;
      }

      const promoted =
        isGuessSelectableEvaluation(ev) &&
        (effectiveMode === "apply_best_guess" || (acceptedGuessKeys?.has(key) ?? false));

      if (promoted) {
        if (ev.triageMessage) removedMessages.add(ev.triageMessage);
        nextPatches[ev.field] = ev.proposedValue;
        return {
          ...ev,
          status: "apply",
          appliedBestGuess: true,
          triageMessage: undefined,
        };
      }

      if (effectiveMode === "skip_flags" || effectiveMode === "apply_best_guess") {
        if (ev.triageMessage) removedMessages.add(ev.triageMessage);
        return {
          ...ev,
          triageSkipped: true,
          triageMessage: undefined,
        };
      }

      // effectiveMode === "write_flags" and not promoted: keep untouched
      return ev;
    });

    const nextTriage = plan.triageSuggestions.filter(
      (msg) => !removedMessages.has(msg)
    );

    return {
      ...plan,
      fieldEvaluations: nextEvaluations,
      fieldPatches: nextPatches,
      triageSuggestions: nextTriage,
    };
  });
}

export interface FieldOverviewValueEntry {
  label: string;
  count: number;
  pct: number;
  exactPct: number;
  guessCount: number;
}

export interface BulkFieldOverview {
  key: string;
  rulesetId: string;
  field: string;
  description?: string;
  hasCustomThreshold: boolean;
  eligibleCount: number;
  alreadyFilledCount: number;
  confidentCount: number;
  bestGuessCount: number;
  writtenCount: number;
  belowCount: number;
  flaggedCount: number;
  coveragePct: number;
  appliedEntries: FieldOverviewValueEntry[];
  distinctProposedValues: string[];
}

function isBooleanLabelSet(labels: ReadonlyArray<string>): boolean {
  return (
    labels.length > 0 &&
    labels.every((label) => label === "true" || label === "false")
  );
}

/**
 * Sorts proposed value labels in an intuitive order:
 * - Numeric values ascending (4, 5, 6, 7)
 * - Boolean values with `true` before `false`
 * - Everything else alphabetically
 */
export function sortFieldValueLabels(labels: ReadonlyArray<string>): string[] {
  const unique = Array.from(new Set(labels));
  if (unique.length === 0) return [];
  if (unique.every((label) => isNumericDistributionLabel(label))) {
    return unique.sort((a, b) => Number(a) - Number(b));
  }
  if (isBooleanLabelSet(unique)) {
    return unique.sort((a, b) => (a === b ? 0 : a === "true" ? -1 : 1));
  }
  return unique.sort((a, b) => a.localeCompare(b));
}

/**
 * Counts raw confidences meeting `threshold` using the same unrounded
 * comparison (`conf >= threshold`) as the evaluator and re-gater.
 */
export function countEvaluationsMeetingThreshold(
  confidences: ReadonlyArray<number>,
  threshold: number
): number {
  let count = 0;
  for (const conf of confidences) {
    if (conf >= threshold) {
      count += 1;
    }
  }
  return count;
}

/**
 * Summarizes per-field coverage and applied value distributions across a bulk
 * dry-run batch. Existing preserved values (`skip_existing`) are tracked in
 * `alreadyFilledCount` and excluded from `eligibleCount` so Step 1 and Step 2
 * counts match 1-to-1.
 */
export function summarizeBulkFieldOverviews(
  items: ReadonlyArray<{ plans: EvaluationPlan[] }>
): BulkFieldOverview[] {
  interface MutableOverview {
    key: string;
    rulesetId: string;
    field: string;
    description?: string;
    hasCustomThreshold: boolean;
    eligibleCount: number;
    alreadyFilledCount: number;
    confidentCount: number;
    bestGuessCount: number;
    writtenCount: number;
    belowCount: number;
    flaggedCount: number;
    appliedCounts: Map<string, number>;
    guessCounts: Map<string, number>;
    proposedSet: Set<string>;
  }

  const map = new Map<string, MutableOverview>();

  const getOrCreate = (
    rulesetId: string,
    ev: FieldEvaluation
  ): MutableOverview => {
    const key = makeOverwriteKey(rulesetId, ev.field);
    let entry = map.get(key);
    if (!entry) {
      entry = {
        key,
        rulesetId,
        field: ev.field,
        ...(ev.description ? { description: ev.description } : {}),
        hasCustomThreshold: ev.hasCustomThreshold === true,
        eligibleCount: 0,
        alreadyFilledCount: 0,
        confidentCount: 0,
        bestGuessCount: 0,
        writtenCount: 0,
        belowCount: 0,
        flaggedCount: 0,
        appliedCounts: new Map<string, number>(),
        guessCounts: new Map<string, number>(),
        proposedSet: new Set<string>(),
      };
      map.set(key, entry);
    } else {
      if (!entry.description && ev.description) entry.description = ev.description;
      if (ev.hasCustomThreshold) entry.hasCustomThreshold = true;
    }
    return entry;
  };

  for (const item of items) {
    for (const plan of item.plans) {
      for (const ev of plan.fieldEvaluations) {
        if (ev.status === "missing_answer") {
          continue;
        }
        const entry = getOrCreate(plan.rulesetId, ev);

        if (ev.status === "skip_existing") {
          entry.alreadyFilledCount += 1;
          continue;
        }

        entry.eligibleCount += 1;
        if (ev.proposedValue !== undefined) {
          const proposedLabel = String(ev.proposedValue);
          if (proposedLabel !== "") {
            entry.proposedSet.add(proposedLabel);
          }
        }

        const isWritten = ev.field in plan.fieldPatches;
        if (isWritten) {
          entry.writtenCount += 1;
          const writtenLabel = String(plan.fieldPatches[ev.field]);
          entry.appliedCounts.set(
            writtenLabel,
            (entry.appliedCounts.get(writtenLabel) ?? 0) + 1
          );
          if (ev.appliedBestGuess === true) {
            entry.bestGuessCount += 1;
            entry.guessCounts.set(
              writtenLabel,
              (entry.guessCounts.get(writtenLabel) ?? 0) + 1
            );
          } else {
            entry.confidentCount += 1;
          }
        } else {
          entry.belowCount += 1;
          if (ev.status === "triage" && !ev.triageSkipped) {
            entry.flaggedCount += 1;
          }
        }
      }
    }
  }

  return Array.from(map.values()).map((entry): BulkFieldOverview => {
    const coveragePct =
      entry.eligibleCount > 0
        ? Math.round((entry.writtenCount / entry.eligibleCount) * 100)
        : 0;

    const rawEntries: FieldOverviewValueEntry[] = Array.from(
      entry.appliedCounts.entries()
    ).map(([label, count]) => {
      const exactPct =
        entry.writtenCount > 0 ? (count / entry.writtenCount) * 100 : 0;
      return {
        label,
        count,
        pct: Math.round(exactPct),
        exactPct,
        guessCount: entry.guessCounts.get(label) ?? 0,
      };
    });

    const labels = rawEntries.map((item) => item.label);
    if (
      labels.length > 0 &&
      (labels.every((l) => isNumericDistributionLabel(l)) ||
        isBooleanLabelSet(labels))
    ) {
      const ordered = sortFieldValueLabels(labels);
      rawEntries.sort(
        (a, b) => ordered.indexOf(a.label) - ordered.indexOf(b.label)
      );
    } else {
      rawEntries.sort(
        (a, b) => b.count - a.count || a.label.localeCompare(b.label)
      );
    }

    return {
      key: entry.key,
      rulesetId: entry.rulesetId,
      field: entry.field,
      ...(entry.description ? { description: entry.description } : {}),
      hasCustomThreshold: entry.hasCustomThreshold,
      eligibleCount: entry.eligibleCount,
      alreadyFilledCount: entry.alreadyFilledCount,
      confidentCount: entry.confidentCount,
      bestGuessCount: entry.bestGuessCount,
      writtenCount: entry.writtenCount,
      belowCount: entry.belowCount,
      flaggedCount: entry.flaggedCount,
      coveragePct,
      appliedEntries: rawEntries,
      distinctProposedValues: sortFieldValueLabels(Array.from(entry.proposedSet)),
    };
  });
}

export function applyDefaultTriageModes(
  plans: EvaluationPlan[]
): EvaluationPlan[] {
  return plans.map(
    (plan) => applyTriageMode([plan], plan.defaultTriageMode ?? "write_flags")[0]
  );
}

/**
 * Returns the confidence score for a written field matching `valueLabel`, using
 * the exact same predicate as `summarizeBulkFieldOverviews` so Step 2 counts
 * and Step 3 filtered counts always stay 1:1.
 */
export function getWrittenFieldConfidence(
  item: { plans: EvaluationPlan[] },
  rulesetId: string,
  field: string,
  valueLabel: string
): number | null {
  for (const plan of item.plans) {
    if (plan.rulesetId !== rulesetId) continue;
    for (const ev of plan.fieldEvaluations) {
      if (
        ev.field !== field ||
        ev.status === "missing_answer" ||
        ev.status === "skip_existing"
      ) {
        continue;
      }
      if (
        ev.field in plan.fieldPatches &&
        String(plan.fieldPatches[ev.field]) === valueLabel
      ) {
        return ev.probabilityOrConfidence;
      }
    }
  }
  return null;
}
