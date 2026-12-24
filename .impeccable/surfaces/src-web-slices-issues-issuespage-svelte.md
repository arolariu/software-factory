---
version: 1
slug: "src-web-slices-issues-issuespage-svelte"
primary_target: "src/web/slices/issues/IssuesPage.svelte"
related_targets:
  - "src/web/slices/issues/IssueEditDialog.svelte"
  - "src/web/slices/runs/components/CustomRunDialog.svelte"
  - "src/web/slices/runs/components/RunLaunch.svelte"
  - "src/web/slices/issues/BrainstormingPage.svelte"
  - "src/web/slices/issues/BrainstormPage.svelte"
  - "src/web/slices/issues/components/BrainstormSetup.svelte"
  - "src/web/slices/issues/components/BrainstormBoard.svelte"
  - "src/web/slices/issues/components/BrainstormHorizon.svelte"
  - "src/web/slices/issues/components/BrainstormRecap.svelte"
---

# Issues: Inline work order

Mode: operate. The `/issues` queue in the [portal](portal.md) keeps reading,
editing, publication and launch separate.

## Direction contract

**THESIS:** Read an issue, its discussion and the launch conditions in place. Opening an issue is not starting a run.

**OWN-WORLD:** Compact ruled table, violet expanded row, readable issue body, neutral configuration fields and an explicit indigo launch action.

**STORY:** Narrow to a repository or filter the queue. Expand a title, inspect comments and decide whether to edit, configure or start. Collapse back into the same list.

**FIRST VIEWPORT:** Keep Open, Closed, Archived, Sync and New work item above search, facets and count. Align issue number, wrapping title, repository, run or PR, assignees and age. Open the description and recent comments beneath the row with configuration alongside, stacking on narrow screens.

**FORM:** Inline work order, structure 4, first card, `seed:29ed8b43a5028152`. Selected local sketch: `issues-inline.html`.

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.

### Brainstorm with AI: Event horizon

**THESIS:** See each agent's contribution enter a shared discussion. The text log is the record, not a simulated exchange.

**OWN-WORLD:** A dark star field, rose disk and luminous rim inside the light, ruled workspace. Keep the portal's type, status colors and approval actions.

**STORY:** Start from Issues or the session library. Follow incoming posts, inspect an agent or objection, steer the next round and review the exact work item. Agents judge the idea; the owner reviews the wording.

**FIRST VIEWPORT:** Show the topic, agreement, usage and current stage or recovery above Message board, Work item and Recaps. Agents flank the black hole above a scrollable message table. Keep the composer and discussion controls within reach.

**FORM:** Event horizon, `seed: none (pinned)`. "The event horizon design looks incredible. Let's go with that and make sure that it scales, works efficiently and looks as such."

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.

## Keep

Retain the full composer, previews, undo, attachment visibility warnings,
draft cancellation and recovery. Preserve create-only and explicitly
combined create-and-start choices. Keep an unconfirmed launch in the queue
across row collapse. Retry it with the same inputs and request ID, even
after a server error. Recheck the owner and connection after CSRF and before
dispatch. If no default can start or the server refuses
the launch, keep the published issue and leave New work item available.
Explain the failed check in the expanded row. If the row is collapsed or
filtered out, show the reason once above the queue and offer to reveal
and focus the issue. Clear filters only on request. Reloading options
never starts work. Require a fresh runtime choice and keep reload available
even when neither runtime is ready. Show the reason when Team runs are off,
without inferring permission to start from missing data. Remove the notice
after a successful start, including a reply received while collapsed.
Recheck expired repository access separately from starting work. Keep notices
within the checked repository's scope and retire them on sign-out, an owner
change or a reconnect. Before leaving an unsaved issue edit,
let the owner stay and keep editing. Keep runtime preconditions actionable.
Only show model choices the runtime honors. Preserve access, sync,
partial-result and failure states. Keep editing inputs out of row shortcuts.
