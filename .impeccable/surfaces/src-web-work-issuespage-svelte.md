---
version: 1
slug: "src-web-work-issuespage-svelte"
primary_target: "src/web/work/IssuesPage.svelte"
related_targets: ["src/web/work/IssueEditDialog.svelte","src/web/work/CustomRunDialog.svelte","src/web/runs/RunLaunch.svelte"]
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

## Keep

Retain the full composer, previews, undo, attachment visibility warnings,
draft cancellation and recovery. Preserve create-only and explicitly
combined create-and-start choices. If launch fails, retry only the launch
against the created issue. Show that retry and publication notices only
in the checked repository's scope. Before leaving an unsaved issue edit,
let the owner stay and keep editing. Keep runtime preconditions actionable.
Only show model choices the runtime honors. Preserve access, sync,
partial-result and failure states. Keep editing inputs out of row shortcuts.
