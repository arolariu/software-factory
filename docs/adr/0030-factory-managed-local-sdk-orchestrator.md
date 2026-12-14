---
status: proposed
date: 2026-12-10
supersedes: ["0013"]
superseded_by: []
amends: ["0010", "0004"]
amended_by: []
---

# Factory-managed runs use a multi-phase local Copilot SDK orchestrator with workspace shell tools

A factory-managed run executes the full Software Factory run lifecycle on the factory host through local `@github/copilot-sdk` sessions operating in a per-run Git workspace: `planning` → `awaiting_approval` → `working` (sequential piece implementation, local review, and up to two fix rounds per piece) → `resolving_conflicts` → `ready_for_review` → owner merge, all on one branch (`factory/issue-<N>-<8-char-runId>`) and one draft pull request. Factory-managed uses zero `@copilot` mentions, zero Copilot issue assignments, zero GitHub Agent Tasks API calls, and zero GitHub Copilot Code Review API calls. Sessions receive file and workspace shell tools for 1:1 build, lint, and test parity with GitHub-managed under an explicit single-owner host trust boundary, while the factory owns all remote git credentials, commits, pushes, pull-request writes, and visual-evidence uploads through platform-neutral `GitWorkspacePort`, `PullRequestHostPort`, and `LocalSessionSupervisor` seams.

## Context

- [ADR 0010](0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) (accepted) defines three runtimes behind one run contract (`github-managed`, `factory-managed`, `byoc`), keeps customizations (skills, plugins, MCP tools) BYOC-only (rule 8), forbids automatic runtime fallback (rule 6), and originally scoped factory-managed to single-session small tasks with file tools only and no plan or review phase.
- [ADR 0013](0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) (proposed) detailed that single-session, file-tools-only design. In practice, the legacy `factory_managed` code path (`src/server/runs/phases/*`, `src/server/runs/work-modes.ts`, `src/server/runs/copilot/sessions.ts`) was written around Copilot cloud sessions—which `@github/copilot-sdk` 1.0.34 refuses to create from the factory host—leaving `factory_managed` hardcoded unavailable.
- Meanwhile, `github_managed` evolved into a full single-draft-PR workflow (`src/server/runs/github-managed/*`) with `plan-v2` planning and owner approval, sequential piece implementation, `verdict-v2` review and fix rounds, pre-merge conflict resolution (issue #76), visual-evidence enforcement (issue #77), durable cost checkpoints (issue #98), and owner-initiated in-portal merge ([ADR 0026](0026-owner-initiated-in-portal-pull-request-merge.md)).
- Relying exclusively on GitHub's cloud coding agent couples run orchestration to GitHub-only agent APIs and excludes repositories where Copilot cloud agent is unavailable, as well as future local Git, Azure DevOps, and GitLab repositories.
- On 10 December 2026 the owner approved the [Factory-managed local SDK orchestrator parity design](../superpowers/specs/2026-12-10-factory-managed-runtime-parity-design.md), selecting full multi-phase local SDK orchestration with workspace shell tools behind platform-neutral workspace and pull-request ports, shipping GitHub repositories first.

## Decision

### Lifecycle parity and zero cloud-agent coupling

1. A factory-managed run MUST execute the same single-branch, single-draft-PR state machine as GitHub-managed: `planning` → `awaiting_approval` → `working` (sequential piece implementation in dependency order, local review, and up to 2 fix rounds per piece) → `resolving_conflicts` → `ready_for_review` → owner merge (`completed`).
2. Each run MUST use one branch named `factory/issue-<N>-<8-char-runId>` and one draft pull request. The factory MUST NOT force-push or rewrite remote branch history, and MUST NOT merge automatically ([ADR 0026](0026-owner-initiated-in-portal-pull-request-merge.md)).
3. Factory-managed runs MUST make zero `@copilot` mentions, zero Copilot issue assignments or unassignments, zero GitHub Agent Tasks API calls, and zero GitHub Copilot Code Review API calls across every lifecycle operation, including `reauthorized()`, `stop()`, and `hydrateCosts()`.
4. Factory-managed runs MUST allow distinct owner-chosen models and supported `reasoningEffort` values for `planner`, `implementer`, `reviewer`, and `merger` roles, honored directly by each local SDK session.
5. Factory-managed sessions MUST NOT receive skills, plugins, or MCP servers from the factory ([ADR 0010](0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) rule 8). Repository instruction files (`.github/copilot-instructions.md`, `AGENTS.md`) apply; repository MCP servers, hooks, and custom agents MUST be disabled (`customAgentsLocalOnly: true`, `mcpServers: {}`, `mode: 'empty'`).

### Platform-neutral seams

6. The factory-managed orchestrator (`src/server/runs/factory-managed/`) MUST depend only on three narrow ports so local Git, Azure DevOps, and GitLab adapters can plug in without rewriting phase orchestration:
   - **`GitWorkspacePort`** (`workspace.ts`, `git-exec.ts`): per-run local workspace lifecycle (`ensureWorkspace`, `resetToHead`, `validateChanges`, `diffFiles`, `readFile`, `commitAll`, `push`, `syncBaseAndTestMerge`, `startConflictMerge`, `scanConflictMarkers`, `cleanup`).
   - **`PullRequestHostPort`** (`host-port.ts`): issue reads, branch heads, draft PR creation (`createPull`), PR body updates (`updatePull`), head lookup (`findPullByHead`), pull/check/status/workflow reads, `approveWorkflowRun`, `markReadyForReview`, and `mergePull`—excluding all Copilot cloud-agent methods.
   - **`LocalSessionSupervisor`** (`local-sessions.ts`): asynchronous in-process `@github/copilot-sdk` turn execution, FIFO concurrency scheduling, live activity streaming, SDK usage/cost capture, timeouts, and abort handling off the run-engine tick loop.
7. Phase 1 implements `PullRequestHostPort` for GitHub repositories. Future non-GitHub connectors implement the same `GitWorkspacePort` and `PullRequestHostPort` contracts.

### Workspace shell tools, permission guard, and trust boundary

8. Local SDK sessions MUST receive file and workspace shell tools so agents can run repository builds, linters, and test suites locally for 1:1 parity with GitHub-managed.
9. Every local SDK session MUST run with:
   - **Hard workspace containment** on file `read`/`write` permission requests (paths must resolve inside `<data>/workspaces/<run-id>/`, refusing symlink escapes, `.git/**` on read and write, and `.github/workflows/**` on write) using `@github/copilot-sdk@1.0.34`'s native permission decisions (`{ kind: 'approve-once' }` for allowed workspace operations, `{ kind: 'reject', feedback }` for policy denials, and `{ kind: 'no-result' }` when `managedApprovalRequired === true`);
   - **Unconditional denial** of `mcp` and `url` permission requests (`{ kind: 'reject', feedback }`);
   - **Best-effort shell command filtering** blocking explicit `git push`, `git remote`, credential helpers, `GIT_ASKPASS`, and direct `.git/` or `.github/workflows/` mutations;
   - **Stripped child environment** containing only non-secret OS toolchain variables (`PATH`, `PATHEXT`, `ComSpec`, `SystemRoot`, `SystemDrive`, `windir`, `OS`, `ProgramFiles`, `ProgramFiles(x86)`, `CommonProgramFiles`, `ProgramData`, `TEMP`, `TMP`), non-interactive headless defaults (`GIT_PAGER=cat`, `PAGER=cat`, `GIT_TERMINAL_PROMPT=0`, `CI=1`, `NO_COLOR=1`), plus an ephemeral `HOME` directory—never `FACTORY_*`, vault keys, OAuth tokens, or git credentials;
   - **Per-command in-memory git credentials and hook suppression** supplied strictly by the factory's `git-exec.ts` via isolated environment variables (`GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=http.extraHeader`, `GIT_CONFIG_VALUE_0=Authorization: Basic …`, `GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null` or `NUL`) and per-command overrides (`-c core.hooksPath=/dev/null` on POSIX or `NUL` on Windows, `-c submodule.recurse=false`), never written to disk or process arguments, with auth headers redacted from errors, so session-planted hooks cannot execute;
   - **Authoritative post-turn diff validation** (`validateChanges`) before any commit or push, refusing `.git/**`, `.github/workflows/**`, symlink/workspace escapes, and empty diffs, and rejecting reviewer passes that modify non-review code files.
10. Phase 1 does not wrap workspace shell commands in an OS-level kernel sandbox. Allowed build and test commands execute as the factory OS user on the single-owner host. This is an **explicit accepted risk** ([threat model](../architecture/threat-model.md) AR7): the owner runs trusted repository toolchains on the factory host, while BYOC session containers ([ADR 0007](0007-byoc-sessions-run-in-containers-on-a-rust-runner.md)) remain the isolation tier for untrusted repositories.
11. Every untrusted platform input (issue bodies, owner comments, PR checks, custom instructions) MUST enter prompts fenced through `InstructionBlueprint`, and every platform text write MUST pass the neutralizer ([ADR 0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)).

### Visual evidence publication

12. When visual evidence is enabled, local `implement_piece` and `fix_visual_evidence` sessions MUST stage before/after images and a schema-checked `manifest.json` under `.software-factory/visual-evidence/`.
13. Before committing, the factory MUST validate staged images via `sharp` (`attachment-image-validation.ts`), upload them to the owner-scoped orphan artifact branch (`software-factory-artifacts-<owner-alias>`) via `ArtifactStore` to obtain commit-pinned token-free raw URLs, delete `.software-factory/visual-evidence/` so binary screenshots never enter the PR branch, and update `pull.body`'s `## Before and after` section through an idempotent `update_pull_body` ledger effect. If the artifact branch is unavailable or drifted, the factory discards the staging directory and holds `VISUAL_EVIDENCE_INVALID` for owner recovery.

### Persistence, limits, and recovery

14. `runs` owns two new `STRICT` tables, an extended `run_effects` constraint, and `runs.merger_effort` added in forward-only migration `20261211130000-runs-factory-managed-local.sql` (version 36, [ADR 0021](0021-each-module-owns-its-tables-and-migrations-are-timestamped.md)):
    - `run_workspaces`: per-run branch name, relative workspace path under `<data>/workspaces/`, `base_sha`, `head_sha`, `pushed_sha`, `state` (`provisioning`, `ready`, `busy`, `retained`, `cleaned`), and `retain_until`.
    - `run_local_turns`: per-session pass tracking (`session_row_id` PK, `run_id`, `pass_kind`, `base_sha`, `result_sha`, `status` in `queued`/`running`/`completed`/`failed`/`aborted`/`timed_out`, `error_code`, `error_note`, `started_at`, `ended_at`, `heartbeat_at`), with partial index `run_local_turns_active` on `(run_id) WHERE status IN ('queued', 'running')`.
    - `run_effects.kind` gains `'push_branch'`, `'create_pull'`, and `'update_pull_body'`, each reserved before the external write and reconciled deterministically after uncertain outcomes ([ADR 0018](0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md)).
    - `runs.merger_effort`: nullable `TEXT` (1–32 characters) persisting the owner-chosen reasoning effort for the `merger` role.
15. `LocalSessionSupervisor` MUST enforce a concurrency cap of **2** concurrent local SDK sessions per instance (default, tunable) and **at most 1** active session per run, queueing additional turns FIFO without blocking the engine tick loop.
16. Each local SDK pass MUST time out after **30 minutes** (`1_800_000` ms, default, tunable). On timeout, the supervisor aborts the session, marks the turn `timed_out`, and exposes a retryable blocked state.
17. Workspaces MUST be cleaned immediately when a run reaches a terminal state (`completed`, `rejected`, `stopped`), and retained for **24 hours** when a run enters `failed` or `needs_attention` for owner diagnosis, after which the factory sweeps expired workspaces automatically.
18. On server startup, any `run_local_turns` row still `queued` or `running` has no live handle in memory and MUST be marked `failed` (`LOCAL_SESSION_INTERRUPTED`) with its run/piece placed in a retryable blocked state; any turn already `completed` with a committed `result_sha` resumes pushing or opening its PR through the effect ledger without re-running the LLM.
19. Local sessions stream category-only tool activity (`Edited files`, `Ran a command`, `Searched`, `Used a tool`—never prompts, transcripts, stdout, or tokens) into `run_activity` and capture `sdk` usage via `session.rpc.usage.getMetrics()` into `run_sessions` and `run_cost_checkpoints` before disconnecting.
20. Hardening, local telemetry, and live session console (migration `20261212120000-runs-local-session-telemetry.sql`, version 37):
    - `run_local_turns` records structured failure classification (`failure_category` in `auth`, `startup`, `permission_denied`, `tool_error`, `stalled`, `timeout`, `process_exit`, `validation`, `interrupted`, `unknown`), redacted `error_detail`, process `exit_code`/`exit_signal`, `retry_count`, `tool_call_count`, `failed_tool_count`, `prompt_summary`, `last_output_excerpt`, and `status_history_json`.
    - `run_local_session_events` stores append-only, secret-redacted local session console events (`status`, `prompt`, `assistant_message`, `tool_start`, `tool_result`, `permission`, `retry`, `usage`, `error`, `truncated`) capped at 500 high-volume events per turn and 16,384 bytes serialized JSON per row (4,000 characters inline detail). Neither `run_local_session_events` nor `run_local_turns.error_detail`/`last_output_excerpt` is ever synced to `software-factory-artifacts-*` or logged to server stdout ([ADR 0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)). Amending [ADR 0004](0004-storage-embedded-sqlite-and-a-separate-vault.md), `run_local_session_events` rows are automatically purged **30 days** after their run reaches a terminal state (`completed`, `rejected`, `stopped`, `failed`).
    - `LocalSessionSupervisor` enforces a 5-minute activity stall watchdog (`stallTimeoutMs = 300_000`), separates guard-rejected calls from runtime tool errors (tripping `tool_error` after 5 consecutive runtime failures or 1 native permission-orchestrator error, and `permission_denied` after 5 consecutive guard denials), and performs up to 2 bounded transient retries (`[5s, 15s]` cancellable backoff) on the same `run_sessions` row, running `prepareRetry` workspace resets only on clean-start passes (omitting `prepareRetry` for `planner_fix` and `resolve_conflicts`).
    - The portal reads local session telemetry via additive `runDetail.sessions[].local` and streams near-real-time console output via `GET /api/runs/:id/console` and SSE `GET /api/runs/:id/console/stream` (`Last-Event-ID` resume, 15s keepalives, clean shutdown draining via `ConsoleEventBus`).
21. Unified run activity ledger and tiered retention (migration `20261213220000-runs-unified-activity-events.sql`, version 41, superseding rule 20's `run_local_session_events` writes and `/api/runs/:id/console*` endpoints):
    - `run_activity_events` stores append-only, secret-redacted 5-tier activity events (`1 = error`, `2 = warn`, `3 = info`, `4 = debug`, `5 = trace`) across `factory_managed`, `byoc`, `github_managed`, and `engine` sources, with `event_id` pairing, `parent_event_id` sub-agent/tool correlation, `source_version` deduplication, per-event 16,384-byte `payload_json` cap, and per-turn tier caps (`info`: 2,000; `debug`: 2,000; `trace`: 1,000; `error`/`warn` uncapped). `run_activity_events` is local-only and MUST NEVER be exported to `software-factory-artifacts-*` (`run_activity` remains the compact cross-device summary) or logged to server stdout ([ADR 0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)).
    - **Tiered 30-day retention** (amending [ADR 0004](0004-storage-embedded-sqlite-and-a-separate-vault.md) and reconciling [ADR 0020](0020-events-are-persisted-first-and-pushed-on-one-stream.md)): **30 days** after a run reaches a terminal state (`completed`, `rejected`, `stopped`, `failed`), the periodic retention job prunes `debug` (4) and `trace` (5) rows from `run_activity_events` (along with any deprecated `run_local_session_events` rows), while retaining `error` (1), `warn` (2), and `info` (3) rows for the lifetime of the run.
    - `runs.activity_finalized_at` durably marks when all post-terminal observations for a run have drained. The portal consumes unified activity via `GET /api/runs/:id/activity` and SSE `GET /api/runs/:id/activity/stream` (`Last-Event-ID` resume, 15s keepalives, `ActivityEventBus`, REST polling fallback) inside the merged **Activity** tab (retiring the separate **Console** tab and `/console*` routes).
22. Precondition probing in `capabilities.ts` MUST require repository push access (`canPush`), `contents: write`, `pull_requests: write`, `issues: read`, `actions: read`, `checks: read`, `statuses: read`, a valid Copilot account/entitlement, and local `git` >= 2.38 (`GIT_UNAVAILABLE` otherwise; Debian Bookworm's `git` 2.39.x is installed in `Containerfile`). It MUST NOT require `copilotAssignable()`, `issues: write`, or `actions: write`.

## Considered options

- **Keep ADR 0013's single-session, file-tools-only design.** Rejected: without planning, review, conflict resolution, or local builds/tests, factory-managed cannot reach parity with GitHub-managed and cannot serve as a platform-independent coding-agent orchestrator.
- **Refactor `github-managed/` around a generic `PassExecutor` shared by `@copilot` comments and local SDK sessions.** Rejected: `github-managed/` is coupled to PR comment collision guards, Agent Tasks discovery windows, and GitHub Copilot Code Review API remediation; forcing local SDK execution through those seams creates leaky abstractions and risks regressions in existing GitHub-managed runs.
- **Reuse the dormant multi-PR / sub-issue path (`src/server/runs/phases/*` and `work-modes.ts`).** Rejected: it relied on rejected Copilot cloud sessions, diverged from the single-draft-PR workflow, lacked conflict resolution and visual-evidence recovery, and depended on GitHub-only sub-issue GraphQL APIs.
- **Require an OS-level kernel sandbox before shipping workspace shell tools.** Rejected for Phase 1: cross-platform kernel sandboxing for arbitrary developer toolchains (Node, Rust, Python, Git) across Windows, macOS, and Linux containers is deferred; BYOC session containers already provide the container-isolation tier for untrusted repositories.
- **Dedicated `src/server/runs/factory-managed/` local SDK orchestrator sharing contracts, blueprints, policies, store, effect ledger, and portal UI.** Chosen.

## Consequences

- **Good:** Factory-managed achieves 1:1 phase parity with GitHub-managed (`planning`, `awaiting_approval`, sequential `working` with local review and fix rounds, visual evidence, `resolving_conflicts`, `ready_for_review`, owner merge) with zero GitHub cloud-agent API dependencies.
- **Good:** Runs work on GitHub repositories even where Copilot cloud agent is unavailable (`copilotAssignable() === false`), honor distinct per-role models directly in local SDK sessions, and record live SDK cost checkpoints.
- **Good:** Isolating workspace and hosting calls behind `GitWorkspacePort` and `PullRequestHostPort` lets local Git, Azure DevOps, and GitLab adapters plug into the exact same phase orchestrator later.
- **Good:** Dead cloud-session code (`src/server/runs/phases/*`, `work-modes.ts`, `copilot/sessions.ts`, `turns.ts`) is retired.
- **Cost:** The factory host runs local builds/tests and stores temporary clones under `<data>/workspaces/<run-id>/`, and the container image adds Debian Bookworm's `git` package.
- **Cost (accepted risk AR7):** Workspace shell tools run as the factory OS user without an OS kernel sandbox in Phase 1; untrusted repositories should use BYOC session containers.
- **Follow-ups:** Update [ADR 0010](0010-agent-work-runs-on-three-runtimes-behind-one-contract.md), [ADR 0013](0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md), [ADR index](README.md), [runtime capability matrix](../architecture/runtime-capability-matrix.md), [threat model](../architecture/threat-model.md) (AR7), [data model](../architecture/data-model.md), and diagrams [L2](../architecture/diagrams/l2-issue-to-pr-factory-managed.md) and [S6](../architecture/diagrams/s6-factory-managed-run.md) in the same PR; plug local Git, Azure DevOps, and GitLab connectors into `GitWorkspacePort` and `PullRequestHostPort` in follow-up work.

## Diagrams

- [L2 · Issue to PR, factory-managed](../architecture/diagrams/l2-issue-to-pr-factory-managed.md) · [S6 · Factory-managed run](../architecture/diagrams/s6-factory-managed-run.md)

## Amendments

- 2026-12-10: Proposed alongside the Factory-managed local Copilot SDK orchestrator implementation.
- 2026-12-12: Updated for Factory-managed hardening and live session console (SDK `approve-once`/`reject` permission contract, canonical workspace path prompts + pre-created plan directory, migration v37 `run_local_turns` telemetry + local-only `run_local_session_events`, stall watchdog, circuit breakers, bounded transient retries, and SSE console streaming).
- 2026-12-13: Amended for unified run activity (migration v41 `run_activity_events` and `runs.activity_finalized_at`, 5-tier severity model across all runtimes, tiered 30-day retention pruning `debug`/`trace` while retaining `error`/`warn`/`info` for run lifetime, unified `/api/runs/:id/activity*` endpoints, and merging Console into the Activity tab).

## References

- [Unified run activity & full Copilot SDK event propagation design](../superpowers/specs/2026-12-13-unified-run-activity-design.md)
- [Factory-managed local Copilot SDK orchestrator parity design](../superpowers/specs/2026-12-10-factory-managed-runtime-parity-design.md)
- [Runtime capability matrix](../architecture/runtime-capability-matrix.md) · [Threat model](../architecture/threat-model.md) · [Data model](../architecture/data-model.md) · [Glossary](../../GLOSSARY.md)
- [ADR 0010](0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) · [ADR 0013](0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) · [ADR 0018](0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) · [ADR 0021](0021-each-module-owns-its-tables-and-migrations-are-timestamped.md) · [ADR 0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) · [ADR 0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) · [ADR 0024](0024-the-factory-pins-sdk-runtime-and-protocol-versions.md) · [ADR 0026](0026-owner-initiated-in-portal-pull-request-merge.md)
- [Artifact branch storage design](../superpowers/specs/2026-12-09-artifact-branch-storage-design.md)
