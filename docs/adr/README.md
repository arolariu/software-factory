# Architecture decision records

How decisions are recorded: [ADR 0000](0000-record-decisions-as-adrs-and-diagrams-as-code.md). New ADRs start from the [template](template.md).

**Which document wins:** an accepted ADR beats any spec, plan, diagram, README or glossary entry; a later accepted ADR beats an earlier one; when two accepted ADRs conflict and neither names the other, stop and open an issue labelled `adr-conflict`.

## Records

| ADR | Decision | Status | Relations | Next step |
|---|---|---|---|---|
| [0000](0000-record-decisions-as-adrs-and-diagrams-as-code.md) | Record decisions as short ADRs and draw diagrams as code | accepted, 2026-11-29 | — | — |
| [0001](0001-github-runs-github-managed-or-factory-managed.md) | GitHub runs: GitHub-managed or factory-managed Copilot work | superseded | Superseded by 0010; GitHub-managed details move to 0012 | Limits carry over to BYOC (0019) |
| [0002](0002-frontend-svelte-static-app-on-the-factory-origin.md) | Frontend: a Svelte static app on the factory origin | accepted | — | Keep |
| [0003](0003-backend-one-node-process-fastify-modular-monolith.md) | Backend: one Node process, a Fastify modular monolith | accepted | — | Keep |
| [0004](0004-storage-embedded-sqlite-and-a-separate-vault.md) | Storage: embedded SQLite and a separate vault | accepted | Migration numbering changes in 0021 | Keep |
| [0005](0005-how-the-parts-connect.md) | How the parts connect | proposed | Points 4 and 5 overridden by 0010 | Amend in Wave 3: Azure DevOps connector, runner link, MCP gateway endpoint, server-sent events |
| [0006](0006-skills-and-mcp-servers-reach-agents-through-byoc-runners.md) | Skills and MCP servers reach agents through BYOC runners | proposed | BYOC-only rule confirmed by 0010; to be superseded by 0016 and 0017 | Mark superseded when 0016 and 0017 are accepted |
| [0007](0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) | BYOC sessions run in containers on a Rust runner | proposed | Amendments proposed 2026-11-29 by 0015, 0016, 0017: Azure DevOps clone and push; one loadout plugin in each session's Copilot home; no MCP servers in or for the container | Accept with 0015–0017 |
| [0008](0008-runners-reach-the-factory-over-one-iroh-link.md) | Runners reach the factory over one iroh link | proposed | Amendments proposed 2026-11-29: with 0016 and 0017, plugin content and every MCP tool call travel over the link, and `tools.list` and `tools.listed` retire; with diagrams D1 and S7, how a same-host runner reaches a containerized factory | Accept with 0016 and 0017 |
| [0009](0009-byoc-credentials-are-issued-on-demand-and-rotated.md) | BYOC credentials are issued on demand and rotated | proposed | Amendments proposed 2026-11-29 by 0015, 0017: Azure DevOps tokens per push; MCP secrets stay in the factory; MCP authorization per run | Accept with 0015 and 0017 |
| [0010](0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) | Agent work runs on one of three runtimes behind one run contract | accepted, 2026-11-29 | Supersedes 0001; overrides 0005 points 4 and 5 | Amend when 0012 and the [runtime contract](../superpowers/specs/2026-11-29-runtime-contract-design.md) are accepted: review topics travel in the fix pass (the review API takes none); `decidePlan` and `retry` join the lifecycle operations, and `advance` is the engine's hook |
| [0011](0011-one-owner-per-factory-and-every-capability-on.md) | Each factory has one owner, and every capability it ships is on | accepted, 2026-11-29 | — | — |
| [0012](0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) | GitHub-managed runs use one draft pull request, from plan to review | proposed, 2026-11-29 | Details 0010 rule 1; takes over the GitHub-managed design from 0001 | Owner's decision; spikes on stopping a task and reading a waiting task's question |
| [0013](0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) | Factory-managed runs are single local sessions with file tools only | proposed, 2026-11-29 | Details 0010 rule 2 | Spike: SDK 1.0.34 local sessions in the container image and the desktop sidecar, before acceptance |
| [0014](0014-work-items-are-drafted-offline-and-published-through-the-connector.md) | Work items are drafted in offline sessions and published through the connector | proposed, 2026-11-29 | Details 0010 rule 2; uses 0015 | Owner's decision; the same spike as 0013 |
| [0015](0015-one-connector-per-platform-and-azure-devops-writes.md) | Each platform has one connector behind one port, and Azure DevOps work is written with the owner's Entra grant | proposed, 2026-11-29 | Amends 0005 point 5, 0007, 0009 | Spikes: Entra tokens for git on Azure Repos; reconciliation markers on Azure DevOps |
| [0016](0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) | Plugins reach BYOC sessions through pinned loadouts | proposed, 2026-11-29 | Supersedes 0006 with 0017; amends 0007, 0008 | Proof: a per-session plugin directory in a session container |
| [0017](0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) | BYOC sessions call MCP tools through the factory MCP gateway | proposed, 2026-11-29 | Supersedes 0006 with 0016; amends 0007, 0008, 0009 | BYOC Proof 9 (pinned MCP tools) |

## Reserved numbers

Each row holds the decision already settled by the owner or the default the owner accepted on 29 November 2026. The ADR records it and fills in the rest. Numbers 0012–0017 were written in Wave 2 and are listed under Records.

| ADR | Topic | Settled or accepted default | Still to decide | Wave |
|---|---|---|---|---|
| 0018 | Run model | One run: one work item, one runtime, one state machine, one event stream, effects through one ledger. Phases plan, implement and review, as capabilities allow. `workMode` becomes `runtime`. | States, retries, one active run per work item, what PR #22's code can keep; the provisional run states and the `decidePlan` and `retry` operations in the [runtime contract spec](../superpowers/specs/2026-11-29-runtime-contract-design.md) | 3 |
| 0019 | BYOC dispatch | Defaults carried from ADR 0001: 1 to 6 pieces, up to 2 review rounds, up to 3 plan revisions. Sessions start whenever a runner has room, within an account-wide limit of 3 sessions at once (a value the owner can tune), with no separate per-run cap (ADR 0007). | Runner choice, capacity, waiting order, failover | 3 |
| 0020 | Events and live updates | Poll the platforms (no inbound webhooks); persist to the event log first; server-sent events to the browser. | Event catalog (the runtime contract spec proposes the Wave 2 list), retention, replay | 3 |
| 0021 | Data model and migrations | Timestamped migrations replace serial numbers, which resolves the two migrations numbered 011. | Table ownership per module; upgrade and rollback | 3 |
| 0022 | Identity and tokens | — | Grants per purpose; token lifetimes, rotation and revocation; the future of the legacy identity mode; Azure DevOps sign-in | 3 |
| 0023 | Trust boundaries | — | What each process, container and token can reach; threat model; text neutralization | 3 |
| 0024 | Versioning | — | Node SDK 1.0.34 and Rust SDK 2.0.4; Copilot CLI pinning; runner-link protocol versions | 3 |
| 0025 | CI and quality gates | — | GitHub Actions for tests, types, coverage and the container smoke test; required checks | 4 |
