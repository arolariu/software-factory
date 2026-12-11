# Factory-Managed Runtime Parity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enable Software Factory's `factory_managed` runtime to orchestrate full issue-to-PR runs (planning, owner approval, piece implementation, local review & fix rounds, visual evidence, conflict resolution, and owner merge) using local `@github/copilot-sdk` sessions and factory-owned Git operations with zero `@copilot` mentions, Copilot assignments, Agent Tasks API calls, or GitHub Copilot Code Review API calls.

**Architecture:** Build a dedicated `src/server/runs/factory-managed/` orchestrator parallel to `src/server/runs/github-managed/` (leaving `github-managed/` untouched and retiring the dormant cloud-session `src/server/runs/phases/*` + `work-modes.ts` path). Isolate Git operations behind `GitWorkspacePort`, PR/host operations behind `PullRequestHostPort`, and async off-loop SDK execution behind `LocalSessionSupervisor`, reusing `RunStore`, `RunEffects`, `InstructionBlueprint`, `plan-v2`, `verdict-v2`, `review-policy`, `pull-checks`, `states.ts`, `commands.ts`, `reads.ts`, and the Svelte 5 portal UI.

**Tech Stack:** Node 24.22.3, TypeScript 6, Fastify 5, Svelte 5, better-sqlite3, TypeBox 1.4, `@github/copilot-sdk` 1.0.34, `sharp` 0.35.5, Git >= 2.38, Vitest (server + browser mode), Playwright.

**Spec:** `docs/superpowers/specs/2026-12-10-factory-managed-runtime-parity-design.md`

## Global Constraints

- **Runtime & pins:** Run all tests and checks on Node `24.22.3`; keep `@github/copilot-sdk` pinned at `1.0.34` and require Git `>= 2.38`.
- **Zero GitHub coding-agent APIs in Factory-managed:** Never call `ports.tasks`, `assignCopilot`, `unassignCopilot`, `copilotAssignable`, `requestCopilotReview`, `observeCopilotReview`, or `@copilot` PR comments for `workMode === 'factory_managed'` (including in `reauthorized()`, `stop()`, and `hydrateCosts()`).
- **No feature flags (ADR 0011):** Availability comes strictly from real preconditions (`canPush`, `contents: write`, `pull_requests: write`, `issues: read`, `checks: read`, `statuses: read`, valid Copilot account, and local `git >= 2.38`).
- **Effect ledger & idempotency (ADR 0005 / 0018):** Persist local state and local commits first; route remote writes through `run_effects` (`push_branch`, `create_pull`, `update_pull_body`, `approve_workflow_run`, `mark_ready`, `merge_pull`). Never force-push.
- **Credentials & privacy (ADR 0020 / 0022 / 0023):** Strip vault/token/factory env vars from SDK child processes; inject Git tokens per command in memory only (never written to `.git/config`, disk, or argv); log zero tokens, prompts, file contents, command stdout/stderr, or transcripts; neutralize all PR/host text and fence untrusted inputs via `InstructionBlueprint`.
- **Migrations & packaging:** Forward-only timestamped SQL migration (`20261210150000-runs-factory-managed-local.sql`, schema v30); update `migrations.ts`, `migrations.test.ts`, `Containerfile`, and `.containerignore` (allowlist every new file/directory under `src/`).
- **Coverage & checks:** Colocate `<module>.test.ts` beside every module; maintain 95% lines/statements/branches/functions thresholds separately for server and Svelte UI (`npm run coverage`), and keep `npm run check` (`tsc` + `svelte-check`) clean.
- **Automation scripts:** Bash only under `scripts/*.sh` (no PowerShell scripts).

## Review Focus

1. **Symlink escape or relative `..` path traversal in workspace edits/reads:** An agent creating a symlink inside `<data>/workspaces/<run-id>/` pointing at `<data>/credentials.sqlite` or passing `../../management-vault.key` must be rejected by both `permission-guard` and post-turn `validateChanges` before committing. *(Pinned in Tasks 3 & 4)*
2. **Crash/restart between local commit (`result_sha`) and remote `push_branch`/`create_pull`:** After restart, `recoverInterrupted()` + the next engine tick must resume the pending `push_branch`/`create_pull` effect from `result_sha` without re-running the LLM session or creating duplicate commits/PRs. *(Pinned in Tasks 6 & 9)*
3. **Owner pushes a manual commit to the run's PR branch mid-run:** When remote `factory/issue-<N>-<short-id>` moves ahead of the local workspace, `ensureWorkspace`/`push` must detect divergence safely without force-pushing or clobbering owner commits, fast-forwarding when linear or surfacing an actionable conflict/attention state. *(Pinned in Tasks 3 & 7)*
4. **Failed or timed-out SDK session leaving dirty workspace files:** Before starting a retry pass, `ensureWorkspace` must reset tracked changes and clean untracked files back to the recorded `head_sha` so abandoned partial edits never contaminate the next session or get committed. *(Pinned in Tasks 3 & 7)*
5. **Visual evidence staging with unavailable/drifted artifact branch or path traversal in manifest:** `publishStagedVisualEvidence` must reject paths outside `.software-factory/visual-evidence/`, always delete `.software-factory/visual-evidence/` before git staging (never committing binary PNGs to the PR branch), and hold `VISUAL_EVIDENCE_INVALID` cleanly when `ArtifactStore` cannot upload. *(Pinned in Task 5)*

---

## File Structure

**Created:**
- `src/server/persistence/20261210150000-runs-factory-managed-local.sql` — Migration v30: `run_effects` kinds (`push_branch`, `create_pull`, `update_pull_body`), `run_workspaces`, `run_local_turns`.
- `src/server/runs/factory-managed/host-port.ts` — Platform-neutral `PullRequestHostPort` interface + GitHub adapter wrapper.
- `src/server/runs/factory-managed/git-exec.ts` (+ `.test.ts`) — Safe `git` CLI runner, `probeGit()` (`>= 2.38`), and per-command in-memory credential injection.
- `src/server/runs/factory-managed/workspace.ts` (+ `.test.ts`) — `GitWorkspacePort` implementation (clone, branch, clean/reset, forbidden-path & symlink validation, diff, owner commit with trailer, non-force push, base merge-check, marker scan, cleanup/sweep).
- `src/server/runs/factory-managed/permission-guard.ts` (+ `.test.ts`) — SDK `onPermissionRequest` guard (hard workspace containment for `read`/`write`, `mcp`/`url` denial, best-effort `shell` filter).
- `src/server/runs/factory-managed/local-sessions.ts` (+ `.test.ts`) — `LocalSessionSupervisor` (async off-loop SDK runner, FIFO concurrency cap of 2, 30m pass timeout, stripped env, live category-only activity streaming, SDK usage/cost checkpoint capture, abort & restart recovery).
- `src/server/runs/factory-managed/instructions.ts` (+ `.test.ts`) — `localSdkProfile` (`TransportProfile`, 256 KiB) + `renderLocalInstruction()` for all 8 run passes.
- `src/server/runs/factory-managed/visual-evidence.ts` (+ `.test.ts`) — Staged screenshot validation (`sharp`), upload to `ArtifactStore`, staging cleanup, and `update_pull_body` ledger publication.
- `src/server/runs/factory-managed/planning.ts` (+ `.test.ts`) — Local planner, correction, revision, commit, `push_branch`, `create_pull`, and revision recording.
- `src/server/runs/factory-managed/watch.ts` (+ `.test.ts`) — PR status watch, terminal cleanup, and `ready_for_review` base-drift re-entry.
- `src/server/runs/factory-managed/pieces.ts` (+ `.test.ts`) — Sequential piece implement, local review (`verdict-v2`), checks wait, and up to 2 fix rounds.
- `src/server/runs/factory-managed/conflicts.ts` (+ `.test.ts`) — Local base merge, resolver passes (3 auto + owner retry), local marker scan, check validation, and local visual-evidence recovery.
- `docs/adr/0027-factory-managed-local-sdk-orchestrator.md` — New ADR superseding ADR 0013.
- `scripts/prove-factory-managed.sh` — Live local SDK smoke proof script (Bash).

**Modified:**
- `src/server/persistence/migrations.ts`, `migrations.test.ts`, `run-store.ts`, `run-store.test.ts`
- `src/server/runs/types.ts`, `github/github-port.ts`, `github/github-port.test.ts`, `fake-ports.ts`, `effects-runner.ts`, `effects-runner.test.ts`
- `src/server/runs/capabilities.ts`, `capabilities.test.ts`, `states.ts`, `states.test.ts`, `commands.ts`, `commands.test.ts`, `engine.ts`, `engine.test.ts`, `hydrate-costs.ts`, `hydrate-costs.test.ts`, `access.ts`, `access.test.ts`, `module.ts`, `module.test.ts`
- `src/server/identity/portal.ts`, `src/server/main.ts`
- `src/web/runs/RunLaunch.svelte`, `RunLaunch.test.ts`, `RunView.svelte`, `RunView.test.ts`, `RunDetailPage.svelte`, `RunDetailPage.test.ts`, `labels.ts`, `labels.test.ts`
- `src/web/work/CustomRunDialog.svelte`, `CustomRunDialog.test.ts`
- `src/web/information/RuntimeSwitchyard.svelte`, `information-content.ts`, `information-content.test.ts`
- `Containerfile`, `.containerignore`
- `docs/adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md`, `docs/adr/README.md`, `docs/architecture/runtime-capability-matrix.md`, `docs/architecture/threat-model.md`, `docs/architecture/data-model.md`, `docs/architecture/diagrams/l2-issue-to-pr-factory-managed.md`, `docs/architecture/diagrams/s6-factory-managed-run.md`

**Retired (in Task 9 once replaced):**
- `src/server/runs/phases/{planning,filing,implementing,reviewing}.{ts,test.ts}`, `src/server/runs/work-modes.{ts,test.ts}`, `src/server/runs/copilot/sessions.{ts,test.ts}`, `src/server/runs/turns.ts` (and unused helpers referenced solely by them).

---

### Task 1: Persistence Migration v30 & RunStore Extensions

**Files:**
- Create: `src/server/persistence/20261210150000-runs-factory-managed-local.sql`
- Modify: `src/server/persistence/migrations.ts`, `src/server/persistence/migrations.test.ts`
- Modify: `src/server/runs/types.ts`
- Modify: `src/server/persistence/run-store.ts`, `src/server/persistence/run-store.test.ts`

**Interfaces:**
- Produces in `src/server/runs/types.ts`:
  - `effectKinds` extended with `'push_branch'`, `'create_pull'`, `'update_pull_body'`
  - `WorkspaceState = 'provisioning' | 'ready' | 'busy' | 'retained' | 'cleaned'`
  - `WorkspaceRecord = { runId: string; branchName: string; workspacePath: string; baseSha: string | null; headSha: string | null; pushedSha: string | null; state: WorkspaceState; retainUntil: number | null; createdAt: number; updatedAt: number }`
  - `LocalPassKind = 'planner_initial' | 'planner_revise' | 'planner_fix' | 'planner_replan' | 'implement_piece' | 'review_piece' | 'fix_piece' | 'resolve_conflicts' | 'fix_visual_evidence'`
  - `LocalTurnStatus = 'queued' | 'running' | 'completed' | 'failed' | 'aborted' | 'timed_out'`
  - `LocalTurnRecord = { sessionRowId: string; runId: string; passKind: LocalPassKind; baseSha: string; resultSha: string | null; status: LocalTurnStatus; errorCode: string | null; errorNote: string | null; startedAt: number | null; endedAt: number | null; heartbeatAt: number | null; createdAt: number; updatedAt: number }`
- Produces on `RunStore`:
  - `workspace(runId: string): WorkspaceRecord | undefined`
  - `upsertWorkspace(input: { runId: string; branchName: string; workspacePath: string; baseSha?: string | null; headSha?: string | null; pushedSha?: string | null; state: WorkspaceState; retainUntil?: number | null }): WorkspaceRecord`
  - `updateWorkspace(runId: string, patch: Partial<Pick<WorkspaceRecord, 'baseSha' | 'headSha' | 'pushedSha' | 'state' | 'retainUntil'>>): void`
  - `expiredWorkspaces(at: number): WorkspaceRecord[]`
  - `addLocalTurn(input: { sessionRowId: string; runId: string; passKind: LocalPassKind; baseSha: string }): LocalTurnRecord`
  - `localTurn(sessionRowId: string): LocalTurnRecord | undefined`
  - `activeLocalTurns(runId?: string): LocalTurnRecord[]`
  - `updateLocalTurn(sessionRowId: string, patch: Partial<Pick<LocalTurnRecord, 'resultSha' | 'status' | 'errorCode' | 'errorNote' | 'startedAt' | 'endedAt' | 'heartbeatAt'>>): void`

- [ ] **Step 1: Write failing migration and RunStore tests**

In `src/server/persistence/migrations.test.ts`, assert `schemaVersion === 30`, `run_workspaces` and `run_local_turns` tables and `run_local_turns_active` index exist after `migrate(db)`, and `run_effects` accepts `'push_branch'`, `'create_pull'`, `'update_pull_body'` while rejecting unknown kinds.
In `src/server/persistence/run-store.test.ts`, add tests for:
- `upsertWorkspace` / `workspace` / `updateWorkspace` / `expiredWorkspaces` (filtering `state = 'retained'` and `retain_until <= at`)
- `addLocalTurn` / `localTurn` / `activeLocalTurns` (returns `queued`/`running` ordered FIFO by `created_at`) / `updateLocalTurn` (persisting `resultSha`, `status`, `errorCode`, `errorNote`, `heartbeatAt`)
- Cascade delete of `run_workspaces` and `run_local_turns` when parent `runs` row is deleted.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/persistence/migrations.test.ts src/server/persistence/run-store.test.ts`
Expected: FAIL on schema version mismatch and missing store methods.

- [ ] **Step 3: Create migration v30 and implement types + RunStore methods**

Create `src/server/persistence/20261210150000-runs-factory-managed-local.sql` recreating `run_effects` with the 3 new `kind` CHECK values (matching `20261205220000-runs-copilot-api-review.sql`'s copy-swap pattern), plus `CREATE TABLE run_workspaces (...) STRICT`, `CREATE TABLE run_local_turns (...) STRICT`, and `CREATE INDEX run_local_turns_active ON run_local_turns(run_id) WHERE status IN ('queued', 'running')`. Register migration v30 and required tables/index in `src/server/persistence/migrations.ts`. Add the types in `src/server/runs/types.ts` and prepared statements/methods in `src/server/persistence/run-store.ts`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/persistence/migrations.test.ts src/server/persistence/run-store.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/server/persistence/20261210150000-runs-factory-managed-local.sql src/server/persistence/migrations.ts src/server/persistence/migrations.test.ts src/server/runs/types.ts src/server/persistence/run-store.ts src/server/persistence/run-store.test.ts
git commit -m "feat(persistence): add run_workspaces, run_local_turns, and local effect kinds"
```

---

### Task 2: `GitHubPort` PR Write Methods, `PullRequestHostPort`, and Effect Ledger Reconciliation

**Files:**
- Modify: `src/server/runs/types.ts`, `src/server/runs/github/github-port.ts`, `src/server/runs/github/github-port.test.ts`, `src/server/runs/fake-ports.ts`
- Create: `src/server/runs/factory-managed/host-port.ts`
- Modify: `src/server/runs/effects-runner.ts`, `src/server/runs/effects-runner.test.ts`

**Interfaces:**
- Consumes: Task 1 (`effectKinds` including `'push_branch' | 'create_pull' | 'update_pull_body'`).
- Produces on `GitHubPort` (`src/server/runs/types.ts` & `github-port.ts`):
  - `createPull(input: { title: string; body: string; head: string; base: string; draft: boolean }): Promise<PullInfo>`
  - `updatePull(pullNumber: number, input: { body: string }): Promise<PullInfo>`
  - `findPullByHead(input: { head: string; base: string }): Promise<PullInfo | null>`
- Produces in `src/server/runs/factory-managed/host-port.ts`:
  - `export type PullRequestHostPort = Pick<GitHubPort, 'issue' | 'requesterComments' | 'branch' | 'compareAncestry' | 'createPull' | 'updatePull' | 'findPullByHead' | 'pull' | 'pullFiles' | 'checkRuns' | 'statuses' | 'workflowRuns' | 'approveWorkflowRun' | 'markReadyForReview' | 'mergePull'>`
  - `export function toPullRequestHostPort(github: GitHubPort): PullRequestHostPort` (returns an object exposing strictly those methods so Factory-managed code cannot accidentally call `@copilot` or sub-issue methods even via casts).
- Produces in `src/server/runs/effects-runner.ts`:
  - `doneLabels` & `actions` entries for `'push_branch'`, `'create_pull'`, `'update_pull_body'`
  - `lookup()` reconciliation for:
    - `push_branch` (`subject: 'push:<branchName>:<commitSha>'`): confirms if `github.branch(branchName)?.sha === commitSha` OR `github.compareAncestry(commitSha, remoteSha)` is `'ahead'` or `'identical'`; returns `null` if branch is missing or `'behind'`/`'diverged'`.
    - `create_pull` (`subject: 'pull:<branchName>'`): calls `github.findPullByHead({ head: branchName, base: run.defaultBranch })`; returns `String(found.number)` or `null`.
    - `update_pull_body` (`subject: 'pull-body:<pullNumber>:<contentHash>'`): reads `github.pull(pullNumber)`; confirms `<contentHash>` if `pull.body` contains `marker(run.id, effect.subject)`, else `null`.

- [ ] **Step 1: Write failing tests for `GitHubPort` PR write/find methods and `effects-runner` reconciliation**

In `src/server/runs/github/github-port.test.ts`, test `createPull` (`POST /repos/{owner}/{name}/pulls` with `draft: true`), `updatePull` (`PATCH /repos/{owner}/{name}/pulls/{pullNumber}`), and `findPullByHead` (`GET /repos/{owner}/{name}/pulls?head={owner}:{head}&base={base}&state=open` returning first match or `null`).
In `src/server/runs/effects-runner.test.ts`, test `reconcile` for `push_branch` (exact match, remote ahead, missing branch, diverged), `create_pull` (found vs absent), and `update_pull_body` (marker present vs absent).

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/runs/github/github-port.test.ts src/server/runs/effects-runner.test.ts`
Expected: FAIL with missing methods / unhandled effect kinds.

- [ ] **Step 3: Implement `GitHubPort` methods, `host-port.ts`, `fake-ports.ts` updates, and `effects-runner.ts` reconciliation**

Implement `createPull`, `updatePull`, and `findPullByHead` in `src/server/runs/github/github-port.ts` (validating responses with `pullDetail` schema) and stub them in `src/server/runs/fake-ports.ts`. Create `src/server/runs/factory-managed/host-port.ts`. Add `push_branch`, `create_pull`, and `update_pull_body` labels/actions/lookup branches in `src/server/runs/effects-runner.ts`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/runs/github/github-port.test.ts src/server/runs/effects-runner.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/server/runs/types.ts src/server/runs/github/github-port.ts src/server/runs/github/github-port.test.ts src/server/runs/fake-ports.ts src/server/runs/factory-managed/host-port.ts src/server/runs/effects-runner.ts src/server/runs/effects-runner.test.ts
git commit -m "feat(runs): add PR write methods, PullRequestHostPort, and local push/PR effect reconciliation"
```

---

### Task 3: `GitWorkspacePort` & Safe Local Git Execution

**Files:**
- Create: `src/server/runs/factory-managed/git-exec.ts`, `src/server/runs/factory-managed/git-exec.test.ts`
- Create: `src/server/runs/factory-managed/workspace.ts`, `src/server/runs/factory-managed/workspace.test.ts`

**Interfaces:**
- Produces in `src/server/runs/factory-managed/git-exec.ts`:
  - `export interface GitProbeResult { available: boolean; version: string | null; reasonCode: 'GIT_UNAVAILABLE' | null }`
  - `export function probeGit(options?: { ttlMs?: number; exec?: GitRunner }): Promise<GitProbeResult>` (parses `git --version`, requires `>= 2.38`, caches result for 60s)
  - `export interface GitAuth { username: string; token: string }`
  - `export function runGit(args: readonly string[], options: { cwd: string; auth?: GitAuth; env?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal }): Promise<{ stdout: string; stderr: string }>` (injects `GIT_TERMINAL_PROMPT=0`, disables hooks via `-c core.hooksPath=<emptyDir>`, and passes `auth` via `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_0`/`GIT_CONFIG_VALUE_0` (`http.extraHeader=Authorization: Basic ...`) in child env—never in argv, never written to `.git/config` or disk, and redacts any token from error messages).
- Produces in `src/server/runs/factory-managed/workspace.ts`:
  - `export function runBranchName(parentIssueNumber: number, runId: string): string` (`factory/issue-${parentIssueNumber}-${runId.slice(0, 8)}`)
  - `export interface WorkspaceValidation { ok: true; files: PullFile[] } | { ok: false; code: 'FORBIDDEN_PATH_MODIFIED' | 'WORKSPACE_ESCAPE'; paths: string[] }`
  - `export interface MergeCheckResult { baseSha: string; headSha: string; behindCount: number; hasConflicts: boolean; conflictedFiles: string[] }`
  - `export interface GitWorkspacePort`:
    - `ensureWorkspace(input: { runId: string; remoteUrl: string; defaultBranch: string; branchName: string; expectedHeadSha?: string | null; auth: GitAuth; signal?: AbortSignal }): Promise<{ workspacePath: string; relativePath: string; baseSha: string; headSha: string; diverged: boolean }>`
    - `resetToHead(workspacePath: string, expectedSha: string, signal?: AbortSignal): Promise<void>`
    - `validateChanges(workspacePath: string, signal?: AbortSignal): Promise<WorkspaceValidation>`
    - `diffFiles(workspacePath: string, baseSha: string, headSha: string, signal?: AbortSignal): Promise<PullFile[]>`
    - `readFile(workspacePath: string, relativePath: string, ref?: string, signal?: AbortSignal): Promise<string | null>`
    - `commitAll(input: { workspacePath: string; message: string; authorName: string; authorEmail: string; runId: string; signal?: AbortSignal }): Promise<{ sha: string; files: PullFile[] } | null>`
    - `push(input: { workspacePath: string; branchName: string; expectedSha: string; auth: GitAuth; signal?: AbortSignal }): Promise<{ sha: string }>`
    - `syncBaseAndTestMerge(input: { workspacePath: string; defaultBranch: string; branchName: string; auth: GitAuth; signal?: AbortSignal }): Promise<MergeCheckResult>`
    - `startConflictMerge(input: { workspacePath: string; defaultBranch: string; auth: GitAuth; signal?: AbortSignal }): Promise<{ baseSha: string; conflictedFiles: string[] }>`
    - `abortMergeIfActive(workspacePath: string, signal?: AbortSignal): Promise<void>`
    - `scanConflictMarkers(workspacePath: string, baseSha: string, headSha: string, signal?: AbortSignal): Promise<'clean' | 'present'>`
    - `isAncestor(workspacePath: string, ancestorSha: string, descendantSha: string, signal?: AbortSignal): Promise<boolean>`
    - `cleanup(workspacePath: string): Promise<void>`
  - `export function createGitWorkspacePort(options: { workspacesRoot: string }): GitWorkspacePort`

- [ ] **Step 1: Write failing tests for `git-exec.ts` and `workspace.ts` (including Review Focus items #1, #3, #4)**

In `git-exec.test.ts`:
- `probeGit` returns `available: true` for `git version 2.45.0`, returns `GIT_UNAVAILABLE` for `git version 2.37.1` or `ENOENT`.
- `runGit` passes `auth` only via `GIT_CONFIG_*` env vars (never in command args), never writes credentials to `.git/config`, and strips any token substring from thrown errors.

In `workspace.test.ts` (using real temporary bare Git repos on disk):
- `ensureWorkspace` clones `defaultBranch`, creates `factory/issue-42-<8chars>`, disables hooks (`core.hooksPath`), and sets `submodule.recurse=false`.
- **Review Focus #4 (dirty workspace reset):** after leaving untracked files and modified tracked files from a failed run, `resetToHead` restores a clean tree at `expectedSha`.
- **Review Focus #1 (symlink escape & forbidden paths):** `validateChanges` rejects changes to `.github/workflows/ci.yml`, `.git/config`, and a newly created symlink inside the workspace pointing outside `<workspacesRoot>` (`WORKSPACE_ESCAPE`).
- `commitAll` creates an owner-authored commit containing `Software-Factory-Run: <runId>` trailer and returns `null` when working tree is clean.
- `push` pushes `<expectedSha>:refs/heads/<branchName>` without `--force`.
- **Review Focus #3 (remote manual commit divergence):** when another clone pushes a commit to `factory/issue-42-<8chars>`, `ensureWorkspace` fast-forwards when `expectedHeadSha` is an ancestor and flags `diverged: true` if local and remote diverged, and `push` refuses non-fast-forward without force-pushing.
- `syncBaseAndTestMerge` + `startConflictMerge` + `scanConflictMarkers` accurately detect clean merges, real merge conflicts, present conflict markers (`<<<<<<<`), and clean post-resolution trees.
- `cleanup` removes `<workspacesRoot>/<runId>` and refuses any path outside `workspacesRoot`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/runs/factory-managed/git-exec.test.ts src/server/runs/factory-managed/workspace.test.ts`
Expected: FAIL with modules not found.

- [ ] **Step 3: Implement `git-exec.ts` and `workspace.ts`**

Use `node:child_process` `execFile('git', ...)` with `shell: false`, an empty hooks directory created under `workspacesRoot/.empty-hooks` (`mode: 0o700`), `git merge-tree --write-tree` for non-destructive conflict checks, and `lstatSync`/`realpathSync` containment checks for every modified/untracked path in `validateChanges`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/runs/factory-managed/git-exec.test.ts src/server/runs/factory-managed/workspace.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/server/runs/factory-managed/git-exec.ts src/server/runs/factory-managed/git-exec.test.ts src/server/runs/factory-managed/workspace.ts src/server/runs/factory-managed/workspace.test.ts
git commit -m "feat(factory-managed): add GitWorkspacePort and memory-authenticated git runner"
```

---

### Task 4: SDK Permission Guard & `LocalSessionSupervisor`

**Files:**
- Create: `src/server/runs/factory-managed/permission-guard.ts`, `src/server/runs/factory-managed/permission-guard.test.ts`
- Create: `src/server/runs/factory-managed/local-sessions.ts`, `src/server/runs/factory-managed/local-sessions.test.ts`

**Interfaces:**
- Consumes: Task 1 (`RunStore` local turn methods), `src/server/identity/copilot-runtime.ts` (`createSdk`), `src/server/persistence/task-usage.ts` (`readCopilotUsage`), `src/server/runs/costs.ts` (`captureCost`, `costObservationMarker`).
- Produces in `src/server/runs/factory-managed/permission-guard.ts`:
  - `export function createPermissionGuard(workspaceRoot: string): (request: PermissionRequest) => PermissionRequestResult`
    - `read` / `write`: resolves real canonical path (`realpathSync` on existing ancestor + remaining segments) and requires it to be inside canonical `workspaceRoot`; denies `.git/**` and `.github/workflows/**` writes (`{ kind: 'denied-by-rules' }`).
    - `mcp` / `url`: always `{ kind: 'denied-by-rules' }`.
    - `shell`: best-effort command-text filter denying `git push`, `git remote`, `git config --global`, credential helpers, and direct `.git/` or `.github/workflows/` mutation patterns; allows workspace build/test/lint commands.
- Produces in `src/server/runs/factory-managed/local-sessions.ts`:
  - `export interface LocalTurnLaunch { runId: string; sessionRowId: string; pieceId: string | null; passKind: LocalPassKind; workspacePath: string; model: string; reasoningEffort: string | null; prompt: string; copilotToken: () => Promise<string> }`
  - `export interface LocalSessionSupervisor`:
    - `enqueue(input: LocalTurnLaunch): void` (idempotent by `sessionRowId`; respects `maxConcurrent = 2`, max 1 per `runId`, FIFO queue; runs asynchronously off tick loop)
    - `isLive(sessionRowId: string): boolean`
    - `abortForRun(runId: string): Promise<void>`
    - `abortAll(): Promise<void>`
    - `recoverInterrupted(): number` (marks orphaned `queued`/`running` turns with no live handle as `failed` / `LOCAL_SESSION_INTERRUPTED`, retires active session rows, returns count)
  - `export function createLocalSessionSupervisor(deps: { store: RunStore; createClient?: LocalClientFactory; maxConcurrent?: number; turnTimeoutMs?: number; now?: () => number }): LocalSessionSupervisor`

- [ ] **Step 1: Write failing tests for `permission-guard.ts` and `local-sessions.ts` (including Review Focus item #1)**

In `permission-guard.test.ts`:
- Allows `read`/`write` inside `workspaceRoot` (`src/index.ts`).
- **Review Focus #1:** Denies `../credentials.sqlite`, absolute paths outside `workspaceRoot`, symlinks inside `workspaceRoot` targeting an outside file, `.git/HEAD`, and `.github/workflows/ci.yml`.
- Denies `mcp` and `url` requests.
- Allows `npm test` / `npx vitest run` shell commands; denies `git push origin main`, `git remote set-url`, and commands targeting `.github/workflows/`.

In `local-sessions.test.ts` (with fake `LocalClientFactory`):
- `enqueue` starts turn asynchronously (returns immediately without awaiting turn completion), streams deduplicated category-only `run_activity` labels (`Edited files`, `Ran a command`, `Searched`, `Used a tool`) with zero prompt/content leakage, captures `session.rpc.usage.getMetrics()` into `run_sessions` (`usageSource: 'sdk'`) and `run_cost_checkpoints`, sets `run_local_turns.status = 'completed'`, and calls `store.schedule(runId, now())`.
- Enforces `maxConcurrent = 2` (3rd queued turn waits FIFO until one of the first 2 finishes) and at most 1 active turn per run.
- Stripped child env passed to `createClient` omits `FACTORY_*`, `GITHUB_TOKEN`, and vault vars, sets `useLoggedInUser: false`, `mode: 'empty'`, `logLevel: 'none'`, and disables repo MCP/hooks/custom agents.
- Enforces `turnTimeoutMs` (marks `status = 'timed_out'`, `errorCode = 'LOCAL_SESSION_TIMEOUT'`, force-stops client).
- `abortForRun` aborts running SDK session and removes queued turns, marking `status = 'aborted'`.
- `recoverInterrupted` marks DB `running`/`queued` turns with no live handle as `failed` (`LOCAL_SESSION_INTERRUPTED`) and retires their active session rows.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/runs/factory-managed/permission-guard.test.ts src/server/runs/factory-managed/local-sessions.test.ts`
Expected: FAIL with modules not found.

- [ ] **Step 3: Implement `permission-guard.ts` and `local-sessions.ts`**

Implement canonical path containment (handling non-existent target files by resolving the deepest existing parent directory via `realpathSync`), category mapping matching `src/server/runs/copilot/sessions.ts`, and `session.sendAndWait({ prompt }, turnTimeoutMs)` with `AbortController` + `session.abort()` + `client.forceStop()` in `finally`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/runs/factory-managed/permission-guard.test.ts src/server/runs/factory-managed/local-sessions.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/server/runs/factory-managed/permission-guard.ts src/server/runs/factory-managed/permission-guard.test.ts src/server/runs/factory-managed/local-sessions.ts src/server/runs/factory-managed/local-sessions.test.ts
git commit -m "feat(factory-managed): add SDK permission guard and async LocalSessionSupervisor"
```

---

### Task 5: Local SDK Instruction Renderer & Visual Evidence Publisher

**Files:**
- Create: `src/server/runs/factory-managed/instructions.ts`, `src/server/runs/factory-managed/instructions.test.ts`
- Create: `src/server/runs/factory-managed/visual-evidence.ts`, `src/server/runs/factory-managed/visual-evidence.test.ts`

**Interfaces:**
- Consumes: `src/server/instructions/blueprint.ts` (`renderInstruction`, `TransportProfile`), `plan-v2.ts`, `verdict-v2.ts`, `src/server/repositories/attachment-image-validation.ts` (`validateAttachmentImage`), `src/server/repositories/artifact-attachments.ts` / `ArtifactGitHubService`, Task 2 (`PullRequestHostPort.updatePull`, `update_pull_body` effect).
- Produces in `src/server/runs/factory-managed/instructions.ts`:
  - `export const localSdkProfile: TransportProfile` (`id: 'factory_local_sdk'`, `prefix: ''`, `maxBytes: 262_144`, `reserveBytes: 1_024`, `neutralizeText: (t) => t`)
  - `export type LocalInstructionSpec` (discriminated union covering `planner_initial`, `planner_revise`, `planner_fix`, `planner_replan`, `implement_piece`, `review_piece`, `fix_piece`, `resolve_conflicts`, `fix_visual_evidence` — mirroring `GitHubInstructionSpec` fields plus workspace-specific rules: run local build/tests, never run `git push`/`git remote`, stage before/after screenshots + `manifest.json` under `.software-factory/visual-evidence/` when visual evidence is required).
  - `export function renderLocalInstruction(spec: LocalInstructionSpec): RenderInstructionResult`
- Produces in `src/server/runs/factory-managed/visual-evidence.ts`:
  - `export const visualEvidenceStagingDir = '.software-factory/visual-evidence'`
  - `export interface VisualEvidenceUploader { upload(input: { requesterId: string; connectionId: string; runId: string; key: string; bytes: Buffer; mimeType: AttachmentMimeType; displayName: string }): Promise<{ url: string }> }`
  - `export type VisualEvidencePublishResult = { status: 'none' } | { status: 'published'; body: string } | { status: 'pending' } | { status: 'failed'; reason: string }`
  - `export function publishStagedVisualEvidence(ctx: LocalPhaseContext, pull: PullInfo): Promise<VisualEvidencePublishResult>` (always cleans up `.software-factory/visual-evidence/` in `finally` so binary screenshots never enter git staging).

- [ ] **Step 1: Write failing tests for `instructions.ts` and `visual-evidence.ts` (including Review Focus item #5)**

In `instructions.test.ts`:
- Renders all 9 pass variants via `renderLocalInstruction` with zero `@copilot` prefix, `<untrusted-data>` fencing around issue body / feedback / custom instructions, `plan-v2` / `verdict-v2` output contracts, and explicit "do not run `git push`" + `.software-factory/visual-evidence/manifest.json` instructions when `visualEvidence: true`.

In `visual-evidence.test.ts`:
- Returns `{ status: 'none' }` when `.software-factory/visual-evidence/` does not exist.
- Valid `manifest.json` with valid before/after PNGs validates images with `validateAttachmentImage`, uploads both via `VisualEvidenceUploader`, deletes `.software-factory/visual-evidence/`, neutralizes captions via `neutralizeGitHubText`, and updates `pull.body` via `update_pull_body` ledger effect embedding `## Before and after` + commit-pinned URLs + deterministic `<!-- software-factory:run=... -->` marker.
- **Review Focus #5:** Rejects manifest file paths traversing outside `.software-factory/visual-evidence/` (e.g., `../../secret.png`), rejects corrupt/invalid image bytes, returns `{ status: 'failed' }` when uploader throws (artifact branch unavailable/drifted), and **always** deletes `.software-factory/visual-evidence/` so binary files are never left in the workspace for git commit.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/runs/factory-managed/instructions.test.ts src/server/runs/factory-managed/visual-evidence.test.ts`
Expected: FAIL with modules not found.

- [ ] **Step 3: Implement `instructions.ts` and `visual-evidence.ts`**

Validate `manifest.json` with TypeBox (`{ before: { path, alt }, after: { path, alt } }`), verify each resolved image path stays inside `<workspacePath>/.software-factory/visual-evidence/`, pass bytes through `validateAttachmentImage`, replace/append `## Before and after` in `pull.body` safely, and remove the staging directory in `finally`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/runs/factory-managed/instructions.test.ts src/server/runs/factory-managed/visual-evidence.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/server/runs/factory-managed/instructions.ts src/server/runs/factory-managed/instructions.test.ts src/server/runs/factory-managed/visual-evidence.ts src/server/runs/factory-managed/visual-evidence.test.ts
git commit -m "feat(factory-managed): add local SDK instruction renderer and visual-evidence publisher"
```

---

### Task 6: Factory-Managed Planning & Watch Phases

**Files:**
- Create: `src/server/runs/factory-managed/context.ts`
- Create: `src/server/runs/factory-managed/planning.ts`, `src/server/runs/factory-managed/planning.test.ts`
- Create: `src/server/runs/factory-managed/watch.ts`, `src/server/runs/factory-managed/watch.test.ts`

**Interfaces:**
- Consumes: Tasks 1–5 (`RunStore`, `EffectsRunner`, `PullRequestHostPort`, `GitWorkspacePort`, `LocalSessionSupervisor`, `renderLocalInstruction`, `validatePlanDocuments`, `classifyChanges`, `documentPaths`, `visualEvidenceProblem`).
- Produces in `src/server/runs/factory-managed/context.ts`:
  - `export interface LocalPhaseContext` (bundles `run`, `host: PullRequestHostPort`, `workspace: GitWorkspacePort`, `supervisor: LocalSessionSupervisor`, `store`, `effects`, `visualUploader`, `gitAuth`, `copilotToken`, `remoteUrl`, `author`, `now`, `newId`, `signal`, `visualEvidenceEnabled`).
- Produces in `src/server/runs/factory-managed/planning.ts`:
  - `export async function factoryPlanning(ctx: LocalPhaseContext): Promise<void>`
- Produces in `src/server/runs/factory-managed/watch.ts`:
  - `export async function watchLocalPull(ctx: LocalPhaseContext): Promise<Watched>`
  - `export async function factoryWatch(ctx: LocalPhaseContext): Promise<void>`

- [ ] **Step 1: Write failing tests for `planning.ts` and `watch.ts` (including Review Focus item #2)**

In `planning.test.ts`:
- Initial planning: provisions workspace on `factory/issue-<N>-<short-id>`, enqueues local planner session (`planner_initial`) with `run.planner.model` + `reasoningEffort`.
- On turn completion with valid `docs/plans/issue-<N>/{plan.md, adr.md}`: validates locally via `validatePlanDocuments`, rejects forbidden paths, commits as owner, persists `result_sha`, runs `push_branch`, runs `create_pull` (`draft: true`, `Closes #<N>` + marker), sets `run.pull`, appends revision (`headSha`, `outsideFiles`), transitions to `awaiting_approval`.
- Invalid plan triggers exactly 1 automatic `planner_fix` pass; second failure holds `needs_attention` (`PLAN_INVALID`).
- Owner `request_changes` triggers `planner_revise` on the existing workspace/PR, commits, pushes, appends next revision (up to 3).
- **Review Focus #2 (restart between local commit and remote push/PR):** when `run_local_turns` has `status = 'completed'` and `result_sha` already set (push or `create_pull` had not yet confirmed before restart), `factoryPlanning` resumes `push_branch` / `create_pull` directly without calling `supervisor.enqueue()`.
- Asserts zero calls to `ports.tasks`, `assignCopilot`, `@copilot` comments, or `requestCopilotReview`.

In `watch.test.ts`:
- Merged PR transitions to `completed` and calls `workspace.cleanup()`; closed unmerged PR holds `PULL_CLOSED` and marks workspace `retained` (24h).
- Open PR in `ready_for_review` with base drift or dirty mergeability transitions to `resolving_conflicts` (matching `githubWatch`).

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/runs/factory-managed/planning.test.ts src/server/runs/factory-managed/watch.test.ts`
Expected: FAIL with modules not found.

- [ ] **Step 3: Implement `context.ts`, `planning.ts`, and `watch.ts`**

Persist `result_sha` immediately after `workspace.commitAll()` so `push_branch` and `create_pull` retries are idempotent and never re-invoke the LLM. Use `classifyChanges(files, run.parentIssueNumber).other.length` for `outsideFiles` parity.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/runs/factory-managed/planning.test.ts src/server/runs/factory-managed/watch.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/server/runs/factory-managed/context.ts src/server/runs/factory-managed/planning.ts src/server/runs/factory-managed/planning.test.ts src/server/runs/factory-managed/watch.ts src/server/runs/factory-managed/watch.test.ts
git commit -m "feat(factory-managed): implement local planning and PR watch phases"
```

---

### Task 7: Factory-Managed Pieces Phase (Implement, Local Review & Fix Rounds)

**Files:**
- Create: `src/server/runs/factory-managed/pieces.ts`, `src/server/runs/factory-managed/pieces.test.ts`

**Interfaces:**
- Consumes: Tasks 1–6 (`LocalPhaseContext`, `pieceOrder`, `validateReviewDocument`, `reviewPath`, `classifyChanges`, `nextReviewStep`, `readChecks`, `publishStagedVisualEvidence`, `watchLocalPull`), Task 8 callback (`onAllPiecesReady: (ctx, pull) => Promise<void>`).
- Produces in `src/server/runs/factory-managed/pieces.ts`:
  - `export async function factoryPieces(ctx: LocalPhaseContext, onAllPiecesReady: (ctx: LocalPhaseContext, pull: PullInfo) => Promise<void>): Promise<void>`

- [ ] **Step 1: Write failing tests for `pieces.ts` (including Review Focus items #3 & #4)**

In `pieces.test.ts`:
- Sequential piece ordering (`pieceOrder`): implements piece 1 using `run.implementer.model` + `reasoningEffort`, validates diff locally (blocks `implementer_failed` on empty diff or forbidden paths; adds `planChanged` note if plan docs touched), commits, pushes via `push_branch`, updates `run.pull.headSha`, moves piece to `in_review`.
- Local review pass (`review_piece`): runs local reviewer with `run.reviewer.model` + `reasoningEffort` writing `docs/plans/issue-<N>/reviews/piece-<id>-round-<r>.md`; if reviewer modifies any file outside the review doc, discards/uses up a round (`reviewChangedCode`) without pushing code changes; valid `approve` verdict + passing checks moves piece to `ready` with **zero** GitHub Copilot Code Review API calls.
- `changes_requested` verdict or failing CI checks launches local `fix_piece` pass (up to `runLimits.maxReviewRounds = 2`), returning piece to `in_review` on push; when out of rounds, marks piece `ready` with `openFindings`.
- **Review Focus #3 (remote manual commit divergence):** if `ensureWorkspace` reports `diverged: true` before starting a piece pass, holds piece with clear actionable note rather than force-pushing or overwriting.
- **Review Focus #4 (dirty workspace before retry):** when retrying a piece after a failed/timed-out implementer turn, calls `workspace.resetToHead` before enqueuing the replacement session.
- When all pieces are `ready`/`skipped`, invokes `onAllPiecesReady(ctx, pull)`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/runs/factory-managed/pieces.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `pieces.ts`**

Reuse `pieceOrder`, `pieceNotes`, `classifyChanges`, `reviewPath`, `validateReviewDocument`, `nextReviewStep`, and `readChecks` (adapting `readChecks` to accept `PullRequestHostPort` or compatible `ctx.ports.github`). Publish any staged visual evidence before committing `implement_piece` / `fix_piece` changes.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/runs/factory-managed/pieces.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/server/runs/factory-managed/pieces.ts src/server/runs/factory-managed/pieces.test.ts
git commit -m "feat(factory-managed): implement sequential pieces, local review, and fix rounds"
```

---

### Task 8: Factory-Managed Conflict Resolution & Visual Evidence Recovery

**Files:**
- Create: `src/server/runs/factory-managed/conflicts.ts`, `src/server/runs/factory-managed/conflicts.test.ts`

**Interfaces:**
- Consumes: Tasks 1–6 (`LocalPhaseContext`, `workspace.syncBaseAndTestMerge`, `workspace.startConflictMerge`, `workspace.scanConflictMarkers`, `workspace.isAncestor`, `publishStagedVisualEvidence`, `visualEvidenceProblem`, `watchLocalPull`, `classifyMergeability`).
- Produces in `src/server/runs/factory-managed/conflicts.ts`:
  - `export async function enterFactoryConflictStage(ctx: LocalPhaseContext, pull: PullInfo): Promise<void>`
  - `export async function factoryConflicts(ctx: LocalPhaseContext): Promise<void>`
  - `export async function recoverFactoryVisual(ctx: LocalPhaseContext): Promise<void>`

- [ ] **Step 1: Write failing tests for `conflicts.ts`**

In `conflicts.test.ts`:
- `enterFactoryConflictStage`: when `syncBaseAndTestMerge` reports `hasConflicts: false` and `classifyMergeability(pull) === 'clean'`, records `outcome: 'skipped'`, validates visual evidence, and transitions directly to `ready_for_review`.
- When conflicts exist: transitions to `resolving_conflicts`, calls `startConflictMerge`, enqueues local `resolve_conflicts` session with `run.merger.model` (falling back to `run.implementer.model` if `'auto'`) + `reasoningEffort`.
- On turn completion: scans local conflict markers (`scanConflictMarkers`), verifies `baseSha` is an ancestor of committed head, pushes via `push_branch`, validates required checks, marks attempt + stage `resolved`, checks visual evidence, and transitions to `ready_for_review`.
- Conflict markers remaining or failed session retries automatically up to `stage.maxAttempts` (3), then holds `needs_attention` (`CONFLICT_MARKERS_PRESENT` / `CONFLICT_RESOLUTION_FAILED`); owner `retry_conflicts` with guidance launches an owner-triggered attempt cleanly.
- `recoverFactoryVisual`: runs local `fix_visual_evidence` session, publishes staged screenshots to artifact branch via `publishStagedVisualEvidence`, re-checks `visualEvidenceProblem()`, and transitions back to `working` once valid.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/runs/factory-managed/conflicts.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `conflicts.ts`**

Mirror `github-managed/conflicts.ts`'s `ConflictStageRecord` / `ConflictAttemptRecord` state updates and error codes (`CONFLICT_RESOLUTION_FAILED`, `CONFLICT_MARKERS_PRESENT`, `CONFLICT_BASE_NOT_CONTAINED`, `CONFLICT_CHECKS_FAILED`, `CONFLICT_CHECKS_BLOCKED`, `CONFLICT_RESOLUTION_TIMEOUT`) so `ConflictRecovery.svelte` and `RunDetailPage.svelte` work identically.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/runs/factory-managed/conflicts.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/server/runs/factory-managed/conflicts.ts src/server/runs/factory-managed/conflicts.test.ts
git commit -m "feat(factory-managed): implement local conflict resolution and visual evidence recovery"
```

---

### Task 9: Capabilities, Engine Wiring, Commands, Cost Hydration & Retiring Dormant Cloud-Session Code

**Files:**
- Modify: `src/server/runs/capabilities.ts`, `src/server/runs/capabilities.test.ts`
- Modify: `src/server/runs/states.ts`, `src/server/runs/states.test.ts`
- Modify: `src/server/runs/commands.ts`, `src/server/runs/commands.test.ts`
- Modify: `src/server/runs/engine.ts`, `src/server/runs/engine.test.ts`
- Modify: `src/server/runs/hydrate-costs.ts`, `src/server/runs/hydrate-costs.test.ts`
- Modify: `src/server/runs/access.ts`, `src/server/runs/access.test.ts`, `src/server/runs/pull-checks.test.ts`, `src/server/runs/proofs/prove-team-runs.ts`, `src/server/runs/proofs/prove-team-runs.test.ts`
- Modify: `src/server/runs/module.ts`, `src/server/runs/module.test.ts`
- Modify: `src/server/identity/portal.ts`, `src/server/main.ts`
- Delete: `src/server/runs/phases/{planning,filing,implementing,reviewing}.{ts,test.ts}`, `src/server/runs/work-modes.{ts,test.ts}`, `src/server/runs/copilot/sessions.{ts,test.ts}`, `src/server/runs/turns.ts`

**Interfaces:**
- Consumes: Tasks 1–8 (`probeGit`, `createGitWorkspacePort`, `createLocalSessionSupervisor`, `toPullRequestHostPort`, `factoryPlanning`, `factoryPieces`, `factoryConflicts`, `factoryWatch`, `recoverFactoryVisual`).
- Produces:
  - `capabilities.ts`: real precondition probing for `factory_managed` (`canPush`, `contents: write`, `pull_requests: write`, `issues: read`, `checks: read`, `statuses: read`, valid Copilot account, `probeGit()`); `admit()` accepts `factory_managed` with `planner`, `implementer`, `reviewer` (+ `sameFamily`), `merger` models and `reasoningEffort`; `start.available` is `true` when either mode is available.
  - `access.ts`: exposes `openLocal(run, signal)` returning `{ host, gitAuth, copilotToken, remoteUrl, author }` without instantiating `AgentTasksPort` or cloud `SessionPort`.
  - `engine.ts`: dispatches `factory_managed` runs to `factoryPlanning` / `factoryPieces` / `factoryConflicts` / `factoryWatch` / `recoverFactoryVisual`; `reauthorized()` skips `ports.tasks` for `factory_managed`; `stop()` calls `supervisor.abortForRun(run.id)` + workspace cleanup; `recoverInterrupted()` calls `supervisor.recoverInterrupted()` and sweeps expired workspaces (`store.expiredWorkspaces(now())`).
  - `portal.ts` / `module.ts`: passes `dataDir` (workspaces under `join(dataDir, 'workspaces')`) and `ArtifactStore` uploader into `createRuns`.

- [ ] **Step 1: Write failing tests for capabilities, commands, states, engine, and cost hydration (including Review Focus item #2)**

- `capabilities.test.ts`: `factory_managed` is `available: true` even when `copilotAssignable() === false` (and `github_managed` is unavailable); returns `GIT_UNAVAILABLE` when `probeGit` reports unavailable; `admit()` admits `factory_managed` with 4 distinct models + reasoning efforts and computes `reviewer.sameFamily`.
- `states.test.ts` & `commands.test.ts`: `retryConflicts`, `retryVisualEvidence`, `approved()` → `working`, and `retryPiece()` → `pending` work for `factory_managed`.
- `engine.test.ts`: full end-to-end tick test driving a `factory_managed` run through `planning` → `awaiting_approval` → `working` → `resolving_conflicts` → `ready_for_review`, plus `reauthorized()`, `stop()`, and **Review Focus #2** `recoverInterrupted()` test, asserting **zero** calls to `ports.tasks`.
- `hydrate-costs.test.ts`: skips `ports.tasks.task` completely for `factory_managed` sessions.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/runs/capabilities.test.ts src/server/runs/states.test.ts src/server/runs/commands.test.ts src/server/runs/engine.test.ts src/server/runs/hydrate-costs.test.ts`
Expected: FAIL on `CLOUD_SESSIONS_UNAVAILABLE` and old `phases/` routing.

- [ ] **Step 3: Wire `factory-managed/` into capabilities, states, commands, access, engine, hydrate-costs, module, and portal; retire dormant cloud-session files**

Update all wiring cleanly, pass `workspacesRoot = join(dataDir, 'workspaces')` and `visualUploader` (wrapping `ArtifactAttachmentService` / `ArtifactGitHubService`) from `portal.ts` into `createRuns`, hook `supervisor.abortAll()` into server shutdown (`portal.close()`), and remove the obsolete cloud-session `phases/`, `work-modes.ts`, `copilot/sessions.ts`, and `turns.ts` files (updating any remaining imports/tests in `src/server/runs/`).

- [ ] **Step 4: Run server runs test suite to verify everything passes**

Run: `npx vitest run src/server/runs/ src/server/http/routes.test.ts src/server/identity/portal.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add -A src/server/runs src/server/identity/portal.ts src/server/main.ts
git commit -m "feat(runs): wire factory-managed local SDK orchestrator and retire cloud-session path"
```

---

### Task 10: Svelte 5 Portal UI Updates

**Files:**
- Modify: `src/web/runs/RunLaunch.svelte`, `src/web/runs/RunLaunch.test.ts`
- Modify: `src/web/work/CustomRunDialog.svelte`, `src/web/work/CustomRunDialog.test.ts`
- Modify: `src/web/runs/RunView.svelte`, `src/web/runs/RunView.test.ts`
- Modify: `src/web/runs/RunDetailPage.svelte`, `src/web/runs/RunDetailPage.test.ts`
- Modify: `src/web/runs/labels.ts`, `src/web/runs/labels.test.ts`
- Modify: `src/web/information/RuntimeSwitchyard.svelte`, `src/web/information/information-content.ts`, `src/web/information/information-content.test.ts`

**Interfaces:**
- Consumes: Task 9 (`runOptions`, `startRun`, `runDetail`, `runPull` API contracts).
- Produces:
  - `labels.ts`: `reasonText` entries for `GIT_UNAVAILABLE`, `LOCAL_SESSION_TIMEOUT`, `LOCAL_SESSION_INTERRUPTED`, `WORKSPACE_ERROR`, `FORBIDDEN_PATH_MODIFIED`; `workModeText` / `RunLaunch` label `Factory-managed (local SDK)`.
  - `CustomRunDialog.svelte`: runtime selector (`github_managed` vs `factory_managed`) when both are available, submitting planner/implementer/reviewer/merger defaults or chosen models for `factory_managed`.
  - `RunView.svelte` / `RunDetailPage.svelte`: renders local SDK sessions cleanly when `session.url === null` (`Local SDK` indicator + model + state + live activity without broken external links).

- [ ] **Step 1: Write failing Vitest browser-mode UI tests**

- `RunLaunch.test.ts`: selects `factory_managed` when available (including when `github_managed` is unavailable), renders planner/implementer/reviewer/merger model pickers and submits a `factory_managed` `startRun` payload.
- `CustomRunDialog.test.ts`: allows switching between `github_managed` and `factory_managed` when both are available and launches a `factory_managed` run with custom instructions.
- `RunView.test.ts` & `RunDetailPage.test.ts`: displays a `factory_managed` run with `session.url === null` showing `Local SDK`, model name, live state, conflict recovery, and merge controls without rendering an empty anchor.
- `labels.test.ts` & `information-content.test.ts`: asserts readable copy for all new reason codes and updated Factory-managed runtime capability description.

- [ ] **Step 2: Run UI tests to verify they fail**

Run: `npx vitest run --config vitest.ui.config.ts src/web/runs/RunLaunch.test.ts src/web/work/CustomRunDialog.test.ts src/web/runs/RunView.test.ts src/web/runs/RunDetailPage.test.ts src/web/runs/labels.test.ts src/web/information/information-content.test.ts`
Expected: FAIL on missing labels, mode selector, and local session rendering.

- [ ] **Step 3: Implement the Svelte UI updates**

Update `RunLaunch.svelte`, `CustomRunDialog.svelte`, `RunView.svelte`, `RunDetailPage.svelte`, `labels.ts`, `RuntimeSwitchyard.svelte`, and `information-content.ts`.

- [ ] **Step 4: Run UI tests and `svelte-check` to verify they pass**

Run: `npx vitest run --config vitest.ui.config.ts src/web/runs/ src/web/work/ src/web/information/ && npx svelte-check --tsconfig ./tsconfig.web.json`
Expected: PASS, 0 errors.

- [ ] **Step 5: Commit**

```bash
git add src/web/runs src/web/work src/web/information
git commit -m "feat(web): support factory-managed local SDK runs in launch, detail, and info views"
```

---

### Task 11: Container Packaging, ADRs, and Architecture Documentation

**Files:**
- Modify: `Containerfile`, `.containerignore`
- Create: `docs/adr/0027-factory-managed-local-sdk-orchestrator.md`
- Modify: `docs/adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md`, `docs/adr/README.md`
- Modify: `docs/architecture/runtime-capability-matrix.md`, `docs/architecture/threat-model.md`, `docs/architecture/data-model.md`
- Modify: `docs/architecture/diagrams/l2-issue-to-pr-factory-managed.md`, `docs/architecture/diagrams/s6-factory-managed-run.md`

**Interfaces:**
- Consumes: All file paths added/removed in Tasks 1–10.

- [ ] **Step 1: Update `Containerfile` and `.containerignore`**

Add `git` to the `apt-get install` line in `Containerfile`. In `.containerignore`, add `!src/server/persistence/20261210150000-runs-factory-managed-local.sql`, add the `!src/server/runs/factory-managed/` + `src/server/runs/factory-managed/**` pair and every individual `!src/server/runs/factory-managed/<file>` allowlist line, and remove allowlist lines for retired cloud-session files.

- [ ] **Step 2: Write ADR 0027 and update ADR 0010, ADR index, capability matrix, threat model, data model, and Mermaid diagrams**

- Create `docs/adr/0027-factory-managed-local-sdk-orchestrator.md` (`status: proposed`, `supersedes: ["0013"]`, `amends: ["0010"]`) documenting local SDK full-phase parity, workspace shell execution trust boundary (AR7), `GitWorkspacePort` / `PullRequestHostPort` seams, and `ArtifactStore` visual-evidence upload.
- Update `docs/adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md` (`amended_by` + capability table), `docs/adr/README.md`, `docs/architecture/runtime-capability-matrix.md`, `docs/architecture/threat-model.md` (AR7), `docs/architecture/data-model.md` (`run_workspaces`, `run_local_turns`, `run_effects`), and Mermaid diagrams `l2-issue-to-pr-factory-managed.md` and `s6-factory-managed-run.md`.

- [ ] **Step 3: Verify `.containerignore` covers every file under `src/`**

Run: `git status --short` and verify via a quick Node check that every committed file under `src/` (excluding tests only if not already allowlisted—match existing `.containerignore` convention) is included.
Expected: No missing allowlist entries.

- [ ] **Step 4: Commit**

```bash
git add Containerfile .containerignore docs/adr docs/architecture
git commit -m "docs(adr): record ADR 0027 factory-managed local SDK orchestrator and update packaging"
```

---

### Task 12: Live Local SDK Proof & Full Verification Gate

**Files:**
- Create: `scripts/prove-factory-managed.sh`

**Interfaces:**
- Consumes: Tasks 1–11 (complete server, UI, build, and packaging).

- [ ] **Step 1: Create `scripts/prove-factory-managed.sh`**

Write a clean Bash proof script (matching `scripts/prove-team-runs.sh` style) that creates a disposable local bare Git repo + working clone, runs a live `@github/copilot-sdk` 1.0.34 local session through `createPermissionGuard` + `LocalSessionSupervisor` with file + workspace shell tools, verifies permission denials (path escape, `.git/`, `.github/workflows/`, `mcp`, `url`), verifies an allowed file edit + shell check, and prints non-secret SDK usage metrics (`session.rpc.usage.getMetrics()`).

- [ ] **Step 2: Run full typecheck, build, and coverage gates on Node 24.22.3**

Run:
- `node -v` (confirm `v24.22.3`)
- `npm run check`
- `npm run coverage`
- `npm run build`
Expected: `tsc` and `svelte-check` exit 0; all server and UI Vitest tests pass with >= 95% lines/statements/branches/functions coverage; `npm run build` succeeds.

- [ ] **Step 3: Run Playwright browser E2E suite**

Run: `npm run test:browser`
Expected: PASS.

- [ ] **Step 4: Commit proof script (and any final fixes)**

```bash
git add scripts/prove-factory-managed.sh
git commit -m "test(factory-managed): add live local SDK session proof script"
```
