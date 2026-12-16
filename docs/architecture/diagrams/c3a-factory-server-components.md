# C3a · Factory server components

Which server modules handle an owner action, and where do their effects go?

```mermaid
flowchart TB
  portal["Portal"] --> http
  subgraph factory["Node process"]
    http["Fastify routes"] --> management["Setup and settings"]
    http --> identity["Sessions and grants"]
    http --> repos["Repository sync and edits"]
    http --> stores["Customization stores & run loadouts"]
    http --> runs["Run engine"]
    http --> jobs["Job scheduler"]
    http --> byoc["BYOC registry, leases, scheduler & token broker"]
    http --> telemetry["Telemetry"]
    management --> identity
    identity --> drafts["Drafting and catalog"]
    runs --> cloud["GitHub-managed phases"]
    runs --> local["Factory-managed phases"]
    runs --> byocPhases["BYOC single-PR phases (runs/byoc/)"]
    runs --> ledger["Run requests and effects"]
    runs --> activity["Unified run_activity_events & costs"]
    activity --> insights["Insights · selection / range / whole run"]
    runs --> evidence["Reviewed PR file · read only"]
    runs --> stores
    byocPhases --> byoc
    byoc --> identity
    byoc --> stores
    byoc --> activity
    byoc --> mcpGw["Factory MCP gateway (mcp-gateway/)"]
    mcpGw --> stores
    repos --> artifacts["Artifact store and metadata sync"]
    jobs --> artifacts
    byoc --> artifacts
    runs --> artifacts
  end
  identity --> vault[("Credential vault")]
  stores --> vault
  mcpGw --> vault
  repos --> db[("Application SQLite (v45)<br/>run_loadout_blobs, byoc_leases,<br/>byoc_questions, byoc_tool_audit")]
  stores --> db
  byoc --> db
  mcpGw --> db
  artifacts --> db
  activity --> db
  ledger --> db
  jobs --> db
  local --> sdk["Local SDK and Git workspace"]
  drafts --> sdk
  jobs --> sdk
  cloud --> github["GitHub.com"]
  byocPhases -->|Compare & PR API| github
  evidence -->|Check base and head, read listed file at immutable head| github
  repos --> github
  artifacts --> github
  jobs --> github
  byoc <-->|Private stdio NDJSON| gateway["factory-gateway (iroh 1.5.0)"]
  mcpGw -->|Guarded HTTPS| remoteMcp["Remote HTTPS MCP servers"]
  telemetry --> sink["NDJSON and optional OTLP"]
  classDef internal fill:#1168bd,color:#fff,stroke:#08427b
  classDef external fill:#6b6b6b,color:#fff
  class portal,http,management,identity,repos,stores,runs,jobs,byoc,mcpGw,telemetry,drafts,cloud,local,byocPhases,ledger,activity,insights,evidence,artifacts,vault,db,gateway internal
  class github,sdk,remoteMcp,sink external
```

Blue denotes factory components and storage; grey denotes execution and output destinations.
Arrows show principal dependencies, not every call. The local SDK uses a repository
workspace for factory-managed issue runs, not for drafting. `factory-gateway` handles
the `iroh 1.5.0` QUIC runner link over private stdio NDJSON pipes, while `mcp-gateway/`
inside Node authorizes and calls remote HTTPS MCP servers with vault secrets (local stdio
servers return `SANDBOX_UNAVAILABLE`). BYOC sessions forward 158 SDK event types into
unified `run_activity_events` (`runtime_source = 'byoc'`).

Sources: [composition](../../../src/server/management/runtime.ts),
[portal workers](../../../src/server/identity/portal.ts), [module map](../README.md#building-blocks),
[ADR 0003](../../adr/0003-backend-one-node-process-fastify-modular-monolith.md),
[ADR 0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md),
[ADR 0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md),
[ADR 0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md),
[ADR 0028](../../adr/0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md).
