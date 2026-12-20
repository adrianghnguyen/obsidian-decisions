import { parse as parseYaml } from "yaml";
import type {
  ChoiceFieldRule,
  DecisionsConfig,
  FieldRule,
  NoulFieldRule,
  RulesetConfig,
  ScoreFieldRule,
  TagRulesConfig,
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

  if (type === "noul") {
    let flagAbove: number | undefined;
    if (raw.flag_above !== undefined) {
      if (!isProbability(raw.flag_above)) {
        errors.push(`${path}.flag_above must be a number between 0 and 1.`);
      } else {
        flagAbove = raw.flag_above;
      }
    }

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
      instructions: typeof raw.instructions === "string" ? raw.instructions.trim() : "",
      write_mode: writeMode,
      threshold,
      flag_above: flagAbove,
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
      instructions: typeof raw.instructions === "string" ? raw.instructions.trim() : "",
      criteria,
      write_mode: writeMode,
      threshold,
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
    instructions: typeof raw.instructions === "string" ? raw.instructions.trim() : "",
    criteria,
    write_mode: writeMode,
    threshold,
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
      typeof rawRuleset.version !== "number" ||
      !Number.isInteger(rawRuleset.version) ||
      rawRuleset.version < 1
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

    rulesets[rulesetId] = {
      glob: typeof rawRuleset.glob === "string" ? rawRuleset.glob.trim() : "",
      version: typeof rawRuleset.version === "number" ? rawRuleset.version : 1,
      track_body_hash: trackBodyHash,
      auto_apply_threshold: autoApplyThreshold,
      fields,
      tag_rules: tagRules,
    };
  }

  if (errors.length > 0) {
    return null;
  }

  return { model, rulesets };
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
  const combinedRulesets: Record<string, unknown> = {};

  // 1. Optional frontmatter (`model` and/or `rulesets`)
  const fmMatch = content.match(FRONTMATTER_RE);
  if (fmMatch) {
    try {
      const fmRaw = parseYaml(fmMatch[1]);
      if (isRecord(fmRaw)) {
        if (fmRaw.model !== undefined) {
          model = fmRaw.model;
        }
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

    if (blockRaw.rulesets !== undefined) {
      if (isRecord(blockRaw.rulesets)) {
        mergeRulesets(combinedRulesets, blockRaw.rulesets, errors);
      } else {
        errors.push(`Code block #${blockIndex} \`rulesets\` must be a mapping object.`);
      }
    } else {
      const shorthand: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(blockRaw)) {
        if (key === "model") {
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
    rulesets: combinedRulesets,
  };

  const config = validateParsedDocument(assembled, errors);
  return { config, errors };
}
