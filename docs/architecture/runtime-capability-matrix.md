# Runtime capability matrix

**Which runtime can I start?** [Run options](../../src/server/slices/runs/routes.ts)
(`GET /api/connections/:id/run-options`) report availability for a connection.
The [shared contract](../../src/shared/slices/runs/constants.ts) defines three modes:
GitHub-managed (`github_managed`), factory-managed (`factory_managed`) and
Bring-Your-Own-Compute (`byoc`) ([ADR 0010](../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md)).

[Classic Git](../operations.md#classic-git) issues offer **factory-managed only**.
The local connector substitutes an owner-authorized repository on the factory
host for GitHub App access. The Copilot account, Git version and Team runs
policy still apply. Each run uses a private clone. The factory publishes a
local PR record, not a GitHub PR, and reports no hosted checks. A portal merge
requires the reviewed base, final head and ownership epoch, and the target must
not be checked out in any worktree. Manual merges require exact ancestry.
Local repositories do not dispatch scheduled jobs or runner leases.

## Issue runs

| | GitHub-managed | Factory-managed | Bring-Your-Own-Compute (BYOC) |
|---|---|---|---|
| Wire value | `github_managed` | `factory_managed` | `byoc` |
| Execution | GitHub's Copilot cloud agent | Local Copilot SDK sessions on the factory host | Paired Rust `factory-runner` on the owner's compute over `iroh 1.5.0` QUIC; hardened session container (`ghcr.io/github/copilot-cli:1.0.117`, `bollard`, `copilot-sdk 2.0.4`) per pass |
| Planning | Assign Copilot, inspect its draft PR and plan commit | Prepare a Git workspace, run the planner, validate and push the plan, open a draft PR | Planner container writes scoped `docs/plans/issue-<N>/{adr,plan}.md` (`WriteScope`), pushes via host `push.git`; factory re-verifies paths and plan via GitHub compare/contents API and opens a draft PR |
| Implementation | `@copilot` passes on the same PR | Sequential local turns in dependency order; the factory validates changes, commits and pushes | Sequential pieces on the run branch (parallel runs across issues up to runner capacity and `account_session_limit`); runner clones with `gitoxide`, commits in container and pushes via `push.git` with `push_branch` effect reservation |
| Review | Mention review followed by a bounded native Copilot review request on a clean head; actionable findings return to a fix pass | Local reviewer turns produce verdict files; implementer turns address findings | Reviewer container writes scoped `docs/plans/issue-<N>/reviews/piece-<id>-round-<r>.md`; factory re-verifies modified paths via GitHub compare API, validates verdict and checks, and runs up to 2 fix rounds per piece |
| Model choice | Planner selection; GitHub controls mention execution. The merger selection is initial attribution, not a guarantee. | Planner, implementer, reviewer and merger models with supported reasoning efforts | Planner, implementer, reviewer and merger models with supported reasoning efforts |
| Execution boundary | GitHub's agent environment and repository configuration | File and shell tools on the host, **not a container sandbox**. Use trusted repositories. | Container per session on the runner (defaults: 2 CPUs, 3 GiB). The runner hosts the checkout and Git pushes; the factory verifies changes through GitHub. |
| Factory customizations | No injected packages or owner loadouts | One [bundled role package](../../agents/) per turn, not the owner's saved skills, plugins or MCP servers | [Pinned skills, plugins and remote HTTPS MCP tools](#what-a-loadout-preview-means). Built-in tools include `get_run_context`, `report_progress`, `report_finding` and `ask_owner`. |
| Visual evidence | Supported when enabled | Supported when enabled | Deferred in v1 (`visualEvidenceEnabled` forced `false`; session image has no browser layer) |
| Merge | Owner on GitHub or explicit confirmation in the portal | Same | Same |
| Source and sequence | [GitHub phases](../../src/server/slices/runs/runtimes/github-managed/) · [S5](diagrams/s5-github-managed-run.md) | [Local phases](../../src/server/slices/runs/runtimes/factory-managed/) · [S6](diagrams/s6-factory-managed-run.md) | [BYOC phases](../../src/server/slices/runs/runtimes/byoc/) · [S8](diagrams/s8-byoc-run.md) · [S9](diagrams/s9-mcp-tool-call.md) |

All three modes use a single branch and draft PR for the run in v1 (per-piece multi-PR
BYOC swarm remains deferred per the [ADR 0019](../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md)
2026-12-13 amendment). Review documents live beside the plan in
`docs/plans/issue-<number>/reviews/`. A run never silently changes runtimes.

## Admission and defaults

[Admission](../../src/server/slices/runs/capabilities.ts) checks repository access,
the Copilot account, installation permissions, push access, model choices and
runtime-specific preconditions. Options prefer an available saved mode, then
GitHub-managed, factory-managed and BYOC, in that order. Starting a run checks
the **requested** mode, re-reads the issue to ensure it is open and verifies the
immutable repository ID. For BYOC, a supplied `runnerId` must be eligible. If
omitted, the server picks the eligible default runner or the first eligible
runner. An unavailable explicit selection is never silently replaced at start.

| Requirement | Factory-managed | GitHub-managed | BYOC |
|---|---|---|---|
| GitHub App installation | Contents and Pull requests: write; Issues, Actions, Checks and Commit statuses: read | Same, but Issues and Actions: **write** | Same as factory-managed |
| Additional check | Git 2.38 or newer on the factory host | Copilot assignable on the repository | Online paired runner with active Copilot grant (`runner_copilot_grants`), working container engine (`engineAvailable`), and valid default loadouts with no local stdio MCP tools |
| [Team runs policy](../../src/server/slices/settings/settings.ts) | `all` (default) or `factory_managed` | `all` | `all` |

`off` returns `RUNS_DISABLED` for every mode. `factory_managed` returns
`MODE_DISABLED` for GitHub-managed and BYOC. For BYOC, check the reason in order:

| Run options reason | What to check |
|---|---|
| `BYOC_NO_RUNNER` | [Pair a runner](../operations.md#pair-a-runner). |
| `BYOC_RUNNER_NEEDS_COPILOT` | Authorize Copilot for the runner, independently of the portal account. |
| `BYOC_RUNNER_OFFLINE` | Start the runner and check the gateway link and heartbeat. |
| `BYOC_ENGINE_UNAVAILABLE` | Run `factory-runner doctor` and check the container engine on the runner. |
| `BYOC_LOCAL_MCP_UNSUPPORTED` | Remove local stdio tools from the role defaults. |
| `BYOC_LOADOUT_INVALID` | Resolve missing or archived items, tool changes and secret warnings in Settings. |

These are the run probe's checks, not a complete permission list for every GitHub
operation. For example, creating or editing issues requires Issues write access.
GitHub policy, entitlement and branch protection still apply.

## Limits and recovery

- [Run limits](../../src/shared/slices/runs/constants.ts): up to six pieces, three plan revisions,
  two review fix rounds and three automatic conflict attempts within a 30-minute
  conflict stage. Owner-guided conflict retries stay on the same run.
- [Local sessions](../../src/server/slices/runs/runtimes/factory-managed/sessions/supervisor.ts): one active
  turn per run, two per instance by default ([configurable from 1 to 8](../../src/shared/slices/settings/schemas.ts)).
  The default turn timeout is 30 minutes. Further turns queue.
- [BYOC scheduler](../../src/server/slices/runners/scheduler.ts): dispatches queued leases
  in creation order, skipping runners without room. The [account limit](../../src/shared/slices/runners/constants.ts)
  defaults to 3 sessions (1–64). Unless overridden, [runner capacity](../../src-byoc/runner/src/capacity.rs)
  is the number of sessions that fit in the available cores, RAM above 4 GiB and
  free disk at 10 GiB per session, rounded down with a minimum of 1. CPU and
  memory per session are [configurable](../live-proofs.md#runner-checks).
  `ask_owner` supports up to 64 choices and waits up to 10 minutes.
  After `RUNNER_LOST`, an owner **Recheck** can select another eligible BYOC
  runner. See [lease expiry and recovery](diagrams/m4-runner-and-lease-states.md).
- [MCP gateway](../../src/server/slices/mcp-gateway/): remote HTTPS calls enforce 60-second
  timeout, 1 MiB response cap (768 KiB inline, spill to 60-second memory blob), 4
  concurrent calls per session, 60 calls per minute per run, and live canonical
  schema-hash verification (`TOOL_CHANGED`).
- [Workspace errors](../../src/server/slices/runs/engine/engine.ts): the third consecutive classified
  local failure holds the run with `WORKSPACE_ERROR`. Resolve the local problem, then
  retry planning or recheck as offered. Remote failures follow a separate retry path.
- With visual evidence enabled on GitHub-managed or factory-managed runs, frontend drafts
  can contain capture placeholders. The run checks for actual before/after images at
  completion. A missing or invalid result can require remediation rather than allowing a
  merge.
- **Stop** ends factory work, revokes outstanding BYOC leases and requests rotation of a
  lent runner Copilot token; it does not delete the branch or PR. An uncertain write may need
  **Recheck**. A mirrored run must be taken over before local actions are offered.

## Other uses of Copilot

| Use | What runs |
|---|---|
| Generate or enhance a work item | Tool-less local SDK turn. The server, not the agent, can fetch repository documentation. No workspace or PR. |
| [Brainstorm a work item](../operations.md#brainstorm-a-work-item) | 2 to 20 tool-free peer sessions on up to three dedicated processes, one turn per process at a time. Private board, no checkout or run. Approval publishes the reviewed version. |
| Generate a skill or agent | Local proposal for the owner to review and save through the relevant store. |
| [Scheduled jobs](../../src/server/slices/jobs/scheduler/scheduler.ts) | `factory_managed` for `report_only` or `draft_issues`; `github_managed` for `draft_pr`. `byoc` is not dispatched for scheduled jobs yet. |
| [BYOC runners](../../src/server/slices/runners/module.ts) | Live single-PR GitHub.com issue runs (with pinned loadouts and remote HTTPS MCP gateway), plus pairing, status, Copilot authorization and worker metadata. Azure DevOps BYOC runs remain deferred. |

## What a loadout preview means

**Settings** resolves [saved role defaults](../../src/server/slices/loadouts/module.ts)
(`default_loadout_skills`, `default_loadout_plugins`, `default_loadout_tools`) to skill
versions, plugin bundles, tool definitions and secret status. It warns above
[25 tools per role](../../src/shared/slices/loadouts/constants.ts), including required tools.
This is advice, not the [200-entry API limit](../../src/shared/slices/loadouts/schemas.ts).
Listing tools contacts the configured HTTPS server; saving a local command does not run it.

Only **BYOC** pins [the resolved defaults](../../src/server/slices/loadouts/run-store.ts)
at start. The planner, implementer and reviewer have separate loadouts.
[Conflict resolution](../../src/server/slices/runs/runtimes/byoc/conflicts.ts) uses the
merger model with the implementer's loadout. Editing defaults does not change a running session.

The [runner](../../src-byoc/runner/src/session.rs) reads standalone skills from
`/loadout/skills` and the generated plugin from `/loadout/plugin`. The
[plugin preview](../../src/server/slices/plugins/format.ts) distinguishes delivered
skills, agents and rules from excluded files such as hooks, language servers and
`mcp.json`. [MCP calls](diagrams/s9-mcp-tool-call.md) go through the factory, not
through the plugin directory. Local stdio servers produce `LOCAL_MCP_UNSUPPORTED`
in preview, `BYOC_LOCAL_MCP_UNSUPPORTED` in run options and `SANDBOX_UNAVAILABLE`
if invoked at the gateway.
