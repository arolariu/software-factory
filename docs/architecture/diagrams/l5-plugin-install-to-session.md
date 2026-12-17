# L5 · Plugin install to session

How do saved customizations reach one BYOC session without exposing MCP server credentials?

```mermaid
flowchart TB
  subgraph Portal["Owner"]
    Edit["Create a plugin or import a ZIP"] --> Save["Review and save a version"]
    Defaults["Choose skills, plugins and tools per role in Settings"]
    Start["Start a BYOC issue run"]
  end
  subgraph Factory["Factory"]
    Catalog["Versioned stores and tool listings"]
    Preview{"Role defaults valid?"}
    Pin["Bind runner and pin manifests, files and tool definitions"]
    Offer["Offer a lease with the role digest"]
    Gateway["MCP gateway"]
  end
  subgraph Runner["Runner"]
    Fetch["Fetch manifest and blobs for this lease"]
    Verify["Verify hashes"]
    Mount["Mount /loadout read-only"]
    Shim["Register SDK tools"]
  end
  Save --> Catalog
  Catalog --> Defaults
  Defaults --> Start
  Start --> Preview
  Preview -->|No: correct the selection| Defaults
  Preview -->|Yes| Pin
  Pin --> Offer --> Fetch --> Verify
  Verify --> Mount --> Session["Session container"]
  Verify --> Shim
  Session -->|Call a pinned tool| Shim
  Shim -->|tool.call| Gateway
  Gateway -->|Guarded HTTPS| Remote["Remote MCP server"]
```

Saving a plugin and selecting it for a role are separate operations. The
[run store for loadouts](../../../src/server/slices/loadouts/run-store.ts) resolves
the saved planner, implementer and reviewer defaults at start. Later edits do not
update those pins. Only BYOC consumes these defaults.

The [session](../../../src-byoc/runner/src/session.rs) uses `/loadout/skills` for
standalone skills and `/loadout/plugin` for the generated plugin.
[Plugin mapping](../../../src/server/slices/plugins/format.ts) includes skills,
agents and rules, not hooks, language servers or `mcp.json`. The factory resolves
secrets for the [HTTPS call](s9-mcp-tool-call.md); it does not start a local
stdio server.

[ADR 0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) ·
[ADR 0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) ·
[Proposed version review](m5-customization-versions.md) · [BYOC run](s8-byoc-run.md)
