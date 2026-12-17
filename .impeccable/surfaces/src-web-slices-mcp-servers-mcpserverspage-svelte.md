---
version: 1
slug: "src-web-slices-mcp-servers-mcpserverspage-svelte"
primary_target: "src/web/slices/mcp-servers/McpServersPage.svelte"
related_targets: ["src/web/slices/mcp-servers/McpServerDetail.svelte","src/web/slices/mcp-servers/McpServerEditor.svelte","src/web/slices/mcp-servers/McpTelemetryRibbon.svelte","src/web/slices/mcp-servers/infographic.ts"]
---

# MCP servers

Mode: operate. [MCP servers](../../src/web/slices/mcp-servers/McpServersPage.svelte) at
`/settings/mcp-servers` covers server definitions, write-only secrets, tool
listings and version history. Pinned remote HTTPS MCP tools execute in BYOC runs
through [the gateway](../../src/server/slices/mcp-gateway/); local stdio MCP servers return
`SANDBOX_UNAVAILABLE` (`LOCAL_MCP_UNSUPPORTED` in loadout previews) pending the
ADR 0023 sandbox proof. GitHub-managed and factory-managed runs never call these
tools.

## Direction contract

**THESIS:** Inspect one server's transport, tool scope and setup needs without
contacting it, while keeping selected tools, schema changes, secret status and
version history together. Distinguish live remote HTTPS execution through the
[Factory MCP Gateway](../../docs/adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md)
from deferred local stdio sandboxing.

**OWN-WORLD:** Follow the [portal](portal.md). Use amber for decisions such as
accepting a changed listing and red for missing secrets. Use monospace for
names, endpoints, placeholders, schemas and diffs.

**STORY:** The owner creates a definition or previews a Copilot CLI or VS Code
JSON import. Listing tools on a supported HTTPS server can send configured
headers to that server. Saving a local command does not run it. The built-in
`software-factory` definition is read-only.

**FIRST VIEWPORT:** Keep import, server creation and the setup guide in the
header. A resizable register selects a server beside its inspector. Keep
Tools, Secrets, Settings and Versions distinct, with any pending listing
and its schema changes available below the inspector. The
[ribbon](../../src/web/slices/mcp-servers/McpTelemetryRibbon.svelte) shows secret status,
the BYOC gateway flow and the mix of built-in, listed and declared tools.
The [per-role warning](../../src/shared/slices/loadouts/constants.ts) is not a hard limit.

Selecting a server updates the illustration
and opens its [detail view](../../src/web/slices/mcp-servers/McpServerDetail.svelte).
Show the setup guide before selection. Stack panes on smaller screens.

## Surface specifics

- Derive counts from the loaded server rows. Do not start tool listings on mount.
- Filter tools by role. Compare added, removed and changed declarations with
  the accepted version. Listing and acceptance are separate owner actions.
  Do not promote pending tools or imply delivery to an active session.
- Keep stored secret values out of responses and previews. Preserve CSRF
  protection, error explanations and [browser interactions](../../src/web/slices/mcp-servers/McpServersPage.test.ts).
- Pair illustrations with text and respect reduced motion. Use flat sheets,
  no nested cards or decorative amber.
