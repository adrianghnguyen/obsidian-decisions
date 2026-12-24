import { TFile } from "obsidian";
import {
  buildFrontmatterDiff,
  formatFieldChangeLabel,
  summarizeBulkDryRun,
  summarizeFieldEvaluations,
} from "../core/diff";
import { parseCalendarDateUtc } from "../core/filter";
import { validateFilterClause } from "../core/ruleset-schema";
import type {
  BulkTimeRange,
  DecisionsConfig,
  EvaluationPlan,
  ExistingValueMode,
  FilterClause,
  RulesetConfig,
  TimeRangeDateSource,
  TimeRangePreset,
  WhereFilterMode,
} from "../core/types";
import type DecisionsPlugin from "../main";
import {
  buildLiveAgentGuide,
  installVaultAgentSkill,
  VAULT_AGENT_SKILL_PATH,
} from "./agent-skill";

interface CliParamDef {
  value?: string;
  description: string;
  required: boolean;
}

type CliHandlerFn = (
  args: Record<string, string | boolean | undefined>
) => Promise<string>;

type RegisterCliHandlerFn = (
  id: string,
  description: string,
  params: Record<string, CliParamDef>,
  handler: CliHandlerFn
) => void;

const DRY_RUN_EXISTING_MODES: readonly ExistingValueMode[] = [
  "respect_rules",
  "review_overwrites",
  "overwrite_changed",
];

const APPLY_EXISTING_MODES: readonly ExistingValueMode[] = [
  "respect_rules",
  "overwrite_changed",
];

const WHERE_FILTER_MODES: readonly WhereFilterMode[] = ["and", "replace", "ignore"];

const TIME_RANGE_PRESETS: readonly TimeRangePreset[] = [
  "all",
  "last_7d",
  "last_30d",
  "last_90d",
  "this_year",
];

const DATE_SOURCES: readonly TimeRangeDateSource[] = [
  "auto",
  "filename",
  "frontmatter",
  "mtime",
];

function parseBoolArg(value: string | boolean | undefined): boolean {
  if (value === true) return true;
  if (typeof value === "string") {
    return value.trim().toLowerCase() === "true" || value.trim() === "1";
  }
  return false;
}

export function parseExistingModeArg(
  raw: string | boolean | undefined,
  allowedModes: readonly ExistingValueMode[]
): ExistingValueMode {
  if (raw === undefined || raw === false) {
    return "respect_rules";
  }
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(
      `Invalid existing mode "${String(raw)}". Allowed values: ${allowedModes.join(", ")}.`
    );
  }
  const normalized = raw.trim().toLowerCase() as ExistingValueMode;
  if (!allowedModes.includes(normalized)) {
    throw new Error(
      `Invalid existing mode "${raw.trim()}". Allowed values: ${allowedModes.join(", ")}.`
    );
  }
  return normalized;
}

export function parseFieldsArg(raw: string | boolean | undefined): string[] | undefined {
  if (raw === undefined || raw === false) {
    return undefined;
  }
  if (typeof raw !== "string") {
    throw new Error(`Invalid fields parameter "${String(raw)}". Expected comma-separated field IDs.`);
  }
  const fields = raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (fields.length === 0) {
    throw new Error("Invalid fields parameter: provide at least one field ID.");
  }
  // Deduplicate preserving order
  return Array.from(new Set(fields));
}

export function validateFieldsAgainstRulesets(
  fieldsFilter: string[] | undefined,
  rulesets: Array<[string, RulesetConfig]>
): void {
  if (!fieldsFilter || fieldsFilter.length === 0 || rulesets.length === 0) {
    return;
  }
  const knownFields = new Set<string>();
  for (const [, ruleset] of rulesets) {
    for (const fieldName of Object.keys(ruleset.fields)) {
      knownFields.add(fieldName);
    }
  }
  const unknown = fieldsFilter.filter((field) => !knownFields.has(field));
  if (unknown.length > 0) {
    const available = Array.from(knownFields).sort().join(", ") || "(none)";
    throw new Error(
      `Unknown field(s): ${unknown.join(", ")}. Available fields: ${available}.`
    );
  }
}

export function parseLimitArg(
  raw: string | boolean | undefined,
  defaultLimit: number
): number {
  if (raw === undefined || raw === false || (typeof raw === "string" && !raw.trim())) {
    return defaultLimit;
  }
  if (typeof raw !== "string") {
    throw new Error(`Invalid limit "${String(raw)}". Expected a non-negative integer (0 for uncapped).`);
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid limit "${trimmed}". Expected a non-negative integer (0 for uncapped).`);
  }
  return Number.parseInt(trimmed, 10);
}

export function parseWhereModeArg(raw: string | boolean | undefined): WhereFilterMode {
  if (raw === undefined || raw === false) {
    return "and";
  }
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(
      `Invalid where_mode "${String(raw)}". Allowed values: ${WHERE_FILTER_MODES.join(", ")}.`
    );
  }
  const normalized = raw.trim().toLowerCase() as WhereFilterMode;
  if (!WHERE_FILTER_MODES.includes(normalized)) {
    throw new Error(
      `Invalid where_mode "${raw.trim()}". Allowed values: ${WHERE_FILTER_MODES.join(", ")}.`
    );
  }
  return normalized;
}

export function parseWhereArg(raw: string | boolean | undefined): FilterClause | undefined {
  if (raw === undefined || raw === false) {
    return undefined;
  }
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(
      'Invalid where parameter. Expected a JSON object, e.g. \'{"file.mtime":{"on_or_after":"-30d"}}\'.'
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid where JSON: ${detail}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      'Invalid where parameter. Expected a JSON object mapping property name to operator object.'
    );
  }
  if (Object.keys(parsed).length === 0) {
    throw new Error("Invalid where parameter: provide at least one condition (or use where_mode=ignore).");
  }
  const errors: string[] = [];
  const clause = validateFilterClause(parsed, "where", errors);
  if (errors.length > 0 || !clause) {
    throw new Error(`Invalid where clause: ${errors.join("; ") || "no valid conditions."}`);
  }
  return clause;
}

export function validateWhereOptions(
  extraWhere: FilterClause | undefined,
  whereMode: WhereFilterMode
): void {
  if (whereMode === "replace" && !extraWhere) {
    throw new Error(
      'where_mode=replace requires a `where` JSON clause (use where_mode=ignore to skip the ruleset where filter entirely).'
    );
  }
  if (whereMode === "ignore" && extraWhere) {
    throw new Error(
      "Cannot combine where_mode=ignore with a `where` clause (use where_mode=replace to swap in a new filter)."
    );
  }
}

export function parseDateSourceArg(
  raw: string | boolean | undefined
): TimeRangeDateSource | undefined {
  if (raw === undefined || raw === false) {
    return undefined;
  }
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(
      `Invalid date_source "${String(raw)}". Allowed values: ${DATE_SOURCES.join(", ")}.`
    );
  }
  const normalized = raw.trim().toLowerCase() as TimeRangeDateSource;
  if (!DATE_SOURCES.includes(normalized)) {
    throw new Error(
      `Invalid date_source "${raw.trim()}". Allowed values: ${DATE_SOURCES.join(", ")}.`
    );
  }
  return normalized;
}

export function parseTimeRangeArg(params: {
  timeRange: string | boolean | undefined;
  dateSource: string | boolean | undefined;
  dateField: string | boolean | undefined;
}): BulkTimeRange | undefined {
  const rawRange =
    typeof params.timeRange === "string"
      ? params.timeRange.trim()
      : params.timeRange === true
        ? ""
        : undefined;
  const source = parseDateSourceArg(params.dateSource);
  const rawField =
    typeof params.dateField === "string"
      ? params.dateField.trim()
      : params.dateField === true
        ? ""
        : undefined;

  if (params.timeRange === true) {
    throw new Error("Invalid time_range: expected a preset or <from>..<to> range.");
  }
  if (params.dateField === true || (rawField !== undefined && !rawField)) {
    throw new Error("Invalid date_field: provide a non-empty property name.");
  }
  if (rawField && source !== "frontmatter") {
    throw new Error("date_field requires date_source=frontmatter.");
  }

  if (rawRange === undefined || rawRange === "" || rawRange.toLowerCase() === "all") {
    if (source !== undefined || rawField !== undefined) {
      throw new Error(
        "date_source and date_field require a non-'all' time_range (e.g. time_range=last_30d)."
      );
    }
    return rawRange?.toLowerCase() === "all" ? { preset: "all" } : undefined;
  }

  const lower = rawRange.toLowerCase();
  if (TIME_RANGE_PRESETS.includes(lower as TimeRangePreset)) {
    return {
      preset: lower as TimeRangePreset,
      ...(source ? { source } : {}),
      ...(rawField ? { frontmatterField: rawField } : {}),
    };
  }

  if (!rawRange.includes("..")) {
    throw new Error(
      `Invalid time_range "${rawRange}". Expected one of ${TIME_RANGE_PRESETS.join(", ")}, or <from>..<to> (e.g. -30d..today or 2026-01-01..2026-06-30).`
    );
  }
  const parts = rawRange.split("..");
  if (parts.length !== 2) {
    throw new Error(
      `Invalid time_range "${rawRange}". Expected exactly one ".." separator (<from>..<to>).`
    );
  }
  const from = parts[0].trim() || undefined;
  const to = parts[1].trim() || undefined;
  if (!from && !to) {
    throw new Error(
      `Invalid time_range "${rawRange}". Provide at least one of <from> or <to>.`
    );
  }
  const fromMs = from ? parseCalendarDateUtc(from) : null;
  if (from && fromMs === null) {
    throw new Error(
      `Invalid time_range start "${from}". Expected YYYY-MM-DD, ISO date, "today", "yesterday", or relative offset like "-30d".`
    );
  }
  const toMs = to ? parseCalendarDateUtc(to) : null;
  if (to && toMs === null) {
    throw new Error(
      `Invalid time_range end "${to}". Expected YYYY-MM-DD, ISO date, "today", "yesterday", or relative offset like "-30d".`
    );
  }
  if (fromMs !== null && toMs !== null && fromMs > toMs) {
    throw new Error(`Invalid time_range "${rawRange}": start date is after end date.`);
  }

  return {
    preset: "custom",
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    ...(source ? { source } : {}),
    ...(rawField ? { frontmatterField: rawField } : {}),
  };
}

function formatTimeRangeLabel(timeRange: BulkTimeRange | undefined): string {
  if (!timeRange) return "";
  const rangePart =
    timeRange.preset === "custom"
      ? `${timeRange.from ?? ""}..${timeRange.to ?? ""}`
      : timeRange.preset;
  const srcPart = timeRange.source
    ? `:${timeRange.source}${timeRange.frontmatterField ? `(${timeRange.frontmatterField})` : ""}`
    : "";
  return `, time_range=${rangePart}${srcPart}`;
}

function formatPlanTextLines(
  plans: EvaluationPlan[],
  options?: { changedOnly?: boolean }
): string[] {
  const lines: string[] = [];
  for (const plan of plans) {
    lines.push("", `[${plan.rulesetId}] stamp=${plan.stateStamp}`);
    const evals = options?.changedOnly
      ? plan.fieldEvaluations.filter((ev) => ev.wouldChange)
      : plan.fieldEvaluations;
    if (evals.length === 0 && options?.changedOnly) {
      lines.push("  (no field changes)");
    } else {
      for (const ev of evals) {
        const valueLabel = formatFieldChangeLabel(ev);
        const deltaSuffix = ev.delta !== undefined ? `, delta=${ev.delta > 0 ? `+${ev.delta}` : ev.delta}` : "";
        lines.push(
          `  - ${ev.field}: ${valueLabel} ` +
            `(${ev.status}, prob/conf=${ev.probabilityOrConfidence.toFixed(2)}, thr=${ev.thresholdUsed.toFixed(2)}${deltaSuffix})`
        );
      }
    }
    if (plan.tagsToAdd.length > 0) {
      lines.push(`  - tags to append: ${plan.tagsToAdd.map((t) => `#${t}`).join(", ")}`);
    }
    for (const msg of plan.triageSuggestions) {
      lines.push(`  - triage: ${msg}`);
    }
  }
  return lines;
}

function ensureConfigLoaded(
  config: DecisionsConfig | null,
  errors: string[]
): DecisionsConfig {
  if (!config) {
    throw new Error(errors.join("; ") || "Failed to load ruleset configuration.");
  }
  return config;
}

/**
 * Registers headless Obsidian CLI handlers for agents and scripts:
 * - `decisions:help`
 * - `decisions:validate`
 * - `decisions:dry-run`
 * - `decisions:apply`
 * - `decisions:install-skill`
 *
 * No-ops gracefully on mobile or older Obsidian builds without `registerCliHandler`.
 */
export function registerDecisionsCliHandlers(plugin: DecisionsPlugin): void {
  const registerCliHandler = (
    plugin as unknown as { registerCliHandler?: RegisterCliHandlerFn }
  ).registerCliHandler;

  if (typeof registerCliHandler !== "function") {
    return;
  }

  registerCliHandler.call(
    plugin,
    "decisions:help",
    "Show bundled Obsidian Decisions Agent Skill instructions plus live vault config",
    {
      format: {
        value: "markdown|json",
        description: "Output format (default: markdown)",
        required: false,
      },
    },
    async (args) => {
      const format =
        typeof args.format === "string" ? args.format.trim().toLowerCase() : "markdown";
      const guide = await plugin.getAgentGuide();
      return format === "json"
        ? JSON.stringify(guide.json, null, 2)
        : guide.markdown;
    }
  );

  registerCliHandler.call(
    plugin,
    "decisions:validate",
    "Validate the configured Decisions ruleset note or YAML file",
    {
      format: {
        value: "text|json",
        description: "Output format (default: text)",
        required: false,
      },
    },
    async (args) => {
      const format =
        typeof args.format === "string" ? args.format.trim().toLowerCase() : "text";
      const result = await plugin.runner.loadConfig();
      const rulesetPath = plugin.settings.rulesetPath;

      if (format === "json") {
        return JSON.stringify(
          {
            valid: result.config !== null,
            rulesetPath,
            exists: result.exists,
            model: result.config?.model ?? plugin.settings.model,
            rulesets: result.config
              ? Object.entries(result.config.rulesets).map(([id, r]) => ({
                  id,
                  glob: r.glob,
                  version: r.version,
                  fields: Object.keys(r.fields),
                  hasTagRules: Boolean(r.tag_rules),
                }))
              : [],
            errors: result.errors,
          },
          null,
          2
        );
      }

      if (!result.config) {
        return [
          `INVALID: ${rulesetPath}`,
          ...result.errors.map((err) => `- ${err}`),
        ].join("\n");
      }

      const entries = Object.entries(result.config.rulesets);
      return [
        `VALID: ${rulesetPath} (${entries.length} ruleset${entries.length === 1 ? "" : "s"})`,
        ...entries.map(([id, r]) => `- ${id} (v${r.version}): ${r.glob}`),
      ].join("\n");
    }
  );

  registerCliHandler.call(
    plugin,
    "decisions:dry-run",
    "Perform a non-destructive Decisions API dry run on a single note",
    {
      path: {
        value: "folder/note.md",
        description: "Vault-relative path to the Markdown note",
        required: true,
      },
      force: {
        value: "true|false",
        description: "Ignore decisions_state stamps and decisions_skip",
        required: false,
      },
      fields: {
        value: "field1,field2",
        description: "Comma-separated subset of field IDs (does not advance full ruleset stamp)",
        required: false,
      },
      existing: {
        value: "respect_rules|review_overwrites|overwrite_changed",
        description: "Per-run handling for existing fill_if_empty values (default: respect_rules)",
        required: false,
      },
      changed_only: {
        value: "true|false",
        description: "Filter output to fields where wouldChange is true",
        required: false,
      },
      "ignore-filters": {
        value: "true|false",
        description: "Bypass exclude / where / exclude_where eligibility filters",
        required: false,
      },
      where: {
        value: '{"file.mtime":{"on_or_after":"-30d"}}',
        description: "Optional JSON where filter clause (ANDed by default; see where_mode)",
        required: false,
      },
      where_mode: {
        value: "and|replace|ignore",
        description: "How to combine runtime `where` with the ruleset's where clause (default: and)",
        required: false,
      },
      format: {
        value: "text|json",
        description: "Output format (default: text)",
        required: false,
      },
    },
    async (args) => {
      const notePath = typeof args.path === "string" ? args.path.trim() : "";
      if (!notePath) {
        throw new Error("Missing required parameter `path`.");
      }

      const existingMode = parseExistingModeArg(args.existing, DRY_RUN_EXISTING_MODES);
      const fieldsFilter = parseFieldsArg(args.fields);
      const force = parseBoolArg(args.force);
      const ignoreFilters = parseBoolArg(args["ignore-filters"]);
      const whereMode = parseWhereModeArg(args.where_mode);
      const extraWhere = parseWhereArg(args.where);
      validateWhereOptions(extraWhere, whereMode);
      if (ignoreFilters && (extraWhere !== undefined || whereMode !== "and")) {
        throw new Error(
          "Cannot combine ignore-filters=true with `where` or `where_mode`."
        );
      }
      const changedOnly = parseBoolArg(args.changed_only);
      const format =
        typeof args.format === "string" ? args.format.trim().toLowerCase() : "text";

      const abstract = plugin.app.vault.getAbstractFileByPath(notePath);
      if (!(abstract instanceof TFile)) {
        throw new Error(`Note not found at "${notePath}".`);
      }

      const loaded = await plugin.runner.loadConfig();
      const config = ensureConfigLoaded(loaded.config, loaded.errors);
      const matched = plugin.runner.matchRulesetsForPath(abstract.path, config);
      if (fieldsFilter && matched.length > 0) {
        validateFieldsAgainstRulesets(fieldsFilter, matched);
      }

      const frontmatterSnapshot: Record<string, unknown> = {
        ...(plugin.app.metadataCache.getFileCache(abstract)?.frontmatter ?? {}),
      };

      const result = await plugin.runner.evaluateFile(abstract, {
        force,
        ignoreFilters,
        extraWhere,
        whereMode,
        fieldsFilter,
        existingMode,
        config,
      });
      const diffLines = buildFrontmatterDiff(frontmatterSnapshot, result.plans);
      const summary = summarizeFieldEvaluations(result.plans);

      if (format === "json") {
        const outputPlans = changedOnly
          ? result.plans.map((plan) => ({
              ...plan,
              fieldEvaluations: plan.fieldEvaluations.filter((ev) => ev.wouldChange),
            }))
          : result.plans;

        return JSON.stringify(
          {
            path: abstract.path,
            skippedReason: result.skippedReason ?? null,
            existingMode,
            fieldsFilter: fieldsFilter ?? null,
            whereMode,
            where: extraWhere ?? null,
            changedOnly,
            matchedRulesets: result.matchedRulesets,
            upToDateRulesets: result.upToDateRulesets,
            filteredRulesets: result.filteredRulesets,
            summary,
            plans: outputPlans,
            diff: diffLines,
          },
          null,
          2
        );
      }

      const whereSuffix =
        whereMode !== "and" || extraWhere
          ? `, where_mode=${whereMode}${extraWhere ? `, where=${JSON.stringify(extraWhere)}` : ""}`
          : "";
      const lines: string[] = [
        `Dry run: ${abstract.path} (existing=${existingMode}${fieldsFilter ? `, fields=${fieldsFilter.join(",")}` : ""}${whereSuffix})`,
      ];
      if (result.skippedReason === "no_match") {
        lines.push("No ruleset globs matched this note.");
        return lines.join("\n");
      }
      if (result.skippedReason === "decisions_skip") {
        lines.push("Skipped: note has decisions_skip: true (pass force=true to override).");
        return lines.join("\n");
      }
      if (result.skippedReason === "filtered_out") {
        lines.push("Skipped by ruleset exclusion/filter rules:");
        for (const info of result.filteredRulesets) {
          lines.push(`  - ${info.rulesetId}: ${info.detail}`);
        }
        return lines.join("\n");
      }
      if (result.skippedReason === "up_to_date") {
        lines.push(`Up to date: ${result.upToDateRulesets.join(", ")}`);
        return lines.join("\n");
      }

      lines.push(
        `Summary: ${summary.evaluated} evaluated · ${summary.wouldChange} would change · ${summary.unchanged} unchanged · ${summary.triage} triage · ${summary.apply} apply · ${summary.kept} kept`
      );
      lines.push(...formatPlanTextLines(result.plans, { changedOnly }));

      if (diffLines.length > 0) {
        lines.push("", "Unified frontmatter diff:");
        for (const dl of diffLines) {
          const prefix = dl.kind === "add" ? "+ " : dl.kind === "remove" ? "- " : "  ";
          lines.push(`${prefix}${dl.text}`);
        }
      }

      return lines.join("\n");
    }
  );

  registerCliHandler.call(
    plugin,
    "decisions:apply",
    "Apply Decisions API evaluations to a note or ruleset with safety guards",
    {
      path: {
        value: "folder/note.md",
        description: "Vault-relative path to a single note (mutually exclusive with ruleset)",
        required: false,
      },
      ruleset: {
        value: "ruleset-id",
        description: "Ruleset ID for bulk apply (mutually exclusive with path; requires confirm=true)",
        required: false,
      },
      fields: {
        value: "field1,field2",
        description: "Comma-separated subset of field IDs (does not advance full ruleset stamp)",
        required: false,
      },
      force: {
        value: "true|false",
        description: "Ignore stamps and cooldown (notes with decisions_skip: true are always skipped)",
        required: false,
      },
      existing: {
        value: "respect_rules|overwrite_changed",
        description: "Per-run handling for existing fill_if_empty values (default: respect_rules; overwrite_changed requires confirm=true)",
        required: false,
      },
      limit: {
        value: "20",
        description: "Max pending notes on ruleset runs (default: 20; 0 for uncapped)",
        required: false,
      },
      where: {
        value: '{"file.mtime":{"on_or_after":"-30d"}}',
        description: "Optional JSON where filter clause (ANDed by default; see where_mode)",
        required: false,
      },
      where_mode: {
        value: "and|replace|ignore",
        description: "How to combine runtime `where` with the ruleset's where clause (default: and)",
        required: false,
      },
      time_range: {
        value: "all|last_7d|last_30d|last_90d|this_year|<from>..<to>",
        description: "Bulk ruleset date window (e.g. last_30d or -14d..today; ruleset=... runs only)",
        required: false,
      },
      date_source: {
        value: "auto|filename|frontmatter|mtime",
        description: "Date source for time_range (default: auto; ruleset=... runs only)",
        required: false,
      },
      date_field: {
        value: "property_name",
        description: "Frontmatter property name when date_source=frontmatter",
        required: false,
      },
      confirm: {
        value: "true|false",
        description: "Required to write when existing=overwrite_changed or ruleset=... is passed",
        required: false,
      },
      format: {
        value: "text|json",
        description: "Output format (default: text)",
        required: false,
      },
    },
    async (args) => {
      const notePath = typeof args.path === "string" ? args.path.trim() : "";
      const rulesetId = typeof args.ruleset === "string" ? args.ruleset.trim() : "";
      if ((!notePath && !rulesetId) || (notePath && rulesetId)) {
        throw new Error("Specify exactly one of `path` or `ruleset`.");
      }

      const existingMode = parseExistingModeArg(args.existing, APPLY_EXISTING_MODES);
      const fieldsFilter = parseFieldsArg(args.fields);
      const force = parseBoolArg(args.force);
      const confirm = parseBoolArg(args.confirm);
      const limit = parseLimitArg(args.limit, 20);
      const whereMode = parseWhereModeArg(args.where_mode);
      const extraWhere = parseWhereArg(args.where);
      validateWhereOptions(extraWhere, whereMode);
      const timeRange = parseTimeRangeArg({
        timeRange: args.time_range,
        dateSource: args.date_source,
        dateField: args.date_field,
      });
      if (notePath && timeRange !== undefined) {
        throw new Error(
          "time_range, date_source, and date_field are only supported for bulk ruleset=... runs (use where=... for single-note path=... runs)."
        );
      }
      const format =
        typeof args.format === "string" ? args.format.trim().toLowerCase() : "text";

      const loaded = await plugin.runner.loadConfig();
      const config = ensureConfigLoaded(loaded.config, loaded.errors);

      if (notePath) {
        const abstract = plugin.app.vault.getAbstractFileByPath(notePath);
        if (!(abstract instanceof TFile)) {
          throw new Error(`Note not found at "${notePath}".`);
        }

        const matched = plugin.runner.matchRulesetsForPath(abstract.path, config);
        if (fieldsFilter && matched.length > 0) {
          validateFieldsAgainstRulesets(fieldsFilter, matched);
        }

        const frontmatterSnapshot: Record<string, unknown> = {
          ...(plugin.app.metadataCache.getFileCache(abstract)?.frontmatter ?? {}),
        };

        const result = await plugin.runner.evaluateFile(abstract, {
          force,
          respectOptOut: true,
          extraWhere,
          whereMode,
          fieldsFilter,
          existingMode,
          config,
        });
        const diffLines = buildFrontmatterDiff(frontmatterSnapshot, result.plans);
        const summary = summarizeFieldEvaluations(result.plans);
        const needsConfirm = existingMode === "overwrite_changed" && !confirm;

        if (needsConfirm || result.skippedReason || result.plans.length === 0) {
          const reason = needsConfirm
            ? "Refused to write: pass confirm=true when using existing=overwrite_changed."
            : result.skippedReason
              ? `Skipped (${result.skippedReason}).`
              : "No plans to apply.";

          if (format === "json") {
            return JSON.stringify(
              {
                path: abstract.path,
                applied: false,
                confirmed: confirm,
                existingMode,
                fieldsFilter: fieldsFilter ?? null,
                whereMode,
                where: extraWhere ?? null,
                skippedReason: result.skippedReason ?? null,
                message: reason,
                summary,
                plans: result.plans,
                diff: diffLines,
              },
              null,
              2
            );
          }

          const lines = [`Apply preview: ${abstract.path}`, reason];
          if (result.plans.length > 0) {
            lines.push(
              `Summary: ${summary.evaluated} evaluated · ${summary.wouldChange} would change · ${summary.unchanged} unchanged · ${summary.triage} triage · ${summary.apply} apply · ${summary.kept} kept`
            );
            lines.push(...formatPlanTextLines(result.plans));
          }
          if (diffLines.length > 0) {
            lines.push("", "Unified frontmatter diff:");
            for (const dl of diffLines) {
              const prefix = dl.kind === "add" ? "+ " : dl.kind === "remove" ? "- " : "  ";
              lines.push(`${prefix}${dl.text}`);
            }
          }
          return lines.join("\n");
        }

        await plugin.runner.applyPlans(abstract, result.plans);
        if (format === "json") {
          return JSON.stringify(
            {
              path: abstract.path,
              applied: true,
              confirmed: confirm,
              existingMode,
              fieldsFilter: fieldsFilter ?? null,
              whereMode,
              where: extraWhere ?? null,
              summary,
              plans: result.plans,
              diff: diffLines,
            },
            null,
            2
          );
        }

        const whereSuffix =
          whereMode !== "and" || extraWhere
            ? `, where_mode=${whereMode}${extraWhere ? `, where=${JSON.stringify(extraWhere)}` : ""}`
            : "";
        const lines = [
          `Applied: ${abstract.path} (existing=${existingMode}${fieldsFilter ? `, fields=${fieldsFilter.join(",")}` : ""}${whereSuffix})`,
          `Summary: ${summary.evaluated} evaluated · ${summary.wouldChange} would change · ${summary.unchanged} unchanged · ${summary.triage} triage · ${summary.apply} apply · ${summary.kept} kept`,
        ];
        if (diffLines.length > 0) {
          lines.push("", "Unified frontmatter diff:");
          for (const dl of diffLines) {
            const prefix = dl.kind === "add" ? "+ " : dl.kind === "remove" ? "- " : "  ";
            lines.push(`${prefix}${dl.text}`);
          }
        }
        return lines.join("\n");
      }

      // Ruleset bulk apply mode
      const ruleset = config.rulesets[rulesetId];
      if (!ruleset) {
        const available = Object.keys(config.rulesets).sort().join(", ") || "(none)";
        throw new Error(`Unknown ruleset "${rulesetId}". Available rulesets: ${available}.`);
      }
      if (fieldsFilter) {
        validateFieldsAgainstRulesets(fieldsFilter, [[rulesetId, ruleset]]);
      }

      const dryRunResult = await plugin.runner.runBulkDryRun({
        rulesetId,
        fieldsFilter,
        existingMode,
        timeRange,
        extraWhere,
        whereMode,
        respectOptOut: true,
        limit,
        force,
        config,
      });

      const bulkStats = summarizeBulkDryRun(dryRunResult.items);
      const itemSummaries = dryRunResult.items.map((item) => ({
        path: item.path,
        fieldUpdates: item.fieldUpdateCount,
        tagsToAdd: item.tagAddCount,
        proposedOverwrites: item.proposedOverwriteCount,
        hasWouldChange: item.hasWouldChange,
        diff: buildFrontmatterDiff(item.frontmatterSnapshot, item.plans),
      }));
      const filterSuffix =
        (whereMode !== "and" || extraWhere
          ? `, where_mode=${whereMode}${extraWhere ? `, where=${JSON.stringify(extraWhere)}` : ""}`
          : "") + formatTimeRangeLabel(timeRange);

      if (!confirm) {
        const message =
          `Refused to write: pass confirm=true for ruleset="${rulesetId}" runs ` +
          `(${dryRunResult.items.length} note(s) evaluated, limit=${limit === 0 ? "uncapped" : limit}).`;

        if (format === "json") {
          return JSON.stringify(
            {
              ruleset: rulesetId,
              applied: false,
              confirmed: false,
              existingMode,
              fieldsFilter: fieldsFilter ?? null,
              whereMode,
              where: extraWhere ?? null,
              timeRange: timeRange ?? null,
              limit,
              message,
              stats: bulkStats,
              remainingAfterCap: dryRunResult.remainingAfterCap,
              skippedOptOut: dryRunResult.skippedOptOut,
              skippedFiltered: dryRunResult.skippedFiltered,
              skippedUpToDate: dryRunResult.skippedUpToDate,
              stoppedReason: dryRunResult.stoppedReason ?? null,
              errors: dryRunResult.errors,
              items: itemSummaries,
            },
            null,
            2
          );
        }

        const lines = [
          `Bulk apply preview: ruleset=${rulesetId} (existing=${existingMode}, limit=${limit === 0 ? "uncapped" : limit}${filterSuffix})`,
          message,
          `Summary: ${bulkStats.totalFiles} evaluated · ${bulkStats.filesToModify} to update · ${bulkStats.totalFieldUpdates} field writes · ${bulkStats.totalTagsToAdd} tags · ${bulkStats.filesWithTriage} triage · ${dryRunResult.errors.length} errors`,
        ];
        if (dryRunResult.stoppedReason) {
          lines.push(`Stopped early: ${dryRunResult.stoppedReason.message}`);
        }
        if (dryRunResult.remainingAfterCap > 0) {
          lines.push(`Remaining pending after cap: ${dryRunResult.remainingAfterCap}`);
        }
        for (const item of itemSummaries) {
          if (item.diff.length === 0) continue;
          lines.push("", `### ${item.path}`);
          for (const dl of item.diff) {
            const prefix = dl.kind === "add" ? "+ " : dl.kind === "remove" ? "- " : "  ";
            lines.push(`${prefix}${dl.text}`);
          }
        }
        return lines.join("\n");
      }

      const applySummary = await plugin.runner.applyApprovedItems(dryRunResult.items);
      if (format === "json") {
        return JSON.stringify(
          {
            ruleset: rulesetId,
            applied: true,
            confirmed: true,
            existingMode,
            fieldsFilter: fieldsFilter ?? null,
            whereMode,
            where: extraWhere ?? null,
            timeRange: timeRange ?? null,
            limit,
            appliedCount: applySummary.applied,
            skippedStale: applySummary.skippedStale,
            applyErrors: applySummary.errors,
            stats: bulkStats,
            remainingAfterCap: dryRunResult.remainingAfterCap,
            skippedOptOut: dryRunResult.skippedOptOut,
            skippedFiltered: dryRunResult.skippedFiltered,
            skippedUpToDate: dryRunResult.skippedUpToDate,
            stoppedReason: dryRunResult.stoppedReason ?? null,
            errors: dryRunResult.errors,
            items: itemSummaries,
          },
          null,
          2
        );
      }

      const lines = [
        `Bulk apply complete: ruleset=${rulesetId} (existing=${existingMode}, limit=${limit === 0 ? "uncapped" : limit}${filterSuffix})`,
        `Applied ${applySummary.applied} note(s), skipped ${applySummary.skippedStale.length} stale, ${applySummary.errors.length} apply error(s), ${dryRunResult.errors.length} evaluation error(s).`,
      ];
      if (dryRunResult.stoppedReason) {
        lines.push(`Stopped early: ${dryRunResult.stoppedReason.message}`);
      }
      if (dryRunResult.remainingAfterCap > 0) {
        lines.push(`Remaining pending after cap: ${dryRunResult.remainingAfterCap}`);
      }
      return lines.join("\n");
    }
  );

  registerCliHandler.call(
    plugin,
    "decisions:install-skill",
    `Install or update the bundled Agent Skill at ${VAULT_AGENT_SKILL_PATH}`,
    {},
    async () => {
      const outcome = await installVaultAgentSkill(plugin.app);
      return `${outcome.updated ? "Updated" : "Installed"} agent skill at ${outcome.path}`;
    }
  );
}

// Re-exported for convenience in tests or external tooling
export { buildLiveAgentGuide };
