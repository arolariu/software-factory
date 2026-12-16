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
[ribbon](../../src/web/settings/McpTelemetryRibbon.svelte) shows secret status,
the BYOC gateway flow and the mix of built-in, listed and declared tools.
The [per-role warning](../../src/shared/loadout-limits.ts) is not a hard limit.

**FORM:** Configuration map, structure 4, first card, `seed:5811b21781ef986d`.
Selected target: `mcp-vault.html`. Keep the earlier ribbon and inspector
(`seed:8fccb627a5e18a07`). Selecting a server updates the illustration
and opens its [detail view](../../src/web/settings/McpServerDetail.svelte).
Show the setup guide before selection. Stack panes on smaller screens.

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.

## Surface specifics

- Derive counts from the loaded server rows. Do not start tool listings on mount.
- Filter tools by role. Compare added, removed and changed declarations with
  the accepted version. Listing and acceptance are separate owner actions.
  Do not promote pending tools or imply delivery to an active session.
- Keep stored secret values out of responses and previews. Preserve CSRF
  protection, error explanations and [browser interactions](../../src/web/settings/McpServersPage.test.ts).
- Pair illustrations with text and respect reduced motion. Use flat sheets,
  no nested cards or decorative amber.
