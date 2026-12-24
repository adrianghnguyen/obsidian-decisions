# AGENTS.md

## Overview

`obsidian-decisions` is a portable Obsidian plugin that evaluates vault notes against a vault-local Markdown ruleset note (`decision-plugin.md` with fenced ```` ```yaml ```` / ```` ```decisions ```` blocks) or raw `.yaml` file using Google's **Gemini Decisions API** (`https://generativelanguage.googleapis.com/v1beta/decisions`).

Plugin id: `obsidian-decisions`.

## Commands

- `npm run typecheck` — `tsc --noEmit` (strict mode)
- `npm test` — Vitest unit tests
- `npm run build` — production esbuild bundle → `main.js` (gitignored)
- `npm run dev` — esbuild watch mode

CI (`.github/workflows/ci.yml`) runs `typecheck` → `test` → `build` on Node 22.

## Architecture

- **`src/core/`** — Pure TypeScript with **zero `obsidian` imports** and **zero `node:*` imports** (mobile-compatible, reusable for a future headless CLI).
  - `types.ts` — Ruleset schema, Decisions API wire types, transport interface, evaluation result types.
  - `ruleset-schema.ts` — Markdown (`parseRulesetDocument`) and raw YAML (`parseRulesetYaml`) parser and validator (`yaml` package).
  - `glob.ts` — Pure glob matcher (`*`, `**`, `?`, `{a,b}`).
  - `filter.ts` — Eligibility filter evaluation (`exclude`, `where`, `exclude_where`, operators, built-in Obsidian Bases-style `file.date` / `file.filename_date` / `file.mtime` date windows and optional root `date_fields`).
  - `dependencies.ts` — Ruleset dependency graph, prerequisite backfill diagnostics, and topological stage ordering.
  - `concurrency.ts` — Adaptive bulk concurrency pool with HTTP 429 step-down.
  - `state.ts` — Frontmatter stripping, Web Crypto SHA-256 8-char body/rule hashing, flat `decisions_state` list helpers, `decisions_skip`.
  - `decisions-client.ts` — Thin REST client over injectable `HttpTransport`.
  - `evaluator.ts` — Maps ruleset fields/tag_rules to API questions and evaluates responses into `EvaluationPlan` (handling `fill_if_empty`, `update`, `append_tags`, `needs_triage`, `decisions_state`).
  - `diff.ts` — Pure frontmatter diff simulator, bulk summary/distribution aggregator, and capped Markdown dry-run report renderer.
- **`src/plugin/`** — Thin Obsidian wrapper.
  - `settings.ts` — Plugin settings, per-device `localStorage` `autoRunEnabled` toggle, `app.secretStorage` lookup (default secret ID: `gemini-api-key`).
  - `transport.ts` — `requestUrl`-backed `HttpTransport`.
  - `vault-applier.ts` — Atomic `app.fileManager.processFrontMatter` applier.
  - `runner.ts` — Config loader, glob matcher, single-file preview/apply, incremental vault catch-up.
  - `preview-modal.ts` — Dry-run probability inspector modal with Apply button.
  - `bulk-modals.ts` — Capped bulk launch modal, cancellable progress modal, and summary-first paginated review modal with per-field threshold/fallback tuning, lazy per-file diffs, and Markdown report export.
  - `ruleset-popover.ts` — Status-bar quick popover for active note rulesets and bulk launch.
  - `auto-run-queue.ts` — Debounced background auto-run queue.
  - `description-tooltip.ts` — Shared hover tooltip helper for optional `description` properties.
  - `agent-skill.ts` — Bundled `skills/obsidian-decisions/SKILL.md` loader, hidden-folder `vault.adapter` installer (`.agents/skills/obsidian-decisions/SKILL.md`), and live guide builder.
  - `cli-handlers.ts` — Registers `decisions:help`, `decisions:validate`, `decisions:dry-run`, `decisions:apply`, and `decisions:install-skill` via `registerCliHandler` (no-op on mobile/older Obsidian).
  - `file-suggest.ts` — Obsidian `AbstractInputSuggest` inline file suggester and `FuzzySuggestModal` Browse picker for `.md` / `.yaml` / `.yml` rulesets.
  - `settings-tab.ts` — `SecretComponent` picker, ruleset path with file picker + validator + example creator, model selector, per-device auto-run toggle, cooldown, Agent Skill install/copy buttons.
- **`src/main.ts`** — Plugin entry point, commands, status bar, debounced `modify` listener.

## Important Constraints

- **Target ES2022:** Keep `tsconfig.json` `compilerOptions.target` and `esbuild.config.mjs` `target` at `ES2022` (Obsidian 1.15+ rejects ES5 subclassing of native `Plugin`).
- **Mobile compatibility:** `isDesktopOnly: false`. Do not import `node:crypto`, `node:fs`, or `electron` inside `src/`. Use Web Crypto (`globalThis.crypto.subtle`) and Obsidian APIs (`requestUrl`, `app.vault`, `app.fileManager`, `app.secretStorage`).
- **Secrets:** Never store API keys in synced `data.json`. Always use `app.secretStorage`.
- **Keep user-facing docs & in-plugin UI copy in sync:** Whenever any external behavior or schema changes (keys, filters, defaults, commands, UI states, or workflows), update `README.md`, `Decisions Rules.example.md`, `decisions.example.yaml`, `STARTER_RULESET_*`, `YAML_SNIPPET_TEMPLATES`, `YAML_OPERATOR_REFERENCE_GROUPS`, and Settings/modal/popover wording in the same change — written in plain, novice-friendly Obsidian wording (alongside keeping `skills/obsidian-decisions/SKILL.md` in sync).
- **Keep the bundled Agent Skill in sync:** Whenever making large or user-visible changes to the plugin (schema fields, evaluation/threshold behavior, triage modes, CLI commands, or recommended workflows), update `skills/obsidian-decisions/SKILL.md` in the same change so the skill that ships with the plugin stays accurate.
- **Deploy (sandbox first):** Copy `main.js`, `manifest.json`, and `styles.css` to your sandbox vault's `.obsidian/plugins/obsidian-decisions/` directory (e.g., `plugin-sandbox-Obsidian` or `seek-smoke-50`) and reload via `obsidian vault=<name> plugin:reload id=obsidian-decisions`. Promote to `adrian-personal` only when explicitly requested.
- **Sandbox UI test fixtures (`plugin-sandbox-Obsidian`):** Persisting targeted test rulesets and fixture notes in the sandbox vault for live UI/state testing is encouraged. Keep existing UI test fixtures intact and add new ones as needed to cover additional cases rather than deleting them after each pass.
- **PR merge & branch cleanup:** Merge commits are disabled on this repo — use squash merge (`gh pr merge <n> --squash`). GitHub auto-deletes merged head branches (`deleteBranchOnMerge: true`); do **not** re-push merged branches to `origin`.
