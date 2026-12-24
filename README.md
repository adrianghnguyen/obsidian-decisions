# Obsidian Decisions

> [!NOTE]
> **AI-Generated Project:** The initial codebase, architecture, tests, and documentation for this plugin were generated with AI assistance. Review the code and test your `decision-plugin.md` (or `.yaml`) rulesets in a sandbox vault (and with dry-run preview) before running automated writes against important notes.

Classify and enrich Obsidian notes using a vault-local Markdown ruleset note (`decision-plugin.md`, or a raw `.yaml` file) and Google's **Gemini Decisions API** (`gemini-decision-2` / `gemini-decision-1`).

Zero output tokens, calibrated probabilities, controlled tags, confidence-gated triage, and multi-device deduplication built directly into note frontmatter.

## Quickstart

1. Install the plugin build artifacts (`main.js`, `manifest.json`, `styles.css`) into `<vault>/.obsidian/plugins/obsidian-decisions/`.
2. Enable **Decisions** in Obsidian → Settings → Community plugins.
3. Add your Google AI Studio API key in **Settings → General → Keychain** (default secret ID: `gemini-api-key`), then select it in **Settings → Decisions**.
4. In **Settings → Decisions**, pick an existing note or `.yaml` file using the inline file suggester or **Browse** modal, or click **Create starter rules** to create a starter `decision-plugin.md` note (based on [`Decisions Rules.example.md`](./Decisions%20Rules.example.md)). Raw `.yaml` files are also supported (see [`decisions.example.yaml`](./decisions.example.yaml)).
5. Open a note matching one of your rules and run **Decisions: Classify current note (preview)** (or click the status bar item).

## Ruleset Format (Markdown or YAML)

The default format is a **pure Markdown note** (`decision-plugin.md`) with optional YAML frontmatter (`model:` and/or `rulesets:`) and one or more fenced ```` ```yaml ````, ```` ```yml ````, or ```` ```decisions ```` code blocks. Each code block can either use an explicit `rulesets:` wrapper or start directly with a ruleset ID (shorthand). The configured ruleset note is automatically skipped from matching any glob.

````markdown
---
model: gemini-decision-2
---

## Daily Notes

```yaml
daily-notes:
  glob: "Private/daily_notes/*.md"
  version: 1
  auto_apply_threshold: 0.85
  fields:
    primary_theme:
      type: choice
      write_mode: fill_if_empty   # or: update
      instructions: "Pick the main theme of this daily note."
      criteria:
        work: "Mostly job, engineering, or meetings"
        health: "Mostly exercise, sleep, medical, or nutrition"
        personal: "Family, errands, hobbies, or reflection"
        learning: "Reading, courses, or research"
    mood:
      type: score
      write_mode: fill_if_empty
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
```
````

Raw `.yaml` / `.yml` files with a top-level `rulesets:` mapping continue to work unchanged.

### Question Types
- **`noul`**: Yes/no probability. Writes `true`/`false` (`p(true) >= 0.5`) when `confidence >= threshold` (default `auto_apply_threshold` or `0.85`).
- **`choice`**: Single-select over 2–255 named criteria options.
- **`score`**: Ordered rubric over 2–255 levels. If the winning level label starts with an integer (e.g., `"1 - Very low"`), that integer is written; otherwise the 0-based index is written.
- **`tag_rules`**: Controlled multi-label tagging where each candidate tag is evaluated as a batched `noul` question and appended to frontmatter `tags` only if its probability meets `threshold`.

### Optional YAML Features
- **`description:`** — Optional free-text tooltip shown on rulesets, fields, and `tag_rules` in the review UI (excluded from rule-hash invalidation).
- **`triage_mode:`** — What to do when the AI isn't sure enough (`skip_flags` | `write_flags` | `apply_best_guess`), configurable globally, per-rule, or per-property (`property → rule → root → plugin setting`). Also editable in Step 1 of the bulk **Classification preview**.
- **`exclude` / `where` / `exclude_where`** — Filter matching notes by path globs, frontmatter conditions, or date windows (see below).

### Choosing Which Notes a Rule Checks (`exclude`, `where`, `exclude_where`)

You can control which notes a rule runs on — either at the top of your rules note (for every rule) or inside a single rule:

```yaml
my-ruleset:
  glob: "Notes/**/*.md"
  version: 1
  exclude:
    - "Notes/Templates/**"
  where:
    # Every condition under where must match:
    file.date:
      on_or_after: "-30d"
    reviewed:
      eq: false
    status:
      in: ["draft", "active"]
    summary:
      exists: false
  exclude_where:
    # Any condition under exclude_where skips the note:
    tags:
      contains: "private"
```

| What you want to check | Options |
| --- | --- |
| Match values | `eq`, `not_eq`, `in`, `not_in` |
| Tags & lists | `contains`, `contains_any`, `not_contains`, `not_contains_any` |
| Blank or filled | `exists` (`false` finds blank properties; `true` requires one) |
| Numbers | `lt`, `lte`, `gt`, `gte` |
| Dates | `before`, `on_or_before`, `after`, `on_or_after` |

- **How checks combine:** `exclude` skips any listed folder. Every `where` check must match. Any `exclude_where` check skips the note.
- **What happens if a property is blank or missing:** In `where`, blank/missing notes are skipped — except with `exists: false`, `not_contains`, and `not_contains_any`. In `exclude_where`, missing properties are ignored.
- **How `file.date` works (Obsidian Bases-style automatic date):** `file.date` is **not** a Property you add to your notes — it's a built-in shortcut inside `where` / `exclude_where` that finds each note's date by checking three places in order:
  1. **Filename date first** — looks for `YYYY-MM-DD` in the filename (e.g. `2026-12-24 Standup.md`).
  2. **Note Properties second** — by default checks `date`, `created`, `file-created`, `created_at`, and `date_created` (using the first valid date found).
  3. **Last edited date last** — falls back to the file's last-modified date.
  - **Customize `file.date` for your vault (optional):** Add `date_fields` at the top of your rules note (in frontmatter or a YAML block) to override the step 2 Property list without touching any individual rule:
    ```yaml
    ---
    date_fields:
      - published_on
      - created_at
    ---
    ```
  - Comparisons use calendar days only (UTC, time-of-day ignored) and accept exact dates (`"2026-01-01"`), `"today"`, `"yesterday"`, or relative offsets (`"-7d"`, `"-30d"`, `"-2w"`, `"-3m"`, `"-1y"`).
  - Use `file.filename_date` to check *only* the filename date, `file.mtime` to *always* use the last-edited date, or a Property name like `published_on:` to check only that Property.
- **Tags and note links:** For `tags`, `#` and capitalization don't matter. Note links like `[[AI|Artificial Intelligence]]` match by note name (`AI`). True/false checks match `true` or `false` exactly.

### Running Rules in Order (Chaining)

You don't need any special keyword to link two rules together. Just check a property created by **Step 1** inside **Step 2**'s `where` filter — Decisions automatically sees the connection and runs Step 1 first when needed.

```yaml
publish-guard:
  description: "Step 1: checks for private or work details."
  glob: "Public/**/*.md"
  version: 1
  fields:
    contains_pii:
      type: noul
      write_mode: update
      instructions: "Contains personal addresses, phone numbers, emails, or financial/medical details?"
    work_confidential:
      type: noul
      write_mode: update
      instructions: "Contains internal employer metrics, unreleased plans, or proprietary details?"
    contains_secrets:
      type: noul
      write_mode: update
      instructions: "Looks like an API key, token, password, or private URL?"

publish-ready:
  description: "Step 2: runs after publish-guard clears a note."
  glob: "Public/**/*.md"
  version: 1
  where:
    contains_pii:
      eq: false
    work_confidential:
      eq: false
    contains_secrets:
      eq: false
  fields:
    publish_ready:
      type: noul
      write_mode: update
      instructions: "Is this note polished, complete, and ready for outside readers?"
```

When notes match `publish-ready`'s folder but haven't been checked by `publish-guard` yet:
- The Decisions popover marks `publish-ready` as **Waiting on rule** (or **`+N waiting`** when some notes are already ready) with a **Run earlier rule…** button.
- The bulk preview screen offers **Run `publish-guard` first** so both steps run in order (`publish-guard → publish-ready`).
- In **Settings → Decisions → Rule templates (copy & paste)**, open the **Filters** tab, the **Chained** tab, or the **Filter & chaining guide** to click any option and copy a ready-to-paste block.

## Multi-Device State (`decisions_state`)

Processed rulesets are stamped directly in each note's frontmatter as a flat list of strings (friendly with Obsidian's Properties UI):

```yaml
decisions_state:
  - daily-notes@v1#9c2f1a8b:a4f9c12b
  - inbox-triage@v1#3d71e4c0
```

- The `#<ruleHash>` segment is an 8-character hash over semantic ruleset config (`fields`, `tag_rules`, thresholds, `triage_mode`, `model`), enabling 4-state detection (`new`, `up_to_date`, `note_changed`, `rule_changed`).
- The `:<bodyHash>` segment covers the **Markdown body only** (frontmatter stripped), so updating YAML never causes re-classification loops.
- Set `track_body_hash: false` on run-once workflows (e.g., `inbox-triage`).
- Bumping a ruleset's `version` invalidates old stamps and enables clean incremental backfills.
- Add `decisions_skip: true` to any note's YAML to opt it out completely.
- Background **Auto-run on edit** is stored **per-device** in `localStorage` (off by default) so secondary/mobile devices don't race your primary desktop.

## Commands

- **Open Decisions panel** — Open the main Decisions panel (same as clicking the status bar) to check rule status, preview the current note, or launch a bulk run. Choose sample size (default `10`; presets `5 / 10 / 20 / 50 / 100 / All matching notes`), blank-property re-checks, existing-value handling, and chained multi-step runs. When **Preview before applying to multiple notes** is enabled (default), opens the interactive **Classification preview** with confidence sliders, low-confidence settings, automatic **Run earlier rule…** prompts, simplified **Bulk run speed** presets (`Fast — Paid Tier 1`, `Standard — Free tier`, or `Custom…` with automatic pacing on `10+` note batches), paginated diffs, Markdown export, and stale-edit protection.
- **Classify current note (preview)** — Preview classification on the current note and inspect confidence scores and proposed Property changes before anything is saved.
- **Open rules note** — Open the configured rules note or YAML file.
- **Create starter rules note** — Create a starter `decision-plugin.md` (or `.yaml`) file if missing.

## Agent Skill & Obsidian CLI

The plugin bundles a single-source-of-truth Agent Skill ([`skills/obsidian-decisions/SKILL.md`](./skills/obsidian-decisions/SKILL.md)) directly into `main.js`.

- **Install in your vault:** Click **Install / Update skill** in **Settings → Decisions → AI assistants & command line (optional)** (or run `obsidian decisions:install-skill`). This writes `.agents/skills/obsidian-decisions/SKILL.md` so AI agents auto-discover it vault-wide.
- **Copy to clipboard:** Click **Copy skill** to paste the instructions into another agent.
- **Obsidian CLI commands** (registered via `registerCliHandler`; run serially):
  - `obsidian decisions:help [format=markdown|json]` — Returns live vault config (`rulesetPath`, `model`, loaded rulesets) plus the bundled Agent Skill.
  - `obsidian decisions:validate [format=text|json]` — Validates your configured ruleset note or YAML file.
  - `obsidian decisions:dry-run path="<note.md>" [force=true] [fields=a,b] [existing=respect_rules|review_overwrites|overwrite_changed] [changed_only=true] [ignore-filters=true] [where='<json>'] [where_mode=and|replace|ignore] [format=text|json]` — Runs a non-destructive single-note preview and returns probabilities + unified diff.
  - `obsidian decisions:apply path="<note.md>" | ruleset="<id>" [fields=a,b] [force=true] [existing=respect_rules|overwrite_changed] [limit=20] [where='<json>'] [where_mode=and|replace|ignore] [time_range=last_30d|<from>..<to>] [date_source=auto|filename|frontmatter|mtime] [date_field=<prop>] [confirm=true] [format=text|json]` — Applies evaluations with confirmation guards (`confirm=true` required for ruleset runs or `existing=overwrite_changed`).
    - **Narrow a run to recent edits:** `time_range=last_30d date_source=mtime` (or `where='{"file.mtime":{"on_or_after":"-30d"}}'`). Custom date ranges like `time_range=-14d..today` or `2026-01-01..2026-06-30` also work.
    - **Override a rule's default `where` window to process older notes:** pass `where_mode=ignore` (or `where_mode=replace` with a new `where` JSON filter). Because `where` is not part of a rule's saved hash, notes already processed at the current rule version stay skipped unless you also pass `force=true` — and `exclude`, `exclude_where`, and `decisions_skip` stay enforced.
  - `obsidian decisions:install-skill` — Installs or refreshes `.agents/skills/obsidian-decisions/SKILL.md`.

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
```

See [AGENTS.md](./AGENTS.md) for architecture and sandbox testing notes.
