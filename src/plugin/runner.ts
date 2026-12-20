import { TFile, type App } from "obsidian";
import { DecisionsClient } from "../core/decisions-client";
import { buildQuestionsForRuleset, evaluateRulesetResponse } from "../core/evaluator";
import { matchGlob } from "../core/glob";
import { parseRulesetDocument } from "../core/ruleset-schema";
import {
  hasMatchingStamp,
  hashBody,
  isNoteSkipped,
  stripFrontmatter,
} from "../core/state";
import type { DecisionsConfig, EvaluationPlan, RulesetConfig } from "../core/types";
import { resolveApiKey, type DecisionsPluginSettings } from "./settings";
import { createObsidianTransport } from "./transport";
import { applyEvaluationPlan } from "./vault-applier";

export interface LoadConfigResult {
  config: DecisionsConfig | null;
  errors: string[];
  exists: boolean;
}

export interface FileEvaluationResult {
  file: TFile;
  plans: EvaluationPlan[];
  matchedRulesets: string[];
  upToDateRulesets: string[];
  skippedReason?: "no_match" | "decisions_skip" | "up_to_date";
}

export interface CatchUpSummary {
  totalMatched: number;
  processed: number;
  skippedUpToDate: number;
  skippedCooldown: number;
  skippedOptOut: number;
  errors: Array<{ path: string; message: string }>;
}

export class DecisionsRunner {
  private readonly app: App;
  private readonly getSettings: () => DecisionsPluginSettings;
  private readonly transport = createObsidianTransport();

  constructor(app: App, getSettings: () => DecisionsPluginSettings) {
    this.app = app;
    this.getSettings = getSettings;
  }

  private log(...args: unknown[]): void {
    if (this.getSettings().debugMode) {
      console.debug("[obsidian-decisions]", ...args);
    }
  }

  async loadConfig(): Promise<LoadConfigResult> {
    const { rulesetPath } = this.getSettings();
    const abstract = this.app.vault.getAbstractFileByPath(rulesetPath);
    if (!(abstract instanceof TFile)) {
      return {
        config: null,
        exists: false,
        errors: [`Ruleset file not found at "${rulesetPath}".`],
      };
    }

    const text = await this.app.vault.cachedRead(abstract);
    const { config, errors } = parseRulesetDocument(text, abstract.path);
    return { config, errors, exists: true };
  }

  matchRulesetsForPath(
    path: string,
    config: DecisionsConfig
  ): Array<[string, RulesetConfig]> {
    if (path === this.getSettings().rulesetPath) {
      return [];
    }
    return Object.entries(config.rulesets).filter(([, ruleset]) =>
      matchGlob(ruleset.glob, path)
    );
  }

  async evaluateFile(
    file: TFile,
    options?: {
      force?: boolean;
      onlyField?: string;
      rulesetId?: string;
      config?: DecisionsConfig;
    }
  ): Promise<FileEvaluationResult> {
    let config = options?.config;
    if (!config) {
      const loaded = await this.loadConfig();
      if (!loaded.config) {
        throw new Error(loaded.errors.join("\n"));
      }
      config = loaded.config;
    }

    let matched = this.matchRulesetsForPath(file.path, config);
    if (options?.rulesetId) {
      matched = matched.filter(([id]) => id === options.rulesetId);
    }

    if (matched.length === 0) {
      return {
        file,
        plans: [],
        matchedRulesets: [],
        upToDateRulesets: [],
        skippedReason: "no_match",
      };
    }

    const matchedRulesets = matched.map(([id]) => id);
    const frontmatter: Record<string, unknown> = {
      ...(this.app.metadataCache.getFileCache(file)?.frontmatter ?? {}),
    };

    if (!options?.force && isNoteSkipped(frontmatter)) {
      return {
        file,
        plans: [],
        matchedRulesets,
        upToDateRulesets: [],
        skippedReason: "decisions_skip",
      };
    }

    const content = await this.app.vault.cachedRead(file);
    const bodyHash = await hashBody(content);
    const bodyOnly = stripFrontmatter(content);

    const upToDateRulesets: string[] = [];
    const pending: Array<[string, RulesetConfig]> = [];

    for (const [id, ruleset] of matched) {
      const hashForStamp = ruleset.track_body_hash === false ? undefined : bodyHash;
      if (
        !options?.force &&
        !options?.onlyField &&
        hasMatchingStamp(frontmatter, id, ruleset.version, hashForStamp)
      ) {
        upToDateRulesets.push(id);
      } else {
        pending.push([id, ruleset]);
      }
    }

    if (pending.length === 0) {
      return {
        file,
        plans: [],
        matchedRulesets,
        upToDateRulesets,
        skippedReason: "up_to_date",
      };
    }

    const settings = this.getSettings();
    const apiKey = resolveApiKey(this.app, settings.apiKeySecretId);
    if (!apiKey) {
      throw new Error(
        `Gemini API key not found in Secret Storage under "${settings.apiKeySecretId}". Set it in Settings -> Decisions.`
      );
    }

    const model = config.model ?? settings.model;
    const client = new DecisionsClient({
      apiKey,
      model,
      transport: this.transport,
    });

    const plans: EvaluationPlan[] = [];
    for (const [rulesetId, ruleset] of pending) {
      const { questions, tagKeyMap } = buildQuestionsForRuleset(ruleset, {
        onlyField: options?.onlyField,
      });

      if (Object.keys(questions).length === 0) {
        this.log(`No questions to evaluate for ${rulesetId} on ${file.path}`);
        continue;
      }

      this.log(`Evaluating ${rulesetId} on ${file.path} with model ${model}`);
      const response = await client.evaluate(bodyOnly, questions, model);

      const plan = evaluateRulesetResponse({
        rulesetId,
        ruleset,
        frontmatter,
        response,
        tagKeyMap,
        bodyHash: ruleset.track_body_hash === false ? undefined : bodyHash,
        onlyField: options?.onlyField,
      });

      plans.push(plan);
    }

    return {
      file,
      plans,
      matchedRulesets,
      upToDateRulesets,
    };
  }

  async applyPlans(file: TFile, plans: EvaluationPlan[]): Promise<void> {
    for (const plan of plans) {
      await applyEvaluationPlan(this.app, file, plan);
    }
  }

  async runIncrementalCatchUp(options?: {
    force?: boolean;
    onProgress?: (done: number, total: number, file: TFile) => void;
  }): Promise<CatchUpSummary> {
    const loaded = await this.loadConfig();
    if (!loaded.config) {
      throw new Error(loaded.errors.join("\n"));
    }
    const config = loaded.config;
    const settings = this.getSettings();
    const cooldownMs = Math.max(0, settings.cooldownSeconds) * 1000;
    const now = Date.now();

    const matchedFiles = this.app.vault
      .getMarkdownFiles()
      .filter((file) => this.matchRulesetsForPath(file.path, config).length > 0);

    const summary: CatchUpSummary = {
      totalMatched: matchedFiles.length,
      processed: 0,
      skippedUpToDate: 0,
      skippedCooldown: 0,
      skippedOptOut: 0,
      errors: [],
    };

    for (let i = 0; i < matchedFiles.length; i += 1) {
      const file = matchedFiles[i];
      options?.onProgress?.(i + 1, matchedFiles.length, file);

      if (!options?.force && cooldownMs > 0 && now - file.stat.mtime < cooldownMs) {
        summary.skippedCooldown += 1;
        continue;
      }

      try {
        const result = await this.evaluateFile(file, {
          force: options?.force,
          config,
        });
        if (result.skippedReason === "decisions_skip") {
          summary.skippedOptOut += 1;
          continue;
        }
        if (result.skippedReason === "up_to_date" || result.plans.length === 0) {
          summary.skippedUpToDate += 1;
          continue;
        }
        await this.applyPlans(file, result.plans);
        summary.processed += 1;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        summary.errors.push({ path: file.path, message });
      }
    }

    return summary;
  }
}
