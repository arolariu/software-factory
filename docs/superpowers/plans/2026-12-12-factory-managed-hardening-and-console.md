# Factory-Managed Hardening, Rich Session Diagnostics & Live Console Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix the live `@github/copilot-sdk@1.0.34` Factory-managed runtime failures (`#126`), add categorized failure diagnostics, self-correcting retries/watchdogs, and a shared local SQLite session-event store powering both an enriched Sessions tab (`#126`) and a near-real-time SSE terminal-style Console tab (`#117`).

**Architecture:** Fix the root causes in `permission-guard.ts` (`approve-once` / `reject`) and local workspace prompts/pre-creation, add migration v37 (`run_local_turns` telemetry columns + local-only `run_local_session_events`), wire a centralized secret redactor + in-process `ConsoleEventBus` (persist-first per ADR 0005/0020) into `LocalSessionSupervisor`, expose additive `runDetail.sessions[].local` fields plus `GET /api/runs/:id/console` and SSE `GET /api/runs/:id/console/stream` (`Last-Event-ID` resume), and build `SessionConsole.svelte` + enriched Sessions/Factory-managed copy in `RunDetailPage.svelte`.

**Tech Stack:** Node 24.22.3, TypeScript 6, Fastify 5, Svelte 5, better-sqlite3, TypeBox 1.4, `@github/copilot-sdk` 1.0.34, Vitest (server + browser mode), Playwright.

**Spec:** `docs/superpowers/specs/2026-12-12-factory-managed-hardening-and-console-design.md`

## Global Constraints

- **Runtime & pins:** Run all tests and checks on Node `24.22.3`; keep `@github/copilot-sdk` pinned at `1.0.34`; no new npm dependencies.
- **SDK 1.0.34 permission contract:** `permission-guard.ts` MUST return `{ kind: 'approve-once' }` for approvals, `{ kind: 'reject', feedback }` for denials, and `{ kind: 'no-result' }` when `managedApprovalRequired === true` (NEVER `{ kind: 'approved' }` or `{ kind: 'denied-by-rules' }`).
- **ADR 0023 redaction & local-only transcript boundary:** Every console event and `errorDetail` MUST pass `redactSecrets` (stripping GitHub tokens, Bearer/Basic headers, JWTs, PEM keys, and explicit runtime tokens) and MUST stay strictly in local `factory.sqlite` (`run_local_session_events` / `run_local_turns.error_detail`) — NEVER synced to `software-factory-artifacts-*` (`snapshot-codec.ts`) and NEVER written to server stdout logs. Synced `runs.attention_note` and `run_activity` carry only safe fixed category-prefixed summaries.
- **Persist-first & gap-free streaming (ADR 0005 / 0020):** Commit `run_local_session_events` to SQLite BEFORE emitting on `ConsoleEventBus`; SSE endpoint authenticates and checks visibility BEFORE hijacking the reply, supports `Last-Event-ID` / `afterSeq` resume without duplicates or gaps, sends 15s keepalive comments, and drains all open streams on server shutdown.
- **Idempotency & retry hygiene (ADR 0018):** Bounded transient retries (`maxTransientRetries = 2`, backoff `[5_000, 15_000]` ms) reuse the SAME `run_sessions` + `run_local_turns` row (zero duplicate sessions, commits, PRs, or comments); pre-turn `startup` retries apply to all passes; mid-turn `process_exit` / `stalled` retries run ONLY when `prepareRetry` is provided (omitted for `planner_fix` and `resolve_conflicts`).
- **Backward compatibility:** Keep `detail.activity` and the **Activity** tab unchanged; keep `runDetail.sessions[]` additions optional; keep `github_managed` runs untouched.
- **Migrations & packaging:** Forward-only migration v37 (`src/server/persistence/20261212120000-runs-local-session-telemetry.sql`); register in `migrations.ts`, update `migrations.test.ts` & `main.test.ts`, and allowlist every new `src/` file in `.containerignore`.
- **Coverage & checks:** Colocate `<module>.test.ts` beside every module; maintain 95% lines/statements/branches/functions thresholds separately for server and Svelte UI (`npm run coverage`), and keep `npm run check` (`tsc` + `svelte-check`) clean.
- **Issue `#121`:** Reviewed and explicitly deferred as an unrelated Jobs-creation UI feature; note in PR description.

## Review Focus

1. **Permission-guard denial vs. tool-error circuit breaker separation:** A single guard-rejected `git push` (emitting `tool.execution_complete` with `success: false` and `error.code === 'denied'`) MUST NOT increment the runtime `tool_error` consecutive counter, whereas 5 consecutive runtime tool failures OR 1 native permission-orchestrator crash trips `tool_error` immediately and 5 consecutive guard denials trips `permission_denied`. *(Pinned in Task 4)*
2. **SSE replay race between SQLite snapshot and live commits:** Events committed while the SSE handler is flushing initial SQLite rows MUST be delivered in strictly increasing `seq` order with zero gaps and zero duplicates, and a reconnect with `Last-Event-ID` must resume strictly after that `seq`. *(Pinned in Task 6)*
3. **Owner Stop / shutdown during retry backoff or active SSE stream:** Calling `abortForRun` / `abortAll` while a turn is sleeping in retry backoff MUST cancel immediately without starting the next retry, and server `close()` MUST end all active SSE responses promptly so `app.close()` never hangs. *(Pinned in Tasks 4 & 6)*
4. **Secret redaction across nested tool arguments, error messages, and known runtime tokens:** A GitHub token (`ghu_...`), `Authorization: Bearer ...`, or the turn's explicit ephemeral Copilot token appearing inside a tool output, `session.error`, or `errorDetail` MUST be replaced with `[REDACTED]` before SQLite insert and before SSE emission — and MUST NOT appear in `snapshot-codec` output. *(Pinned in Tasks 2, 4 & 6)*
5. **`planner_fix` and `resolve_conflicts` workspace preservation on transient failure:** Mid-turn failure in `planner_fix` must NOT wipe uncommitted draft `plan.md`/`adr.md` via `prepareRetry`, and mid-turn failure in `resolve_conflicts` must NOT abort an active conflict merge inside the supervisor (handing control back to `conflicts.ts`'s existing attempt loop), whereas pre-turn `startup` retries still run safely for both. *(Pinned in Tasks 4 & 5)*

---

## File Structure

**Created:**
- `src/server/persistence/20261212120000-runs-local-session-telemetry.sql` — Migration v37 (`run_local_turns` telemetry columns + `run_local_session_events` table & indexes).
- `src/server/runs/factory-managed/redact.ts` (+ `.test.ts`) — Centralized secret redactor (`redactSecrets`), bounded text truncation, and safe structured logger helper.
- `src/server/runs/factory-managed/console-bus.ts` (+ `.test.ts`) — Persist-first in-process per-run SSE event bus & active stream registry for clean shutdown.
- `src/web/runs/console-client.ts` (+ `.test.ts`) — Typed `readRunConsole()` + `openRunConsoleStream()` (`EventSource` wrapper with `afterSeq` resume, deduplication, and reconnect state).
- `src/web/runs/SessionConsole.svelte` (+ `.test.ts`) — Terminal-style live & persisted Copilot session console component for `RunDetailPage.svelte`.

**Modified:**
- `src/server/runs/types.ts` — `localFailureCategories`, `LocalFailureCategory`, `LocalTurnStatusTransition`, `LocalSessionEventKind`, `LocalSessionEventRecord`, expanded `LocalTurnRecord`.
- `src/server/persistence/migrations.ts`, `migrations.test.ts`, `run-store.ts`, `run-store.test.ts`, `src/server/main.test.ts`.
- `src/server/runs/factory-managed/permission-guard.ts`, `permission-guard.test.ts`.
- `src/server/runs/factory-managed/instructions.ts`, `instructions.test.ts`.
- `src/server/runs/factory-managed/local-sessions.ts`, `local-sessions.test.ts`.
- `src/server/runs/factory-managed/planning.ts`, `planning.test.ts`, `pieces.ts`, `pieces.test.ts`, `conflicts.ts`, `conflicts.test.ts`, `context.ts`.
- `src/shared/api/schemas.ts`, `schemas.test.ts`.
- `src/server/http/portal-modules.ts`, `src/server/http/routes.ts`, `src/server/http/routes.test.ts`.
- `src/server/runs/reads.ts`, `reads.test.ts`, `module.ts`, `module.test.ts`, `snapshot-codec.test.ts`.
- `src/web/runs/run-api.ts`, `run-api.test.ts`, `labels.ts`, `labels.test.ts`, `run-detail-model.ts`, `run-detail-model.test.ts`, `RunDetailPage.svelte`, `RunDetailPage.test.ts`.
- `.containerignore`, `docs/adr/0030-factory-managed-local-sdk-orchestrator.md`, `docs/architecture/data-model.md`, `scripts/prove-factory-managed.sh`.

---

### Task 1: Migration v37 & RunStore Local Telemetry / Console Event Persistence

**Files:**
- Create: `src/server/persistence/20261212120000-runs-local-session-telemetry.sql`
- Modify: `src/server/persistence/migrations.ts`, `src/server/persistence/migrations.test.ts`, `src/server/main.test.ts`
- Modify: `src/server/runs/types.ts`
- Modify: `src/server/persistence/run-store.ts`, `src/server/persistence/run-store.test.ts`

**Interfaces:**
- Produces in `src/server/runs/types.ts`:
  - `export const localFailureCategories = ['startup', 'auth', 'timeout', 'stalled', 'process_exit', 'tool_error', 'permission_denied', 'validation', 'interrupted', 'unknown'] as const;`
  - `export type LocalFailureCategory = (typeof localFailureCategories)[number];`
  - `export interface LocalTurnStatusTransition { status: string; at: number; note?: string }`
  - `export const localSessionEventKinds = ['status', 'prompt', 'assistant_message', 'tool_start', 'tool_result', 'permission', 'retry', 'error', 'usage', 'truncated'] as const;`
  - `export type LocalSessionEventKind = (typeof localSessionEventKinds)[number];`
  - `export interface LocalSessionEventRecord { seq: number; runId: string; sessionRowId: string; kind: LocalSessionEventKind; payload: Record<string, unknown>; occurredAt: number }`
  - Extend `LocalTurnRecord` with: `failureCategory: LocalFailureCategory | null`, `errorDetail: string | null`, `exitCode: number | null`, `exitSignal: string | null`, `retryCount: number`, `toolCallCount: number`, `failedToolCount: number`, `promptSummary: string | null`, `lastOutputExcerpt: string | null`, `statusHistory: LocalTurnStatusTransition[]`.
- Produces on `RunStore`:
  - Extended `addLocalTurn(input: { sessionRowId; runId; passKind; baseSha; promptSummary?: string | null })` (initializes `statusHistory` with `[{ status: 'queued', at: now() }]`)
  - Extended `updateLocalTurn(sessionRowId, patch)` supporting all new columns (`failureCategory`, `errorDetail`, `exitCode`, `exitSignal`, `retryCount`, `toolCallCount`, `failedToolCount`, `promptSummary`, `lastOutputExcerpt`, `statusHistory`)
  - `localTurnsForRun(runId: string): LocalTurnRecord[]`
  - `appendLocalSessionEvent(input: { runId: string; sessionRowId: string; kind: LocalSessionEventKind; payload: Record<string, unknown>; occurredAt?: number }): LocalSessionEventRecord`
  - `countLocalSessionEvents(sessionRowId: string): number`
  - `localSessionEvents(runId: string, options?: { sessionRowId?: string; afterSeq?: number; limit?: number }): LocalSessionEventRecord[]` (ordered by `seq ASC`, default `limit = 200`, max `500`)

- [ ] **Step 1: Write failing migration v37 and RunStore tests**

In `migrations.test.ts`, assert `schemaVersion === 37`, migration v37 adds all 10 `run_local_turns` columns with valid CHECK constraints and creates `run_local_session_events` + `run_local_session_events_by_run` + `run_local_session_events_by_session` indexes; update `main.test.ts` version assertions to `37`.
In `run-store.test.ts`, test `localTurnsForRun`, new `updateLocalTurn` telemetry fields, `appendLocalSessionEvent` monotonic `seq`, `countLocalSessionEvents`, `localSessionEvents` filtering by `sessionRowId` + `afterSeq` + `limit`, and `ON DELETE CASCADE` on run/session deletion.

- [ ] **Step 2: Run tests to verify RED**

Run: `npx vitest run src/server/persistence/migrations.test.ts src/server/persistence/run-store.test.ts src/server/main.test.ts`
Expected: FAIL on schema version mismatch and missing store methods.

- [ ] **Step 3: Implement migration v37, types, `migrations.ts`, and `run-store.ts`**

Create `20261212120000-runs-local-session-telemetry.sql`, register v37 + `run_local_session_events` + indexes in `migrations.ts`, extend `types.ts`, and add prepared statements/methods in `run-store.ts`.

- [ ] **Step 4: Verify GREEN and typecheck**

Run: `npx vitest run src/server/persistence/migrations.test.ts src/server/persistence/run-store.test.ts src/server/main.test.ts && npx tsc --noEmit && npx tsc -p tsconfig.test.json --noEmit`
Expected: PASS, 0 errors.

- [ ] **Step 5: Commit atomically**

```bash
git add src/server/persistence/20261212120000-runs-local-session-telemetry.sql src/server/persistence/migrations.ts src/server/persistence/migrations.test.ts src/server/persistence/run-store.ts src/server/persistence/run-store.test.ts src/server/main.test.ts src/server/runs/types.ts
git commit -m "feat(persistence): add migration v37 for local session telemetry and console events"
```

---

### Task 2: Secret Redactor, SDK 1.0.34 Permission Guard Fix & Prompt Workspace Path Fix

**Files:**
- Create: `src/server/runs/factory-managed/redact.ts`, `src/server/runs/factory-managed/redact.test.ts`
- Modify: `src/server/runs/factory-managed/permission-guard.ts`, `src/server/runs/factory-managed/permission-guard.test.ts`
- Modify: `src/server/runs/factory-managed/instructions.ts`, `src/server/runs/factory-managed/instructions.test.ts`

**Interfaces:**
- Produces in `src/server/runs/factory-managed/redact.ts`:
  - `export const maxConsoleInlineChars = 4_000;`
  - `export function redactSecrets(text: string, knownSecrets?: readonly string[]): string` (redacts GitHub tokens `gh[pousr]_*`/`github_pat_*`, `Authorization: Bearer|Basic|token ...`, JWTs `eyJ...`, PEM private keys, and any `knownSecrets` >= 8 chars + their base64 forms to `[REDACTED]`).
  - `export function truncateConsoleText(text: string, maxChars?: number): { text: string; truncated: boolean; originalChars?: number }`
  - `export function redactAndTruncate(text: string, options?: { maxChars?: number; knownSecrets?: readonly string[] }): { text: string; truncated: boolean; originalChars?: number }`
- Produces in `src/server/runs/factory-managed/permission-guard.ts`:
  - `export type GuardPermissionResult = { kind: 'approve-once' } | { kind: 'reject'; feedback: string } | { kind: 'no-result' };`
  - `export interface PermissionDecisionEvent { kind: string; decision: GuardPermissionResult['kind']; toolCallId?: string; target?: string; reason?: string }`
  - `export function createPermissionGuard(workspaceRoot: string, options?: { onDecision?: (event: PermissionDecisionEvent) => void }): (request: GuardPermissionRequest) => GuardPermissionResult`
    - Returns `{ kind: 'no-result' }` when `request.managedApprovalRequired === true`.
    - Returns `{ kind: 'approve-once' }` when approved (NEVER `{ kind: 'approved' }`).
    - Returns `{ kind: 'reject', feedback }` with specific non-secret reason when denied (NEVER `{ kind: 'denied-by-rules' }`).
    - Invokes `options?.onDecision?.(...)` on every decision (never passing file contents).
- Produces in `src/server/runs/factory-managed/instructions.ts`:
  - Optional `workspacePath?: string` on `LocalInstructionSpec` (all 9 passes) + `LocalInstructionSpecSchema`.
  - When `workspacePath` is supplied, adds `{ label: 'Workspace root', value: safeCode(workspacePath) }` in `## Context` and includes a rule instructing built-in file tools (`create`, `edit`, `view`) to target absolute paths under the workspace root so tools never write to temporary `HOME`.

- [ ] **Step 1: Write failing tests in `redact.test.ts` (Review Focus #4), `permission-guard.test.ts`, and `instructions.test.ts`**

- `redact.test.ts`: redacts `ghp_`, `ghu_`, `github_pat_`, `Authorization: Bearer/Basic`, JWT, PEM private key, explicit runtime token (raw + base64), and truncates >4,000 chars with `originalChars`.
- `permission-guard.test.ts`: assert approved calls return `{ kind: 'approve-once' }`, denied calls return `{ kind: 'reject', feedback: expect.any(String) }`, `managedApprovalRequired: true` returns `{ kind: 'no-result' }`, and `onDecision` receives `{ kind, decision, toolCallId, target, reason }`.
- `instructions.test.ts`: assert `workspacePath` appears in `## Context` with absolute-path guidance when provided.

- [ ] **Step 2: Run tests to verify RED**

Run: `npx vitest run src/server/runs/factory-managed/redact.test.ts src/server/runs/factory-managed/permission-guard.test.ts src/server/runs/factory-managed/instructions.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `redact.ts`, update `permission-guard.ts`, and update `instructions.ts`**

Keep `permission-guard.ts` return type strictly assignable to `@github/copilot-sdk`'s `PermissionRequestResult`.

- [ ] **Step 4: Verify GREEN + >=95% coverage + `tsc` clean**

Run: `npx vitest run --coverage --coverage.include="src/server/runs/factory-managed/{redact,permission-guard,instructions}.ts" src/server/runs/factory-managed/redact.test.ts src/server/runs/factory-managed/permission-guard.test.ts src/server/runs/factory-managed/instructions.test.ts && npx tsc --noEmit && npx tsc -p tsconfig.test.json --noEmit`
Expected: PASS, >=95% coverage.

- [ ] **Step 5: Commit atomically**

```bash
git add src/server/runs/factory-managed/redact.ts src/server/runs/factory-managed/redact.test.ts src/server/runs/factory-managed/permission-guard.ts src/server/runs/factory-managed/permission-guard.test.ts src/server/runs/factory-managed/instructions.ts src/server/runs/factory-managed/instructions.test.ts
git commit -m "fix(factory-managed): use SDK approve-once/reject permission decisions, add secret redactor, and include workspace path in prompts"
```

---

### Task 3: Persist-First `ConsoleEventBus` & Stream Registry

**Files:**
- Create: `src/server/runs/factory-managed/console-bus.ts`, `src/server/runs/factory-managed/console-bus.test.ts`

**Interfaces:**
- Consumes: Task 1 (`LocalSessionEventRecord`).
- Produces in `src/server/runs/factory-managed/console-bus.ts`:
  - `export type ConsoleStreamMessage = { type: 'event'; event: LocalSessionEventRecord } | { type: 'done'; runId: string; state: string };`
  - `export interface ConsoleEventBus`:
    - `publish(event: LocalSessionEventRecord): void`
    - `notifyDone(runId: string, state: string): void`
    - `subscribe(runId: string, listener: (msg: ConsoleStreamMessage) => void): () => void`
    - `trackStream(closeFn: () => void): () => void` (registers an open SSE stream for graceful shutdown; returns untrack fn)
    - `closeAllStreams(): void` (invokes every registered `closeFn` safely on shutdown)
    - `activeStreamCount(): number`
  - `export function createConsoleEventBus(): ConsoleEventBus`

- [ ] **Step 1: Write failing tests in `console-bus.test.ts`**

Test per-run subscription isolation, `publish` delivery, `notifyDone`, unsubscribe cleanup, listener error isolation (one throwing listener never breaks others), and `trackStream` / `closeAllStreams` / `activeStreamCount` idempotency.

- [ ] **Step 2: Run test to verify RED**

Run: `npx vitest run src/server/runs/factory-managed/console-bus.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `console-bus.ts`**

- [ ] **Step 4: Verify GREEN + 100% coverage + `tsc` clean**

Run: `npx vitest run --coverage --coverage.include="src/server/runs/factory-managed/console-bus.ts" src/server/runs/factory-managed/console-bus.test.ts && npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit atomically**

```bash
git add src/server/runs/factory-managed/console-bus.ts src/server/runs/factory-managed/console-bus.test.ts
git commit -m "feat(factory-managed): add persist-first ConsoleEventBus and stream shutdown registry"
```

---

### Task 4: Harden `LocalSessionSupervisor` (Failure Classification, Self-Correction, Watchdog, Event Capture & Structured Logs)

**Files:**
- Modify: `src/server/runs/factory-managed/local-sessions.ts`, `src/server/runs/factory-managed/local-sessions.test.ts`

**Interfaces:**
- Consumes: Tasks 1–3 (`RunStore` telemetry + `appendLocalSessionEvent`, `redactAndTruncate`, `createPermissionGuard` with `onDecision`, `ConsoleEventBus`).
- Produces in `src/server/runs/factory-managed/local-sessions.ts`:
  - Constants: `defaultMaxTransientRetries = 2`, `defaultRetryBackoffMs = [5_000, 15_000]`, `defaultLocalTurnStallMs = 300_000`, `defaultMaxConsecutiveToolFailures = 5`, `defaultMaxConsecutivePermissionDenials = 5`, `defaultMaxEventsPerTurn = 2_000`.
  - Extended `LocalTurnLaunch`:
    - `promptSummary?: string | null`
    - `prepareRetry?: () => Promise<void>` (called ONLY on mid-turn retries `process_exit`/`stalled`; omitted by `planner_fix` and `resolve_conflicts`)
  - Extended `createLocalSessionSupervisor(deps)`:
    - `consoleBus?: ConsoleEventBus`
    - `maxTransientRetries?: number`
    - `retryBackoffMs?: readonly number[]`
    - `stallTimeoutMs?: number`
    - `maxConsecutiveToolFailures?: number`
    - `maxConsecutivePermissionDenials?: number`
    - `maxEventsPerTurn?: number`
    - `log?: (entry: LocalSessionLogEntry) => void` (structured JSON lifecycle logger correlated with `runId`, `sessionRowId`, `sessionId`; zero secrets/prompts)
  - Behavior:
    1. **Persist-first console events:** Every status transition, prompt summary, assistant message, tool start, tool result/error, permission decision, retry, usage, and terminal error is redacted with `redactAndTruncate(..., { knownSecrets: [token] })`, persisted via `store.appendLocalSessionEvent(...)` (capped at `maxEventsPerTurn` with one trailing `'truncated'` event), and THEN emitted via `consoleBus?.publish(saved)`.
    2. **Tool & permission tracking:** Correlate `permission-guard` `onDecision` (`toolCallId`) with `tool.execution_start` / `tool.execution_complete`:
       - Guard-rejected calls (`kind: 'reject'` or `error.code === 'denied'`) increment `consecutivePermissionDenials` (resetting on any approved/successful tool) and DO NOT increment `consecutiveToolFailures` (**Review Focus #1**).
       - Runtime tool failures (`success === false` and not guard-rejected) increment `failedToolCount` and `consecutiveToolFailures` (resetting on any `success === true`).
       - Any tool failure matching `/permission orchestrator internal error|native tool permission flow failed/i`, OR `consecutiveToolFailures >= maxConsecutiveToolFailures`, immediately aborts the session with `failureCategory: 'tool_error'` (`retryable: false`).
       - `consecutivePermissionDenials >= maxConsecutivePermissionDenials` immediately aborts the session with `failureCategory: 'permission_denied'` (`retryable: false`).
    3. **Heartbeat stall watchdog:** Reset a `stallTimer` (`stallTimeoutMs`, default 5m) on every SDK event (including deltas, without spamming SQLite heartbeats); if it fires, abort the session with `failureCategory: 'stalled'` (retryable once if `prepareRetry` is provided).
    4. **Bounded transient retries with backoff:** On retryable `startup` (always safe, zero workspace mutation) or retryable mid-turn `process_exit`/`stalled` (ONLY when `input.prepareRetry` is defined — **Review Focus #5**):
       - While `attempt < maxTransientRetries`: emit `retry` console event, increment `retryCount`, record `statusHistory` transition, sleep `retryBackoffMs[attempt]` raced with `controller.signal` (**Review Focus #3** — immediate cancellation on `abortForRun`/`abortAll`), call `await input.prepareRetry()` if mid-turn, and re-run on the SAME `sessionRowId`!
       - Never retry `auth`, `MODEL_UNAVAILABLE`, `timeout`, `tool_error`, `permission_denied`, `unknown`, or owner `abort`.
    5. **Category-prefixed safe `errorNote` vs. local redacted `errorDetail`:**
       - `errorNote`: safe fixed summary (e.g., `"Tool error: Local Copilot session aborted after repeated tool failures."`, `"Startup error: Requested Copilot model is unavailable."`, `"Auth error: Copilot authorization is required to run a local session."`) safe for `runs.attention_note` / `run_activity`.
       - `errorDetail`: redacted underlying error message / exit code / signal (local SQLite only).
    6. **`recoverInterrupted()`:** Also sets `failureCategory: 'interrupted'`, `errorDetail`, appends `statusHistory` transition + `'error'` console event, and notifies `consoleBus`.

- [ ] **Step 1: Write failing tests in `local-sessions.test.ts` (pinning Review Focus #1, #3, #4, #5)**

Cover:
- Review Focus #1: guard-rejected `git push` does not trip `tool_error`; 5 consecutive runtime tool failures trip `tool_error`; 1 native permission-orchestrator error trips `tool_error` immediately; 5 consecutive guard denials trip `permission_denied`.
- Transient `startup` retry succeeds on attempt 2 on the SAME `sessionRowId` with `retryCount: 1` and `retry` console event; non-recoverable `auth` and `MODEL_UNAVAILABLE` do NOT retry.
- Mid-turn `process_exit` (with `exitCode`/`signal`) and `stalled` watchdog retry ONLY when `prepareRetry` is provided (calling `prepareRetry` before retry) and fail without retry when `prepareRetry` is omitted (Review Focus #5).
- Review Focus #3: `abortForRun` during backoff sleep cancels immediately without launching another attempt.
- Review Focus #4: ephemeral token + `ghp_` token in tool result / error are redacted to `[REDACTED]` in both `run_local_session_events` and `run_local_turns.errorDetail` and absent from structured logs.
- Event cap (`maxEventsPerTurn`) appends single `'truncated'` notice and drops excess events cleanly.

- [ ] **Step 2: Run tests to verify RED**

Run: `npx vitest run src/server/runs/factory-managed/local-sessions.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement hardened `local-sessions.ts`**

- [ ] **Step 4: Verify GREEN + >=95% coverage + `tsc` clean**

Run: `npx vitest run --coverage --coverage.include="src/server/runs/factory-managed/local-sessions.ts" src/server/runs/factory-managed/local-sessions.test.ts && npx tsc --noEmit && npx tsc -p tsconfig.test.json --noEmit`
Expected: PASS, >=95% coverage.

- [ ] **Step 5: Commit atomically**

```bash
git add src/server/runs/factory-managed/local-sessions.ts src/server/runs/factory-managed/local-sessions.test.ts
git commit -m "feat(factory-managed): add failure classification, transient retries, watchdogs, and session event capture"
```

---

### Task 5: Wire Phase Handlers (`planning.ts`, `pieces.ts`, `conflicts.ts`, `context.ts`) for Workspace Path, Pre-Created Plan Dir, `prepareRetry`, and Post-Turn Validation Telemetry

**Files:**
- Modify: `src/server/runs/factory-managed/context.ts`
- Modify: `src/server/runs/factory-managed/planning.ts`, `planning.test.ts`
- Modify: `src/server/runs/factory-managed/pieces.ts`, `pieces.test.ts`
- Modify: `src/server/runs/factory-managed/conflicts.ts`, `conflicts.test.ts`

**Interfaces:**
- Consumes: Tasks 1–4 (`ConsoleEventBus`, `LocalTurnLaunch.promptSummary` / `prepareRetry`, `LocalInstructionSpec.workspacePath`, `redactAndTruncate`).
- Produces in `context.ts`:
  - Optional `consoleBus?: ConsoleEventBus` on `LocalPhaseContext`.
  - Helper `recordPostTurnValidationFailure(ctx, sessionRowId, { code, summary, detail })`: updates `run_local_turns` (`failureCategory: 'validation'`, `errorCode`, `errorNote: summary`, `errorDetail: redacted detail`) while preserving `status: 'completed'`, appends a `kind: 'error'` console event, and publishes on `ctx.consoleBus`.
- Updates in `planning.ts`, `pieces.ts`, `conflicts.ts`:
  - Pass `workspacePath` into every `renderLocalInstruction(...)` call and concise `promptSummary` into every `supervisor.enqueue(...)` call.
  - In `planning.ts`:
    - Pre-create `join(wsPath, 'docs', 'plans', 'issue-' + run.parentIssueNumber)` (`mkdirSync(..., { recursive: true })`) before launching any planner turn (and inside `prepareRetry` for `planner_initial`/`planner_revise`/`planner_replan`).
    - Provide `prepareRetry` for `planner_initial`, `planner_revise`, `planner_replan`; OMIT `prepareRetry` for `planner_fix` (**Review Focus #5**).
    - Use local-appropriate wording when plan validation fails (replace `"The pull request has no plan.md"` with `"The local planner did not produce docs/plans/issue-<N>/plan.md..."` — never claiming a PR is missing a file when no PR exists yet!).
    - Call `recordPostTurnValidationFailure(...)` on forbidden paths, `PLAN_INVALID`, and `PLAN_UNCHANGED`.
  - In `pieces.ts`:
    - Provide `prepareRetry` (`() => ctx.workspace.resetToHead(wsPath, headSha, ctx.signal)`) for `implement_piece`, `review_piece`, and `fix_piece`.
    - Call `recordPostTurnValidationFailure(...)` on forbidden paths, `noChanges`, missing/invalid review doc, and rogue reviewer code edits.
  - In `conflicts.ts`:
    - OMIT `prepareRetry` for `resolve_conflicts` (**Review Focus #5**); provide `prepareRetry` for `fix_visual_evidence`.
    - Call `recordPostTurnValidationFailure(...)` on forbidden paths, `noChanges`, `CONFLICT_MARKERS_PRESENT`, and `CONFLICT_BASE_NOT_CONTAINED`.

- [ ] **Step 1: Write failing tests in `planning.test.ts`, `pieces.test.ts`, and `conflicts.test.ts`**

Pin:
- `planning.ts` pre-creates `docs/plans/issue-<N>/`, passes `workspacePath` to prompt, provides `prepareRetry` for `planner_initial` and omits it for `planner_fix` (Review Focus #5), uses local planner wording on missing `plan.md`, and records `failureCategory: 'validation'` + console `error` event.
- `pieces.ts` passes `workspacePath`, `promptSummary`, `prepareRetry`, and records `failureCategory: 'validation'` on invalid review/no-changes.
- `conflicts.ts` omits `prepareRetry` on `resolve_conflicts` (Review Focus #5) and records `failureCategory: 'validation'` on remaining conflict markers.

- [ ] **Step 2: Run tests to verify RED**

Run: `npx vitest run src/server/runs/factory-managed/planning.test.ts src/server/runs/factory-managed/pieces.test.ts src/server/runs/factory-managed/conflicts.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement updates in `context.ts`, `planning.ts`, `pieces.ts`, and `conflicts.ts`**

- [ ] **Step 4: Verify GREEN + >=95% coverage + `tsc` clean**

Run: `npx vitest run --maxWorkers=4 src/server/runs/factory-managed/ && npx tsc --noEmit && npx tsc -p tsconfig.test.json --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit atomically**

```bash
git add src/server/runs/factory-managed/context.ts src/server/runs/factory-managed/planning.ts src/server/runs/factory-managed/planning.test.ts src/server/runs/factory-managed/pieces.ts src/server/runs/factory-managed/pieces.test.ts src/server/runs/factory-managed/conflicts.ts src/server/runs/factory-managed/conflicts.test.ts
git commit -m "feat(factory-managed): wire workspace path, plan dir pre-creation, retry hygiene, and validation telemetry"
```

---

### Task 6: API Schemas, Enriched `runDetail.sessions[].local`, Console Snapshot & SSE Stream Endpoints

**Files:**
- Modify: `src/shared/api/schemas.ts`, `src/shared/api/schemas.test.ts`
- Modify: `src/server/http/portal-modules.ts`, `src/server/http/routes.ts`, `src/server/http/routes.test.ts`
- Modify: `src/server/runs/reads.ts`, `src/server/runs/reads.test.ts`
- Modify: `src/server/runs/engine.ts`, `src/server/runs/module.ts`, `src/server/runs/module.test.ts`
- Modify: `src/server/runs/snapshot-codec.test.ts`

**Interfaces:**
- Produces in `src/shared/api/schemas.ts`:
  - Additive optional `local` object on `runDetail.sessions[]` (`passKind`, `status`, `startedAt`, `endedAt`, `durationMs`, `failureCategory`, `errorCode`, `errorNote`, `errorDetail`, `exitCode`, `exitSignal`, `retryCount`, `toolCallCount`, `failedToolCount`, `promptSummary`, `lastOutputExcerpt`, `statusHistory`).
  - `runConsoleQuery`: `{ sessionId?: id, afterSeq?: count, limit?: integer(1..500) }`
  - `runConsoleEvent`: `{ seq: count, sessionRowId: id, kind: localSessionEventKind, occurredAt: at, payload: Type.Record(Type.String(), Type.Unknown()) }`
  - `runConsole`: `{ runId: id, live: boolean, sessions: Array<{ id, sessionId, role, pieceId, model, passKind, state, failureCategory, startedAt, endedAt }>, events: Array<runConsoleEvent>, nextSeq: nullable(count), hasMore: boolean }`
- Produces on `PortalModules['runs']` (`portal-modules.ts` & `module.ts`):
  - `console?: Read<'runConsole', [string, ApiDto<'runConsoleQuery'>]>`
  - `consoleStream?: (requester: Requester, runId: string, query: ApiDto<'runConsoleQuery'>) => { initial: ApiDto<'runConsoleEvent'>[]; live: boolean; terminalState: string | null; subscribe: (listener: (msg: ConsoleStreamMessage) => void) => () => void; trackStream: (close: () => void) => () => void }`
- Produces HTTP endpoints in `src/server/http/routes.ts`:
  - `GET /api/runs/:id/console` (JSON validated against `ApiSchemas.runConsole`, `Cache-Control: no-store`)
  - `GET /api/runs/:id/console/stream` (authenticates via `requester(request)` + authorizes via `runs(m).consoleStream(...)` BEFORE `reply.hijack()`; honors `Last-Event-ID` header over `afterSeq`; writes `id: <seq>\nevent: console\ndata: <json>\n\n`, 15s `: keepalive\n\n`, `event: done` on terminal run; closes cleanly on client disconnect and server `close()`).
- In `src/server/runs/module.ts`:
  - Creates one `ConsoleEventBus` per `createRuns`, passes it to `LocalSessionSupervisor` + `createRunEngine`, notifies `consoleBus.notifyDone(runId, state)` when a run transitions to a terminal state, and calls `consoleBus.closeAllStreams()` inside `close()`.

- [ ] **Step 1: Write failing tests in `schemas.test.ts`, `reads.test.ts`, `routes.test.ts`, `module.test.ts`, and `snapshot-codec.test.ts` (pinning Review Focus #2, #3, #4)**

Cover:
- `reads.test.ts`: `detail()` populates `sessions[].local` with full telemetry & `statusHistory`, leaves `github_managed` sessions without `local` cleanly, and keeps `detail.activity` untouched.
- `routes.test.ts` (real loopback HTTP for SSE):
  - `GET /api/runs/:id/console` returns paginated snapshot and `401`/`404` when unauthenticated/invisible.
  - `GET /api/runs/:id/console/stream` returns `401`/`404` JSON problem before hijack, streams initial + live committed events over `text/event-stream`, deduplicates overlapping live/replay events (**Review Focus #2**), resumes cleanly with `Last-Event-ID` header without duplicates/gaps, sends `event: done` on terminal state, and closes cleanly on server shutdown (**Review Focus #3**).
- `snapshot-codec.test.ts` (**Review Focus #4**): assert `serializeRunSnapshot` NEVER includes `run_local_session_events` or `run_local_turns.errorDetail` / `lastOutputExcerpt`.

- [ ] **Step 2: Run tests to verify RED**

Run: `npx vitest run src/shared/api/schemas.test.ts src/server/runs/reads.test.ts src/server/http/routes.test.ts src/server/runs/module.test.ts src/server/runs/snapshot-codec.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement schema, reads, engine/module console bus wiring, and HTTP routes**

- [ ] **Step 4: Verify GREEN + >=95% coverage + `tsc` clean**

Run: `npx vitest run --maxWorkers=4 src/shared/api/schemas.test.ts src/server/runs/reads.test.ts src/server/http/routes.test.ts src/server/runs/module.test.ts src/server/runs/snapshot-codec.test.ts && npx tsc --noEmit && npx tsc -p tsconfig.test.json --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit atomically**

```bash
git add src/shared/api/schemas.ts src/shared/api/schemas.test.ts src/server/http/portal-modules.ts src/server/http/routes.ts src/server/http/routes.test.ts src/server/runs/reads.ts src/server/runs/reads.test.ts src/server/runs/engine.ts src/server/runs/module.ts src/server/runs/module.test.ts src/server/runs/snapshot-codec.test.ts
git commit -m "feat(api): expose rich local session details, console snapshot, and SSE stream endpoints"
```

---

### Task 7: Live Session Console UI, Enriched Sessions Tab & Factory-Managed Copy Polish

**Files:**
- Create: `src/web/runs/console-client.ts`, `src/web/runs/console-client.test.ts`
- Create: `src/web/runs/SessionConsole.svelte`, `src/web/runs/SessionConsole.test.ts`
- Modify: `src/web/runs/run-api.ts`, `run-api.test.ts`
- Modify: `src/web/runs/labels.ts`, `labels.test.ts`
- Modify: `src/web/runs/run-detail-model.ts`, `run-detail-model.test.ts`
- Modify: `src/web/runs/RunDetailPage.svelte`, `RunDetailPage.test.ts`

**Interfaces:**
- Consumes: Task 6 (`GET /api/runs/:id/console`, `GET /api/runs/:id/console/stream`, `runDetail.sessions[].local`).
- Produces in `src/web/runs/console-client.ts`:
  - `readRunConsole(runId, query, signal): Promise<ApiDto<'runConsole'>>`
  - `openRunConsoleStream(runId, options: { sessionId?: string | null; afterSeq?: number; onEvent; onDone; onStateChange }): { close(): void }` (`EventSource` wrapper tracking `lastSeq`, deduplicating by `seq`, and reporting `'connecting' | 'live' | 'reconnecting' | 'closed'`).
- Produces in `src/web/runs/SessionConsole.svelte`:
  - Props: `{ runId: string; runState: string; workMode: 'github_managed' | 'factory_managed'; sessions: RunDetail['sessions']; selectedSessionId?: string | null; onSelectSession?: (id: string | null) => void }`
  - Terminal-style monospace viewer with:
    - Session selector dropdown (`All sessions` + each local session), kind filter chips (`All`, `Messages`, `Tools`, `Errors`), connection badge (`Live` / `Reconnecting…` / `Persisted transcript` / `Waiting`), and `"Jump to latest ↓"` button when auto-scroll is paused.
    - Distinct visual rows for `status`, `prompt`, `assistant_message`, `tool_start`, `tool_result` (success/failure + collapsible large output > 12 lines or > 800 chars), `permission` (highlighted denials), `retry`, `error`, `usage`, `truncated`.
    - Client memory cap (`2,000` lines, trimming oldest with omission notice).
    - Auto-scroll that follows new output near bottom and pauses cleanly when the user scrolls up.
    - Explicit states: waiting before first event, completed/stopped persisted transcript via `GET /console`, explicit empty state when no transcript exists.
    - Keyboard-focusable log region (`tabindex="0"`, `role="log"`) + polite non-flooding status ARIA live region.
- Updates in `RunDetailPage.svelte`, `run-detail-model.ts`, `labels.ts`:
  - Add **Console** tab to `RunDetailPage.svelte` tab bar alongside `Pieces`, `Plan`, `Sessions`, `Activity`, `Cost` (leaving **Activity** tab and its DOM/filters completely unchanged!).
  - Enrich **Sessions** tab with expandable session detail rows showing pass kind, duration, started/ended timestamps, tool calls (`N calls · M failed`), retries, failure category badge + redacted `errorDetail` + exit code/signal, status history timeline, prompt summary, last output excerpt, and a `"View in Console →"` button that switches to the **Console** tab filtered to that session.
  - Fix Factory-managed copy in `RunDetailPage.svelte` / `run-detail-model.ts` (`"Running local Copilot SDK planner"` instead of `"Waiting for Copilot's pull request"`, `"Refresh run"` instead of `"Check GitHub status"`, local stop-confirmation text, local plan-approval copy) while keeping GitHub-managed copy unchanged.
  - Add human-readable labels for `failureCategory` values and `MODEL_UNAVAILABLE` / `LOCAL_SESSION_STALLED` in `labels.ts`.

- [ ] **Step 1: Write failing UI tests in `console-client.test.ts`, `SessionConsole.test.ts`, `labels.test.ts`, `run-detail-model.test.ts`, and `RunDetailPage.test.ts`**

Cover:
- `console-client.test.ts`: snapshot fetch, SSE connect, duplicate `seq` suppression, reconnect state transitions, clean close.
- `SessionConsole.test.ts`: all event kinds rendered distinctly, live SSE append, reconnect indicator, auto-scroll pause on scroll-up + `"Jump to latest"`, large tool output collapse/expand, waiting state, completed snapshot state, empty state, keyboard focusability.
- `RunDetailPage.test.ts`: Console tab mount & `"View in Console →"` deep link from Sessions tab, expandable rich Sessions failure/populated states, Factory-managed copy fixes, and unchanged Activity tab regression check.

- [ ] **Step 2: Run UI tests to verify RED**

Run: `npx vitest run --config vitest.ui.config.ts src/web/runs/`
Expected: FAIL.

- [ ] **Step 3: Implement `console-client.ts`, `SessionConsole.svelte`, and updates to `labels.ts`, `run-detail-model.ts`, `RunDetailPage.svelte`**

- [ ] **Step 4: Verify full UI coverage + `svelte-check` + `tsc`**

Run: `npx vitest run --config vitest.ui.config.ts --coverage && npx svelte-check --tsconfig ./tsconfig.web.json && npx tsc --noEmit`
Expected: ALL UI tests pass, >=95% coverage across all 4 metrics, 0 errors.

- [ ] **Step 5: Commit atomically**

```bash
git add src/web/runs/
git commit -m "feat(web): add live Copilot session console tab and rich session diagnostics in RunDetailPage"
```

---

### Task 8: Packaging, Docs, Live Local SDK Proof & Full Verification Gate

**Files:**
- Modify: `.containerignore`
- Modify: `docs/adr/0030-factory-managed-local-sdk-orchestrator.md`, `docs/architecture/data-model.md`
- Modify: `scripts/prove-factory-managed.sh`

**Interfaces:**
- Consumes: Tasks 1–7.

- [ ] **Step 1: Update `.containerignore`, ADR 0030, `data-model.md`, and `scripts/prove-factory-managed.sh`**

- Allowlist `20261212120000-runs-local-session-telemetry.sql`, `redact.ts`, `console-bus.ts`, `console-client.ts`, `SessionConsole.svelte` (and their tests) in `.containerignore`; verify 0 missing `src/` entries.
- Update ADR 0030 & `data-model.md` to document migration v37 (`run_local_turns` telemetry + local-only `run_local_session_events`), SDK `approve-once`/`reject` permission contract, bounded transient retries/watchdogs, and the SSE Console stream.
- Update `scripts/prove-factory-managed.sh` to assert `approve-once`/`reject` decisions and exercise `LocalSessionSupervisor` + `run_local_session_events` in live mode when `COPILOT_TOKEN` is set.

- [ ] **Step 2: Run live local SDK proof (against real `@github/copilot-sdk@1.0.34`)**

Run: `COPILOT_TOKEN="$(gh auth token)" bash scripts/prove-factory-managed.sh` (without printing the token!)
Expected: `[pass]` — real Copilot SDK session approves workspace file/shell tools via `approve-once`, rejects `git push` via `reject`, creates `plan.md` inside the git checkout (not `ephemeralHome`), and persists redacted `run_local_session_events`.

- [ ] **Step 3: Run ALL repository verification gates on Node 24.22.3**

Run:
- `npm run check` (`tsc --noEmit && tsc -p tsconfig.test.json && svelte-check --tsconfig ./tsconfig.web.json`)
- `npx vitest run --maxWorkers=4 --coverage` (>=95% all 4 metrics)
- `npx vitest run --config vitest.ui.config.ts --coverage` (>=95% all 4 metrics)
- `npm run build`
- `npm run test:browser` (Playwright E2E)
Expected: ALL PASS with 0 errors and >=95% coverage.

- [ ] **Step 4: Commit atomically**

```bash
git add .containerignore docs/adr/0030-factory-managed-local-sdk-orchestrator.md docs/architecture/data-model.md scripts/prove-factory-managed.sh
git commit -m "docs(factory-managed): update ADR 0030, data model, containerignore, and live SDK proof"
```
