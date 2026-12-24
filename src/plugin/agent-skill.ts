import type { App } from "obsidian";
import AGENT_SKILL_MD from "../../skills/obsidian-decisions/SKILL.md";

export const VAULT_AGENT_SKILL_PATH = ".agents/skills/obsidian-decisions/SKILL.md";

export const DECISIONS_CLI_COMMANDS = [
  {
    id: "decisions:help",
    usage: "obsidian decisions:help [format=markdown|json]",
    description: "Return bundled agent instructions plus live vault config summary.",
  },
  {
    id: "decisions:validate",
    usage: "obsidian decisions:validate [format=text|json]",
    description: "Validate the configured ruleset note or YAML file.",
  },
  {
    id: "decisions:dry-run",
    usage:
      'obsidian decisions:dry-run path="<note.md>" [force=true] [fields=a,b] [existing=respect_rules|review_overwrites|overwrite_changed] [changed_only=true] [ignore-filters=true] [where=\'<json>\'] [where_mode=and|replace|ignore] [format=text|json]',
    description:
      "Evaluate one note without writing and return probabilities, proposed overwrites, summary stats, and unified frontmatter diff.",
  },
  {
    id: "decisions:apply",
    usage:
      'obsidian decisions:apply path="<note.md>" | ruleset="<id>" [fields=a,b] [force=true] [existing=respect_rules|overwrite_changed] [limit=20] [where=\'<json>\'] [where_mode=and|replace|ignore] [time_range=last_30d|<from>..<to>] [date_source=auto|filename|frontmatter|mtime] [date_field=<prop>] [confirm=true] [format=text|json]',
    description:
      "Apply evaluations to one note or a capped ruleset batch with optional runtime filters and confirmation guards (confirm=true required for ruleset runs or existing=overwrite_changed).",
  },
  {
    id: "decisions:install-skill",
    usage: "obsidian decisions:install-skill",
    description: `Install or update the bundled Agent Skill at ${VAULT_AGENT_SKILL_PATH}.`,
  },
] as const;

export function getBundledAgentSkill(): string {
  return AGENT_SKILL_MD;
}

/**
 * Installs (or updates) the bundled Agent Skill at a hidden dot-folder path
 * using `app.vault.adapter` because Obsidian's Vault file index ignores `.agents/`.
 */
export async function installVaultAgentSkill(
  app: App,
  targetPath = VAULT_AGENT_SKILL_PATH
): Promise<{ path: string; updated: boolean }> {
  const adapter = app.vault.adapter;
  const segments = targetPath.split("/").slice(0, -1).filter(Boolean);
  let current = "";
  for (const segment of segments) {
    current = current ? `${current}/${segment}` : segment;
    if (!(await adapter.exists(current))) {
      await adapter.mkdir(current);
    }
  }

  const updated = await adapter.exists(targetPath);
  await adapter.write(targetPath, AGENT_SKILL_MD);
  return { path: targetPath, updated };
}

export interface LiveAgentGuideOptions {
  version: string;
  rulesetPath: string;
  model: string;
  rulesets: Array<{ id: string; glob: string; version: number }>;
  configErrors: string[];
  configExists: boolean;
}

export function buildLiveAgentGuide(options: LiveAgentGuideOptions): {
  markdown: string;
  json: Record<string, unknown>;
} {
  const liveLines: string[] = [
    "## Live Vault Configuration",
    "",
    `- **Plugin version:** ${options.version}`,
    `- **Ruleset path:** \`${options.rulesetPath}\` (${options.configExists ? "found" : "missing"})`,
    `- **Active model:** \`${options.model}\``,
    `- **Agent Skill install path:** \`${VAULT_AGENT_SKILL_PATH}\``,
  ];

  if (options.rulesets.length > 0) {
    liveLines.push("- **Loaded rulesets:**");
    for (const r of options.rulesets) {
      liveLines.push(`  - \`${r.id}\` (v${r.version}) — glob: \`${r.glob}\``);
    }
  } else {
    liveLines.push("- **Loaded rulesets:** none");
  }

  if (options.configErrors.length > 0) {
    liveLines.push("- **Config errors:**");
    for (const err of options.configErrors) {
      liveLines.push(`  - ${err}`);
    }
  }

  const markdown = `${liveLines.join("\n")}\n\n---\n\n${AGENT_SKILL_MD}`;

  const json: Record<string, unknown> = {
    pluginId: "obsidian-decisions",
    version: options.version,
    rulesetPath: options.rulesetPath,
    configExists: options.configExists,
    model: options.model,
    skillInstallPath: VAULT_AGENT_SKILL_PATH,
    rulesets: options.rulesets,
    configErrors: options.configErrors,
    cliCommands: DECISIONS_CLI_COMMANDS,
    skillMarkdown: AGENT_SKILL_MD,
  };

  return { markdown, json };
}
