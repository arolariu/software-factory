---
version: 1
slug: "src-web-slices-mcp-servers-mcpserverspage-svelte"
primary_target: "src/web/slices/mcp-servers/McpServersPage.svelte"
related_targets: ["src/web/slices/mcp-servers/McpServerDetail.svelte","src/web/slices/mcp-servers/McpServerEditor.svelte","src/web/slices/mcp-servers/McpTelemetryRibbon.svelte","src/web/slices/mcp-servers/infographic.ts","src/web/slices/mcp-servers/components/McpToolCatalogPanel.svelte"]
---

# MCP servers

Mode: operate. [MCP servers](../../src/web/slices/mcp-servers/McpServersPage.svelte) at
`/settings/mcp-servers` covers server definitions, write-only secrets, tool
listings and version history. Runs never call owner-configured tools.

## Direction contract

**THESIS:** Inspect one server's transport, tool scope and setup needs without
contacting it, while keeping selected tools, schema changes, secret status and
version history together. Only the owner initiates HTTPS tool discovery.

**OWN-WORLD:** Follow the [portal](portal.md). Use amber for decisions such as
accepting a changed listing and red for missing secrets. Use monospace for
names, endpoints, placeholders, schemas and diffs.

**STORY:** The owner creates a definition or previews a Copilot CLI or VS Code
JSON import. Listing tools on a supported HTTPS server can send configured
headers to that server. Saving a local command does not run it.

**FIRST VIEWPORT:** Keep import, server creation and the setup guide in the
header. A resizable register selects a server beside its inspector. Keep
Tools, Secrets, Settings and Versions distinct. Count a pending listing's
changes above the tabs and review them under Tools. The
[ribbon](../../src/web/slices/mcp-servers/McpTelemetryRibbon.svelte) shows secret status,
outstanding reviews and the mix of listed and declared tools.

Selecting a server opens its [detail view](../../src/web/slices/mcp-servers/McpServerDetail.svelte)
in place of the fleet overview.
Show the setup guide before selection. Stack panes on smaller screens.

## Surface specifics

- Derive counts only from a successful read. Show loading or retry guidance
  instead of empty totals when the register is unavailable.
- Link plugin-owned definitions to Plugins instead of offering direct edits,
  archive, restore or deletion. Do not start tool listings on mount.
- Compare added, removed and changed declarations with
  the accepted version. Listing and acceptance are separate owner actions.
  Do not promote pending tools or imply delivery to an active session.
- Show historical tool schemas read-only, without an acceptance action or
  outstanding review count. A new HTTPS listing needs its own review.
- Keep stored secret values out of responses and previews. Preserve CSRF
  protection, error explanations and [browser interactions](../../src/web/slices/mcp-servers/McpServersPage.test.ts).
- Pair illustrations with text and respect reduced motion. Use flat sheets,
  no nested cards or decorative amber.
