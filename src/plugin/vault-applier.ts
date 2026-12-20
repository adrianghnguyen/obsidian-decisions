import type { App, TFile } from "obsidian";
import { normalizeTagName } from "../core/evaluator";
import { DECISIONS_STATE_KEY, upsertStateStamp } from "../core/state";
import type { EvaluationPlan } from "../core/types";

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

/**
 * Applies an EvaluationPlan atomically through Obsidian's file manager so
 * open editors, Bases, and Dataview refresh without file conflicts.
 *
 * When multiple plans are applied sequentially to the same note,
 * `decisions_state` is recomputed inside `processFrontMatter` from the live
 * frontmatter so earlier ruleset stamps are preserved.
 */
export async function applyEvaluationPlan(
  app: App,
  file: TFile,
  plan: EvaluationPlan
): Promise<void> {
  await app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(plan.fieldPatches)) {
      fm[key] = value;
    }

    if (plan.tagsToAdd.length > 0) {
      const existing = toStringArray(fm.tags);
      const seen = new Set(existing.map((tag) => normalizeTagName(tag).toLowerCase()));
      const merged = [...existing];
      for (const rawTag of plan.tagsToAdd) {
        const normalized = normalizeTagName(rawTag);
        if (normalized && !seen.has(normalized.toLowerCase())) {
          seen.add(normalized.toLowerCase());
          merged.push(normalized);
        }
      }
      fm.tags = merged;
    }

    if (plan.triageSuggestions.length > 0) {
      fm.needs_triage = true;
      const existing = toStringArray(fm.triage_suggestions);
      const seen = new Set(existing);
      const merged = [...existing];
      for (const suggestion of plan.triageSuggestions) {
        if (!seen.has(suggestion)) {
          seen.add(suggestion);
          merged.push(suggestion);
        }
      }
      fm.triage_suggestions = merged;
    }

    if (plan.nextDecisionsState !== undefined) {
      fm[DECISIONS_STATE_KEY] = upsertStateStamp(
        fm,
        plan.rulesetId,
        plan.version,
        plan.bodyHash
      );
    }
  });
}
