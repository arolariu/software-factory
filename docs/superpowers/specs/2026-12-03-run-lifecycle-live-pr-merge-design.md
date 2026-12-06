# GitHub-Managed Run Lifecycle, Live PR Details, and In-Portal Merge

**Date:** 2026-12-03
**Branch:** `feat/control-room-ui`
**Related ADRs:** [ADR 0005](../../adr/0005-how-the-parts-connect.md), [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md), [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md) (amended by proposed ADR 0026), [ADR 0012](../../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) (amended by proposed ADR 0026), [ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md), [ADR 0021](../../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md), [ADR 0026](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md) (proposed)

## 1. Intent and Why

Live testing of a GitHub-managed run (issue `#32` → draft PR `#33`) exposed four connected defects that prevented the run from advancing beyond `Planning` and left the Run detail tabs incomplete:

1. **Agent-task schema rejection:** GitHub's `GET /agents/repos/{owner}/{repo}/tasks` endpoint returns `"global_id": ""` (empty string) on pull artifacts alongside the numeric REST pull ID (`"id": 5635298683`). `src/server/runs/github/agent-tasks.ts` required `global_id` to have `minLength: 1` and called GraphQL whenever `global_id !== undefined`, causing every worker tick to throw `PROVIDER_ERROR` and retry silently every 20 s.
2. **Missing session usage and model metadata:** GitHub's list endpoint (`GET /agents/repos/.../tasks`) returns `"session_count"` without `"sessions[]"`, whereas the single-task endpoint (`GET /agents/repos/.../tasks/{id}`) returns `"sessions[]"` with `usage` (`ai_credits` / `premium_requests`), resolved `model` (e.g., `sweagent-capi:claude-sonnet-5.5`), and `error`. Newly discovered or freshly completed tasks in `copilot-sessions.ts` could transition to `ended` using only the list summary, dropping credits and actual model names from the **Cost** and **Sessions** tabs.
3. **Passive "Check GitHub status" button:** Clicking **Check GitHub status** in `RunDetailPage.svelte` only re-read SQLite (`GET /api/runs/:runId`) without waking the run engine, and repeated worker tick failures were logged only to `console.error` rather than surfaced in `run_activity`.
4. **Incomplete draft PR visibility and off-portal merge:** The Run detail page showed only a PR number link without live draft/mergeability/branch/checks/file details or inline `plan.md`/`adr.md` previews, and completing the **Merge** stage required leaving Software Factory for GitHub.

The goal is a reliable, end-to-end in-portal loop (**Plan → Approve → Build → Review → Resolve conflicts → Merge**) where every Run tab (**Pieces**, **Plan**, **Sessions**, **Activity**, **Cost**) is populated from real GitHub data and the owner can inspect the PR and merge it directly from Software Factory.

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- Unblock GitHub agent-task pull artifact resolution when `global_id` is empty, null, or omitted.
- Hydrate full task session details (`usage`, resolved `model`, `error`) via `GET /agents/repos/.../tasks/{id}` so **Cost** and **Sessions** always reflect real GitHub measurements.
- Allow the owner to trigger an immediate GitHub poll from the Run page (`POST /api/runs/:runId/refresh`) and surface safe, deduplicated diagnostic notes in **Activity** when polling fails.
- Expose live PR details and plan/ADR documents on demand (`GET /api/runs/:runId/pull`) and display them in the Run header, **Plan** tab, and **Merge** card.
- Support explicit, owner-clicked, ledger-backed in-portal merging (`POST /api/runs/:runId/merge`) with method selection (`squash`, `merge`, `rebase`) that marks a draft PR ready if needed, merges by expected head SHA, reconciles uncertain outcomes, and moves the run to `completed`.
- Emit a `merge_ready` (`Ready to merge`) decision item in `control-room.ts` when a run is in `ready_for_review` with an open PR so it surfaces in Overview/TopBar **Needs you** and drives the Merge card in `RunDetailPage.svelte`.
- Add proposed **ADR 0026** (`docs/adr/0026-owner-initiated-in-portal-pull-request-merge.md`, listed in `docs/adr/README.md`) amending accepted ADR 0011 rule 7 and proposed ADR 0012 rules 17 & 22 to authorize explicit owner-clicked merges through the effect ledger.

### Non-Goals
- Automatic merging or auto-approval without an explicit owner click (ADR 0011).
- Changes to BYOC runners, factory-managed local SDK sessions, or Azure DevOps runs.
- Adding feature flags, opt-in switches, or preview toggles (ADR 0011).
- Storing raw prompts, agent transcripts, or credentials in SQLite, logs, or activity rows (ADRs 0020 and 0022).

### Anti-Goals
- **No blind merge retries:** An uncertain `merge_pull` HTTP outcome must enter `needs_recovery` / ledger reconciliation against `github.pull(number).merged`, never blindly re-POSTed.
- **No fabricated zero credits:** Unmeasured sessions remain `—` (`null`), never `0`.
- **No coverage or build regressions:** Server and UI test suites must stay ≥ 95% across all four metrics, `npm run check` and `npm run build` must be clean, and `.containerignore` must stay in sync.

## 3. Approaches Considered

### Approach 1 — Fix & hydrate the run engine + on-demand live PR read + ledger-backed merge *(Selected)*
- Fix `agent-tasks.ts` and hydrate full task details in `copilot-sessions.ts` so durable run state, plan revisions, pieces, sessions, credits, and activity are persisted accurately in SQLite.
- Add `POST /api/runs/:runId/refresh` to trigger an immediate worker pass for that run.
- Add `GET /api/runs/:runId/pull` to fetch volatile GitHub PR state (draft, mergeable, head/base refs, changed files, check runs, and `plan.md`/`adr.md` content) on demand using the owner's grant.
- Add one minimal forward-only migration (`013-run-merge-effect.sql`) extending `run_effects.kind` with `'merge_pull'`, plus `POST /api/runs/:runId/merge` executing through the effect ledger.

**Trade-offs:** Always-fresh mergeability, draft status, and check runs right when reviewing or merging, with minimal database migration surface. Adds 1–2 GitHub read calls when viewing or refreshing a Run detail page.

### Approach 2 — Mirror full PR metadata, check runs, and plan markdown into SQLite on every worker tick *(Not chosen)*
- Same engine fixes, refresh endpoint, and ledger-backed merge, but every 30–60 s worker tick also persists full PR metadata, file lists, check runs, and `plan.md`/`adr.md` bodies into new SQLite tables/columns so the UI reads exclusively from SQLite.

**Trade-offs:** Offline reads with zero GitHub calls per tab view, but significantly larger schema/migration surface, continuous SQLite write churn on every tick, and up to 30–60 s staleness on mergeability and checks immediately before merging.

**Decision:** **Approach 1** was chosen because mergeability, draft state, and CI checks are live GitHub state that should be fresh at decision time, while durable run state, credits, and external write effects remain strictly transactional in SQLite.

## 4. Detailed Design

### 4.1 GitHub Agent-Tasks Parsing & Session Hydration
- **`src/server/runs/github/agent-tasks.ts`:**
  - Relax `artifact.data.global_id` from `Type.Optional(Type.String({ minLength: 1 }))` to `Type.Optional(Type.Union([Type.String(), Type.Null()]))`.
  - In `pullNumber`, treat empty/null `global_id` (`!globalId`) as absent so lookup skips GraphQL `node(id: "")` and falls through directly to numeric REST PR `id` matching via `pullListing()`.
  - Extend `session` schema to optionally read `model: Type.Optional(Type.Union([Type.String(), Type.Null()]))` and expose `model: string | null` on `AgentTask` (derived from the latest session with a non-empty `model`, stripping any `sweagent-capi:` provider prefix for display/storage clarity while keeping raw unknown formats intact).
  - Extend `AgentTask` with `hasSessionDetail: boolean` (true when the payload included the `sessions` array, i.e., from `GET /tasks/{id}`, false from list `GET /tasks`).
- **`src/server/runs/github-managed/copilot-sessions.ts` & `src/server/persistence/run-store.ts`:**
  - In `candidates`, merge duplicate task reads preferring the record that has `hasSessionDetail: true` whenever `updatedAt` is equal (so a list entry never overwrites a hydrated single-task entry).
  - In `progressOf`, if the selected `task` has `!task.hasSessionDetail` (for example, a newly discovered task from `tasksSince` that already finished, or a task whose list `updatedAt` moved ahead of the last hydrated read), call `await ctx.ports.tasks.task(task.id)` once before persisting `usage`, `error`, `model`, and `providerState`. If that detail read returns `null`, fall back to the list record without failing the tick.
  - Allow `SessionPatch` / `store.updateSession` to update `model` when `row.model === 'auto'` and GitHub reported a concrete session model, so implementer and reviewer sessions in **Sessions** and **Cost** show the actual model GitHub used rather than `auto`.
  - In `planning.ts` (`discover`), after recording the discovered pull request and `sessionId`, `follow()` already runs immediately in the same tick; combined with the hydration rule above, a planner task that has already completed will immediately persist its `usage` (e.g., `18.14` AI credits), `model`, `observedAt`, and `turnEndedAt`, read `docs/plans/issue-{n}/plan.md`, append Plan revision 1, retire the planner row, and transition the run to `awaiting_approval` in a single tick.

### 4.2 Safe Worker Diagnostics & On-Demand Refresh (`POST /api/runs/:runId/refresh`)
- **Diagnostic activity notes (`src/server/runs/engine.ts`):**
  - When `recover` catches an unexpected error (`ApiFailure` or unknown error that isn't `RunStopping`, `RunAccessLost`, `lostAccess`, `RATE_LIMITED`, or abort), record a safe, code-only note in `run_activity` (e.g., `GitHub status check failed (PROVIDER_ERROR); retrying automatically`) **only if** the latest activity entry on the run does not already carry that exact label (preventing log spam across retries). Never include raw error messages, URLs with query strings, or tokens.
- **Targeted single-run refresh (`engine.refreshRun(runId)` + `POST /api/runs/:runId/refresh`):**
  - Add `refreshRun(runId: string, signal?: AbortSignal): Promise<void>` on the run engine:
    - Marks the run due immediately (`store.schedule(runId, now())`) when nonterminal.
    - Awaits any currently in-flight worker tick, then runs one advance pass targeting `runId` (using the same single-flight mutex as `runNext` so ticks never overlap on the same run).
  - Expose `POST /api/runs/:runId/refresh` (CSRF-protected, owner-only, verifies run visibility via `access !== 'denied'`):
    - For terminal runs, returns current `reads.detail(requester, runId)` without polling GitHub.
    - For nonterminal runs, awaits `engine.refreshRun(runId, signal)` and returns the fresh `ApiDto<'runDetail'>` (HTTP `200`).

### 4.3 Live Draft PR Details & Inline Plan Docs (`GET /api/runs/:runId/pull`)
- **GitHub port additions (`src/server/runs/github/github-port.ts` & `src/server/runs/types.ts`):**
  - Extend `PullInfo` (or add `PullLiveDetails`) with:
    - `title: string`
    - `mergeable: boolean | null` (GitHub returns `null` while computing mergeability)
    - `mergeableState: string | null` (e.g., `'clean'`, `'dirty'`, `'blocked'`, `'draft'`, `'unstable'`, `'unknown'`)
    - `additions: number | null`, `deletions: number | null`, `changedFiles: number | null`
  - Add `mergePull(pullNumber: number, input: { method: 'squash' | 'merge' | 'rebase'; sha: string }): Promise<{ sha: string }>` calling `PUT /repos/{owner}/{repo}/pulls/{number}/merge` with `{ merge_method: method, sha }`. Map `405` / `409` / `422` cleanly to `ApiFailure('INVALID_REQUEST')` (e.g., head SHA mismatch, branch protection, merge conflict, or still draft) and `403` to `ACCESS_DENIED`.
- **Endpoint `GET /api/runs/:runId/pull` (`src/shared/api/schemas.ts`, `src/server/runs/module.ts`, `src/server/http/routes.ts`):**
  - Owner-only, read-only (no CSRF needed). Returns `{ pull: null }` when the run has no PR recorded yet.
  - When `run.pull !== null`, opens the requester's run ports via `access.open(run, signal)` and reads in parallel:
    1. `github.pull(run.pull.number)` (live title, state, draft, merged, mergeable, mergeableState, headRef, baseRef, headSha, additions/deletions/changedFiles)
    2. `github.pullFiles(run.pull.number)` (first 100 changed file paths + `complete` flag)
    3. `github.checkRuns(pull.headSha)` + `github.statuses(pull.headSha)` (normalized check list + passed/failed/pending counts)
    4. `github.fileAt(planPath, pull.headSha)` and `github.fileAt(adrPath, pull.headSha)` (bounded to 64 KB each; `null` if absent)
  - If GitHub reports `pull.merged === true` while the run is still nonterminal in SQLite, `GET /api/runs/:runId/pull` stays strictly read-only (no hidden writes on GET); the UI triggers `POST /api/runs/:runId/refresh` or the next poll transitions the run to `completed`.
  - If `access.open` fails with `RunAccessLost` or GitHub fails transiently, return a typed error (`401`/`403`/`502`) that the UI displays inline in the PR panel without breaking the rest of the Run page (which still renders SQLite state from `GET /api/runs/:runId`).

### 4.4 Ledger-Backed In-Portal Merge (`POST /api/runs/:runId/merge`)
- **Migration `src/server/persistence/013-run-merge-effect.sql`:**
  - Forward-only migration (version `13`, registered in `migrations.ts`, `.containerignore`, and `main.test.ts` `user_version` assertions).
  - Rebuilds `run_effects` inside the migration transaction to add `'merge_pull'` to the `kind` `CHECK` constraint (`CREATE TABLE run_effects_next (...) STRICT`, `INSERT INTO run_effects_next SELECT * FROM run_effects`, `DROP TABLE run_effects`, `ALTER TABLE run_effects_next RENAME TO run_effects`, `CREATE INDEX run_effects_unsettled ...`). No other table holds a foreign key to `run_effects`, so this executes safely with `PRAGMA foreign_keys = ON`.
- **Effect ledger support (`src/server/runs/types.ts`, `src/server/runs/effects-runner.ts`):**
  - Add `'merge_pull'` to `EffectKind`, `doneLabels` (`'Merged the pull request'`), and `actions` (`'merge the pull request'`).
  - Add reconciliation in `effects-runner.ts` (`lookup` for `merge_pull`, subject `merge:${pullNumber}:${headSha}`): checks `(await github.pull(Number(first)))?.merged === true ? 'merged' : null`.
  - Extend `runActions` in `src/server/runs/states.ts` with `merge: Availability` — available when `!isTerminal(run.state) && run.state !== 'stopping' && run.state === 'ready_for_review' && run.pull !== null`.
- **Command & execution flow (`POST /api/runs/:runId/merge`):**
  - Request body (`ApiDto<'mergeRun'>`): `{ requestId: string, method: 'squash' | 'merge' | 'rebase', expectedHeadSha: string }`.
  - CSRF-protected, owner-only.
  - **Engine mutex & `run_requests` contract *(design call)*:** Execute the merge inside the run engine's single-flight mutex (`engine.mergeRun(...)`) using `open()` (so `GENERATION_ADVANCED` is handled and merge can never race with `watchPull` or `stop`). Record the `run_requests` receipt (`kind: 'action'`, fingerprinted with `['merge', runId, method, expectedHeadSha]`) only when the attempt settles as `confirmed` (`200 runDetail`) or `uncertain` (`202 runDetail`). Replaying an already-recorded `requestId` returns the current `runDetail` (`200` if `completed`, else `202`) without hitting GitHub again. Refusals (`409`/`403`/`400`) and rate limits (`429`) do not record a receipt so they never poison retries, while `run_effects` prevents duplicate GitHub writes.
  - Preconditions (before performing external writes):
    - Run must belong to requester, `access !== 'denied'`, `run.state === 'ready_for_review'`, and `run.pull !== null`.
    - No `in_flight` or `uncertain` `mark_ready` or `merge_pull` effect may exist for this run (if one does, hold/return `409` or `202` until reconciled — never double-send).
    - Live `github.pull(run.pull.number)` must be open (if already merged, transition run to `completed` and return `200 runDetail`).
    - Live `pull.headSha` must equal `expectedHeadSha` (otherwise return `409` / `PULL_HEAD_CHANGED` so the owner refreshes and reviews the new commits before merging).
  - **Retrying refused attempts *(design call)*:** Because `effects.perform()` replays `state === 'failed'` for a given `(run_id, kind, subject)`, a new explicit owner click on **Merge pull request** releases any existing `state === 'failed'` row (never `in_flight` or `uncertain`) for `ready:${pull.number}` or `merge:${pull.number}:${expectedHeadSha}` before calling `effects.perform()`. This lets the owner retry after fixing checks, approvals, or App permissions without changing `headSha`.
  - External writes (strictly through `effects.perform`):
    1. If `pull.draft === true`, perform `mark_ready` (`subject: ready:${pull.number}`). If refused or uncertain, do not proceed to merge.
    2. Perform `merge_pull` (`subject: merge:${pull.number}:${expectedHeadSha}`) calling `github.mergePull(pull.number, { method, sha: expectedHeadSha })`.
    3. On `'confirmed'`: atomically retire any active sessions, transition `run` from `ready_for_review` → `completed` (`attentionCode: null, attentionNote: null`), record the `run_requests` receipt, and return `200` with the updated `ApiDto<'runDetail'>`.
    4. On `'uncertain'` *(design call — matches ADR 0018 rule 13)*: hold the run in `needs_recovery` (`EFFECT_UNCERTAIN`, naming `merge the pull request`), record the `run_requests` receipt, and return `202` with `runDetail`. Consistent with ADR 0018 rule 13, non-planner recovery waits for an explicit owner click on **Recheck**, which runs `settled()` to reconcile `merge_pull` against `github.pull(number).merged` (completing the run via `githubWatch` if merged, or resuming `ready_for_review` if absent).
    5. On `'failed'`: record a safe activity note with the refusal code (e.g., branch protection, merge conflict, missing `pull_requests: write` permission), leave the run in `ready_for_review`, and return the error code (`409` / `403` / `400`) so the UI explains why GitHub refused the merge (with a direct link to GitHub).
- **ADR 0026 (proposed) & ADR 0012 update:**
  - Add `docs/adr/0026-owner-initiated-in-portal-pull-request-merge.md` (status: `proposed`, `amends: [0011, 0012]`) and register it in `docs/adr/README.md`: automatic merging remains prohibited, while an explicit owner click on **Merge pull request** in the portal is permitted through the `merge_pull` ledger effect (and `mark_ready` if still draft), scoped to the owner's grant and expected head SHA.
  - Update proposed `docs/adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md` rules 17 and 22 to cross-reference ADR 0026.

### 4.5 Connected Control Room & Run Detail UI (`control-room.ts`, `RunDetailPage.svelte`)
- **Needs you queue (`src/shared/api/schemas.ts`, `src/server/runs/control-room.ts`):**
  - Add `'merge_ready'` to the `pendingItem` `type` enum.
  - When `run.state === 'ready_for_review'` and `run.pull !== null`, `runPendingItems` emits `{ id: 'merge', kind: 'decision', type: 'merge_ready', label: 'Ready to merge', detail: \`PR #\${run.pull.number}\`, pieceId: null, pieceOrdinal: null, since: iso(run.updatedAt), actionLabel: 'Review & merge', externalUrl: null }`.
  - This automatically surfaces ready-to-merge runs in Overview's **Needs you** list, the TopBar **Needs you** pill, and `RunDetailPage.svelte`'s **What needs you** section.
- **Header & Live PR Banner:**
  - **Check GitHub status** calls `POST /api/runs/:runId/refresh` (with CSRF token), updates `RunDetail`, and reloads live PR details (`GET /api/runs/:runId/pull`) + shell summary.
  - When `detail.pull` exists and live PR data loads, display PR title, Draft / Ready / Merged status chip, `headRef → baseRef` branch chip, mergeability badge (`Mergeable` / `Merge conflicts` / `Checks pending` / `Blocked by repo rules`), `+additions / −deletions · N files`, and check run summary right under the Run header.
- **6-Station Lifecycle Strip (`Plan → Approve → Build → Review → Resolve conflicts → Merge`):**
  - Shows `Skipped · no conflicts`, an active attempt count, `Resolved`, or a safe failure code for the conditional pre-merge stage.
  - Reflects live PR draft/checks/mergeability on the **Merge** station (e.g., `draft PR #33`, `ready to merge · 4/4 checks`, `merged`).
- **Plan Tab:**
  - Keeps structured Plan revisions, pieces, acceptance checks, and revision diff.
  - Adds an expandable/tabbed **Documents** panel rendering live `plan.md` and `adr.md` inline (sanitized via `safeMarkdown`) alongside external GitHub blob links, plus the live PR file list when reviewing the plan PR.
- **Pieces Tab:**
  - Shows piece progress, scope, acceptance checks, review verdicts, and live PR check runs table (expandable with status/conclusion/links) for the single-PR GitHub-managed run.
- **Sessions Tab:**
  - Shows every session with role, resolved model (no longer stuck on `auto` once GitHub reports the session model), state chip, observed timestamp, GitHub task link, and measured AI credits.
- **Activity Tab:**
  - Populated with state transitions, confirmed effects (including `Assigned Copilot`, `Marked the pull request ready for review`, `Merged the pull request`), and deduplicated diagnostic notes.
- **Cost Tab & Side Column:**
  - Populated automatically from hydrated `ai_credits` and `premium_requests` across Planner, Implementer, and Reviewer roles, preserving `—` for genuinely unmeasured sessions.
- **Merge Card (in `What needs you` when `ready_for_review`):**
  - Displays live PR readiness (draft/ready, check run pass/fail counts, mergeability).
  - Provides merge method selector (`Squash and merge` default, `Create a merge commit`, `Rebase and merge`), inline confirmation, and **Merge pull request** primary action calling `POST /api/runs/:runId/merge` with `expectedHeadSha: pull.headSha`, plus **Open on GitHub** fallback link.
  - Shows clear actionable feedback if GitHub refuses (e.g., missing `pull_requests: write`, failing required checks, merge conflicts, or head SHA moved).

## 5. What Is Left to the Builder

- Exact TypeBox schema names and error code wording (`PULL_HEAD_CHANGED`, `MERGE_FAILED`, etc.) in `src/shared/api/schemas.ts` and `src/web/runs/labels.ts`.
- Visual styling and compact layout details of the live PR metadata bar, inline `plan.md`/`adr.md` viewer, and Merge card inside `RunDetailPage.svelte` (adhering to `portal.css` tokens, `var(--text-...)` type floor, and `prefers-reduced-motion`).
- Exact unit and browser test fixtures covering: empty `global_id` parsing, `tasks.task(id)` hydration on new/terminal tasks, `POST /api/runs/:runId/refresh`, `GET /api/runs/:runId/pull`, migration `013`, `merge_pull` ledger confirm/uncertain/reconcile/refusal paths, and the `RunDetailPage` tabs & Merge UI.
