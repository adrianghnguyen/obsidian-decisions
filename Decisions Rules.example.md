---
model: gemini-decision-2
---

# Decisions Rules

Define each ruleset in its own fenced ```yaml``` (or ```decisions```) code block so you can keep rubric notes, explanations, and wikilinks right alongside your rules. This note is automatically excluded from matching any ruleset glob.

Raw `.yaml` / `.yml` ruleset files remain supported too (see [`decisions.example.yaml`](./decisions.example.yaml)).

## Daily Notes

Classifies daily notes into a main theme, mood score, and live blocker flag.

```yaml
daily-notes:
  description: "Classifies daily journal entries into theme, mood, and open blockers."
  glob: "Private/daily_notes/*.md"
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
```

## Inbox Triage

Run-once classification and controlled multi-label tagging for incoming captures.

```yaml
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
```

## Publish Guard

Standard confidence safety checks before publishing notes publicly.

```yaml
publish-guard:
  description: "Checks notes for private or sensitive material before publishing."
  glob: "Public/**/*.md"
  version: 1
  fields:
    contains_pii:
      type: noul
      threshold: 0.85
      write_mode: update
      instructions: "Contains personal addresses, phone numbers, emails, or financial/medical details?"
    mentions_private_names:
      type: noul
      threshold: 0.85
      write_mode: update
      instructions: "Names private individuals (colleagues, friends, family) in non-public context?"
    work_confidential:
      type: noul
      threshold: 0.85
      write_mode: update
      instructions: "Contains internal employer metrics, unreleased plans, or proprietary details?"
    contains_secrets:
      type: noul
      threshold: 0.85
      write_mode: update
      instructions: "Looks like an API key, token, password, or private URL?"
    has_broken_private_context:
      type: noul
      threshold: 0.85
      write_mode: update
      instructions: "Relies on unexplained private wikilinks or TODOs that would confuse outside readers?"
```

## Publish Ready (Chained Example)

There is no `depends_on:` key — referencing `publish-guard`'s output fields in a fail-closed `where:` clause automatically infers the prerequisite dependency (`publish-guard → publish-ready`) for backfill badges and chained bulk runs.

```yaml
publish-ready:
  description: "Stage 2: runs automatically after publish-guard clears a note."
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
