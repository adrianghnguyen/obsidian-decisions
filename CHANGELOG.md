# Changelog

## [Unreleased]

## 0.17.0

Stable release promoting `0.17.0-beta.1`: adds composable runtime `where`, `where_mode`, and `time_range` CLI filter parameters for `decisions:dry-run` and `decisions:apply`.

- **Runtime `where` & `where_mode` CLI flags (`decisions:dry-run` and `decisions:apply`):** Supports JSON `where` clauses (validated with `validateFilterClause`) plus `where_mode=and` (default, strictly narrows even on the same property), `replace` (swaps global and ruleset `where`), and `ignore` (drops global and ruleset `where` for historical backfills while keeping `decisions_state` stamps, `decisions_skip`, `exclude`, and `exclude_where` intact).
- **Quoting-free bulk date windows (`decisions:apply ruleset=...`):** Adds `time_range=all|last_7d|last_30d|last_90d|this_year|<from>..<to>`, `date_source=auto|filename|frontmatter|mtime`, and `date_field=<property>` wrapping `runBulkDryRun`'s existing `timeRange` option.
- **Docs, bundled Agent Skill & tests:** Updates `README.md`, `skills/obsidian-decisions/SKILL.md` (including Windows PowerShell 5.1 quoting note), and `agent-skill.ts` CLI usage, plus unit tests in `cli-handlers.test.ts` and `runner-filters.test.ts`.

## 0.17.0-beta.1

Adds composable runtime `where`, `where_mode`, and `time_range` CLI filter parameters for `decisions:dry-run` and `decisions:apply`.

- **Runtime `where` & `where_mode` CLI flags (`decisions:dry-run` and `decisions:apply`):** Supports JSON `where` clauses (validated with `validateFilterClause`) plus `where_mode=and` (default, strictly narrows even on the same property), `replace` (swaps global and ruleset `where`), and `ignore` (drops global and ruleset `where` for historical backfills while keeping `decisions_state` stamps, `decisions_skip`, `exclude`, and `exclude_where` intact).
- **Quoting-free bulk date windows (`decisions:apply ruleset=...`):** Adds `time_range=all|last_7d|last_30d|last_90d|this_year|<from>..<to>`, `date_source=auto|filename|frontmatter|mtime`, and `date_field=<property>` wrapping `runBulkDryRun`'s existing `timeRange` option.
- **Docs, bundled Agent Skill & tests:** Updates `README.md`, `skills/obsidian-decisions/SKILL.md` (including Windows PowerShell 5.1 quoting note), and `agent-skill.ts` CLI usage, plus unit tests in `cli-handlers.test.ts` and `runner-filters.test.ts`.

## 0.16.0

Simplifies **Bulk run speed** into clean plan-based presets, lowers the parallel threshold from 200 to 10 notes, adds proactive per-minute request and token pacing, and refines progress-modal pacing and slowdown copy.

- **Simplified Bulk run speed presets:** Replaces the old concurrency and threshold controls with a single **Bulk run speed** dropdown: `Fast — Paid Tier 1 (recommended)` (up to 24 notes at a time, 3,600 req/min & 2.4M tokens/min), `Standard — Free tier` (up to 4 notes at a time, 160 req/min & 40k tokens/min), and `Custom…` (`Notes at a time`: 1–48; `Rate-limit pacing`: Paid Tier 1, Free tier, or Off). Legacy `bulkConcurrency` and `bulkParallelThreshold` keys are stripped on load.
- **10-note parallel threshold:** Automatically runs parallel workers on batches of `10+` notes (down from `200`) for both Preview (dry run) and Bulk Apply.
- **Proactive RPM & estimated-TPM pacer:** Adds a rolling 60-second request and estimated-token budget gate to `AdaptiveConcurrencyPool` (non-deadlocking on oversized notes) to stay ~20% under API limits.
- **Clearer progress-modal pacing & rate-limit copy:** Shows `· N at a time` consistently with a muted `(pacing)` note when long notes briefly wait on the per-minute budget, and updates the retry label to `"Google asked to slow down"`.

## 0.15.2

Stable release promoting `0.15.2-beta.1`: defaults **Randomize** ON in Bulk classify and syncs the **Time range** description with the toggle state.

- **Default `Randomize` ON in Bulk classify:** Starts sample previews shuffled for broader rule testing; turn off **Randomize** inline next to **Sample size** for predictable order.
- **Dynamic **Time range** hint:** Updates the **Time range** description live based on whether **Sample size** and **Randomize** are active so it no longer promises newest-first order while shuffling.

## 0.15.2-beta.1

- **Default `Randomize` ON in Bulk classify:** Starts sample previews shuffled for broader rule testing; turn off **Randomize** inline next to **Sample size** for predictable order.
- **Dynamic **Time range** hint:** Updates the **Time range** description live based on whether **Sample size** and **Randomize** are active so it no longer promises newest-first order while shuffling.

## 0.15.0

Stable release promoting `0.15.0-beta.1` (and `0.14.2-beta.1`–`beta.5`): Obsidian Bases-style `file.date` / `file.filename_date` / `file.mtime` keys (breaking change), broadened default date lookup with optional root `date_fields`, interactive copy-pasteable Filter & chaining guide, full plain-English UI copy pass for first-time Obsidian users, and `AGENTS.md` doc-sync rules.

- **Obsidian Bases `file.*` date keys (breaking change):** Replaces `$date`, `$filename_date`, and `$mtime` with `file.date`, `file.filename_date`, and `file.mtime` (no `$` aliases; legacy keys fail validation with a clear migration error). Skips `file.*` keys in dependency inference and rejects `file.*` / `$*` inside `date_fields`.
- **Broadened `file.date` defaults & root `date_fields`:** Expands `DEFAULT_AUTO_DATE_FIELDS` to `["date", "created", "file-created", "created_at", "date_created"]`, adds validated root-level `date_fields` YAML support, and removes hardcoded `"file-created"` default from the Bulk modal **Note Property** input.
- **Rule templates & interactive Filter & chaining guide:** Adds plain-English inline comments across all 8 templates, **Chained** two-stage example (`has_private_info` / `has_work_secrets`), 22 clickable copy-pasteable chips with self-explanatory labels (`eq (equals)`, `lte (<=)`, `file.date (auto)`, `exclude_where (skip if)`, `chain rules`), `Copy block` button, and WAI-ARIA Tabs navigation.
- **Full novice-friendly UI copy & docs sync:** Standardizes on **Preview**, **Properties**, **Create starter rules**, **Waiting on rule / Run earlier rule…**, **Bulk run speed**, and **When AI isn't confident** across Settings, popover, modals, commands, notices, `README.md`, example rulesets, and `SKILL.md`. Adds user-facing doc-sync constraint to `AGENTS.md`.

## 0.15.0-beta.1

**Breaking change:** Replaces `$date`, `$filename_date`, and `$mtime` with Obsidian Bases-style `file.date`, `file.filename_date`, and `file.mtime` (no `$` alias support), and enforces keeping user-facing docs and in-plugin UI help in sync in `AGENTS.md`.

- **Obsidian Bases `file.*` date keys (`src/core/filter.ts`, `src/core/dependencies.ts`, `src/core/ruleset-schema.ts`):** Switched built-in date filter keys to `file.date`, `file.filename_date`, and `file.mtime`. Legacy `$date` / `$filename_date` / `$mtime` keys now fail validation with a clear migration error suggesting `file.*`. Updated `dependencies.ts` to skip `file.*` built-in keys and `validateDateFields` to reject `file.*` (and `$*`) entries in `date_fields`.
- **`AGENTS.md`, templates, docs & tests (`AGENTS.md`, `src/plugin/settings.ts`, `README.md`, `skills/obsidian-decisions/SKILL.md`, `src/core/__tests__/filter.test.ts`, `src/core/__tests__/dependencies.test.ts`, `src/core/__tests__/ruleset-schema.test.ts`, `src/plugin/__tests__/yaml-templates.test.ts`):** Added the rule requiring user-facing docs and plain-English in-plugin UI copy updates whenever external behavior or schema changes, updated all templates/chips/docs/skill to `file.*`, and added tests verifying legacy `$*` rejection.

## 0.14.2-beta.5

Broadens `$date`'s default Property fallback list and adds optional root-level `date_fields` customization in the rules note (no new Settings UI clutter).

- **Broadened `$date` defaults & root `date_fields` (`src/core/types.ts`, `src/core/ruleset-schema.ts`, `src/core/filter.ts`, `src/plugin/runner.ts`, `src/plugin/bulk-modals.ts`):** Expanded `DEFAULT_AUTO_DATE_FIELDS` to `["date", "created", "file-created", "created_at", "date_created"]`, added validated root-level `date_fields` array support (frontmatter or single YAML block, no `$`-prefixed entries, deduplicated), threaded `config.date_fields` through `evaluateRulesetEligibility`, `evaluateRulesetEligibilityDetailed`, `matchesBulkTimeRange`, and `resolveNoteDateUtc`, and changed the Bulk modal **Note Property** input from hardcoded `"file-created"` to empty with a dynamic placeholder/hint.
- **Docs & tests (`src/plugin/settings.ts`, `README.md`, `skills/obsidian-decisions/SKILL.md`, `src/core/__tests__/filter.test.ts`, `src/core/__tests__/ruleset-schema.test.ts`):** Updated `Time range` template, `$date (auto)` chip, README, and Agent Skill with `date_fields` examples and added full unit test coverage.

## 0.14.2-beta.4

Makes rule templates and filter chips self-explanatory at a glance and clearly explains how the `$date` shortcut resolves dates.

- **Plain-English chip labels (`src/plugin/settings.ts`):** Added inline hints directly on cryptic chips (`eq (equals)`, `not_eq (not equal)`, `in (one of)`, `not_in (none of)`, `exists (blank or filled)`, `lt (<)`, `lte (<=)`, `gt (>)`, `gte (>=)`, `$date (auto)`, `$filename_date (filename)`, `$mtime (last edited)`, `exclude_where (skip if)`) and opened every chip's copyable YAML block with a plain-English `#` comment.
- **Annotated rule templates & `$date` explanation (`src/plugin/settings.ts`, `src/plugin/settings-tab.ts`, `README.md`):** Added line-by-line plain-English comments across `Ruleset`, `Yes / No`, `Choice`, `Score`, `Auto-tags`, `Filters`, `Time range`, and `Chained` (replacing `contains_pii` / `work_confidential` with `has_private_info` / `has_work_secrets`), removed noisy `triage_mode` override clutter from field templates, clearly documented that `$date` is a built-in shortcut (1. filename `YYYY-MM-DD`, 2. `date` / `file-created` / `created` Properties, 3. last edited date), and simplified the 3 bottom guide tips.

## 0.14.2-beta.3

Rewrites user-facing UI text and documentation in plain English for first-time Obsidian users without changing any YAML schema keys, CLI commands, or command IDs.

- **Consistent novice-friendly vocabulary across all screens (`src/plugin/settings.ts`, `src/plugin/settings-tab.ts`, `src/plugin/ruleset-popover.ts`, `src/plugin/bulk-modals.ts`, `src/plugin/preview-modal.ts`, `src/plugin/file-suggest.ts`, `src/main.ts`, `styles.css`):** Standardized on **Preview** (replacing *dry run*), **Properties / property** (replacing *frontmatter / fields*), **Create starter rules** (replacing *Init / Initialize / Create example*), **Waiting on rule / Run earlier rule… / step / skipped by filters** (replacing *Backfill / Prerequisite / Stage / Glob / disqualified*), and **When AI isn't confident** (`Leave blank`, `Flag for review`, `Apply best guess`).
- **Settings, guide & starter note:** Renamed **Bulk concurrency** → **Bulk run speed** (`1 at a time (slowest, safest)` / `Auto (faster for 200+ notes)`), removed literal backticks from setting descriptions, labeled **AI assistants & command line (optional)**, renamed **Operators & dependency rules** → **Filter & chaining guide** (`chain rules` chip, `Copy block` with steady width, `aria-live="polite"` meta, 3 short plain-English tips), and added explanatory comments to `STARTER_RULESET_MARKDOWN`.
- **Docs & examples (`README.md`, `Decisions Rules.example.md`, `decisions.example.yaml`, `src/plugin/__tests__/yaml-templates.test.ts`):** Synced Quickstart, Commands, **Choosing Which Notes a Rule Checks**, and **Running Rules in Order (Chaining)** to the new plain-English labels.

## 0.14.2-beta.2

Adds interactive, copy-pasteable YAML example chips inside the Settings **Operators & dependency rules** disclosure without crowding the Settings tab.

- **Interactive chip-to-example preview (`src/plugin/settings.ts`, `src/plugin/settings-tab.ts`, `styles.css`):** Exported `YAML_OPERATOR_REFERENCE_GROUPS` covering all 17 filter operators, 3 virtual date keys (`$date`, `$filename_date`, `$mtime`), `exclude_where`, and `inferred dep` (22 chips total). Clicking any chip swaps a single compact preview box showing its semantic badge (`fails closed`, `passes if missing`, `ORed · fails open`, `auto-inferred`), 1-line note, selectable YAML block (`user-select: text`), and one-click `Copy` button (`Copied!` + `Notice`). Pre-selects `eq` on open so interactivity is immediately clear.
- **Schema tests (`src/plugin/__tests__/yaml-templates.test.ts`):** Validates every operator and dependency chip snippet against `parseRulesetDocument`.

## 0.14.2-beta.1

Documents `where` / `eq` eligibility filters and automatically inferred rule dependencies across Settings, README, example rulesets, and the bundled Agent Skill.

- **In-plugin Settings YAML templates (`src/plugin/settings.ts`, `src/plugin/settings-tab.ts`, `styles.css`):** Added `eq` and missing-property comments to the **Filters** tab, added a **Chained** two-stage ruleset template (`publish-guard` → `publish-ready`, no `depends_on` key), added a collapsible **Operators & dependency rules** reference disclosure (with grouped operator pills, missing-field/normalization semantics, and dependency rules), tightened tabs onto one row, added `max-height: 360px` on `.decisions-yaml-code` with zero horizontal clipping on **Chained**, and completed WAI-ARIA Tabs semantics (roving `tabindex`, Arrow/Home/End keys, `tabpanel`/`aria-labelledby`, `:focus-visible`).
- **Docs, examples, skill & tests (`README.md`, `Decisions Rules.example.md`, `decisions.example.yaml`, `skills/obsidian-decisions/SKILL.md`, `src/plugin/__tests__/yaml-templates.test.ts`):** Added dedicated **Filtering Notes** and **Chaining Rulesets (Inferred Dependencies)** sections with operator tables, virtual date keys, normalization rules, and a `publish-ready` chained example verified by unit tests.

## 0.14.0

Stable release promoting `0.14.0-beta.1`: bulk-first Style C status-bar popover, Step 1 dynamic swimlane label widths, Step 3 right-column-scoped filters with stretched note content, stronger dot-clicked active-row highlight, and UX Functional Reviewer fixes.

- **Bulk-first status-bar popover (Style C):** Vault-wide header (`N rulesets · M pending` / `all up to date`), compact horizontal ruleset cards with a single CTA (`Bulk classify` high-contrast for pending, quiet for up-to-date, orange for `Backfill…`), bottom docked **"This note"** bar (`Preview` + `Apply` when pending, `Preview` only when up to date, `Preview anyway` when filtered/opted out, hidden when no match), and flex-column docking for `RulesetPickerModal`.
- **Step 1 & Step 3 review polish:** Dynamic `--decisions-swim-label-w` (`56px`–`180px`) aligned across lanes, header, overlay, and axis with proper ellipsis + tooltip; Step 3 filters and active value pill scoped directly above the right-hand file list (all 4 filter pills on one row) with clean filename wrapping; stretched **Note content (what the AI read)** flush with the split grid; and upgraded dot-click selection to clear `valueFilter`, scroll via `scrollIntoView({ block: "nearest" })`, and pulse a crisp `--text-accent` border/tint highlight.

## 0.14.0-beta.1

Refocuses the status-bar popover around bulk classification with a bottom docked "This note" bar (Style C), fixes Step 1 swimlane label clipping, scopes Step 3 filters directly above the file list, improves active-row visibility when clicking histogram dots, and stretches the "Note content" box to align with the split grid.

- **Bulk-first status-bar popover (`src/plugin/ruleset-popover.ts`, `src/main.ts`, `styles.css`):** Updated the popover header to show vault-wide status (`N rulesets · M pending` / `all up to date`). Replaced per-card `Preview`/`Apply`/disabled buttons with compact horizontal cards featuring a single CTA (`Bulk classify` or `Backfill…`, styled high-contrast for pending vs. quiet for up-to-date vs. orange for backfill) and added a minimalist **Style C** docked **"This note"** bar above the footer (with `Preview` + `Apply` when pending, `Preview` only when all matches are up to date, `Preview anyway` when filtered/opted out, and hidden when no ruleset matches). Added flex-column docking for `RulesetPickerModal` and descriptive tooltips/ARIA labels.
- **Step 1 Value Swimlanes (`src/plugin/bulk-modals.ts`, `styles.css`):** Computed `--decisions-swim-label-w` dynamically (`56px`–`180px`) and aligned the spatial header, draggable cutoff overlay, x-axis, and captions so long enum labels (`minor_edit_required`, `rough_draft`) render in full and truncate cleanly with ellipsis + tooltip beyond `180px`.
- **Step 3 split layout, dot highlight & note content (`src/plugin/bulk-modals.ts`, `styles.css`):** Moved Step 3 filter buttons and the active value filter pill directly above the right-hand file list inside `.decisions-file-column` (tightened so all four filter pills sit on one row), switched `.decisions-file-path` from `word-break: break-all` to `overflow-wrap: break-word` with wrapping row headers, stretched the left **Note content (what the AI read)** box flush to the bottom of the split grid, and upgraded dot-click selection to clear `valueFilter`, call `scrollIntoView({ block: "nearest" })`, and pulse a high-contrast `--text-accent` border/tint highlight on `.decisions-file-row.is-active`.

## 0.13.0

Stable release promoting `0.13.0-beta.1` and `0.13.0-beta.2`: per-field fallback mode (`triage_mode`) with ruleset-default inheritance, information gestalt grouping across the bulk launch modal and Settings tab, clickable Step 2 value filtering/sorting, and UX review polish fixes.

- **Per-field `triage_mode` & inheritance (`0.13.0-beta.1`):** Added optional `triage_mode` on `noul`, `choice`, and `score` field rules (`field -> ruleset -> root -> plugin setting` precedence), scoped Step 1 fallback controls with `Use ruleset default` reset, combined threshold + fallback persistence in the Reset/Save bar and footer checkbox, fixed `Ruleset default` target slice bug, removed the redundant popover info icon, and updated YAML templates, CLI metadata, and the bundled Agent Skill.
- **Bulk launch modal & Settings tab gestalt (`0.13.0-beta.2`):** Grouped `BulkRunConfigModal` into four visual regions (**Scope**, **Which notes to include**, **Write behavior**, and **Run mode** with caution tint), combined **Time range**, custom **From / To** dates, and **Date source** into one attached sub-panel, dimmed subsumed re-check toggles when `force` is on, preserved scroll position and input focus across re-renders, and split **Automation & multi-device safety** into **Classification defaults**, **Auto-run on edit**, and **Bulk runs** with nested child sub-rows and `inputmode="numeric"`.
- **Clickable Step 2 values & accessibility (`0.13.0-beta.2`):** Added `getWrittenFieldConfidence` (exact 1:1 parity with `summarizeBulkFieldOverviews`), made Step 2 **Values chosen** chips and bar segments clickable filters that sync Step 1 and filter Step 3 lowest-confidence first with a wrap-safe dismissible pill and combined-filter empty-state actions, fixed nested `role="button"` ARIA structure, unclipped active segment rings with a `2px` gap, and styled resting value chips as clickable pills.

## 0.13.0-beta.2

Refines information gestalt across the bulk dry-run launch modal and Settings tab, adds clickable Step 2 value filtering/sorting in bulk review, and addresses findings from an independent UX functional review.

- **Bulk launch modal gestalt (`src/plugin/bulk-modals.ts`, `styles.css`):** Grouped settings into four visual regions (**Scope**, **Which notes to include**, **Write behavior**, and **Run mode** with caution tint when skipping dry run). Combined **Time range**, custom **From / To** dates, and **Date source** (+ inline frontmatter property input with default hint) into one attached sub-panel, dimmed subsumed re-check toggles when **Re-check already processed notes** is enabled, and preserved scroll position and input focus across re-renders.
- **Settings tab gestalt (`src/plugin/settings-tab.ts`, `styles.css`):** Split **Automation & multi-device safety** into **Classification defaults**, **Auto-run on edit** (with **Wait after editing** attached as a nested child sub-row), and **Bulk runs** (with **Parallel threshold** nested beneath **Bulk concurrency** when set to `Auto`). Added `inputmode="numeric"` to numeric inputs.
- **Clickable Step 2 values (`src/core/diff.ts`, `src/plugin/bulk-modals.ts`, `styles.css`):** Added `getWrittenFieldConfidence` (exact 1:1 predicate parity with `summarizeBulkFieldOverviews`) and made Step 2 **Values chosen** chips and bar segments clickable filters that sync Step 1 to the property, filter Step 3 to matching notes sorted lowest-confidence first, show a wrap-safe dismissible filter pill, and display clear combined-filter empty-state actions.
- **Accessibility & visual polish:** Removed nested `role="button"` from `.decisions-overview-row` (moving keyboard button semantics to `.decisions-overview-col-prop`), fixed clipped active bar segment rings by removing `overflow: hidden` with a `2px` segment gap, styled resting value chips as clickable pills, and raised dimmed subsumed-toggle opacity for readability.

## 0.13.0-beta.1

Adds per-field fallback behavior (`triage_mode`) with ruleset-default inheritance, fixes the `Ruleset default` target slice bug, removes the redundant info icon in the Ruleset Popover, and updates YAML templates, examples, CLI metadata, and the bundled Agent Skill.

- **Per-field `triage_mode` schema & evaluator (`src/core/types.ts`, `src/core/ruleset-schema.ts`, `src/core/evaluator.ts`, `src/core/diff.ts`):** Added optional `triage_mode` on `noul`, `choice`, and `score` field rules (`field -> ruleset -> root -> plugin setting` precedence), `FieldEvaluation.fieldTriageMode`, surgical `updateRulesetTriageModeInDocument` (supporting set and `null` reset to inherit), and extended `applyTriageMode` / `applyDefaultTriageModes` with per-field and per-ruleset override maps.
- **Bulk dry-run preview & persistence (`src/plugin/runner.ts`, `src/plugin/bulk-modals.ts`, `styles.css`):** Scoped Step 1's fallback dropdown to the active field pill (`Fallback for <field> (below threshold)` with `Use ruleset default`) or `Ruleset default`, updated chart shading/dots/counts per active target, added uniform/mixed fallback chips in the summary bar and per-row fallback badges in Step 2, combined threshold + fallback changes in the Reset/Save bar and footer save checkbox, threaded overrides through **Apply dry run + remaining**, right-aligned the inline fallback dropdown, and fixed `selectedThresholdTarget.slice(8)` → `.slice(9)` for `Ruleset default`.
- **Popover polish (`src/plugin/ruleset-popover.ts`):** Removed the redundant `(i)` tooltip icon next to the ruleset version when the ruleset description is already shown inline on the card.
- **Templates, settings, CLI & Agent Skill:** Updated `decisions.example.yaml` (removed invalid `flag_above` entries), `Decisions Rules.example.md`, `src/plugin/settings.ts` starter rulesets & YAML snippet templates, `src/plugin/settings-tab.ts`, `src/plugin/cli-handlers.ts` (`ignore-filters` param), `src/plugin/agent-skill.ts`, `skills/obsidian-decisions/SKILL.md`, `README.md`, and `AGENTS.md`. Added schema validation coverage in `yaml-templates.test.ts`.

## 0.11.0

Stable release promoting `0.11.0-beta.1`: pending-aware bulk preflight UI, opt-in missing-field targeting, and non-redundant Ruleset Popover pending badges.

- **Pending-aware preflight (`src/plugin/runner.ts`):** Extended `getRulesetPreflight` (frontmatter-only, zero disk reads) to partition eligible notes into `unseen`, `ruleChanged`, `missingFields`, `upToDate`, and `pending`, populate `sampleItems` from pending notes only with per-note reason tags, and report `hasBodyHashTracking`.
- **Opt-in missing-field targeting:** Added `includeMissingFields` to `BulkRunOptions`, `evaluateFile`, `runBulkDryRun`, and `runBulkApply` so already-stamped notes with blank target fields can be re-checked without forcing all notes.
- **Bulk Classify modal preflight (`src/plugin/bulk-modals.ts`):** Compact headline (`N notes to classify` / `All N matching notes are up to date`), muted `up to date · matching` summary, non-zero reason pills (including `N file(s) since rule change`), expandable sample list with ellipsis-truncated paths and right-aligned reason pills, live-updating **Include notes with missing fields** toggle, and pending-driven CTA (`Check for edited notes` when 0 pending and body-hash tracking is enabled).
- **Ruleset Popover (`src/plugin/ruleset-popover.ts`):** Replaced total matching badge with `N pending` / `Up to date` (with `N pending of M matching notes` tooltip) and removed the redundant count from the `Bulk classify` button.

## 0.11.0-beta.1

Updated bulk preflight UI and Ruleset Popover to focus on pending work instead of total folder matches, and added an opt-in toggle to re-check stamped notes with missing target fields.

- **Pending-aware preflight (`src/plugin/runner.ts`):** Extended `getRulesetPreflight` (frontmatter-only, zero disk reads) to partition eligible notes into `unseen`, `ruleChanged`, `missingFields`, `upToDate`, and `pending`, populate `sampleItems` from pending notes only with per-note reason tags, and report `hasBodyHashTracking`. Fixed eligibility check to evaluate `eligibleMatched` so excluded rulesets do not pollute counts.
- **Opt-in missing-field targeting:** Added `includeMissingFields` to `BulkRunOptions`, `evaluateFile`, `runBulkDryRun`, and `runBulkApply` so already-stamped notes with blank target fields can be re-evaluated without forcing all notes.
- **Bulk Classify modal preflight (`src/plugin/bulk-modals.ts`):** Replaced the flat funnel sentence with a compact headline (`N notes to classify` / `All N matching notes are up to date`), muted `up to date · matching` summary, non-zero reason pills (including `N file(s) since rule change`), expandable sample list with ellipsis-truncated paths and right-aligned reason pills, live-updating **Include notes with missing fields** toggle, and pending-driven CTA (`Check for edited notes` when 0 pending and body-hash tracking is enabled).
- **Ruleset Popover (`src/plugin/ruleset-popover.ts`):** Replaced total matching badge with `N pending` / `Up to date` (with `N pending of M matching notes` tooltip) and removed the redundant count from the `Bulk classify` button.

## 0.10.0

Stable release promoting `0.10.0-beta.1`: bounded adaptive bulk concurrency (`Auto` at `200+` notes by default), serialized frontmatter writes, stop-early/resume recovery UX, and `"Perform dry run"` wording.

- **Adaptive concurrency pool (`src/core/concurrency.ts`):** Added `AdaptiveConcurrencyPool` with a shared `429` pause gate, burst-debounced AIMD step-down (halves once per active pause window and ramps back up after sustained clean responses), deterministic output ordering, and immediate cross-worker abort on fatal errors or cancellation.
- **Settings:** Added **Bulk concurrency** (`Auto` / `1` / `2` / `4` / `6` / `8`, default `Auto`) and **Parallel threshold (notes)** (default `200`, live-updates dropdown option text and description when edited).
- **Two-stage parallel bulk runs:** Refactored `runBulkDryRun` and `runBulkApply` to pre-filter locally (Stage 1) and evaluate API calls through `AdaptiveConcurrencyPool` (Stage 2) while strictly serializing `processFrontMatter` writes via a promise chain so completed notes are stamped immediately for safe resume.
- **Recovery UX & wording:** Replaced `"Run dry run"` with `"Perform dry run"` in bulk launch modal and CLI help; added live `· N parallel` progress indicator; kept parallel retry countdowns intact when another worker completes; matched `BulkReviewModal` stopped-early banner instructions to the exact footer button label; and added explicit resume instructions to `BulkApplyProgressModal` notices.

## 0.10.0-beta.1

Added bounded adaptive bulk concurrency (`Auto` at `200+` notes by default), serialized frontmatter writes, clearer stop-early/resume recovery UX, and non-redundant dry-run wording.

- **Adaptive concurrency pool (`src/core/concurrency.ts`):** Added `AdaptiveConcurrencyPool` with a shared `429` pause gate, burst-debounced AIMD step-down (halves once per active pause window and ramps back up after sustained clean responses), deterministic output ordering, and immediate cross-worker abort on fatal errors or cancellation.
- **Settings:** Added **Bulk concurrency** (`Auto` / `1` / `2` / `4` / `6` / `8`, default `Auto`) and **Parallel threshold (notes)** (default `200`, dynamically updates the dropdown label and description when edited).
- **Two-stage parallel bulk runs:** Refactored `runBulkDryRun` and `runBulkApply` to pre-filter locally (Stage 1) and evaluate API calls through `AdaptiveConcurrencyPool` (Stage 2) while strictly serializing `processFrontMatter` writes via a promise chain so completed notes are stamped immediately for safe resume.
- **Recovery UX & wording:** Replaced `"Run dry run"` with `"Perform dry run"` in bulk launch modal and CLI help; added live `· N parallel` progress indicator; kept parallel retry countdowns intact when another worker completes; matched `BulkReviewModal` stopped-early banner instructions to the exact footer button label; and added explicit resume instructions to `BulkApplyProgressModal` notices.

## 0.9.0

Stable release promoting `0.9.0-beta.1`: graceful Gemini Decisions API failure handling with abortable retries, bulk early-stop with partial results, live retry countdown UI, and a serialized auto-run queue.

- **Client error classification & abortable retries:** Added structured `DecisionsApiError`, `DecisionsAbortError`, case-insensitive `Retry-After` (seconds & HTTP-date) and Google `RetryInfo.retryDelay` parsing, daily/spend/billing `QuotaFailure` detection vs retryable RPM/TPM `429`s, a 60s server-delay fail-fast cap, and exponential backoff with jitter on `429`/`408`/`5xx`/network errors.
- **Bulk early-stop & partial results:** Stopped `runBulkDryRun`, `runBulkApply`, and `runIncrementalCatchUp` immediately on `auth` (`401`/`403`) or `quota_exhausted` errors, or after 2 consecutive retry-exhausted transient failures (counter resets on success), preserving already-evaluated/applied notes with `stoppedReason`.
- **UI & CLI feedback:** Added a cancellable 1s retry countdown inside `BulkDryRunProgressModal` and `BulkApplyProgressModal`, a `stoppedReason` banner and partial-results title in `BulkReviewModal`, detailed early-stop notices in `BulkApplyProgressModal`, status-bar retry text for single-note runs, and `stoppedReason` in bulk CLI `decisions:apply` text/JSON outputs.
- **Serialized auto-run queue:** Added `AutoRunQueue` to serialize background auto-classification strictly FIFO (deduplicated by note path), clear the current burst with a single `Notice` on fatal errors, and abort in-flight work cleanly on plugin unload.

## 0.9.0-beta.1

Added graceful API failure handling with abortable retries, bulk early-stop with partial results, live retry countdown UI, and a serialized auto-run queue.

- **Client error classification & abortable retries:** Added structured `DecisionsApiError` (`kind`, `retryable`, `retryAfterMs`, `rawMessage`), `DecisionsAbortError`, case-insensitive `Retry-After` (seconds & HTTP-date) and Google `RetryInfo.retryDelay` parsing, daily/spend/billing `QuotaFailure` detection vs retryable RPM/TPM `429`s, a 60s server-delay fail-fast cap, and exponential backoff with jitter on `429`/`408`/`5xx`/network errors.
- **Bulk early-stop & partial results:** Stopped `runBulkDryRun`, `runBulkApply`, and `runIncrementalCatchUp` immediately on `auth` (`401`/`403`) or `quota_exhausted` errors, or after 2 consecutive retry-exhausted transient failures (counter resets on success), preserving already-evaluated/applied notes with `stoppedReason`.
- **UI & CLI feedback:** Added a cancellable 1s retry countdown inside `BulkDryRunProgressModal` and `BulkApplyProgressModal`, a `stoppedReason` banner and partial-results title in `BulkReviewModal`, detailed early-stop notices in `BulkApplyProgressModal`, status-bar retry text for single-note runs, and `stoppedReason` in bulk CLI `decisions:apply` text/JSON outputs.
- **Serialized auto-run queue:** Added `AutoRunQueue` to serialize background auto-classification strictly FIFO (deduplicated by note path), clear the current burst with a single `Notice` on fatal errors, and abort in-flight work cleanly on plugin unload.
- **Simulated tests:** Added deterministic unit tests covering retry/backoff, `Retry-After`/`RetryInfo`, quota vs RPM classification, abort-during-sleep, bulk early-stop & circuit breaker, and auto-run serialization.

## 0.8.1

Stable release promoting `0.8.1-beta.1`: inline **Randomize** sample toggle inside the **Sample size** row of the **Bulk classify** setup modal.

- Moved the **Randomize** toggle and clickable label inline into the **Sample size** `Setting` row when running a capped dry run, with the shuffle explanation in the toggle tooltip and row description.
- Added responsive flex-wrap styling (`.decisions-sample-size-control`, `.decisions-inline-toggle`, `.decisions-inline-toggle-label`) in `styles.css`.

## 0.8.1-beta.1

Moved the **Randomize sample** toggle inline into the **Sample size** row in the **Bulk classify** setup modal.

- Moved the **Randomize** toggle and clickable label into the **Sample size** `Setting` row when running a capped dry run, with the shuffle explanation moved to the toggle tooltip and row description.
- Added responsive flex-wrap styling (`.decisions-sample-size-control`, `.decisions-inline-toggle`, `.decisions-inline-toggle-label`) in `styles.css`.

## 0.8.0

Stable release promoting `0.8.0-beta.1`–`beta.3`: first-run **Init** onboarding, **Bulk classify** (dry run by default) with randomized sampling and cautioned skip-dry-run, split **Bulk apply**, canonical ruleset hashing, 4-state stamp detection, and minimal colored status dots.

- **Init onboarding:** Added a shared `createStarterRuleset` helper (reused by Settings → **Create example**), an **`Initialize ruleset`** command, `Decisions · setup` status bar state when missing, and a popover checklist card with ruleset/API-key status and **`Init ruleset`**.
- **Bulk classify & split Bulk apply:** Renamed **`Dry run (N)`** / **`Dry run all`** to **`Bulk classify (N)`** / **`Bulk classify all`** (dry run by default), added an opt-in **`Skip dry run & apply immediately`** toggle with caution banner (`mod-warning`), added a **`Randomize sample`** Fisher–Yates shuffle toggle for capped dry runs, added streaming `DecisionsRunner.runBulkApply` with cancellable **`BulkApplyProgressModal`**, and added split **`Apply dry run (N)`** / **`Apply dry run + M remaining`** footer buttons.
- **Ruleset hashing & status dots:** Added canonical SHA-256 `hashRuleset` (`<id>@v<version>#<ruleHash8>[:<bodyHash8>]`), optional YAML `version:` (defaults to `1`), legacy stamp compatibility (treated as `up_to_date` until body changes or manual `version` bumps), an **`Include notes with outdated rule`** toggle (default on), and minimal colored status dots with hover tooltips in the popover.
- **CI release workflow:** Updated `.github/workflows/release.yml` to support pre-release tags (`--prerelease`) and Sigstore build provenance attestation.

## 0.8.0-beta.3

Added canonical ruleset hashing, 4-state stamp detection, optional YAML `version`, and minimal colored status dots with hover tooltips.

- Added `hashRuleset` (canonical SHA-256 over semantic ruleset fields, ignoring filters/comments/version/key-order) and `#<ruleHash8>` stamps (`<id>@v<version>#<ruleHash8>[:<bodyHash8>]`). Legacy stamps without `#ruleHash` stay `up_to_date` until the note body changes or manual `version` is bumped.
- Made `version:` optional in ruleset YAML (defaults to `1`; validated as positive integer if provided).
- Added **`Include notes with outdated rule`** toggle (default on) in **Bulk classify** to optionally skip `rule_changed` notes and only process new or edited notes.
- Replaced text state badges in the status-bar popover/picker with minimal colored status dots (green = up to date, blue = new, orange = note edited, purple = ruleset changed, hollow ring = filtered/opted out, gray = no match) with descriptive hover tooltips.

## 0.8.0-beta.2

Added an optional **Randomize sample** toggle for capped bulk dry runs.

- Added `randomize` (Fisher–Yates shuffle, with optional deterministic `rng` for testing) to `DecisionsRunner.runBulkDryRun` so capped samples aren't skewed by folder or date order while keeping filters, time range, cooldown, and stamp checks intact.
- Added a **Randomize sample** toggle in the **Bulk classify** setup modal when running a capped dry run.

## 0.8.0-beta.1

Added first-run Init onboarding, renamed bulk workflows to **Bulk classify** (dry run by default), and added split **Bulk apply** actions with a cautioned skip-dry-run toggle.

- Added first-run onboarding in the status-bar popover/picker when no ruleset file exists (`Decisions · setup`, ruleset/API-key checklist, **`Init ruleset`** button), a shared `createStarterRuleset` helper reused by Settings → **Create example**, and an **`Initialize ruleset`** command.
- Renamed **`Dry run (N)`** / **`Dry run all`** to **`Bulk classify (N)`** / **`Bulk classify all`**, defaulting to dry run with an opt-in **`Skip dry run & apply immediately`** toggle marked with a caution box and `mod-warning` CTA.
- Added streaming `DecisionsRunner.runBulkApply` (carrying over `excludePaths`, threshold overrides, `triageMode`, `review_overwrites` → `respect_rules` safety coercion, `limit`, and `AbortSignal`), a cancellable **`BulkApplyProgressModal`**, and split **`Apply dry run (N)`** / **`Apply dry run + M remaining`** footer buttons in the bulk review modal.

## 0.7.0

Added time-range filtering for bulk dry runs, relative YAML date expressions, and a copyable Time range template in Settings.

- Added **Time range** filtering to the bulk dry-run setup modal (`All time`, `Last 7 days`, `Last 30 days`, `Last 90 days`, `This year`, `Custom range…` with native date pickers), live `outside time range` preflight count, newest-first sorting for capped runs, and configurable **Date source** (`Auto`, filename `YYYY-MM-DD`, frontmatter property, or file modified time).
- Added relative date expressions (`"today"`, `"yesterday"`, `"-7d"`, `"-30d"`, `"-2w"`, `"-3m"`, `"-1y"`, `"+3d"`) and virtual `$date`, `$filename_date`, `$mtime` filter keys for YAML `where` / `exclude_where` clauses.
- Added a dedicated copyable **Time range** YAML template tab in Settings and updated the Filters template example.

## 0.6.1

Replaced the visual Rule Builder with copyable YAML templates and fixed Settings tab overflow.

- Removed the visual Rule Builder view and serializer to keep configuration lightweight and file-first.
- Fixed Settings tab layout overflow by splitting **Ruleset file path** and **Ruleset actions** into cleanly wrapping rows.
- Added a compact **YAML templates** card in Settings with copyable, schema-validated snippets for Rulesets, Yes / No (`noul`), Risk alerts (`flag_above`), Choice, Score, Auto-tags, and Filters.

## 0.6.0

Visual rule builder, redesigned layperson-friendly dry-run previews, dynamic threshold tuning, and counting accuracy fixes.

- Redesigned bulk dry-run review into a 3-step flow: **1 · AI confidence** (Value Swimlanes dot view with automatic grouped stacked-bar fallback above 40 notes, draggable cutoff with dotted saved marker, and `← Less confident` / `More confident →` axis caption), **2 · Proposed values** (aligned `0–100%` overview table across all properties), and **3 · Per-file details** (preview pane on the left, file list on the right, click-dot-to-jump with highlight).
- Upgraded single-note dry-run preview with draggable inline confidence meters, conditional `Ruleset default` bar (auto-hides when all active properties use custom thresholds), live frontmatter diff, and colocated `Save threshold changes to ruleset`.
- Added 3-way **Uncertain fields** handling (`skip_flags` default, `write_flags`, `apply_best_guess`), inline per-note `Use guess` checkboxes, per-field and ruleset threshold saving, selective overwrite of existing values, plain-English UI copy, and sample size options `5 / 10 (default) / 20 / 50 / 100`.
- Added the visual **Rule Builder** view (sidebar, Notes / Properties / Tags tabs, defaults editor, live YAML drawer, and lossless YAML/Markdown serializer).
- Fixed threshold boundary rounding (`0.896` vs `90%`) and `skip_existing` counting consistency between confidence charts and proposed value breakdowns.
