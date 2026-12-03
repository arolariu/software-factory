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
| [0006](0006-skills-and-mcp-servers-reach-agents-through-byoc-runners.md) | Skills and MCP servers reach agents through BYOC runners | proposed | BYOC-only rule confirmed by 0010 | Superseded by 0016 and 0017 in Wave 2 |
| [0007](0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) | BYOC sessions run in containers on a Rust runner | proposed | — | Amend in Wave 2: Azure DevOps clone and push; each session's `.copilot/` built from the pinned loadout; MCP servers no longer start in the container |
| [0008](0008-runners-reach-the-factory-over-one-iroh-link.md) | Runners reach the factory over one iroh link | proposed | — | Amend in Wave 2: MCP traffic and plugin sync over the link; how a same-host runner reaches a containerized factory |
| [0009](0009-byoc-credentials-are-issued-on-demand-and-rotated.md) | BYOC credentials are issued on demand and rotated | proposed | — | Amend in Wave 2: short-lived Azure DevOps credentials per lease; MCP authorization per run; MCP secrets stay in the factory |
| [0010](0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) | Agent work runs on one of three runtimes behind one run contract | accepted, 2026-11-29 | Supersedes 0001; overrides 0005 points 4 and 5 | — |
| [0011](0011-one-owner-per-factory-and-every-capability-on.md) | Each factory has one owner, and every capability it ships is on | accepted, 2026-11-29 | — | — |

## Reserved numbers

Each row holds the decision already settled by the owner or the default the owner accepted on 29 November 2026. The ADR records it and fills in the rest.

| ADR | Topic | Settled or accepted default | Still to decide | Wave |
|---|---|---|---|---|
| 0012 | GitHub-managed runtime | Copilot opens a draft PR whose first commit holds the plan (specs, ADRs, diagrams); the owner approves; implementation continues on the same PR through `@copilot`; one PR per run; the plan files stay in the repository. Review: Copilot code review with the run's review topics, then one `@copilot` fix pass per round, up to 2 rounds. | Start through issue assignment or the agent tasks API; who approves held Actions runs; how review topics reach Copilot code review; how to stop a task; how answers reach a waiting task | 2 |
| 0013 | Factory-managed runtime | A thin Node SDK wrapper; local sessions on the factory host; a workspace per task; file tools only and no shell, so no builds or tests; the factory does all git; one task session at a time; small tasks only. | Workspace location and cleanup; which repository instructions apply; the spike on SDK 1.0.34 in the container image | 2 |
| 0014 | Work-item drafting | Offline local sessions on factory-managed help write the text; drafts live in the factory; **Create** publishes through the connector; no customizations. | What context a drafting session receives; draft storage and history; how drafting shares the host with task sessions | 2 |
| 0015 | Connector port and Azure DevOps writes | One connector per platform behind one port: read, sync, create work items, push or open PRs, comment. Azure DevOps runs on factory-managed (basic) and BYOC (recommended). | GitHub ↔ Azure DevOps field mapping; Azure DevOps identity in management mode; how BYOC pieces map to Azure DevOps work items | 2 |
| 0016 | Plugins and run loadouts | Plugins are installed on the factory. On BYOC the runner unpacks their instructions, skills and custom agents into the session's `.copilot/`; hooks and language servers are not used in the PoC; a plugin's MCP servers move to the factory gateway. Every enabled item is pre-selected for a run, can be deselected, and is pinned at start. | Plugin sources and format (Agent Plugins 1.0 or legacy); updates; versions | 2 |
| 0017 | Factory MCP gateway | BYOC sessions call MCP tools through a runner shim that forwards over the runner link to the factory, which calls the configured server with secrets from the vault and returns the result. Local (stdio) servers run as separate low-privilege processes with no vault access, each receiving only its own secrets. | Tool namespacing; per-run allowlist; limits and timeouts; audit; tools only in v1 or also resources and prompts | 2 |
| 0018 | Run model | One run: one work item, one runtime, one state machine, one event stream, effects through one ledger. Phases plan, implement and review, as capabilities allow. `workMode` becomes `runtime`. | States, retries, one active run per work item, what PR #22's code can keep | 3 |
| 0019 | BYOC dispatch | Defaults carried from ADR 0001: 1 to 6 pieces, up to 3 sessions at once, up to 2 review rounds, up to 3 plan revisions. | Runner choice, capacity and the account-wide limit, waiting order, failover | 3 |
| 0020 | Events and live updates | Poll the platforms (no inbound webhooks); persist to the event log first; server-sent events to the browser. | Event catalog, retention, replay | 3 |
| 0021 | Data model and migrations | Timestamped migrations replace serial numbers, which resolves the two migrations numbered 011. | Table ownership per module; upgrade and rollback | 3 |
| 0022 | Identity and tokens | — | Grants per purpose; token lifetimes, rotation and revocation; the future of the legacy identity mode; Azure DevOps sign-in | 3 |
| 0023 | Trust boundaries | — | What each process, container and token can reach; threat model; text neutralization | 3 |
| 0024 | Versioning | — | Node SDK 1.0.34 and Rust SDK 2.0.4; Copilot CLI pinning; runner-link protocol versions | 3 |
| 0025 | CI and quality gates | — | GitHub Actions for tests, types, coverage and the container smoke test; required checks | 4 |
