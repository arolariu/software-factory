# M5 · Customization versions

**Question it answers:** what changes when the owner saves a skill, plugin or MCP server, and when does a tool listing need review?

```mermaid
stateDiagram-v2
  [*] --> Current : save or import
  Current --> Historical : save a newer version
  Historical --> [*] : delete entry
  Current --> [*] : delete entry
  note right of Current : Archive hides the entry but preserves its versions.
```

Archive and restore apply to the whole entry. Stored versions are immutable.
Duplicate a built-in skill to edit a copy. Edit plugin-owned server definitions
in the plugin. The owner can inspect and export content without granting a run
access to it.

## HTTPS tool discovery

```mermaid
stateDiagram-v2
  [*] --> Unlisted
  Unlisted --> Pending : owner lists tools
  Pending --> Accepted : owner accepts the listing
  Accepted --> Pending : owner lists changed tools
  Accepted --> Unlisted : change target
  Pending --> Unlisted : change target
```

Listing uses the server's confirmed secrets. Changing the target requires
the owner to confirm the new destination before using those secrets.
Local and SSE definitions show declared tools only. Listing and acceptance
never invoke a tool.

## Sources

[ADR 0037](../../adr/0037-two-execution-runtimes.md) · [Skills](../../../src/server/slices/skills/store.ts) · [Plugins](../../../src/server/slices/plugins/store.ts) · [MCP servers](../../../src/server/slices/mcp-servers/store.ts) · [Glossary](../../../GLOSSARY.md)
