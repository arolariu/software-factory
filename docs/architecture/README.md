# Software Factory architecture

The entry point to the design: what the system is, how it is cut, and where each decision and diagram lives. Coding agents: read this page, then the [glossary](../../GLOSSARY.md), the [ADR index](../adr/README.md) and [AGENTS.md](../../AGENTS.md).

> Wave 3, 29 November 2026. ADRs 0012–0024 are *proposed*: they record what the owner settled and the defaults the owner accepted, and propose the rest for the owner's decision. Items marked *planned* point at records that later waves write; the ADR index reserves their numbers (0025, Wave 4).

## 1. What it is

Software Factory is a self-hosted portal with one owner ([ADR 0011](../adr/0011-one-owner-per-factory-and-every-capability-on.md)). The owner signs in with GitHub, connects repositories on GitHub and Azure DevOps, triages their work items and pull requests, drafts new work items with Copilot, and starts runs: Copilot agents plan, implement and review a change for one work item on one of three runtimes ([ADR 0010](../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md)). Skills, plugins and MCP servers are first-class objects the owner manages in the portal; they reach agents through BYOC runs.

It is not a CI system, a Git host, a multi-user service or an editor, and it has no agent runtime of its own beyond a thin wrapper around the Copilot SDK.

The portal's screens follow the control-room design in PR #20 (`docs/superpowers/specs/2026-11-28-portal-control-room-design.md`), which supersedes the earlier [UI/UX vision](../ux/ui-ux-vision.md) for screens, states and visual language.

## 2. Quality goals

In priority order:

1. **Safe side effects.** Every write outside the factory comes from the owner's intent, happens once, is recorded in the effect ledger and survives a crash.
2. **Secrets stay home.** Grant tokens and MCP secrets live in the vault. Agents get short-lived tokens scoped to a lease or a session. Nothing secret is logged or sent to the browser.
3. **One model for everything.** One run model, one API, one event stream and one portal for three runtimes and two platforms.
4. **Buildable by agents.** Decisions, terms and diagrams live in the repository as text that agents can read and change ([ADR 0000](../adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md)).
5. **Simple to run.** One server process and SQLite. A runner is optional.

## 3. Constraints

| Constraint | Source |
|---|---|
| A Svelte 5 single-page app built by Vite, served from the factory's own origin | ADR 0002 |
| One Node 24 process: a Fastify 5 modular monolith with an in-process durable operation loop | ADR 0003 |
| better-sqlite3 in WAL mode: `factory.sqlite` plus an encrypted `credentials.sqlite`, with the key outside both; one writer | ADR 0004 |
| The GitHub Copilot SDK is the only LLM API: Node SDK 1.0.34 in the factory, Rust SDK 2.0.4 in the runner | ADR 0010; exact pins in [ADR 0024](../adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md) (proposed) |
| A GitHub App with device flow and user-to-server tokens; one owner | ADR 0011; one owner grant in [ADR 0022](../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) (proposed) |
| No inbound webhooks: a desktop or local instance has no public address, so the factory polls the platforms | ADR 0005; [ADR 0020](../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md) (proposed) |
| Platforms: GitHub (github.com including EMU; GHE.com once spike I4 passes, [ADR 0022](../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md), proposed) and Azure DevOps Services. Not GitHub Enterprise Server | ADR 0010; [ADR 0015](../adr/0015-one-connector-per-platform-and-azure-devops-writes.md) (proposed) |

## 4. Context

Diagrams: [C1 System context](diagrams/c1-system-context.md) · [U1 Actors and use cases](diagrams/u1-actors-and-use-cases.md)

The owner uses the portal in a browser and, for BYOC, installs and pairs runners. The factory talks to GitHub (sign-in, REST, GraphQL, git, the Copilot cloud agent, Copilot code review), to Azure DevOps (REST, git), to GitHub's Copilot API (local sessions) and to the MCP servers the owner configures. A runner talks only to its factory (the runner link), to GitHub's Copilot API, to the platforms' git endpoints and to package registries. The team sees results on the platforms and never opens the portal.

## 5. Solution strategy

| Concern | Approach | Record |
|---|---|---|
| Where agents run | Three runtimes behind one contract; the owner picks per run; no automatic fallback | ADR 0010 |
| Who uses it | One owner; everything merged is on; only real preconditions stop an action | ADR 0011 |
| Platforms | One connector per platform, behind one connector port; Azure DevOps through Entra delegated sign-in | [ADR 0015](../adr/0015-one-connector-per-platform-and-azure-devops-writes.md) (proposed) |
| Drafting | Offline local sessions with no tools on factory-managed; drafts versioned in the factory; **Create** publishes through the connector and the effect ledger | [ADR 0014](../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md) (proposed) |
| Frontend evidence | Labeled capture placeholders at drafting and creation; real before and after images at PR completion, re-evaluated from live evidence | [Visual-evidence decision](../plans/issue-77/adr.md) (proposed); [run design](../superpowers/specs/2026-11-29-run-engine-design.md#retries) |
| Customizations | Skills and plugins delivered as one pinned loadout plugin in each BYOC session's Copilot home; MCP tool calls through the runner's shim and the runner link to the factory MCP gateway | [ADR 0016](../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md), [ADR 0017](../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) (proposed) |
| GitHub-managed runs | One draft PR from plan to review: owner approval, `@copilot` implementation and mention review, then a head-bound Copilot code review fallback; findings return through `@copilot` fix passes | [ADR 0012](../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) (proposed) |
| Factory-managed runs | One local session with file tools in a task workspace; the factory checks the diff, commits, pushes and opens the PR | [ADR 0013](../adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) (proposed) |
| Runtime contract | Capabilities, availability, lifecycle operations and normalized run events, shared by the three adapters | ADR 0010; [runtime contract spec](../superpowers/specs/2026-11-29-runtime-contract-design.md) |
| Own compute | A Rust runner, one iroh link, a container per session, tokens per lease; single binary with embedded loopback UI and per-user OS service | ADRs 0007–0009; [ADR 0027](../adr/0027-byoc-runner-embedded-ui-and-per-user-service.md) (proposed) |
| Run model | One state machine for every runtime; blockers become Needs you items; retries name their target | [ADR 0018](../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) (proposed) |
| Durability | Persist first; external writes through the effect ledger; reconcile after a restart; an effect whose outcome stops mattering is `abandoned`, never `failed` | ADR 0005 points 7–8; [ADR 0018](../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) (proposed) |
| Live updates | Poll every connection in the background within a rate budget; write run events and change notices; push them over one event stream per tab | ADR 0005 points 6–7; [ADR 0020](../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md) (proposed) |
| Repository recovery | An unavailable snapshot returns immediately and schedules one background Sync through the existing queue; a per-connection cooldown limits repeated triggers and later reads report syncing | [Issue #39 ADR](../plans/issue-39/adr.md) (proposed) |
| Issue views | Sync normalizes close reasons and indexes each work item as Open, Closed or Archived without changing its binary lifecycle state | [Issue #85 ADR](../plans/issue-85/adr.md) (proposed); [S2](diagrams/s2-connect-a-repository-and-sync.md) |
| Artifact storage | One owner-scoped orphan branch (`software-factory-artifacts-<owner-alias>`) per connected repository, rooted at `manifest.json` (schema v2, backwards-compatible with v1) with active `attachments/`, cross-device `work-items/` and `runs/` metadata snapshots (Mirror + explicit Take over), `jobs/` and `workers/` namespaces; serialized CAS writes (`createCommitOnBranch` signed commits for updates and coalesced metadata batches), owner-verified fast-forward across owner instances, drift diff review, `artifact_branches`/`artifact_effects` and `artifact_metadata_outbox` | [Issue #91 decision](../plans/issue-91/adr.md) (proposed); [ADR 0028](../adr/0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md), [ADR 0029](../adr/0029-scheduled-jobs-on-the-artifact-branch.md) (proposed); [artifact branch design](../superpowers/specs/2026-12-09-artifact-branch-storage-design.md); [branch metadata sync design](../superpowers/specs/2026-12-10-branch-metadata-sync-design.md) |
| Scheduled jobs | Per-repository recurring and on-demand Copilot sessions stored under `jobs/<job-id>/{job.yaml, versions/vN.yaml, runs/<run-key>.yaml}` on the artifact branch; local SQLite read-through cache, conditional ETag sync, Git-CAS cron slot claims, capability-checked execution without runtime fallback, and owner-gated draft publication | [ADR 0029](../adr/0029-scheduled-jobs-on-the-artifact-branch.md) (proposed); [scheduled jobs design](../superpowers/specs/2026-12-10-scheduled-jobs-artifact-branch-design.md) |
| BYOC dispatch | One runner per run; sessions start as it has room, within an account limit of 3 running sessions; v1 ships single-PR runtime parity over the durable lease/epoch/scheduler contract | [ADR 0019](../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md) (proposed, v1 amendment 2026-12-13) |
| Identity | One GitHub App; signing in creates the owner grant; short-lived tokens, refreshed by one token service | [ADR 0022](../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) (proposed) |
| Trust | Agents and platform text are untrusted at every boundary | [ADR 0023](../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) (proposed); [threat model](threat-model.md) |
| Data and versions | One owner module per table; timestamped migrations after a backup; exact version pins | [ADR 0021](../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md), [ADR 0024](../adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md) (proposed); [data model](data-model.md) |

For the current GitHub.com AI draft endpoint, the factory sparsely indexes regular text documents under root
`docs/`, `adr/`, and `adrs/`, including the `docs/adr/` ADR layout, using bounded REST reads of the default
branch. There is no local working copy: the factory, not the offline tool-less session, reads and ranks the
documents. Its in-memory index is keyed by connection, repository and revision; refresh invalidates it and a
changed revision rebuilds it. Selected excerpts are fenced as untrusted reference data. Missing, unsupported,
failed or slow retrieval falls back to the idea-only prompt while the request is live. The portal's loading
stages are client-only estimates, not server progress.
The [issue plan](../plans/issue-78/plan.md)'s original working-copy breakdown and acceptance wording predate
the [GitHub REST decision](../plans/issue-78/adr.md); they do not describe the current implementation.

## 6. Building blocks

Diagrams: [C2 Containers](diagrams/c2-containers.md) · [C3a Factory server components](diagrams/c3a-factory-server-components.md) · [E1 Data model](diagrams/e1-data-model.md) · [X1 Portal sitemap](diagrams/x1-portal-sitemap.md). Tables, owners and retention: the [data model](data-model.md).

| Container | Technology | Responsibility | Today |
|---|---|---|---|
| Portal | Svelte 5 SPA | Triage, drafts, runs, customizations, runners, settings | Read-only workbench on `main`; the control-room design is PR #20 |
| Factory server | Node 24, Fastify 5 | API and server-sent events, run engine, connectors, runtime adapters, stores, MCP gateway, runner endpoint | Identity, management, sync and read APIs built |
| Factory store | SQLite `factory.sqlite` | Connections, snapshots, drafts, runs, event log, effect ledger, customization stores | Migrations 001–010 |
| Vault | SQLite `credentials.sqlite`, AES-256-GCM | Grant tokens, MCP secrets | Built |
| Copilot runtime | Copilot CLI child started by the Node SDK, JSON-RPC over stdio | Factory-managed and drafting sessions | Used for the Copilot catalog and quota; local sessions planned; pinned with the SDK ([ADR 0024](../adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md), proposed) |
| Task workspaces | Directories on the data volume | One shallow checkout per factory-managed run | Planned ([ADR 0013](../adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md), proposed) |
| Local MCP servers | Separate low-privilege processes in a process sandbox (ADR 0023) | stdio MCP servers behind the gateway, each with only its own secrets | Planned ([ADR 0017](../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md), proposed) |
| Gateway | Rust `factory-gateway` | Accepts runner links over iroh 1.5.0 QUIC and exchanges frames with Fastify over private stdio NDJSON pipes | Built (ADRs 0008, 0028) |
| Runner | Rust `factory-runner` | Leases, capacity, hardened containers, `gitoxide` clone + host `git push`, pinned loadouts, SDK MCP shim, redacted console outbox, embedded loopback UI, per-user OS service ([C3b](diagrams/c3b-runner-components.md)) | Built (ADRs 0007, 0016, 0017, 0019, 0027) |
| Session containers | Docker or Podman | One BYOC session each: pinned `copilot-cli`, `/workspace`, read-only `/loadout`, `/copilot-home` | Built (ADR 0007) |

Server modules on `main`, and the ones planned:

| Module | Owns | Status |
|---|---|---|
| `identity` | Sign-in, device flows, grants and the token service, portal sessions, the vault | Built; one owner grant in [ADR 0022](../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) (proposed) |
| `management` | Setup, owner claim, settings, device identity (`factory_instance`), desktop sidecar | Built |
| `repositories` | GitHub and Azure DevOps reads, sync, unavailable-snapshot recovery, `ArtifactStore` (`artifact_branches`, `artifact_effects`, work-item attachments) and cross-device metadata sync (`work_item_metadata`, `synced_artifact_blobs`, `artifact_metadata_outbox`) | Built; unavailable reads use the existing single-flight Sync worker ([issue #39 ADR](../plans/issue-39/adr.md)); `ArtifactStore` eagerly initializes an owner-scoped orphan branch (`software-factory-artifacts-<owner-alias>`) with `manifest.json` (schema v2, v1 auto-upgraded on first metadata write) after connect, writes via serialized compare-and-swap commits (REST Git Data API for orphan creation, GraphQL `createCommitOnBranch` for signed updates and coalesced `work-items/`/`runs/` metadata batches), supports owner-verified multi-instance fast-forward and drift diff inspection, hydrates delta blobs into local SQLite via periodic zero-quota ETag polling and Sync, pauses on unverified/foreign drift until explicit owner recovery, and serves work-item screenshots under `attachments/` with receipt-bound publication after neutralization and authenticated same-origin preview ([issue #91 decision](../plans/issue-91/adr.md); [ADR 0028](../adr/0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md); [ADR 0029](../adr/0029-scheduled-jobs-on-the-artifact-branch.md); [artifact branch design](../superpowers/specs/2026-12-09-artifact-branch-storage-design.md); [branch metadata sync design](../superpowers/specs/2026-12-10-branch-metadata-sync-design.md)). Becomes the read/artifact half of `connectors` ([ADR 0015](../adr/0015-one-connector-per-platform-and-azure-devops-writes.md)) |
| `jobs` | Scheduled jobs (`src/server/jobs/`): artifact-branch YAML CRUD, incremental ETag sync projector, SQLite read-through cache (`job_*`), IANA cron scheduler with Git-CAS slot claims, `factory_managed` and `github_managed` job executors, and idempotent draft issue publisher | Built; stores durable job definitions, immutable versions, and neutralized run records under `jobs/<job-id>/` on each connected repository's artifact branch, checks runtime capabilities without fallback, and requires explicit owner publication for staged drafts ([ADR 0029](../adr/0029-scheduled-jobs-on-the-artifact-branch.md), proposed; [scheduled jobs design](../superpowers/specs/2026-12-10-scheduled-jobs-artifact-branch-design.md)) |
| `tasks` | Single-session tasks | Built; replaced by runs |
| `persistence` | Migrations and stores | Built; [ADR 0021](../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md) (proposed): timestamped migrations, a ledger, pre-migration backups |
| `http` | Routes | Built |
| `telemetry` | End-to-end OpenTelemetry SDK bootstrap (`bootstrap.ts`, `src/server/telemetry/*`), centralized ADR 0023 sanitization (`sanitize.ts`), NDJSON exporters, unified `TelemetrySink` (`stdout` + rolling `<dataDir>/telemetry/otel.ndjson` + 2,000-record ring buffer), `/api/telemetry/{config,ingest,recent,stream}` routes, and optional OTLP fan-out; paired with browser OTel JS v3 (`src/web/telemetry/*`) | Built ([ADR 0031](../adr/0031-vendor-neutral-opentelemetry-with-unified-console-sink.md), proposed; [telemetry flow](diagrams/telemetry-flow.mmd)) |
| `instructions` | Runtime-agnostic instruction blueprint engine, transport profiles, fencing and neutralizer helpers, and v2 plan and review artifact validators (`src/server/instructions/`) | Built; shared across runtimes and future drafting ([spec](../superpowers/specs/2026-12-07-github-managed-instruction-schemas-design.md); [ADR 0010](../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md); [ADR 0023](../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md), proposed) |
| `runs` | Run engine, effect ledger, Needs you, run cost checkpoints and projection, `github_managed`, `factory_managed`, and `byoc` (`src/server/runs/byoc/`) single-PR runtime orchestration | Built (`src/server/runs/`); full multi-PR BYOC swarm planned ([ADR 0018](../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md), [ADR 0019](../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md), [ADR 0030](../adr/0030-factory-managed-local-sdk-orchestrator.md), proposed) |
| `connectors` | The connector port; the GitHub and Azure DevOps connectors | Planned ([ADR 0015](../adr/0015-one-connector-per-platform-and-azure-devops-writes.md)) |
| `runtimes/*` | The `github-managed`, `factory-managed` and `byoc` adapters behind the runtime contract | Built under `src/server/runs/{factory-managed,byoc}/` ([ADR 0012](../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md), [ADR 0019](../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md), [ADR 0030](../adr/0030-factory-managed-local-sdk-orchestrator.md)) |
| `drafts` | Drafting sessions, drafts, publishing | Planned ([ADR 0014](../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md)) |
| `customizations` | Skills, plugins, MCP servers, default loadouts (`default_loadout_plugins`), and content-addressed pinned per-run loadouts (`run_loadouts`, `run_loadout_items`, `run_loadout_blobs`) | Built as `src/server/capabilities/` ([ADR 0016](../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md)); Wave 2 proposes renaming to `customizations` |
| `mcp-gateway` | Tool calls from BYOC sessions (`src/server/mcp-gateway/`): 7-step fail-closed authz, remote HTTPS MCP clients via `network-guard`, canonical schema-hash drift checks (`TOOL_CHANGED`), rate/concurrency caps, metadata-only `byoc_tool_audit`; local stdio returns `SANDBOX_UNAVAILABLE` | Built for remote HTTPS MCP ([ADR 0017](../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md)); local stdio sandbox deferred until ADR 0023 proof passes |
| `byoc` | `factory-gateway` stdio supervisor, pairing, runner registry, isolated Copilot grants, `workers/` metadata, durable `byoc_leases`, oldest-ready-first scheduler, `ByocTokenBroker`, built-in tools & `byoc_questions`, `byoc_tool_audit` | Built (`src/server/byoc/`; ADRs 0008, 0009, 0019, 0028) |
| `events` | Change notices, event hub, event streams, pollers, poll cursors, rate budgets | Planned ([ADR 0020](../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md), proposed) |

The current GitHub issue composer accepts up to 10 screenshots of 10 MiB each
through `ArtifactStore`. Validated PNG, JPEG, GIF or WebP images are committed
via compare-and-swap Git Data API writes to `attachments/<uuid>.<ext>` on the
connection's bound orphan branch `software-factory-artifacts-<owner-alias>`
(rooted at `manifest.json` schema v2, with `work-items/` and `runs/` active for
cross-device metadata sync and `jobs/` and `workers/` strictly drift-gated for
later phases), and receipt-bound images are previewed through the authenticated
same-origin proxy (`no-store`, `nosniff`, verified blob SHA and SHA-256). The
issue body carries a token-free commit-pinned URL; private access still depends
on GitHub authorizing the viewer. Unreferenced uploads remain as orphans on
the artifact branch; the factory never force-pushes or automatically deletes
them. Cross-device work-item provenance (`work-items/<key>.json`) and full
structured run snapshots (`runs/<run-id>.json`, excluding secrets, tokens and
raw transcripts) publish asynchronously from `artifact_metadata_outbox` in
coalesced GitHub-signed `createCommitOnBranch` batches. Each batch also
reconciles `work-items/schema.json` and `runs/schema.json`, derived from the
local TypeBox contracts, beside the metadata. Readers discover `schema.json`
in the metadata file's directory, verify it against the trusted local catalog
and still apply local validation; branches without a sibling schema use local
validation alone. Invalid published schemas block hydration and pause run
writes until ownership can be verified, and invalid
required local schemas defer publication. Unchanged bytes do not cause a
schema-only commit. Obsolete managed schema removals share the same bounded
CAS commit
([issue #124 decision](../plans/issue-124/adr.md), proposed). Metadata hydrates
read-only into other installations (**Mirror + explicit Take over**): active runs owned
by another device display *"Active on `<device>`"* until the owner explicitly
takes over (`POST /api/runs/:id/takeover`, bumping `ownership_epoch` via CAS),
while a pre-write conditional ETag guard causes the prior device to step down
before making external mutations. Missing write permission or 0-commit empty
repositories degrade only `artifact_branches` to `unavailable` without breaking
repository reads or local run execution. The live private-repository rendering
and zero-CI-trigger smoke proof remains open before this proposed decision can
be accepted.

Planned module names are proposals; the [data model](data-model.md) gives each table one owner module ([ADR 0021](../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md), proposed), and [C3a](diagrams/c3a-factory-server-components.md) draws the modules and their ports.

## 7. Runtime view

| Scenario | In short | Diagrams |
|---|---|---|
| Sign in and claim | Operator setup code, then the device flow, which creates the owner grant for sign-in, connections and Copilot, then the owner's session | [S1](diagrams/s1-sign-in-claim-and-grants.md) |
| Connect and sync | The owner adds a repository; the connector reads work items and pull requests into snapshots; background polls every 5 minutes and change notices keep open tabs fresh | [S2](diagrams/s2-connect-a-repository-and-sync.md), [S3](diagrams/s3-poll-event-log-live-update.md) |
| Draft and publish | An offline local session helps write the text; **Create** publishes through the connector | [S4](diagrams/s4-draft-and-publish-a-work-item.md), [L4](diagrams/l4-draft-to-published-work-item.md), [M3](diagrams/m3-draft-states.md) |
| GitHub-managed run | Copilot opens a draft PR holding the plan; the owner approves; `@copilot` implements and reviews on the same PR. A clean mention review schedules native Copilot code review once for that head; findings fix and return to mention review, while clean or skipped fallback results continue; an optional bounded conflict-resolution stage initially attributes the resolver to the pinned merger (fallback: implementer), while GitHub selects the mention model. A failed stage offers an owner-guided re-launch on the same run; the owner explicitly merges in the portal or on GitHub | [S5](diagrams/s5-github-managed-run.md), [L1](diagrams/l1-issue-to-pr-github-managed.md), [M2](diagrams/m2-github-agent-task-states.md), ADR 0026, [issue #76 decision](../plans/issue-76/adr.md) |
| Factory-managed run | A workspace per run; one local session with file tools; the factory checks the diff, commits, pushes and opens the PR | [S6](diagrams/s6-factory-managed-run.md), [L2](diagrams/l2-issue-to-pr-factory-managed.md) |
| BYOC run | Pairing, then a lease to a paired runner; planner; owner approval; implementers in containers with the pinned loadout, as the run's runner has room, within the account limit (3 running sessions); MCP tools through the gateway; the runner pushes; the factory opens a draft PR per piece; reviewer rounds | [S7](diagrams/s7-pair-a-runner.md), [S8](diagrams/s8-byoc-run.md), [S9](diagrams/s9-mcp-tool-call.md), [L3](diagrams/l3-issue-to-prs-byoc.md), [M4](diagrams/m4-runner-and-lease-states.md) |
| Run states | One state machine on every runtime; the most urgent blocker shows | [M1](diagrams/m1-run-states.md) |
| Talk to a run | Approve, answer and steer from "Needs you" | [S10](diagrams/s10-needs-you.md) |
| Stop and recover | Stop, crash and restart; the effect ledger and reconcile keep it safe | [S11](diagrams/s11-stop-and-recovery.md), [M6](diagrams/m6-effect-ledger-entry.md) |
| Scheduled job | Owner creates or versions a job on a repository's artifact branch; multiple instances sync via conditional ETags and owner-verified fast-forward; cron slots deduplicate via Git-CAS slot claims; `factory_managed` or `github_managed` executes and writes neutralized outputs/drafts; owner explicitly publishes staged draft issues | [ADR 0029](../adr/0029-scheduled-jobs-on-the-artifact-branch.md), [scheduled jobs design](../superpowers/specs/2026-12-10-scheduled-jobs-artifact-branch-design.md#5-architecture--diagrams) |
| Tokens | Issue, refresh, rotate, revoke | [S12](diagrams/s12-token-lifecycle.md) |

## 8. Deployment view

| Mode | Shape | Notes |
|---|---|---|
| Hosted | A non-root, read-only-root image on Podman or Rancher Desktop, behind trusted HTTPS ingress to port 3000, with a `/data` volume | The factory-managed runtime and local MCP servers run inside this container |
| Desktop | Linux x64 AppImage, Windows x64 per-user NSIS installer, or Apple Silicon DMG; the Rust supervisor launches Node directly on 127.0.0.1 with a channel token; the OS secure store holds the vault key | Tauri window, native proxy and target-native package CI are built |
| Local | `npm start` on 127.0.0.1:3000 | Development only (ADR 0005, point 9) |

Runner topologies (ADR 0008):

| Topology | Path | Status |
|---|---|---|
| Same host | Gateway on loopback | Phase 1. When the factory runs in a container on that host, the gateway's QUIC/UDP port is published on host loopback and the pairing ticket carries `127.0.0.1:<port>` (ADR 0008's proposed amendment) |
| Same network | Direct, with addresses from the pairing ticket | No phase yet; no discovery |
| Remote | Hole-punched when possible, otherwise through a self-hosted relay | Phase 2 |

[D1 Deployment and runner topologies](diagrams/d1-deployment-and-runner-topologies.md) draws both tables; [S7 Pair a runner](diagrams/s7-pair-a-runner.md) shows pairing on each topology.

## 9. Cross-cutting concepts

- **Identity and grants.** One GitHub App and three kinds of grant: the owner grant, created by signing in, serves sign-in, connections and Copilot; each runner's BYOC grant serves its sessions and its git on GitHub; each Azure DevOps organization has an Entra organization grant ([ADR 0015](../adr/0015-one-connector-per-platform-and-azure-devops-writes.md), proposed). Tokens are short-lived and refreshed by one token service; revoking a grant rotates it ([ADR 0022](../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md), proposed; [S12](diagrams/s12-token-lifecycle.md)).
- **Secrets.** Only the vault holds long-lived secrets. MCP secrets never leave the factory: the gateway uses them, and no container sees them. This closes ADR 0009's accepted risk that MCP secrets enter the container ([ADR 0017](../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md), proposed).
- **Durable effects.** Reserve, perform, then confirm by the platform's reference; an uncertain result goes to `needs_recovery`, never to a blind retry. Built for tasks on `main` (PR #13); [ADR 0018](../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) (proposed) generalizes it to every runtime, and an effect whose outcome stops mattering becomes `abandoned`.
- **Events.** Persist first, then notify. Run events (per run, gapless `seq`) and change notices (factory-wide, kept 7 days) are written in the transaction of the change; one event stream per tab resumes exactly with `Last-Event-ID`. Every connection is polled in the background every 5 minutes, within one rate budget per host and account. Events carry no transcripts, prompts or tokens (ADR 0005; [ADR 0020](../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md), proposed).
- **Errors.** Problem responses with stable codes. `CAPABILITY_UNAVAILABLE` only for a failed precondition (ADR 0011).
- **Injection safety.** Agents and platform text are untrusted at every boundary. Every text the factory writes to a platform passes one neutralizer (`@mentions`, HTML comments, character references); untrusted text reaches agents only fenced; local MCP servers run in a process sandbox ([ADR 0023](../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md), proposed; [threat model](threat-model.md), [T1](diagrams/t1-trust-boundaries-and-data-flows.md)).
- **Data.** Each table has one owner module that alone writes it; migrations are timestamped and applied after a backup pair of both databases ([ADR 0021](../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md), proposed; [data model](data-model.md)).
- **Versions.** Exact pins for the SDKs, the Copilot runtime, Node, git, iroh and the Rust toolchain, each moved by one tested pull request; the runner link accepts the current and previous major, the MCP gateway the current and previous revision ([ADR 0024](../adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md), proposed).
- **Usage and cost.** Run observers capture normalized Tasks API and Copilot SDK samples in runs-owned stage checkpoints; the run detail, list and overview read their durable projection. A bounded background pass after startup attempts to hydrate missing checkpoints without blocking readiness. Missing measurements remain unmeasured, and merge has no measured Copilot session cost. Measured usage stays with its run; no compute cost or budgets yet. See the [data model](data-model.md#runs) and [restart sequence](diagrams/s11-stop-and-recovery.md).
- **Insights projection.** Runs-owned summary and paginated drill reads select sessions in the requested duration, resolve durable usage against the complete matching run history, and aggregate allocations by model, stage and cost bucket. They include only checked connections; the drill cursor is signed and bound to the requester and filters. A database or access-scope change invalidates a cursor with `SNAPSHOT_CHANGED`, requiring a fresh first page. Portal presentation remains future work. See the [issue #98 decision](../plans/issue-98/adr.md).
- **Observability and telemetry.** Both the Svelte portal (`src/web/telemetry/*`) and Fastify backend (`src/server/telemetry/*`) emit W3C-correlated OpenTelemetry traces, metrics, and logs using shared exact-pinned OTel JS v3 packages (`15.77 kB` gzipped web bundle impact, zero new npm dependencies). Every record passes through one sanitization gate (`src/server/telemetry/sanitize.ts`) and converges into one always-on NDJSON telemetry sink (`stdout` for HTTP CLI runs, rolling `<dataDir>/telemetry/otel.ndjson`, and owner-authenticated `GET /api/telemetry/{stream,recent}`), with optional OTLP fan-out via standard `OTEL_*` variables ([ADR 0031](../adr/0031-vendor-neutral-opentelemetry-with-unified-console-sink.md), proposed; [telemetry-flow.mmd](diagrams/telemetry-flow.mmd)).
- **Cost projection limits.** The current PR's [round-three review](../plans/issue-69/reviews/piece-serve-durable-costs-round-3.md) identifies unresolved cases involving historical Tasks API precedence during SDK hydration and time buckets after a task switch.

## 10. Decisions

Every decision is in the [ADR index](../adr/README.md). Accepted on 29 November 2026: 0000 (how we record), 0010 (three runtimes), 0011 (one owner, everything on). Accepted on 3 December 2026: 0026 (owner-initiated in-portal PR merge). Accepted earlier: 0002–0004 (stack). Proposed on 29 November 2026, Wave 2: 0012 (GitHub-managed), 0013 (factory-managed), 0014 (drafting), 0015 (connectors and Azure DevOps), 0016 (plugins and loadouts), 0017 (factory MCP gateway), with proposed amendments to 0007–0009. Wave 3: 0018 (run model), 0019 (BYOC dispatch), 0020 (events), 0021 (data and migrations), 0022 (identity and tokens), 0023 (trust boundaries), 0024 (versions), with proposed amendments to 0004, 0005, 0009 and 0010. Proposed on 10 December 2026: [0027](../adr/0027-byoc-runner-embedded-ui-and-per-user-service.md) (single-binary BYOC runner with embedded loopback UI and per-user OS service, amending 0007), [0028](../adr/0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md) (private stdio NDJSON bridge for `factory-gateway` and immutable `workers/` metadata publication, amending 0008), [0029](../adr/0029-scheduled-jobs-on-the-artifact-branch.md) (scheduled jobs on the artifact branch, amending 0004, 0018 and the Phase 1 artifact-branch design), and [0030](../adr/0030-factory-managed-local-sdk-orchestrator.md) (multi-phase local Copilot SDK orchestrator for factory-managed runs, superseding 0013). Proposed on 14 December 2026: [0031](../adr/0031-vendor-neutral-opentelemetry-with-unified-console-sink.md) (vendor-neutral end-to-end OpenTelemetry with unified NDJSON telemetry sink, superseding [issue #122 decision](../plans/issue-122/adr.md)). Proposed earlier, with proposed amendments: 0005. Due to be superseded by 0016 and 0017: 0006. Superseded: 0001.

## 11. Risks and open questions

| Risk | Effect | Response |
|---|---|---|
| Local SDK sessions not yet proven in the factory image | Factory-managed runs and drafting are blocked | Spike before ADRs 0013 and 0014 are accepted |
| GitHub's agent tasks API is in public preview and accepts user tokens only | GitHub-managed may break when it changes | Keep it inside the adapter; contract tests; ADR 0012 |
| The cloud agent isn't available on repositories owned by managed user accounts | GitHub-managed unavailable there | The probe reports it; BYOC remains |
| On repositories that require approvals, the approval of the person who asked Copilot for the PR doesn't count | A one-person repository can't merge a GitHub-managed PR alone | Recorded as a consequence in ADR 0012; someone other than the owner approves |
| Actions don't run on Copilot's pushes until someone approves them, unless the repository allows it | GitHub-managed PRs without checks | ADR 0012 (proposed): the factory approves held runs within the run, except when the PR changes workflows, which becomes a Needs you item |
| Two SDKs (Node 1.0.34 and Rust 2.0.4) and a pinned CLI | Protocol skew | [ADR 0024](../adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md) (proposed): exact pins moved in one tested pull request; the runtime's version checked at boot and before each session |
| The MCP gateway routes tool traffic through the factory | With the factory offline, BYOC tools are unavailable; stdio servers run on the vault's host | ADR 0017 (proposed): calls fail fast and the session continues; local servers are separate low-privilege processes with only their own secrets; a process sandbox ([ADR 0023](../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md), proposed; spike G-1) |
| Stopping a GitHub-managed task may not be possible through GitHub's API | Copilot can keep working after the owner stops a run | ADR 0012 (proposed): the factory stops its own actions at once; a spike decides between cancelling through the API and linking the owner to GitHub |
| Azure DevOps access tokens can't be revoked before they expire and carry the owner's full Azure DevOps access | A leaked push token works for about an hour | ADR 0015 (proposed): issued per push for a live lease, used only on the runner host, never in a container; push guard |
| Plugins come from uploads or Git URLs and become instructions, skills and agents in BYOC sessions | A malicious or changed plugin steers agents | ADR 0016 (proposed): commits pinned, versions content-hashed, every update reviewed as a diff by the owner; hooks and language servers not used |
| Two migrations numbered 011 (PRs #22 and #23) | Conflicting schema v11 | [ADR 0021](../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md) (proposed): timestamped migrations |
| One owner grant serves sign-in, connections and Copilot | A leaked token reaches all three until it expires (8 hours) | [ADR 0022](../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) (proposed): short-lived tokens, rotation on revoke; the owner decides |
| An agent can read its lease's Copilot token, and container egress is open | A steered agent can use the token where the App is installed | [ADR 0023](../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) (proposed): accepted risks AR1 and AR2, signed by the owner, or a proxy before BYOC merges |
| Background polls run around the clock | They spend the owner's GitHub rate limit | [ADR 0020](../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md) (proposed): one rate budget per host and account slows polls when quota runs low |
| No CI in the repository | Agent PRs merge on self-reported evidence | ADR 0025 (Wave 4) |
| PR #22 is built on the superseded ADR 0001 | Its code doesn't match the new model | Parked; [ADR 0018](../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) rule 20 lists what its re-cut keeps |

## 12. Existing diagram sets

Excalidraw overview art, kept for the record ([ADR 0000](../adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md), rule 29):

| Folder | Content | Status |
|---|---|---|
| [`software-factory/`](software-factory/README.md) | Whole-factory C4 of the GitHub-only proof of concept (PR #19) | Overview art; ADRs 0010 and 0011 win where it differs |
| [`github-team-runs/`](github-team-runs/README.md) | Team runs (PR #17) | Superseded with ADR 0001 |
| [`skill-and-mcp-stores/`](skill-and-mcp-stores/README.md) | Skill and MCP server stores (PR #21) | To be superseded by ADRs 0016 and 0017 (proposed) |
| [`byoc-runner/`](byoc-runner/README.md) | Runner, link, pairing, states, trust | Overview art; redrawn in Mermaid in Wave 2 as [C3b](diagrams/c3b-runner-components.md), [D1](diagrams/d1-deployment-and-runner-topologies.md), [S7](diagrams/s7-pair-a-runner.md) and [M4](diagrams/m4-runner-and-lease-states.md), which win where they differ |

The Mermaid diagrams are listed in the [diagram index](diagrams/README.md).

## 13. Glossary

See [GLOSSARY.md](../../GLOSSARY.md).
