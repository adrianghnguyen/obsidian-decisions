import type {
  DecisionsConfig,
  FilterClause,
  FilterOperatorCondition,
} from "./types";

export interface RulesetDependencyInfo {
  rulesetId: string;
  /** Required `where` fields whose absence causes fail-closed exclusion. */
  requiredFields: string[];
  /** Maps each required field to upstream ruleset IDs whose `fields` produce it. */
  fieldProducers: Record<string, string[]>;
  /** Direct upstream ruleset IDs that produce at least one required field. */
  upstreamRulesets: string[];
  /** Topological execution order ending in `rulesetId` (cycle-safe). */
  stageOrder: string[];
}

function isConditionFailClosedWhenMissing(condition: FilterOperatorCondition): boolean {
  for (const [opKey, expected] of Object.entries(condition)) {
    if (expected === undefined) {
      continue;
    }
    if (opKey === "exists") {
      if (expected === true) {
        return true;
      }
      continue;
    }
    if (opKey === "not_contains" || opKey === "not_contains_any") {
      continue;
    }
    return true;
  }
  return false;
}

function collectRequiredWhereFields(
  clause: FilterClause | undefined,
  out: Set<string>
): void {
  if (!clause) {
    return;
  }
  for (const [field, condition] of Object.entries(clause)) {
    if (field.startsWith("file.")) {
      continue;
    }
    if (isConditionFailClosedWhenMissing(condition)) {
      out.add(field);
    }
  }
}

/**
 * Infers direct and transitive ruleset dependencies from `where` clauses and
 * other rulesets' `fields` definitions. Pure and cycle-safe.
 */
export function resolveRulesetDependencies(
  config: DecisionsConfig,
  rulesetId: string
): RulesetDependencyInfo {
  const ruleset = config.rulesets[rulesetId];
  if (!ruleset) {
    return {
      rulesetId,
      requiredFields: [],
      fieldProducers: {},
      upstreamRulesets: [],
      stageOrder: [],
    };
  }

  // Build map: fieldName -> producing ruleset IDs (preserving config order)
  const allProducersByField = new Map<string, string[]>();
  for (const [id, r] of Object.entries(config.rulesets)) {
    for (const fieldName of Object.keys(r.fields ?? {})) {
      const list = allProducersByField.get(fieldName) ?? [];
      list.push(id);
      allProducersByField.set(fieldName, list);
    }
  }

  const getDirectDeps = (
    targetId: string
  ): {
    requiredFields: string[];
    fieldProducers: Record<string, string[]>;
    upstreamRulesets: string[];
  } => {
    const target = config.rulesets[targetId];
    if (!target) {
      return { requiredFields: [], fieldProducers: {}, upstreamRulesets: [] };
    }
    const reqSet = new Set<string>();
    collectRequiredWhereFields(config.where, reqSet);
    collectRequiredWhereFields(target.where, reqSet);

    const requiredFields = Array.from(reqSet);
    const fieldProducers: Record<string, string[]> = {};
    const upstreamSet = new Set<string>();

    for (const field of requiredFields) {
      const producers = (allProducersByField.get(field) ?? []).filter(
        (id) => id !== targetId
      );
      if (producers.length > 0) {
        fieldProducers[field] = producers;
        for (const producerId of producers) {
          upstreamSet.add(producerId);
        }
      }
    }

    return {
      requiredFields,
      fieldProducers,
      upstreamRulesets: Array.from(upstreamSet),
    };
  };

  const direct = getDirectDeps(rulesetId);

  // Topological post-order DFS for stageOrder (cycle-safe)
  const stageOrder: string[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();

  const visit = (id: string): void => {
    if (visited.has(id) || visiting.has(id)) {
      return;
    }
    visiting.add(id);
    const deps = id === rulesetId ? direct.upstreamRulesets : getDirectDeps(id).upstreamRulesets;
    for (const depId of deps) {
      visit(depId);
    }
    visiting.delete(id);
    visited.add(id);
    stageOrder.push(id);
  };

  visit(rulesetId);

  return {
    rulesetId,
    requiredFields: direct.requiredFields,
    fieldProducers: direct.fieldProducers,
    upstreamRulesets: direct.upstreamRulesets,
    stageOrder,
  };
}

/**
 * Returns all ruleset IDs in `config` that directly depend on fields produced
 * by `upstreamRulesetId`.
 */
export function findDownstreamRulesets(
  config: DecisionsConfig,
  upstreamRulesetId: string
): string[] {
  const downstream: string[] = [];
  for (const id of Object.keys(config.rulesets)) {
    if (id === upstreamRulesetId) {
      continue;
    }
    const deps = resolveRulesetDependencies(config, id);
    if (deps.upstreamRulesets.includes(upstreamRulesetId)) {
      downstream.push(id);
    }
  }
  return downstream;
}
