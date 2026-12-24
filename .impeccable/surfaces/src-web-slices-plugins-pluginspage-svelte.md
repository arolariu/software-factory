---
version: 1
slug: "src-web-slices-plugins-pluginspage-svelte"
primary_target: "src/web/slices/plugins/PluginsPage.svelte"
related_targets: ["src/web/slices/plugins/PluginIde.svelte","src/web/slices/plugins/api.ts"]
---

# Plugins

Mode: operate. [Plugins](../../src/web/slices/plugins/PluginsPage.svelte) at
`/plugins` lets the owner create, upload, inspect, edit, export,
archive and delete versioned packages.

## Direction contract

**THESIS:** Keep package contents and pending MCP setup visible while editing.

**OWN-WORLD:** Follow the [portal](portal.md). Use an explicit setup action
for missing secrets, green for ready packages and configured servers, amber
for decisions and a server that needs a secret, and solid red for `Delete permanently`.
Use monospace for paths, hashes and code.

**STORY:** Open a package, filter its files, inspect a diff, set write-only
MCP secrets or save a new version. Saving a plugin does not add it to a run.

**FIRST VIEWPORT:** Put `Hide list`, `Upload .zip…` and `+ New plugin` in the
header. Show a collapsible register beside the package blueprint, file tree
and tabbed editor.

## Inspection

Keep the selected package, version and file when the register collapses.
Use `Agents`, `Skills`, `MCP Servers` and `Docs & Scripts` to filter or
inspect the package. Keep `Edit`, `Preview`, `Diff` and `MCP` distinct.
Show pending configuration beside the file tools. Preserve import review
and confirmation of deletion.

In **MCP**, show the [pending tool changes](../../src/web/slices/mcp-servers/components/McpToolCatalogPanel.svelte)
separately from accepted and declared tools. Acceptance applies to the
complete reviewed listing, even when filtered.
Keep previously accepted tool schemas visible when their source is
historical. Do not offer to accept a historical proposal.
