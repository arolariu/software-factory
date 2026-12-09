---
version: 1
slug: "src-web-jobs-jobspage-svelte"
primary_target: "src/web/jobs/JobsPage.svelte"
related_targets: ["src/web/jobs/jobs-model.ts"]
---

# Scheduled Copilot Jobs

Mode: operate. Covers the factory-wide Jobs page (`src/web/jobs/JobsPage.svelte`), exposed in the Factory group of the left rail alongside Information, Skills, MCP servers, and Settings. One owner creates, schedules, and supervises recurring Copilot sessions with versioned instructions, model and reasoning effort selection, runtime and BYOC Skills/MCP loadouts, and owner-gated output policies.

## Direction contract

**THESIS:** A unified master-detail operations workbench for recurring Copilot sessions where recent execution reliability spans full width above simultaneous live contract controls and versioned Markdown instructions. It refuses a card grid of cron jobs, modal-first forms, and tab-hidden schedule/model knobs.

**OWN-WORLD:** Production Proof, light only, inherited verbatim from `DESIGN.md` and `portal.css`. Lilac top bar (`#eef0fb`), pale proof rail (`#f0f1fa`) with Jobs in the Factory group, white flat ruled sheets (`#ffffff`, `#d4d7e8` dividers), violet selection (`#e9e7fb`) and action indigo (`#413a9d`). Question-only amber (`#fff0d7` / `#81410e`) strictly reserved for staged job outputs awaiting an owner publish decision; blue for running, green for healthy/ready, slate for paused, red for failed, solid red only on delete confirmation. Segoe UI with tabular figures and Consolas strictly for cron expressions, SHAs, versions, and Markdown instructions.

**STORY:** The owner checks which scheduled jobs need a publish decision or failed, inspects any of the last 10 executions in one click, adjusts schedule, model, runtime/BYOC loadout, or output policy in place, edits and diffs versioned instructions, or switches the left pane to Starter Templates to clone a tested recurring job in two clicks.

**FIRST VIEWPORT:** At 1080 × 720 and 1440 × 900, the 208px rail (`Jobs` active under `Factory`), 44px lilac top bar, compact `Jobs` page header with `+ New job` at top right, then a two-sheet split: a 330px `My Jobs | Starter Templates` left register with filterable ruled rows and execution health bars beside a unified right inspector topped by the Job header, a full-span 10-run clickable Execution Health Bar + selected-run/decision banner, and a 44/56 side-by-side lower body pairing the live editable Execution Contract form with the tabbed Instructions (`vN` / `Diff` / `Run Output`) Studio and an `Expand` focus toggle.

**FORM:** Full-Span Health Header + Side-by-Side Contract & Instructions (evolved from Split Register + Live Inspector, position 2 on the Round 1 list, fused with Variation C and Variation B across Rounds 2–3); `seed:8c05621f72a99e60`. Code-led Operate build matching `.impeccable/mocks/decision/hybrid-split-inspector.html`. Signature interaction: clicking any block in the 10-run Execution Health Bar updates the selected-run evidence strip and `Run Output` tab in place while keeping the live Contract Form and Instructions Studio steady; switching the left rail to `Starter Templates` turns the same right sheet into a live one-click onboarding preview.

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.
