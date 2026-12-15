# Runtime capability matrix

**Which runtime can I start?** The [run options endpoint](../../src/server/http/routes.ts)
offers two modes for an open GitHub.com issue. [ADR 0010](../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md)
defines a third, BYOC. Its runner can be installed and paired, but it is not an
issue-run option in [the current contract](../../src/server/runs/types.ts).

## Issue runs

| | GitHub-managed | Factory-managed |
|---|---|---|
| Wire value | `github_managed` | `factory_managed` |
| Execution | GitHub's Copilot cloud agent | Local Copilot SDK sessions on the factory host |
| Planning | Assign Copilot, inspect its draft PR and plan commit | Prepare a Git workspace, run the planner, validate and push the plan, open a draft PR |
| Implementation | `@copilot` passes on the same PR | Sequential local turns in dependency order; the factory validates changes, commits and pushes |
| Review | Mention review followed by a bounded native Copilot review request on a clean head; actionable findings return to a fix pass | Local reviewer turns produce verdict files; implementer turns address findings |
| Model choice | Planner selection; GitHub controls mention execution. The merger selection is initial attribution, not a guarantee. | Planner, implementer, reviewer and merger models with supported reasoning efforts |
| Execution boundary | GitHub's agent environment and repository configuration | File and shell tools on the host, **not a container sandbox**. Use trusted repositories. |
| Factory customizations | No injected packages or owner loadouts | One [bundled role package](../../agents/) per turn, not the owner's saved skills, plugins or MCP servers |
| Merge | Owner on GitHub or explicit confirmation in the portal | Same |
| Source and sequence | [GitHub phases](../../src/server/runs/github-managed/) · [S5](diagrams/s5-github-managed-run.md) | [Local phases](../../src/server/runs/factory-managed/) · [S6](diagrams/s6-factory-managed-run.md) |

Both use a single branch and draft PR for the run. Review documents live beside the
plan in `docs/plans/issue-<number>/reviews/`. A run never silently changes runtimes.

## Admission and defaults

[Run capabilities](../../src/server/runs/capabilities.ts) checks the connection, access,
Copilot account, installation permissions, push access and model choices. A saved
available mode is preferred, then GitHub-managed if available, then factory-managed.
At start the server validates the **requested** mode, re-reads the issue and verifies
the immutable repository ID. An unavailable option is not a fallback authorization.

| Requirement | Factory-managed | GitHub-managed |
|---|---|---|
| GitHub App installation | Contents and Pull requests: write; Issues, Actions, Checks and Commit statuses: read | Same, but Issues and Actions: **write** |
| Additional check | Git 2.38 or newer on the factory host | Copilot assignable on the repository |
| [Team runs policy](../../src/server/management/settings.ts) | `all` (default) or `factory_managed` | `all` |

These are the run probe's checks, not a complete permission list for every GitHub
operation. For example, creating or editing issues requires Issues write access.
GitHub policy, entitlement and branch protection still apply.

## Limits and recovery

- [Run limits](../../src/server/runs/types.ts): up to six pieces, three plan revisions,
  two review fix rounds and three automatic conflict attempts within a 30-minute
  conflict stage. Owner-guided conflict retries stay on the same run.
- [Local sessions](../../src/server/runs/factory-managed/local-sessions.ts): one active
  turn per run, two per instance by default ([configurable from 1 to 8](../../src/shared/api/management-schemas.ts)).
  The default turn timeout is 30 minutes. Further turns queue.
- [Workspace errors](../../src/server/runs/engine.ts): the third consecutive classified
  local failure holds the run with `WORKSPACE_ERROR`. Resolve the local problem, then
  retry planning or recheck as offered. Remote failures follow a separate retry path.
- With visual evidence enabled, frontend drafts can contain capture placeholders.
  The run checks for actual before/after images at completion. A missing or invalid
  result can require remediation rather than allowing a merge.
- **Stop** ends factory work; it does not delete the branch or PR. A run with an
  uncertain write may need **Recheck**. A mirrored run must be taken over before
  local actions are offered.

## Other uses of Copilot

| Use | What runs |
|---|---|
| Generate or enhance a work item | Tool-less local SDK turn. The server, not the agent, can fetch repository documentation. No workspace or PR. |
| Generate a skill or agent | Local proposal for the owner to review and save through the relevant store. |
| [Scheduled jobs](../../src/server/jobs/scheduler.ts) | `factory_managed` for `report_only` or `draft_issues`; `github_managed` for `draft_pr`. `byoc` is not dispatched. |
| [BYOC](../../src/server/byoc/module.ts) | Runner pairing, status, Copilot authorization and worker metadata. The [Rust workspace](../../src-byoc/) also contains session components and proofs. |

## What a loadout preview means

**Settings** resolves [saved role defaults](../../src/server/capabilities/loadouts.ts)
to skill versions, tool definitions and secret status. It warns above
[25 tools per role](../../src/shared/loadout-limits.ts), including required tools.
This is advice, not the [200-entry API limit](../../src/shared/api/capability-schemas.ts).
Listing tools contacts the configured HTTPS server; saving a local command does not run it.

The [plugin preview](../../src/server/capabilities/plugin-format.ts) lists paths,
excluded files and tool names for the latest saved version. `byoc` and `factory-managed`
are manifest targets, not evidence that either runtime loads the plugin.

The proposed [BYOC dispatch](../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md),
[loadout delivery](../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md)
and [MCP gateway](../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md)
describe future integration, not additional checkboxes in Configure run.
