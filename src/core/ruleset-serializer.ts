import {
  Document,
  isMap,
  isPair,
  isScalar,
  isSeq,
  Pair,
  parseDocument,
  Scalar,
  YAMLMap,
  YAMLSeq,
} from "yaml";
import { validateRulesetId } from "./ruleset-builder-helpers";
import { parseRulesetDocument } from "./ruleset-schema";
import type {
  DecisionsConfig,
  FieldRule,
  FilterClause,
  RulesetConfig,
  TagRulesConfig,
  TriageMode,
} from "./types";

const GLOBAL_KEYS = new Set([
  "model",
  "triage_mode",
  "exclude",
  "where",
  "exclude_where",
]);

const FRONTMATTER_LF_RE = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/;
const FENCED_3GRP_RE = /(```[ \t]*(yaml|yml|decisions)[ \t]*\n)([\s\S]*?)(```)/gi;

export interface FencedBlockLocation {
  index: number;
  fenceLang: string;
  fullStart: number;
  fullEnd: number;
  yamlStart: number;
  yamlEnd: number;
  yamlText: string;
  hasRulesetsWrapper: boolean;
  rulesetIds: string[];
  globalKeys: string[];
}

export interface RulesetLocation {
  kind: "yaml_root" | "frontmatter" | "fenced_block";
  blockIndex?: number;
  fenceLang?: string;
  hasRulesetsWrapper: boolean;
  pathPrefix: string[];
}

export interface DocumentInspection {
  format: "markdown" | "yaml";
  hasBom: boolean;
  eol: "\r\n" | "\n";
  frontmatter?: {
    fullStart: number;
    fullEnd: number;
    yamlStart: number;
    yamlEnd: number;
    yamlText: string;
    globalKeys: string[];
    rulesetIds: string[];
  };
  blocks: FencedBlockLocation[];
  rulesetLocations: Record<string, RulesetLocation>;
  headings: Record<string, string>;
  descriptions: Record<string, string>;
}

export interface SerializerResult {
  updated: string;
  changed: boolean;
  errors: string[];
}

export interface DecisionsGlobals {
  model?: string;
  triage_mode?: TriageMode;
  exclude?: string[];
  where?: FilterClause;
  exclude_where?: FilterClause;
}

function splitBomAndNormalize(content: string): {
  hasBom: boolean;
  eol: "\r\n" | "\n";
  text: string;
} {
  const hasBom = content.startsWith("\uFEFF");
  const withoutBom = hasBom ? content.slice(1) : content;
  const eol: "\r\n" | "\n" = /\r\n/.test(withoutBom) ? "\r\n" : "\n";
  const text = withoutBom.replace(/\r\n/g, "\n");
  return { hasBom, eol, text };
}

function restoreBomAndEol(text: string, hasBom: boolean, eol: "\r\n" | "\n"): string {
  const withEol = eol === "\r\n" ? text.replace(/\n/g, "\r\n") : text;
  return hasBom ? "\uFEFF" + withEol : withEol;
}

function getPairKeyString(pair: Pair): string | null {
  if (isScalar(pair.key)) {
    return typeof pair.key.value === "string" ? pair.key.value : String(pair.key.value ?? "");
  }
  return null;
}

function extractHeadingAndDescription(prefixText: string): {
  heading?: string;
  description?: string;
} {
  const lines = prefixText.split("\n");
  // Trim trailing blank lines
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") {
    lines.pop();
  }
  const descLines: string[] = [];
  let heading: string | undefined;

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line) {
      if (descLines.length > 0) {
        // Keep scanning for a heading directly above the paragraph
        continue;
      }
      continue;
    }
    if (/^```/.test(line)) {
      break;
    }
    const hMatch = line.match(/^#{1,6}\s+(.+)$/);
    if (hMatch) {
      heading = hMatch[1].trim();
      break;
    }
    // Only capture prose right above the block if we haven't crossed a blank line gap into another section
    if (descLines.length < 3 && !/^[-*]\s/.test(line) && !/^>/.test(line)) {
      descLines.unshift(line);
    } else {
      break;
    }
  }

  return {
    heading,
    description: descLines.length > 0 ? descLines.join(" ") : undefined,
  };
}

export function inspectRulesetDocument(
  content: string,
  filePath?: string
): DocumentInspection {
  const { hasBom, eol, text } = splitBomAndNormalize(content);
  const isMarkdownPath = filePath?.toLowerCase().endsWith(".md") ?? false;
  FENCED_3GRP_RE.lastIndex = 0;
  const hasFenced = FENCED_3GRP_RE.test(text);
  FENCED_3GRP_RE.lastIndex = 0;

  const format: "markdown" | "yaml" = !isMarkdownPath && !hasFenced ? "yaml" : "markdown";

  const inspection: DocumentInspection = {
    format,
    hasBom,
    eol,
    blocks: [],
    rulesetLocations: {},
    headings: {},
    descriptions: {},
  };

  if (format === "yaml") {
    const doc = parseDocument(text);
    if (isMap(doc.contents)) {
      const rulesetsNode = doc.contents.get("rulesets", true);
      if (isMap(rulesetsNode)) {
        for (const pair of rulesetsNode.items) {
          if (isPair(pair)) {
            const key = getPairKeyString(pair);
            if (key) {
              inspection.rulesetLocations[key] = {
                kind: "yaml_root",
                hasRulesetsWrapper: true,
                pathPrefix: ["rulesets", key],
              };
            }
          }
        }
      }
    }
    return inspection;
  }

  // Markdown
  const fmMatch = text.match(FRONTMATTER_LF_RE);
  let bodyOffset = 0;
  if (fmMatch) {
    const fullStart = 0;
    const fullEnd = fmMatch[0].length;
    const yamlStart = 4; // "---\n" (or matched opener length)
    const openerMatch = fmMatch[0].match(/^---[ \t]*\n/);
    const actualYamlStart = openerMatch ? openerMatch[0].length : yamlStart;
    const yamlText = fmMatch[1];
    const yamlEnd = actualYamlStart + yamlText.length;
    const globalKeys: string[] = [];
    const rulesetIds: string[] = [];

    const fmDoc = parseDocument(yamlText);
    if (isMap(fmDoc.contents)) {
      for (const pair of fmDoc.contents.items) {
        if (!isPair(pair)) continue;
        const key = getPairKeyString(pair);
        if (!key) continue;
        if (GLOBAL_KEYS.has(key)) {
          globalKeys.push(key);
        } else if (key === "rulesets" && isMap(pair.value)) {
          for (const rsPair of pair.value.items) {
            if (!isPair(rsPair)) continue;
            const rsId = getPairKeyString(rsPair);
            if (rsId) {
              rulesetIds.push(rsId);
              inspection.rulesetLocations[rsId] = {
                kind: "frontmatter",
                hasRulesetsWrapper: true,
                pathPrefix: ["rulesets", rsId],
              };
            }
          }
        }
      }
    }

    inspection.frontmatter = {
      fullStart,
      fullEnd,
      yamlStart: actualYamlStart,
      yamlEnd,
      yamlText,
      globalKeys,
      rulesetIds,
    };
    bodyOffset = fullEnd;
  }

  const body = text.slice(bodyOffset);
  FENCED_3GRP_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  let blockIndex = 0;
  let prevBlockEnd = 0;

  while ((match = FENCED_3GRP_RE.exec(body)) !== null) {
    const opener = match[1];
    const fenceLang = match[2];
    const yamlText = match[3];
    const fullStart = bodyOffset + match.index;
    const fullEnd = fullStart + match[0].length;
    const yamlStart = fullStart + opener.length;
    const yamlEnd = yamlStart + yamlText.length;

    const rulesetIds: string[] = [];
    const globalKeys: string[] = [];
    let hasRulesetsWrapper = false;

    if (yamlText.trim().length > 0) {
      const doc = parseDocument(yamlText);
      if (doc.errors.length === 0 && isMap(doc.contents)) {
        for (const pair of doc.contents.items) {
          if (!isPair(pair)) continue;
          const key = getPairKeyString(pair);
          if (!key) continue;
          if (GLOBAL_KEYS.has(key)) {
            globalKeys.push(key);
          } else if (key === "rulesets" && isMap(pair.value)) {
            hasRulesetsWrapper = true;
            for (const rsPair of pair.value.items) {
              if (!isPair(rsPair)) continue;
              const rsId = getPairKeyString(rsPair);
              if (rsId) {
                rulesetIds.push(rsId);
                inspection.rulesetLocations[rsId] = {
                  kind: "fenced_block",
                  blockIndex,
                  fenceLang,
                  hasRulesetsWrapper: true,
                  pathPrefix: ["rulesets", rsId],
                };
              }
            }
          } else {
            rulesetIds.push(key);
            inspection.rulesetLocations[key] = {
              kind: "fenced_block",
              blockIndex,
              fenceLang,
              hasRulesetsWrapper: false,
              pathPrefix: [key],
            };
          }
        }
      }
    }

    if (rulesetIds.length === 1) {
      const between = body.slice(prevBlockEnd, match.index);
      const { heading, description } = extractHeadingAndDescription(between);
      if (heading) inspection.headings[rulesetIds[0]] = heading;
      if (description) inspection.descriptions[rulesetIds[0]] = description;
    }

    inspection.blocks.push({
      index: blockIndex,
      fenceLang,
      fullStart,
      fullEnd,
      yamlStart,
      yamlEnd,
      yamlText,
      hasRulesetsWrapper,
      rulesetIds,
      globalKeys,
    });
    blockIndex += 1;
    prevBlockEnd = match.index + match[0].length;
  }

  return inspection;
}

function shouldQuoteKey(key: string): boolean {
  return (
    key.startsWith("#") ||
    /[:\s{}[\],&*?|<>=!%@`'"\\]/.test(key) ||
    key.length === 0 ||
    /^(true|false|null|yes|no|on|off|~)$/i.test(key)
  );
}

function shouldQuoteStringValue(val: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}/.test(val) ||
    /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(val) ||
    /^(true|false|null|yes|no|on|off|~)$/i.test(val) ||
    val.startsWith("#") ||
    val.includes("*") ||
    val.includes("{") ||
    val.includes(":") ||
    val.includes("\n") ||
    val.trim() !== val ||
    val.length === 0
  );
}

function makeKeyNode(key: string): Scalar<string> {
  const node = new Scalar<string>(key);
  if (shouldQuoteKey(key)) {
    node.type = Scalar.QUOTE_DOUBLE;
  }
  return node;
}

function makeValueNode(doc: Document, value: unknown): unknown {
  if (typeof value === "string") {
    const node = new Scalar<string>(value);
    if (shouldQuoteStringValue(value)) {
      node.type = Scalar.QUOTE_DOUBLE;
    }
    return node;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return doc.createNode(value);
  }
  if (Array.isArray(value)) {
    const seq = new YAMLSeq();
    for (const item of value) {
      seq.add(makeValueNode(doc, item));
    }
    return seq;
  }
  if (value && typeof value === "object") {
    const map = new YAMLMap();
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      map.add(new Pair(makeKeyNode(k), makeValueNode(doc, v)));
    }
    return map;
  }
  return doc.createNode(value);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function findPairInMap(map: YAMLMap, key: string): Pair | undefined {
  for (const item of map.items) {
    if (isPair(item) && getPairKeyString(item) === key) {
      return item;
    }
  }
  return undefined;
}

function valuesAreEqual(existing: unknown, desired: unknown): boolean {
  if (isScalar(existing)) {
    return Object.is(existing.value, desired);
  }
  if (isSeq(existing) && Array.isArray(desired)) {
    if (existing.items.length !== desired.length) return false;
    return existing.items.every((item, idx) => valuesAreEqual(item, desired[idx]));
  }
  if (isMap(existing) && isPlainObject(desired)) {
    const desiredEntries = Object.entries(desired).filter(([, v]) => v !== undefined);
    const existingKeys = existing.items
      .filter(isPair)
      .map(getPairKeyString)
      .filter((k): k is string => k !== null);
    if (existingKeys.length !== desiredEntries.length) return false;
    return desiredEntries.every(([k, v]) => {
      const p = findPairInMap(existing, k);
      return p !== undefined && valuesAreEqual(p.value, v);
    });
  }
  return false;
}

/**
 * Recursively reconciles an existing `YAMLMap` against `desired`, leaving
 * unchanged nodes/comments untouched and removing keys whose desired value is `undefined`.
 */
function reconcileYamlMap(
  doc: Document,
  targetMap: YAMLMap,
  desired: Record<string, unknown>
): boolean {
  let changed = false;

  // 1. Delete removed keys or keys explicitly set to undefined
  for (let i = targetMap.items.length - 1; i >= 0; i -= 1) {
    const item = targetMap.items[i];
    if (!isPair(item)) continue;
    const key = getPairKeyString(item);
    if (key === null) continue;
    if (!(key in desired) || desired[key] === undefined) {
      targetMap.items.splice(i, 1);
      changed = true;
    }
  }

  // 2. Update existing keys in place or append new keys
  for (const [key, desiredVal] of Object.entries(desired)) {
    if (desiredVal === undefined) continue;
    const existingPair = findPairInMap(targetMap, key);
    if (!existingPair) {
      targetMap.add(new Pair(makeKeyNode(key), makeValueNode(doc, desiredVal)));
      changed = true;
      continue;
    }

    if (isPlainObject(desiredVal) && isMap(existingPair.value)) {
      if (reconcileYamlMap(doc, existingPair.value, desiredVal)) {
        changed = true;
      }
      continue;
    }

    if (Array.isArray(desiredVal) && isSeq(existingPair.value)) {
      if (reconcileYamlSeq(doc, existingPair.value, desiredVal)) {
        changed = true;
      }
      continue;
    }

    if (isScalar(existingPair.value) && (typeof desiredVal === "string" || typeof desiredVal === "number" || typeof desiredVal === "boolean")) {
      if (!Object.is(existingPair.value.value, desiredVal)) {
        existingPair.value.value = desiredVal;
        if (typeof desiredVal === "string" && shouldQuoteStringValue(desiredVal)) {
          existingPair.value.type = Scalar.QUOTE_DOUBLE;
        }
        changed = true;
      }
      continue;
    }

    if (!valuesAreEqual(existingPair.value, desiredVal)) {
      existingPair.value = makeValueNode(doc, desiredVal);
      changed = true;
    }
  }

  return changed;
}

function reconcileYamlSeq(doc: Document, targetSeq: YAMLSeq, desired: unknown[]): boolean {
  if (
    targetSeq.items.length === desired.length &&
    targetSeq.items.every((item, idx) => valuesAreEqual(item, desired[idx]))
  ) {
    return false;
  }

  if (targetSeq.items.length === desired.length) {
    let changed = false;
    for (let i = 0; i < desired.length; i += 1) {
      const existing = targetSeq.items[i];
      const next = desired[i];
      if (isScalar(existing) && (typeof next === "string" || typeof next === "number" || typeof next === "boolean")) {
        if (!Object.is(existing.value, next)) {
          existing.value = next;
          if (typeof next === "string" && shouldQuoteStringValue(next)) {
            existing.type = Scalar.QUOTE_DOUBLE;
          }
          changed = true;
        }
      } else if (!valuesAreEqual(existing, next)) {
        targetSeq.items[i] = makeValueNode(doc, next);
        changed = true;
      }
    }
    return changed;
  }

  targetSeq.items = desired.map((item) => makeValueNode(doc, item));
  return true;
}

function normalizeFieldForYaml(field: FieldRule): Record<string, unknown> {
  if (field.type === "noul") {
    const out: Record<string, unknown> = {
      type: "noul",
      write_mode: field.write_mode,
    };
    // Enforce mutual exclusion: flag_above takes precedence over threshold
    if (field.flag_above !== undefined) {
      out.flag_above = field.flag_above;
    } else if (field.threshold !== undefined) {
      out.threshold = field.threshold;
    }
    out.instructions = field.instructions;
    const trueDesc = field.criteria?.true_description?.trim();
    const falseDesc = field.criteria?.false_description?.trim();
    if (trueDesc || falseDesc) {
      const crit: Record<string, unknown> = {};
      if (trueDesc) crit.true_description = trueDesc;
      if (falseDesc) crit.false_description = falseDesc;
      out.criteria = crit;
    }
    return out;
  }

  if (field.type === "choice") {
    return {
      type: "choice",
      write_mode: field.write_mode,
      ...(field.threshold !== undefined ? { threshold: field.threshold } : {}),
      instructions: field.instructions,
      criteria: { ...field.criteria },
    };
  }

  return {
    type: "score",
    write_mode: field.write_mode,
    ...(field.threshold !== undefined ? { threshold: field.threshold } : {}),
    instructions: field.instructions,
    criteria: [...field.criteria],
  };
}

function normalizeTagRulesForYaml(tagRules: TagRulesConfig | undefined): Record<string, unknown> | undefined {
  if (!tagRules) return undefined;
  return {
    ...(tagRules.threshold !== undefined ? { threshold: tagRules.threshold } : {}),
    write_mode: tagRules.write_mode ?? "append_tags",
    candidates: { ...tagRules.candidates },
  };
}

function normalizeRulesetForYaml(rs: RulesetConfig): Record<string, unknown> {
  const fieldsObj: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rs.fields)) {
    fieldsObj[k] = normalizeFieldForYaml(v);
  }
  const hasFields = Object.keys(fieldsObj).length > 0;
  const tagRules = normalizeTagRulesForYaml(rs.tag_rules);

  const out: Record<string, unknown> = {
    glob: rs.glob,
    version: rs.version,
  };
  if (rs.exclude && rs.exclude.length > 0) out.exclude = [...rs.exclude];
  if (rs.where && Object.keys(rs.where).length > 0) out.where = rs.where;
  if (rs.exclude_where && Object.keys(rs.exclude_where).length > 0) {
    out.exclude_where = rs.exclude_where;
  }
  if (rs.track_body_hash !== undefined && rs.track_body_hash !== true) {
    out.track_body_hash = rs.track_body_hash;
  }
  if (rs.auto_apply_threshold !== undefined) {
    out.auto_apply_threshold = rs.auto_apply_threshold;
  }
  if (rs.triage_mode !== undefined) {
    out.triage_mode = rs.triage_mode;
  }
  if (hasFields) out.fields = fieldsObj;
  if (tagRules) out.tag_rules = tagRules;
  return out;
}

export function serializeRulesetToYamlSnippet(
  rulesetId: string,
  ruleset: RulesetConfig
): string {
  const doc = new Document();
  const root = new YAMLMap();
  root.add(new Pair(makeKeyNode(rulesetId), makeValueNode(doc, normalizeRulesetForYaml(ruleset))));
  doc.contents = root;
  return doc.toString({ lineWidth: 0 });
}

export function serializeGlobalsToFrontmatterYaml(globals: DecisionsGlobals): string {
  const doc = new Document();
  const root = new YAMLMap();
  if (globals.model) root.add(new Pair(makeKeyNode("model"), makeValueNode(doc, globals.model)));
  if (globals.triage_mode) {
    root.add(new Pair(makeKeyNode("triage_mode"), makeValueNode(doc, globals.triage_mode)));
  }
  if (globals.exclude && globals.exclude.length > 0) {
    root.add(new Pair(makeKeyNode("exclude"), makeValueNode(doc, globals.exclude)));
  }
  if (globals.where && Object.keys(globals.where).length > 0) {
    root.add(new Pair(makeKeyNode("where"), makeValueNode(doc, globals.where)));
  }
  if (globals.exclude_where && Object.keys(globals.exclude_where).length > 0) {
    root.add(new Pair(makeKeyNode("exclude_where"), makeValueNode(doc, globals.exclude_where)));
  }
  doc.contents = root;
  return doc.toString({ lineWidth: 0 }).trimEnd();
}

function finalizeCandidate(
  originalRaw: string,
  candidateNormalized: string,
  hasBom: boolean,
  eol: "\r\n" | "\n",
  filePath?: string
): SerializerResult {
  const restored = restoreBomAndEol(candidateNormalized, hasBom, eol);
  const validation = parseRulesetDocument(restored, filePath);
  if (!validation.config) {
    return {
      updated: originalRaw,
      changed: false,
      errors: validation.errors,
    };
  }
  if (restored === originalRaw) {
    return { updated: originalRaw, changed: false, errors: [] };
  }
  return { updated: restored, changed: true, errors: [] };
}

function ensureSingleTrailingNewline(yamlStr: string): string {
  return yamlStr.trimEnd() + "\n";
}

export function upsertRulesetInDocument(
  content: string,
  rulesetId: string,
  ruleset: RulesetConfig,
  options?: {
    filePath?: string;
    title?: string;
    description?: string;
  }
): SerializerResult {
  const filePath = options?.filePath;
  const idErr = validateRulesetId(rulesetId);
  if (idErr) {
    return { updated: content, changed: false, errors: [idErr] };
  }

  const { hasBom, eol, text } = splitBomAndNormalize(content);
  const info = inspectRulesetDocument(content, filePath);
  const normalizedObj = normalizeRulesetForYaml(ruleset);
  const loc = info.rulesetLocations[rulesetId];

  // Update existing ruleset in place
  if (loc) {
    if (loc.kind === "yaml_root") {
      const doc = parseDocument(text);
      if (doc.errors.length > 0 || !isMap(doc.contents)) {
        return {
          updated: content,
          changed: false,
          errors: doc.errors.map((e) => e.message),
        };
      }
      const rulesetsNode = doc.getIn(["rulesets"], true);
      if (!isMap(rulesetsNode)) {
        return { updated: content, changed: false, errors: ["Invalid rulesets mapping."] };
      }
      const pair = findPairInMap(rulesetsNode, rulesetId);
      if (!pair || !isMap(pair.value)) {
        return {
          updated: content,
          changed: false,
          errors: [`Ruleset "${rulesetId}" is not a valid YAML mapping.`],
        };
      }
      const changed = reconcileYamlMap(doc, pair.value, normalizedObj);
      if (!changed) return { updated: content, changed: false, errors: [] };
      return finalizeCandidate(content, doc.toString({ lineWidth: 0 }), hasBom, eol, filePath);
    }

    if (loc.kind === "frontmatter" && info.frontmatter) {
      const doc = parseDocument(info.frontmatter.yamlText);
      if (doc.errors.length > 0 || !isMap(doc.contents)) {
        return {
          updated: content,
          changed: false,
          errors: doc.errors.map((e) => e.message),
        };
      }
      const rulesetsNode = doc.getIn(["rulesets"], true);
      if (!isMap(rulesetsNode)) {
        return { updated: content, changed: false, errors: ["Invalid frontmatter rulesets mapping."] };
      }
      const pair = findPairInMap(rulesetsNode, rulesetId);
      if (!pair || !isMap(pair.value)) {
        return {
          updated: content,
          changed: false,
          errors: [`Ruleset "${rulesetId}" is not a valid YAML mapping.`],
        };
      }
      const changed = reconcileYamlMap(doc, pair.value, normalizedObj);
      if (!changed) return { updated: content, changed: false, errors: [] };
      const nextYaml = doc.toString({ lineWidth: 0 }).trimEnd();
      const candidate =
        text.slice(0, info.frontmatter.yamlStart) +
        nextYaml +
        text.slice(info.frontmatter.yamlEnd);
      return finalizeCandidate(content, candidate, hasBom, eol, filePath);
    }

    if (loc.kind === "fenced_block" && loc.blockIndex !== undefined) {
      const block = info.blocks[loc.blockIndex];
      const doc = parseDocument(block.yamlText);
      if (doc.errors.length > 0 || !isMap(doc.contents)) {
        return {
          updated: content,
          changed: false,
          errors: doc.errors.map((e) => e.message),
        };
      }
      const containerNode = loc.hasRulesetsWrapper
        ? doc.getIn(["rulesets"], true)
        : doc.contents;
      if (!isMap(containerNode)) {
        return { updated: content, changed: false, errors: ["Invalid rulesets mapping."] };
      }
      const pair = findPairInMap(containerNode, rulesetId);
      if (!pair || !isMap(pair.value)) {
        return {
          updated: content,
          changed: false,
          errors: [`Ruleset "${rulesetId}" is not a valid YAML mapping.`],
        };
      }
      const changed = reconcileYamlMap(doc, pair.value, normalizedObj);
      if (!changed) return { updated: content, changed: false, errors: [] };
      const nextYaml = ensureSingleTrailingNewline(doc.toString({ lineWidth: 0 }));
      const candidate =
        text.slice(0, block.yamlStart) + nextYaml + text.slice(block.yamlEnd);
      return finalizeCandidate(content, candidate, hasBom, eol, filePath);
    }
  }

  // Insert new ruleset
  if (info.format === "yaml") {
    const doc = text.trim() ? parseDocument(text) : new Document(new YAMLMap());
    if (doc.errors.length > 0) {
      return {
        updated: content,
        changed: false,
        errors: doc.errors.map((e) => e.message),
      };
    }
    if (!isMap(doc.contents)) {
      doc.contents = new YAMLMap();
    }
    const mapContents = doc.contents as YAMLMap;
    let rulesetsPair = findPairInMap(mapContents, "rulesets");
    if (!rulesetsPair || !isMap(rulesetsPair.value)) {
      const newMap = new YAMLMap();
      if (rulesetsPair) {
        rulesetsPair.value = newMap;
      } else {
        rulesetsPair = new Pair(makeKeyNode("rulesets"), newMap);
        mapContents.add(rulesetsPair);
      }
    }
    (rulesetsPair.value as YAMLMap).add(
      new Pair(makeKeyNode(rulesetId), makeValueNode(doc, normalizedObj))
    );
    return finalizeCandidate(content, doc.toString({ lineWidth: 0 }), hasBom, eol, filePath);
  }

  // Markdown insert
  const snippet = serializeRulesetToYamlSnippet(rulesetId, ruleset);
  const heading = options?.title?.trim() || rulesetId;
  const desc = options?.description?.trim();
  const sectionLines = [`## ${heading}`, ""];
  if (desc) {
    sectionLines.push(desc, "");
  }
  sectionLines.push("```yaml", snippet.trimEnd(), "```", "");
  const sectionText = sectionLines.join("\n");

  const candidate =
    text.trim().length === 0
      ? `---\nmodel: gemini-decision-2\n---\n\n# Decisions Rules\n\n${sectionText}`
      : `${text.trimEnd()}\n\n${sectionText}`;

  return finalizeCandidate(content, candidate, hasBom, eol, filePath);
}

export function renameRulesetInDocument(
  content: string,
  oldId: string,
  newId: string,
  filePath?: string
): SerializerResult {
  const trimmedNew = newId.trim();
  if (oldId === trimmedNew) {
    return { updated: content, changed: false, errors: [] };
  }
  const idErr = validateRulesetId(trimmedNew);
  if (idErr) {
    return { updated: content, changed: false, errors: [idErr] };
  }

  const { hasBom, eol, text } = splitBomAndNormalize(content);
  const info = inspectRulesetDocument(content, filePath);
  if (info.rulesetLocations[trimmedNew]) {
    return {
      updated: content,
      changed: false,
      errors: [`Duplicate ruleset ID "${trimmedNew}".`],
    };
  }
  const loc = info.rulesetLocations[oldId];
  if (!loc) {
    return {
      updated: content,
      changed: false,
      errors: [`Ruleset "${oldId}" not found.`],
    };
  }

  const renameInDoc = (yamlText: string, wrapped: boolean): { text: string; error?: string } => {
    const doc = parseDocument(yamlText);
    if (doc.errors.length > 0 || !isMap(doc.contents)) {
      return { text: yamlText, error: doc.errors.map((e) => e.message).join("; ") };
    }
    const container = wrapped ? doc.getIn(["rulesets"], true) : doc.contents;
    if (!isMap(container)) {
      return { text: yamlText, error: "Invalid rulesets mapping." };
    }
    const pair = findPairInMap(container, oldId);
    if (!pair) {
      return { text: yamlText, error: `Ruleset "${oldId}" not found.` };
    }
    if (isScalar(pair.key)) {
      pair.key.value = trimmedNew;
      if (shouldQuoteKey(trimmedNew)) {
        pair.key.type = Scalar.QUOTE_DOUBLE;
      }
    } else {
      pair.key = makeKeyNode(trimmedNew);
    }
    return { text: doc.toString({ lineWidth: 0 }) };
  };

  if (loc.kind === "yaml_root") {
    const res = renameInDoc(text, true);
    if (res.error) return { updated: content, changed: false, errors: [res.error] };
    return finalizeCandidate(content, res.text, hasBom, eol, filePath);
  }

  if (loc.kind === "frontmatter" && info.frontmatter) {
    const res = renameInDoc(info.frontmatter.yamlText, true);
    if (res.error) return { updated: content, changed: false, errors: [res.error] };
    const candidate =
      text.slice(0, info.frontmatter.yamlStart) +
      res.text.trimEnd() +
      text.slice(info.frontmatter.yamlEnd);
    return finalizeCandidate(content, candidate, hasBom, eol, filePath);
  }

  if (loc.kind === "fenced_block" && loc.blockIndex !== undefined) {
    const block = info.blocks[loc.blockIndex];
    const res = renameInDoc(block.yamlText, loc.hasRulesetsWrapper);
    if (res.error) return { updated: content, changed: false, errors: [res.error] };
    const candidate =
      text.slice(0, block.yamlStart) +
      ensureSingleTrailingNewline(res.text) +
      text.slice(block.yamlEnd);
    return finalizeCandidate(content, candidate, hasBom, eol, filePath);
  }

  return { updated: content, changed: false, errors: [`Ruleset "${oldId}" not found.`] };
}

export function deleteRulesetInDocument(
  content: string,
  rulesetId: string,
  filePath?: string
): SerializerResult {
  const { hasBom, eol, text } = splitBomAndNormalize(content);
  const info = inspectRulesetDocument(content, filePath);
  const loc = info.rulesetLocations[rulesetId];
  if (!loc) {
    return {
      updated: content,
      changed: false,
      errors: [`Ruleset "${rulesetId}" not found.`],
    };
  }
  const allIds = Object.keys(info.rulesetLocations);
  if (allIds.length <= 1) {
    return {
      updated: content,
      changed: false,
      errors: ["Cannot delete the last remaining ruleset."],
    };
  }

  const removeFromMap = (yamlText: string, wrapped: boolean): { text: string; error?: string } => {
    const doc = parseDocument(yamlText);
    if (doc.errors.length > 0 || !isMap(doc.contents)) {
      return { text: yamlText, error: doc.errors.map((e) => e.message).join("; ") };
    }
    const container = wrapped ? doc.getIn(["rulesets"], true) : doc.contents;
    if (!isMap(container)) {
      return { text: yamlText, error: "Invalid rulesets mapping." };
    }
    const idx = container.items.findIndex(
      (item) => isPair(item) && getPairKeyString(item) === rulesetId
    );
    if (idx === -1) return { text: yamlText, error: `Ruleset "${rulesetId}" not found.` };
    container.items.splice(idx, 1);
    return { text: doc.toString({ lineWidth: 0 }) };
  };

  if (loc.kind === "yaml_root") {
    const res = removeFromMap(text, true);
    if (res.error) return { updated: content, changed: false, errors: [res.error] };
    return finalizeCandidate(content, res.text, hasBom, eol, filePath);
  }

  if (loc.kind === "frontmatter" && info.frontmatter) {
    const res = removeFromMap(info.frontmatter.yamlText, true);
    if (res.error) return { updated: content, changed: false, errors: [res.error] };
    const candidate =
      text.slice(0, info.frontmatter.yamlStart) +
      res.text.trimEnd() +
      text.slice(info.frontmatter.yamlEnd);
    return finalizeCandidate(content, candidate, hasBom, eol, filePath);
  }

  if (loc.kind === "fenced_block" && loc.blockIndex !== undefined) {
    const block = info.blocks[loc.blockIndex];
    const hasSiblings = block.rulesetIds.length > 1 || block.globalKeys.length > 0;
    if (!hasSiblings) {
      // Remove only the lone fenced block, keeping surrounding headings/prose intact
      const before = text.slice(0, block.fullStart);
      const after = text.slice(block.fullEnd);
      const cleanedAfter = after.startsWith("\n\n") ? after.slice(1) : after;
      const candidate = before + cleanedAfter;
      return finalizeCandidate(content, candidate, hasBom, eol, filePath);
    }
    const res = removeFromMap(block.yamlText, loc.hasRulesetsWrapper);
    if (res.error) return { updated: content, changed: false, errors: [res.error] };
    const candidate =
      text.slice(0, block.yamlStart) +
      ensureSingleTrailingNewline(res.text) +
      text.slice(block.yamlEnd);
    return finalizeCandidate(content, candidate, hasBom, eol, filePath);
  }

  return { updated: content, changed: false, errors: [`Ruleset "${rulesetId}" not found.`] };
}

export function updateGlobalsInDocument(
  content: string,
  globals: DecisionsGlobals,
  filePath?: string
): SerializerResult {
  const { hasBom, eol, text } = splitBomAndNormalize(content);
  const info = inspectRulesetDocument(content, filePath);

  const desired: Record<string, unknown> = {
    model: globals.model?.trim() || undefined,
    triage_mode: globals.triage_mode || undefined,
    exclude: globals.exclude && globals.exclude.length > 0 ? [...globals.exclude] : undefined,
    where: globals.where && Object.keys(globals.where).length > 0 ? globals.where : undefined,
    exclude_where:
      globals.exclude_where && Object.keys(globals.exclude_where).length > 0
        ? globals.exclude_where
        : undefined,
  };

  if (info.format === "yaml") {
    const doc = parseDocument(text);
    if (doc.errors.length > 0 || !isMap(doc.contents)) {
      return {
        updated: content,
        changed: false,
        errors: doc.errors.map((e) => e.message),
      };
    }
    const rootMap = doc.contents as YAMLMap;
    const existingRulesets = findPairInMap(rootMap, "rulesets");
    let changed = false;
    for (const [k, v] of Object.entries(desired)) {
      const existing = findPairInMap(rootMap, k);
      if (v === undefined) {
        if (existing) {
          rootMap.items = rootMap.items.filter((it) => it !== existing);
          changed = true;
        }
        continue;
      }
      if (!existing) {
        const pair = new Pair(makeKeyNode(k), makeValueNode(doc, v));
        // Keep globals above `rulesets:`
        const rsIdx = existingRulesets
          ? rootMap.items.indexOf(existingRulesets)
          : rootMap.items.length;
        rootMap.items.splice(rsIdx >= 0 ? rsIdx : rootMap.items.length, 0, pair);
        changed = true;
      } else if (isPlainObject(v) && isMap(existing.value)) {
        if (reconcileYamlMap(doc, existing.value, v)) changed = true;
      } else if (Array.isArray(v) && isSeq(existing.value)) {
        if (reconcileYamlSeq(doc, existing.value, v)) changed = true;
      } else if (!valuesAreEqual(existing.value, v)) {
        existing.value = makeValueNode(doc, v);
        changed = true;
      }
    }
    if (!changed) return { updated: content, changed: false, errors: [] };
    return finalizeCandidate(content, doc.toString({ lineWidth: 0 }), hasBom, eol, filePath);
  }

  // Markdown: canonicalize globals into frontmatter and remove duplicate globals from fenced blocks
  const replacements: Array<{ start: number; end: number; value: string }> = [];
  let anyChanged = false;

  // Strip global keys from code blocks so frontmatter is the single source of truth
  for (const block of info.blocks) {
    if (block.globalKeys.length === 0) continue;
    const doc = parseDocument(block.yamlText);
    if (doc.errors.length > 0 || !isMap(doc.contents)) continue;
    let blockChanged = false;
    for (let i = doc.contents.items.length - 1; i >= 0; i -= 1) {
      const it = doc.contents.items[i];
      if (!isPair(it)) continue;
      const k = getPairKeyString(it);
      if (k && GLOBAL_KEYS.has(k)) {
        doc.contents.items.splice(i, 1);
        blockChanged = true;
      }
    }
    if (blockChanged) {
      anyChanged = true;
      replacements.push({
        start: block.yamlStart,
        end: block.yamlEnd,
        value: ensureSingleTrailingNewline(doc.toString({ lineWidth: 0 })),
      });
    }
  }

  // Update or create frontmatter
  if (info.frontmatter) {
    const fmDoc = parseDocument(info.frontmatter.yamlText);
    if (fmDoc.errors.length > 0 || !isMap(fmDoc.contents)) {
      return {
        updated: content,
        changed: false,
        errors: fmDoc.errors.map((e) => e.message),
      };
    }
    const fmMap = fmDoc.contents as YAMLMap;
    let fmChanged = false;
    for (const [k, v] of Object.entries(desired)) {
      const existing = findPairInMap(fmMap, k);
      if (v === undefined) {
        if (existing) {
          fmMap.items = fmMap.items.filter((it) => it !== existing);
          fmChanged = true;
        }
        continue;
      }
      if (!existing) {
        fmMap.add(new Pair(makeKeyNode(k), makeValueNode(fmDoc, v)));
        fmChanged = true;
      } else if (isPlainObject(v) && isMap(existing.value)) {
        if (reconcileYamlMap(fmDoc, existing.value, v)) fmChanged = true;
      } else if (Array.isArray(v) && isSeq(existing.value)) {
        if (reconcileYamlSeq(fmDoc, existing.value, v)) fmChanged = true;
      } else if (!valuesAreEqual(existing.value, v)) {
        existing.value = makeValueNode(fmDoc, v);
        fmChanged = true;
      }
    }
    if (fmChanged) {
      anyChanged = true;
      replacements.push({
        start: info.frontmatter.yamlStart,
        end: info.frontmatter.yamlEnd,
        value: fmDoc.toString({ lineWidth: 0 }).trimEnd(),
      });
    }
  } else {
    const fmYaml = serializeGlobalsToFrontmatterYaml(globals);
    if (fmYaml.trim().length > 0) {
      anyChanged = true;
      replacements.push({
        start: 0,
        end: 0,
        value: `---\n${fmYaml}\n---\n\n`,
      });
    }
  }

  if (!anyChanged) {
    return { updated: content, changed: false, errors: [] };
  }

  // Apply replacements from end -> start so offsets stay valid
  replacements.sort((a, b) => b.start - a.start);
  let candidate = text;
  for (const rep of replacements) {
    candidate = candidate.slice(0, rep.start) + rep.value + candidate.slice(rep.end);
  }

  return finalizeCandidate(content, candidate, hasBom, eol, filePath);
}

/**
 * Helper to apply a complete DecisionsConfig (globals + ruleset CRUD + renames)
 * onto an existing document while keeping untouched prose, comments, and order.
 */
export function applyConfigToDocument(
  content: string,
  nextConfig: DecisionsConfig,
  options?: {
    filePath?: string;
    titles?: Record<string, string>;
    descriptions?: Record<string, string>;
    renames?: Array<{ from: string; to: string }>;
  }
): SerializerResult {
  const filePath = options?.filePath;
  let current = content;
  let changed = false;

  // 1. Apply renames first
  if (options?.renames) {
    for (const r of options.renames) {
      if (r.from === r.to) continue;
      const res = renameRulesetInDocument(current, r.from, r.to, filePath);
      if (res.errors.length > 0) return { updated: content, changed: false, errors: res.errors };
      if (res.changed) {
        current = res.updated;
        changed = true;
      }
    }
  }

  // 2. Delete rulesets that are no longer present
  const existingInfo = inspectRulesetDocument(current, filePath);
  for (const existingId of Object.keys(existingInfo.rulesetLocations)) {
    if (!(existingId in nextConfig.rulesets)) {
      const res = deleteRulesetInDocument(current, existingId, filePath);
      if (res.errors.length > 0) return { updated: content, changed: false, errors: res.errors };
      if (res.changed) {
        current = res.updated;
        changed = true;
      }
    }
  }

  // 3. Upsert every ruleset in nextConfig
  for (const [id, rs] of Object.entries(nextConfig.rulesets)) {
    const res = upsertRulesetInDocument(current, id, rs, {
      filePath,
      title: options?.titles?.[id],
      description: options?.descriptions?.[id],
    });
    if (res.errors.length > 0) return { updated: content, changed: false, errors: res.errors };
    if (res.changed) {
      current = res.updated;
      changed = true;
    }
  }

  // 4. Canonicalize globals
  const gRes = updateGlobalsInDocument(
    current,
    {
      model: nextConfig.model,
      triage_mode: nextConfig.triage_mode,
      exclude: nextConfig.exclude,
      where: nextConfig.where,
      exclude_where: nextConfig.exclude_where,
    },
    filePath
  );
  if (gRes.errors.length > 0) return { updated: content, changed: false, errors: gRes.errors };
  if (gRes.changed) {
    current = gRes.updated;
    changed = true;
  }

  return { updated: current, changed, errors: [] };
}
