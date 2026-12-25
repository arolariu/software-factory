# C3a · Factory server components

Which server modules handle an owner action, and where do their effects go?

```mermaid
flowchart TB
  portal["Portal (web/shell + web/slices/*)"] -->|Host name, then access level of the route| http
  subgraph factory["Node process (server/core + server/slices/*)"]
    http["Composition & slice routes (core/composition/*)"] --> management["settings slice"]
    http --> identity["identity slice"]
    http --> repos["repositories, issues & pull-requests slices"]
    http --> stores["agents, skills, plugins & mcp-servers slices"]
    http --> runs["runs slice (engine & commands)"]
    http --> jobs["jobs slice (scheduler)"]
    http --> telemetry["core/telemetry"]
    management --> identity
    http --> classic
    profiles["repo-connectors profile metadata"] -->|Injected public descriptors| identity
    identity -->|Host and name validation constants| connectorContract["shared repo-connectors<br/>URL inspection & non-secret DTOs"]
    repos --> drafts["issues/drafting"]
    repos --> boards["issues/brainstorming<br/>Boards, peers and publication"]
    boards -->|Read context| drafts
    drafts -->|Repository access and tokens| identity
    runs --> cloud["GitHub-managed phases"]
    runs --> local["Factory-managed phases"]
    runs --> ledger["runs/store (requests & effects)"]
    runs --> activity["runs/activity & costs"]
    http --> insights["insights slice · selection / range / whole run"]
    insights -->|Runs and usage| activity
    runs --> evidence["Reviewed PR file · read only"]
    stores -->|List tools over guarded HTTPS| remoteMcp["Public HTTPS MCP servers"]
    repos --> artifacts["artifacts slice (branch & metadata sync)"]
    jobs --> artifacts
    runs --> artifacts
    repos --> classic["Classic Git connector"]
    runs --> classic
    evidence -->|Committed files| classic
    artifacts -->|Local checkpoint outbox| classic
  end
  identity --> vault[("Credential vault")]
  management --> vault
  management --> db
  stores --> vault
  repos --> db[("Application SQLite")]
  boards --> db
  classic --> db
  classic --> localRepo["Host-approved Git repository"]
  identity --> db
  profiles --> db
  stores --> db
  artifacts --> db
  activity --> db
  ledger --> db
  jobs --> db
  local --> sdk["Local Copilot SDK"]
  drafts --> sdk
  stores -->|Tool-free generation| sdk
  identity -->|Models and quota| sdk
  boards -->|Isolated tool-free sessions| sdk
  jobs --> sdk
  cloud --> github["GitHub.com"]
  management -->|Device flows| githubAuth["GitHub.com sign-in"]
  identity -->|Identity proof and token refresh| githubAuth
  evidence -->|Check base and head, read listed file at immutable head| github
  repos --> github
  artifacts --> github
  jobs --> github
  telemetry --> sink["NDJSON and optional OTLP"]
  classDef internal fill:#1168bd,color:#fff,stroke:#08427b
  classDef external fill:#6b6b6b,color:#fff
  class portal,http,management,identity,profiles,connectorContract,repos,stores,runs,jobs,telemetry,drafts,cloud,local,ledger,activity,insights,evidence,artifacts,vault,db internal
  class classic,boards internal
  class github,githubAuth,sdk,remoteMcp,sink,localRepo external
```

Blue denotes factory components and storage; grey denotes execution and output destinations.
Arrows show principal dependencies, not every call. The local SDK uses a repository
workspace for factory-managed issue runs, not for drafting. The owner libraries
store definitions independently of both execution paths. Only the server reads
confirmed MCP header secrets for tool discovery.
The profile metadata, the URL inspector and the profile and linked-flow schemas are groundwork
for enterprise hosts. No route or page uses them yet
([ADR 0033](../../adr/0033-enterprise-repository-connectors.md)). The same shared folder also
holds the host patterns that Identity uses and the Classic Git request schemas.

Sources: [management runtime](../../../src/server/core/composition/management-runtime.ts),
[shared connector contract](../../../src/shared/slices/repo-connectors/),
[portal composition](../../../src/server/core/composition/portal.ts),
[portal workers](../../../src/server/core/composition/workers.ts), [module map](../README.md#building-blocks),
[ADR 0003](../../adr/0003-backend-one-node-process-fastify-modular-monolith.md),
[ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md),
[ADR 0037](../../adr/0037-two-execution-runtimes.md),
[ADR 0032](../../adr/0032-vertical-slice-architecture-across-shared-server-and-web.md).
