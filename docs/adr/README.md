# Architecture decision records

Start with the [current architecture](../architecture/README.md) for what the software
does. This register explains **why**. An accepted decision is policy; a proposal is
not approval, even if part of it has shipped. Historical context in an ADR describes
the code at the time of the decision.

Use [ADR 0000](0000-record-decisions-as-adrs-and-diagrams-as-code.md) and the
[template](template.md). Only the owner accepts a record. Keep accepted decisions
intact; amend or supersede them explicitly. A later accepted amendment takes precedence.
Raise an `adr-conflict` issue if two accepted decisions conflict without naming each other.

## Accepted

| ADR | Decision | Read with |
|---|---|---|
| [0000](0000-record-decisions-as-adrs-and-diagrams-as-code.md) | Record decisions and draw diagrams as code | [Diagram index](../architecture/diagrams/README.md) |
| [0002](0002-frontend-svelte-static-app-on-the-factory-origin.md) | Serve a Svelte SPA from the factory origin | [Shell state and display preferences](../architecture/README.md#from-the-browser-to-the-server), [deep links and leave guards](../architecture/diagrams/x1-portal-sitemap.md) and [same-origin evidence reads](../architecture/README.md#observe-and-recover); see proposed 0032 for slice layout |
| [0003](0003-backend-one-node-process-fastify-modular-monolith.md) | Use one Node process and Fastify modules | [Server components](../architecture/diagrams/c3a-factory-server-components.md); see proposed 0032 for slice layout |
| [0004](0004-storage-embedded-sqlite-and-a-separate-vault.md) | Use embedded SQLite and a separate credential vault | [Actual schema and backups](../architecture/data-model.md) |
| [0010](0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) | Design for three runtimes without automatic fallback | Replaces 0001 and overrides 0005 points 4–5. [Launchable runtimes](../architecture/runtime-capability-matrix.md) |
| [0011](0011-one-owner-per-factory-and-every-capability-on.md) | One owner; preconditions rather than feature gates | Amended by 0026 |
| [0026](0026-owner-initiated-in-portal-pull-request-merge.md) | Allow an explicit, head-bound owner merge in the portal | Amends 0011 and 0012; [file previews](../architecture/threat-model.md#boundaries) bind the base and head but never authorize a merge |

## Proposed

| ADR | Scope | Relationship to the implementation |
|---|---|---|
| [0005](0005-how-the-parts-connect.md) | Origin, state, polling and durable effects | Integration principles; later records refine specific points |
| [0007](0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) | Container sessions on the Rust runner | Implemented (`bollard`, `copilot-sdk 2.0.4`, `copilot-cli 1.0.117`); see 0027 for runner distribution |
| [0008](0008-runners-reach-the-factory-over-one-iroh-link.md) | iroh runner link | Implemented over `iroh 1.5.0` QUIC (`sessions.v1`, `mcp.shim.v1`); see 0028 for the stdio bridge, not a WebSocket |
| [0009](0009-byoc-credentials-are-issued-on-demand-and-rotated.md) | Per-lease credentials | Implemented: `runner_copilot_grants` (70-minute single-flight refresh, `token.rotated`) and repo tokens with `push_branch` reservation |
| [0012](0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) | GitHub-managed runs on one PR | See 0026 for owner merge and [S5](../architecture/diagrams/s5-github-managed-run.md) for the implemented sequence |
| [0014](0014-work-items-are-drafted-offline-and-published-through-the-connector.md) | Drafting and explicit publication | [Tool-less suggestions and in-memory comparisons](../architecture/diagrams/s4-draft-and-publish-a-work-item.md) exist; persistent conversations are proposed |
| [0015](0015-one-connector-per-platform-and-azure-devops-writes.md) | Connector port and Azure DevOps writes | Shared [URL inspection and non-secret profile schemas](../../src/shared/slices/repo-connectors/) exist; managed setup still registers GitHub.com only |
| [0016](0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) | Pinned BYOC loadouts | Implemented for BYOC runs: `default_loadout_plugins`, `run_loadouts`/`items`/`blobs` and read-only `/loadout/plugin` (hooks/LSPs stripped) |
| [0017](0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) | Factory MCP gateway | Implemented for remote HTTPS MCP servers (`src/server/slices/mcp-gateway/`, schema-hash checks, `byoc_tool_audit`); local stdio returns `SANDBOX_UNAVAILABLE` pending 0023 sandbox proof |
| [0018](0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) | Run state and effect reconciliation | See the [engine](../superpowers/specs/2026-11-29-run-engine-design.md) for current states and receipts |
| [0019](0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md) | BYOC scheduling and leases | Implemented in v1 with single-PR parity (2026-12-13 amendment): leases, scheduler, parallel runs across issues and `ask_owner` questions; multi-PR per-piece swarm and parking remain deferred |
| [0020](0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md) | Polling and unified event delivery | Unified `run_activity_events` covers all three runtimes; telemetry has a separate stream |
| [0021](0021-each-module-owns-its-tables-and-migrations-are-timestamped.md) | Storage ownership and migration ledger | Explicit versions (`v51`) and `user_version` still determine order |
| [0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) | One owner grant | The GitHub App is shared; grants still have separate purposes |
| [0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) | Trust boundaries | [Threat model](../architecture/threat-model.md); no implied risk sign-off |
| [0024](0024-the-factory-pins-sdk-runtime-and-protocol-versions.md) | Dependency and protocol pins | Check the manifests and lockfiles for actual versions |
| [0027](0027-byoc-runner-embedded-ui-and-per-user-service.md) | Runner CLI, embedded UI and per-user service | Amends 0007 |
| [0028](0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md) | Gateway over stdio and worker metadata | Amends 0008 |
| [0029](0029-scheduled-jobs-on-the-artifact-branch.md) | Versioned jobs and scheduled slot claims | Extends [artifact storage](../architecture/data-model.md#artifact-branch); see [instruction versions and execution output](../architecture/README.md#schedule-a-job) |
| [0030](0030-factory-managed-local-sdk-orchestrator.md) | Local planning, implementation, review, conflict handling and activity | Replaces the 0013 proposal; amends 0004, 0010 and the retry design in 0018 |
| [0031](0031-vendor-neutral-opentelemetry-with-unified-console-sink.md) | Sanitized OpenTelemetry output | Replaces the issue 122 proposal; extends 0023. [T2](../architecture/diagrams/t2-telemetry-flow.md) shows the SDK startup boundary. |
| [0032](0032-vertical-slice-architecture-across-shared-server-and-web.md) | Vertical slice architecture across `shared`, `server` and `web` | Implemented (`src/{shared,server,web}/{core,shell,slices}`, `architecture-rules.ts`); amends 0002, 0003 and 0021 |
| [0033](0033-enterprise-repository-connectors.md) | Hosted enterprise connectors, secretless authorization and immutable bindings | URL inspection, profile/grant storage and linked GitHub device server operations exist; connector routes, Entra authorization and live proofs remain outstanding |
| [0034](0034-classic-git-local-repositories.md) | Same-host Classic Git repositories and a branch-backed tracker | [Factory-managed runs, local merge and recovery](../operations.md#classic-git) implemented; [design](../superpowers/specs/2026-12-17-classic-git-connector-design.md) |
| [0035](0035-author-run-instructions-in-poml.md) | Build-time POML for issue-run instructions | [Generated packages](../architecture/README.md#how-a-pass-gets-its-instructions) for all 26 supported combinations; [runtime handoffs and resolver retries](../architecture/runtime-capability-matrix.md#instruction-handoff); [authoring limits](../../CONTRIBUTING.md#change-a-run-instruction) |
| [0036](0036-enforce-phase-handoffs-and-owner-requested-fixes.md) | Phase handoffs and owner-requested fixes | [Scope checks, owner-requested cycles and unchanged fixes](../architecture/README.md#plan-implement-review-and-merge), [piece verification and finding links](../architecture/README.md#how-a-pass-gets-its-instructions), [resolver repairs, rechecks and unanswered questions](../architecture/runtime-capability-matrix.md#instruction-handoff), [head-bound evidence and diagnostic checks](../architecture/README.md#observe-and-recover), [handoff storage](../architecture/data-model.md#runs), [native review retries after corrections and empty commits](../architecture/diagrams/s5-github-managed-run.md), [read-only disclosures, action availability and checked owner commands](../architecture/diagrams/s10-needs-you.md), [progress and retry proof on sync](../architecture/diagrams/s13-artifact-sync.md) and [verified decision recovery across installations](../architecture/diagrams/s14-run-takeover.md) implemented; [portal controls](../superpowers/specs/2026-12-18-run-phase-contracts-design.md#what-the-owner-sees) proposed |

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
