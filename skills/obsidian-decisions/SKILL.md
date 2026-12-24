---
name: obsidian-decisions
description: Configure, validate, and safely operate the Obsidian Decisions plugin (YAML/Markdown rulesets powered by Google's Gemini Decisions API). Use when creating or editing `decision-plugin.md` / `decisions.yaml`, tuning confidence thresholds or rubrics, planning backfills, triaging `needs_triage` notes, or running `obsidian decisions:*` CLI commands.
---

# Obsidian Decisions Skill

The **Decisions** plugin (`obsidian-decisions`) evaluates Obsidian notes against closed-set rulesets using Google's **Gemini Decisions API** (`gemini-decision-2` / `gemini-decision-1`) to populate YAML frontmatter, controlled tags, and triage flags with calibrated probabilities.

## Ruleset Format (Markdown Preferred)

The default ruleset path is `decision-plugin.md` (raw `.yaml` / `.yml` files with a top-level `rulesets:` map are also supported). The configured ruleset note is automatically excluded from matching any ruleset glob.

Use optional YAML frontmatter (`model:` and/or `rulesets:`) plus one or more fenced ```` ```yaml ````, ```` ```yml ````, or ```` ```decisions ```` code blocks. Each code block may start directly with a ruleset ID (shorthand) or wrap entries under `rulesets:`.

````markdown
---
model: gemini-decision-2
---

## Daily Notes

```yaml
daily-notes:
  description: "Classifies daily journal entries into theme, mood, and open blockers."
  glob: "Daily Notes/*.md"
  version: 1
  auto_apply_threshold: 0.85
  triage_mode: skip_flags         # optional: write_flags | skip_flags | apply_best_guess
  exclude:
    - "Daily Notes/Templates/**"
  where:
    file.date:
      on_or_after: "-30d"
  fields:
    primary_theme:
      type: choice
      description: "Primary focus area for the day."
      write_mode: fill_if_empty   # or: update
      instructions: "Pick the main theme of this daily note."
      criteria:
        work: "Mostly job, engineering, or meetings"
        personal: "Family, errands, hobbies, or reflection"
    mood:
      type: score
      description: "Overall emotional tone on a 1–5 scale."
      write_mode: fill_if_empty
      triage_mode: apply_best_guess # optional per-field override
      instructions: "Rate overall mood."
      criteria:
        - "1 - Very low"
        - "2 - Low"
        - "3 - Neutral"
        - "4 - Good"
        - "5 - Great"
    has_open_blockers:
      type: noul
      write_mode: update
      instructions: "Does the note mention an unresolved blocker?"
    contains_pii:
      type: noul
      write_mode: update
      threshold: 0.85
      instructions: "Contains personal PII or secrets?"
  tag_rules:
    description: "Controlled topic tags appended when confident."
    threshold: 0.80
    write_mode: append_tags
    candidates:
      "#idea": "Proposes a new project or experiment"
      "#decision": "Records an explicit decision"
```
````

### Optional Metadata & Eligibility Filters

- **`description:`** (optional free-text string on rulesets, individual fields, and `tag_rules`): displayed as info hover tooltips in the review UI. Excluded from `hashRuleset`, so editing descriptions never invalidates stamps.
- **`exclude` / `where` / `exclude_where`** (root or per-ruleset): filter eligible notes using path globs (`exclude`) or `<field>: { <operator>: <value> }` conditions:
  - **Equality & sets:** `eq`, `not_eq`, `in`, `not_in`
  - **Lists & tags:** `contains`, `contains_any`, `not_contains`, `not_contains_any`
  - **Presence:** `exists` (`true` / `false`)
  - **Numbers:** `lt`, `lte`, `gt`, `gte`
  - **Dates:** `before`, `on_or_before`, `after`, `on_or_after`
  - **Built-in `file.*` date keys (Obsidian Bases style):** `file.date` (filename `YYYY-MM-DD` → frontmatter `date` / `created` / `file-created` / `created_at` / `date_created`, overridable via root `date_fields` → `mtime`), `file.filename_date`, `file.mtime` (accepting relative windows like `"-30d"`, `"-7d"`, `"today"`, `"yesterday"`, or ISO dates). Legacy `$date` / `$filename_date` / `$mtime` keys are rejected with a migration error.
- **Customizing `file.date` (`date_fields`):** Optional root-level array of frontmatter property names (no `file.` prefix) in frontmatter or a single YAML block (e.g. `date_fields: [published_on, created_at]`) that overrides the default `file.date` / `Auto` property fallback order vault-wide.
- **Combining & missing-property semantics:**
  - `exclude` globs are unioned (global + ruleset).
  - `where` conditions are **ANDed** (global + ruleset) and **fail closed** when a property is missing — except `exists: false`, `not_contains`, and `not_contains_any`.
  - `exclude_where` conditions are **ORed** (global + ruleset) and **fail open** when a property is missing (missing values never exclude a note).
- **Normalization:** `eq` compares booleans strictly (`eq: true` / `eq: false`), numbers numerically, and strings after normalization (`tags` strips `#` and compares case-insensitively; wikilinks `[[Target#Heading|Alias]]` normalize to `Target`).

### Chained Rulesets (Inferred Dependencies)

There is **no** `depends_on:` key. Whenever ruleset B's fail-closed `where:` clause references a frontmatter field defined under ruleset A's `fields:`, the plugin automatically infers a dependency (`A → B`), builds a cycle-safe topological `stageOrder`, surfaces **Needs backfill** badges in the popover, and offers **Include prerequisite** chained multi-stage runs in the bulk modal.

```yaml
publish-guard:
  glob: "Public/**/*.md"
  version: 1
  fields:
    contains_pii:
      type: noul
      write_mode: update
      instructions: "Contains personal PII or secrets?"

publish-ready:
  glob: "Public/**/*.md"
  version: 1
  where:
    contains_pii:
      eq: false
  fields:
    publish_ready:
      type: noul
      write_mode: update
      instructions: "Is this note polished and ready for outside readers?"
```

## Question Primitives

- **`noul`** (yes/no probability): writes `true`/`false` (`p(true) >= 0.5`) when `confidence >= threshold` (default `auto_apply_threshold` or `0.85`); otherwise routes through `triage_mode`.
- **`choice`** (single-select, 2–255 options): `criteria` maps option ID → description. Writes the winning ID when `confidence >= threshold`; otherwise logs top-2 options to `triage_suggestions`.
- **`score`** (ordered rubric, 2–255 levels): `criteria` is an ordered array of rubric strings. If the winning level begins with an integer (e.g., `"1 - Very low"`), that integer is written; otherwise the 0-based index is written.
- **`tag_rules`** (`write_mode: append_tags`): each candidate tag becomes a batched `noul` check. Leading `#` is stripped for Obsidian YAML `tags` and deduplicated case-insensitively.

## Safety Invariants

1. **Protect manual edits:** Default `write_mode: fill_if_empty` for subjective/stable metadata (`mood`, `primary_theme`, `target_area`). Reserve `update` for live state flags (`has_open_blockers`, `maturity`, `contains_pii`).
2. **Respect `decisions_state`:** Processed notes carry a flat YAML string list:
   ```yaml
   decisions_state:
     - daily-notes@v1#9c2f1a8b:a4f9c12b
     - inbox-triage@v1#3d71e4c0
   ```
   - The `#<ruleHash>` segment is an 8-character hash over the semantic ruleset config (`fields`, `tag_rules`, thresholds, `triage_mode`, `model`), excluding eligibility filters, comments, and `description`. The `:<bodyHash>` segment covers the **Markdown body only** (frontmatter stripped), so YAML edits never re-trigger classification.
   - Enables 4-state detection: `unseen` (`new`), `up_to_date`, `note_changed`, and `rule_changed`.
   - Set `track_body_hash: false` on run-once workflows (e.g., `inbox-triage`).
   - **Never hand-edit hashes.** To force re-processing one note, remove its pill in Properties (or run Force re-classify). To opt a note out permanently, set `decisions_skip: true`.
3. **Bump `version` on schema/rubric changes:** Whenever you change instructions, criteria, or add a field, increment `version` (e.g., `1` → `2`) so incremental catch-up knows which notes need re-evaluation.
4. **Control low-confidence fallback behavior (`triage_mode`):** Optional at **field**, **ruleset**, and **root** levels (precedence: `field → ruleset → root → plugin setting defaultTriageMode`, initially `skip_flags`).
   - `skip_flags` — leave uncertain fields blank and omit `needs_triage` / `triage_suggestions` (default).
   - `write_flags` — leave uncertain fields blank and write `needs_triage: true` + `triage_suggestions` when confidence falls below threshold.
   - `apply_best_guess` — write the AI's top guess for empty uncertain (or `write_mode: update`) fields even though confidence is below threshold, omitting review flags. Never overwrites existing `fill_if_empty` values.
   - In the bulk **Dry-run preview**, Step 1 lets you override both `threshold` and fallback (`triage_mode`) per field (inheriting from **Ruleset default** unless customized) and save changes back to YAML.
5. **Dry-run before bulk edits:** Test new/edited rulesets on one note with dry-run preview first, then run **Decisions: Run ruleset…** (or click the status bar item) with a small sample size (default `10`; presets `5 / 10 / 20 / 50 / 100 / All`). Bulk runs also support missing-field-only targeting, prerequisite backfill diagnostics & chained multi-stage backfills when a ruleset's `where` clause depends on another ruleset's output fields, and adaptive parallel concurrency (steps down on HTTP 429). Capped batches resume cleanly via `decisions_state`.
6. **Secrets stay in Keychain:** Never place API keys inside `data.json`, `decision-plugin.md`, or `.agents/`. The plugin reads the key from Obsidian Secret Storage (`app.secretStorage`, default ID `gemini-api-key`).

## Obsidian CLI Commands

Always run Obsidian CLI commands **serially** (one at a time — Obsidian uses a single IPC queue).

```bash
# Full guide + live vault rulesetPath, model, and loaded ruleset IDs
obsidian vault="<VaultName>" decisions:help format=markdown
obsidian vault="<VaultName>" decisions:help format=json

# Validate the configured ruleset note / YAML file
obsidian vault="<VaultName>" decisions:validate format=text
obsidian vault="<VaultName>" decisions:validate format=json

# Run a single-note dry run (returns calibrated probabilities, proposed overwrites, summary, + unified diff, writes nothing)
obsidian vault="<VaultName>" decisions:dry-run path="Daily Notes/2026-12-20.md" format=text
obsidian vault="<VaultName>" decisions:dry-run path="Daily Notes/2026-12-20.md" force=true fields=mood,primary_theme existing=respect_rules changed_only=true ignore-filters=true format=json
obsidian vault="<VaultName>" decisions:dry-run path="Daily Notes/2026-12-20.md" force=true existing=overwrite_changed format=json

# Apply evaluations with safety guards (confirm=true required for ruleset=... or existing=overwrite_changed)
obsidian vault="<VaultName>" decisions:apply path="Daily Notes/2026-12-20.md" format=json
obsidian vault="<VaultName>" decisions:apply ruleset="daily-notes" fields=mood existing=overwrite_changed limit=20 confirm=true format=json

# Narrow a bulk run to notes modified in the last 30 days (no JSON quoting needed)
obsidian vault="<VaultName>" decisions:apply ruleset="daily-notes" time_range=last_30d date_source=mtime limit=20 format=json

# Compose a runtime where filter (ANDed with the ruleset's existing where by default)
# On Windows PowerShell 5.1, escape inner quotes: 'where={\"file.mtime\":{\"on_or_after\":\"-30d\"}}'
obsidian vault="<VaultName>" decisions:apply ruleset="daily-notes" where='{"file.mtime":{"on_or_after":"-30d"}}' limit=20 format=json

# Backfill full history when a ruleset has a default where window (e.g. last 30 days):
# decisions_state stamps still skip already-classified notes because where is excluded from rule hashes
obsidian vault="<VaultName>" decisions:apply ruleset="daily-notes" where_mode=ignore limit=50 format=json

# Replace the ruleset's where clause for one run (keeps exclude, exclude_where, and decisions_skip enforced)
obsidian vault="<VaultName>" decisions:dry-run path="Daily Notes/2026-12-20.md" where='{"tags":{"contains":"#idea"}}' where_mode=replace format=json

# Install or refresh this skill at .agents/skills/obsidian-decisions/SKILL.md
obsidian vault="<VaultName>" decisions:install-skill
```

### `decisions:dry-run` Flags & JSON Additions

- `fields=a,b` — comma-separated subset of field IDs (does not advance the full ruleset stamp).
- `existing=respect_rules` (default) — honors YAML `write_mode`, excludes `fill_if_empty` existing values from `fieldPatches` / `diff`, and still populates `proposedValue`, `wouldChange`, `meetsThreshold`, `delta`, and `proposedOverwrites`.
- `existing=review_overwrites` or `overwrite_changed` — includes eligible changed values (`meetsThreshold && wouldChange`) in `fieldPatches` / `diff` for preview.
- `changed_only=true` — filters text output and `fieldEvaluations` listing to fields where `wouldChange === true`.
- `ignore-filters=true` — bypasses `exclude`, `where`, and `exclude_where` eligibility filters for the dry run (cannot be combined with `where` or `where_mode`).
- `where='<json>'` — optional runtime JSON filter clause using the same schema as YAML `where` (e.g., `'{"file.mtime":{"on_or_after":"-30d"}}'`).
- `where_mode=and|replace|ignore` — how to combine runtime `where` with the ruleset's (and global) `where` clause:
  - `and` (default) — strictly narrows by ANDing runtime `where` on top of existing `where`.
  - `replace` — swaps global and ruleset `where` with runtime `where` (requires `where`).
  - `ignore` — drops global and ruleset `where` for this run (cannot be combined with `where`). Useful for full-history backfills when a rule defaults to a rolling window; `decisions_state`, `decisions_skip`, `exclude`, and `exclude_where` remain enforced.
- JSON adds: `existingMode`, `fieldsFilter`, `whereMode`, `where`, `summary` (`evaluated`, `wouldChange`, `unchanged`, `triage`, `apply`, `kept`), `plans[].proposedOverwrites`, and per-field `wouldChange`, `meetsThreshold`, `delta`.

### `decisions:apply` Safety Guards & Runtime Filters

- Requires exactly one of `path="<note.md>"` or `ruleset="<id>"`.
- `existing` accepts `respect_rules` (default) or `overwrite_changed`.
- Requires `confirm=true` when `existing=overwrite_changed` or when targeting multiple notes via `ruleset=...`; otherwise prints the dry-run summary + diff without writing.
- Default `limit=20` on `ruleset=...` runs (`limit=0` for uncapped).
- Supports `where='<json>'` and `where_mode=and|replace|ignore` (same rules as `decisions:dry-run`; `exclude`, `exclude_where`, and `decisions_skip` stay enforced, and `decisions_state` stamps are never invalidated because eligibility filters are excluded from `#<ruleHash>`).
- Bulk `ruleset=...` runs also accept quoting-free date window flags (rejected on single-note `path=...` runs):
  - `time_range=all|last_7d|last_30d|last_90d|this_year|<from>..<to>` — `<from>` and `<to>` accept `YYYY-MM-DD`, ISO dates, `"today"`, `"yesterday"`, or relative offsets like `"-30d"`, and either side may be omitted (e.g. `2026-01-01..` or `..2026-06-30`).
  - `date_source=auto|filename|frontmatter|mtime` — optional date source (default `auto`; requires a non-`all` `time_range`).
  - `date_field=<property>` — optional frontmatter property name when `date_source=frontmatter`.
- JSON adds: `whereMode`, `where`, and (for `ruleset=...`) `timeRange`.
- Always skips notes with `decisions_skip: true`, even when `force=true`.
- Never writes fields that fail `meetsThreshold` (and does not pollute `triage_suggestions` on overwrite failures).

## Recommended Workflow for Agents

1. Run `decisions:help format=json` to inspect the live `rulesetPath`, `model`, and active ruleset IDs.
2. Edit the ruleset note (`decision-plugin.md` or configured path) — bump `version` when changing rubrics or adding fields.
3. Run `decisions:validate` to confirm zero syntax or schema errors.
4. Run `decisions:dry-run path="..."` on 1–2 representative notes to inspect probabilities, triage flags, and unified diffs.
5. Remind the user to run **Decisions: Run ruleset…** in Obsidian with a small sample size (default `10`, presets `5 / 10 / 20 / 50 / 100 / All`) before approving writes across large folders.
