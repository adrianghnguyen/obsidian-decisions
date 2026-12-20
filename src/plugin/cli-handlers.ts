import { TFile } from "obsidian";
import { buildFrontmatterDiff } from "../core/diff";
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

function parseBoolArg(value: string | boolean | undefined): boolean {
  if (value === true) return true;
  if (typeof value === "string") {
    return value.trim().toLowerCase() === "true" || value.trim() === "1";
  }
  return false;
}

/**
 * Registers headless Obsidian CLI handlers for agents and scripts:
 * - `decisions:help`
 * - `decisions:validate`
 * - `decisions:dry-run`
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
    "Run a non-destructive Decisions API dry run on a single note",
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
      format: {
        value: "text|json",
        description: "Output format (default: text)",
        required: false,
      },
    },
    async (args) => {
      const notePath = typeof args.path === "string" ? args.path.trim() : "";
      if (!notePath) {
        return "ERROR: Missing required parameter `path`.";
      }

      const abstract = plugin.app.vault.getAbstractFileByPath(notePath);
      if (!(abstract instanceof TFile)) {
        return `ERROR: Note not found at "${notePath}".`;
      }

      const force = parseBoolArg(args.force);
      const ignoreFilters = parseBoolArg(args["ignore-filters"]);
      const format =
        typeof args.format === "string" ? args.format.trim().toLowerCase() : "text";
      const frontmatterSnapshot: Record<string, unknown> = {
        ...(plugin.app.metadataCache.getFileCache(abstract)?.frontmatter ?? {}),
      };

      const result = await plugin.runner.evaluateFile(abstract, { force, ignoreFilters });
      const diffLines = buildFrontmatterDiff(frontmatterSnapshot, result.plans);

      if (format === "json") {
        return JSON.stringify(
          {
            path: abstract.path,
            skippedReason: result.skippedReason ?? null,
            matchedRulesets: result.matchedRulesets,
            upToDateRulesets: result.upToDateRulesets,
            filteredRulesets: result.filteredRulesets,
            plans: result.plans,
            diff: diffLines,
          },
          null,
          2
        );
      }

      const lines: string[] = [`Dry run: ${abstract.path}`];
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

      for (const plan of result.plans) {
        lines.push("", `[${plan.rulesetId}] stamp=${plan.stateStamp}`);
        for (const ev of plan.fieldEvaluations) {
          lines.push(
            `  - ${ev.field}: ${String(ev.proposedValue ?? ev.existingValue ?? "—")} ` +
              `(${ev.status}, prob/conf=${ev.probabilityOrConfidence.toFixed(2)}, thr=${ev.thresholdUsed.toFixed(2)})`
          );
        }
        if (plan.tagsToAdd.length > 0) {
          lines.push(`  - tags to append: ${plan.tagsToAdd.map((t) => `#${t}`).join(", ")}`);
        }
        for (const msg of plan.triageSuggestions) {
          lines.push(`  - triage: ${msg}`);
        }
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
