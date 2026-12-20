# Architecture decision records

Start with the [current architecture](../architecture/README.md) for what the software
does. This register explains **why**. An accepted decision is policy; a proposal is
not approval, even if part of it has shipped. Historical context in an ADR describes
the code at the time of the decision.

Use [ADR 0000](0000-record-decisions-as-adrs-and-diagrams-as-code.md) and the
[template](template.md). Only the owner accepts a record. Keep accepted decisions
intact; amend or supersede them explicitly. A later accepted amendment takes precedence.
Raise an `adr-conflict` issue if two accepted decisions conflict without naming each other.

For the difference between the original design and the shipped product, see
[runtime availability](../architecture/runtime-capability-matrix.md), the
[current data model](../architecture/data-model.md) and the [open designs](../README.md#decisions-and-open-work).
Paths in historical **Context** sections may refer to earlier layouts.

## Accepted

| ADR | Decision | Read with |
|---|---|---|
| [0000](0000-record-decisions-as-adrs-and-diagrams-as-code.md) | Record decisions and draw diagrams as code | [Diagram index](../architecture/diagrams/README.md) |
| [0002](0002-frontend-svelte-static-app-on-the-factory-origin.md) | Serve a Svelte SPA from the factory origin | Amended by 0036 for routing. [Portal HTTP client](../../src/web/shell/http/client.ts), [shell state, repository coverage, scoped commands, shortcuts, notification pauses, banner priority, draft review and display preferences](../architecture/README.md#from-the-browser-to-the-server), [routes, queue navigation, per-run stop requests, Elsewhere scroll restoration, deep links and leave guards](../architecture/diagrams/x1-portal-sitemap.md) and [same-origin evidence reads](../architecture/README.md#observe-and-recover); see proposed 0032 for slice layout |
| [0003](0003-backend-one-node-process-fastify-modular-monolith.md) | Use one Node process and Fastify modules | [Server components](../architecture/diagrams/c3a-factory-server-components.md); see proposed 0032 for slice layout |
| [0004](0004-storage-embedded-sqlite-and-a-separate-vault.md) | Use embedded SQLite and a separate credential vault | [Actual schema and backups](../architecture/data-model.md); [owner-confirmed MCP secret removal and partial reference lists](../architecture/README.md#from-the-browser-to-the-server) |
| [0010](0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) | Design for three runtimes without automatic fallback | Replaces 0001 and overrides 0005 points 4–5. [Launchable runtimes](../architecture/runtime-capability-matrix.md) |
| [0011](0011-one-owner-per-factory-and-every-capability-on.md) | One owner; preconditions rather than feature gates | Amended by 0026; [bounded access checks, per-binding reconciliation and owner-confirmed repository disconnect](../architecture/diagrams/s2-connect-a-repository-and-sync.md) and [bulk and duplicate-run stop reviews under current access](../architecture/diagrams/s11-stop-and-recovery.md) |
| [0026](0026-owner-initiated-in-portal-pull-request-merge.md) | Allow an explicit, head-bound owner merge in the portal | Amends 0011 and 0012; neither [live merge evidence](../architecture/diagrams/s10-needs-you.md) nor [base- and head-bound file previews](../architecture/threat-model.md#boundaries) authorize a merge |
| [0036](0036-serve-a-static-sveltekit-portal-from-fastify.md) | Serve a static SvelteKit portal from Fastify | Amends 0002, 0031 and 0032. [Browser routes and loaders](../../src/web/routes/), [read lifetimes and recovery](../architecture/README.md#from-the-browser-to-the-server), [single application server](../architecture/diagrams/c2-containers.md) and [run pulse versus Activity](../architecture/diagrams/s3-poll-event-log-live-update.md) |

## Proposed

| ADR | Scope | Relationship to the implementation |
|---|---|---|
| [0005](0005-how-the-parts-connect.md) | Origin, state, polling and durable effects | Integration principles; later records refine specific points |
| [0007](0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) | Container sessions on the Rust runner | Implemented (`bollard`, `copilot-sdk 2.0.4`, `copilot-cli 1.0.117`); [one container per pass](../architecture/diagrams/c3b-runner-components.md); see 0027 for runner distribution |
| [0008](0008-runners-reach-the-factory-over-one-iroh-link.md) | iroh runner link | Implemented over `iroh 1.5.0` QUIC (`sessions.v1`, `mcp.shim.v1`); [pairing](../architecture/diagrams/s7-pair-a-runner.md) and [dispatch](../architecture/diagrams/s8-byoc-run.md); see 0028 for the stdio bridge, not a WebSocket |
| [0009](0009-byoc-credentials-are-issued-on-demand-and-rotated.md) | Per-lease credentials | Implemented: `runner_copilot_grants` (70-minute single-flight refresh, `token.rotated`) and repo tokens with `push_branch` reservation; see the [broker](../../src/server/slices/runners/token-broker.ts) |
| [0012](0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) | GitHub-managed runs on one PR | See 0026 for owner merge, [S5](../architecture/diagrams/s5-github-managed-run.md) for execution and [plan and review documents](../superpowers/specs/2026-11-29-run-engine-design.md#plan-and-review-documents) for current paths |
| [0014](0014-work-items-are-drafted-offline-and-published-through-the-connector.md) | Drafting and explicit publication | [Bounded tool-less suggestions, field-aware undo, conflict review, local screenshot previews and confirmed draft discard](../architecture/diagrams/s4-draft-and-publish-a-work-item.md); only brainstorms persist a discussion (0035) |
| [0015](0015-one-connector-per-platform-and-azure-devops-writes.md) | Connector port and Azure DevOps writes | Shared [URL inspection and non-secret profile schemas](../../src/shared/slices/repo-connectors/) exist; managed setup still registers GitHub.com only |
| [0016](0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) | Pinned BYOC loadouts | Implemented for BYOC runs: `default_loadout_plugins`, `run_loadouts`/`items`/`blobs` and read-only `/loadout/plugin` (hooks/LSPs stripped). [Role defaults and read-only delivery](../architecture/diagrams/l5-plugin-install-to-session.md); [draft comparisons and tool budgets](../architecture/README.md#from-the-browser-to-the-server) do not change pinned versions. |
| [0017](0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) | Factory MCP gateway | Implemented for remote HTTPS MCP servers (`src/server/slices/mcp-gateway/`, schema-hash checks, `byoc_tool_audit`); local stdio returns `SANDBOX_UNAVAILABLE` pending 0023 sandbox proof. See [remote HTTPS tools](../architecture/diagrams/s9-mcp-tool-call.md). |
| [0018](0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) | Run state and effect reconciliation | See the [engine](../superpowers/specs/2026-11-29-run-engine-design.md) for current states and receipts and [owner decisions](../architecture/diagrams/s10-needs-you.md) for portal revalidation |
| [0019](0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md) | BYOC scheduling and leases | Implemented in v1 with single-PR parity (2026-12-13 amendment): leases, scheduler, parallel runs across issues and `ask_owner` questions; multi-PR per-piece swarm and parking remain deferred. An owner [recheck](../architecture/diagrams/m4-runner-and-lease-states.md) can rebind a lost runner. |
| [0020](0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md) | Polling and unified event delivery | Unified `run_activity_events` covers all three runtimes; telemetry has a separate stream |
| [0021](0021-each-module-owns-its-tables-and-migrations-are-timestamped.md) | Storage ownership and migration ledger | Explicit versions (`v53`) and `user_version` still determine order |
| [0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) | One owner grant | The GitHub App is shared; grants still have separate purposes ([grant flows](../architecture/diagrams/s1-sign-in-claim-and-grants.md)) |
| [0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) | Trust boundaries | [Threat model](../architecture/threat-model.md); no implied risk sign-off |
| [0024](0024-the-factory-pins-sdk-runtime-and-protocol-versions.md) | Dependency and protocol pins | Check the manifests and lockfiles for actual versions |
| [0027](0027-byoc-runner-embedded-ui-and-per-user-service.md) | Runner CLI, embedded UI and per-user service | Amends 0007; [runner checks](../live-proofs.md#runner-checks) |
| [0028](0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md) | Gateway over stdio and worker metadata | Amends 0008; [pairing](../operations.md#pair-a-runner) |
| [0029](0029-scheduled-jobs-on-the-artifact-branch.md) | Versioned jobs and scheduled slot claims | Extends [artifact storage](../architecture/data-model.md#artifact-branch); see [paired schedule previews and pinned execution comparisons](../architecture/README.md#schedule-a-job) and [manual run review and reconciliation](../architecture/diagrams/s15-job-claims.md#manual-runs) |
| [0030](0030-factory-managed-local-sdk-orchestrator.md) | Local planning, implementation, review, conflict handling and activity | Replaces the 0013 proposal; amends 0004, 0010 and the retry design in 0018 |
| [0031](0031-vendor-neutral-opentelemetry-with-unified-console-sink.md) | Sanitized OpenTelemetry output | Replaces the issue 122 proposal; extends 0023. [T2](../architecture/diagrams/t2-telemetry-flow.md) shows the SDK startup boundary. |
| [0032](0032-vertical-slice-architecture-across-shared-server-and-web.md) | Vertical slice architecture across `shared`, `server` and `web` | Implemented (`src/{shared,server,web}/{core,shell,slices}`, `architecture-rules.ts`); [current structure](../architecture/README.md#building-blocks); amends 0002, 0003 and 0021 |
| [0033](0033-enterprise-repository-connectors.md) | Hosted enterprise connectors, secretless authorization and immutable bindings | URL inspection, profile/grant storage and linked GitHub device server operations exist; connector routes, Entra authorization and live proofs remain outstanding |
| [0034](0034-classic-git-local-repositories.md) | Same-host Classic Git repositories and a branch-backed tracker | [Issue creation retries](../architecture/diagrams/s4-draft-and-publish-a-work-item.md) reuse request IDs for equivalent submissions across navigation; [factory-managed runs, local merge and recovery](../operations.md#classic-git) implemented; [design](../superpowers/specs/2026-12-17-classic-git-connector-design.md) |
| [0035](0035-work-item-brainstorms-use-a-private-message-board.md) | Private, multi-agent work-item brainstorming | [Issues > Brainstorming library and workspace](../operations.md#brainstorm-a-work-item), [start reconciliation, independent verdicts and publication handoff](../architecture/diagrams/s4-draft-and-publish-a-work-item.md), [checkpoints and retention](../architecture/data-model.md#work-item-brainstorming), [worker shutdown and recovery checks](../architecture/diagrams/m3-draft-states.md) and [evidence](../live-proofs.md#work-item-brainstorming). Proposed amendment to 0004 and 0014 |

## Superseded

The original numbers and paths remain as signposts, not competing instructions.

| ADR | Replacement |
|---|---|
| [0001](0001-github-runs-github-managed-or-factory-managed.md) | 0010 replaces SDK-created cloud sessions with distinct runtimes. |
| [0006](0006-skills-and-mcp-servers-reach-agents-through-byoc-runners.md) | 0010 preserves BYOC-only scope; 0016 and 0017 replace the original delivery proposal. |
| [0013](0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) | 0030 replaces the file-only local proposal with multi-phase execution. |

## Reserved numbers

**0025** is reserved for CI and quality gates. The existing [desktop](../../.github/workflows/desktop-ci.yml)
and [BYOC](../../.github/workflows/byoc-runner-ci.yml) workflows run on pushes to `main`;
the reservation is not a required-check policy.

## Issue decisions

The [issue decision index](issue-decisions.md) preserves the rationale from completed
run plans, including the desktop shell, Sync recovery, work-item editing, visual evidence,
artifact storage, conflicts, reviews and Insights. These are not accepted numbered ADRs.
