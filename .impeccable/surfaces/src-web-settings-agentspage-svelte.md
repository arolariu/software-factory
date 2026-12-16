---
version: 1
slug: "src-web-settings-agentspage-svelte"
primary_target: "src/web/settings/AgentsPage.svelte"
related_targets: ["src/web/settings/AgentDetail.svelte","src/web/settings/AgentEditor.svelte","src/web/settings/AgentSource.svelte"]
---

# Agents catalog and editor

Mode: operate. [Agents](../../src/web/settings/AgentsPage.svelte) at
`/settings/agents` separates four read-only factory defaults from the owner's
custom `.agent.md` definitions. The [Git mirror](../../src/server/capabilities/agent-git.ts)
is local to the factory, not a branch in each connected repository.

## Direction contract

**THESIS:** Work in the definition file. Move between open agents without
losing the version, reading position or unsaved work. Model bindings are
not hardcoded names.

**OWN-WORLD:** Follow the [portal](portal.md). Reserve amber for deciding how
to resolve an upload collision. Use monospace for slugs, hashes and source.

**STORY:** Inspect, duplicate, generate or upload a definition. Compare versions
on `software-factory/agents`. Saving a custom definition does not replace the
[bundled packages](../../agents/) used by factory-managed runs. The merger role
is for conflict resolution, not automatic merge approval.

**FIRST VIEWPORT:** Keep upload, generation and creation above the filters.
Use a compact, resizable explorer with separate collapsible defaults and
custom folders. Open-file tabs sit above the selected name, origin, path,
version, commit and actions. Give the remaining width to the source.

**FORM:** Definition editor with Open files, first refinement,
`seed:47bf926754505068`. Selected target: `definition-tabs.html`.
It replaces the earlier stacked sheets and sticky brief (`seed:f42366ef84ba9094`).

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.

## Editor behavior

Keep source, rendered instructions, history, comparison and model, skill
and tool details accessible. Offer line numbers, wrap and frontmatter
folding. Defaults are read-only; duplicate rather than overwrite. Editing
applies to custom definitions only. Keep structured and raw views of the
[editor](../../src/web/settings/AgentEditor.svelte) in sync. Preserve
search by name or skill, phase and origin filters, pagination, generation
cancellation and undo, upload conflict review and delete confirmation.
Reopen an unresolved edit conflict against the current revision with its
draft and note intact. Switching files never confirms a save.
