# Obsidian Decisions

> [!NOTE]
> **AI-Generated Project:** The initial codebase, architecture, tests, and documentation for this plugin were generated with AI assistance. Review the code and test your `decision-plugin.md` (or `.yaml`) rulesets in a sandbox vault (and with dry-run preview) before running automated writes against important notes.

Classify and enrich Obsidian notes using a vault-local Markdown ruleset note (`decision-plugin.md`, or a raw `.yaml` file) and Google's **Gemini Decisions API** (`gemini-decision-2` / `gemini-decision-1`).

Zero output tokens, calibrated probabilities, controlled tags, confidence-gated triage, and multi-device deduplication built directly into note frontmatter.

## Quickstart

1. Install the plugin build artifacts (`main.js`, `manifest.json`, `styles.css`) into `<vault>/.obsidian/plugins/obsidian-decisions/`.
2. Enable **Decisions** in Obsidian → Settings → Community plugins.
3. Add your Google AI Studio API key in **Settings → General → Keychain** (default secret ID: `gemini-api-key`), then select it in **Settings → Decisions**.
4. In **Settings → Decisions**, pick an existing note or `.yaml` file using the inline file suggester or **Browse** modal, or click **Create example** to create a starter `decision-plugin.md` note (based on [`Decisions Rules.example.md`](./Decisions%20Rules.example.md)). Raw `.yaml` files are also supported (see [`decisions.example.yaml`](./decisions.example.yaml)).
5. Open a note matching one of your ruleset globs and run **Decisions: Classify active note** (or click the status bar item).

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
- **`triage_mode:`** — Fallback action below threshold (`skip_flags` | `write_flags` | `apply_best_guess`), configurable globally, per-ruleset, or per-field (`field → ruleset → root → plugin setting`). Also editable per field in Step 1 of the bulk **Dry-run preview**.
- **`exclude` / `where` / `exclude_where`** — Filter matching notes by path globs, frontmatter conditions, or date windows (see below).

### Filtering Notes (`exclude`, `where`, `exclude_where`)

You can restrict which notes match a ruleset at the root level (applies to every ruleset) and/or inside an individual ruleset. Write frontmatter conditions as `<field>: { <operator>: <value> }`:

```yaml
my-ruleset:
  glob: "Notes/**/*.md"
  version: 1
  exclude:
    - "Notes/Templates/**"
  where:
    $date:
      on_or_after: "-30d"
    reviewed:
      eq: false
    status:
      in: ["draft", "active"]
    summary:
      exists: false
  exclude_where:
    tags:
      contains: "private"
```

| Category | Operators |
| --- | --- |
| Equality & sets | `eq`, `not_eq`, `in`, `not_in` |
| Lists & tags | `contains`, `contains_any`, `not_contains`, `not_contains_any` |
| Presence | `exists` (`true` or `false`) |
| Numbers | `lt`, `lte`, `gt`, `gte` |
| Dates | `before`, `on_or_before`, `after`, `on_or_after` |

- **Combining clauses:** `exclude` globs are unioned (global + ruleset); `where` conditions are **ANDed** (every global and ruleset condition must pass); `exclude_where` conditions are **ORed** (any match excludes the note).
- **Missing-property behavior:** In `where`, missing properties **fail closed** (the note is excluded) except for `exists: false`, `not_contains`, and `not_contains_any`. In `exclude_where`, missing properties **fail open** (never exclude the note).
- **Virtual date keys:** Use `$date` (filename `YYYY-MM-DD` → frontmatter `date` / `file-created` / `created` → file mtime), `$filename_date`, or `$mtime`. Date values accept ISO dates (`"2026-01-01"`), `"today"`, `"yesterday"`, and relative offsets like `"-7d"`, `"-30d"`, `"-2w"`, `"-3m"`, or `"-1y"`.
- **Value normalization:** `eq` compares booleans strictly (`eq: true` / `eq: false`), numbers numerically, and strings after normalization — `tags` strips leading `#` and compares case-insensitively, and wikilinks (`[[Target#Heading|Alias]]`) normalize to `Target`.

### Chaining Rulesets (Inferred Dependencies)

There is **no** `depends_on:` key. Dependencies are inferred automatically whenever one ruleset's fail-closed `where:` clause references a frontmatter field produced under another ruleset's `fields:`.

```yaml
publish-guard:
  description: "Stage 1: flags private or confidential details."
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
  description: "Stage 2: runs only after publish-guard clears a note."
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

When notes match `publish-ready`'s glob but are missing `publish-guard`'s fields:
- The ruleset popover shows a **Needs backfill** badge (or **`+N backfill`** when some notes are already ready) and changes the button to **Backfill…**.
- The bulk run modal reports how many notes are waiting on upstream prerequisites and offers **Include prerequisite: `publish-guard`** to run stages in topological order (`publish-guard → publish-ready`).
- In **Settings → Decisions → YAML templates**, open the **Filters** tab, the **Chained** tab, or the **Operators & dependency rules** reference right inside Obsidian.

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

- **Run ruleset…** — Launch bulk classification or backfill for a chosen ruleset (or all). Configure sample size (default `10`; presets `5 / 10 / 20 / 50 / 100 / All`), missing-field-only targeting, existing-value handling, and force re-evaluation. When **Preview before applying to multiple notes** is enabled (default), opens the interactive review modal with per-field confidence tuning, per-field fallback overrides, prerequisite backfill diagnostics & chained multi-stage backfills, adaptive parallel concurrency (steps down on HTTP 429), paginated lazy diffs, Markdown report export, and a stale-edit guard.
- **Classify active note** — Evaluate the current note and inspect probabilities and proposed patches before writing.
- **Open ruleset note** — Open the configured ruleset note or YAML file.
- **Initialize ruleset** — Create a starter `decision-plugin.md` (or `.yaml`) file if missing.

## Agent Skill & Obsidian CLI

The plugin bundles a single-source-of-truth Agent Skill ([`skills/obsidian-decisions/SKILL.md`](./skills/obsidian-decisions/SKILL.md)) directly into `main.js`.

- **Install in your vault:** Click **Install / Update skill** in **Settings → Decisions → Agent & CLI integration** (or run `obsidian decisions:install-skill`). This writes `.agents/skills/obsidian-decisions/SKILL.md` so AI agents auto-discover it vault-wide.
- **Copy to clipboard:** Click **Copy skill** to paste the instructions into another agent.
- **Obsidian CLI commands** (registered via `registerCliHandler`; run serially):
  - `obsidian decisions:help [format=markdown|json]` — Returns live vault config (`rulesetPath`, `model`, loaded rulesets) plus the bundled Agent Skill.
  - `obsidian decisions:validate [format=text|json]` — Validates your configured ruleset note or YAML file.
  - `obsidian decisions:dry-run path="<note.md>" [force=true] [fields=a,b] [existing=respect_rules|review_overwrites|overwrite_changed] [changed_only=true] [ignore-filters=true] [format=text|json]` — Runs a non-destructive single-note dry run and returns probabilities + unified diff.
  - `obsidian decisions:apply path="<note.md>" | ruleset="<id>" [fields=a,b] [force=true] [existing=respect_rules|overwrite_changed] [limit=20] [confirm=true] [format=text|json]` — Applies evaluations with confirmation guards (`confirm=true` required for ruleset runs or `existing=overwrite_changed`).
  - `obsidian decisions:install-skill` — Installs or refreshes `.agents/skills/obsidian-decisions/SKILL.md`.

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
```

See [AGENTS.md](./AGENTS.md) for architecture and sandbox testing notes.
