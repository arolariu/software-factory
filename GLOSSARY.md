# Software Factory

Software Factory is a self-hosted portal for one owner. It connects the owner's repositories on GitHub and Azure DevOps, helps write new work items, and coordinates GitHub Copilot agents that plan, implement and review changes on one of three runtimes, so the owner decides on plans and pull requests instead of doing the work.

Use these words, with these meanings, in code, docs, UI text and PRs. A PR that introduces a term adds it here ([ADR 0000](docs/adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md)). Words that older documents used are mapped under [Retired words](#retired-words).

## Runs

**Run**:
One attempt to resolve one work item with Copilot agents on one runtime, from start to pull requests ready for the owner.
_Avoid_: Task (the earlier single-session unit), job

**Swarm**:
The sessions a BYOC run uses at once: planner, implementers and reviewer. Only BYOC runs have a swarm.
_Avoid_: Team (of agents), fleet

**Plan**:
How a run proposes to resolve its work item. On GitHub-managed, the plan files Copilot commits first to the run's draft pull request; on BYOC, a plan revision from the planner session. Factory-managed runs have no separate plan.

**Plan revision**:
One validated version of a run's plan: on BYOC, a planner session's split of the work item into pieces, with their dependencies and acceptance checks; on GitHub-managed, a plan commit. The owner approves it or asks for another, up to 3 by default.
_Avoid_: Spec, proposal

**Plan file**:
A Markdown file holding a GitHub-managed run's plan, committed by Copilot to the run's draft pull request; by default `docs/plans/issue-<number>-<slug>.md`. It stays in the repository and merges with the change ([ADR 0012](docs/adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md), proposed).

**Plan commit**:
The head commit of a GitHub-managed run's draft pull request when Copilot finishes writing or revising the plan. Each plan revision is one plan commit, and the owner's approval binds to its SHA.

**Piece**:
One approved unit of a BYOC plan, delivered as one draft pull request; on GitHub it is filed as a sub-issue of the run's issue. Up to 6 per run by default.
_Avoid_: Subtask, chunk, work package

**Session**:
One Copilot agent conversation working for a run, or for a draft, in a single role.
_Avoid_: Agent task (GitHub's API term), worker, job

**Planner**:
The session role that proposes a run's plan without changing code.

**Implementer**:
The session role that changes code for one piece or one task.

**Reviewer**:
The session role that reviews one pull-request head and pushes nothing.
_Avoid_: Auditor, checker

**Review round**:
One review of one pull-request head, plus the follow-up it triggers. Up to 2 per pull request by default.

**Review topics**:
What the owner asks a run's review to focus on. On GitHub-managed they travel in the fix pass, because Copilot code review takes no topics.

**Fix pass**:
One `@copilot` comment on a GitHub-managed run's pull request, and the work Copilot does for it, addressing one Copilot code review's findings together with the run's review topics. At most one per review round ([ADR 0012](docs/adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md), proposed).
_Avoid_: Follow-up (PR #17's word)

**Pass**:
One request the factory makes of Copilot in a GitHub-managed run (the assignment, or one `@copilot` comment) plus the work Copilot does for it: plan, revise, implement, fix, steer, answer or retry.

**Needs you**:
Anything that waits on the owner: a plan to approve, a question to answer, a workflow run to approve, a run that needs attention or recovery, a grant to renew, a plugin update or changed MCP tools to review. The kinds are listed in the [runtime contract spec](docs/superpowers/specs/2026-11-29-runtime-contract-design.md#needs-you).

**Steer**:
A message from the owner that changes a running agent's course.

**Effect ledger**:
The factory's record of each write it makes outside itself: reserved before the write and confirmed after it by the platform's reference, so a restart never repeats or loses a write.

**Event log**:
The factory's append-only record of what happened in runs and syncs. The portal's live updates (server-sent events) read from it.

**Run event**:
One entry in a run's stream in the event log, with a gapless sequence number and a kind such as `plan.ready`. It is stored before anyone is notified, and carries no prompts, transcripts or secrets.
_Avoid_: Activity, notification

**Phase**:
What a run is working on: plan, implement or review. The run's state says whether it moves; its phase says what it works on.

**Reason code**:
The stable code that says why a runtime is busy or unavailable, or why a run waits, such as `RUNNER_OFFLINE`. The portal shows it with a fix.
_Avoid_: Gate, error (for a failed precondition)

## Runtimes

**Runtime**:
Where and how agents do a run's work. There are exactly three: GitHub-managed, factory-managed and BYOC ([ADR 0010](docs/adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md)). Chosen when a run starts, and never changed during it.
_Avoid_: Work mode, executor, backend

**GitHub-managed**:
The runtime in which GitHub's Copilot cloud agent does the work on GitHub-hosted compute. The factory starts and steers it through GitHub's REST or GraphQL APIs or `gh`, and mirrors its state. GitHub repositories only.
_Avoid_: GitHub assignment, native mode

**Factory-managed**:
The runtime in which a thin Copilot SDK wrapper runs local sessions on the factory host, for small tasks and for all drafting. GitHub and Azure DevOps. The simple path, not the recommended one for repository work.
_Avoid_: Factory sessions, live mode

**BYOC**:
Bring your own compute: the runtime in which a paired runner runs a run's sessions on the owner's computer, each in its own session container with its loadout. GitHub and Azure DevOps; recommended for Azure DevOps. The only runtime that receives skills, plugins and MCP tools.
_Avoid_: Self-hosted mode, runner mode

**Runtime capability**:
Something a runtime declares it can do, such as a review phase, running tests or taking customizations. The portal shows controls from capabilities, never from runtime names.
_Avoid_: Feature, flag

**Availability**:
Whether a runtime can take a run for a repository right now: available, busy (the run waits) or unavailable (with a reason and a fix). Each runtime's availability probe computes it.

**Runtime contract**:
The one interface between the run engine and the three runtime adapters: capabilities, availability, lifecycle operations and normalized run events (ADR 0010; [runtime contract spec](docs/superpowers/specs/2026-11-29-runtime-contract-design.md)).

**Runtime adapter**:
The module that puts one runtime behind the runtime contract. The run engine reaches a runtime only through its adapter.
_Avoid_: Driver, strategy, backend

**Local session**:
A Copilot SDK session whose agent loop runs on a machine the owner controls: the factory host (factory-managed) or a session container (BYOC). Its model calls still go to GitHub's Copilot API over the internet. An offline local session, used for drafting, reads from and writes to no repository.

**Task workspace**:
The directory on the factory host that holds a factory-managed run's clone, `<data>/workspaces/<run-id>/`. Its working tree is the session's only file root, and its git directory sits outside the tree. Deleted when the run ends; kept 24 hours after a failure ([ADR 0013](docs/adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md), proposed).
_Avoid_: Worktree, sandbox

**Task-session slot**:
The one place per instance for a factory-managed task session. A run takes it before cloning and releases it when its session ends; meanwhile other factory-managed runs wait as `queued`. Drafting sessions don't use it.
_Avoid_: Lock, worker

**Diff review**:
The factory's mechanical check of a factory-managed session's changes before it commits: nothing outside the workspace, in `.git` or in workflows.
_Avoid_: Code review

**Drafting session**:
An offline local session on factory-managed that helps the owner write one draft: no tools, no customizations, no repository access. Its context comes in the prompt, from the sync snapshot and the owner ([ADR 0014](docs/adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md), proposed).
_Avoid_: Drafting agent, chat

**Copilot cloud agent**:
GitHub's agent that works on GitHub-hosted compute, formerly called the Copilot coding agent. The GitHub-managed runtime drives it.
_Avoid_: Copilot coding agent (the old name); `copilot-swe-agent` outside API calls

**Agent task**:
GitHub's API object for one Copilot cloud agent job (queued, in_progress, waiting_for_user, completed, failed and others). Use it only when talking about GitHub's API.

**Copilot code review**:
GitHub's pull-request review by Copilot, requested through GitHub's API. The GitHub-managed runtime's review phase.

**Copilot SDK**:
GitHub's library for running Copilot sessions: the Node SDK in the factory and the Rust SDK in the runner. The factory's LLM API.

**Copilot home**:
The `.copilot/` directory a local session reads its configuration from: instructions, skills and custom agents. On BYOC it registers the session's read-only loadout plugin ([ADR 0016](docs/adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md), proposed).

## People

**Owner**:
The one person an instance belongs to: the GitHub account that claimed it at setup. Connects repositories, drafts and publishes work items, starts and steers runs, approves plans, manages customizations and runners, and owns every write ([ADR 0011](docs/adr/0011-one-owner-per-factory-and-every-capability-on.md)).
_Avoid_: Requester, instance owner, user, admin

**Operator**:
The person who runs an instance's host or desktop install: deploys it, issues its one-time setup code, and keeps its backups and vault key. Usually the owner. Not a portal role.
_Avoid_: Admin, sysadmin

**Team**:
People who see the results on GitHub or Azure DevOps (issues, pull requests, reviews, merges) without opening the portal.

## Instances and access

**Instance**:
One installation of Software Factory, with its own data directory and one owner. "The factory" in prose.
_Avoid_: Deployment, server, tenant

**Deployment mode**:
How an instance runs: hosted (a container behind HTTPS ingress), desktop (a Windows supervisor with a local sidecar) or local (`npm start`, development only).

**Connection**:
The owner's authorized link to one repository on GitHub or Azure DevOps. The factory reads and writes that repository only through it, as the owner.
_Avoid_: Tab, integration, repo link

**Sync**:
Bringing a connection's work items and pull requests from its platform into the factory, when the owner asks or by polling.
_Avoid_: Refresh (re-reading what the factory already stored), import

**Grant**:
A delegation the owner gives the instance for one purpose: signing in, a connection, Copilot, or one runner's BYOC grant. GitHub grants go to the instance's GitHub App; Azure DevOps grants are Microsoft Entra delegated grants, one per organization ([ADR 0015](docs/adr/0015-one-connector-per-platform-and-azure-devops-writes.md), proposed). ADR 0022 settles identity as a whole. Their tokens live in the vault.
_Avoid_: Token, credential, PAT

**Organization grant**:
The owner's Microsoft Entra delegated grant for one Azure DevOps organization: a refresh token in the vault from which the factory mints short-lived access tokens for that organization's connections and runners ([ADR 0015](docs/adr/0015-one-connector-per-platform-and-azure-devops-writes.md), proposed).
_Avoid_: PAT, service connection

**Vault**:
The encrypted credential store (`credentials.sqlite`, AES-256-GCM), with its key kept outside both databases. Grant tokens and MCP secrets live here and nowhere else.

**Precondition**:
Something an action really needs: a grant, a permission, a supported platform, a paired runner online, quota. When one fails, the action is unavailable, with a reason and a fix ([ADR 0011](docs/adr/0011-one-owner-per-factory-and-every-capability-on.md)).
_Avoid_: Gate, flag, preview, "until proven"

## Repositories and work items

**Platform**:
A Git hosting service the instance connects to: GitHub (github.com, including Enterprise Managed Users, and GHE.com where the identity mode supports it) or Azure DevOps Services (dev.azure.com). GitHub Enterprise Server is not supported.
_Avoid_: Provider (today's code name), host (for the service)

**Connector**:
The factory module that speaks one platform's APIs: read and sync, create and update work items, comment, push branches, open pull requests and read their status, and issue git credentials. One per platform, behind one connector port ([ADR 0015](docs/adr/0015-one-connector-per-platform-and-azure-devops-writes.md), proposed).
_Avoid_: Integration; adapter (reserved for runtimes)

**Connector port**:
The one interface both connectors implement: sync and reads, writes that each carry a reserved effect (work items, links, comments, branches, pull requests), pull-request status, and git credentials per purpose. Runtimes, drafts and the run engine reach a platform only through it.
_Avoid_: Provider interface, platform adapter

**Reconciliation marker**:
Hidden text the factory adds to a write on a platform, naming the effect and its run or draft, so that after a crash the factory finds the write instead of repeating it.
_Avoid_: Fingerprint, tag

**Work item**:
A platform's unit of work: a GitHub issue or an Azure DevOps work item. Say issue when only GitHub is meant.
_Avoid_: Task, ticket

**Draft**:
A work item being written in the factory with Copilot's help. It exists only in the factory until it is published ([ADR 0014](docs/adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md), proposed).

**Draft version**:
One saved state of a draft's fields, made by the owner or by a drafting session. Versions are append-only; **Create** publishes the version the owner sees.

**Publish**:
The owner's action, the Create button, that creates a draft on its platform through the connector.

## Customizations

**Customization**:
A skill, plugin or MCP server the owner manages in the factory. Delivered only to BYOC sessions.

**Skill**:
A named set of instructions in the Agent Skills format, a `SKILL.md` with optional files, kept and versioned in the instance's skill store.
_Avoid_: Playbook, prompt pack

**Plugin**:
A package that ships Copilot instructions, skills, custom agents and MCP server definitions together, installed on the factory. On BYOC its instructions, skills and custom agents reach the session's Copilot home inside the run's loadout plugin; its MCP servers are served through the factory MCP gateway. Hooks and language servers are not used in the proof of concept ([ADR 0016](docs/adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md), proposed).
_Avoid_: Extension, add-on

**Plugin version**:
One immutable import of a plugin, named by the SHA-256 of its normalized file tree, with typed parts (instructions, skills, custom agents, MCP servers, hooks, language servers, commands). Only the owner's review makes it current.

**MCP server**:
A versioned definition, kept in the instance's MCP server store, of how to start (local, stdio) or reach (remote, HTTP) one Model Context Protocol server, with its secrets and the tools it exposes.
_Avoid_: MCP connection (a connection is a repository link), connector, integration

**Factory MCP gateway**:
The factory component that serves BYOC sessions' tool calls: it checks each call against the run's pinned allowlist, then calls the MCP server with secrets from the vault, or a built-in tool, and returns the result. The built-in tools are `get_run_context`, `submit_plan`, `submit_review`, `report_progress`, `ask_owner` (formerly `ask_requester`) and `report_finding` ([ADR 0017](docs/adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md), proposed).
_Avoid_: MCP proxy, MCP endpoint

**MCP shim**:
The runner component that registers a session's pinned tools through the Rust SDK and forwards each call over the runner link to the factory MCP gateway.
_Avoid_: MCP proxy, bridge

**Tool namespace**:
The `<server>__<tool>` name a session sees for an MCP tool. Built-in tools stay unprefixed.

**Built-in**:
A skill or MCP server that ships with a release of Software Factory, read-only and versioned by release.
_Avoid_: System skill, default skill

**Loadout**:
The skills, plugins and MCP tools one role receives in a run, pinned to exact versions when the run starts and never changed afterwards. A run's loadouts start from the owner's defaults with every enabled customization pre-selected, and the owner can deselect items for that run ([ADR 0016](docs/adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md), proposed).
_Avoid_: Capability set, toolkit, bundle, selection

**Loadout manifest**:
The pinned description of one role's loadout that the runner fetches: the loadout plugin's files by hash, and each allowed tool's definition and schema hash. It holds no secrets.

**Loadout plugin**:
The one plugin directory the runner writes for a BYOC session from its role's loadout manifest, mounted read-only at `/loadout` and registered by the session's Copilot home. It holds instructions, skills and custom agents, and nothing MCP-related.
_Avoid_: Plugin bundle

## Layers

**Coordination layer**:
The factory's part of the work: decisions, plans, approvals, evidence, receipts and measured cost. It never runs repository code; factory-managed sessions only edit files ([ADR 0013](docs/adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md), proposed).

**Execution layer**:
Where sessions run and where their branches and pull requests live: GitHub-hosted compute (GitHub-managed), the factory host's Copilot runtime (factory-managed) or a runner's session containers (BYOC), plus the repository.
_Avoid_: Compute layer

**Runner**:
A program Software Factory ships, written in Rust, that the owner installs on a computer (workstation, server or VM) and pairs with one instance. It runs the owner's BYOC sessions, each in its own session container.
_Avoid_: Worker, agent host, node

## Runners

**Session container**:
The container in which one BYOC session runs: the Copilot runtime, the session's checkout, its Copilot home and its read-only loadout plugin, and nothing else from the host ([ADR 0007](docs/adr/0007-byoc-sessions-run-in-containers-on-a-rust-runner.md)).
_Avoid_: Sandbox, VM, microVM, worker

**Parked session**:
A BYOC session between turns, or one that has waited 10 minutes for an answer. Its container is gone, and its checkout and Copilot home stay on the runner. A follow-up or an answer resumes it in a new container.
_Avoid_: Idle session, suspended session

**Runner link**:
The one connection between a runner and its instance, authenticated by both their keys: iroh QUIC carrying JSON-RPC 2.0. Everything between them travels over it, including leases, loadouts, tokens, events, questions and MCP tool calls.
_Avoid_: Tunnel, channel, socket

**Pairing**:
Binding a runner's key to the instance with a single-use ticket from Settings, valid for 10 minutes.
_Avoid_: Registration, enrollment

**Topology**:
How a runner reaches its instance: same host, same network, or remote over the internet (hole-punched, otherwise through a relay).

**Gateway**:
The factory's own program that accepts runner links and hands each to the factory server on loopback.
_Avoid_: Proxy, broker

**Relay**:
A server that forwards a runner link's encrypted traffic when the runner and its instance can't reach each other directly. It can't read what it forwards.
_Avoid_: Tunnel server, gateway

**Lease**:
The factory's grant of one session to one runner, renewed by the runner's heartbeats. Its epoch grows each time it's granted again.
_Avoid_: Claim, job, assignment

**Epoch**:
The number a lease carries. It grows each time the factory grants the lease again, and messages with an older epoch are refused.

**BYOC grant**:
A Copilot grant of the instance's GitHub App that only one runner uses. The factory rotates it whenever none of that runner's sessions is running, when a run on it stops, and when it's unpaired.
_Avoid_: Runner token

## Documentation

**ADR**:
An architecture decision record in `docs/adr/` ([ADR 0000](docs/adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md)).

**Spec**, **plan**:
Dated design and task documents in `docs/superpowers/specs/` and `docs/superpowers/plans/`.

**Wave**:
One batch in the documentation and build order.

**Proof**:
A live test that shows a risky capability works. It decides whether that capability merges, never whether it is switched on.

## Retired words

| Don't write | Write | Why |
|---|---|---|
| work mode | runtime | ADR 0010 |
| requester, instance owner | owner | One person per instance (ADR 0011) |
| task, for a unit of agent work | run | Runs replace single-session tasks |
| team, for a group of agents | swarm (BYOC) or sessions | ADR 0010 |
| Copilot coding agent | Copilot cloud agent | GitHub's current name |
| factory-managed cloud session | factory-managed local session | ADR 0010 |
| microVM, for BYOC sessions | session container | ADR 0007 |
| gated, preview, behind a flag | precondition, or not merged yet | ADR 0011 |
| BYOC "works for any git repository" | BYOC works for GitHub and Azure DevOps | ADR 0010 |
| `ask_requester` | `ask_owner` | ADR 0017 (proposed) |
| follow-up, for a GitHub-managed fix request | fix pass | ADR 0012 (proposed) |
| MCP endpoint, for the factory MCP gateway | factory MCP gateway | Sessions call tools the runner registers, not an MCP server (ADR 0017, proposed) |
| `src/server/capabilities`, for the customization stores | `src/server/customizations` | *Capabilities* are runtime capabilities (ADR 0010) |
