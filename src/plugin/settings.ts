import type { App } from "obsidian";
import { DEFAULT_DECISIONS_MODEL } from "../core/decisions-client";
import type { TriageMode } from "../core/types";

export type BulkConcurrencySetting = "auto" | "1" | "2" | "4" | "6" | "8";

export const DEFAULT_AUTO_PARALLEL_WORKERS = 4;
export const DEFAULT_BULK_PARALLEL_THRESHOLD = 200;

export interface DecisionsPluginSettings {
  apiKeySecretId: string;
  rulesetPath: string;
  model: string;
  cooldownSeconds: number;
  requireBulkApproval: boolean;
  defaultBulkBatchLimit: number;
  defaultTriageMode: TriageMode;
  bulkConcurrency: BulkConcurrencySetting;
  bulkParallelThreshold: number;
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
  bulkConcurrency: "auto",
  bulkParallelThreshold: DEFAULT_BULK_PARALLEL_THRESHOLD,
  debugMode: false,
};

const FIXED_CONCURRENCY_VALUES = new Set(["1", "2", "4", "6", "8"]);

export function resolveBulkConcurrency(
  pendingCount: number,
  settings: Pick<DecisionsPluginSettings, "bulkConcurrency" | "bulkParallelThreshold">
): number {
  const mode = settings.bulkConcurrency;
  if (mode === "auto") {
    const threshold = Math.max(
      1,
      Number.isFinite(settings.bulkParallelThreshold)
        ? Math.floor(settings.bulkParallelThreshold)
        : DEFAULT_BULK_PARALLEL_THRESHOLD
    );
    return pendingCount >= threshold ? DEFAULT_AUTO_PARALLEL_WORKERS : 1;
  }
  if (FIXED_CONCURRENCY_VALUES.has(mode)) {
    return Number.parseInt(mode, 10);
  }
  return 1;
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
  description: "Short note shown as a tooltip in the review UI."
  glob: "Notes/*.md"
  version: 1
  auto_apply_threshold: 0.85
  triage_mode: skip_flags
  fields:
    needs_followup:
      type: noul
      description: "Optional tooltip describing this property."
      write_mode: fill_if_empty
      instructions: "Does this note contain an open follow-up or next action?"
\`\`\``,
  },
  {
    id: "noul",
    label: "Yes / No",
    summary: "Adds a checkbox property (true or false) from a yes/no question.",
    pasteHint: "Paste under fields: inside any rule.",
    kind: "field",
    yaml: `has_action_item:
  type: noul
  description: "Optional tooltip describing this property."
  write_mode: fill_if_empty
  threshold: 0.85
  # triage_mode: skip_flags # optional override: skip_flags | write_flags | apply_best_guess
  instructions: "Does this note mention a concrete task I still need to do?"
  criteria:
    true_description: "Explicitly states an unfinished task, reminder, or follow-up"
    false_description: "Pure reference, reflection, or only completed items"`,
  },
  {
    id: "choice",
    label: "Choice",
    summary: "Picks one option from a list of categories you define.",
    pasteHint: "Paste under fields: inside any rule.",
    kind: "field",
    yaml: `primary_area:
  type: choice
  description: "Optional tooltip describing this property."
  write_mode: fill_if_empty
  # triage_mode: write_flags # optional override: skip_flags | write_flags | apply_best_guess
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
  type: score
  description: "Optional tooltip describing this property."
  write_mode: fill_if_empty
  triage_mode: apply_best_guess # optional override: skip_flags | write_flags | apply_best_guess
  instructions: "Rate overall mood based on the tone and events in this note."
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
    pasteHint: "Paste inside a rule, next to fields:.",
    kind: "ruleset_section",
    yaml: `tag_rules:
  description: "Optional tooltip describing these tag candidates."
  threshold: 0.80
  write_mode: append_tags
  candidates:
    "#idea": "Proposes a new project, product, or experiment"
    "#decision": "Records a choice made or options being weighed"
    "#howto": "Step-by-step instructions or troubleshooting"`,
  },
  {
    id: "filters",
    label: "Filters",
    summary: "Pick which notes a rule checks by skipping folders or checking note properties.",
    pasteHint: "Paste inside a rule, next to glob:.",
    kind: "ruleset_section",
    yaml: `exclude:
  - "Templates/**"
  - "**/Archive/**"
where:
  # Only include notes where ALL of these match:
  # (blank properties are skipped unless you use exists: false,
  # not_contains, or not_contains_any)
  $date:
    on_or_after: "-30d"
  reviewed:
    eq: false
  status:
    in: ["draft", "active"]
  summary:
    exists: false
exclude_where:
  # Skip a note if ANY of these match (blank properties ignored):
  tags:
    contains: "private"`,
  },
  {
    id: "time-range",
    label: "Time range",
    summary:
      'Only check notes from a recent window ("-7d", "-30d", "today") or between two dates.',
    pasteHint: "Paste inside a rule, next to glob:.",
    kind: "ruleset_section",
    yaml: `where:
  # Uses filename YYYY-MM-DD, then date property, then last edited
  $date:
    on_or_after: "-30d"
    on_or_before: "today"
  # Or use a specific date range on one of your Properties:
  # file-created:
  #   on_or_after: "2026-01-01"
  #   on_or_before: "2026-12-31"`,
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
publish-guard:
  description: "Step 1: checks for private or work details."
  glob: "Public/**/*.md"
  version: 1
  fields:
    contains_pii:
      type: noul
      write_mode: update
      instructions: "Contains contact, medical, or financial details?"
    work_confidential:
      type: noul
      write_mode: update
      instructions: "Contains internal metrics or unreleased plans?"

publish-ready:
  description: "Step 2: runs after publish-guard clears a note."
  glob: "Public/**/*.md"
  version: 1
  where:
    # Checking Step 1's properties links both rules automatically
    contains_pii:
      eq: false
    work_confidential:
      eq: false
  fields:
    publish_ready:
      type: noul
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
        label: "eq",
        badge: "Skipped if blank",
        note: "Property equals this exact value (true/false, number, or text).",
        yaml: `where:
  reviewed:
    eq: false`,
      },
      {
        id: "not_eq",
        label: "not_eq",
        badge: "Skipped if blank",
        note: "Property is filled in and does not equal this value.",
        yaml: `where:
  stage:
    not_eq: "archived"`,
      },
      {
        id: "in",
        label: "in",
        badge: "Skipped if blank",
        note: "Property matches any value in this list.",
        yaml: `where:
  status:
    in: ["draft", "active"]`,
      },
      {
        id: "not_in",
        label: "not_in",
        badge: "Skipped if blank",
        note: "Property is filled in and is not in this list.",
        yaml: `where:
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
        note: "List includes this item (for tags, # and case don't matter).",
        yaml: `where:
  tags:
    contains: "work"`,
      },
      {
        id: "contains_any",
        label: "contains_any",
        badge: "Skipped if blank",
        note: "List includes at least one of these items (links match note name).",
        yaml: `where:
  topics:
    contains_any: ["[[AI]]", "[[PKM]]"]`,
      },
      {
        id: "not_contains",
        label: "not_contains",
        badge: "Includes blank notes",
        note: "List does not include this item (notes without the property pass).",
        yaml: `where:
  tags:
    not_contains: "private"`,
      },
      {
        id: "not_contains_any",
        label: "not_contains_any",
        badge: "Includes blank notes",
        note: "List has none of these items (notes without the property pass).",
        yaml: `where:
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
        label: "exists",
        badge: "Checks blank / filled",
        note: "Use false to find blank properties, or true to require one.",
        yaml: `where:
  summary:
    exists: false # blank or missing`,
      },
    ],
  },
  {
    label: "Numbers",
    items: [
      {
        id: "lt",
        label: "lt",
        badge: "Skipped if blank",
        note: "Number is less than this value (e.g. under 3).",
        yaml: `where:
  mood:
    lt: 3`,
      },
      {
        id: "lte",
        label: "lte",
        badge: "Skipped if blank",
        note: "Number is this value or lower (e.g. 3 or less).",
        yaml: `where:
  mood:
    lte: 3`,
      },
      {
        id: "gt",
        label: "gt",
        badge: "Skipped if blank",
        note: "Number is higher than this value (e.g. above 2).",
        yaml: `where:
  mood:
    gt: 2`,
      },
      {
        id: "gte",
        label: "gte",
        badge: "Skipped if blank",
        note: "Number is this value or higher (e.g. 4 or more).",
        yaml: `where:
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
        yaml: `where:
  file-created:
    before: "2026-01-01"`,
      },
      {
        id: "on_or_before",
        label: "on_or_before",
        badge: "Skipped if blank",
        note: "Date is on this day or earlier.",
        yaml: `where:
  $date:
    on_or_before: "today"`,
      },
      {
        id: "after",
        label: "after",
        badge: "Skipped if blank",
        note: "Date is later than this day.",
        yaml: `where:
  file-created:
    after: "2026-01-01"`,
      },
      {
        id: "on_or_after",
        label: "on_or_after",
        badge: "Skipped if blank",
        note: "Date is on this day or later (great for 'last 30 days').",
        yaml: `where:
  $date:
    on_or_after: "-30d"`,
      },
    ],
  },
  {
    label: "Automatic dates",
    items: [
      {
        id: "$date",
        label: "$date",
        badge: "Skipped if blank",
        note: "Picks date automatically: filename date, property, or last edited.",
        yaml: `where:
  $date:
    on_or_after: "-30d"
    on_or_before: "today"`,
      },
      {
        id: "$filename_date",
        label: "$filename_date",
        badge: "Skipped if blank",
        note: "Uses only a YYYY-MM-DD date found in the note's filename.",
        yaml: `where:
  $filename_date:
    on_or_after: "-7d"`,
      },
      {
        id: "$mtime",
        label: "$mtime",
        badge: "Skipped if blank",
        note: "Uses the date the note was last edited.",
        yaml: `where:
  $mtime:
    on_or_after: "-14d"`,
      },
    ],
  },
  {
    label: "Skip & chain",
    items: [
      {
        id: "exclude_where",
        label: "exclude_where",
        badge: "Skips if any match",
        note: "Skips the note if ANY check matches (blank properties ignored).",
        yaml: `exclude_where:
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
        yaml: `where:
  # Checking a property created by Step 1 (publish-guard)
  # makes Decisions run Step 1 first when needed
  contains_pii:
    eq: false`,
      },
    ],
  },
];
