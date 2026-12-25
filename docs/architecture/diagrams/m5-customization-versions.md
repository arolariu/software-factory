# M5 · Customization versions

**Question it answers:** what changes when the owner saves a skill, plugin or MCP server, and when does a tool listing need review?

```mermaid
stateDiagram-v2
  [*] --> Current : save or import
  Current --> Historical : save a newer version
  Current --> Repair : incompatible skill header, intact files
  Repair --> Historical : owner saves a corrected version
  Historical --> [*] : delete entry
  Current --> [*] : delete entry
  state Current {
    state "Public HTTPS server" as HTTPS {
      [*] --> Unlisted
      Unlisted --> Pending : owner lists tools
      Pending --> Accepted : owner reviews changes and accepts the full listing
      Accepted --> Pending : owner lists changed tools
      Accepted --> Unlisted : change target
      Pending --> Unlisted : change target
    }
  }
```

Archive and restore apply to the whole entry. Stored versions are immutable.
Duplicate a valid built-in skill to edit a copy. Incompatible built-ins stay
read-only until a release supplies a correction. Edit plugin-owned server definitions
in the plugin. Saving a plugin version without one of its active servers deletes that
server with its history and secrets. An archived server stays, and adding its definition
again reuses its record. Deleting the whole plugin removes its servers and their secrets.
The owner can inspect and export content without granting a run access to it.

Listing uses the server's confirmed secrets. Changing the target requires
the owner to confirm the new destination before using those secrets.
Plugins and MCP servers share the [listing review](../../../src/web/slices/mcp-servers/components/McpToolCatalogPanel.svelte).
Local and SSE servers cannot be listed; they show their declared tools only. Listing and
acceptance never invoke a tool.

## Sources

[ADR 0037](../../adr/0037-two-execution-runtimes.md) · [Skills](../../../src/server/slices/skills/store.ts) · [Plugins](../../../src/server/slices/plugins/store.ts) · [MCP servers](../../../src/server/slices/mcp-servers/store.ts) · [Glossary](../../../GLOSSARY.md)
