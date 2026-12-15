---
version: 1
slug: "src-web-settings-mcpserverspage-svelte"
primary_target: "src/web/settings/McpServersPage.svelte"
related_targets: ["src/web/settings/McpServerDetail.svelte","src/web/settings/McpServerEditor.svelte","src/web/settings/McpTelemetryRibbon.svelte","src/web/settings/mcp-infographic.ts"]
---

# MCP servers

Mode: operate. [MCP servers](../../src/web/settings/McpServersPage.svelte) at
`/settings/mcp-servers` covers server definitions, write-only secrets, tool
listings and version history. Pinned remote HTTPS MCP tools execute in BYOC runs
through `src/server/mcp-gateway/`; local stdio MCP servers return
`SANDBOX_UNAVAILABLE` (`LOCAL_MCP_UNSUPPORTED` in loadout previews) pending the
ADR 0023 sandbox proof. GitHub-managed and factory-managed runs never call these
tools.

## Direction contract

**THESIS:** Keep the server list, selected tools, schema changes, secret status
and version history together. Distinguish live remote HTTPS execution through
the [Factory MCP Gateway](../../docs/adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md)
from deferred local stdio sandboxing.

**OWN-WORLD:** Follow the [portal](portal.md). Use amber for decisions such as
accepting a changed listing and red for missing secrets. Use monospace for
names, endpoints, placeholders, schemas and diffs.

**STORY:** The owner creates a definition or previews a Copilot CLI or VS Code
JSON import. Listing tools on a supported HTTPS server can send configured
headers to that server. Saving a local command does not run it. The built-in
`software-factory` definition is read-only.

**FIRST VIEWPORT:** Keep `Import JSON…` and `New server` in the header. The
[ribbon](../../src/web/settings/McpTelemetryRibbon.svelte) shows secret status,
the BYOC gateway flow and the mix of built-in, listed and declared tools.
The [per-role warning](../../src/shared/loadout-limits.ts) is not a hard limit.

**FORM:** Configuration ribbon and inspector; `seed:8fccb627a5e18a07`.
Selecting a server updates the illustration and opens its [detail view](../../src/web/settings/McpServerDetail.svelte).
Show the setup guide before selection. Let panes stack on smaller screens.

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.

## Surface specifics

- Derive counts from the loaded server rows. Do not start tool listings on mount.
- Keep stored secret values out of responses and previews. Preserve CSRF
  protection, error explanations and [browser interactions](../../src/web/settings/McpServersPage.test.ts).
- Pair illustrations with text and respect reduced motion. Use flat sheets,
  no nested cards or decorative amber.
