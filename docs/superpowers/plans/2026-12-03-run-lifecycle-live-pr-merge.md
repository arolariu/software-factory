# GitHub-Managed Run Lifecycle, Live PR Details, and In-Portal Merge Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Unblock GitHub-managed runs from `Planning` through `Merge` by fixing GitHub agent-task pull artifact parsing and session hydration, adding immediate GitHub refresh and on-demand live PR details (with inline `plan.md`/`adr.md`), surfacing `Ready to merge` in **Needs you**, and adding owner-clicked ledger-backed merging inside Software Factory.

**Architecture:** Durable run state, plan revisions, pieces, sessions (with hydrated AI credits and resolved models), activity, and external write receipts stay transactional in SQLite (`better-sqlite3`), extended by one minimal forward-only migration (`013-run-merge-effect.sql`) adding `'merge_pull'` to `run_effects.kind`. Volatile PR state (draft status, mergeability, changed files, check runs, and `plan.md`/`adr.md` markdown) is read fresh on demand via `GET /api/runs/:id/pull`, while `POST /api/runs/:id/refresh` and `POST /api/runs/:id/merge` execute through the run engine's single-flight mutex and effect ledger.

**Tech Stack:** Node 24, TypeScript, Fastify 5, TypeBox, better-sqlite3, Svelte 5, Vitest (server + Chromium browser mode), Playwright.

**Spec:** `docs/superpowers/specs/2026-12-03-run-lifecycle-live-pr-merge-design.md`

## Global Constraints

- **Coverage thresholds:** `npm run coverage` must hold ≥ 95% statements, branches, functions, and lines separately for server and Svelte UI.
- **Type & lint cleanliness:** `npm run check` (`tsc --noEmit`, `tsc -p tsconfig.test.json`, `svelte-check`) must exit 0 with 0 warnings.
- **Type floor:** Every `font:` / `font-size:` in `.svelte` and `.css` must use `var(--text-...)` or `inherit` (`src/web/type-floor.test.ts`).
- **No flags or switches:** No feature flags, env toggles, or preview modes (ADR 0011).
- **External writes through the effect ledger:** Every GitHub write goes through `run_effects` (reserve → perform → confirm/uncertain/failed); never blindly retry an `uncertain` write (ADR 0018).
- **Zero secret/prompt leakage:** Never persist or log tokens, prompts, raw error bodies, or agent transcripts in SQLite, `run_activity`, logs, or tests (ADRs 0020 & 0022).
- **Forward-only migrations & `.containerignore` allowlist:** New files under `src/` (including `013-run-merge-effect.sql`) must be added to `.containerignore`, and `user_version` pins in `src/server/main.test.ts` must be updated to `13`.
- **Unmeasured credits stay `null` (`—`):** Never coerce unmeasured sessions to `0`.
- **Sanitized Markdown & reduced motion:** Render `plan.md` / `adr.md` through `safeMarkdown` and honor `prefers-reduced-motion: reduce`.

## Review Focus

1. **Empty/null `global_id` and malformed pull artifacts:** GitHub returns `global_id: ""` alongside numeric `id` (and may omit both); `agent-tasks.ts` must skip GraphQL for empty/null `global_id`, resolve via numeric REST `id`, and ignore artifacts lacking both without throwing `PROVIDER_ERROR` (covered in Task 2).
2. **One-tick completion & missing detail read:** A session discovered via `tasksSince` (`hasSessionDetail: false`) that is already `completed` or `failed` must hydrate via `tasks.task(id)` to capture `ai_credits`, resolved `model`, and `error`—and fall back gracefully without failing the tick if `tasks.task(id)` returns `null` (covered in Task 2).
3. **Stale head SHA on merge:** Calling `POST /api/runs/:id/merge` after a new commit lands on the PR (`expectedHeadSha !== pull.headSha`) must fail with `409 PULL_HEAD_CHANGED` without calling `PUT /merge` or writing a `run_requests` receipt (covered in Task 3).
4. **Refused merge retry vs. uncertain merge guard:** A second merge click after a **refused** merge on the same `headSha` must release the `failed` effect and retry; a click while an `uncertain` or `in_flight` merge exists must NOT re-POST `PUT /merge` and must remain held until reconciled (covered in Task 3).
5. **Degraded live PR fetch in the UI:** When `GET /api/runs/:id/pull` fails (e.g., transient `502`/`503` or `403`), `RunDetailPage.svelte` must show an inline PR status warning while keeping SQLite-backed Plan revisions, Pieces, Sessions, Activity, and Cost tabs fully functional (covered in Task 5).

---

## File Map

| File | Responsibility |
|---|---|
| `docs/adr/0026-owner-initiated-in-portal-pull-request-merge.md` | Proposed ADR amending ADR 0011 rule 7 and ADR 0012 rules 17 & 22 |
| `docs/adr/README.md`, `docs/adr/0012-...md` | Register ADR 0026 and cross-reference in ADR 0012 |
| `src/server/persistence/013-run-merge-effect.sql` | Forward-only migration adding `'merge_pull'` to `run_effects.kind` |
| `src/server/persistence/migrations.ts`, `.containerignore`, `src/server/main.test.ts` | Register migration 13, allowlist file, bump `user_version` assertions |
| `src/server/runs/types.ts`, `src/server/runs/states.ts`, `src/server/runs/effects-runner.ts` | `'merge_pull'` effect kind, reconciliation lookup, `runActions.merge`, enriched `PullInfo`, `AgentTask` model & detail flag |
| `src/server/runs/github/rest.ts`, `src/server/runs/github/agent-tasks.ts`, `src/server/runs/github/github-port.ts`, `src/server/runs/fake-ports.ts` | `PUT` HTTP method, empty `global_id` fix, session `model` & `hasSessionDetail`, live PR fields & `mergePull()` |
| `src/server/persistence/run-store.ts`, `src/server/runs/github-managed/copilot-sessions.ts` | Persist resolved `model` when `'auto'`, hydrate `tasks.task(id)` on summary-only tasks |
| `src/server/runs/engine.ts` | Deduplicated safe error activity notes, `refreshRun()`, `mergeRun()` inside single-flight mutex |
| `src/shared/api/schemas.ts`, `src/server/runs/control-room.ts`, `src/server/runs/reads.ts`, `src/server/runs/module.ts`, `src/server/http/portal-modules.ts`, `src/server/http/routes.ts` | `merge_ready` pending item, `runPull` & `mergeRun` schemas, `POST /refresh`, `GET /pull`, `POST /merge` routes |
| `src/web/runs/run-api.ts`, `src/web/runs/labels.ts`, `src/web/runs/run-detail-model.ts`, `src/web/runs/RunDetailPage.svelte` | Live refresh button, PR metadata/checks strip, inline `plan.md`/`adr.md` viewer, `Ready to merge` card + method selector |

---

### Task 1: ADR 0026, Migration 013 (`merge_pull`), and Effect Ledger Support

**Files:**
- Create: `docs/adr/0026-owner-initiated-in-portal-pull-request-merge.md`
- Create: `src/server/persistence/013-run-merge-effect.sql`
- Modify: `docs/adr/README.md`, `docs/adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md`
- Modify: `src/server/persistence/migrations.ts`, `.containerignore`, `src/server/main.test.ts`
- Modify: `src/server/runs/types.ts`, `src/server/runs/states.ts`, `src/server/runs/effects-runner.ts`
- Test: `src/server/persistence/migrations.test.ts`, `src/server/runs/states.test.ts`, `src/server/runs/effects-runner.test.ts`

**Interfaces:**
- Consumes: `RunEffects`, `GitHubPort.pull(pullNumber)`
- Produces:
  - `EffectKind` extended with `'merge_pull'`
  - `runActions(...)` extended with `merge: Availability`
  - `effects-runner.ts`: `lookup` supports `'merge_pull'` (subject `merge:${pullNumber}:${headSha}`), returning `'merged'` when `github.pull(pullNumber)?.merged === true`, else `null`; `doneLabels.merge_pull = 'Merged the pull request'`; `actions.merge_pull = 'merge the pull request'`
  - Migration version `13` (`013-run-merge-effect.sql`)

- [ ] **Step 1: Write failing tests for migration 13, `runActions.merge`, and `merge_pull` reconciliation**

Add assertions to:
- `src/server/persistence/migrations.test.ts`: verify migrating from fresh DB reaches `user_version = 13` and `run_effects` accepts `kind = 'merge_pull'` while preserving existing rows.
- `src/server/runs/states.test.ts`: verify `runActions` returns `merge: { available: true }` only when `run.state === 'ready_for_review'` and `run.pull !== null`, and `{ available: false, reasonCode: ... }` otherwise (`planning`, `stopping`, `completed`, or `pull: null`).
- `src/server/runs/effects-runner.test.ts`: verify `reconcile` for `kind: 'merge_pull', subject: 'merge:33:abc1234'` returns `'confirmed'` when `github.pull(33).merged === true` and `'absent'` when `merged === false`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/persistence/migrations.test.ts src/server/runs/states.test.ts src/server/runs/effects-runner.test.ts`
Expected: FAIL (`merge_pull` rejected by `CHECK` constraint, `actions.merge` undefined, `lookup` missing case).

- [ ] **Step 3: Add ADR 0026, update ADR index & ADR 0012, add migration 013, and extend `types.ts` / `states.ts` / `effects-runner.ts`**

- Create `docs/adr/0026-owner-initiated-in-portal-pull-request-merge.md` (`status: proposed`, `date: 2026-12-03`, `amends: [0011, 0012]`) documenting that automatic merging remains prohibited while an explicit owner click on **Merge pull request** in Software Factory is authorized via the `merge_pull` effect ledger entry (and `mark_ready` if still draft), scoped to the owner's grant and `expectedHeadSha`.
- Update `docs/adr/README.md` (add row `0026` and note on `0011`/`0012`) and `docs/adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md` (cross-reference ADR 0026 in rules 17 & 22).
- Create `src/server/persistence/013-run-merge-effect.sql` rebuilding `run_effects` inside the transaction (`CREATE TABLE run_effects_next (...) STRICT` including `'merge_pull'`, copy rows, `DROP TABLE run_effects`, `ALTER TABLE run_effects_next RENAME TO run_effects`, recreate `CREATE INDEX run_effects_unsettled`).
- Register `{ version: 13, sql: readMigration('./013-run-merge-effect.sql') }` in `src/server/persistence/migrations.ts`, add `!src/server/persistence/013-run-merge-effect.sql` to `.containerignore`, and bump `user_version` expectations from `12` to `13` in `src/server/main.test.ts`.
- Add `'merge_pull'` to `EffectKind` in `src/server/runs/types.ts`, add `merge` to `runActions` in `src/server/runs/states.ts`, and add `merge_pull` labels + `lookup` branch in `src/server/runs/effects-runner.ts`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/persistence/migrations.test.ts src/server/runs/states.test.ts src/server/runs/effects-runner.test.ts src/server/main.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add docs/adr/0026-owner-initiated-in-portal-pull-request-merge.md docs/adr/README.md docs/adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md src/server/persistence/013-run-merge-effect.sql src/server/persistence/migrations.ts src/server/persistence/migrations.test.ts .containerignore src/server/main.test.ts src/server/runs/types.ts src/server/runs/states.ts src/server/runs/states.test.ts src/server/runs/effects-runner.ts src/server/runs/effects-runner.test.ts
git commit -m "feat: add ADR 0026 and merge_pull effect ledger migration"
```

---

### Task 2: Fix GitHub Agent-Task Parsing & Full Session Hydration

**Files:**
- Modify: `src/server/runs/types.ts`
- Modify: `src/server/runs/github/agent-tasks.ts`
- Modify: `src/server/persistence/run-store.ts`
- Modify: `src/server/runs/github-managed/copilot-sessions.ts`
- Test: `src/server/runs/github/agent-tasks.test.ts`, `src/server/runs/github-managed/copilot-sessions.test.ts`, `src/server/runs/github-managed/planning.test.ts`

**Interfaces:**
- Consumes: `AgentTasksPort` (`task`, `tasksSince`), `RunStore.updateSession`
- Produces:
  - `AgentTask` extended with optional `model?: string | null` and `hasSessionDetail?: boolean`
  - `SessionPatch` extended with optional `model?: string` (applied by `run-store.ts` `updateSession`)
  - `createAgentTasks`: accepts `global_id: ""` / `null` / omitted on pull artifacts, skips `byGlobalId` when `!globalId`, resolves PR number via numeric `id`, extracts normalized `model` (stripping leading `sweagent-capi:`), sets `hasSessionDetail: value.sessions !== undefined`
  - `progressOf(ctx, row, pull)`: hydrates via `ctx.ports.tasks.task(task.id)` whenever `task.hasSessionDetail === false`, persists hydrated `usage`, `error`, and resolved `model` (when `row.model === 'auto'` and `task.model` is non-null)

- [ ] **Step 1: Write failing tests covering empty `global_id`, malformed pull artifacts, model extraction, and session hydration**

Add tests to:
- `src/server/runs/github/agent-tasks.test.ts`:
  - Pull artifact `{ type: 'pull', data: { global_id: '', id: 5635298683 } }` resolves PR number via `/pulls` listing without calling GraphQL (`node(id: "")`).
  - Pull artifact with `{ type: 'pull', data: { global_id: null } }` (no `id`) is ignored cleanly (`pullNumbers: []`) without throwing `PROVIDER_ERROR`.
  - Single-task payload with `sessions: [{ model: 'sweagent-capi:claude-sonnet-5.5', usage: { type: 'ai_credits', amount: 18142700000 } }]` returns `hasSessionDetail: true`, `model: 'claude-sonnet-5.5'`, and `usage: { aiCredits: 18.1427, premiumRequests: null }`; list payload without `sessions` returns `hasSessionDetail: false`, `model: null`, `usage: null`.
- `src/server/runs/github-managed/copilot-sessions.test.ts`:
  - A newly discovered task from `tasksSince` (`hasSessionDetail: false`) that is already `completed` triggers `tasks.task(task.id)` and persists `usage` (`aiCredits: 18.1427`) and resolved `model` when `row.model === 'auto'`.
  - If `tasks.task(task.id)` returns `null` (404), `progressOf` falls back to the list record without throwing.
  - When `candidates` sees both a hydrated `task(id)` and a list entry from `tasksSince` with equal `updatedAt`, the hydrated entry wins.
- `src/server/runs/github-managed/planning.test.ts`:
  - When planner assignment discovers a PR whose task already completed with `hasSessionDetail: false` in `tasksSince`, one tick hydrates credits from `tasks.task(id)`, reads `plan.md`, appends revision 1, and transitions to `awaiting_approval`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/runs/github/agent-tasks.test.ts src/server/runs/github-managed/copilot-sessions.test.ts src/server/runs/github-managed/planning.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement parsing fix, `model` persistence, and task hydration**

- Update `AgentTask` in `src/server/runs/types.ts` (`model?: string | null; hasSessionDetail?: boolean`).
- Update `src/server/runs/github/agent-tasks.ts`:
  - `global_id: Type.Optional(Type.Union([Type.String(), Type.Null()]))`
  - `pullNumber`: `const byNode = !globalId ? null : await byGlobalId(globalId);`
  - Parse optional `model` on `session` schema, normalize `sweagent-capi:` prefix, return `model` and `hasSessionDetail: value.sessions !== undefined`.
- Update `SessionPatch` and `writeSession` SQL in `src/server/persistence/run-store.ts` to persist `model` when provided.
- Update `src/server/runs/github-managed/copilot-sessions.ts`:
  - In `candidates`, keep existing `kept` if `task.updatedAt === kept.updatedAt && kept.hasSessionDetail`.
  - In `progressOf`, if `task.hasSessionDetail === false`, fetch `const detail = await ctx.ports.tasks.task(task.id);` and use `detail ?? task`; when `row.model === 'auto'` and `resolved.model`, pass `model: resolved.model` to `store.updateSession`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/runs/github/agent-tasks.test.ts src/server/runs/github-managed/copilot-sessions.test.ts src/server/runs/github-managed/planning.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/runs/types.ts src/server/runs/github/agent-tasks.ts src/server/runs/github/agent-tasks.test.ts src/server/persistence/run-store.ts src/server/runs/github-managed/copilot-sessions.ts src/server/runs/github-managed/copilot-sessions.test.ts src/server/runs/github-managed/planning.test.ts
git commit -m "fix: accept empty global_id in agent tasks and hydrate session usage"
```

---

### Task 3: GitHub Live PR & Merge Port + Engine Refresh, Diagnostics, and Mutex Merge

**Files:**
- Modify: `src/server/runs/github/rest.ts`
- Modify: `src/server/runs/types.ts`
- Modify: `src/server/runs/github/github-port.ts`
- Modify: `src/server/runs/fake-ports.ts`
- Modify: `src/server/runs/engine.ts`
- Test: `src/server/runs/github/github-port.test.ts`, `src/server/runs/engine.test.ts`

**Interfaces:**
- Consumes: `RunStore`, `RunEffects`, `RunAccess`, `EffectsRunner` (`'merge_pull'` from Task 1)
- Produces:
  - `GitHubRest.request`: accepts `'PUT'` in addition to `'GET' | 'POST' | 'PATCH' | 'DELETE'`
  - `PullInfo` extended with optional `title?: string`, `mergeable?: boolean | null`, `mergeableState?: string | null`, `additions?: number | null`, `deletions?: number | null`, `changedFiles?: number | null`
  - `GitHubPort.mergePull(pullNumber: number, input: { method: 'squash' | 'merge' | 'rebase'; sha: string }): Promise<{ sha: string }>`
  - `createRunEngine` returns `{ runNext(signal?), refreshRun(runId: string, signal?: AbortSignal): Promise<void>, mergeRun(requesterId: string, runId: string, input: { requestId: string; method: 'squash' | 'merge' | 'rebase'; expectedHeadSha: string }, signal?: AbortSignal): Promise<{ status: 'merged' | 'uncertain' | 'deferred' }>, recoverInterrupted() }`

- [ ] **Step 1: Write failing tests for `mergePull`, live PR fields, deduplicated error notes, `refreshRun`, and `mergeRun`**

Add tests to:
- `src/server/runs/github/github-port.test.ts`:
  - `pull(33)` parses `title`, `mergeable`, `mergeable_state`, `additions`, `deletions`, `changed_files` (including `mergeable: null`).
  - `mergePull(33, { method: 'squash', sha: 'abc' })` sends `PUT /repos/o/r/pulls/33/merge` with `{ merge_method: 'squash', sha: 'abc' }` and returns `{ sha }`; `405`/`409`/`422` map to `ApiFailure('INVALID_REQUEST')` and `403` maps to `ApiFailure('ACCESS_DENIED')`.
- `src/server/runs/engine.test.ts`:
  - Unexpected worker error records a safe code-only `note` in `run_activity` once and deduplicates consecutive identical failures.
  - `refreshRun(runId)` immediately advances the targeted run (even when `nextPollAt` is in the future) and respects the single-flight mutex.
  - `mergeRun`:
    - Happy path on `ready_for_review` with draft PR: runs `mark_ready`, then `merge_pull`, retires active sessions, transitions to `completed`, records `run_requests` receipt, returns `{ status: 'merged' }`.
    - Stale head SHA (`expectedHeadSha !== pull.headSha`): throws `ApiFailure('PULL_HEAD_CHANGED')`, performs no GitHub write, writes no `run_requests` receipt.
    - Refused merge (`ACCESS_DENIED` / `INVALID_REQUEST`): records safe activity note, keeps `ready_for_review`, throws failure, writes no `run_requests` receipt; a subsequent `mergeRun` on the same `headSha` releases the `failed` effect and succeeds.
    - Uncertain merge (network/500): holds run in `needs_recovery` (`EFFECT_UNCERTAIN`), records `run_requests` receipt, returns `{ status: 'uncertain' }`; a second call does NOT re-POST `PUT /merge`; clicking **Recheck** reconciles against `github.pull(number).merged` and transitions to `completed` (when merged) or back to `ready_for_review` (when absent).
    - Replaying the same `requestId` after confirmation returns `{ status: 'merged' }` without hitting GitHub.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/runs/github/github-port.test.ts src/server/runs/engine.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `PUT`, live PR fields, `mergePull`, `refreshRun`, deduplicated error notes, and `mergeRun`**

- Add `'PUT'` to `GitHubRest.request` in `src/server/runs/github/rest.ts`, and map HTTP `405` and `409` in `failures` (`405 -> 'INVALID_REQUEST'`, `409 -> 'INVALID_REQUEST'`).
- Extend `pullDetail` schema and `pull()` return value + implement `mergePull()` in `src/server/runs/github/github-port.ts`; mirror in `src/server/runs/fake-ports.ts`.
- In `src/server/runs/engine.ts`:
  - In `recover`, when recording an unexpected error (`ApiFailure` code or `'PROVIDER_ERROR'`), emit `store.addActivity(runId, 'note', \`GitHub status check failed (${code}); retrying automatically\`)` only if `store.activity(runId, 1)[0]?.label` differs.
  - Add `refreshRun(runId, signal)` waiting for any active `running` promise, scheduling `runId` now, and running `advanceRun(runId, signal)` inside the mutex.
  - Add `mergeRun(requesterId, runId, input, signal)` inside the mutex: check replay receipt first (using injected `fingerprint` or `requestKey`), validate `run.state === 'ready_for_review'` and `run.pull !== null`, check no `in_flight`/`uncertain` `mark_ready`/`merge_pull` exists, `open(run, signal)`, check live `pull` (if already merged → transition `completed`, record receipt, return `'merged'`; if `pull.state !== 'open'` → throw `ACTION_UNAVAILABLE`; if `pull.headSha !== expectedHeadSha` → throw `PULL_HEAD_CHANGED`), release any prior `failed` `ready:${pull.number}` / `merge:${pull.number}:${expectedHeadSha}` effects, perform `mark_ready` (if draft) and `merge_pull`, handle `confirmed` / `uncertain` / `deferred` / `failed` per spec §4.4.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/runs/github/github-port.test.ts src/server/runs/engine.test.ts src/server/runs/fake-ports.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/runs/github/rest.ts src/server/runs/types.ts src/server/runs/github/github-port.ts src/server/runs/github/github-port.test.ts src/server/runs/fake-ports.ts src/server/runs/engine.ts src/server/runs/engine.test.ts
git commit -m "feat: add GitHub mergePull, engine refreshRun, and ledger-backed mergeRun"
```

---

### Task 4: Wire Schemas, `merge_ready` Pending Item, Run Module, and HTTP Routes

**Files:**
- Modify: `src/shared/api/schemas.ts`, `src/server/http/problems.ts`
- Modify: `src/server/runs/control-room.ts`, `src/server/runs/reads.ts`, `src/server/runs/module.ts`
- Modify: `src/server/http/portal-modules.ts`, `src/server/http/routes.ts`
- Test: `src/server/runs/control-room.test.ts`, `src/server/runs/module.test.ts`, `src/server/http/routes.test.ts`

**Interfaces:**
- Consumes: `engine.refreshRun`, `engine.mergeRun`, `access.open`, `github.pull`, `github.pullFiles`, `github.checkRuns`, `github.statuses`, `github.fileAt`
- Produces:
  - `ApiSchemas.pendingItem`: `type` enum adds `'merge_ready'`
  - `ApiSchemas.runDetail`: `actions` adds optional/present `merge: availability`
  - `ApiSchemas.runPull`: `{ pull: nullable({ number, url, title, state, draft, merged, mergeable, mergeableState, headRef, baseRef, headSha, additions, deletions, changedFiles, files: Array<{ path, previousPath }>, filesComplete, checks: { passed, failed, pending, total, items: Array<{ name, status, conclusion, url }> }, documents: { plan: nullable(string), adr: nullable(string) } }) }`
  - `ApiSchemas.mergeRun`: `{ requestId: id, method: names('squash', 'merge', 'rebase'), expectedHeadSha: nonempty }`
  - HTTP routes:
    - `POST /api/runs/:id/refresh` → `200 runDetail` (CSRF + auth)
    - `GET /api/runs/:id/pull` → `200 runPull` (auth)
    - `POST /api/runs/:id/merge` → `200 runDetail` (confirmed) or `202 runDetail` (uncertain/deferred) (CSRF + auth)
  - Problem code `'PULL_HEAD_CHANGED'` mapped to HTTP `409`

- [ ] **Step 1: Write failing tests for `merge_ready` pending item, live `pull` read, `refresh`, and `merge` HTTP routes**

Add tests to:
- `src/server/runs/control-room.test.ts`: a `ready_for_review` run with an open PR emits a `merge_ready` decision pending item (`label: 'Ready to merge'`, `detail: 'PR #33'`), increments `summary.needsYouRuns`, and sets `summary.needsYouHasDecision: true`.
- `src/server/runs/module.test.ts`:
  - `port.pull(requester, runId)` returns `{ pull: null }` when no PR exists, and returns live PR metadata, check counts, files (capped at 100), and `plan.md`/`adr.md` (capped at 64 KB) when a PR exists.
  - `port.refresh(requester, runId)` advances the run immediately and returns updated `runDetail`; for terminal runs it returns `runDetail` without hitting GitHub.
  - `port.merge(requester, runId, input)` delegates to `engine.mergeRun` and returns `{ statusCode: 200 | 202, detail }`.
- `src/server/http/routes.test.ts`:
  - `POST /api/runs/:id/refresh` enforces CSRF, returns `200` with validated `runDetail`.
  - `GET /api/runs/:id/pull` requires auth, returns `200` with validated `runPull`.
  - `POST /api/runs/:id/merge` enforces CSRF, validates body, returns `200` or `202` with `runDetail`, and returns `409` on `PULL_HEAD_CHANGED`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/runs/control-room.test.ts src/server/runs/module.test.ts src/server/http/routes.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement schemas, `merge_ready`, module methods, and HTTP routes**

- Add `'PULL_HEAD_CHANGED'` (`409`) in `src/server/http/problems.ts`.
- Add `'merge_ready'`, `runDetail.actions.merge`, `runPull`, and `mergeRun` in `src/shared/api/schemas.ts`.
- Emit `merge_ready` in `runPendingItems` in `src/server/runs/control-room.ts` when `run.state === 'ready_for_review' && run.pull !== null`.
- Wire `refresh`, `pull`, and `merge` in `src/server/runs/module.ts`, `src/server/http/portal-modules.ts`, and `src/server/http/routes.ts`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/runs/control-room.test.ts src/server/runs/module.test.ts src/server/http/routes.test.ts src/shared/api/schemas.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/shared/api/schemas.ts src/server/http/problems.ts src/server/runs/control-room.ts src/server/runs/control-room.test.ts src/server/runs/reads.ts src/server/runs/module.ts src/server/runs/module.test.ts src/server/http/portal-modules.ts src/server/http/routes.ts src/server/http/routes.test.ts
git commit -m "feat: expose run refresh, live PR details, merge route, and merge_ready queue item"
```

---

### Task 5: Connect Run Detail UI — Live Refresh, Draft PR Strip, Inline Plan Docs, All 5 Tabs & Merge Card

**Files:**
- Modify: `src/web/runs/run-api.ts`
- Modify: `src/web/runs/labels.ts`
- Modify: `src/web/runs/run-detail-model.ts`
- Modify: `src/web/runs/RunDetailPage.svelte`
- Test: `src/web/runs/run-detail-model.test.ts`, `src/web/runs/RunDetailPage.test.ts`

**Interfaces:**
- Consumes: `POST /api/runs/:id/refresh`, `GET /api/runs/:id/pull`, `POST /api/runs/:id/merge`, `safeMarkdown` (`src/web/markdown.ts`)
- Produces:
  - `run-api.ts`: `refreshRun(runId, signal)`, `readRunPull(runId, signal)`, `mergeRun(runId, input, signal)`
  - `run-detail-model.ts`: `buildStations(detail, revisions, pendingItems, livePull?)`, `mergeabilityText(pull)`
  - `RunDetailPage.svelte`:
    - **Check GitHub status** calls `refreshRun()` and reloads live PR details + shell summary.
    - Live PR bar under header: title, Draft/Ready/Merged chip, `headRef → baseRef`, mergeability badge, `+additions / −deletions · N files`, check counts; degrades to an inline warning if `/pull` fails while keeping all 5 tabs usable.
    - **Plan** tab: structured revisions/pieces + inline sanitized Markdown preview (`plan.md` / `adr.md` switcher) and changed files list.
    - **Pieces** tab: piece rows + live PR checks table (check name, status/conclusion chip, external link).
    - **Sessions**, **Activity**, **Cost** tabs: display hydrated credits, resolved models, and deduplicated diagnostic notes.
    - **What needs you** `merge_ready` card: merge method selector (`Squash and merge`, `Create a merge commit`, `Rebase and merge`), inline confirmation, **Merge pull request** button calling `mergeRun()`, and **Open on GitHub** fallback.

- [ ] **Step 1: Write failing UI & model tests**

Add tests to:
- `src/web/runs/run-detail-model.test.ts`: `buildStations` reflects live draft PR (`draft PR #33`), ready-to-merge checks (`ready · 4/4 checks`), and merged PR; `mergeabilityText` covers `clean`, `dirty`, `blocked`, `draft`, `unstable`, and `null` (`Checking mergeability…`).
- `src/web/runs/RunDetailPage.test.ts`:
  - Clicking **Check GitHub status** calls `POST /api/runs/:id/refresh` (with CSRF) and updates the UI.
  - When `GET /api/runs/:id/pull` returns draft PR details + `plan.md` + `adr.md` + checks, the header shows PR title, Draft chip, branch `head → base`, diff stats; **Plan** tab renders `plan.md` and switches to `adr.md`; **Pieces** tab shows live PR check runs.
  - When `GET /api/runs/:id/pull` fails (`503`), an inline warning appears while Plan/Sessions/Activity/Cost tabs remain interactive.
  - When `run.state === 'ready_for_review'` with `merge_ready` pending item and `actions.merge.available`, selecting merge method (`Squash and merge` / `Rebase and merge`), confirming, and clicking **Merge pull request** posts `POST /api/runs/:id/merge` with `{ requestId, method, expectedHeadSha }` and displays the completed run; refusal (`409 PULL_HEAD_CHANGED`) shows an actionable error alert.

- [ ] **Step 2: Run UI tests to verify they fail**

Run: `npx vitest run --config vitest.ui.config.ts src/web/runs/run-detail-model.test.ts src/web/runs/RunDetailPage.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `run-api.ts`, `labels.ts`, `run-detail-model.ts`, and `RunDetailPage.svelte`**

- Add `refreshRun`, `readRunPull`, `mergeRun` to `src/web/runs/run-api.ts`.
- Add `PULL_HEAD_CHANGED` copy to `src/web/runs/labels.ts`.
- Extend `src/web/runs/run-detail-model.ts` with `merge_ready` copy in `pendingCopy`, `mergeabilityText`, and optional `livePull` input to `buildStations`.
- Update `src/web/runs/RunDetailPage.svelte` using only `var(--text-...)` typography tokens and `safeMarkdown` for inline plan/ADR rendering; keep Svelte templates using template literals to avoid phantom branch coverage gaps.

- [ ] **Step 4: Run UI tests to verify they pass**

Run: `npx vitest run --config vitest.ui.config.ts src/web/runs/run-detail-model.test.ts src/web/runs/RunDetailPage.test.ts src/web/type-floor.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/web/runs/run-api.ts src/web/runs/labels.ts src/web/runs/run-detail-model.ts src/web/runs/run-detail-model.test.ts src/web/runs/RunDetailPage.svelte src/web/runs/RunDetailPage.test.ts
git commit -m "feat: wire live PR details, inline plan docs, refresh, and merge card in RunDetailPage"
```

---

### Task 6: Full Validation Suite, Rebuild, and Live End-to-End Verification on Run `#32`

**Files:**
- Verify all modified files; no new product files expected unless coverage/check flags an issue.

- [ ] **Step 1: Run type checks, full server + UI coverage, Playwright E2E, and production build**

Run:
```powershell
npm run check
npm run coverage
npm run test:browser
npm run build
```
Expected:
- `npm run check`: 0 errors, 0 warnings.
- `npm run coverage`: Server ≥ 95% and UI ≥ 95% across all 4 metrics (stmts, branches, funcs, lines).
- `npm run test:browser`: Playwright E2E passes.
- `npm run build`: clean build with stamped `dist/build.json`.

- [ ] **Step 2: Restart the live server and verify live run `7d4d812e-5f4b-4ffc-a5b1-2b833f0de545` (`#32` → PR `#33`)**

- Stop the running `node dist/server/main.js` process, start the newly built `node dist/server/main.js` detached on `http://127.0.0.1:3000`, confirm `/healthz` and `/api/build`.
- Open `http://127.0.0.1:3000/runs/7d4d812e-5f4b-4ffc-a5b1-2b833f0de545` in the browser and click **Check GitHub status**.
- Confirm:
  - Run transitions automatically from `Planning` → `Awaiting approval` (`Approve` station active).
  - Header displays live draft PR `#33` (`Add plan and ADR for issue #32`, `copilot/issue-32-plan-documents → main`).
  - **Plan** tab shows Plan v1 (`confirm-run-flow`) plus inline rendered `plan.md` and `adr.md`.
  - **Sessions** tab shows the completed planner session with `claude-sonnet-5.5` and GitHub task link.
  - **Cost** tab and side column display `18.1` AI credits (not `—`).
  - **Activity** tab shows the full progression (`Assigned Copilot`, `Awaiting approval`, etc.).
