# Runtime capability matrix

**Which runtime can I start?** [Run options](../../src/server/slices/runs/routes.ts)
(`GET /api/connections/:id/run-options`) report availability for a connection.
The [shared contract](../../src/shared/slices/runs/constants.ts) defines two modes:
GitHub-managed (`github_managed`) and factory-managed (`factory_managed`),
as defined by [ADR 0037](../adr/0037-two-execution-runtimes.md).

[Classic Git](../operations.md#classic-git) issues offer **factory-managed only**.
The local connector substitutes an owner-authorized repository on the factory
host for GitHub App access. The Copilot account, Git version and Team runs
policy still apply. Each run uses a private clone. The factory publishes a
local PR record, not a GitHub PR, and reports no hosted checks. A portal merge
requires the reviewed base, final head and ownership epoch, and neither the target
nor the artifact branch may be checked out in any worktree. Manual merges require
exact ancestry.
Local repositories do not dispatch scheduled jobs.

## Issue runs

| | GitHub-managed | Factory-managed |
|---|---|---|
| Wire value | `github_managed` | `factory_managed` |
| Execution | GitHub's Copilot cloud agent | Local Copilot SDK sessions on the factory host |
| GitHub.com planning source | Refresh the local copy, assign by branch and observe the PR base tip separately. No cloud SHA pin. | Seed an independent workspace and fetch from GitHub, or clone directly. Record the checkout SHA. |
| Planning | Assign Copilot, inspect its draft PR and plan commit | Prepare a Git workspace, run the planner, validate and push the plan, open a draft PR |
| Implementation | `@copilot` passes on the same PR | Sequential local turns in dependency order; the factory validates changes, commits and pushes |
| Review | Mention review followed by a bounded native Copilot review request on a clean head; actionable findings return to a fix pass | Local reviewer turns produce verdict files; implementer turns address findings |
| Model choice | Planner selection; GitHub controls mention execution. The merger selection is initial attribution, not a guarantee. | Planner, implementer, reviewer and merger models with supported reasoning efforts |
| Execution boundary | GitHub's agent environment and repository configuration | File and shell tools on the host, **not a container sandbox**. Use trusted repositories. |
| Factory customizations | No injected packages | One [bundled role package](../../agents/) per turn, not the owner's saved agents, skills, plugins or MCP servers |
| Visual evidence | Supported when enabled | Supported when enabled |
| Merge | Owner on GitHub or explicit confirmation in the portal | Same |
| Source and sequence | [GitHub phases](../../src/server/slices/runs/runtimes/github-managed/) · [S5](diagrams/s5-github-managed-run.md) | [Local phases](../../src/server/slices/runs/runtimes/factory-managed/) · [S6](diagrams/s6-factory-managed-run.md) |

Both modes use a single branch and draft PR for the run.
For GitHub.com, both modes refresh the [local copy](../operations.md#local-github-copy)
before initial planning, separately from the 15-minute background check.
Only a transient failure permits a [verified stale source](run-engine.md#planning-source)
of any age. Access, ownership and live checks still apply. Classic Git
continues to use the connected local target without fetching its upstream.
Review documents live beside the plan in
`docs/plans/issue-<number>/reviews/`. A run never silently changes runtimes.

## Admission and defaults

[Run capabilities](../../src/server/slices/runs/capabilities.ts) checks the connection, access,
Copilot account, installation permissions, push access, model choices and runtime-specific
preconditions. A saved available mode is preferred, then GitHub-managed if available,
then factory-managed. With neither available, the picker leaves both unselected.
At start the server rechecks the **requested** mode without reusing a cached
offer or, for factory-managed execution, a cached Git version check. It
re-reads the issue and verifies push access and the immutable repository ID.
On a capability refusal the server discards the offer and returns the reason
in the `workMode` problem field. A failed GitHub lookup leaves assignment
unverified, not confirmed unavailable. It does not disqualify local execution.
**Retry loading options** and **Reload options** use `GET` with `refresh=1`
to bypass both the offer and host Git caches. Ordinary reads retain their
60-second cache. An expired access check instead offers **Check repository
access** before reloading. None of these actions starts a run. After a
refusal or access recovery the owner must select a runtime again.
If an Issues refresh fails, retained rows cannot start runs or bypass that choice.
This also applies to a delayed **Create work item and start agentic run** response.
Choosing a run from the newly visible row cancels the older launch intent,
even if the newer choice never reaches the server.
Reloading options in **Custom agentic run** does not restore a default
while that choice is pending. A withdrawn model is identified
in the corresponding role's `model` field. If Team runs are off, a published
issue may omit `run`. The portal can still explain the refusal and check
options, but a repository-level offer alone cannot authorize that issue.
Both default and custom launches after publication require `run: null` on
the issue. Enabling Team runs while the publication response is in flight
does not start work. Sync the issue and make a fresh choice.

A start receipt may already exist when a server error arrives. For example,
Classic Git can return `409 LOCAL_GIT_CHECKED_OUT` while publishing a
checkpoint after admission. `X-Effect-State: uncertain` distinguishes this
from a refusal. **Retry start** (**Retry starting run** after publishing a work
item) uses the original inputs and request ID, not new defaults. A CSRF failure before receipt lookup cannot settle an earlier
request. Issues keeps the attempt while its row is collapsed and while a
refresh still reports the connection as checked. It drops an unconfirmed
start or a refusal when access is **unchecked** or lost, or when the
connection changes. The server may already have accepted a dropped start.
Restore access, sync and look for its run before starting another; an issue
with an active run refuses a second one. A refusal requires a new runtime
choice; checking access never selects a replacement. If **Reload options**
loses access verification, Issues remembers that requirement after the panel
closes, while the connection stays checked. A missing `run` does not hide
the **Open settings** link for a Team runs refusal.

The portal sends `expectedConnectionGeneration` on starts and retries when
the connection lists a generation. Admission checks it before reading the
target and checks the binding, current grant and Team runs policy again
after the final provider reads. A denied or expired grant blocks a new
start even if the connection generation is unchanged. The server returns
`ACCESS_DENIED` or `ACCESS_UNVERIFIED` respectively, without creating a run
or a receipt.
Identical starts that overlap share one admission result. Once committed,
the receipt answers the original request. Different inputs or another target
with the same ID return `REQUEST_ID_REUSED` in either case. If the queue and
portal disagree after a reconnect, refresh connections before starting new
work. The old command cannot cross that boundary.

A mirrored run keeps its original runtime across [Sync and takeover](diagrams/s14-run-takeover.md).
Every session must use the run's runtime. A higher snapshot version or
ownership epoch cannot authorize a change.

| Requirement | Factory-managed | GitHub-managed |
|---|---|---|
| GitHub App installation | Contents and Pull requests: write; Issues, Actions, Checks and Commit statuses: read | Same, but Issues and Actions: **write** |
| Additional check | Git 2.38 or newer on the factory host | Copilot assignable on the repository |
| [Team runs policy](../../src/server/slices/settings/settings.ts) | `all` (default) or `factory_managed` | `all` (`factory_managed` returns `MODE_DISABLED`) |

`off` returns `RUNS_DISABLED` for both modes. A factory-only policy disables GitHub-managed execution.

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
- [Workspace errors](../../src/server/slices/runs/engine/reconcile.ts): the third consecutive classified
  local failure holds the run with `WORKSPACE_ERROR`. An unsafe plan directory, or a kept workspace
  whose Git origin no longer matches the connection, holds it at once.
  Resolve the local problem, then
  retry planning or recheck as offered. Remote failures follow a separate retry path.
- With visual evidence enabled on GitHub-managed or factory-managed runs, frontend drafts
  can contain capture placeholders. The run checks for actual before/after images at
  completion. A missing or invalid result can require remediation rather than allowing a
  merge.
- **Stop** ends factory work. It does not delete the branch or PR. A run with an uncertain write may need
  **Recheck**. A mirrored run must be taken over before local actions are offered.

## Other uses of Copilot

| Use | What runs |
|---|---|
| Generate or enhance a work item | Tool-less local SDK turn. The server, not the agent, can fetch repository documentation. No workspace or PR. |
| [Brainstorm a work item](../operations.md#brainstorm-a-work-item) | 2 to 20 tool-free peer sessions on up to three dedicated processes, one turn per process at a time. Private board, no checkout or run. Approval publishes the reviewed version. |
| Generate a skill or agent | Local proposal for the owner to review and save through the relevant store. |
| [Scheduled jobs](../../src/server/slices/jobs/scheduler/scheduler.ts) | `factory_managed` for `report_only` or `draft_issues`; `github_managed` for `draft_pr`. |
