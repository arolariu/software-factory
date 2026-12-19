# Runtime capability matrix

**Which runtime can I start?** The [run options endpoint](../../src/server/slices/runs/routes.ts)
offers three modes for an open GitHub.com issue in [the current contract](../../src/server/slices/runs/types.ts):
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
| Review | Mention review followed by a bounded native Copilot review request on a clean verdict; actionable feedback shares the piece's fix budget | Local reviewer turns produce verdict files; implementer turns address findings | Reviewer container writes scoped `docs/plans/issue-<N>/reviews/piece-<id>-round-<r>.md`; factory re-verifies modified paths via GitHub compare API and validates verdict and checks |
| Model choice | Planner selection; GitHub controls mention execution. The merger selection is initial attribution, not a guarantee. | Planner, implementer, reviewer and merger models with supported reasoning efforts | Planner, implementer, reviewer and merger models with supported reasoning efforts |
| Execution boundary | GitHub's agent environment and repository configuration | File and shell tools on the host, **not a container sandbox**. Use trusted repositories. | Hardened container per session (`2 CPUs`, `3 GiB`) on the runner host; `/workspace` (rw) + `/loadout` (ro). Zero local `git` or repo code on the factory host; MCP secrets stay in the factory vault. |
| Factory customizations | No injected packages or owner loadouts | One [bundled role package](../../agents/) per turn, not the owner's saved skills, plugins or MCP servers | Pinned owner skills and [ADR 0016](../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) plugins (`/loadout/plugin`, hooks/LSPs stripped) plus remote HTTPS MCP tools (`<server>__<tool>`) via SDK MCP shim and [mcp-gateway](../../src/server/slices/mcp-gateway/); local stdio MCP returns `SANDBOX_UNAVAILABLE`. Built-in tools: `get_run_context`, `report_progress`, `report_finding`, `ask_owner`. |
| Visual evidence | Supported when enabled | Supported when enabled | Deferred in v1 (`visualEvidenceEnabled` forced `false`; session image has no browser layer) |
| Merge | Owner on GitHub or explicit confirmation in the portal | Same | Same |
| Source and sequence | [GitHub phases](../../src/server/slices/runs/runtimes/github-managed/) · [S5](diagrams/s5-github-managed-run.md) | [Local phases](../../src/server/slices/runs/runtimes/factory-managed/) · [S6](diagrams/s6-factory-managed-run.md) | [BYOC phases](../../src/server/slices/runs/runtimes/byoc/) · [S8](diagrams/s8-byoc-run.md) · [S9](diagrams/s9-mcp-tool-call.md) |

All three modes use a single branch and draft PR for the run in v1 (per-piece multi-PR
BYOC swarm remains deferred per the [ADR 0019](../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md)
2026-12-13 amendment). Review documents live beside the plan in
`docs/plans/issue-<number>/reviews/`. A run never silently changes runtimes.

### Instruction handoff

[POML](../adr/0035-author-run-instructions-in-poml.md) supplies the shared
task, constraints, verification, output and stop rules. The factory sends
Markdown for nine GitHub-managed passes, nine factory-managed passes and
eight BYOC passes (no visual-evidence repair). Native GitHub code review
is a separate request, not another prompt.

| Runtime | Publication and escalation |
| --- | --- |
| GitHub-managed | The agent pushes on the same PR. It reports blockers on the current task or PR. Only the initial assignment requests a new draft PR. |
| Factory-managed | The factory validates, commits and publishes. Local `submit_plan` and `submit_review` validate files, not owner approval. `ask_requester` ends a blocked attempt. |
| BYOC | The runner commits and pushes. Planners and reviewers inspect files without shell access and deliver documents, not submission calls. The [pinned tools](../../src/server/slices/runs/runtimes/byoc/context.ts) are filtered by runner policy. Without `ask_owner`, use the native `ask_user` channel. A textual blocker does not disable publication. |

Resolvers inspect both sides against the approved intent. If one behavior
would displace another, they explain each consequence and ask for the
smallest owner decision. No pass authorizes final integration.

GitHub-managed resolvers check ancestry before integrating the base. An
error is not permission to merge. When the bound head already contains
the base, the instructions permit one repair commit only for remaining
markers or a resolution regression established by both parents and a
failing check. If a skipped or previously resolved stage reopens, the
factory reads current evidence on the integrated head before requesting
repair. It checks the published result, not the agent's claim. It cannot
prevent an independent push.

Local and BYOC resolvers may work only on the prepared merge. No local
turn starts without matching `HEAD` and `MERGE_HEAD`; no BYOC lease is
offered for an already integrated base. Local `ask_requester` ends the
attempt without publication. An unanswered BYOC question at lease end
blocks advancement even when a commit was reported. **Recheck** cannot
accept that push or start another lease. The owner can correct the branch
and recheck a different head, or request another attempt with guidance
when the runner can still prepare a merge.

The BYOC resolver uses the implementer pin. If it contains the pre-POML
`factory-merger` that starts synchronization, the factory holds conflict
resolution before offering a lease. It never replaces the pinned bytes.
This uses the same **Pinned loadout unavailable** (`BYOC_LOADOUT_INVALID`)
hold as a missing or inconsistent pin or a missing context tool. Polling
cannot repair a pin: stop that run, check the defaults and start a new one.

## Admission and defaults

[Run capabilities](../../src/server/slices/runs/capabilities.ts) checks the connection, access,
Copilot account, installation permissions, push access, model choices and runtime-specific
preconditions. A saved available mode is preferred, then GitHub-managed if available,
then factory-managed, then BYOC. At start the server validates the **requested** mode
(and selected `runnerId` for BYOC), re-reads the issue and verifies the immutable
repository ID. An unavailable option is not a fallback authorization.

| Requirement | Factory-managed | GitHub-managed | BYOC |
|---|---|---|---|
| GitHub App installation | Contents and Pull requests: write; Issues, Actions, Checks and Commit statuses: read | Same, but Issues and Actions: **write** | Same as factory-managed |
| Additional check | Git 2.38 or newer on the factory host | Copilot assignable on the repository | Online paired runner with active Copilot grant (`runner_copilot_grants`), working container engine (`engineAvailable`), and valid default loadouts with no local stdio MCP tools |
| [Team runs policy](../../src/server/slices/settings/settings.ts) | `all` (default) or `factory_managed` | `all` (`MODE_DISABLED` otherwise) | `all` (`MODE_DISABLED` otherwise) |

BYOC precondition and refusal codes: `BYOC_NO_RUNNER`, `BYOC_RUNNER_NEEDS_COPILOT`,
`BYOC_RUNNER_OFFLINE`, `BYOC_ENGINE_UNAVAILABLE`, `BYOC_LOADOUT_INVALID`,
`BYOC_LOCAL_MCP_UNSUPPORTED`, `MODE_DISABLED` (when Team runs is not `all`), and
`SANDBOX_UNAVAILABLE` (returned by the gateway if a local stdio MCP server is invoked).

These are the run probe's checks, not a complete permission list for every GitHub
operation. For example, creating or editing issues requires Issues write access.
GitHub policy, entitlement and branch protection still apply.

## Limits and recovery

- [Run limits](../../src/server/slices/runs/types.ts): up to six pieces, three plan revisions,
  two automatic fixes per piece and three automatic conflict attempts within a
  30-minute conflict stage. Owner-guided conflict retries stay on the same run.
- The [shared review policy](../../src/server/slices/runs/review-policy.ts) pauses
  unresolved work for a piece decision at the limit or earlier when only
  demonstrably unrelated failures remain. Review attempts do not consume fixes.
  Each owner request grants one fix and one fresh review, never a new
  automatic budget. A verified unchanged fix skips publication and still
  gets one reassessment. Another blocker needs a fresh decision.
- [Local sessions](../../src/server/slices/runs/runtimes/factory-managed/sessions/supervisor.ts): one active
  turn per run, two per instance by default ([configurable from 1 to 8](../../src/shared/slices/settings/schemas.ts)).
  The default turn timeout is 30 minutes. Further turns queue.
- [BYOC sessions](../../src/server/slices/runners/scheduler.ts): one bound runner per run; sessions
  start oldest-ready-first up to runner capacity `min(cores / 2, (RAM - 4 GiB) / 3 GiB, disk / 10 GiB)`
  (at least 1) and `account_session_limit` (default 3). Copilot grants refresh single-flight
  when under 70 minutes remain (`token.rotated`). `ask_owner` questions support up to 64
  choices (`POST /api/runs/:id/questions/:questionId/answer`) and wait up to 10 minutes.
  Missing heartbeats mark a runner offline after 3 minutes and lapse leases; after a
  30-minute lapse window the run moves to `needs_recovery` (`RUNNER_LOST`). Cross-restart
  live session parking is deferred (`parkedSessions: 0`).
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
- **Stop** ends factory work, revokes active BYOC leases and rotates the runner's Copilot
  token; it does not delete the branch or PR. A run with an uncertain write may need
  **Recheck**. A mirrored run must be taken over before local actions are offered.

## Other uses of Copilot

| Use | What runs |
|---|---|
| Generate or enhance a work item | Tool-less local SDK turn. The server, not the agent, can fetch repository documentation. No workspace or PR. |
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

When a **BYOC** run starts, [run-store.ts](../../src/server/slices/loadouts/run-store.ts)
pins the resolved skills, plugins and remote HTTPS MCP tool definitions into
`run_loadouts`, `run_loadout_items` and `run_loadout_blobs`. The runner verifies SHA-256
hashes and materializes one read-only `/loadout/plugin` (`skills/`, `agents/`, `rules/`;
hooks and LSPs stripped) while its SDK MCP shim forwards remote HTTPS tool calls through
the Factory MCP Gateway. Local stdio MCP servers fail preview with `LOCAL_MCP_UNSUPPORTED`
(`BYOC_LOCAL_MCP_UNSUPPORTED` on run options) and return `SANDBOX_UNAVAILABLE` at gateway
runtime until the [ADR 0023](../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
OS-sandbox proof passes. GitHub-managed and factory-managed runs never receive owner
customizations.

The [plugin preview](../../src/server/slices/plugins/format.ts) lists paths,
excluded files and tool names for the latest saved version so the owner can inspect what
BYOC sessions will mount under `/loadout/plugin`.
