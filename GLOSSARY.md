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

**Filing**:
Creating a BYOC run's approved pieces on the platform: sub-issues with `blocked_by` on GitHub, child work items with dependency links on Azure DevOps, then one plan comment ([ADR 0019](docs/adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md), proposed).

**Session**:
One Copilot agent conversation working for a run, or for a draft, in a single role.
_Avoid_: Agent task (GitHub's API term), worker, job

**Conflict attempt**:
One automatic or owner-requested resolver pass on a run's pull request. Its run-owned history records the trigger, optional owner guidance, pinned merger and observed model, expected heads and outcome; it does not restart the run.

**Planner**:
The session role that proposes a run's plan without changing code.

**Implementer**:
The session role that changes code for one piece or one task.

**Reviewer**:
The session role that reviews one pull-request head without changing product code. The GitHub-managed mention reviewer commits only the designated verdict file; other reviewers push nothing.
_Avoid_: Auditor, checker

**Review round**:
One review of one pull-request head, plus the fix pass it triggers. On GitHub-managed, an `@copilot` mention review runs first and a clean verdict schedules native Copilot code review once for that head. Both review sources share the same 2-fix-round limit by default.

**Review topics**:
What the owner asks a run's review to focus on. On GitHub-managed they travel in the fix pass, because Copilot code review takes no topics.

**Fix pass**:
One `@copilot` comment on a GitHub-managed run's pull request, and the work Copilot does for it, addressing findings from the mention review or native Copilot code review together with the run's review topics. At most one per review round ([ADR 0012](docs/adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md), proposed).
_Avoid_: Follow-up (PR #17's word)

**Pass**:
One request the factory makes of Copilot in a GitHub-managed run (the assignment, or one `@copilot` comment) plus the work Copilot does for it: plan, revise, implement, fix, steer, answer or retry.

**Needs you**:
Anything that waits on the owner: a plan to approve, a question to answer, a workflow run to approve, a run that needs attention or recovery, a grant to renew, a plugin update or changed MCP tools to review. The kinds are listed in the [run engine spec](docs/superpowers/specs/2026-11-29-run-engine-design.md#needs-you) ([ADR 0018](docs/adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md), proposed); the first four, `plan_approval`, `question`, `workflow_approval` and `merge_needed`, are decisions.

**Blocker**:
Something that holds a run or one of its pieces until the owner acts, a grant is renewed or evidence settles an effect, such as `implementer_failed` or `prerequisite_closed` for a piece. Each is an open Needs you item; the run's state shows the most urgent, and a piece's blocker doesn't change the piece's state.
_Avoid_: Gate

**Resume state**:
The state a blocked run returns to when its last blocker closes. It is never a `needs_*` state, `stopping` or an end state.

**Retry target**:
What a retry restarts: `plan`, `piece`, `review`, `session` or `recheck`, each offered only in the states the run engine spec names. On BYOC, `session` with another runner moves the run ([ADR 0018](docs/adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md), proposed).

**Request id**:
The id the portal gives each owner click. The run engine applies a request once and answers a repeat with the stored receipt.
_Avoid_: Idempotency key

**Advance**:
The run engine's internal step for one run: the adapter observes, appends events, asks for effects and moves the state. At most one at a time per run; never an owner operation.
_Avoid_: Tick, poll (for the whole step)

**Steer**:
A message from the owner that changes a running agent's course.

**Effect ledger**:
The factory's record of each write it makes outside itself: reserved before the write and confirmed after it by the platform's reference, so a restart never repeats or loses a write.

**Abandoned effect**:
An effect whose outcome was still unknown when it stopped mattering: its run stopped or failed, or its piece was retried after its pull request closed. The ledger keeps it as unknown, never as failed.

**Event log**:
The factory's append-only records of what changed: run events, per run, and change notices, factory-wide. Both are written in the transaction of the change, before anyone is told; the portal's event streams read from them ([ADR 0020](docs/adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md), proposed).

**Run event**:
One entry in a run's stream in the event log, with a gapless sequence number and a kind such as `plan.ready`. It is stored before anyone is notified, and carries no prompts, transcripts or secrets.
_Avoid_: Activity, notification

**Change notice**:
A factory-wide record that something the portal shows changed outside a run's events, such as a sync, a draft or a runner. It has a global id, is written in the transaction of the change, carries only ids, keys and codes, and is kept 7 days ([ADR 0020](docs/adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md), proposed).
_Avoid_: Notification, activity

**Event hub**:
The part of the factory server that, after each commit, wakes every open event stream and in-process listener to read the new run events and change notices.
_Avoid_: Bus, broker, queue

**Event stream**:
One browser tab's server-sent events connection, `GET /api/events`: change notices, plus one run's events on a run page. Its event ids carry its position, so a dropped connection resumes exactly.
_Avoid_: Socket, subscription, feed

**Phase**:
What a run is working on: plan, implement or review. The run's state says whether it moves; its phase says what it works on.

**Reason code**:
The stable code that says why a runtime is busy or unavailable, or why a run waits, such as `RUNNER_OFFLINE`. The portal shows it with a fix.
_Avoid_: Gate, error (for a failed precondition)

**Mirrored run**:
A run hydrated into local `factory.sqlite` from a repository's artifact branch (`sync_mode = 'mirrored'`) because another instance owns or executed it. Mirrored runs show full history, usage and live status read-only across devices and are never advanced locally until an explicit run takeover.

**Run takeover**:
The explicit owner action (`POST /api/runs/:id/takeover`) that claims an active mirrored run on the current instance (or stops a colliding remote run). After inspecting the latest commit's GitHub-verified provenance, recent heartbeat and pending instructions or feedback, takeover confirms an incremented ownership epoch via compare-and-swap on the artifact branch before switching the run to locally owned and causing the prior instance to step down.

**Ownership epoch**:
A monotonically increasing integer (`ownership_epoch`, starting at `1`) recorded on a run and in `runs/<run-id>.json` identifying which instance currently drives an active run. Each run takeover increments the epoch so an earlier instance detecting a higher epoch steps down before making an external write. Distinct from a runner lease's **Epoch**.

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
GitHub's pull-request review by Copilot, requested through GitHub's API. In GitHub-managed runs it is the fallback after a clean `@copilot` mention review, is requested once per head SHA, and waits at most 30 minutes. A clean, unavailable or timed-out fallback records its outcome and continues through existing readiness checks; findings use a fix pass and return to mention review. This step never adds a phase or changes the explicit owner merge gate.

**Copilot SDK**:
GitHub's library for running Copilot sessions: the Node SDK in the factory and the Rust SDK in the runner. The factory's LLM API.

**Copilot runtime**:
The Copilot CLI process that a Copilot SDK starts and drives over JSON-RPC: a child of the factory server for factory-managed and drafting sessions, and the process inside each session container on BYOC. Pinned with the SDK that drives it ([ADR 0024](docs/adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md), proposed).
_Avoid_: Copilot CLI child, agent runtime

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

**Device identity**:
An instance's persistent installation identity in `factory_instance`: a generated `instance_id` UUID and an owner-editable `device_label`. Recorded in artifact-branch metadata (`work-items/` and `runs/`) to attribute Factory-created work items and active run ownership across devices or reinstalls; a fresh installation creates a new `instance_id`.

**Deployment mode**:
How an instance runs: hosted (a container behind HTTPS ingress), desktop (a Tauri shell with a supervised local sidecar on Linux x64, Windows x64, or Apple Silicon) or local (`npm start`, development only).

**Connection**:
The owner's authorized link to one repository on GitHub or Azure DevOps. The factory reads and writes that repository only through it, as the owner.
_Avoid_: Tab, integration, repo link

**Sync**:
Bringing a connection's work items and pull requests from its platform into the factory: when the owner asks, after a write, and by a background poll every 5 minutes.
_Avoid_: Refresh (re-reading what the factory already stored), import

**Poll cursor**:
What the factory keeps between polls of a connection's work items, pull requests or metadata: the ETag or change watermark, the last check and the next. It never holds a token.

**Rate budget**:
The factory's share of one platform account's rate limit, per host or Azure DevOps organization: it slows background polls when quota runs low and holds every call while the platform asks it to wait ([ADR 0020](docs/adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md), proposed).
_Avoid_: Limiter, throttle

**Grant**:
A delegation the owner gives the instance, held as one token chain: the owner grant, one BYOC grant per runner, or one organization grant per Azure DevOps organization ([ADR 0022](docs/adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md), proposed). Its tokens live in the vault.
_Avoid_: Token, credential, PAT

**Owner grant**:
The owner's grant of the instance's GitHub App, created by the sign-in that claims the instance and renewed by each later sign-in. It serves sign-in, connections and Copilot, and its tokens never leave the factory host except to GitHub and the Copilot service ([ADR 0022](docs/adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md), proposed).
_Avoid_: Portal grant, repository grant, Copilot grant, Copilot account

**Grant purpose**:
What a call uses a grant for: `sign_in`, `connection` and `copilot` (the owner grant), `runner` (a BYOC grant) or `entra_organization` (an organization grant).

**Renewal**:
The owner approving a grant again with the same account, after it needs renewal or at a later sign-in.

**Rotation**:
Refreshing a GitHub grant so that every earlier copy of its tokens stops working. Revoking a GitHub grant is one rotation whose answer is discarded.
_Avoid_: Renewal

**Organization grant**:
The owner's Microsoft Entra delegated grant for one Azure DevOps organization: a refresh token in the vault from which the factory mints short-lived access tokens for that organization's connections and runners ([ADR 0015](docs/adr/0015-one-connector-per-platform-and-azure-devops-writes.md), proposed).
_Avoid_: PAT, service connection

**Vault**:
The encrypted credential store (`credentials.sqlite`, AES-256-GCM), with its key kept outside both databases. Grant tokens and MCP secrets live here and nowhere else.

**Portal session**:
The owner's signed-in browser session: an opaque cookie and a CSRF token, ending after 3 days idle or 14 days in all. Runs don't depend on it.
_Avoid_: Login; session alone (a session is a Copilot conversation)

**Precondition**:
Something an action really needs: a grant, a permission, a supported platform, a paired runner online, quota. When one fails, the action is unavailable, with a reason and a fix ([ADR 0011](docs/adr/0011-one-owner-per-factory-and-every-capability-on.md)).
_Avoid_: Gate, flag, preview, "until proven"

## Repositories and work items

**Platform**:
A Git hosting service the instance connects to: GitHub (github.com, including Enterprise Managed Users, and GHE.com once spike I4 passes, [ADR 0022](docs/adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md)) or Azure DevOps Services (dev.azure.com). GitHub Enterprise Server is not supported.
_Avoid_: Provider (today's code name), host (for the service)

**Connector**:
The factory module that speaks one platform's APIs: read and sync, create and update work items, comment, push branches, open pull requests and read their status, and issue git credentials. One per platform, behind one connector port ([ADR 0015](docs/adr/0015-one-connector-per-platform-and-azure-devops-writes.md), proposed).
_Avoid_: Integration; adapter (reserved for runtimes)

**Connector port**:
The one interface both connectors implement: sync and reads, writes that each carry a reserved effect (work items, links, comments, branches, pull requests), pull-request status, and git credentials per purpose. Runtimes, drafts and the run engine reach a platform only through it.
_Avoid_: Provider interface, platform adapter

**Artifact branch**:
The owner-scoped orphan Git branch (`software-factory-artifacts-<owner-alias>`, `parents: []`, zero source code or workflow files from the default branch) that the factory creates, publishes and maintains on a connected repository for durable, non-secret repository artifacts: a root `manifest.json` (schema v2, backwards-compatible with v1), work-item `attachments/`, cross-device `work-items/` and `runs/` metadata snapshots, scheduled `jobs/`, and `workers/` metadata namespaces. Bound to the connection in `artifact_branches` so later handle renames never strand artifacts; it never holds secrets, tokens, prompts or transcripts.
_Avoid_: Attachment branch, metadata branch

**Artifact store**:
The platform-neutral repository-storage port (`ArtifactStore`, owned by `repositories`, moving under `connectors` per ADR 0015) that provisions, inspects and writes to a connection's artifact branch using serialized compare-and-swap commits (REST Git Data API for initial orphan creation, GraphQL `createCommitOnBranch` for signed updates and coalesced multi-file metadata batches), owner-verified fast-forward, the `artifact_effects` ledger, and the `artifact_metadata_outbox` queue.

**Branch drift**:
A divergence detected between a connection's recorded `last_factory_commit_sha` and the remote artifact branch that cannot safely fast-forward: unverified, third-party, or schema-invalid external commits (`EXTERNAL_COMMITS_DETECTED`), a missing, malformed or mismatched `manifest.json` (`FOREIGN_BRANCH_CONTENT`), or a deleted branch (`BRANCH_DELETED`). Factory writes and job execution pause while `drifted` until the owner inspects the drift diff and explicitly acknowledges drift, cleans up a foreign branch, or re-initializes it; the factory never force-pushes or rewrites branch history.

**Owner-verified fast-forward**:
Automatic advancement of an instance's recorded artifact-branch head (`last_factory_commit_sha`) to a newer remote commit when every commit in the range is cryptographically verified by GitHub as authored by the connection's authenticated owner account (`author.id === connection.subject`), touches only permitted paths without mutating immutable files (`attachments/*`, `workers/*`, `jobs/*/versions/v*.yaml`, or invalid `manifest.json` changes), and passes strict schema validation for `work-items/`, `runs/`, and `jobs/` ([ADR 0029](docs/adr/0029-scheduled-jobs-on-the-artifact-branch.md), proposed; [branch metadata sync design](docs/superpowers/specs/2026-12-10-branch-metadata-sync-design.md)). Allows multiple instances of the same owner to share work-item provenance, run snapshots, scheduled jobs, worker metadata, and attachments safely without false drift locks.

**Scheduled job**:
A recurring or on-demand autonomous Copilot batch workflow anchored to one connected repository and stored under `jobs/<job-id>/` (`job.yaml`, `versions/vN.yaml`, `runs/<run-key>.yaml`) on that repository's artifact branch ([ADR 0029](docs/adr/0029-scheduled-jobs-on-the-artifact-branch.md), proposed). Runs execute behind capability checks on `factory-managed`, `GitHub-managed`, or `BYOC` without runtime fallback, and staged draft issues publish only after an explicit owner action.
_Avoid_: Cron worker, background agent

**Job contract**:
The mutable execution settings of a scheduled job stored in `jobs/<job-id>/job.yaml` and snapshotted in each `versions/vN.yaml`: 5-field cron expression, IANA timezone, target branch, model, reasoning effort, runtime, BYOC `skills` and `mcpServers` loadouts, and output policy (`report_only`, `draft_issues`, or `draft_pr`).

**Slot claim**:
A deterministic compare-and-swap commit (`jobs/<job-id>/runs/sched-<YYYYMMDDTHHMMZ>.yaml` with `outcome: running`, `claimedByInstanceId`, and a 45-minute `leaseExpiresAt`) written via `expectedHeadOid` so at most one instance executes a given scheduled cron minute across all of the owner's online instances ([ADR 0029](docs/adr/0029-scheduled-jobs-on-the-artifact-branch.md), proposed).
_Avoid_: Distributed lock, cron mutex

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

**MCP revision**:
A dated version of the Model Context Protocol specification, such as `2026-07-28`. The factory MCP gateway speaks the current revision and the previous one, and records which one each listed server uses ([ADR 0024](docs/adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md), proposed).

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

**Link version**:
The runner link's protocol version: a major in the ALPN `software-factory/runner-link/<major>` and a minor in `hello`. The factory accepts the current major and the previous one ([ADR 0024](docs/adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md), proposed).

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

**Runner capacity**:
How many sessions a runner runs at once: min(cores ÷ 2, (RAM − 4 GiB) ÷ 3 GiB, disk ÷ 10 GiB), at least 1, reported by the runner; the owner may lower it.
_Avoid_: Slots, workers

**Account limit**:
The most BYOC sessions that run at once across all the owner's runners: 3 by default, a value in Settings › Factory. Parked sessions don't count ([ADR 0019](docs/adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md), proposed).
_Avoid_: Concurrency cap, quota

**Default runner**:
The paired runner that Configure run and Start run preselect for a BYOC run.

**Session branch**:
The one branch an implementer's lease may push to; its piece's draft pull request comes from it.

**Lapse window**:
How long a lapsed lease waits for its runner to return before the runner counts as lost: 30 minutes by default.

**Lost runner**:
A runner offline longer than the lapse window. A run that needs it goes to `needs_recovery` with `RUNNER_LOST`, and the owner retries on it or moves the run; nothing fails over by itself.

**BYOC grant**:
The grant of the instance's GitHub App that one runner uses, for its sessions' Copilot calls and its git on GitHub. The factory rotates it whenever none of that runner's sessions is running, when a run on it stops, and when it's unpaired.
_Avoid_: Runner token

## Data and versions

**Owner module**:
The one server module that writes a table; other modules go through its port ([ADR 0021](docs/adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md), proposed). Not the owner, who is a person.

**Migration**:
One forward-only SQL file that changes `factory.sqlite`, named `YYYYMMDDHHMMSS-<module>-<slug>.sql` and recorded in the migration ledger once applied ([ADR 0021](docs/adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md), proposed).
_Avoid_: Schema version, down migration

**Migration ledger**:
The `schema_migrations` table: one row per applied migration, with its name and hash. A build refuses a database whose ledger isn't a prefix of its own migrations (`MIGRATION_UNKNOWN`).

**Backup pair**:
Copies of `factory.sqlite` and `credentials.sqlite` taken together, so vault references match. The factory takes one before applying migrations and keeps the last 3; a rollback restores one under the previous build.

**Pin**:
An exact version of something two parts of the factory must agree on (an SDK, the Copilot runtime, Node, git, iroh, the Rust toolchain, an image digest), recorded in a manifest, a lock file or one constant, and moved only by one tested pull request ([ADR 0024](docs/adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md), proposed).
_Avoid_: Range, latest

**Telemetry sink**:
The single always-on NDJSON diagnostic fan-out hub (`TelemetrySink`, `src/server/telemetry/sink.ts`) into which all sanitized server and browser OpenTelemetry traces, metrics, and logs converge: `stdout` (HTTP CLI runs only, never desktop sidecar or CLI subcommands), the bounded rolling file `<dataDir>/telemetry/otel.ndjson` (`10 MB` × 2, `0o700`/`0o600`), and the `2,000`-record in-memory ring buffer serving owner-authenticated `GET /api/telemetry/recent` and `GET /api/telemetry/stream` ([ADR 0031](docs/adr/0031-vendor-neutral-opentelemetry-with-unified-console-sink.md), proposed).
_Avoid_: Log collector, observability backend

## Trust

**Trust zone**:
A part of the system with one level of trust, such as the factory server process or a session container, that reaches only what the [threat model](docs/architecture/threat-model.md)'s zone table lists ([ADR 0023](docs/adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md), proposed). A trust boundary is where data or a token passes between two zones.
_Avoid_: Security domain, perimeter

**Neutralizer**:
The connector's one function that makes text inert before the factory writes it to a platform: no live mention but its own `@copilot ` prefix, no HTML comment but its marker, no character references, bounded length.
_Avoid_: Sanitizer (the portal's Markdown cleaning), escaping

**Fence**:
The marked block that carries untrusted text into a prompt as data, labelled with its source, with a marker chosen per prompt so the text can't close it.
_Avoid_: Quote block, wrapper

**Process sandbox**:
The confinement, built from unprivileged operating-system features, in which local MCP servers run on the factory host, kept from the data directory, the vault, its key and the factory's loopback listeners ([ADR 0023](docs/adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md), proposed).
_Avoid_: Sandbox alone (it never means session containers or task workspaces), jail

**Accepted risk**:
A risk the owner signs in ADR 0023 rule 18, with the record that keeps it and what still limits it.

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
| repository grant, portal grant, connection grant, Copilot grant, Copilot account | owner grant | One grant from sign-in serves all three (ADR 0022, proposed) |
| `REAUTH_REQUIRED` | `GRANT_EXPIRED` | ADR 0022 (proposed) |
| `provider_ref`, provider (for a platform) | `platform_ref`, platform | ADR 0018 (proposed) |
| draft events | change notices `draft.changed`, `draft.published`, `draft.discarded` | ADR 0020 (proposed) |
