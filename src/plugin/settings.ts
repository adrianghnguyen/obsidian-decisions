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

Rulesets defined in this note are read by the **Decisions** plugin. Put each ruleset in a fenced \`\`\`yaml\`\`\` (or \`\`\`decisions\`\`\`) code block so you can document your rubrics and thresholds right alongside the rules.

This note is automatically excluded from matching any ruleset glob.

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
      type: noul
      write_mode: update
      instructions: "Does the note mention an unresolved blocker or stuck task?"
\`\`\`

## Inbox Triage

Run-once classification and controlled multi-label tagging for incoming captures.

\`\`\`yaml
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
    summary: "Complete fenced YAML ruleset block to start a new rule in your ruleset note.",
    pasteHint: "Paste anywhere in your .md ruleset note.",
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
    summary: "Boolean property (true or false) with optional descriptions for each outcome.",
    pasteHint: "Paste indented under fields: inside a ruleset.",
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
    summary: "Pick one label from a fixed list of named categories with rubric descriptions.",
    pasteHint: "Paste indented under fields: inside a ruleset.",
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
    summary: "Assign a numeric score from an ordered rubric (0-based or 1-based).",
    pasteHint: "Paste indented under fields: inside a ruleset.",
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
    summary: "Append matching tags from a controlled list without removing existing tags.",
    pasteHint: "Paste indented inside a ruleset alongside fields:.",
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
    summary: "Exclude paths or restrict which notes qualify using frontmatter conditions (eq, in, exists, contains, and more).",
    pasteHint: "Paste indented inside a ruleset alongside glob:.",
    kind: "ruleset_section",
    yaml: `exclude:
  - "Templates/**"
  - "**/Archive/**"
where:
  # where conditions are ANDed and fail closed when missing
  # (except exists: false, not_contains, not_contains_any)
  $date:
    on_or_after: "-30d"
  reviewed:
    eq: false
  status:
    in: ["draft", "active"]
  summary:
    exists: false
exclude_where:
  # exclude_where conditions are ORed and fail open when missing
  tags:
    contains: "private"`,
  },
  {
    id: "time-range",
    label: "Time range",
    summary:
      'Limit a ruleset to a rolling window ("-7d", "-30d", "today") or fixed calendar dates using $date, $filename_date, $mtime, or a frontmatter property.',
    pasteHint: "Paste indented inside a ruleset alongside glob:.",
    kind: "ruleset_section",
    yaml: `where:
  # Auto-resolves filename YYYY-MM-DD -> date/file-created -> file modified time
  $date:
    on_or_after: "-30d"
    on_or_before: "today"
  # Or pin a fixed range on a frontmatter property:
  # file-created:
  #   on_or_after: "2026-01-01"
  #   on_or_before: "2026-12-31"`,
  },
  {
    id: "chained-rules",
    label: "Chained",
    summary:
      "There is no depends_on key — any fail-closed where condition referencing another ruleset's output field automatically creates a prerequisite dependency.",
    pasteHint:
      "Paste anywhere in your .md ruleset note. Running the downstream ruleset offers chained backfill.",
    kind: "document",
    yaml: `\`\`\`yaml
publish-guard:
  description: "Stage 1: flags private or confidential details."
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
  description: "Stage 2: runs after publish-guard clears a note."
  glob: "Public/**/*.md"
  version: 1
  where:
    # Referencing publish-guard's fields infers the dependency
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
    label: "Equality & sets",
    items: [
      {
        id: "eq",
        label: "eq",
        badge: "fails closed",
        note: "Exact match (booleans, numbers, normalized strings).",
        yaml: `where:
  reviewed:
    eq: false`,
      },
      {
        id: "not_eq",
        label: "not_eq",
        badge: "fails closed",
        note: "Present and not equal to target value.",
        yaml: `where:
  stage:
    not_eq: "archived"`,
      },
      {
        id: "in",
        label: "in",
        badge: "fails closed",
        note: "Matches any value in the list.",
        yaml: `where:
  status:
    in: ["draft", "active"]`,
      },
      {
        id: "not_in",
        label: "not_in",
        badge: "fails closed",
        note: "Present and not equal to any listed value.",
        yaml: `where:
  status:
    not_in: ["done", "dropped"]`,
      },
    ],
  },
  {
    label: "Lists & tags",
    items: [
      {
        id: "contains",
        label: "contains",
        badge: "fails closed",
        note: "Tags strip # & ignore case; wikilinks match Target.",
        yaml: `where:
  tags:
    contains: "work"`,
      },
      {
        id: "contains_any",
        label: "contains_any",
        badge: "fails closed",
        note: "Matches when list includes at least one item.",
        yaml: `where:
  topics:
    contains_any: ["[[AI]]", "[[PKM]]"]`,
      },
      {
        id: "not_contains",
        label: "not_contains",
        badge: "passes if missing",
        note: "Passes when list is absent or lacks the item.",
        yaml: `where:
  tags:
    not_contains: "private"`,
      },
      {
        id: "not_contains_any",
        label: "not_contains_any",
        badge: "passes if missing",
        note: "Passes when absent or contains none of the items.",
        yaml: `where:
  tags:
    not_contains_any: ["private", "archive"]`,
      },
    ],
  },
  {
    label: "Presence",
    items: [
      {
        id: "exists",
        label: "exists",
        badge: "true: closed · false: passes",
        note: "Checks whether a non-empty value is present.",
        yaml: `where:
  summary:
    exists: false # missing or empty`,
      },
    ],
  },
  {
    label: "Numbers",
    items: [
      {
        id: "lt",
        label: "lt",
        badge: "fails closed",
        note: "Strictly less than numeric threshold.",
        yaml: `where:
  mood:
    lt: 3`,
      },
      {
        id: "lte",
        label: "lte",
        badge: "fails closed",
        note: "Less than or equal to numeric threshold.",
        yaml: `where:
  mood:
    lte: 3`,
      },
      {
        id: "gt",
        label: "gt",
        badge: "fails closed",
        note: "Strictly greater than numeric threshold.",
        yaml: `where:
  mood:
    gt: 2`,
      },
      {
        id: "gte",
        label: "gte",
        badge: "fails closed",
        note: "Greater than or equal to numeric threshold.",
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
        badge: "fails closed",
        note: "ISO date, today, yesterday, or -7d / -30d / -1y.",
        yaml: `where:
  file-created:
    before: "2026-01-01"`,
      },
      {
        id: "on_or_before",
        label: "on_or_before",
        badge: "fails closed",
        note: "Inclusive upper date bound.",
        yaml: `where:
  $date:
    on_or_before: "today"`,
      },
      {
        id: "after",
        label: "after",
        badge: "fails closed",
        note: "Strictly after the given calendar date.",
        yaml: `where:
  file-created:
    after: "2026-01-01"`,
      },
      {
        id: "on_or_after",
        label: "on_or_after",
        badge: "fails closed",
        note: "Inclusive lower date bound (great for rolling windows).",
        yaml: `where:
  $date:
    on_or_after: "-30d"`,
      },
    ],
  },
  {
    label: "Virtual date keys",
    items: [
      {
        id: "$date",
        label: "$date",
        badge: "fails closed",
        note: "Filename YYYY-MM-DD -> frontmatter -> file mtime.",
        yaml: `where:
  $date:
    on_or_after: "-30d"
    on_or_before: "today"`,
      },
      {
        id: "$filename_date",
        label: "$filename_date",
        badge: "fails closed",
        note: "Uses only YYYY-MM-DD extracted from the filename.",
        yaml: `where:
  $filename_date:
    on_or_after: "-7d"`,
      },
      {
        id: "$mtime",
        label: "$mtime",
        badge: "fails closed",
        note: "Uses the file's last-modified timestamp.",
        yaml: `where:
  $mtime:
    on_or_after: "-14d"`,
      },
    ],
  },
  {
    label: "Rules & chaining",
    items: [
      {
        id: "exclude_where",
        label: "exclude_where",
        badge: "ORed · fails open",
        note: "Skips note if ANY matches; missing values never exclude.",
        yaml: `exclude_where:
  tags:
    contains: "private"
  archived:
    eq: true`,
      },
      {
        id: "inferred-dep",
        label: "inferred dep",
        badge: "auto-inferred",
        note: "No depends_on key — fail-closed where on Stage 1 field.",
        yaml: `where:
  # Referencing another ruleset's output field creates a
  # prerequisite automatically (e.g. from publish-guard)
  contains_pii:
    eq: false`,
      },
    ],
  },
];
