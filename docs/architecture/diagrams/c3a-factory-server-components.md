# C3a · Factory server components

**Question it answers:** which modules make up the factory server, what does each own, and which ports connect them to each other, to the stores and to the outside?

```mermaid
flowchart TB
  owner["Owner<br/>[Person]"]
  portal["Portal<br/>[Svelte 5 SPA in the owner's browser]"]
  supervisor["Desktop supervisor<br/>[Rust, Linux/Windows/macOS]"]
  runners["Runners<br/>[Rust factory-runner]"]
  gateway["Gateway<br/>[Rust factory-gateway]"]

  subgraph server["Factory server: one Node 24 process, Fastify 5"]
    mHttp["http<br/>[Module]<br/>Routes, CSRF, problem codes"]
    mManagement["management<br/>[Module]<br/>Setup, owner claim, settings,<br/>device identity, desktop sidecar"]
    mIdentity["identity<br/>[Module]<br/>Sign-in, device flows, grants,<br/>token service, portal sessions"]
    mRepositories["repositories<br/>[Module]<br/>Reads, Sync, ArtifactStore<br/>and metadata sync"]
    mJobs["jobs<br/>[Module]<br/>Scheduled jobs CRUD, ETag sync,<br/>cron CAS scheduler, executors,<br/>draft publisher"]
    mTasks["tasks<br/>[Module]<br/>Single-session tasks"]
    mPersistence["persistence<br/>[Module]<br/>Migrations and stores"]
    mRuns["runs<br/>[Module]<br/>Run engine, effect ledger,<br/>Needs you, Insights reads"]
    subgraph mRuntimes["runtimes/*: one adapter per runtime"]
      rtGithub["runs/github-managed<br/>[Adapter]"]
      rtFactory["runs/factory-managed<br/>[Adapter]<br/>Local-session supervisor, git"]
      rtByoc["runs/byoc<br/>[Adapter]<br/>Single-PR phases, GitHub API validator"]
    end
    mConnectors["connectors<br/>[Module, planned]<br/>GitHub and Azure DevOps"]
    mDrafts["drafts<br/>[Module, planned]<br/>Drafts, versions, publish"]
    mCustomizations["capabilities<br/>[Module]<br/>Skills, plugins, MCP servers,<br/>pinned run loadouts"]
    mMcpGateway["mcp-gateway<br/>[Module]<br/>Remote HTTPS MCP gateway,<br/>schema-hash pinning, audit"]
    mByoc["byoc<br/>[Module]<br/>Gateway supervisor, pairing, registry,<br/>Copilot flows, workers/ metadata,<br/>leases, scheduler, questions, audit"]
    mEvents["events<br/>[Module, planned]<br/>Change notices, pollers"]
    pContract{{"Runtime contract<br/>[Port, planned]"}}
    pRunHost{{"RunHost<br/>[Port, planned]"}}
    pConnector{{"Connector port<br/>[Port, planned]"}}
    pHub{{"Event hub<br/>[Port, planned]"}}
    pBroker{{"Token broker<br/>[Port]"}}
    pVault{{"Vault<br/>[Port]"}}
  end

  sFactory[("factory.sqlite<br/>[SQLite, WAL]")]
  sVault[("credentials.sqlite<br/>[Encrypted vault]")]
  sBlobs[("run_loadout_blobs<br/>[Table in factory.sqlite]")]
  sWorkspaces[("Task workspaces<br/>[Directories]")]

  copilotRuntime["Copilot runtime<br/>[Copilot CLI, child of the Node SDK]"]
  extGithub["GitHub<br/>[External system]"]
  extAzure["Azure DevOps<br/>[External system]"]
  extEntra["Microsoft Entra ID<br/>[External system]"]
  extMcp["MCP servers<br/>[Remote over HTTPS,<br/>local as child processes]"]

  owner -->|"Uses, in a browser"| portal
  portal -->|"JSON API"| mHttp
  portal -.->|"Event stream"| mHttp
  supervisor -->|"Starts it, passes the vault key<br/>and a channel token"| mManagement
  mHttp -->|"Setup, settings"| mManagement
  mHttp -->|"Sign-in, grants"| mIdentity
  mHttp -->|"Reads, Sync, artifacts"| mRepositories
  mHttp -->|"Jobs CRUD, sync, run, publish"| mJobs
  mHttp -->|"Task reads"| mTasks
  mHttp -.->|"Run operations, Needs you"| mRuns
  mHttp -.->|"Drafts"| mDrafts
  mHttp -.->|"Skills, plugins, MCP servers"| mCustomizations
  mHttp -->|"Pairing, runners, BYOC settings"| mByoc
  mHttp -.->|"One stream per tab"| pHub
  mManagement -->|"Owner claim"| mIdentity
  mIdentity -->|"Grant tokens"| pVault
  pVault -->|"AES-256-GCM rows"| sVault
  mIdentity -->|"Device flow, grants"| extGithub
  mIdentity -->|"Legacy mode sign-in"| extEntra
  mIdentity -.->|"Device flow per organization"| extEntra
  mIdentity -->|"Catalog and quota"| copilotRuntime
  mPersistence -->|"Migrations, SQL"| sFactory
  mRuns -->|"Scoped session and checkpoint reads"| mPersistence
  mRepositories -->|"REST reads, Git Data &amp; GraphQL<br/>createCommitOnBranch (orphan artifact branch)"| extGithub
  mRuns -->|"Milestone outbox, delta hydration,<br/>ETag guard, Take over CAS"| mRepositories
  mJobs -->|"Signed CAS commits, tree/blob reads,<br/>owner-verified fast-forward"| mRepositories
  mJobs -->|"Read-through cache, publish effects"| mPersistence
  mJobs -->|"Factory-managed job sessions"| copilotRuntime
  mJobs -->|"Tracking issue + assignCopilot,<br/>published draft issues"| extGithub
  mRepositories -->|"REST reads, legacy mode"| extAzure
  mTasks -->|"Agent task status"| extGithub
  mRuns -.->|"Operations, advance"| pContract
  pContract -.->|"Implemented by each adapter"| mRuntimes
  mRuntimes -.->|"append, transition,<br/>effect, wake"| pRunHost
  pRunHost -.->|"Implemented by"| mRuns
  mRuns -.->|"Effects through performers"| pConnector
  mRuntimes -.->|"Reads"| pConnector
  mDrafts -.->|"Publish"| pConnector
  mEvents -.->|"Polls with ETags"| pConnector
  pConnector -.->|"Implemented by"| mConnectors
  mConnectors -.->|"REST, GraphQL, git"| extGithub
  mConnectors -.->|"REST, git"| extAzure
  rtGithub -.->|"Assign Copilot, agent tasks,<br/>Copilot code review"| extGithub
  rtFactory -.->|"Local sessions, JSON-RPC over stdio"| copilotRuntime
  rtFactory -.->|"Clone, commit, push"| sWorkspaces
  copilotRuntime -.->|"File tools only"| sWorkspaces
  mDrafts -.->|"Offline sessions"| rtFactory
  rtByoc -->|"Leases, questions, console"| mByoc
  mRuns -->|"Pins loadouts at start"| mCustomizations
  mRuns -.->|"Run events, after commit"| pHub
  pHub -.->|"Implemented by"| mEvents
  runners -->|"Runner link, iroh QUIC"| gateway
  gateway <-->|"Private stdio NDJSON pipes"| mByoc
  mByoc -->|"Gateway key, runner BYOC grants"| pVault
  mByoc -->|"workers/{runnerId}/meta-{rev}.json"| mRepositories
  mByoc -->|"token.get"| pBroker
  pBroker -->|"Tokens from grants"| mIdentity
  mByoc -->|"tool.call"| mMcpGateway
  mByoc -->|"loadout.get, blob.get"| mCustomizations
  mCustomizations -->|"Blobs by hash"| sBlobs
  mMcpGateway -->|"Pinned allowlist"| mCustomizations
  mMcpGateway -->|"A server's secrets"| pVault
  mMcpGateway -->|"Guarded HTTPS MCP (stdio returns SANDBOX_UNAVAILABLE)"| extMcp

  classDef person fill:#08427b,stroke:#052e56,color:#ffffff
  classDef built fill:#1168bd,stroke:#0b4884,color:#ffffff
  classDef planned fill:#1168bd,stroke:#0b4884,color:#ffffff,stroke-dasharray: 6 4
  classDef external fill:#6b6b6b,stroke:#4d4d4d,color:#ffffff
  class owner person
  class portal,supervisor,runners,gateway,mHttp,mManagement,mIdentity,mRepositories,mJobs,mTasks,mPersistence,mRuns,rtGithub,rtFactory,rtByoc,mCustomizations,mMcpGateway,mByoc,pBroker,pVault,sFactory,sVault,sBlobs,sWorkspaces,copilotRuntime built
  class mConnectors,mDrafts,mEvents,pContract,pRunHost,pConnector,pHub planned
  class extGithub,extAzure,extEntra,extMcp external
```

## Legend

| Look | Meaning |
|---|---|
| Dark blue | Person |
| Blue, solid border | Part of the product that exists on `main` (d690a20), at least in part |
| Blue, dashed border | Planned part of the product |
| Hexagon | A port: the interface one module offers the others |
| Cylinder | A store |
| Grey | Outside system |
| Solid arrow | Exists on `main` today |
| Dotted arrow | Planned |

## Notes

**What each module owns.** Tables named here are the cross-writer names; the [data model reference](../data-model.md) and [E1](e1-data-model.md) list every table and its owner, as [ADR 0021](../../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md) (proposed) requires.

| Module | Owns | Status |
|---|---|---|
| `http` | Routes, `Origin` and CSRF checks, problem codes; the event-stream endpoint ([ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md), proposed) | Built |
| `management` | Setup code, owner claim and rebind, instance settings, persistent device identity (`factory_instance`), the desktop sidecar | Built |
| `identity` | Sign-in, device flows, grants and the token service, portal sessions (`portal_sessions`, `oauth_intents`, `delegated_grants`, `runner_copilot_grants`, `credential_issuances`), and the vault in `credentials.sqlite` | Built; [ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) and [ADR 0028](../../adr/0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md) (proposed) decide the grants |
| `persistence` | The database connection and migrations; the migration ledger and backups | Built; ADR 0021 (proposed) renames migrations and adds the ledger and backups |
| `repositories` | Reads and Sync into snapshots; `ArtifactStore` (`artifact_branches`, `artifact_effects`) and receipt-bound work-item attachments; cross-device metadata sync (`work_item_metadata`, `synced_artifact_blobs`, `artifact_metadata_outbox`) | Built; manages the owner-scoped orphan artifact branch (`software-factory-artifacts-<owner-alias>`, `manifest.json` v2 with v1 auto-upgrade, active `attachments/`, `work-items/`, `runs/`, `jobs/`, and `workers/`) via serialized CAS commits (REST Git Data API for orphan creation, GraphQL `createCommitOnBranch` for signed updates and coalesced metadata batches), owner-verified multi-instance fast-forward, drift diff inspection, periodic zero-quota ETag polling, delta blob hydration, and namespace-scoped evidence-based reconciliation following the [issue #91 decision](../../plans/issue-91/adr.md), [ADR 0028](../../adr/0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md), [ADR 0029](../../adr/0029-scheduled-jobs-on-the-artifact-branch.md), [artifact branch design](../../superpowers/specs/2026-12-09-artifact-branch-storage-design.md) and [branch metadata sync design](../../superpowers/specs/2026-12-10-branch-metadata-sync-design.md); resolves owner alias through `identity` (`identities.login`); becomes the read/artifact half of `connectors` ([ADR 0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md)) |
| `jobs` | Scheduled jobs (`src/server/jobs/`): `job_instance_meta`, `job_branch_sync`, `job_records`, `job_versions`, `job_runs`, `job_draft_publish_effects`, `job_github_launch_effects`, `job_pending_completions`; YAML CRUD, incremental ETag sync, cron CAS scheduler, `factory_managed`/`github_managed` executors, and draft publisher | Built; durable state lives under `jobs/<job-id>/` on each repository's artifact branch, coordinated across owner instances via owner-verified fast-forward and Git-CAS slot claims ([ADR 0029](../../adr/0029-scheduled-jobs-on-the-artifact-branch.md), proposed; [scheduled jobs design](../../superpowers/specs/2026-12-10-scheduled-jobs-artifact-branch-design.md)) |
| `tasks` | Single-session tasks | Built; replaced by runs |
| `instructions` | Runtime-agnostic instruction blueprint engine, transport profiles, fencing and neutralizer helpers, and v2 plan and review artifact validators (`src/server/instructions/`) | Built; shared across runtimes and future drafting ([spec](../../superpowers/specs/2026-12-07-github-managed-instruction-schemas-design.md); [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md); [ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md), proposed) |
| `runs` | Run engine and state machine, sessions, pieces, `run_local_session_events`, effect ledger (`run_effects`), `run_cost_checkpoints`, Needs you, Insights reads; `runs/byoc/` single-PR orchestration | Built (`src/server/runs/`; [ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md), [ADR 0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md) v1 amendment, [ADR 0030](../../adr/0030-factory-managed-local-sdk-orchestrator.md), proposed) |
| `runtimes/*` | `github_managed`, `factory_managed` (`runs/factory-managed/`), and `byoc` (`runs/byoc/`) orchestration behind the run contract | Built (`src/server/runs/{factory-managed,byoc}/`; [ADR 0012](../../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md), [ADR 0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md), [ADR 0030](../../adr/0030-factory-managed-local-sdk-orchestrator.md), proposed) |
| `connectors` | The connector port and the GitHub and Azure DevOps connectors: reads, writes as effect performers, git credentials | Planned (ADR 0015, proposed) |
| `drafts` | `drafts`, `draft_versions`, `draft_messages`; publishing | Planned ([ADR 0014](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md), proposed) |
| `capabilities` (`customizations`) | Skills, plugins, MCP servers, `default_loadout_plugins`, and pinned per-run loadouts (`run_loadouts`, `run_loadout_items`, `run_loadout_blobs`) | Built (`src/server/capabilities/`; [ADR 0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md), proposed) |
| `mcp-gateway` | 7-step fail-closed tool-call authz, canonical schema-hash drift verification (`TOOL_CHANGED`), rate/concurrency caps, guarded remote HTTPS MCP clients with vault secrets, metadata-only `byoc_tool_audit` sink; refuses local stdio with `SANDBOX_UNAVAILABLE` | Built for remote HTTPS MCP (`src/server/mcp-gateway/`; [ADR 0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md), proposed) |
| `byoc` | `factory-gateway` child-process supervisor (private stdio NDJSON pipes), pairing and runner registry (`byoc_settings`, `runners`, `runner_pairings`, `runner_copilot_flows`), isolated per-runner Copilot flows, `workers/<runner-id>/meta-<rev>.json` publication, durable `byoc_leases`, oldest-ready-first scheduler, `ByocTokenBroker`, built-in tools & `byoc_questions`, `byoc_tool_audit` | Built (`src/server/byoc/`; ADRs 0008, 0009, 0019, 0028, proposed) |
| `events` | `change_notices`, `poll_cursors` and the pollers; the hub that announces committed run events and notices | Planned (ADR 0020, proposed) |

- **Workers on `main`.** `src/server/identity/portal.ts` wires every module and runs ADR 0003's durable operation loop: in-process workers on a 500 ms tick, each single-flight, for Sync (PR #5) and for supervised task starts (PR #13). PR #22 adds a third for runs. The planned loops join this tick: the run engine's `advance` (one in flight per run, ADR 0018), the pollers (ADR 0020) and the BYOC scheduler (ADR 0019), all proposed.
- **Names.** Planned module names are proposed in ADRs 0018 to 0021 and, with each table's owner, in the [data model reference](../data-model.md). PR #23 builds the skill and MCP server stores as `src/server/capabilities/`; Wave 2 proposes `customizations`, because *capabilities* are runtime capabilities (ADR 0010).
- **Ports.** Adapters call back only through `RunHost` and write to a platform only through `effect`. Arrows left out to keep the picture readable: the token broker's git credentials per push, taken from the connector port; MCP secrets that `customizations` writes through the vault port; every module's own tables, reached through `persistence`'s connection and written only by their owner module; the change notices every changing module appends to the hub; and the tokens adapters and connectors fetch from `identity` per call.
- **Outside the process.** The gateway and the desktop supervisor are Rust programs that ship in the factory's release ([ADR 0024](../../adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md), proposed); runners ship apart and reach `byoc` only through the gateway ([C3b](c3b-runner-components.md)). The Copilot runtime is GitHub's Copilot CLI, drawn in the product's colour as in C2 because the factory ships and starts it; the factory starts only the pinned one and checks its version first (ADR 0024). Local MCP servers run as separate processes in a process sandbox ([ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) rules 12 and 13, proposed).
- **Azure DevOps today.** `main` reads Azure DevOps only in the legacy identity mode, through an Entra sign-in for the repository purpose; ADR 0015 adds the device flow per organization, and ADR 0022 (proposed) removes the legacy mode.
- **Stores.** The blob store is the `customization_blobs` table in `factory.sqlite` ([plugins and loadouts design](../../superpowers/specs/2026-11-29-plugins-and-loadouts-design.md)); task workspaces are `<data>/workspaces/<run-id>/` (ADR 0013). Where each part runs in each deployment mode is in [D1](d1-deployment-and-runner-topologies.md).
- **Left solid.** `repositories` and `tasks` are built, so they stay solid until the code that replaces them merges.

## Sources

[ADR 0003](../../adr/0003-backend-one-node-process-fastify-modular-monolith.md) · [ADR 0004](../../adr/0004-storage-embedded-sqlite-and-a-separate-vault.md) · [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) · ADRs 0012 to 0024, [ADR 0028](../../adr/0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md), and [ADR 0029](../../adr/0029-scheduled-jobs-on-the-artifact-branch.md), linked above · [BYOC pairing, gateway, and runner management design](../../superpowers/specs/2026-12-10-factory-byoc-pairing-and-gateway-design.md) · [Runtime contract](../../superpowers/specs/2026-11-29-runtime-contract-design.md) · [Factory MCP gateway design](../../superpowers/specs/2026-11-29-factory-mcp-gateway-design.md) · [BYOC runner design](../../superpowers/specs/2026-11-29-byoc-runner-design.md) · [Architecture overview, §6](../README.md#6-building-blocks) · [C2 Containers](c2-containers.md)
