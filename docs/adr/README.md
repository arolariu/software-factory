# Architecture decision records

How decisions are recorded: [ADR 0000](0000-record-decisions-as-adrs-and-diagrams-as-code.md). New ADRs start from the [template](template.md).

**Which document wins:** an accepted ADR beats any spec, plan, diagram, README or glossary entry; a later accepted ADR beats an earlier one; when two accepted ADRs conflict and neither names the other, stop and open an issue labelled `adr-conflict`.

The [issue #85 ADR](../plans/issue-85/adr.md) proposes deriving the Archived
issue view from normalized close reasons, amending ADR 0015.

## Records

| ADR | Decision | Status | Relations | Next step |
|---|---|---|---|---|
| [0000](0000-record-decisions-as-adrs-and-diagrams-as-code.md) | Record decisions as short ADRs and draw diagrams as code | accepted, 2026-11-29 | — | — |
| [0001](0001-github-runs-github-managed-or-factory-managed.md) | GitHub runs: GitHub-managed or factory-managed Copilot work | superseded | Superseded by 0010; GitHub-managed details move to 0012 | Limits carry over to BYOC (0019) |
| [0002](0002-frontend-svelte-static-app-on-the-factory-origin.md) | Frontend: a Svelte static app on the factory origin | accepted | — | Keep |
| [0003](0003-backend-one-node-process-fastify-modular-monolith.md) | Backend: one Node process, a Fastify modular monolith | accepted | — | Keep |
| [0004](0004-storage-embedded-sqlite-and-a-separate-vault.md) | Storage: embedded SQLite and a separate vault | accepted | Amendments proposed 2026-11-29 by 0013, 0014, 0017, 0021: task workspaces in the data directory; drafting conversations kept, then deleted; MCP secrets in the vault; timestamped migrations, a ledger and pre-migration backups | Keep; the amendments take effect with their ADRs |
| [0005](0005-how-the-parts-connect.md) | How the parts connect | proposed | Points 4 and 5 overridden by 0010; amendments proposed 2026-11-29 by 0008, 0015, 0017, 0018, 0020, 0022: runner link, Azure DevOps connector, MCP gateway, sessions no longer effects, background polling and change notices, one owner grant | Accept with its amendments |
| [0006](0006-skills-and-mcp-servers-reach-agents-through-byoc-runners.md) | Skills and MCP servers reach agents through BYOC runners | proposed | BYOC-only rule confirmed by 0010; to be superseded by 0016 and 0017 | Mark superseded when 0016 and 0017 are accepted |
| [0007](0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) | BYOC sessions run in containers on a Rust runner | proposed | Amendments proposed 2026-11-29 by 0015, 0016, 0017: Azure DevOps clone and push; one loadout plugin in each session's Copilot home; no MCP servers in or for the container; amendment proposed 2026-12-10 by 0027: embedded loopback UI, per-user OS service, `factory-runnerw.exe`, unsigned macOS `0600` key file | Accept with 0015–0017 and 0027 |
| [0008](0008-runners-reach-the-factory-over-one-iroh-link.md) | Runners reach the factory over one iroh link | proposed | Amends 0005 point 1. Amendments proposed 2026-11-29 by 0016, 0017, D1 and S7 (plugin content, MCP calls, containerized loopback UDP port) and 2026-12-10 by 0028 (private stdio NDJSON pipes instead of loopback WebSocket) | Accept with 0016, 0017 and 0028 |
| [0009](0009-byoc-credentials-are-issued-on-demand-and-rotated.md) | BYOC credentials are issued on demand and rotated | proposed | Amendments proposed 2026-11-29 by 0015, 0017, 0022: Azure DevOps tokens per push; MCP secrets stay in the factory; MCP authorization per run; on GitHub the runner's git uses its own BYOC grant | Accept with 0015, 0017 and 0022 |
| [0010](0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) | Agent work runs on one of three runtimes behind one run contract | accepted, 2026-11-29 | Supersedes 0001; overrides 0005 points 4 and 5; amendments proposed 2026-11-29 by 0018 (`decidePlan`, `retry`, `advance`, request-id idempotency), 2026-12-10 by 0030 (full multi-phase local SDK Factory-managed orchestrator with workspace shell tools), and 2026-12-13 by 0030 (rule 8 distinguishes factory-bundled core phase Open Plugins on `factory-managed` & `BYOC` from BYOC-only owner customizations) | Accept 0018's and 0030's amendments with their ADRs; amend for review topics when 0012 is accepted (they travel in the fix pass, the review API takes none) |
| [0011](0011-one-owner-per-factory-and-every-capability-on.md) | Each factory has one owner, and every capability it ships is on | accepted, 2026-11-29 | Amended 2026-12-03 by 0026 (accepted): owner-initiated in-portal PR merge | — |
| [0012](0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) | GitHub-managed runs use one draft pull request, from plan to review | proposed, 2026-11-29 | Details 0010 rule 1; takes over the GitHub-managed design from 0001; amended 2026-12-03 by 0026 (accepted) | Owner's decision; spikes on stopping a task and reading a waiting task's question |
| [0013](0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) | Factory-managed runs are single local sessions with file tools only | proposed, 2026-11-29 (superseded by 0027, proposed) | Details 0010 rule 2; amends 0004 (task workspaces); OS-level isolation in 0023; superseded by 0027 (proposed) | Mark superseded when 0027 is accepted |
| [0014](0014-work-items-are-drafted-offline-and-published-through-the-connector.md) | Work items are drafted in offline sessions and published through the connector | proposed, 2026-11-29 | Details 0010 rule 2; uses 0015; amends 0004 (drafting conversations); its draft events are 0020's change notices | Owner's decision; the same spike as 0013 |
| [0015](0015-one-connector-per-platform-and-azure-devops-writes.md) | Each platform has one connector behind one port, and Azure DevOps work is written with the owner's Entra grant | proposed, 2026-11-29 | Amends 0005 point 5, 0007, 0009 | Spikes: Entra tokens for git on Azure Repos; reconciliation markers on Azure DevOps |
| [0016](0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) | Plugins reach BYOC sessions through pinned loadouts | proposed, 2026-11-29 | Supersedes 0006 with 0017; amends 0007, 0008 | Proof: a per-session plugin directory in a session container |
| [0017](0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) | BYOC sessions call MCP tools through the factory MCP gateway | proposed, 2026-11-29 | Supersedes 0006 with 0016; amends 0004, 0005 point 1, 0007, 0008, 0009; rule 10's sandbox decided in 0023; handshake per 0024 | BYOC Proof 9 (pinned MCP tools) |
| [0018](0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) | Runs follow one state machine and write through one effect ledger | proposed, 2026-11-29 | Amends 0010 point 5, 0005 point 8 | Owner's decision, including the `abandoned` effect state; spikes E1 and E3 (ADRs 0012 and 0013) |
| [0019](0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md) | BYOC runs dispatch their sessions to one runner, within an account-wide limit | proposed, 2026-11-29 (v1 single-PR amendment proposed 2026-12-13) | Details 0010 rule 3; v1 single-PR amendment ([2026-12-13 design](../superpowers/specs/2026-12-13-byoc-runtime-integration-design.md)) ships single-branch/single-PR parity over the durable lease/epoch/scheduler contract | Owner acceptance; multi-PR swarm & parking follow-up slice |
| [0020](0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md) | The factory polls the platforms and pushes events to the portal | proposed, 2026-11-29 | Amends 0005 points 6 and 7 | Spikes EV1 to EV5 |
| [0021](0021-each-module-owns-its-tables-and-migrations-are-timestamped.md) | Each module owns its tables, and migrations are timestamped | proposed, 2026-11-29 | Amends 0004 | The migration runner changes with the first timestamped migration |
| [0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) | One GitHub App, one owner grant from sign-in, and short-lived tokens | proposed, 2026-11-29 | Amends 0005 points 3 and 5, 0009 | Spikes I1 to I6; the legacy identity mode goes before 0018's first pull request |
| [0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) | Agents and platform text are untrusted at every boundary | proposed, 2026-11-29 | Decides 0013's OS-level isolation and 0017 rule 10's sandbox; the [threat model](../architecture/threat-model.md) | The owner signs accepted risks AR1 to AR9; spikes G-1 (extended) and TR-1 to TR-3 |
| [0024](0024-the-factory-pins-sdk-runtime-and-protocol-versions.md) | Exact SDK, Copilot runtime and protocol versions, each moved by one tested pull request | proposed, 2026-11-29 | Details 0010 rule 9; changes 0017's MCP handshake | Spikes F1 and G-2 |
| [0026](0026-owner-initiated-in-portal-pull-request-merge.md) | Owner-initiated in-portal pull request merge | accepted, 2026-12-03 | Amends 0011 rule 7 and 0012 rules 17 & 22 | — |
| [0027](0027-byoc-runner-embedded-ui-and-per-user-service.md) | The BYOC runner ships as a single CLI binary with an embedded loopback UI and per-user OS service | proposed, 2026-12-10 | Amends 0007 | Accept with 0007; follow-on factory gateway and signing |
| [0028](0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md) | Factory gateway uses private stdio NDJSON pipes and publishes immutable worker metadata | proposed, 2026-12-10 | Amends 0008; uses issue #91 artifact branch (`workers/` namespace) | Accept with 0008 and Wave 4 CI checks |
| [0029](0029-scheduled-jobs-on-the-artifact-branch.md) | Scheduled Copilot jobs live on the repository artifact branch with owner-verified multi-instance sync and Git-CAS slot claims | proposed, 2026-12-10 | Amends 0004 and 0018; amends [2026-12-09 artifact branch design](../superpowers/specs/2026-12-09-artifact-branch-storage-design.md) and [issue #91 decision](../plans/issue-91/adr.md); aligns with 0010–0012, 0015, 0020–0024 | Owner review; Azure DevOps Phase 2 adapter and BYOC gateway follow-ups |
| [0030](0030-factory-managed-local-sdk-orchestrator.md) | Factory-managed runs use a multi-phase local Copilot SDK orchestrator with workspace shell tools | proposed, 2026-12-10 | Supersedes 0013; amends 0010 (rule 2, rule 8 bundled phase Open Plugins, & capabilities); uses 0018, 0021, 0022, 0023 (AR7), 0024, 0026 | Owner's decision; live local SDK smoke proof and container build check |
| [0031](0031-vendor-neutral-opentelemetry-with-unified-console-sink.md) | Emit vendor-neutral OpenTelemetry traces, metrics, and logs through one sanitized NDJSON telemetry sink | proposed, 2026-12-14 | Supersedes [issue #122 decision](../plans/issue-122/adr.md); amends 0023; aligns with 0002–0004, 0011, 0022, 0024 | Owner review; Wave 4 CI privacy canary and Playwright correlation checks |

The [issue 77 visual-evidence decision](../plans/issue-77/adr.md) is proposed:
it amends 0014, 0018 and 0023 with draft placeholders and real PR completion evidence.

Issue #78's [proposed drafting-context decision](../plans/issue-78/adr.md) records bounded GitHub documentation reads outside the offline session.

The [issue #35 decision](../plans/issue-35/adr.md) proposes the cross-platform Tauri shell, private native proxy and supervised Node/Fastify process. Release signing and promotion are deferred.

The [issue #76 decision](../plans/issue-76/adr.md) proposes guided conflict re-launch alongside ADRs 0010, 0018 and 0023; the final merge remains governed by ADR 0026. PR #81 is still under review.

The [issue #98 decision](../plans/issue-98/adr.md) proposes a runs-owned Insights projection and summary and drill reads over durable costs.

The [issue #91 decision](../plans/issue-91/adr.md) proposes an owner-scoped orphan artifact branch (`software-factory-artifacts-<owner-alias>`) rooted at `manifest.json` with `attachments/` (active) and reserved `jobs/` and `workers/` namespaces, compare-and-swap Git Data API writes, `artifact_branches`/`artifact_effects` persistence (amending ADR 0018's effect key), receipt-bound work-item screenshot publication and authenticated same-origin preview. Its live private-repository rendering and zero-CI-trigger smoke proof remains required before merge.

## Reserved numbers

Each row holds the decision already settled by the owner or the default the owner accepted on 29 November 2026. The ADR records it and fills in the rest. Numbers 0012–0024 were written in Waves 2 and 3 and are listed under Records.

| ADR | Topic | Settled or accepted default | Still to decide | Wave |
|---|---|---|---|---|
| 0025 | CI and quality gates | — | GitHub Actions for tests, types, coverage and the container smoke test; required checks; both runtime contract suites (ADR 0024) | 4 |
