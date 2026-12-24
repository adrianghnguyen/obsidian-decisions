import type { App } from "obsidian";
import { DEFAULT_DECISIONS_MODEL } from "../core/decisions-client";
import type { TriageMode } from "../core/types";

export type BulkSpeedPreset = "tier1" | "free" | "custom";
export type BulkPacingTier = "tier1" | "free" | "off";

export const BULK_PARALLEL_THRESHOLD = 10;
export const CUSTOM_CONCURRENCY_OPTIONS = [1, 2, 4, 8, 16, 24, 32, 48] as const;

export interface BulkPacingBudget {
  label: string;
  maxWorkers: number;
  maxRequestsPerMinute: number;
  maxTokensPerMinute: number;
}

export const BULK_PACING_BUDGETS: Record<"tier1" | "free", BulkPacingBudget> = {
  tier1: {
    label: "Tier 1",
    maxWorkers: 24,
    maxRequestsPerMinute: 3600,
    maxTokensPerMinute: 2_400_000,
  },
  free: {
    label: "Free",
    maxWorkers: 4,
    maxRequestsPerMinute: 160,
    maxTokensPerMinute: 40_000,
  },
};

export interface DecisionsPluginSettings {
  apiKeySecretId: string;
  rulesetPath: string;
  model: string;
  cooldownSeconds: number;
  requireBulkApproval: boolean;
  defaultBulkBatchLimit: number;
  defaultTriageMode: TriageMode;
  bulkSpeedPreset: BulkSpeedPreset;
  customBulkConcurrency: number;
  customBulkPacing: BulkPacingTier;
  debugMode: boolean;
}

export const DEFAULT_SETTINGS: DecisionsPluginSettings = {
  apiKeySecretId: "gemini-api-key",
  rulesetPath: "decision-plugin.md",
  model: DEFAULT_DECISIONS_MODEL,
  cooldownSeconds: 45,
  requireBulkApproval: true,
  defaultBulkBatchLimit: 10,
  defaultTriageMode: "skip_flags",
  bulkSpeedPreset: "tier1",
  customBulkConcurrency: 24,
  customBulkPacing: "tier1",
  debugMode: false,
};

export interface BulkExecutionConfig {
  maxConcurrency: number;
  pacing: {
    label: string;
    maxRequestsPerMinute: number;
    maxTokensPerMinute: number;
  } | null;
}

export function resolveBulkExecutionConfig(
  pendingCount: number,
  settings: Pick<
    DecisionsPluginSettings,
    "bulkSpeedPreset" | "customBulkConcurrency" | "customBulkPacing"
  >
): BulkExecutionConfig {
  const preset = settings.bulkSpeedPreset;
  if (preset === "tier1" || preset === "free") {
    const budget = BULK_PACING_BUDGETS[preset];
    return {
      maxConcurrency: pendingCount >= BULK_PARALLEL_THRESHOLD ? budget.maxWorkers : 1,
      pacing: {
        label: budget.label,
        maxRequestsPerMinute: budget.maxRequestsPerMinute,
        maxTokensPerMinute: budget.maxTokensPerMinute,
      },
    };
  }

  const rawWorkers = Number.isFinite(settings.customBulkConcurrency)
    ? Math.floor(settings.customBulkConcurrency)
    : 1;
  const maxConcurrency = Math.max(1, Math.min(48, rawWorkers));
  const pacingTier = settings.customBulkPacing;
  const pacing =
    pacingTier === "tier1" || pacingTier === "free"
      ? {
          label: BULK_PACING_BUDGETS[pacingTier].label,
          maxRequestsPerMinute: BULK_PACING_BUDGETS[pacingTier].maxRequestsPerMinute,
          maxTokensPerMinute: BULK_PACING_BUDGETS[pacingTier].maxTokensPerMinute,
        }
      : null;

  return { maxConcurrency, pacing };
}

export const AUTO_RUN_STORAGE_KEY = "obsidian-decisions:autoRunEnabled";

/**
 * Stored per-device in `localStorage` (not synced `data.json`) so secondary
 * and mobile devices don't race a primary desktop on simultaneous sync edits.
 */
export function getDeviceAutoRunEnabled(): boolean {
  try {
    return window.localStorage.getItem(AUTO_RUN_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function setDeviceAutoRunEnabled(enabled: boolean): void {
  try {
    window.localStorage.setItem(AUTO_RUN_STORAGE_KEY, enabled ? "true" : "false");
  } catch {
    // Ignore storage quota/availability errors
  }
}

interface SecretStorageLike {
  getSecret(id: string): string | null;
}

export function resolveApiKey(app: App, secretId: string): string {
  const id = secretId.trim();
  if (!id) {
    return "";
  }
  const storage = (app as App & { secretStorage?: SecretStorageLike }).secretStorage;
  return storage?.getSecret(id)?.trim() ?? "";
}

async function ensureParentFolders(app: App, filePath: string): Promise<void> {
  const parts = filePath.split("/").slice(0, -1).filter(Boolean);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (!app.vault.getAbstractFileByPath(current)) {
      await app.vault.createFolder(current);
    }
  }
}

export async function createStarterRuleset(
  app: App,
  rawPath: string
): Promise<{ created: boolean; path: string }> {
  const path = rawPath.trim() || "decision-plugin.md";
  const existing = app.vault.getAbstractFileByPath(path);
  if (existing) {
    return { created: false, path };
  }
  await ensureParentFolders(app, path);
  const lower = path.toLowerCase();
  const starter =
    lower.endsWith(".yaml") || lower.endsWith(".yml")
      ? STARTER_RULESET_YAML
      : STARTER_RULESET_MARKDOWN;
  await app.vault.create(path, starter);
  return { created: true, path };
}

export const STARTER_RULESET_MARKDOWN = `---
model: gemini-decision-2
---

# Decisions Rules

Rulesets defined in this note are read by the **Decisions** plugin. Put each rule inside a \`\`\`yaml\`\`\` code block so you can keep notes and explanations right alongside your rules.

This note is automatically skipped so your rules never run on it.

## Daily Notes

Classifies daily notes into a main theme, mood score, and live blocker flag.

\`\`\`yaml
daily-notes:
  description: "Classifies daily journal entries into theme, mood, and open blockers."
  glob: "Daily Notes/*.md"
  version: 1
  auto_apply_threshold: 0.85
  triage_mode: skip_flags
  fields:
    primary_theme:
      type: choice
      description: "Primary focus area for the day."
      write_mode: fill_if_empty
      instructions: "Pick the main theme of this daily note."
      criteria:
        work: "Mostly job, engineering, or meetings"
        health: "Mostly exercise, sleep, medical, or nutrition"
        personal: "Family, errands, hobbies, or reflection"
        learning: "Reading, courses, or research"
    mood:
      type: score
      description: "Overall emotional tone on a 1–5 scale."
      write_mode: fill_if_empty
      triage_mode: apply_best_guess
      instructions: "Rate overall mood from the tone and events."
      criteria:
        - "1 - Very low"
        - "2 - Low"
        - "3 - Neutral"
        - "4 - Good"
        - "5 - Great"
    has_open_blockers:
      type: noul # yes/no (true or false)
      write_mode: update
      instructions: "Does the note mention an unresolved blocker or stuck task?"
\`\`\`

## Inbox Triage

One-time sorting and automatic tagging from your chosen tag list.

\`\`\`yaml
inbox-triage:
  glob: "Inbox/*.md"
  version: 1
  track_body_hash: false # check each note once (don't re-run after edits)
  auto_apply_threshold: 0.90
  fields:
    target_area:
      type: choice
      write_mode: fill_if_empty
      instructions: "Which PARA area does this note belong to?"
      criteria:
        Projects: "Tied to an active deliverable with a deadline or outcome"
        Areas: "Ongoing responsibility (health, finances, career, home)"
        Resources: "Reference material, articles, how-tos, or general interest"
        Archive: "Completed, obsolete, or no longer relevant"
    actionability:
      type: score
      write_mode: update
      instructions: "How immediately actionable is this note?"
      criteria:
        - "0 - Pure reference, no action needed"
        - "1 - Someday/maybe idea"
        - "2 - Concrete next step needed this week"
        - "3 - Urgent / time-sensitive"
  tag_rules:
    threshold: 0.80
    write_mode: append_tags
    candidates:
      "#idea": "Proposes a new project, product, or experiment"
      "#decision": "Records a choice made or options being weighed"
      "#person": "Primarily about a specific person or relationship"
      "#howto": "Step-by-step instructions, commands, or troubleshooting"
      "#buy": "Something to purchase or compare before buying"
\`\`\`
`;

export const STARTER_RULESET_YAML = `model: gemini-decision-2

rulesets:
  daily-notes:
    description: "Classifies daily journal entries into theme, mood, and open blockers."
    glob: "Daily Notes/*.md"
    version: 1
    auto_apply_threshold: 0.85
    triage_mode: skip_flags
    fields:
      primary_theme:
        type: choice
        description: "Primary focus area for the day."
        write_mode: fill_if_empty
        instructions: "Pick the main theme of this daily note."
        criteria:
          work: "Mostly job, engineering, or meetings"
          health: "Mostly exercise, sleep, medical, or nutrition"
          personal: "Family, errands, hobbies, or reflection"
          learning: "Reading, courses, or research"
      mood:
        type: score
        description: "Overall emotional tone on a 1–5 scale."
        write_mode: fill_if_empty
        triage_mode: apply_best_guess
        instructions: "Rate overall mood from the tone and events."
        criteria:
          - "1 - Very low"
          - "2 - Low"
          - "3 - Neutral"
          - "4 - Good"
          - "5 - Great"
      has_open_blockers:
        type: noul
        write_mode: update
        instructions: "Does the note mention an unresolved blocker or stuck task?"

  inbox-triage:
    glob: "Inbox/*.md"
    version: 1
    track_body_hash: false
    auto_apply_threshold: 0.90
    fields:
      target_area:
        type: choice
        write_mode: fill_if_empty
        instructions: "Which PARA area does this note belong to?"
        criteria:
          Projects: "Tied to an active deliverable with a deadline or outcome"
          Areas: "Ongoing responsibility (health, finances, career, home)"
          Resources: "Reference material, articles, how-tos, or general interest"
          Archive: "Completed, obsolete, or no longer relevant"
      actionability:
        type: score
        write_mode: update
        instructions: "How immediately actionable is this note?"
        criteria:
          - "0 - Pure reference, no action needed"
          - "1 - Someday/maybe idea"
          - "2 - Concrete next step needed this week"
          - "3 - Urgent / time-sensitive"
    tag_rules:
      threshold: 0.80
      write_mode: append_tags
      candidates:
        "#idea": "Proposes a new project, product, or experiment"
        "#decision": "Records a choice made or options being weighed"
        "#person": "Primarily about a specific person or relationship"
        "#howto": "Step-by-step instructions, commands, or troubleshooting"
        "#buy": "Something to purchase or compare before buying"
`;

export interface YamlSnippetTemplate {
  id: string;
  label: string;
  summary: string;
  pasteHint: string;
  kind: "document" | "field" | "ruleset_section";
  yaml: string;
}

export const YAML_SNIPPET_TEMPLATES: readonly YamlSnippetTemplate[] = [
  {
    id: "ruleset",
    label: "Ruleset",
    summary: "Starter rule for a folder. Copy and paste this into your rules note to begin.",
    pasteHint: "Paste anywhere in your rules note.",
    kind: "document",
    yaml: `\`\`\`yaml
my-ruleset:
  description: "Short note shown in the review panel."
  glob: "Notes/*.md"             # folder / notes to check
  version: 1                     # bump to 2 to re-check old notes
  auto_apply_threshold: 0.85     # AI must be 85% sure
  triage_mode: skip_flags        # if unsure: leave blank
  fields:
    needs_followup:
      type: noul                 # yes/no (true or false)
      description: "Optional tooltip for this property."
      write_mode: fill_if_empty  # keep existing values (or: update)
      instructions: "Does this note have an open next action?"
\`\`\``,
  },
  {
    id: "noul",
    label: "Yes / No",
    summary: "Adds a checkbox property (true or false) from a yes/no question.",
    pasteHint: "Paste under fields: inside any rule.",
    kind: "field",
    yaml: `has_action_item:
  type: noul                     # yes/no (true or false)
  description: "Optional tooltip for this property."
  write_mode: fill_if_empty      # keep existing values (or: update)
  threshold: 0.85                # AI must be 85% sure
  instructions: "Does this note mention a task I need to do?"
  criteria:
    true_description: "States an unfinished task or follow-up"
    false_description: "Reference, reflection, or completed items"`,
  },
  {
    id: "choice",
    label: "Choice",
    summary: "Picks one option from a list of categories you define.",
    pasteHint: "Paste under fields: inside any rule.",
    kind: "field",
    yaml: `primary_area:
  type: choice                   # pick one option below
  description: "Optional tooltip for this property."
  write_mode: fill_if_empty      # keep existing values (or: update)
  instructions: "Which area does this note mainly belong to?"
  criteria:
    Work: "Job tasks, engineering, meetings, or projects"
    Health: "Exercise, sleep, nutrition, or medical notes"
    Personal: "Family, home, errands, or reflections"
    Learning: "Reading notes, courses, or research"`,
  },
  {
    id: "score",
    label: "Score",
    summary: "Gives a note a number rating (like 1 to 5) using your own scale.",
    pasteHint: "Paste under fields: inside any rule.",
    kind: "field",
    yaml: `mood:
  type: score                    # pick a rating on this scale
  description: "Optional tooltip for this property."
  write_mode: fill_if_empty      # keep existing values (or: update)
  # optional: apply_best_guess (fill top pick even if unsure)
  instructions: "Rate overall mood from the tone of this note."
  criteria:
    - "1 - Very low"
    - "2 - Low"
    - "3 - Neutral"
    - "4 - Good"
    - "5 - Great"`,
  },
  {
    id: "tags",
    label: "Auto-tags",
    summary: "Adds matching tags from your approved list without removing existing tags.",
    pasteHint: "Paste inside a rule, at the same level as fields:.",
    kind: "ruleset_section",
    yaml: `tag_rules:
  description: "Optional tooltip for these tags."
  threshold: 0.80                # AI must be 80% sure
  write_mode: append_tags        # adds tags; keeps existing ones
  candidates:
    "#idea": "Proposes a new project, product, or experiment"
    "#decision": "Records a choice made or options weighed"
    "#howto": "Step-by-step instructions or troubleshooting"`,
  },
  {
    id: "filters",
    label: "Filters",
    summary: "Pick which notes a rule checks by skipping folders or checking note properties.",
    pasteHint: "Paste inside a rule, right under glob: (your folder line).",
    kind: "ruleset_section",
    yaml: `# Skip these folders:
exclude:
  - "Templates/**"
  - "**/Archive/**"

# Only check notes where ALL of these are true:
where:
  file.date: # built-in (filename, property, or edited)
    on_or_after: "-30d"          # in the last 30 days
  reviewed:
    eq: false                    # "reviewed" property is false
  status:
    in: ["draft", "active"]      # "status" is draft or active
  summary:
    exists: false                # "summary" property is blank

# Skip a note if ANY of these are true:
exclude_where:
  tags:
    contains: "private"          # skip notes tagged #private`,
  },
  {
    id: "time-range",
    label: "Time range",
    summary:
      'Only check notes from a recent window ("-7d", "-30d", "today") or between two dates.',
    pasteHint: "Paste inside a rule, right under glob: (your folder line).",
    kind: "ruleset_section",
    yaml: `# file.date is built in (Obsidian Bases style, not a Property):
# 1. filename YYYY-MM-DD  2. Properties below  3. last edited
# Default: date, created, file-created, created_at, date_created
# Customize at top of rules note: date_fields: [published_on]
where:
  file.date:
    on_or_after: "-30d"          # -7d, -30d, -2w, -3m, -1y, or date
    on_or_before: "today"        # today, yesterday, or 2026-12-31
  # Or check one specific date Property instead of file.date:
  # file-created:
  #   on_or_after: "2026-01-01"`,
  },
  {
    id: "chained-rules",
    label: "Chained",
    summary:
      "Make one rule wait for another. Check a property from Step 1 inside Step 2's where filter — Decisions links them automatically.",
    pasteHint:
      "Paste anywhere in your rules note. Running Step 2 offers to run Step 1 first.",
    kind: "document",
    yaml: `\`\`\`yaml
# Step 1: fills in the safety properties on each note
publish-guard:
  description: "Step 1: checks for private or work details."
  glob: "Public/**/*.md"
  version: 1
  fields:
    has_private_info:
      type: noul                 # yes/no (true or false)
      write_mode: update
      instructions: "Contains contact, medical, or money info?"
    has_work_secrets:
      type: noul                 # yes/no (true or false)
      write_mode: update
      instructions: "Contains internal metrics or private plans?"

# Step 2: automatically waits for Step 1's properties
publish-ready:
  description: "Step 2: runs after Step 1 clears a note."
  glob: "Public/**/*.md"
  version: 1
  where:
    has_private_info:
      eq: false                  # wait for Step 1 to set false
    has_work_secrets:
      eq: false                  # wait for Step 1 to set false
  fields:
    publish_ready:
      type: noul                 # yes/no (true or false)
      write_mode: update
      instructions: "Ready for outside readers?"
\`\`\``,
  },
];

export interface YamlOperatorExample {
  id: string;
  label: string;
  badge: string;
  note: string;
  yaml: string;
}

export interface YamlOperatorGroup {
  label: string;
  items: readonly YamlOperatorExample[];
}

export const YAML_OPERATOR_REFERENCE_GROUPS: readonly YamlOperatorGroup[] = [
  {
    label: "Match values",
    items: [
      {
        id: "eq",
        label: "eq (equals)",
        badge: "Skipped if blank",
        note: "Property equals this exact value (true/false, number, or text).",
        yaml: `# Only check notes where "reviewed" is false
where:
  reviewed:
    eq: false`,
      },
      {
        id: "not_eq",
        label: "not_eq (not equal)",
        badge: "Skipped if blank",
        note: "Property is filled in and does not equal this value.",
        yaml: `# Only check notes where "stage" is NOT "archived"
where:
  stage:
    not_eq: "archived"`,
      },
      {
        id: "in",
        label: "in (one of)",
        badge: "Skipped if blank",
        note: "Property matches any value in this list.",
        yaml: `# Only check notes whose "status" is draft or active
where:
  status:
    in: ["draft", "active"]`,
      },
      {
        id: "not_in",
        label: "not_in (none of)",
        badge: "Skipped if blank",
        note: "Property is filled in and is not in this list.",
        yaml: `# Only check notes whose "status" isn't done or dropped
where:
  status:
    not_in: ["done", "dropped"]`,
      },
    ],
  },
  {
    label: "Tags & lists",
    items: [
      {
        id: "contains",
        label: "contains",
        badge: "Skipped if blank",
        note: "List includes this item (for tags, # and uppercase don't matter).",
        yaml: `# Only check notes tagged #work
where:
  tags:
    contains: "work"`,
      },
      {
        id: "contains_any",
        label: "contains_any",
        badge: "Skipped if blank",
        note: "List includes at least one item (links match by note name).",
        yaml: `# Only check notes linked to AI or PKM
where:
  topics:
    contains_any: ["[[AI]]", "[[PKM]]"]`,
      },
      {
        id: "not_contains",
        label: "not_contains",
        badge: "Includes blank notes",
        note: "List does not include this item (notes without the property pass).",
        yaml: `# Check notes NOT tagged #private (even if no tags yet)
where:
  tags:
    not_contains: "private"`,
      },
      {
        id: "not_contains_any",
        label: "not_contains_any",
        badge: "Includes blank notes",
        note: "List has none of these items (notes without the property pass).",
        yaml: `# Check notes without #private or #archive
where:
  tags:
    not_contains_any: ["private", "archive"]`,
      },
    ],
  },
  {
    label: "Blank or filled",
    items: [
      {
        id: "exists",
        label: "exists (blank or filled)",
        badge: "Checks blank / filled",
        note: "Use false to find blank properties, or true to require one.",
        yaml: `# Only check notes where "summary" is still blank
where:
  summary:
    exists: false`,
      },
    ],
  },
  {
    label: "Numbers",
    items: [
      {
        id: "lt",
        label: "lt (<)",
        badge: "Skipped if blank",
        note: "Number is less than this value (e.g. under 3).",
        yaml: `# Only check notes where "mood" is under 3
where:
  mood:
    lt: 3`,
      },
      {
        id: "lte",
        label: "lte (<=)",
        badge: "Skipped if blank",
        note: "Number is this value or lower (e.g. 3 or less).",
        yaml: `# Only check notes where "mood" is 3 or lower
where:
  mood:
    lte: 3`,
      },
      {
        id: "gt",
        label: "gt (>)",
        badge: "Skipped if blank",
        note: "Number is higher than this value (e.g. above 2).",
        yaml: `# Only check notes where "mood" is above 2
where:
  mood:
    gt: 2`,
      },
      {
        id: "gte",
        label: "gte (>=)",
        badge: "Skipped if blank",
        note: "Number is this value or higher (e.g. 4 or more).",
        yaml: `# Only check notes where "mood" is 4 or higher
where:
  mood:
    gte: 4`,
      },
    ],
  },
  {
    label: "Dates",
    items: [
      {
        id: "before",
        label: "before",
        badge: "Skipped if blank",
        note: "Date is earlier than this day (ISO date, today, or -7d / -30d).",
        yaml: `# Only check notes created before 2026-01-01
where:
  file-created:
    before: "2026-01-01"`,
      },
      {
        id: "on_or_before",
        label: "on_or_before",
        badge: "Skipped if blank",
        note: "Date is on this day or earlier.",
        yaml: `# Only check notes dated today or earlier
where:
  file.date:
    on_or_before: "today"`,
      },
      {
        id: "after",
        label: "after",
        badge: "Skipped if blank",
        note: "Date is later than this day.",
        yaml: `# Only check notes created after 2026-01-01
where:
  file-created:
    after: "2026-01-01"`,
      },
      {
        id: "on_or_after",
        label: "on_or_after",
        badge: "Skipped if blank",
        note: "Date is on this day or later (great for 'last 30 days').",
        yaml: `# Only check notes from the last 30 days
where:
  file.date:
    on_or_after: "-30d"`,
      },
    ],
  },
  {
    label: "Automatic dates",
    items: [
      {
        id: "file.date",
        label: "file.date (auto)",
        badge: "Skipped if blank",
        note: "Obsidian Bases-style built-in: 1. filename YYYY-MM-DD, 2. date/created/file-created/created_at/date_created (override via date_fields), 3. last edited.",
        yaml: `# 1. filename YYYY-MM-DD  2. Properties  3. last edited
# Default: date, created, file-created, created_at, date_created
# Override at top of rules note: date_fields: [published_on]
where:
  file.date:
    on_or_after: "-30d"   # also: -7d, -2w, -3m, -1y, or date
    on_or_before: "today" # also: yesterday, or 2026-12-31`,
      },
      {
        id: "file.filename_date",
        label: "file.filename_date (filename)",
        badge: "Skipped if blank",
        note: "Only checks YYYY-MM-DD in the filename (ignores Properties & edit time).",
        yaml: `# Only check notes whose filename date is in the last 7 days
where:
  file.filename_date:
    on_or_after: "-7d"`,
      },
      {
        id: "file.mtime",
        label: "file.mtime (last edited)",
        badge: "Skipped if blank",
        note: "Always uses the file's last-edited date (ignores filename & Properties).",
        yaml: `# Only check notes edited in the last 14 days
where:
  file.mtime:
    on_or_after: "-14d"`,
      },
    ],
  },
  {
    label: "Skip & chain",
    items: [
      {
        id: "exclude_where",
        label: "exclude_where (skip if)",
        badge: "Skips if any match",
        note: "Skips the note if ANY check matches (blank properties ignored).",
        yaml: `# Skip notes tagged #private OR marked archived: true
exclude_where:
  tags:
    contains: "private"
  archived:
    eq: true`,
      },
      {
        id: "chain-rules",
        label: "chain rules",
        badge: "Runs Step 1 first",
        note: "No extra setup: checking a Step 1 property links rules automatically.",
        yaml: `# Paste in Step 2 to wait for Step 1's property
where:
  has_private_info:
    eq: false`,
      },
    ],
  },
];
