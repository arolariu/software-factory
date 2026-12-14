---
version: 1
slug: "src-web-settings-agentspage-svelte"
primary_target: "src/web/settings/AgentsPage.svelte"
related_targets: ["src/web/settings/AgentDetail.svelte","src/web/settings/AgentEditor.svelte"]
---

# Agents catalog and editor

Mode: operate. [Agents](../../src/web/settings/AgentsPage.svelte) at
`/settings/agents` separates four read-only factory defaults from the owner's
custom `.agent.md` definitions. The [Git mirror](../../src/server/capabilities/agent-git.ts)
is local to the factory, not a branch in each connected repository.

## Direction contract

**THESIS:** Keep the selected agent's metadata, Git provenance and prompt
excerpt beside the list. Show model bindings rather than hardcoding model names.

**OWN-WORLD:** Follow the [portal](portal.md). Reserve amber for deciding how
to resolve an upload collision. Use monospace for slugs, hashes and source.

**STORY:** Inspect, duplicate, generate or upload a definition. Compare versions
on `software-factory/agents`. Saving a custom definition does not replace the
[bundled packages](../../agents/) used by factory-managed runs. The merger role
is for conflict resolution, not automatic merge approval.

**FIRST VIEWPORT:** Put `Upload .agent.md`, `Generate with AI` and `New agent`
in the page header. Stack `Factory-managed defaults` and `Custom agents` beside
the selected agent's brief.

**FORM:** Stacked sheets and sticky brief; `seed:f42366ef84ba9094`. Keep the
structured and raw views of the [editor](../../src/web/settings/AgentEditor.svelte)
in sync.

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.
