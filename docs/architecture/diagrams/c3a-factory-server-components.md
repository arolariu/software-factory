# C3a · Factory server components

Which server modules handle an owner action, and where do their effects go?

```mermaid
flowchart TB
  portal["Portal"] --> http
  subgraph factory["Node process"]
    http["Fastify routes"] --> management["Setup and settings"]
    http --> identity["Sessions and grants"]
    http --> repos["Repository sync and edits"]
    http --> stores["Customization stores"]
    http --> runs["Run engine"]
    http --> jobs["Job scheduler"]
    http --> byoc["Runner registry"]
    http --> telemetry["Telemetry"]
    management --> identity
    identity --> drafts["Drafting and catalog"]
    runs --> cloud["GitHub-managed phases"]
    runs --> local["Factory-managed phases"]
    runs --> ledger["Run requests and effects"]
    runs --> activity["Activity and costs"]
    activity --> insights["Insights · selection / range / whole run"]
    runs --> evidence["Reviewed PR file · read only"]
    repos --> artifacts["Artifact store and metadata sync"]
    jobs --> artifacts
    byoc --> artifacts
    runs --> artifacts
  end
  identity --> vault[("Credential vault")]
  stores --> vault
  repos --> db[("Application SQLite")]
  artifacts --> db
  activity --> db
  ledger --> db
  jobs --> db
  local --> sdk["Local SDK and Git workspace"]
  drafts --> sdk
  jobs --> sdk
  cloud --> github["GitHub.com"]
  evidence -->|Check base and head, read listed file at immutable head| github
  repos --> github
  artifacts --> github
  jobs --> github
  byoc -->|stdio| gateway["factory-gateway"]
  telemetry --> sink["NDJSON and optional OTLP"]
  classDef internal fill:#1168bd,color:#fff,stroke:#08427b
  classDef external fill:#6b6b6b,color:#fff
  class portal,http,management,identity,repos,stores,runs,jobs,byoc,telemetry,drafts,cloud,local,ledger,activity,insights,evidence,artifacts,vault,db,gateway internal
  class github,sdk,sink external
```

Blue denotes factory components and storage; grey denotes execution and output destinations.
Arrows show principal dependencies, not every call. The local SDK uses a repository
workspace for issue runs, not for drafting. The gateway handles the runner link, not
an issue-run adapter.

Sources: [composition](../../../src/server/management/runtime.ts),
[portal workers](../../../src/server/identity/portal.ts), [module map](../README.md#building-blocks),
[ADR 0003](../../adr/0003-backend-one-node-process-fastify-modular-monolith.md),
[ADR 0028](../../adr/0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md).
