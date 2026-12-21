import type { App } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import {
  buildLiveAgentGuide,
  getBundledAgentSkill,
  installVaultAgentSkill,
  VAULT_AGENT_SKILL_PATH,
} from "../agent-skill";

describe("agent-skill", () => {
  it("bundles SKILL.md with valid Agent Skill frontmatter", () => {
    const md = getBundledAgentSkill();
    expect(md.length).toBeGreaterThan(200);
    expect(md).toContain("name: obsidian-decisions");
    expect(md).toContain("decisions:help");
    expect(md).toContain("decisions:validate");
    expect(md).toContain("decisions:dry-run");
  });

  it("installs and updates SKILL.md using vault.adapter for hidden .agents/ path", async () => {
    const store = new Map<string, string>();
    const dirs = new Set<string>();
    const mkdir = vi.fn(async (path: string) => {
      dirs.add(path);
    });
    const write = vi.fn(async (path: string, content: string) => {
      store.set(path, content);
    });
    const exists = vi.fn(async (path: string) => store.has(path) || dirs.has(path));

    const fakeApp = {
      vault: {
        adapter: { exists, mkdir, write },
      },
    } as unknown as App;

    const first = await installVaultAgentSkill(fakeApp);
    expect(first).toEqual({ path: VAULT_AGENT_SKILL_PATH, updated: false });
    expect(dirs.has(".agents")).toBe(true);
    expect(dirs.has(".agents/skills")).toBe(true);
    expect(dirs.has(".agents/skills/obsidian-decisions")).toBe(true);
    expect(store.get(VAULT_AGENT_SKILL_PATH)).toBe(getBundledAgentSkill());

    const second = await installVaultAgentSkill(fakeApp);
    expect(second).toEqual({ path: VAULT_AGENT_SKILL_PATH, updated: true });
    expect(mkdir).toHaveBeenCalledTimes(3); // no redundant mkdir calls
  });

  it("includes live vault configuration and CLI commands in guide output", () => {
    const guide = buildLiveAgentGuide({
      version: "0.4.0",
      rulesetPath: "decision-plugin.md",
      model: "gemini-decision-2",
      configExists: true,
      configErrors: [],
      rulesets: [{ id: "daily-notes", glob: "Private/daily_notes/*.md", version: 2 }],
    });

    expect(guide.markdown).toContain("decision-plugin.md");
    expect(guide.markdown).toContain("daily-notes");
    expect(guide.markdown).toContain("gemini-decision-2");
    expect(guide.json.version).toBe("0.4.0");
    expect(guide.json.skillInstallPath).toBe(VAULT_AGENT_SKILL_PATH);
    expect(Array.isArray(guide.json.cliCommands)).toBe(true);
    expect((guide.json.cliCommands as Array<{ id: string }>).map((c) => c.id)).toEqual([
      "decisions:help",
      "decisions:validate",
      "decisions:dry-run",
      "decisions:apply",
      "decisions:install-skill",
    ]);
  });
});
