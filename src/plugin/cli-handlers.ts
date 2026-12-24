import { TFile } from "obsidian";
import {
  buildFrontmatterDiff,
  formatFieldChangeLabel,
  summarizeBulkDryRun,
  summarizeFieldEvaluations,
} from "../core/diff";
import type { DecisionsConfig, EvaluationPlan, ExistingValueMode, RulesetConfig } from "../core/types";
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

      const lines: string[] = [
        `Dry run: ${abstract.path} (existing=${existingMode}${fieldsFilter ? `, fields=${fieldsFilter.join(",")}` : ""})`,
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
              summary,
              plans: result.plans,
              diff: diffLines,
            },
            null,
            2
          );
        }

        const lines = [
          `Applied: ${abstract.path} (existing=${existingMode}${fieldsFilter ? `, fields=${fieldsFilter.join(",")}` : ""})`,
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
          `Bulk apply preview: ruleset=${rulesetId} (existing=${existingMode}, limit=${limit === 0 ? "uncapped" : limit})`,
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
        `Bulk apply complete: ruleset=${rulesetId} (existing=${existingMode}, limit=${limit === 0 ? "uncapped" : limit})`,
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
