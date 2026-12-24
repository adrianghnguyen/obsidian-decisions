import { TFile, type App } from "obsidian";
import {
  AdaptiveConcurrencyPool,
  type AdaptivePoolOptions,
} from "../core/concurrency";
import {
  DecisionsAbortError,
  DecisionsApiError,
  DecisionsClient,
  DEFAULT_MAX_SERVER_RETRY_AFTER_MS,
  type DecisionsRetryInfo,
  type DecisionsRetryOptions,
} from "../core/decisions-client";
import {
  applyDefaultTriageModes,
  applyThresholdOverride,
  applyTriageMode,
} from "../core/diff";
import {
  buildQuestionsForRuleset,
  evaluateRulesetResponse,
  resolveFieldsFilterSet,
} from "../core/evaluator";
import { resolveRulesetDependencies } from "../core/dependencies";
import {
  evaluateRulesetEligibility,
  evaluateRulesetEligibilityDetailed,
  isValuePresent,
  matchesBulkTimeRange,
  resolveNoteDateUtc,
  type FilterSkipReason,
} from "../core/filter";
import { matchGlob } from "../core/glob";
import {
  parseRulesetDocument,
  updateRulesetThresholdInDocument,
  updateRulesetTriageModeInDocument,
} from "../core/ruleset-schema";
import {
  classifyStampState,
  hashBody,
  hashRuleset,
  isNoteSkipped,
  stripFrontmatter,
} from "../core/state";
import type {
  BulkTimeRange,
  DecisionsConfig,
  EvaluationPlan,
  ExistingValueMode,
  FilterClause,
  RulesetConfig,
  TriageMode,
  WhereFilterMode,
} from "../core/types";
import {
  resolveApiKey,
  resolveBulkExecutionConfig,
  type DecisionsPluginSettings,
} from "./settings";
import { createObsidianTransport } from "./transport";
import { applyEvaluationPlan } from "./vault-applier";

export interface LoadConfigResult {
  config: DecisionsConfig | null;
  errors: string[];
  exists: boolean;
}

export interface FilteredRulesetInfo {
  rulesetId: string;
  reason: FilterSkipReason;
  detail: string;
}

export interface FileEvaluationResult {
  file: TFile;
  plans: EvaluationPlan[];
  matchedRulesets: string[];
  upToDateRulesets: string[];
  filteredRulesets: FilteredRulesetInfo[];
  existingMode: ExistingValueMode;
  defaultTriageMode: TriageMode;
  fieldsFilter?: string[];
  frontmatterSnapshot?: Record<string, unknown>;
  skippedReason?: "no_match" | "decisions_skip" | "filtered_out" | "up_to_date";
}

export type BulkStoppedReasonKind =
  | "auth"
  | "quota_exhausted"
  | "rate_limit"
  | "transient"
  | "network";

export interface BulkStoppedReason {
  kind: BulkStoppedReasonKind;
  message: string;
}

export interface BulkRetryEvent extends DecisionsRetryInfo {
  path: string;
}

export interface CatchUpSummary {
  totalMatched: number;
  processed: number;
  skippedUpToDate: number;
  skippedCooldown: number;
  skippedOptOut: number;
  skippedFiltered: number;
  cancelled?: boolean;
  stoppedReason?: BulkStoppedReason;
  errors: Array<{ path: string; message: string }>;
}

export interface DryRunFileItem {
  file: TFile;
  path: string;
  mtimeAtDryRun: number;
  frontmatterSnapshot: Record<string, unknown>;
  plans: EvaluationPlan[];
  fieldUpdateCount: number;
  tagAddCount: number;
  proposedOverwriteCount: number;
  hasTriageOrRisk: boolean;
  hasWouldChange: boolean;
  hasAboveThreshold: boolean;
  hasChanges: boolean;
}

export interface BulkDryRunProgress {
  scanned: number;
  totalCandidates: number;
  evaluated: number;
  cap: number | null;
  currentPath: string;
  activeConcurrency?: number;
  pacingWaitMs?: number;
  pacingTierLabel?: string;
}

export interface BulkDryRunResult {
  items: DryRunFileItem[];
  existingMode: ExistingValueMode;
  defaultTriageMode: TriageMode;
  fieldsFilter?: string[];
  totalMatchedVaultFiles: number;
  remainingAfterCap: number;
  skippedUpToDate: number;
  skippedRuleChanged: number;
  skippedCooldown: number;
  skippedOptOut: number;
  skippedFiltered: number;
  cancelled: boolean;
  stoppedReason?: BulkStoppedReason;
  errors: Array<{ path: string; message: string }>;
}

export type PreflightSampleReason =
  | "new"
  | "rule_changed"
  | "missing_fields"
  | "recheck";

export interface PreflightSampleItem {
  path: string;
  reason: PreflightSampleReason;
  missingFields?: string[];
}

export interface RulesetPreflightOptions {
  includeRuleChanged?: boolean;
  includeMissingFields?: boolean;
  force?: boolean;
  onlyField?: string;
  fieldsFilter?: string[];
  /** Optional in-memory frontmatter overrides (for immediate post-apply handoff counts before metadataCache refreshes). */
  frontmatterOverrides?: ReadonlyMap<string, Record<string, unknown>>;
  /** Internal recursion guard when resolving upstream pending counts. */
  skipUpstreamLookup?: boolean;
}

export interface PrerequisiteBlockerSummary {
  rulesetId: string;
  blockedNoteCount: number;
  blockedPaths: string[];
  missingFields: string[];
  upstreamPendingCount: number;
}

export interface ExclusionReasonCount {
  label: string;
  noteCount: number;
  kind:
    | "missing_prerequisite"
    | "missing_field"
    | "value_mismatch"
    | "exclude_where"
    | "excluded_path";
  producerRulesetId?: string;
  fields?: string[];
}

export interface RulesetPreflightStats {
  totalGlobMatched: number;
  filteredOut: number;
  optOut: number;
  outsideTimeRange: number;
  unseen: number;
  ruleChanged: number;
  missingFields: number;
  upToDate: number;
  pending: number;
  hasBodyHashTracking: boolean;
  eligible: number;
  samplePaths: string[];
  sampleItems: PreflightSampleItem[];
  blockedByPrerequisites: PrerequisiteBlockerSummary[];
  prerequisiteStageOrder: string[];
  exclusionReasons: ExclusionReasonCount[];
}

export type ActiveRulesetState =
  | "no_file"
  | "no_match"
  | "filtered_out"
  | "opt_out"
  | "up_to_date"
  | "new"
  | "note_changed"
  | "rule_changed";

export interface ActiveRulesetStatus {
  rulesetId: string;
  description?: string;
  version: number;
  glob: string;
  activeState: ActiveRulesetState;
  activeDetail?: string;
  totalGlobMatched?: number;
  eligibleCount?: number;
  pendingCount?: number;
  blockedByPrerequisites?: PrerequisiteBlockerSummary[];
}

export interface ChainedBulkStageSummary {
  rulesetId: string;
  summary: BulkApplyRunSummary;
}

export interface ChainedBulkApplyProgress {
  stageIndex: number;
  totalStages: number;
  rulesetId: string;
  stageProgress: BulkApplyRunProgress;
}

export interface ChainedBulkApplyResult {
  stages: ChainedBulkStageSummary[];
  totalApplied: number;
  cancelled: boolean;
  stoppedReason?: BulkStoppedReason;
  errors: Array<{ rulesetId: string; path: string; message: string }>;
}

export interface BulkApplySummary {
  applied: number;
  skippedStale: string[];
  errors: Array<{ path: string; message: string }>;
}

export interface BulkApplyRunProgress {
  scanned: number;
  totalCandidates: number;
  applied: number;
  skipped: number;
  errors: number;
  cap: number | null;
  pendingCount?: number;
  currentPath: string;
  activeConcurrency?: number;
  pacingWaitMs?: number;
  pacingTierLabel?: string;
}

export interface BulkApplyRunSummary {
  applied: number;
  skippedUpToDate: number;
  skippedRuleChanged: number;
  skippedCooldown: number;
  skippedOptOut: number;
  skippedFiltered: number;
  skippedExcluded: number;
  remainingUnprocessed?: number;
  cancelled: boolean;
  stoppedReason?: BulkStoppedReason;
  errors: Array<{ path: string; message: string }>;
}

function getMissingFieldsForRuleset(
  frontmatter: Record<string, unknown> | undefined,
  ruleset: RulesetConfig,
  fieldsFilter?: ReadonlyArray<string>
): string[] {
  const allowed = fieldsFilter ? new Set(fieldsFilter) : null;
  const missing: string[] = [];
  for (const fieldName of Object.keys(ruleset.fields ?? {})) {
    if (allowed && !allowed.has(fieldName)) {
      continue;
    }
    if (!isValuePresent(frontmatter?.[fieldName])) {
      missing.push(fieldName);
    }
  }
  return missing;
}

const MAX_CONSECUTIVE_TRANSIENT_FAILURES = 2;

function buildStoppedReasonForTransient(err: DecisionsApiError): BulkStoppedReason {
  const isLongRetryAfter =
    err.retryAfterMs !== undefined && err.retryAfterMs > DEFAULT_MAX_SERVER_RETRY_AFTER_MS;

  if (err.kind === "rate_limit") {
    const suffix = isLongRetryAfter
      ? ` The server asked to wait ${Math.ceil((err.retryAfterMs ?? 0) / 1000)}s.`
      : "";
    return {
      kind: "rate_limit",
      message: `Stopped: Gemini API rate limit persisted after retries.${suffix}`,
    };
  }

  if (err.kind === "network") {
    return {
      kind: "network",
      message: `Stopped: network failures persisted after retries (${err.rawMessage}).`,
    };
  }

  return {
    kind: "transient",
    message: `Stopped: temporary Gemini API errors persisted after retries (${err.rawMessage}).`,
  };
}

function classifyBulkStopError(
  err: unknown,
  consecutiveTransientFailures: number
): { stoppedReason?: BulkStoppedReason; nextConsecutiveTransientFailures: number } {
  if (!(err instanceof DecisionsApiError)) {
    return { nextConsecutiveTransientFailures: consecutiveTransientFailures };
  }

  if (err.kind === "auth") {
    return {
      stoppedReason: {
        kind: "auth",
        message:
          "Stopped: Gemini API key was rejected (401/403). Check your key in Settings → Decisions.",
      },
      nextConsecutiveTransientFailures: consecutiveTransientFailures,
    };
  }

  if (err.kind === "quota_exhausted") {
    return {
      stoppedReason: {
        kind: "quota_exhausted",
        message: `Stopped: Gemini API daily quota or spend cap reached (${err.rawMessage}).`,
      },
      nextConsecutiveTransientFailures: consecutiveTransientFailures,
    };
  }

  if (err.kind === "rate_limit" || err.kind === "transient" || err.kind === "network") {
    const nextCount = consecutiveTransientFailures + 1;
    const isLongRetryAfter =
      err.retryAfterMs !== undefined && err.retryAfterMs > DEFAULT_MAX_SERVER_RETRY_AFTER_MS;
    if (isLongRetryAfter || nextCount >= MAX_CONSECUTIVE_TRANSIENT_FAILURES) {
      return {
        stoppedReason: buildStoppedReasonForTransient(err),
        nextConsecutiveTransientFailures: nextCount,
      };
    }
    return { nextConsecutiveTransientFailures: nextCount };
  }

  return { nextConsecutiveTransientFailures: consecutiveTransientFailures };
}

export class DecisionsRunner {
  private readonly app: App;
  private readonly getSettings: () => DecisionsPluginSettings;
  private readonly transport = createObsidianTransport();
  private readonly retryOptions?: DecisionsRetryOptions;
  private readonly poolOptions?: Pick<AdaptivePoolOptions, "now" | "sleep">;
  private readonly configRuleHashes = new WeakMap<DecisionsConfig, Map<string, string>>();

  constructor(
    app: App,
    getSettings: () => DecisionsPluginSettings,
    options?: {
      retry?: DecisionsRetryOptions;
      pool?: Pick<AdaptivePoolOptions, "now" | "sleep">;
    }
  ) {
    this.app = app;
    this.getSettings = getSettings;
    this.retryOptions = options?.retry;
    this.poolOptions = options?.pool;
  }

  getCachedRuleHashes(config: DecisionsConfig): Map<string, string> | undefined {
    return this.configRuleHashes.get(config);
  }

  async getRuleHashes(config: DecisionsConfig): Promise<Map<string, string>> {
    const cached = this.configRuleHashes.get(config);
    if (cached) {
      return cached;
    }
    const model = config.model ?? this.getSettings().model;
    const map = new Map<string, string>();
    for (const [id, ruleset] of Object.entries(config.rulesets)) {
      map.set(id, await hashRuleset(ruleset, model));
    }
    this.configRuleHashes.set(config, map);
    return map;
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
      ignoreFilters?: boolean;
      extraWhere?: FilterClause;
      whereMode?: WhereFilterMode;
      respectOptOut?: boolean;
      includeRuleChanged?: boolean;
      includeMissingFields?: boolean;
      onlyField?: string;
      fieldsFilter?: string[];
      existingMode?: ExistingValueMode;
      rulesetId?: string;
      config?: DecisionsConfig;
      frontmatterOverride?: Record<string, unknown>;
      signal?: AbortSignal;
      onRetry?: (info: DecisionsRetryInfo) => void;
    }
  ): Promise<FileEvaluationResult> {
    const existingMode: ExistingValueMode = options?.existingMode ?? "respect_rules";
    const fieldsSet = resolveFieldsFilterSet(options?.onlyField, options?.fieldsFilter);
    const fieldsFilter = fieldsSet ? Array.from(fieldsSet) : undefined;
    const settings = this.getSettings();

    let config = options?.config;
    if (!config) {
      const loaded = await this.loadConfig();
      if (!loaded.config) {
        throw new Error(loaded.errors.join("\n"));
      }
      config = loaded.config;
    }

    const fallbackTriageMode: TriageMode =
      (options?.rulesetId ? config.rulesets[options.rulesetId]?.triage_mode : undefined) ??
      config.triage_mode ??
      settings.defaultTriageMode ??
      "skip_flags";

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
        filteredRulesets: [],
        existingMode,
        defaultTriageMode: fallbackTriageMode,
        fieldsFilter,
        skippedReason: "no_match",
      };
    }

    const matchedRulesets = matched.map(([id]) => id);
    const frontmatter: Record<string, unknown> = {
      ...(this.app.metadataCache.getFileCache(file)?.frontmatter ?? {}),
      ...(options?.frontmatterOverride ?? {}),
    };

    if ((options?.respectOptOut || !options?.force) && isNoteSkipped(frontmatter)) {
      return {
        file,
        plans: [],
        matchedRulesets,
        upToDateRulesets: [],
        filteredRulesets: [],
        existingMode,
        defaultTriageMode: fallbackTriageMode,
        fieldsFilter,
        skippedReason: "decisions_skip",
      };
    }

    const filteredRulesets: FilteredRulesetInfo[] = [];
    const eligibleMatched: Array<[string, RulesetConfig]> = [];
    const rulesetPath = settings.rulesetPath;

    for (const [id, ruleset] of matched) {
      if (!options?.ignoreFilters) {
        const eligibility = evaluateRulesetEligibility({
          filePath: file.path,
          frontmatter,
          ruleset,
          globalConfig: config,
          ignoredPath: rulesetPath,
          fileMtime: file.stat.mtime,
          extraWhere: options?.extraWhere,
          whereMode: options?.whereMode,
        });
        if (!eligibility.eligible) {
          filteredRulesets.push({
            rulesetId: id,
            reason: eligibility.reason,
            detail: eligibility.detail,
          });
          continue;
        }
      }
      eligibleMatched.push([id, ruleset]);
    }

    if (eligibleMatched.length === 0) {
      return {
        file,
        plans: [],
        matchedRulesets,
        upToDateRulesets: [],
        filteredRulesets,
        existingMode,
        defaultTriageMode: fallbackTriageMode,
        fieldsFilter,
        skippedReason: "filtered_out",
      };
    }

    const content = await this.app.vault.cachedRead(file);
    const bodyHash = await hashBody(content);
    const bodyOnly = stripFrontmatter(content);
    const ruleHashes = await this.getRuleHashes(config);
    const includeRuleChanged = options?.includeRuleChanged !== false;
    const includeMissingFields = options?.includeMissingFields === true;

    const upToDateRulesets: string[] = [];
    const pending: Array<[string, RulesetConfig]> = [];

    for (const [id, ruleset] of eligibleMatched) {
      const hashForStamp = ruleset.track_body_hash === false ? undefined : bodyHash;
      if (!options?.force && !fieldsFilter) {
        const stampState = classifyStampState(frontmatter, id, ruleset.version, {
          ruleHash: ruleHashes.get(id),
          bodyHash: hashForStamp,
        });
        if (stampState === "up_to_date") {
          const hasMissing =
            includeMissingFields &&
            getMissingFieldsForRuleset(frontmatter, ruleset).length > 0;
          if (!hasMissing) {
            upToDateRulesets.push(id);
            continue;
          }
        } else if (!includeRuleChanged && stampState === "rule_changed") {
          upToDateRulesets.push(id);
          continue;
        }
      }
      pending.push([id, ruleset]);
    }

    if (pending.length === 0) {
      return {
        file,
        plans: [],
        matchedRulesets,
        upToDateRulesets,
        filteredRulesets,
        existingMode,
        defaultTriageMode: fallbackTriageMode,
        fieldsFilter,
        skippedReason: "up_to_date",
      };
    }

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
      retry: this.retryOptions,
    });

    const plans: EvaluationPlan[] = [];
    for (const [rulesetId, ruleset] of pending) {
      const { questions, tagKeyMap } = buildQuestionsForRuleset(ruleset, {
        fieldsFilter,
      });

      if (Object.keys(questions).length === 0) {
        this.log(`No questions to evaluate for ${rulesetId} on ${file.path}`);
        continue;
      }

      const resolvedTriageMode: TriageMode =
        ruleset.triage_mode ??
        config.triage_mode ??
        settings.defaultTriageMode ??
        "skip_flags";

      this.log(`Evaluating ${rulesetId} on ${file.path} with model ${model}`);
      const response = await client.evaluate(bodyOnly, questions, model, {
        signal: options?.signal,
        onRetry: options?.onRetry,
      });

      const plan = evaluateRulesetResponse({
        rulesetId,
        ruleset,
        frontmatter,
        response,
        tagKeyMap,
        bodyHash: ruleset.track_body_hash === false ? undefined : bodyHash,
        ruleHash: ruleHashes.get(rulesetId),
        fieldsFilter,
        existingMode,
        defaultTriageMode: resolvedTriageMode,
      });

      plans.push(plan);
    }

    return {
      file,
      plans,
      matchedRulesets,
      upToDateRulesets,
      filteredRulesets,
      existingMode,
      defaultTriageMode: plans[0]?.defaultTriageMode ?? fallbackTriageMode,
      fieldsFilter,
      frontmatterSnapshot: { ...frontmatter },
    };
  }

  async applyPlans(file: TFile, plans: EvaluationPlan[]): Promise<void> {
    for (const plan of plans) {
      await applyEvaluationPlan(this.app, file, plan);
    }
  }

  async runIncrementalCatchUp(options?: {
    force?: boolean;
    signal?: AbortSignal;
    onProgress?: (done: number, total: number, file: TFile) => void;
    onRetry?: (event: BulkRetryEvent) => void;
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
      skippedFiltered: 0,
      cancelled: false,
      errors: [],
    };
    let consecutiveTransientFailures = 0;

    for (let i = 0; i < matchedFiles.length; i += 1) {
      if (options?.signal?.aborted) {
        summary.cancelled = true;
        break;
      }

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
          signal: options?.signal,
          onRetry: options?.onRetry
            ? (info) => options.onRetry?.({ ...info, path: file.path })
            : undefined,
        });
        if (result.skippedReason === "decisions_skip") {
          summary.skippedOptOut += 1;
          continue;
        }
        if (result.skippedReason === "filtered_out") {
          summary.skippedFiltered += 1;
          continue;
        }
        if (result.skippedReason === "up_to_date" || result.plans.length === 0) {
          summary.skippedUpToDate += 1;
          continue;
        }
        consecutiveTransientFailures = 0;
        await this.applyPlans(file, applyDefaultTriageModes(result.plans));
        summary.processed += 1;
      } catch (err) {
        if (err instanceof DecisionsAbortError || options?.signal?.aborted) {
          summary.cancelled = true;
          break;
        }
        const message = err instanceof Error ? err.message : String(err);
        summary.errors.push({ path: file.path, message });
        const stopCheck = classifyBulkStopError(err, consecutiveTransientFailures);
        consecutiveTransientFailures = stopCheck.nextConsecutiveTransientFailures;
        if (stopCheck.stoppedReason) {
          summary.stoppedReason = stopCheck.stoppedReason;
          break;
        }
      }
    }

    return summary;
  }

  countMatchingFiles(config: DecisionsConfig, rulesetId?: string): number {
    return this.getRulesetPreflight(config, rulesetId).totalGlobMatched;
  }

  /**
   * Synchronous, zero-disk-read preflight funnel using metadataCache only.
   * Counts glob matches, filter exclusions, decisions_skip opt-outs, and eligible files.
   */
  getRulesetPreflight(
    config: DecisionsConfig,
    rulesetId?: string,
    maxSamples = 25,
    timeRange?: BulkTimeRange,
    options?: RulesetPreflightOptions
  ): RulesetPreflightStats {
    const rulesetPath = this.getSettings().rulesetPath;
    const cachedRuleHashes = this.getCachedRuleHashes(config);
    const includeRuleChanged = options?.includeRuleChanged !== false;
    const includeMissingFields = options?.includeMissingFields === true;
    const force = options?.force === true;
    const fieldsSet = resolveFieldsFilterSet(options?.onlyField, options?.fieldsFilter);
    const fieldsFilter = fieldsSet ? Array.from(fieldsSet) : undefined;
    const forceOrField = force || fieldsFilter !== undefined;

    const scopedRulesetEntries: Array<[string, RulesetConfig]> = rulesetId
      ? config.rulesets[rulesetId]
        ? [[rulesetId, config.rulesets[rulesetId]]]
        : []
      : Object.entries(config.rulesets);
    const hasBodyHashTracking = scopedRulesetEntries.some(
      ([, ruleset]) => ruleset.track_body_hash !== false
    );

    const depInfoByRuleset = new Map(
      scopedRulesetEntries.map(([id]) => [id, resolveRulesetDependencies(config, id)])
    );
    const targetDepInfo = rulesetId ? depInfoByRuleset.get(rulesetId) : undefined;
    const prerequisiteStageOrder =
      targetDepInfo && targetDepInfo.stageOrder.length > 1
        ? targetDepInfo.stageOrder
        : [];

    const stats: RulesetPreflightStats = {
      totalGlobMatched: 0,
      filteredOut: 0,
      optOut: 0,
      outsideTimeRange: 0,
      unseen: 0,
      ruleChanged: 0,
      missingFields: 0,
      upToDate: 0,
      pending: 0,
      hasBodyHashTracking,
      eligible: 0,
      samplePaths: [],
      sampleItems: [],
      blockedByPrerequisites: [],
      prerequisiteStageOrder,
      exclusionReasons: [],
    };

    const prereqBlockMap = new Map<
      string,
      { noteCount: number; paths: string[]; fields: Set<string> }
    >();
    const missingManualMap = new Map<string, number>();
    const valueMismatchMap = new Map<string, number>();
    const excludeWhereMap = new Map<string, number>();
    const excludedPathMap = new Map<string, number>();

    for (const file of this.app.vault.getMarkdownFiles()) {
      let matched = this.matchRulesetsForPath(file.path, config);
      if (rulesetId) {
        matched = matched.filter(([id]) => id === rulesetId);
      }
      if (matched.length === 0) {
        continue;
      }

      stats.totalGlobMatched += 1;
      const overrideFm = options?.frontmatterOverrides?.get(file.path);
      const cachedFm = this.app.metadataCache.getFileCache(file)?.frontmatter;
      const frontmatter = overrideFm
        ? { ...(cachedFm ?? {}), ...overrideFm }
        : cachedFm;
      if (isNoteSkipped(frontmatter)) {
        stats.optOut += 1;
        continue;
      }

      const eligibleMatched: Array<[string, RulesetConfig]> = [];
      const failedDetails: Array<{
        id: string;
        failures: ReturnType<typeof evaluateRulesetEligibilityDetailed>["failures"];
      }> = [];

      for (const [id, ruleset] of matched) {
        const res = evaluateRulesetEligibilityDetailed({
          filePath: file.path,
          frontmatter,
          ruleset,
          globalConfig: config,
          ignoredPath: rulesetPath,
          fileMtime: file.stat.mtime,
        });
        if (res.eligible) {
          eligibleMatched.push([id, ruleset]);
        } else {
          failedDetails.push({ id, failures: res.failures });
        }
      }

      if (eligibleMatched.length === 0) {
        stats.filteredOut += 1;
        const notePrereqProducers = new Map<string, Set<string>>();
        const noteMissingManual = new Set<string>();
        const noteValueMismatches = new Set<string>();
        const noteExcludeWhere = new Set<string>();
        const noteExcludedPath = new Set<string>();
        let hasHardDisqualifier = false;

        for (const { id, failures } of failedDetails) {
          const depInfo = depInfoByRuleset.get(id);
          for (const failure of failures) {
            if (failure.kind === "excluded_path") {
              hasHardDisqualifier = true;
              noteExcludedPath.add(failure.label);
            } else if (failure.kind === "exclude_where") {
              hasHardDisqualifier = true;
              noteExcludeWhere.add(failure.label);
            } else if (failure.kind === "value_mismatch") {
              hasHardDisqualifier = true;
              noteValueMismatches.add(failure.label);
            } else if (failure.kind === "missing_field" && failure.field) {
              const producers = depInfo?.fieldProducers[failure.field];
              if (producers && producers.length > 0) {
                for (const producerId of producers) {
                  const set = notePrereqProducers.get(producerId) ?? new Set<string>();
                  set.add(failure.field);
                  notePrereqProducers.set(producerId, set);
                }
              } else {
                noteMissingManual.add(failure.field);
              }
            }
          }
        }

        if (!hasHardDisqualifier) {
          for (const [producerId, fields] of notePrereqProducers.entries()) {
            const entry = prereqBlockMap.get(producerId) ?? {
              noteCount: 0,
              paths: [],
              fields: new Set<string>(),
            };
            entry.noteCount += 1;
            entry.paths.push(file.path);
            for (const f of fields) {
              entry.fields.add(f);
            }
            prereqBlockMap.set(producerId, entry);
          }
        }
        for (const field of noteMissingManual) {
          missingManualMap.set(field, (missingManualMap.get(field) ?? 0) + 1);
        }
        for (const label of noteValueMismatches) {
          valueMismatchMap.set(label, (valueMismatchMap.get(label) ?? 0) + 1);
        }
        for (const label of noteExcludeWhere) {
          excludeWhereMap.set(label, (excludeWhereMap.get(label) ?? 0) + 1);
        }
        for (const label of noteExcludedPath) {
          excludedPathMap.set(label, (excludedPathMap.get(label) ?? 0) + 1);
        }
        continue;
      }

      if (
        timeRange &&
        timeRange.preset !== "all" &&
        !matchesBulkTimeRange({
          filePath: file.path,
          frontmatter,
          fileMtime: file.stat.mtime,
          range: timeRange,
          dateFields: config.date_fields,
        })
      ) {
        stats.outsideTimeRange += 1;
        continue;
      }

      let isUnseen = false;
      let isRuleChanged = false;
      const missingFieldSet = new Set<string>();

      for (const [id, ruleset] of eligibleMatched) {
        const stampState = classifyStampState(frontmatter, id, ruleset.version, {
          ruleHash: cachedRuleHashes?.get(id),
        });
        if (stampState === "unseen") {
          isUnseen = true;
        } else if (stampState === "rule_changed") {
          isRuleChanged = true;
        } else {
          for (const fieldName of getMissingFieldsForRuleset(
            frontmatter,
            ruleset,
            fieldsFilter
          )) {
            missingFieldSet.add(fieldName);
          }
        }
      }

      const missingFieldNames = Array.from(missingFieldSet);
      let isPending = false;
      let sampleReason: PreflightSampleReason | undefined;

      if (isUnseen) {
        stats.unseen += 1;
        isPending = true;
        sampleReason = "new";
      } else if (isRuleChanged) {
        stats.ruleChanged += 1;
        if (forceOrField || includeRuleChanged) {
          isPending = true;
          sampleReason = "rule_changed";
        }
      } else {
        stats.upToDate += 1;
        if (missingFieldNames.length > 0) {
          stats.missingFields += 1;
          if (forceOrField || includeMissingFields) {
            isPending = true;
            sampleReason = "missing_fields";
          }
        } else if (forceOrField) {
          isPending = true;
          sampleReason = "recheck";
        }
      }

      stats.eligible += 1;
      if (isPending) {
        stats.pending += 1;
        if (sampleReason && stats.sampleItems.length < maxSamples) {
          const item: PreflightSampleItem = {
            path: file.path,
            reason: sampleReason,
            ...(sampleReason === "missing_fields"
              ? { missingFields: missingFieldNames }
              : {}),
          };
          stats.sampleItems.push(item);
          stats.samplePaths.push(file.path);
        }
      }
    }

    // Build prerequisite blocker summaries and exclusion reason breakdown
    for (const [producerId, entry] of prereqBlockMap.entries()) {
      const fields = Array.from(entry.fields);
      const upstreamPendingCount = options?.skipUpstreamLookup
        ? 0
        : this.getRulesetPreflight(config, producerId, 0, timeRange, {
            includeRuleChanged: true,
            skipUpstreamLookup: true,
          }).pending;
      stats.blockedByPrerequisites.push({
        rulesetId: producerId,
        blockedNoteCount: entry.noteCount,
        blockedPaths: entry.paths,
        missingFields: fields,
        upstreamPendingCount,
      });
      stats.exclusionReasons.push({
        label: `missing ${fields.join(", ")} (from ${producerId})`,
        noteCount: entry.noteCount,
        kind: "missing_prerequisite",
        producerRulesetId: producerId,
        fields,
      });
    }
    stats.blockedByPrerequisites.sort(
      (a, b) => b.blockedNoteCount - a.blockedNoteCount
    );

    for (const [field, noteCount] of missingManualMap.entries()) {
      stats.exclusionReasons.push({
        label: `missing ${field}`,
        noteCount,
        kind: "missing_field",
        fields: [field],
      });
    }
    for (const [label, noteCount] of valueMismatchMap.entries()) {
      stats.exclusionReasons.push({
        label,
        noteCount,
        kind: "value_mismatch",
      });
    }
    for (const [label, noteCount] of excludeWhereMap.entries()) {
      stats.exclusionReasons.push({
        label,
        noteCount,
        kind: "exclude_where",
      });
    }
    for (const [label, noteCount] of excludedPathMap.entries()) {
      stats.exclusionReasons.push({
        label,
        noteCount,
        kind: "excluded_path",
      });
    }
    stats.exclusionReasons.sort((a, b) => b.noteCount - a.noteCount);

    return stats;
  }

  /**
   * Synchronous, zero-disk-read status for each ruleset against `file`.
   * Set `includeCounts: true` when rendering the popover/modal to also attach
   * fast vault-wide eligible counts.
   */
  getActiveFileRulesetStatuses(
    file: TFile | null,
    config: DecisionsConfig,
    options?: {
      includeCounts?: boolean;
      bodyHash?: string;
      ruleHashes?: ReadonlyMap<string, string>;
    }
  ): ActiveRulesetStatus[] {
    const rulesetPath = this.getSettings().rulesetPath;
    const frontmatter = file
      ? this.app.metadataCache.getFileCache(file)?.frontmatter
      : undefined;
    const optedOut = file ? isNoteSkipped(frontmatter) : false;
    const ruleHashes = options?.ruleHashes ?? this.getCachedRuleHashes(config);

    const statuses: ActiveRulesetStatus[] = [];
    for (const [rulesetId, ruleset] of Object.entries(config.rulesets)) {
      let activeState: ActiveRulesetState = "no_file";
      let activeDetail: string | undefined;

      if (file) {
        if (!matchGlob(ruleset.glob, file.path)) {
          activeState = "no_match";
        } else if (file.path === rulesetPath) {
          activeState = "filtered_out";
          activeDetail = `is configured ruleset file "${rulesetPath}"`;
        } else {
          const eligibility = evaluateRulesetEligibility({
            filePath: file.path,
            frontmatter,
            ruleset,
            globalConfig: config,
            ignoredPath: rulesetPath,
            fileMtime: file.stat.mtime,
          });
          if (!eligibility.eligible) {
            activeState = "filtered_out";
            activeDetail = eligibility.detail;
          } else if (optedOut) {
            activeState = "opt_out";
            activeDetail = "note has decisions_skip: true";
          } else {
            const trackBody = ruleset.track_body_hash !== false;
            const effectiveBodyHash = trackBody ? options?.bodyHash : undefined;
            const stampState = classifyStampState(frontmatter, rulesetId, ruleset.version, {
              ruleHash: ruleHashes?.get(rulesetId),
              bodyHash: effectiveBodyHash,
            });
            if (stampState === "unseen") {
              activeState = "new";
            } else if (stampState === "rule_changed") {
              activeState = "rule_changed";
            } else if (stampState === "note_changed") {
              activeState = "note_changed";
            } else if (!trackBody || options?.bodyHash !== undefined) {
              activeState = "up_to_date";
            } else {
              activeState = "new";
            }
          }
        }
      }

      const preflight = options?.includeCounts
        ? this.getRulesetPreflight(config, rulesetId, 0)
        : undefined;

      statuses.push({
        rulesetId,
        ...(ruleset.description ? { description: ruleset.description } : {}),
        version: ruleset.version,
        glob: ruleset.glob,
        activeState,
        activeDetail,
        totalGlobMatched: preflight?.totalGlobMatched,
        eligibleCount: preflight?.eligible,
        pendingCount: preflight?.pending,
        blockedByPrerequisites: preflight?.blockedByPrerequisites,
      });
    }

    return statuses;
  }

  async getActiveFileRulesetStatusesAsync(
    file: TFile | null,
    config: DecisionsConfig,
    options?: { includeCounts?: boolean }
  ): Promise<ActiveRulesetStatus[]> {
    const ruleHashes = await this.getRuleHashes(config);
    let bodyHash: string | undefined;
    if (file) {
      try {
        const content = await this.app.vault.cachedRead(file);
        bodyHash = await hashBody(content);
      } catch {
        bodyHash = undefined;
      }
    }
    return this.getActiveFileRulesetStatuses(file, config, {
      ...options,
      bodyHash,
      ruleHashes,
    });
  }

  async runBulkDryRun(options?: {
    rulesetId?: string;
    onlyField?: string;
    fieldsFilter?: string[];
    existingMode?: ExistingValueMode;
    triageMode?: TriageMode;
    timeRange?: BulkTimeRange;
    extraWhere?: FilterClause;
    whereMode?: WhereFilterMode;
    respectOptOut?: boolean;
    limit?: number;
    randomize?: boolean;
    rng?: () => number;
    includeRuleChanged?: boolean;
    includeMissingFields?: boolean;
    force?: boolean;
    onlyPaths?: ReadonlySet<string>;
    config?: DecisionsConfig;
    concurrency?: number;
    signal?: AbortSignal;
    onProgress?: (progress: BulkDryRunProgress) => void;
    onRetry?: (event: BulkRetryEvent) => void;
  }): Promise<BulkDryRunResult> {
    const existingMode: ExistingValueMode = options?.existingMode ?? "respect_rules";
    const fieldsSet = resolveFieldsFilterSet(options?.onlyField, options?.fieldsFilter);
    const fieldsFilter = fieldsSet ? Array.from(fieldsSet) : undefined;

    let config = options?.config;
    if (!config) {
      const loaded = await this.loadConfig();
      if (!loaded.config) {
        throw new Error(loaded.errors.join("\n"));
      }
      config = loaded.config;
    }

    const settings = this.getSettings();
    const cooldownMs = Math.max(0, settings.cooldownSeconds) * 1000;
    const now = Date.now();
    const cap =
      options?.limit !== undefined && options.limit > 0 ? options.limit : null;

    const matchedFiles = this.app.vault.getMarkdownFiles().filter((file) => {
      if (options?.onlyPaths && !options.onlyPaths.has(file.path)) {
        return false;
      }
      const matched = this.matchRulesetsForPath(file.path, config);
      if (options?.rulesetId) {
        return matched.some(([id]) => id === options.rulesetId);
      }
      return matched.length > 0;
    });

    if (options?.randomize) {
      const rand = options.rng ?? Math.random;
      for (let i = matchedFiles.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rand() * (i + 1));
        [matchedFiles[i], matchedFiles[j]] = [matchedFiles[j], matchedFiles[i]];
      }
    } else if (options?.timeRange && options.timeRange.preset !== "all") {
      const range = options.timeRange;
      matchedFiles.sort((a, b) => {
        const fmA = this.app.metadataCache.getFileCache(a)?.frontmatter;
        const fmB = this.app.metadataCache.getFileCache(b)?.frontmatter;
        const dateA =
          resolveNoteDateUtc({
            filePath: a.path,
            frontmatter: fmA,
            fileMtime: a.stat.mtime,
            source: range.source,
            frontmatterField: range.frontmatterField,
            dateFields: config.date_fields,
          }) ?? a.stat.mtime;
        const dateB =
          resolveNoteDateUtc({
            filePath: b.path,
            frontmatter: fmB,
            fileMtime: b.stat.mtime,
            source: range.source,
            frontmatterField: range.frontmatterField,
            dateFields: config.date_fields,
          }) ?? b.stat.mtime;
        return dateB - dateA;
      });
    }

    const defaultTriageMode: TriageMode =
      options?.triageMode ??
      (options?.rulesetId ? config.rulesets[options.rulesetId]?.triage_mode : undefined) ??
      config.triage_mode ??
      settings.defaultTriageMode ??
      "skip_flags";

    const ruleHashes = await this.getRuleHashes(config);
    const includeRuleChanged = options?.includeRuleChanged !== false;
    const includeMissingFields = options?.includeMissingFields === true;

    const result: BulkDryRunResult = {
      items: [],
      existingMode,
      defaultTriageMode,
      fieldsFilter,
      totalMatchedVaultFiles: matchedFiles.length,
      remainingAfterCap: 0,
      skippedUpToDate: 0,
      skippedRuleChanged: 0,
      skippedCooldown: 0,
      skippedOptOut: 0,
      skippedFiltered: 0,
      cancelled: false,
      errors: [],
    };
    let consecutiveTransientFailures = 0;
    const pendingEntries: Array<{
      file: TFile;
      frontmatterSnapshot: Record<string, unknown>;
      estimatedTokens: number;
    }> = [];
    const questionCharCache = new Map<string, number>();
    const getQuestionChars = (id: string, ruleset: RulesetConfig): number => {
      let cached = questionCharCache.get(id);
      if (cached === undefined) {
        const { questions } = buildQuestionsForRuleset(ruleset, { fieldsFilter });
        cached = JSON.stringify(questions).length;
        questionCharCache.set(id, cached);
      }
      return cached;
    };
    const rulesetPath = settings.rulesetPath;

    // Stage 1: local pre-filter so we know the exact pending count & preserve order
    for (let i = 0; i < matchedFiles.length; i += 1) {
      if (options?.signal?.aborted) {
        result.cancelled = true;
        break;
      }

      const file = matchedFiles[i];
      if (i === 0 || (i + 1) % 25 === 0 || i + 1 === matchedFiles.length) {
        options?.onProgress?.({
          scanned: i + 1,
          totalCandidates: matchedFiles.length,
          evaluated: 0,
          cap,
          currentPath: file.path,
        });
      }

      if (!options?.force && cooldownMs > 0 && now - file.stat.mtime < cooldownMs) {
        result.skippedCooldown += 1;
        continue;
      }

      let matched = this.matchRulesetsForPath(file.path, config);
      if (options?.rulesetId) {
        matched = matched.filter(([id]) => id === options.rulesetId);
      }
      if (matched.length === 0) {
        continue;
      }

      const frontmatterSnapshot: Record<string, unknown> = {
        ...(this.app.metadataCache.getFileCache(file)?.frontmatter ?? {}),
      };

      if ((options?.respectOptOut || !options?.force) && isNoteSkipped(frontmatterSnapshot)) {
        result.skippedOptOut += 1;
        continue;
      }

      const eligibleMatched = matched.filter(([, ruleset]) =>
        evaluateRulesetEligibility({
          filePath: file.path,
          frontmatter: frontmatterSnapshot,
          ruleset,
          globalConfig: config,
          ignoredPath: rulesetPath,
          fileMtime: file.stat.mtime,
          extraWhere: options?.extraWhere,
          whereMode: options?.whereMode,
        }).eligible
      );
      if (eligibleMatched.length === 0) {
        result.skippedFiltered += 1;
        continue;
      }

      if (
        options?.timeRange &&
        options.timeRange.preset !== "all" &&
        !matchesBulkTimeRange({
          filePath: file.path,
          frontmatter: frontmatterSnapshot,
          fileMtime: file.stat.mtime,
          range: options.timeRange,
          dateFields: config.date_fields,
        })
      ) {
        result.skippedFiltered += 1;
        continue;
      }

      const content = await this.app.vault.cachedRead(file);
      const bodyHash = await hashBody(content);
      let sawRuleChanged = false;
      const hasPending = eligibleMatched.some(([id, ruleset]) => {
        if (options?.force || fieldsFilter) return true;
        const hashForStamp = ruleset.track_body_hash === false ? undefined : bodyHash;
        const stampState = classifyStampState(frontmatterSnapshot, id, ruleset.version, {
          ruleHash: ruleHashes.get(id),
          bodyHash: hashForStamp,
        });
        if (stampState === "rule_changed") {
          sawRuleChanged = true;
          return includeRuleChanged;
        }
        if (stampState === "up_to_date") {
          return (
            includeMissingFields &&
            getMissingFieldsForRuleset(frontmatterSnapshot, ruleset).length > 0
          );
        }
        return stampState === "unseen" || stampState === "note_changed";
      });

      if (!hasPending) {
        if (sawRuleChanged && !includeRuleChanged) {
          result.skippedRuleChanged += 1;
        } else {
          result.skippedUpToDate += 1;
        }
        continue;
      }

      if (cap !== null && pendingEntries.length >= cap) {
        result.remainingAfterCap += 1;
        continue;
      }

      const bodyChars = stripFrontmatter(content).length;
      const questionChars = eligibleMatched.reduce(
        (sum, [id, ruleset]) => sum + getQuestionChars(id, ruleset),
        0
      );
      const estimatedTokens = Math.max(1, Math.ceil((bodyChars + questionChars) / 4));
      pendingEntries.push({ file, frontmatterSnapshot, estimatedTokens });
    }

    if (result.cancelled || pendingEntries.length === 0) {
      return result;
    }

    // Stage 2: bounded adaptive API evaluation preserving deterministic order
    const execConfig = resolveBulkExecutionConfig(pendingEntries.length, settings);
    const maxConcurrency =
      options?.concurrency !== undefined && options.concurrency >= 1
        ? Math.floor(options.concurrency)
        : execConfig.maxConcurrency;

    let evaluatedCount = 0;
    let lastPath = pendingEntries[0].file.path;
    let currentPacingWaitMs = 0;

    const emitStage2Progress = (currentPath: string, activeConcurrency: number) => {
      lastPath = currentPath;
      options?.onProgress?.({
        scanned: matchedFiles.length,
        totalCandidates: matchedFiles.length,
        evaluated: evaluatedCount,
        cap,
        currentPath,
        activeConcurrency,
        ...(currentPacingWaitMs > 0
          ? {
              pacingWaitMs: currentPacingWaitMs,
              pacingTierLabel: execConfig.pacing?.label,
            }
          : {}),
      });
    };

    const pool = new AdaptiveConcurrencyPool({
      maxConcurrency,
      signal: options?.signal,
      now: this.poolOptions?.now,
      sleep: this.poolOptions?.sleep,
      rateBudget: execConfig.pacing
        ? {
            maxRequestsPerMinute: execConfig.pacing.maxRequestsPerMinute,
            maxTokensPerMinute: execConfig.pacing.maxTokensPerMinute,
          }
        : undefined,
      onPacingChange: (info) => {
        currentPacingWaitMs = info?.waiting ? info.waitMs : 0;
        emitStage2Progress(lastPath, pool.activeLimit);
      },
      onConcurrencyChange: (activeLimit) => {
        emitStage2Progress(lastPath, activeLimit);
      },
    });

    emitStage2Progress(pendingEntries[0].file.path, pool.activeLimit);

    const ordered = await pool.run(
      pendingEntries,
      async (entry, _index, signal) => {
      try {
        const evalResult = await this.evaluateFile(entry.file, {
          force: options?.force,
          extraWhere: options?.extraWhere,
          whereMode: options?.whereMode,
          respectOptOut: options?.respectOptOut,
          includeRuleChanged,
          includeMissingFields,
          fieldsFilter,
          existingMode,
          rulesetId: options?.rulesetId,
          config,
          signal,
          onRetry: (info) => {
            if (info.reason === "rate_limit") {
              pool.notifyRateLimit(info.delayMs);
            }
            options?.onRetry?.({ ...info, path: entry.file.path });
          },
        });

        if (evalResult.plans.length === 0) {
          pool.notifySuccess();
          result.skippedUpToDate += 1;
          emitStage2Progress(entry.file.path, pool.activeLimit);
          return undefined;
        }

        consecutiveTransientFailures = 0;
        pool.notifySuccess();

        let fieldUpdateCount = 0;
        let tagAddCount = 0;
        let proposedOverwriteCount = 0;
        let hasTriageOrRisk = false;
        let hasWouldChange = false;
        let hasAboveThreshold = false;
        let hasChanges = false;

        for (const plan of evalResult.plans) {
          fieldUpdateCount += Object.keys(plan.fieldPatches).length;
          tagAddCount += plan.tagsToAdd.length;
          proposedOverwriteCount += Object.keys(plan.proposedOverwrites).length;
          if (plan.tagsToAdd.length > 0) {
            hasWouldChange = true;
          }
          if (
            plan.triageSuggestions.length > 0 ||
            plan.fieldEvaluations.some(
              (ev) => ev.status === "triage"
            )
          ) {
            hasTriageOrRisk = true;
          }
          for (const ev of plan.fieldEvaluations) {
            if (ev.wouldChange) hasWouldChange = true;
            if (ev.meetsThreshold && ev.status !== "triage" && ev.status !== "missing_answer") {
              hasAboveThreshold = true;
            }
          }
          if (
            Object.keys(plan.fieldPatches).length > 0 ||
            plan.tagsToAdd.length > 0 ||
            plan.triageSuggestions.length > 0 ||
            plan.nextDecisionsState !== undefined
          ) {
            hasChanges = true;
          }
        }

        const item: DryRunFileItem = {
          file: entry.file,
          path: entry.file.path,
          mtimeAtDryRun: entry.file.stat.mtime,
          frontmatterSnapshot: entry.frontmatterSnapshot,
          plans: evalResult.plans,
          fieldUpdateCount,
          tagAddCount,
          proposedOverwriteCount,
          hasTriageOrRisk,
          hasWouldChange,
          hasAboveThreshold,
          hasChanges,
        };

        evaluatedCount += 1;
        emitStage2Progress(entry.file.path, pool.activeLimit);
        return item;
      } catch (err) {
        if (err instanceof DecisionsAbortError || options?.signal?.aborted || pool.signal.aborted) {
          if (options?.signal?.aborted) {
            result.cancelled = true;
          }
          return undefined;
        }
        const message = err instanceof Error ? err.message : String(err);
        result.errors.push({ path: entry.file.path, message });
        const stopCheck = classifyBulkStopError(err, consecutiveTransientFailures);
        consecutiveTransientFailures = stopCheck.nextConsecutiveTransientFailures;
        if (stopCheck.stoppedReason && !result.stoppedReason) {
          result.stoppedReason = stopCheck.stoppedReason;
          pool.abortRun();
        }
        return undefined;
      }
    }, { estimateTokens: (entry) => entry.estimatedTokens });

    for (const item of ordered) {
      if (item !== undefined) {
        result.items.push(item);
      }
    }

    if (options?.signal?.aborted && !result.stoppedReason) {
      result.cancelled = true;
    }

    return result;
  }

  async applyApprovedItems(
    items: DryRunFileItem[],
    onProgress?: (done: number, total: number, path: string) => void
  ): Promise<BulkApplySummary> {
    const summary: BulkApplySummary = {
      applied: 0,
      skippedStale: [],
      errors: [],
    };

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      onProgress?.(i + 1, items.length, item.path);

      try {
        const live = this.app.vault.getAbstractFileByPath(item.path);
        if (!(live instanceof TFile)) {
          summary.skippedStale.push(item.path);
          continue;
        }
        if (live.stat.mtime !== item.mtimeAtDryRun) {
          summary.skippedStale.push(item.path);
          continue;
        }
        await this.applyPlans(live, item.plans);
        summary.applied += 1;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        summary.errors.push({ path: item.path, message });
      }
    }

    return summary;
  }

  async runBulkApply(options?: {
    rulesetId?: string;
    onlyField?: string;
    fieldsFilter?: string[];
    existingMode?: ExistingValueMode;
    triageMode?: TriageMode;
    timeRange?: BulkTimeRange;
    extraWhere?: FilterClause;
    whereMode?: WhereFilterMode;
    respectOptOut?: boolean;
    includeRuleChanged?: boolean;
    includeMissingFields?: boolean;
    limit?: number;
    force?: boolean;
    config?: DecisionsConfig;
    concurrency?: number;
    signal?: AbortSignal;
    onProgress?: (progress: BulkApplyRunProgress) => void;
    onRetry?: (event: BulkRetryEvent) => void;
    excludePaths?: ReadonlySet<string>;
    /** Optional allowlist of vault paths to evaluate (used to scope Stage 1 backfill to notes waiting on downstream). */
    onlyPaths?: ReadonlySet<string>;
    thresholdOverrides?: ReadonlyMap<string, number>;
    fieldThresholdOverrides?: ReadonlyMap<string, number>;
    rulesetTriageModeOverrides?: ReadonlyMap<string, TriageMode>;
    fieldTriageModeOverrides?: ReadonlyMap<string, TriageMode | null>;
    /** Optional in-memory frontmatter overrides (used by chained multi-stage runs before metadataCache refreshes). */
    frontmatterOverrides?: ReadonlyMap<string, Record<string, unknown>>;
    /** Optional set of paths whose cooldown check should be bypassed (e.g. written by an earlier stage in the same chained run). */
    bypassCooldownPaths?: ReadonlySet<string>;
    /** Optional callback fired after each file's plans are applied. */
    onFileApplied?: (
      file: TFile,
      plans: EvaluationPlan[],
      frontmatterBefore: Record<string, unknown>
    ) => void;
  }): Promise<BulkApplyRunSummary> {
    const requestedExistingMode: ExistingValueMode =
      options?.existingMode ?? "respect_rules";
    const effectiveExistingMode: ExistingValueMode =
      requestedExistingMode === "review_overwrites"
        ? "respect_rules"
        : requestedExistingMode;
    const fieldsSet = resolveFieldsFilterSet(options?.onlyField, options?.fieldsFilter);
    const fieldsFilter = fieldsSet ? Array.from(fieldsSet) : undefined;

    let config = options?.config;
    if (!config) {
      const loaded = await this.loadConfig();
      if (!loaded.config) {
        throw new Error(loaded.errors.join("\n"));
      }
      config = loaded.config;
    }

    const settings = this.getSettings();
    const cooldownMs = Math.max(0, settings.cooldownSeconds) * 1000;
    const now = Date.now();
    const cap =
      options?.limit !== undefined && options.limit > 0 ? options.limit : null;

    const matchedFiles = this.app.vault.getMarkdownFiles().filter((file) => {
      if (options?.onlyPaths && !options.onlyPaths.has(file.path)) {
        return false;
      }
      const matched = this.matchRulesetsForPath(file.path, config);
      if (options?.rulesetId) {
        return matched.some(([id]) => id === options.rulesetId);
      }
      return matched.length > 0;
    });

    if (options?.timeRange && options.timeRange.preset !== "all") {
      const range = options.timeRange;
      matchedFiles.sort((a, b) => {
        const fmA = this.app.metadataCache.getFileCache(a)?.frontmatter;
        const fmB = this.app.metadataCache.getFileCache(b)?.frontmatter;
        const dateA =
          resolveNoteDateUtc({
            filePath: a.path,
            frontmatter: fmA,
            fileMtime: a.stat.mtime,
            source: range.source,
            frontmatterField: range.frontmatterField,
            dateFields: config.date_fields,
          }) ?? a.stat.mtime;
        const dateB =
          resolveNoteDateUtc({
            filePath: b.path,
            frontmatter: fmB,
            fileMtime: b.stat.mtime,
            source: range.source,
            frontmatterField: range.frontmatterField,
            dateFields: config.date_fields,
          }) ?? b.stat.mtime;
        return dateB - dateA;
      });
    }

    const ruleHashes = await this.getRuleHashes(config);
    const includeRuleChanged = options?.includeRuleChanged !== false;
    const includeMissingFields = options?.includeMissingFields === true;

    const summary: BulkApplyRunSummary = {
      applied: 0,
      skippedUpToDate: 0,
      skippedRuleChanged: 0,
      skippedCooldown: 0,
      skippedOptOut: 0,
      skippedFiltered: 0,
      skippedExcluded: 0,
      cancelled: false,
      errors: [],
    };
    let consecutiveTransientFailures = 0;

    const hasThresholdOverrides =
      (options?.thresholdOverrides !== undefined &&
        options.thresholdOverrides.size > 0) ||
      (options?.fieldThresholdOverrides !== undefined &&
        options.fieldThresholdOverrides.size > 0);

    const rulesetPath = settings.rulesetPath;
    const totalSkipped = () =>
      summary.skippedUpToDate +
      summary.skippedRuleChanged +
      summary.skippedCooldown +
      summary.skippedOptOut +
      summary.skippedFiltered +
      summary.skippedExcluded;

    // Stage 1: local pre-filter so we know the exact pending count & respect cap cleanly
    const pendingEntries: Array<{ file: TFile; estimatedTokens: number }> = [];
    const questionCharCache = new Map<string, number>();
    const getQuestionChars = (id: string, ruleset: RulesetConfig): number => {
      let cached = questionCharCache.get(id);
      if (cached === undefined) {
        const { questions } = buildQuestionsForRuleset(ruleset, { fieldsFilter });
        cached = JSON.stringify(questions).length;
        questionCharCache.set(id, cached);
      }
      return cached;
    };
    for (let i = 0; i < matchedFiles.length; i += 1) {
      if (options?.signal?.aborted) {
        summary.cancelled = true;
        break;
      }
      if (cap !== null && pendingEntries.length >= cap) {
        break;
      }

      const file = matchedFiles[i];
      if (i === 0 || (i + 1) % 25 === 0 || i + 1 === matchedFiles.length) {
        options?.onProgress?.({
          scanned: i + 1,
          totalCandidates: matchedFiles.length,
          applied: 0,
          skipped: totalSkipped(),
          errors: 0,
          cap,
          currentPath: file.path,
        });
      }

      if (options?.signal?.aborted) {
        summary.cancelled = true;
        break;
      }

      if (options?.excludePaths?.has(file.path)) {
        summary.skippedExcluded += 1;
        continue;
      }

      if (
        !options?.force &&
        !options?.bypassCooldownPaths?.has(file.path) &&
        cooldownMs > 0 &&
        now - file.stat.mtime < cooldownMs
      ) {
        summary.skippedCooldown += 1;
        continue;
      }

      let matched = this.matchRulesetsForPath(file.path, config);
      if (options?.rulesetId) {
        matched = matched.filter(([id]) => id === options.rulesetId);
      }
      if (matched.length === 0) {
        continue;
      }

      const frontmatterSnapshot: Record<string, unknown> = {
        ...(this.app.metadataCache.getFileCache(file)?.frontmatter ?? {}),
        ...(options?.frontmatterOverrides?.get(file.path) ?? {}),
      };

      if ((options?.respectOptOut || !options?.force) && isNoteSkipped(frontmatterSnapshot)) {
        summary.skippedOptOut += 1;
        continue;
      }

      const eligibleMatched = matched.filter(([, ruleset]) =>
        evaluateRulesetEligibility({
          filePath: file.path,
          frontmatter: frontmatterSnapshot,
          ruleset,
          globalConfig: config,
          ignoredPath: rulesetPath,
          fileMtime: file.stat.mtime,
          extraWhere: options?.extraWhere,
          whereMode: options?.whereMode,
        }).eligible
      );
      if (eligibleMatched.length === 0) {
        summary.skippedFiltered += 1;
        continue;
      }

      if (
        options?.timeRange &&
        options.timeRange.preset !== "all" &&
        !matchesBulkTimeRange({
          filePath: file.path,
          frontmatter: frontmatterSnapshot,
          fileMtime: file.stat.mtime,
          range: options.timeRange,
          dateFields: config.date_fields,
        })
      ) {
        summary.skippedFiltered += 1;
        continue;
      }

      const content = await this.app.vault.cachedRead(file);
      const bodyHash = await hashBody(content);
      let sawRuleChanged = false;
      const hasPending = eligibleMatched.some(([id, ruleset]) => {
        if (options?.force || fieldsFilter) return true;
        const hashForStamp = ruleset.track_body_hash === false ? undefined : bodyHash;
        const stampState = classifyStampState(frontmatterSnapshot, id, ruleset.version, {
          ruleHash: ruleHashes.get(id),
          bodyHash: hashForStamp,
        });
        if (stampState === "rule_changed") {
          sawRuleChanged = true;
          return includeRuleChanged;
        }
        if (stampState === "up_to_date") {
          return (
            includeMissingFields &&
            getMissingFieldsForRuleset(frontmatterSnapshot, ruleset).length > 0
          );
        }
        return stampState === "unseen" || stampState === "note_changed";
      });

      if (!hasPending) {
        if (sawRuleChanged && !includeRuleChanged) {
          summary.skippedRuleChanged += 1;
        } else {
          summary.skippedUpToDate += 1;
        }
        continue;
      }

      const bodyChars = stripFrontmatter(content).length;
      const questionChars = eligibleMatched.reduce(
        (sum, [id, ruleset]) => sum + getQuestionChars(id, ruleset),
        0
      );
      const estimatedTokens = Math.max(1, Math.ceil((bodyChars + questionChars) / 4));
      pendingEntries.push({ file, estimatedTokens });
    }

    if (summary.cancelled || pendingEntries.length === 0) {
      if (summary.cancelled) {
        summary.remainingUnprocessed = pendingEntries.length;
      }
      return summary;
    }

    // Stage 2: parallel API evaluation + strictly serialized frontmatter writes
    const execConfig = resolveBulkExecutionConfig(pendingEntries.length, settings);
    const maxConcurrency =
      options?.concurrency !== undefined && options.concurrency >= 1
        ? Math.floor(options.concurrency)
        : execConfig.maxConcurrency;

    let lastPath = pendingEntries[0].file.path;
    let currentPacingWaitMs = 0;
    const emitStage2Progress = (currentPath: string, activeConcurrency: number) => {
      lastPath = currentPath;
      options?.onProgress?.({
        scanned: matchedFiles.length,
        totalCandidates: matchedFiles.length,
        applied: summary.applied,
        skipped: totalSkipped(),
        errors: summary.errors.length,
        cap,
        pendingCount: pendingEntries.length,
        currentPath,
        activeConcurrency,
        ...(currentPacingWaitMs > 0
          ? {
              pacingWaitMs: currentPacingWaitMs,
              pacingTierLabel: execConfig.pacing?.label,
            }
          : {}),
      });
    };

    const pool = new AdaptiveConcurrencyPool({
      maxConcurrency,
      signal: options?.signal,
      now: this.poolOptions?.now,
      sleep: this.poolOptions?.sleep,
      rateBudget: execConfig.pacing
        ? {
            maxRequestsPerMinute: execConfig.pacing.maxRequestsPerMinute,
            maxTokensPerMinute: execConfig.pacing.maxTokensPerMinute,
          }
        : undefined,
      onPacingChange: (info) => {
        currentPacingWaitMs = info?.waiting ? info.waitMs : 0;
        emitStage2Progress(lastPath, pool.activeLimit);
      },
      onConcurrencyChange: (activeLimit) => {
        emitStage2Progress(lastPath, activeLimit);
      },
    });

    emitStage2Progress(pendingEntries[0].file.path, pool.activeLimit);

    let writeChain: Promise<void> = Promise.resolve();

    await pool.run(
      pendingEntries,
      async (entry, _index, signal) => {
        const file = entry.file;
      try {
        const evalResult = await this.evaluateFile(file, {
          force: options?.force,
          extraWhere: options?.extraWhere,
          whereMode: options?.whereMode,
          respectOptOut: options?.respectOptOut,
          includeRuleChanged,
          includeMissingFields,
          fieldsFilter,
          existingMode: effectiveExistingMode,
          rulesetId: options?.rulesetId,
          config,
          frontmatterOverride: options?.frontmatterOverrides?.get(file.path),
          signal,
          onRetry: (info) => {
            if (info.reason === "rate_limit") {
              pool.notifyRateLimit(info.delayMs);
            }
            options?.onRetry?.({ ...info, path: file.path });
          },
        });

        if (evalResult.plans.length === 0) {
          pool.notifySuccess();
          summary.skippedUpToDate += 1;
          emitStage2Progress(file.path, pool.activeLimit);
          return;
        }

        consecutiveTransientFailures = 0;
        pool.notifySuccess();

        let plans = hasThresholdOverrides
          ? applyThresholdOverride(
              evalResult.plans,
              options?.thresholdOverrides ?? new Map(),
              effectiveExistingMode,
              options?.fieldThresholdOverrides
            )
          : evalResult.plans;

        const hasTriageOverrides =
          Boolean(options?.rulesetTriageModeOverrides?.size) ||
          Boolean(options?.fieldTriageModeOverrides?.size);
        plans = options?.triageMode || hasTriageOverrides
          ? applyTriageMode(
              plans,
              options?.triageMode ?? plans[0]?.defaultTriageMode ?? "write_flags",
              undefined,
              options?.fieldTriageModeOverrides,
              options?.rulesetTriageModeOverrides
            )
          : applyDefaultTriageModes(plans);

        if (options?.signal?.aborted) {
          summary.cancelled = true;
          return;
        }

        let writeError: unknown;
        const writeTask = writeChain.then(async () => {
          if (options?.signal?.aborted) {
            summary.cancelled = true;
            return;
          }
          try {
            await this.applyPlans(file, plans);
            summary.applied += 1;
            options?.onFileApplied?.(
              file,
              plans,
              evalResult.frontmatterSnapshot ?? {}
            );
            emitStage2Progress(file.path, pool.activeLimit);
          } catch (err) {
            writeError = err;
          }
        });
        writeChain = writeTask;
        await writeTask;

        if (writeError !== undefined) {
          throw writeError;
        }
      } catch (err) {
        if (err instanceof DecisionsAbortError || options?.signal?.aborted || pool.signal.aborted) {
          if (options?.signal?.aborted) {
            summary.cancelled = true;
          }
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        summary.errors.push({ path: file.path, message });
        const stopCheck = classifyBulkStopError(err, consecutiveTransientFailures);
        consecutiveTransientFailures = stopCheck.nextConsecutiveTransientFailures;
        if (stopCheck.stoppedReason && !summary.stoppedReason) {
          summary.stoppedReason = stopCheck.stoppedReason;
          pool.abortRun();
        }
      }
    }, { estimateTokens: (entry) => entry.estimatedTokens });

    await writeChain;

    if (options?.signal?.aborted && !summary.stoppedReason) {
      summary.cancelled = true;
    }

    if (summary.stoppedReason || summary.cancelled) {
      summary.remainingUnprocessed = Math.max(
        0,
        pendingEntries.length - summary.applied - summary.skippedUpToDate - summary.errors.length
      );
    }

    return summary;
  }

  /**
   * Executes multiple dependent rulesets sequentially in topological stage order
   * (e.g. `notes-sensitivity-audit` -> `notes-publish-gate`). Frontmatter writes
   * from earlier stages are propagated in-memory to subsequent stages so
   * `where:` preconditions immediately see newly populated fields without
   * waiting on async `metadataCache` refreshes or tripping file cooldowns.
   */
  async runChainedBulkApply(options: {
    stageOrder: string[];
    existingMode?: ExistingValueMode;
    triageMode?: TriageMode;
    timeRange?: BulkTimeRange;
    extraWhere?: FilterClause;
    whereMode?: WhereFilterMode;
    respectOptOut?: boolean;
    includeRuleChanged?: boolean;
    includeMissingFields?: boolean;
    limit?: number;
    force?: boolean;
    /** Optional path scope for upstream prerequisite stages so Stage 1 only processes notes waiting on downstream. */
    upstreamOnlyPaths?: ReadonlySet<string>;
    config?: DecisionsConfig;
    concurrency?: number;
    signal?: AbortSignal;
    onProgress?: (progress: ChainedBulkApplyProgress) => void;
    onRetry?: (event: BulkRetryEvent) => void;
  }): Promise<ChainedBulkApplyResult> {
    let config = options.config;
    if (!config) {
      const loaded = await this.loadConfig();
      if (!loaded.config) {
        throw new Error(loaded.errors.join("\n"));
      }
      config = loaded.config;
    }

    const result: ChainedBulkApplyResult = {
      stages: [],
      totalApplied: 0,
      cancelled: false,
      errors: [],
    };

    const frontmatterOverrides = new Map<string, Record<string, unknown>>();
    const bypassCooldownPaths = new Set<string>();
    const totalStages = options.stageOrder.length;

    for (let stageIndex = 0; stageIndex < totalStages; stageIndex += 1) {
      if (options.signal?.aborted) {
        result.cancelled = true;
        break;
      }

      const rulesetId = options.stageOrder[stageIndex];
      const isUpstreamStage = stageIndex < totalStages - 1;
      const stageSummary = await this.runBulkApply({
        rulesetId,
        existingMode: options.existingMode,
        triageMode: options.triageMode,
        timeRange: options.timeRange,
        extraWhere: options.extraWhere,
        whereMode: options.whereMode,
        respectOptOut: options.respectOptOut,
        includeRuleChanged: options.includeRuleChanged,
        includeMissingFields: options.includeMissingFields,
        limit: options.limit,
        force: options.force,
        onlyPaths: isUpstreamStage ? options.upstreamOnlyPaths : undefined,
        config,
        concurrency: options.concurrency,
        signal: options.signal,
        frontmatterOverrides,
        bypassCooldownPaths,
        onRetry: options.onRetry,
        onProgress: (stageProgress) => {
          options.onProgress?.({
            stageIndex,
            totalStages,
            rulesetId,
            stageProgress,
          });
        },
        onFileApplied: (file, plans, fmBefore) => {
          const merged: Record<string, unknown> = {
            ...fmBefore,
            ...(frontmatterOverrides.get(file.path) ?? {}),
          };
          for (const plan of plans) {
            for (const [key, value] of Object.entries(plan.fieldPatches)) {
              merged[key] = value;
            }
            if (plan.nextDecisionsState !== undefined) {
              merged.decisions_state = plan.nextDecisionsState;
            }
            if (plan.triageSuggestions.length > 0) {
              merged.needs_triage = true;
            }
          }
          frontmatterOverrides.set(file.path, merged);
          bypassCooldownPaths.add(file.path);
        },
      });

      result.stages.push({ rulesetId, summary: stageSummary });
      result.totalApplied += stageSummary.applied;
      for (const err of stageSummary.errors) {
        result.errors.push({ rulesetId, path: err.path, message: err.message });
      }
      if (stageSummary.cancelled) {
        result.cancelled = true;
        break;
      }
      if (stageSummary.stoppedReason) {
        result.stoppedReason = stageSummary.stoppedReason;
        break;
      }
    }

    return result;
  }

  async updateRulesetThreshold(
    rulesetId: string,
    newThreshold: number,
    field?: { name: string; key: "threshold" }
  ): Promise<{ saved: boolean; changed: boolean; error?: string }> {
    const { rulesetPath } = this.getSettings();
    const abstract = this.app.vault.getAbstractFileByPath(rulesetPath);
    if (!(abstract instanceof TFile)) {
      return {
        saved: false,
        changed: false,
        error: `Ruleset file not found at "${rulesetPath}".`,
      };
    }

    const content = await this.app.vault.read(abstract);
    const result = updateRulesetThresholdInDocument(
      content,
      rulesetId,
      newThreshold,
      abstract.path,
      field
    );
    if (result.errors.length > 0) {
      return {
        saved: false,
        changed: false,
        error: result.errors.join("; "),
      };
    }
    if (!result.changed) {
      return { saved: true, changed: false };
    }

    await this.app.vault.modify(abstract, result.updated);
    return { saved: true, changed: true };
  }

  async updateRulesetTriageMode(
    rulesetId: string,
    newMode: TriageMode | null,
    fieldName?: string
  ): Promise<{ saved: boolean; changed: boolean; error?: string }> {
    const { rulesetPath } = this.getSettings();
    const abstract = this.app.vault.getAbstractFileByPath(rulesetPath);
    if (!(abstract instanceof TFile)) {
      return {
        saved: false,
        changed: false,
        error: `Ruleset file not found at "${rulesetPath}".`,
      };
    }

    const content = await this.app.vault.read(abstract);
    const result = updateRulesetTriageModeInDocument(
      content,
      rulesetId,
      newMode,
      abstract.path,
      fieldName
    );
    if (result.errors.length > 0) {
      return {
        saved: false,
        changed: false,
        error: result.errors.join("; "),
      };
    }
    if (!result.changed) {
      return { saved: true, changed: false };
    }

    await this.app.vault.modify(abstract, result.updated);
    return { saved: true, changed: true };
  }
}
