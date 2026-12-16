---
version: 1
slug: "src-web-settings-pluginspage-svelte"
primary_target: "src/web/settings/PluginsPage.svelte"
related_targets: ["src/web/settings/PluginIde.svelte","src/web/settings/plugin-client.ts"]
---

# Plugins

Mode: operate. [Plugins](../../src/web/settings/PluginsPage.svelte) at
`/settings/plugins` lets the owner create, upload, inspect, edit, export,
archive and delete versioned packages.

## Direction contract

**THESIS:** Keep package contents, pending MCP secret setup and preview targets
visible while editing. Do not present the preview as a runtime installation.

**OWN-WORLD:** Follow the [portal](portal.md). Use an explicit setup action
for missing secrets, blue for included parts and preview targets, amber
only for decisions, and solid red for `Delete permanently`.
Use monospace for paths, hashes and code.

**STORY:** Open a package, filter its files, inspect a diff, set write-only
MCP secrets or save a new version. The [Loadout tab](../../src/web/settings/PluginIde.svelte)
shows the `/loadout/plugin` tree, exclusions (hooks and LSPs stripped), tool
names and manifest for the latest saved version, not unsaved edits. Enabled
plugins pin into BYOC runs (`default_loadout_plugins` → `run_loadouts`);
GitHub-managed and factory-managed runs never load owner plugins.

**FIRST VIEWPORT:** Put `Hide list`, `Upload .zip…` and `+ New plugin` in the
header. Show a collapsible register beside the package blueprint, file tree
and tabbed editor.

**FORM:** Package workspace, structure 6, first card, `seed:0ea1807babe2d55f`.
Selected target: `plugin-ide.html`. Retain the package blueprint and
embedded editor from the earlier design (`seed:239e02c1fc78706b`).

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.

## Inspection

Keep the selected package, version and file when the register collapses.
Use `Agents`, `Skills`, `MCP servers` and `Docs & scripts` to filter or
inspect the package. Keep `Edit`, `Preview`, `Diff`, `MCP` and `Loadout`
distinct. Show pending configuration beside the file tools. Draw included
and excluded paths, gateway tool names and targets from the
[preview response](../../src/server/capabilities/plugin-format.ts), not
from unsaved source. Preserve import review and confirmation of deletion.
