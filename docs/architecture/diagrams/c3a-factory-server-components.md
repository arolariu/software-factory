# C3a · Factory server components

Which server modules handle an owner action, and where do their effects go?

```mermaid
flowchart TB
  portal["Portal (web/shell + web/slices/*)"] --> http
  subgraph factory["Node process (server/core + server/slices/*)"]
    http["Composition & slice routes (core/composition/*)"] --> management["settings slice"]
    http --> identity["identity slice"]
    http --> repos["repositories, issues & pull-requests slices"]
    http --> stores["agents, skills, plugins, mcp-servers & loadouts slices"]
    http --> runs["runs slice (engine & commands)"]
    http --> jobs["jobs slice (scheduler)"]
    http --> byoc["runners slice (leases, scheduler & token broker)"]
    http --> telemetry["core/telemetry"]
    management --> identity
    http --> profiles["repo-connectors profile metadata"]
    profiles -->|Injected public descriptors| identity
    identity -->|Host and name validation constants| connectorContract["shared repo-connectors<br/>URL inspection & non-secret DTOs"]
    repos --> drafts["issues/drafting"]
    repos --> boards["issues/brainstorming<br/>Boards, peers and publication"]
    boards -->|Read context| drafts
    identity --> drafts
    runs --> cloud["GitHub-managed phases"]
    runs --> local["Factory-managed phases"]
    runs --> byocPhases["BYOC single-PR phases (runs/runtimes/byoc/)"]
    runs --> ledger["runs/store (requests & effects)"]
    runs --> activity["runs/activity & costs"]
    activity --> insights["insights slice · selection / range / whole run"]
    runs --> evidence["Reviewed PR file · read only"]
    runs --> stores
    byocPhases --> byoc
    byoc --> identity
    byoc --> stores
    byoc --> activity
    byoc --> mcpGw["Factory MCP gateway (slices/mcp-gateway/)"]
    mcpGw --> stores
    repos --> artifacts["artifacts slice (branch & metadata sync)"]
    jobs --> artifacts
    byoc --> artifacts
    runs --> artifacts
    repos --> classic["Classic Git connector"]
    runs --> classic
    evidence -->|Committed files| classic
    artifacts -->|Local checkpoint outbox| classic
  end
  identity --> vault[("Credential vault")]
  stores --> vault
  mcpGw --> vault
  repos --> db[("Application SQLite (v53)<br/>issue_brainstorms, issue_brainstorm_rounds,<br/>run_loadout_blobs, byoc_leases, byoc_questions, byoc_tool_audit")]
  boards --> db
  classic --> db
  classic --> localRepo["Host-approved Git repository"]
  identity --> db
  profiles --> db
  stores --> db
  byoc --> db
  mcpGw --> db
  artifacts --> db
  activity --> db
  ledger --> db
  jobs --> db
  local --> sdk["Local Copilot SDK"]
  drafts --> sdk
  boards -->|Isolated tool-free sessions| sdk
  jobs --> sdk
  cloud --> github["GitHub.com"]
  identity -->|Pinned linked device flow and identity proof| githubAuth["GitHub.com or configured GHE cloud"]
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
  class portal,http,management,identity,profiles,connectorContract,repos,stores,runs,jobs,byoc,mcpGw,telemetry,drafts,cloud,local,byocPhases,ledger,activity,insights,evidence,artifacts,vault,db,gateway internal
  class classic,boards internal
  class github,githubAuth,sdk,remoteMcp,sink,localRepo external
```

Blue denotes factory components and storage; grey denotes execution and output destinations.
Arrows show principal dependencies, not every call. The local SDK uses a repository
workspace for factory-managed issue runs, not for drafting. `factory-gateway` handles
the `iroh 1.5.0` QUIC runner link over private stdio NDJSON pipes, while `slices/mcp-gateway/`
inside Node authorizes and calls remote HTTPS MCP servers with vault secrets (local stdio
servers return `SANDBOX_UNAVAILABLE`). BYOC sessions forward SDK event types into
unified `run_activity_events` (`runtime_source = 'byoc'`).
The [BYOC bridge](../../../src/server/slices/runs/byoc-bridge.ts) normalizes runner
observations into [run activity](s3-poll-event-log-live-update.md).
The shared connector contract provides local URL inspection and public registration
schemas; it does not register enterprise authorization or make outbound requests.
Identity consumes public profile descriptors for its durable linked-device operations;
connector routes and the portal do not expose those operations yet.

Sources: [management runtime](../../../src/server/core/composition/management-runtime.ts),
[shared connector contract](../../../src/shared/slices/repo-connectors/),
[portal composition](../../../src/server/core/composition/portal.ts),
[portal workers](../../../src/server/core/composition/workers.ts), [module map](../README.md#building-blocks),
[ADR 0003](../../adr/0003-backend-one-node-process-fastify-modular-monolith.md),
[ADR 0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md),
[ADR 0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md),
[ADR 0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md),
[ADR 0028](../../adr/0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md),
[ADR 0032](../../adr/0032-vertical-slice-architecture-across-shared-server-and-web.md).
