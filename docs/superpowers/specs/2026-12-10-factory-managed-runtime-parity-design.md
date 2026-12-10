# Factory-Managed Runtime: Local Copilot SDK Orchestrator Parity Design

**Date:** 2026-12-10  
**Status:** Approved (2026-12-10)  
**Relates to:** ADRs 0004, 0005, 0010 (amendment required), 0011, 0012, 0013 (superseded), 0015, 0018, 0020, 0021, 0022, 0023, 0024, 0026; `docs/superpowers/specs/2026-12-09-artifact-branch-storage-design.md`; `docs/superpowers/specs/2026-12-10-branch-metadata-sync-design.md`

---

## 1. Intent and the Why

Today, Software Factory can only execute full runs through the **GitHub-managed** runtime (`workMode = 'github_managed'`), which relies on GitHub's cloud coding agent (`@copilot` PR comments, issue assignment to `copilot-swe-agent[bot]`, GitHub's Agent Tasks API, and GitHub's Copilot Code Review API). Meanwhile, the existing `factory_managed` code path (`src/server/runs/phases/*`, `src/server/runs/work-modes.ts`, `src/server/runs/copilot/sessions.ts`) was written around Copilot cloud sessions—which the Copilot SDK refuses to create from the factory host—so `capabilities.ts` hardcodes `factory_managed` as `CLOUD_SESSIONS_UNAVAILABLE`.

The owner wants **Factory-managed** (`workMode = 'factory_managed'`) to achieve **1:1 phase parity with GitHub-managed** by making Software Factory itself the **local Copilot SDK coding-agent orchestrator**:

- When the owner selects Factory-managed, Software Factory runs an issue end-to-end through every run phase—**planning**, **owner approval**, **sequential piece implementation**, **review & fix rounds**, **pre-merge conflict resolution**, **visual evidence checks**, and **ready-for-review / owner merge**—using local `@github/copilot-sdk` sessions running in a per-run Git workspace on the factory host.
- Factory-managed uses **zero `@copilot` mentions, zero Copilot issue assignments, zero GitHub Agent Tasks API calls, and zero GitHub Copilot Code Review API calls**.
- External Git/hosting calls are restricted strictly to **issue/PR flows**, **pushing the run's PR branch**, and **Software Factory's metadata artifact branch** (`software-factory-artifacts-<owner-alias>`).
- The underlying motivation is platform independence: decoupling the coding-agent orchestrator from GitHub's cloud agent lets the exact same Factory-managed phase engine work on GitHub repositories today (Phase 1 / this deliverable) and extend cleanly to **local Git repositories, Azure DevOps, GitLab, and other hosted Git platforms** in follow-up work without rewriting run orchestration.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- Replace the dormant cloud-session `factory_managed` path (`src/server/runs/phases/*`, `src/server/runs/work-modes.ts`, `src/server/runs/copilot/sessions.ts`) with a local Copilot SDK orchestrator under `src/server/runs/factory-managed/`.
- Achieve **1:1 functional parity** with `github_managed` on a **single run branch + single draft PR** topology:
  - `planning`: local planner session writes `docs/plans/issue-<N>/plan.md` and `docs/plans/issue-<N>/adr.md`; Factory validates locally against `plan-v2`, commits as owner, pushes via `push_branch`, opens one draft PR via `create_pull`, and transitions to `awaiting_approval` (with up to 3 plan revisions and 1 automatic format-correction pass).
  - `working` (piece implementation + review + fix rounds): sequential piece execution in dependency order; local implementer session edits/builds/tests in workspace; Factory validates diff, commits, pushes; local reviewer session (with the owner's chosen reviewer model) writes `docs/plans/issue-<N>/reviews/piece-<id>-round-<r>.md`; Factory validates against `verdict-v2`, checks CI status, and runs up to 2 fix rounds per piece.
  - `resolving_conflicts`: detects base-branch drift / merge conflicts, merges/fetches base into workspace, runs a local resolver session (using the owner's chosen merger model) with up to 3 automatic attempts plus owner-guided re-launch, scans for conflict markers, validates required checks, commits, and pushes.
  - Visual evidence policy: identical enforcement and local SDK visual-evidence remediation pass when `visualEvidenceEnabled` is on.
  - `ready_for_review` → owner-initiated in-portal or platform merge → `completed`.
- Allow the owner to pick distinct **planner, implementer, reviewer, and merger** models (and supported `reasoningEffort`) for Factory-managed runs, honored directly by each local SDK session.
- Run local SDK sessions asynchronously off the single-threaded engine tick loop, streaming tool/turn activity and SDK usage/cost metrics (`usageSource: 'sdk'`) directly into `factory.sqlite` (`run_sessions`, `run_local_turns`, `run_activity`, `run_cost_checkpoints`) so Runs, Overview, Active Sessions, and Insights reflect live local runs identically to GitHub-managed runs.
- Isolate host-platform calls behind clean **`GitWorkspacePort`** and **`PullRequestHostPort`** seams (implemented for GitHub in this deliverable) so local Git / Azure DevOps / GitLab adapters plug in cleanly in follow-up deliverables.
- Support real precondition probing in `capabilities.ts` (including `git` availability and Copilot runtime/account checks, with **no** `copilotAssignable()` requirement so Factory-managed works even on repos where GitHub's cloud coding agent is unavailable).
- Keep all external writes idempotent through `run_effects` (`push_branch`, `create_pull`, `update_pull_body`, `approve_workflow_run`, `mark_ready`, `merge_pull`).

### Non-Goals
- **Adding new repository connection types (local Git, GitLab, Azure DevOps write connectors) in this deliverable.** Those follow as separate projects plugging into `GitWorkspacePort` and `PullRequestHostPort`.
- **Changing `github_managed` run behavior.** Existing `src/server/runs/github-managed/*` behavior remains untouched and green.
- **Injecting Factory skills, plugins, or MCP servers into Factory-managed sessions.** Per ADR 0010 rule 8, customizations remain BYOC-only.
- **Interactive mid-turn Q&A chat UI (`onUserInputRequest` prompt box).** Local sessions run autonomously per pass; owner steering happens via plan `request_changes` feedback, piece `retry_piece` guidance, and conflict `retry_conflicts` guidance (matching GitHub-managed's portal controls).
- **Transferring local disk workspaces across devices.** Cross-device metadata sync mirrors Factory-managed run history/status via `software-factory-artifacts-*` without moving local disk clones.

### Anti-Goals (Failure Conditions Even If Code Works)
- **Any `@copilot` mention, Copilot issue assignment, Agent Tasks API call, or Copilot Code Review API call during a Factory-managed run.** A Factory-managed run must execute with zero calls to `ports.tasks`, `assignCopilot`, `unassignCopilot`, `requestCopilotReview`, or `@copilot` PR comments—including during `reauthorized()`, `stop()`, and `hydrateCosts()`.
- **Leaking vault keys, OAuth tokens, Copilot tokens, or git credentials into SDK session environments, git config, commit messages, PR bodies, logs, or SQLite.**
- **Blocking the Node.js run-engine tick loop while a local SDK session runs.** Other runs (GitHub-managed or Factory-managed) and HTTP requests must remain responsive while sessions execute.
- **Force-pushing, rewriting history, or modifying `.git/` or `.github/workflows/**` silently.** Factory owns all remote git writes, never force-pushes, and refuses workspace escapes or workflow-file tampering unless explicitly permitted (policy below).
- **Re-running an already-completed LLM session after a transient push/PR network error or restart.** Local commits are persisted before pushing so retries resume from the effect ledger, not by re-burning tokens.
- **Introducing feature flags or preview switches.** Availability comes strictly from real preconditions (ADR 0011).

---

## 3. Constraints and ADR Alignment

- **ADR 0010 (Accepted) — Amendment required:** ADR 0010 currently declares Factory-managed as having no plan phase, no review phase, file tools only, and no builds/tests. This design **amends ADR 0010** so Factory-managed supports full multi-phase runs (plan, implement, review, conflict resolution) with workspace shell execution on the factory host, while preserving: exactly three runtimes behind one contract, no automatic fallback, BYOC-only customizations (skills/plugins/MCP), and factory-owned git pushes.
- **ADR 0013 (Proposed) — Superseded:** A new proposed ADR (`0027-factory-managed-local-sdk-orchestrator.md`) supersedes ADR 0013, recording the owner's decision (Option 2) to grant local Copilot SDK sessions file + workspace shell tools for full 1:1 parity with GitHub-managed, while documenting the explicit single-owner host trust boundary (the owner trusts repository build/test commands on the factory host; vault/token env vars are stripped and git remote auth stays strictly in the factory process).
- **ADR 0004 (Storage):** Preserved. All operational state lives in `factory.sqlite`; secrets stay in `credentials.sqlite`; workspaces live on disk under `<data>/workspaces/<run-id>/`.
- **ADR 0005 & ADR 0018 (State machine & Effect ledger):** Preserved. Persist state first, then perform external writes through `run_effects` (`push_branch`, `create_pull`, `update_pull_body`, `approve_workflow_run`, `mark_ready`, `merge_pull`). Uncertain effects reconcile deterministically before proceeding.
- **ADR 0011 (One owner, no feature flags):** Preserved. `capabilities.ts` probes real preconditions (`git`, Copilot account/runtime, repository push + PR permissions) without switches.
- **ADR 0021 (Module-owned tables & timestamped migrations):** Preserved. `runs` owns `run_workspaces`, `run_local_turns`, and the updated `run_effects` CHECK constraint via a single forward-only migration `20261210150000-runs-factory-managed-local.sql`.
- **ADR 0022 (Tokens & vault):** Preserved. Git credentials are passed per-command in memory (`GIT_ASKPASS` ephemeral helper or `-c http.extraHeader` via stdin/env-isolated child process without writing to `.git/config` or disk), and Copilot tokens go to `CopilotClient` over stdio with `useLoggedInUser: false`.
- **ADR 0023 (Untrusted inputs & trust boundaries):** Preserved. Issue bodies, comments, PR checks, and custom instructions are fenced with `<untrusted-data>` through `InstructionBlueprint`. Repository MCP servers, hooks, and custom agents are disabled for Factory-managed sessions (`customAgentsLocalOnly` / disabled config discovery for hooks & MCP). `.git/` writes and path escapes outside `<data>/workspaces/<run-id>/` are rejected both by the SDK permission handler and by Factory's post-turn diff check.
- **ADR 0024 (Pinned versions):** Preserved. `@github/copilot-sdk` stays pinned at `1.0.34`; `Containerfile` adds Debian bookworm's pinned `git` package alongside `ca-certificates` and `libssl3`.
- **ADR 0026 (Owner-initiated merge):** Preserved. Factory never auto-merges; the owner merges explicitly in the portal or on GitHub.

---

## 4. Approaches Considered

*(Reusing the dormant multi-PR / sub-issue path in `src/server/runs/phases/*` + `work-modes.ts` was dropped early: it diverges from GitHub-managed's single-draft-PR workflow, lacks conflict resolution and visual-evidence recovery, and relies on GitHub-only sub-issue/blocked-by GraphQL APIs that block non-GitHub Git platforms.)*

| Approach | Summary | Trade-offs | Decision |
|---|---|---|---|
| **A. Dedicated `src/server/runs/factory-managed/` orchestrator sharing all contracts, schemas, policies & UI** | Keep `github-managed/` untouched. Build a sibling `factory-managed/` orchestrator implementing the exact same single-branch, single-draft-PR state machine over `LocalSessionSupervisor`, `GitWorkspacePort`, and `PullRequestHostPort`, reusing `RunStore`, `RunEffects`, `states.ts`, `commands.ts`, `reads.ts`, `InstructionBlueprint`, `plan-v2`, `verdict-v2`, `review-policy`, `pull-checks`, and the Svelte UI. Retire the dead cloud-session `phases/` & `work-modes.ts` path. | **For:** Zero regression risk to `github-managed/`; clean local execution loop without `@copilot` comment-polling / Agent Tasks discovery abstractions; aligns with ADR 0010 (independent runtime adapters behind one contract); clean seams for future local Git / ADO / GitLab adapters.<br>**Against:** Top-level phase flow exists in two sibling directories (`github-managed/` and `factory-managed/`), though all schemas, validators, policies, store, and UI are shared. | **Selected** |
| **B. Unified single-PR engine refactoring `github-managed/` with a pluggable `PassExecutor`** | Refactor `github-managed/{planning,pieces,conflicts,pull}.ts` to abstract execution behind a generic `PassExecutor` implemented by both `@copilot` comments and local SDK sessions. | **For:** Single control-flow file per phase.<br>**Against:** `github-managed/` is deeply coupled to async PR comment collision avoidance (`runningSession`), Agent Tasks PR discovery windows, and native Copilot Code Review API remediation—forcing local SDK execution through those seams creates leaky abstractions and risks regressions in existing GitHub-managed runs. | Rejected |

---

## 5. Architecture & Component Design

### 5.1 System Overview

```mermaid
flowchart TB
  subgraph Portal["Owner Browser (Svelte 5 Portal)"]
    UI["RunLaunch · CustomRunDialog · RunDetailPage · RunView · ActiveRuns · Insights"]
  end

  subgraph Server["Factory Server Process (Fastify / Node 24)"]
    Engine["Run Engine (engine.ts)<br/>Non-blocking tick loop"]
    GHMode["github-managed/<br/>(unchanged)"]
    FMMode["factory-managed/<br/>planning · pieces · conflicts · watch · instructions"]
    Supervisor["LocalSessionSupervisor<br/>Async SDK turn runner + concurrency slots<br/>Streams activity & SDK usage"]
    Workspace["GitWorkspacePort (git-workspace.ts)<br/>clone · branch · diff · validate · commit · push · merge-check"]
    HostPort["PullRequestHostPort<br/>(GitHub adapter in Phase 1;<br/>ADO / GitLab / Local adapters later)"]
    Store[("factory.sqlite<br/>runs · run_pieces · run_sessions<br/>run_local_turns · run_workspaces<br/>run_effects · run_cost_checkpoints · run_activity")]
    Vault[("credentials.sqlite<br/>Owner Git & Copilot tokens")]
  end

  subgraph LocalHost["Factory Host Disk & Child Processes"]
    SDK["@github/copilot-sdk (1.0.34)<br/>Local coding-agent session<br/>File + workspace shell tools<br/>Stripped env (no tokens)"]
    WorkDir["<data>/workspaces/<run-id>/<br/>Shallow/branch clone on<br/>factory/issue-<N>-<short-id>"]
  end

  subgraph Platform["Git Host (GitHub in Phase 1)"]
    Repo["Git Remote<br/>PR branch + software-factory-artifacts-<alias>"]
    PR["Issues, Draft PR, CI Checks & Merge"]
  end

  UI --> Engine
  Engine -->|"github_managed"| GHMode
  Engine -->|"factory_managed"| FMMode
  FMMode --> Supervisor
  FMMode --> Workspace
  FMMode --> HostPort
  FMMode --> Store
  Supervisor -->|"stdio + Copilot token"| SDK
  Supervisor -->|"live activity + SDK usage"| Store
  SDK <-->|"file + shell tools"| WorkDir
  Workspace -->|"git CLI (per-cmd in-mem token)"| WorkDir
  Workspace -->|"push_branch ledger effect"| Repo
  HostPort -->|"create_pull / checks / merge"| PR
  Workspace -.->|"ephemeral token"| Vault
  Supervisor -.->|"ephemeral token"| Vault
```

### 5.2 Platform-Neutral Ports (Future-Proofing for Local Git / ADO / GitLab)

To ensure local Git, Azure DevOps, and GitLab plug into Factory-managed without modifying `src/server/runs/factory-managed/*`, the orchestrator depends on three narrow interfaces:

1. **`GitWorkspacePort`** (`src/server/runs/factory-managed/workspace.ts`):
   - `ensureWorkspace(input: { runId; remoteUrl; defaultBranch; branchName; auth; author }): Promise<WorkspaceInfo>` — creates `<data>/workspaces/<run-id>/` if absent (HTTPS clone with `core.hooksPath` pointing at an empty directory, `submodule.recurse=false`), fetches `defaultBranch`, and checks out or creates `branchName` (`factory/issue-<N>-<short-id>`). If a workspace already exists on disk (e.g., subsequent pass or post-restart), verifies repository remote/branch cleanliness and fast-forwards/checks out the expected `headSha`.
   - `status(workspacePath): Promise<WorkspaceStatus>` — reports tracked/untracked modified files, head SHA, and whether any forbidden paths (`.git/**`, `.github/workflows/**`, symlinks resolving outside workspace root) were modified.
   - `diffFiles(workspacePath, baseSha, headSha): Promise<PullFile[]>` — exact local file diff between two commits (`git diff --name-status -M`), avoiding GitHub's 300-file compare cap.
   - `readFile(workspacePath, relativePath, ref?): Promise<string | null>` — reads `plan.md`, `adr.md`, or `reviews/piece-<id>-round-<r>.md` directly from the workspace/commit.
   - `commitAll(input: { workspacePath; message; author; trailer; allowEmpty?: false }): Promise<{ sha: string; files: PullFile[] } | null>` — stages workspace changes (excluding forbidden paths), commits authored as owner with `Software-Factory-Run: <run-id>` trailer, returns `null` if nothing changed.
   - `push(input: { workspacePath; branchName; expectedSha; auth }): Promise<{ sha: string }>` — pushes `expectedSha:refs/heads/<branchName>` using per-command in-memory auth (`GIT_TERMINAL_PROMPT=0`, no `--force`, hooks disabled).
   - `syncBaseAndTestMerge(input: { workspacePath; defaultBranch; branchName; auth }): Promise<MergeCheckResult>` — fetches `origin/<defaultBranch>`, reports `{ baseSha, headSha, behindCount, hasConflicts, conflictedFiles }` via non-destructive `git merge-tree --write-tree` (Git 2.38+) or temporary merge dry-run, and when resolving conflicts starts a working-tree merge (`git merge --no-commit --no-ff origin/<defaultBranch>`) so the local resolver session sees the real conflict markers directly in the workspace!
   - `scanConflictMarkers(workspacePath, baseSha, headSha): Promise<'clean' | 'present'>` — scans changed files locally with the same conflict-marker regex used by `github-managed/conflicts.ts`.
   - `cleanup(workspacePath): Promise<void>` — removes `<data>/workspaces/<run-id>/` when the run ends (or after the 24-hour retention window expires for `failed` / `needs_attention` runs).

2. **`PullRequestHostPort`** (`src/server/runs/factory-managed/host-port.ts`):
   - A focused subset of `GitHubPort` plus PR creation and PR-body updates:
     - `issue(issueNumber)` and `requesterComments(issueNumber, login)`
     - `branch(ref)` (remote SHA + required checks)
     - `createPull(input: { title; body; head; base; draft: true }): Promise<PullInfo>` *(new method added to `GitHubPort`)*
     - `updatePull(pullNumber, input: { body: string }): Promise<PullInfo>` *(new method added to `GitHubPort`, used for `update_pull_body` visual-evidence updates)*
     - `findPullByHead(input: { head; base }): Promise<PullInfo | null>` *(for `create_pull` ledger reconciliation)*
     - `pull(pullNumber)`, `pullFiles(pullNumber)`
     - `checkRuns(sha)`, `statuses(sha)`, `workflowRuns(sha)`, `approveWorkflowRun(runId)`
     - `markReadyForReview(pullNumber)`, `mergePull(pullNumber, input)`
   - Notice what is **absent**: `assignCopilot`, `unassignCopilot`, `copilotAssignable`, `requestCopilotReview`, `observeCopilotReview`, `createComment` (`@copilot` mentions), `createIssue`, `addSubIssue`, `addBlockedBy`, and `AgentTasksPort`!

3. **`LocalSessionRuntime` / `LocalSessionSupervisor`** (`src/server/runs/factory-managed/local-sessions.ts`):
   - Manages live in-process `@github/copilot-sdk` `CopilotClient` + `CopilotSession` instances keyed by `run_sessions.id`.
   - Enforces a tunable concurrency cap (**builder/design default: `maxConcurrentLocalSessions = 2` per instance**, at most 1 active session per run; runs waiting for a slot stay in their current state with a `queued` local turn and start FIFO when a slot opens).
   - Starts each turn asynchronously, never blocking `engine.runNext()`.

### 5.3 Local Copilot SDK Session Execution, Security & Tracking

Each Factory-managed pass creates a fresh local Copilot SDK session bound to the run's workspace (`workingDirectory = <data>/workspaces/<run-id>/`) using the pass's configured model and reasoning effort:

- **Client bootstrap:** Spawns `CopilotClient` with:
  - `gitHubToken`: ephemeral owner Copilot token acquired right before launch (never exported into child shell env).
  - `useLoggedInUser: false`, `mode: 'empty'`, `logLevel: 'none'`.
  - `workingDirectory`: `<data>/workspaces/<run-id>/`; `baseDirectory`: `<data>/workspaces/<run-id>/`.
  - **Stripped environment:** `{ PATH, SystemRoot, TEMP, TMP, HOME: <ephemeral-copilot-home> }` — **no** `FACTORY_*`, vault keys, GitHub tokens, or host credentials in `env`.
- **Session config (`client.createSession`):**
  - `model`: configured role model (`run.planner.model`, `run.implementer.model`, `run.reviewer.model`, or `run.merger.model` — resolving `'auto'` to `run.implementer.model` if ever unset).
  - `reasoningEffort`: configured role effort when non-null.
  - `workingDirectory`: `<data>/workspaces/<run-id>/`.
  - **Tools & isolation:** Full coding-agent file + shell tools enabled inside the workspace; MCP servers, repository custom agents, and repository hooks disabled (ADR 0010 rule 8 & ADR 0023); repository instruction files (`AGENTS.md`, `.github/copilot-instructions.md`) allowed.
  - **`onPermissionRequest` handler & shell trust boundary** *(builder-check call: no OS-level kernel sandbox in Phase 1)*:
    - Enforces **hard workspace-path containment** on `read` and `write` file tools (allowing only paths resolving inside `<data>/workspaces/<run-id>/`, and denying `.git/**`, `.github/workflows/**`, and symlink escapes).
    - Denies `mcp` and `url` permission requests with `{ kind: 'denied-by-rules' }`.
    - Applies **best-effort command-text filtering** on `shell` requests (blocking explicit `git push`, `git remote`, credential helpers, and direct `.git/` or `.github/workflows/` writes), backed by **authoritative post-turn git diff validation** before Factory commits or pushes.
    - Does **not** introduce OS-level kernel sandboxing (`sandboxConfig` / bubblewrap) in Phase 1: allowed build/test commands execute as the Factory OS user with a stripped environment. This explicit single-owner host trust boundary is recorded in ADR 0027 and `threat-model.md` AR7 (BYOC session containers remain the isolation tier for untrusted repositories).
  - **`onUserInputRequest`:** Omitted (autonomous non-interactive execution; prompts instruct the agent to make pragmatic, well-documented choices within the issue/plan scope or fail clearly with a diagnostic).
- **Real-time SQLite tracking:**
  - `session.on(event)` maps SDK events (`assistant.turn_start`, `tool.execution_start`, `assistant.turn_end`, `session.error`) into deduplicated `run_activity` rows (category labels only: `Edited files`, `Ran a command`, `Searched`, `Used a tool` — **never** logging prompts, file contents, command stdout/stderr, or raw transcripts per ADR 0020/0023) and updates `run_local_turns.heartbeat_at` + `run_sessions.observed_at` + `provider_state`.
  - On turn completion: calls `session.rpc.usage.getMetrics()`, converts `nanoAiu` / `premiumRequests` via `readCopilotUsage`, records `run_sessions.usage_source = 'sdk'` + `usage`, and calls `captureCost(store, row, 'sdk', sdkSessionId, usage, marker)` to write durable `run_cost_checkpoints`—so Overview, Run Detail, and Insights track Factory-managed costs seamlessly.
  - Then disconnects and force-stops the `CopilotClient` cleanly, releases the concurrency slot, updates `run_local_turns`, and immediately schedules the run (`store.schedule(runId, now())`) so the engine advances the phase without waiting 30 seconds!
- **Active turn timeout:** Default **30 minutes** per pass (`localTurnTimeoutMs = 1_800_000`, tunable in module config). On timeout, the supervisor aborts the session, marks the turn `timed_out`, and fails the pass cleanly so the owner can retry.
- **Stop & Restart recovery:**
  - On `stopRun`: `engine.stop()` calls `supervisor.abortForRun(run.id)` (aborting any running SDK session + child process immediately), retires active `run_sessions`, marks active `run_local_turns` as `aborted`, cleans up `<data>/workspaces/<run-id>/`, and transitions the run to `stopped`.
  - On server startup (`engine.recoverInterrupted()`): any `factory_managed` `run_local_turns` still marked `running` or `queued` from a previous process PID has no live handle in memory—it is marked `failed` with `error_code = 'LOCAL_SESSION_INTERRUPTED'`, its active `run_sessions` row is retired, and the run/piece moves to an actionable blocked state (`needs_attention` for planning/conflicts, `blocker = 'implementer_failed' | 'reviewer_failed'` for pieces) with workspace preserved for 24 hours so the owner can click Retry. (Any turn whose `status = 'completed'` and `result_sha` is already committed simply resumes pushing/opening the PR on the next tick without re-running the LLM!)

### 5.4 Run Phases — Exact 1:1 Parity with GitHub-Managed

Every Factory-managed run uses the **same `RunState` machine** (`planning` → `awaiting_approval` → `working` → `resolving_conflicts` → `ready_for_review` → `completed`), the **same `docs/plans/issue-<N>/` document contracts**, and the **same `InstructionBlueprint`** rendered through a new `localSdkProfile` (`TransportProfile` with no `@copilot ` prefix and a generous 256 KiB limit):

| Phase | GitHub-managed today | Factory-managed (this design) |
|---|---|---|
| **Planning** | Assigns `@copilot` to issue → discovers PR via Agent Tasks → reads `plan.md` & `adr.md` from PR head → awaits approval (up to 3 revisions, 1 auto-fix). | Ensures local workspace on `factory/issue-<N>-<short-id>` → runs local **planner** SDK session (`run.planner.model`) → validates `docs/plans/issue-<N>/{plan.md, adr.md}` locally with `validatePlanDocuments()` (1 auto-correction pass if invalid) → commits as owner → pushes via `push_branch` effect → opens draft PR via `create_pull` effect (`Closes #<N>` + run marker) → records `run.pull` + revision (`headSha`, `outsideFiles`) → `awaiting_approval`. On `request_changes`, runs a new local planner pass on the existing workspace, commits, pushes, and appends the next revision. |
| **Owner Approval** | Transitions `awaiting_approval` → `working` and creates `run_pieces`. | Identical (`commands.ts` transitions both modes directly to `working`, retiring the old `filing` branch). |
| **Piece Implementation** | Sequential in `pieceOrder`; posts `@copilot` `implement_piece` comment; waits for Agent Task; compares `baseSha..headSha`. | Sequential in `pieceOrder`; syncs workspace to `run.pull.headSha`; runs local **implementer** SDK session (`run.implementer.model` + effort) with full file + shell tools (can run tests/linters before finishing); checks diff locally (rejects empty diff or forbidden paths; warns if plan docs changed); commits as owner → pushes via `push_branch` effect → updates `run.pull.headSha` → piece moves to `in_review`. |
| **Piece Review & Fix Rounds** | Posts `@copilot` `review_piece` comment writing `reviews/piece-<id>-round-<r>.md`; validates `VerdictV2`; checks CI; optionally requests GitHub Copilot Code Review API; up to 2 fix rounds (`fix_piece`). | Syncs workspace; runs local **reviewer** SDK session (`run.reviewer.model` + effort—typically a different model family from implementer) writing `docs/plans/issue-<N>/reviews/piece-<id>-round-<r>.md` and nothing else (verified locally via `diffFiles`; modifying code uses up the round just like `github_managed`); validates via `validateReviewDocument()`; commits & pushes the review doc; evaluates `nextReviewStep()` against verdict + PR checks (`readChecks`); runs up to 2 local **implementer** fix passes (`fix_piece`) with findings + failing checks. **No GitHub Copilot Code Review API call.** |
| **Visual Evidence** | Checks PR body/comments for required before/after screenshots; holds in `VISUAL_EVIDENCE_INVALID` and runs a `@copilot` visual-evidence resolver pass. | Identical `visualEvidenceProblem()` check on `pull.body`. Local `implement_piece` / `fix_visual_evidence` sessions stage before/after images + a `manifest.json` (image paths + before/after captions) under `.software-factory/visual-evidence/`. Before committing, Factory validates the images via `attachment-image-validation.ts` (`sharp`), uploads them to `software-factory-artifacts-<owner-alias>` via `ArtifactStore` for commit-pinned token-free raw URLs, deletes `.software-factory/visual-evidence/` so binary screenshots never enter the PR branch, and updates `pull.body`'s `## Before and after` section through an `update_pull_body` ledger effect (neutralized per ADR 0023). If the artifact branch is unavailable or drifted, Factory discards the staging folder and holds `VISUAL_EVIDENCE_INVALID` with an actionable note for the owner. Supports `retry_visual_evidence` and `recheck` parity. |
| **Conflict Resolution** | Enters `resolving_conflicts` when PR is not clean; posts `@copilot` resolver pass; scans markers; validates required checks. | Enters `resolving_conflicts` when PR is not clean (checked via `PullRequestHostPort.pull()` + `syncBaseAndTestMerge()`); fetches & merges `origin/<defaultBranch>` into the local workspace; runs local **resolver** SDK session (`run.merger.model` + effort, up to 3 automatic attempts + owner-guided `retry_conflicts`); verifies no conflict markers locally (`scanConflictMarkers`) and ancestry contains `baseSha`; commits merge resolution → pushes via `push_branch` → validates required checks → `ready_for_review`. |
| **Watch & Merge** | Polls PR every 60s in `awaiting_approval` / `ready_for_review`; detects manual close/merge or base drift; owner merges in portal (`mark_ready` + `merge_pull`). | Identical `watchPull` + in-portal `mergeRun` (`mark_ready` + `merge_pull` via `PullRequestHostPort`), plus workspace cleanup when the run reaches a terminal state (`completed`, `rejected`, `stopped`). |

### 5.5 Persistence Schema (Migration `20261210150000-runs-factory-managed-local.sql`)

Single forward-only SQLite migration (version 30, registered in `src/server/persistence/migrations.ts`, covered in `migrations.test.ts`, and allowlisted in `.containerignore`):

1. **Extend `run_effects.kind` CHECK constraint** to add `'push_branch'`, `'create_pull'`, and `'update_pull_body'` (preserving all existing kinds so existing rows and `github_managed` remain unaffected).
2. **Create `run_workspaces` (STRICT):**
   - `run_id TEXT NOT NULL PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE`
   - `branch_name TEXT NOT NULL CHECK (length(branch_name) BETWEEN 1 AND 200)`
   - `workspace_path TEXT NOT NULL CHECK (length(workspace_path) BETWEEN 1 AND 256)` *(relative directory name under `<data>/workspaces/`, never an arbitrary absolute path)*
   - `base_sha TEXT CHECK (base_sha IS NULL OR length(base_sha) BETWEEN 40 AND 64)`
   - `head_sha TEXT CHECK (head_sha IS NULL OR length(head_sha) BETWEEN 40 AND 64)`
   - `pushed_sha TEXT CHECK (pushed_sha IS NULL OR length(pushed_sha) BETWEEN 40 AND 64)`
   - `state TEXT NOT NULL CHECK (state IN ('provisioning', 'ready', 'busy', 'retained', 'cleaned'))`
   - `retain_until INTEGER`
   - `created_at INTEGER NOT NULL`, `updated_at INTEGER NOT NULL`
3. **Create `run_local_turns` (STRICT):**
   - `session_row_id TEXT NOT NULL PRIMARY KEY REFERENCES run_sessions(id) ON DELETE CASCADE`
   - `run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE`
   - `pass_kind TEXT NOT NULL CHECK (pass_kind IN ('planner_initial', 'planner_revise', 'planner_fix', 'planner_replan', 'implement_piece', 'review_piece', 'fix_piece', 'resolve_conflicts', 'fix_visual_evidence'))`
   - `base_sha TEXT NOT NULL CHECK (length(base_sha) BETWEEN 40 AND 64)`
   - `result_sha TEXT CHECK (result_sha IS NULL OR length(result_sha) BETWEEN 40 AND 64)`
   - `status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'aborted', 'timed_out'))`
   - `error_code TEXT CHECK (error_code IS NULL OR length(error_code) BETWEEN 1 AND 80)`
   - `error_note TEXT CHECK (error_note IS NULL OR length(error_note) <= 2000)`
   - `started_at INTEGER`, `ended_at INTEGER`, `heartbeat_at INTEGER`
   - `created_at INTEGER NOT NULL`, `updated_at INTEGER NOT NULL`
   - Index: `run_local_turns_active ON run_local_turns(run_id) WHERE status IN ('queued', 'running')`

**Effect Ledger Reconciliation (`effects-runner.ts`):**
- `push_branch` (`subject: 'push:<branchName>:<commitSha>'`): performs `workspace.push(...)` returning `commitSha`; reconciles by reading `host.branch(branchName)` and checking if remote head equals `commitSha` or is a descendant of `commitSha` (`compareAncestry`).
- `create_pull` (`subject: 'pull:<branchName>'`): performs `host.createPull(...)` with `<!-- software-factory:run=<runId>:pull -->` in the body, returning `${pull.number}`; reconciles via `host.findPullByHead({ head: branchName, base: defaultBranch })`.
- `update_pull_body` (`subject: 'pull-body:<pullNumber>:<contentHash>'`): performs `host.updatePull(pullNumber, { body })` embedding a deterministic `<!-- software-factory:run=<runId>:pull-body:<contentHash> -->` marker, returning `<contentHash>`; reconciles by reading `host.pull(pullNumber)` and checking whether `pull.body` contains that exact marker.

### 5.6 Capabilities, Admission, Access & Cost Hydration

- **`capabilities.ts`:**
  - Replace hardcoded `unavailable('CLOUD_SESSIONS_UNAVAILABLE')` with real Factory-managed precondition checks *(builder-check call: keep `checks: read` and `statuses: read` required)*:
    - Repository push access (`canPush`) + permissions `contents: write`, `pull_requests: write`, `issues: read`, `checks: read`, `statuses: read` (does **not** require `copilotAssignable()`, `issues: write`, or `actions: write`, matching the single GitHub App while preserving `threat-model.md` B6.6 so unreadable checks never silently pass).
    - Valid Copilot account (`state !== 'needs_auth'`, `entitlement !== 'unavailable'`).
    - Local `git` binary probe (cached, returns `GIT_UNAVAILABLE` if missing or below Git 2.38).
  - Pre-selection default: preserves saved user default if available; otherwise prefers `github_managed` when available on GitHub, else falls back to `factory_managed` when available (matching ADR 0010 §8).
  - `admit()` accepts both `'github_managed'` and `'factory_managed'`:
    - For `factory_managed`, validates `planner`, `implementer`, `reviewer`, and `merger` models (plus optional `reasoningEffort` against each model's `supportedEfforts`) and computes `reviewer.sameFamily = modelFamily(reviewer) === modelFamily(implementer)`.
    - Returns `start.available = true` whenever **either** `github_managed` or `factory_managed` is available!
- **`access.ts` & `engine.ts`:**
  - `engine.reauthorized()` skips `ports.tasks.tasksSince(...)` for `factory_managed` runs and validates the repository grant (`ports.github.issue(...)`) + Copilot token validity instead.
  - `hydrate-costs.ts` skips `ports.tasks.task(...)` completely for `factory_managed` runs (local sessions capture durable `sdk` checkpoints directly on turn end before disconnecting).
  - `session-url.ts`: returns `null` cleanly for local sessions (no external GitHub session URL).
- **`states.ts` & `commands.ts`:**
  - Enable `retryConflicts` and `retryVisualEvidence` for both `github_managed` and `factory_managed` (branching on `run.pull !== null`, not `run.workMode === 'github_managed'`).
  - `approved()` transitions both modes from `awaiting_approval` → `working`.
  - `retryPiece()` resets the piece to `pending` on the run's PR for both modes.

### 5.7 Portal UI Touchpoints (`src/web/`)

- **[RunLaunch.svelte](C:/Users/aolariu/source/repos/software-factory/src/web/runs/RunLaunch.svelte):** Already supports choosing `factory_managed` and picking planner/implementer/reviewer/merger models + reasoning effort. Update mode subtitle from `(live sessions)` to `(local SDK)` and default to whichever mode is available.
- **[CustomRunDialog.svelte](C:/Users/aolariu/source/repos/software-factory/src/web/work/CustomRunDialog.svelte):** Allow selecting the runtime (`github_managed` vs `factory_managed`) when both are available, and when `factory_managed` is selected allow picking the model(s) (defaulting to saved/recommended defaults).
- **[RunView.svelte](C:/Users/aolariu/source/repos/software-factory/src/web/runs/RunView.svelte) / [RunDetailPage.svelte](C:/Users/aolariu/source/repos/software-factory/src/web/runs/RunDetailPage.svelte):**
  - Display local sessions cleanly when `session.url === null` (show `Local SDK` badge + model + live state + activity instead of an external GitHub link).
  - Display the run's branch name and live local tool progress (streamed from `run_activity`) on the 5s refresh poll.
- **[labels.ts](C:/Users/aolariu/source/repos/software-factory/src/web/runs/labels.ts):** Add human-readable labels for new reason/attention codes (`GIT_UNAVAILABLE`, `LOCAL_SESSION_TIMEOUT`, `LOCAL_SESSION_INTERRUPTED`, `WORKSPACE_ERROR`, `FORBIDDEN_PATH_MODIFIED`).
- **[RuntimeSwitchyard.svelte](C:/Users/aolariu/source/repos/software-factory/src/web/information/RuntimeSwitchyard.svelte) / [information-content.ts](C:/Users/aolariu/source/repos/software-factory/src/web/information/information-content.ts):** Update the runtime overview copy to reflect Factory-managed's local SDK full-phase capability.

### 5.8 Packaging & Runtime Dependencies

- **[Containerfile](C:/Users/aolariu/source/repos/software-factory/Containerfile):** Add `git` to the runtime image (`apt-get install -y --no-install-recommends ca-certificates libssl3 git`) so Factory-managed works in containerized deployments as well as local Node / desktop sidecar runs.
- **[.containerignore](C:/Users/aolariu/source/repos/software-factory/.containerignore):** Allowlist every new file and directory under `src/server/runs/factory-managed/` and the new SQL migration file.

---

## 6. Decisions Made vs. Calls Left to the Builder

### Decided with the owner
- **Tool boundary:** Option 2 — local Copilot SDK sessions get file + workspace shell tools (can run builds, linters, tests) for 1:1 parity with GitHub-managed; Factory owns git credentials, push, and PR creation outside the session; vault/token env vars are stripped.
- **Scope & sequencing:** Option 1 — ship Factory-managed local SDK orchestrator for GitHub-connected repositories first, behind platform-neutral `GitWorkspacePort` and `PullRequestHostPort` seams; follow up later with local Git / Azure DevOps / GitLab connectors.
- **Architecture:** Approach A — dedicated `src/server/runs/factory-managed/` orchestrator sharing all run contracts, blueprints, schemas, policies, SQLite store, effect ledger, and Svelte UI, while leaving `github-managed/` intact.
- **Visual evidence:** Option 1 — local sessions stage screenshots + manifest in `.software-factory/visual-evidence/`; Factory validates with `sharp`, uploads to `software-factory-artifacts-<owner-alias>` via `ArtifactStore`, deletes the staging folder before committing, and updates `pull.body` via `update_pull_body` ledger effect.
- **Zero GitHub coding-agent APIs:** No `@copilot` mentions, no Copilot issue assignment, no Agent Tasks API, no GitHub Copilot Code Review API.

### Proposed defaults & builder-check calls (owner can adjust)
- **Shell guardrail (builder-check call):** Hard workspace-path containment on file tools (`read`/`write`), `mcp`/`url` denied, best-effort command filtering on `shell`, plus authoritative post-turn git diff validation; no OS-level kernel sandbox (`sandboxConfig`) in Phase 1 (documented as an accepted single-owner host trust boundary in ADR 0027 / `threat-model.md` AR7).
- **GitHub App permissions (builder-check call):** Require `canPush`, `contents: write`, `pull_requests: write`, `issues: read`, `checks: read`, and `statuses: read` for `factory_managed` (dropping `copilotAssignable()`, `issues: write`, and `actions: write`), preserving B6.6 ("`unknown` never passes").
- **Concurrency:** Up to **2** concurrent local SDK sessions per Factory instance (at most 1 active per run), FIFO queueing for additional runs.
- **Pass timeout:** **30 minutes** per local SDK pass (`localTurnTimeoutMs = 1_800_000`).
- **Workspace retention:** Cleaned immediately when a run reaches `completed`, `rejected`, or `stopped`; retained **24 hours** on `failed` or `needs_attention` for diagnosis, then swept automatically.
- **Branch naming:** `factory/issue-<N>-<first-8-chars-of-runId>` (unique per run, never force-pushed).
- **Workflow file protection:** Deny writes to `.git/**` and `.github/workflows/**` in both the permission handler and post-turn diff validation (ADR 0023); refuse empty commits.
- **Retiring dead cloud-session code:** Remove the unused cloud-session `src/server/runs/phases/*`, `src/server/runs/work-modes.ts`, `src/server/runs/copilot/sessions.ts`, and `src/server/runs/turns.ts` (and their tests) once `factory-managed/` replaces them, keeping the codebase clean and 95% coverage thresholds healthy.

### Left to the builder (during implementation planning)
- Exact TypeScript helper decomposition inside `src/server/runs/factory-managed/` (e.g., `workspace.ts`, `git-exec.ts`, `local-sessions.ts`, `permission-guard.ts`, `instructions.ts`, `planning.ts`, `pieces.ts`, `conflicts.ts`, `watch.ts`).
- Exact git credential-passing mechanism across Windows and Linux (`GIT_ASKPASS` ephemeral script vs. `http.extraHeader` via `-c` / `GIT_CONFIG_PARAMETERS` env vars, verifying zero credential leakage in `ps` args and zero disk persistence).
- Unit, integration, UI (Vitest browser mode), and Playwright E2E test structure—maintaining the 95% coverage thresholds for both server and UI, plus a live local-SDK smoke test proving `CopilotClient` local session execution with file + shell tools and the permission handler on Node 24.22.3.

---

## 7. Verification Plan

1. **Unit & contract tests (Vitest, Node 24.22.3):**
   - `GitWorkspacePort` against real temporary bare Git remotes on disk (clone, branch, diff, forbidden-path rejection, owner-authored commit with trailer, push, merge conflict detection & marker scanning, cleanup) — zero network required.
   - `LocalSessionSupervisor` with fake SDK runtime: async execution off tick loop, concurrency queueing, permission handler allow/deny matrix (inside workspace vs. escape vs. `.git/` vs. `.github/workflows/` vs. `git push` vs. `mcp`/`url`), activity deduplication, SDK usage + `run_cost_checkpoints` capture, timeout, abort/stop, and restart recovery.
   - Full `factory-managed/` phase tests (planning, revision, correction, approval, sequential pieces, review + 2 fix rounds, reviewer-touched-code guard, conflict resolution + owner retry, visual evidence recovery, watch & merge) asserting **zero** calls to `ports.tasks`, `assignCopilot`, `createComment` (`@copilot`), or `requestCopilotReview`.
   - `capabilities.ts` precondition tests (including `factory_managed` available when `copilotAssignable() === false`, unavailable when `git` is missing).
   - Migration v30 forward-migration and `hasCurrentSchema` tests.
2. **UI tests (Vitest browser mode + Playwright):**
   - `RunLaunch.svelte`, `CustomRunDialog.svelte`, `RunView.svelte`, `RunDetailPage.svelte` rendering Factory-managed mode selection, model pickers, local session status without external GitHub links, and full run actions.
3. **Live local SDK proof (spike/smoke):**
   - Verified script executing a real `@github/copilot-sdk` 1.0.34 local session with file + workspace shell tools and the permission guard on a disposable local Git repo, confirming tool execution, permission denials, and `session.rpc.usage.getMetrics()`.
4. **Full repo gates:**
   - `npm run check` (`tsc` + `svelte-check`), `npm run coverage` (95% server & UI thresholds), `npm run build`, and `.containerignore` verification.
