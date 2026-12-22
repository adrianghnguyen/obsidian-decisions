import {
  buildPresetRuleset,
  hasSemanticRulesetChange,
  type StarterPresetId,
} from "../../core/ruleset-builder-helpers";
import { parseRulesetDocument } from "../../core/ruleset-schema";
import {
  applyConfigToDocument,
  inspectRulesetDocument,
  type DecisionsGlobals,
  type SerializerResult,
} from "../../core/ruleset-serializer";
import type { DecisionsConfig, RulesetConfig } from "../../core/types";

export interface BuilderRuleEntry {
  uid: string;
  originalId: string | null;
  id: string;
  title: string;
  description: string;
  autoSlug: boolean;
  config: RulesetConfig;
  baselineConfig: RulesetConfig | null;
}

export interface BuilderDocumentState {
  filePath: string;
  originalContent: string;
  globals: DecisionsGlobals;
  rules: BuilderRuleEntry[];
  errors: string[];
  savedSnapshot: string;
  nextUid: number;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function humanizeId(id: string): string {
  return id
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase())
    .trim();
}

function computeSnapshot(globals: DecisionsGlobals, rules: BuilderRuleEntry[]): string {
  return JSON.stringify({
    globals,
    rules: rules.map((r) => ({
      id: r.id,
      title: r.title,
      description: r.description,
      config: r.config,
    })),
  });
}

export function loadBuilderState(
  content: string,
  filePath: string,
  defaultModel = "gemini-decision-2"
): BuilderDocumentState {
  if (!content.trim()) {
    const globals: DecisionsGlobals = { model: defaultModel };
    const rules: BuilderRuleEntry[] = [];
    return {
      filePath,
      originalContent: content,
      globals,
      rules,
      errors: [],
      savedSnapshot: computeSnapshot(globals, rules),
      nextUid: 1,
    };
  }

  const parsed = parseRulesetDocument(content, filePath);
  const info = inspectRulesetDocument(content, filePath);

  if (!parsed.config) {
    const globals: DecisionsGlobals = { model: defaultModel };
    const rules: BuilderRuleEntry[] = [];
    return {
      filePath,
      originalContent: content,
      globals,
      rules,
      errors: parsed.errors,
      savedSnapshot: computeSnapshot(globals, rules),
      nextUid: 1,
    };
  }

  const globals: DecisionsGlobals = {
    model: parsed.config.model ?? defaultModel,
    triage_mode: parsed.config.triage_mode,
    exclude: parsed.config.exclude ? [...parsed.config.exclude] : undefined,
    where: parsed.config.where ? clone(parsed.config.where) : undefined,
    exclude_where: parsed.config.exclude_where
      ? clone(parsed.config.exclude_where)
      : undefined,
  };

  let nextUid = 1;
  const rules: BuilderRuleEntry[] = Object.entries(parsed.config.rulesets).map(
    ([id, cfg]) => ({
      uid: `rule-${nextUid++}`,
      originalId: id,
      id,
      title: info.headings[id] ?? humanizeId(id),
      description: info.descriptions[id] ?? "",
      autoSlug: false,
      config: clone(cfg),
      baselineConfig: clone(cfg),
    })
  );

  return {
    filePath,
    originalContent: content,
    globals,
    rules,
    errors: [],
    savedSnapshot: computeSnapshot(globals, rules),
    nextUid,
  };
}

export function isBuilderDirty(state: BuilderDocumentState): boolean {
  return computeSnapshot(state.globals, state.rules) !== state.savedSnapshot;
}

export function getRulesNeedingRecheck(state: BuilderDocumentState): BuilderRuleEntry[] {
  return state.rules.filter((r) => {
    if (!r.baselineConfig) return false;
    return hasSemanticRulesetChange(r.baselineConfig, r.config);
  });
}

export function bumpVersionsForRecheck(state: BuilderDocumentState): number {
  const needing = getRulesNeedingRecheck(state);
  for (const r of needing) {
    r.config.version = Math.max(1, r.config.version + 1);
  }
  return needing.length;
}

export function toDecisionsConfig(state: BuilderDocumentState): DecisionsConfig {
  const rulesets: Record<string, RulesetConfig> = {};
  for (const r of state.rules) {
    rulesets[r.id] = clone(r.config);
  }
  return {
    model: state.globals.model,
    triage_mode: state.globals.triage_mode,
    exclude: state.globals.exclude ? [...state.globals.exclude] : undefined,
    where: state.globals.where ? clone(state.globals.where) : undefined,
    exclude_where: state.globals.exclude_where
      ? clone(state.globals.exclude_where)
      : undefined,
    rulesets,
  };
}

function makeUniqueRuleId(state: BuilderDocumentState, baseId: string): string {
  const existing = new Set(state.rules.map((r) => r.id));
  if (!existing.has(baseId)) return baseId;
  let n = 2;
  while (existing.has(`${baseId}-${n}`)) n += 1;
  return `${baseId}-${n}`;
}

export function addBuilderRuleset(
  state: BuilderDocumentState,
  presetId: StarterPresetId
): BuilderRuleEntry {
  const preset = buildPresetRuleset(presetId);
  const id = makeUniqueRuleId(state, preset.id);
  const entry: BuilderRuleEntry = {
    uid: `rule-${state.nextUid++}`,
    originalId: null,
    id,
    title: preset.title,
    description: preset.description,
    autoSlug: true,
    config: clone(preset.config),
    baselineConfig: null,
  };
  state.rules.push(entry);
  return entry;
}

export function duplicateBuilderRuleset(
  state: BuilderDocumentState,
  uid: string
): BuilderRuleEntry | null {
  const idx = state.rules.findIndex((r) => r.uid === uid);
  if (idx === -1) return null;
  const source = state.rules[idx];
  const id = makeUniqueRuleId(state, `${source.id}-copy`);
  const copy: BuilderRuleEntry = {
    uid: `rule-${state.nextUid++}`,
    originalId: null,
    id,
    title: `${source.title} Copy`,
    description: source.description,
    autoSlug: false,
    config: clone(source.config),
    baselineConfig: null,
  };
  state.rules.splice(idx + 1, 0, copy);
  return copy;
}

export function deleteBuilderRuleset(
  state: BuilderDocumentState,
  uid: string
): boolean {
  if (state.rules.length <= 1) return false;
  const idx = state.rules.findIndex((r) => r.uid === uid);
  if (idx === -1) return false;
  state.rules.splice(idx, 1);
  return true;
}

export function serializeBuilderStateToDocument(
  state: BuilderDocumentState
): SerializerResult {
  const renames: Array<{ from: string; to: string }> = [];
  const titles: Record<string, string> = {};
  const descriptions: Record<string, string> = {};

  for (const r of state.rules) {
    if (r.originalId && r.originalId !== r.id) {
      renames.push({ from: r.originalId, to: r.id });
    }
    titles[r.id] = r.title;
    if (r.description.trim()) {
      descriptions[r.id] = r.description.trim();
    }
  }

  return applyConfigToDocument(state.originalContent, toDecisionsConfig(state), {
    filePath: state.filePath,
    titles,
    descriptions,
    renames,
  });
}

export function markBuilderStateSaved(
  state: BuilderDocumentState,
  savedContent: string
): void {
  state.originalContent = savedContent;
  for (const r of state.rules) {
    r.originalId = r.id;
    r.baselineConfig = clone(r.config);
  }
  state.savedSnapshot = computeSnapshot(state.globals, state.rules);
}
