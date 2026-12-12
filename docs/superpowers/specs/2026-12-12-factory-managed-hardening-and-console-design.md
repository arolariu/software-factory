# Factory-Managed Runtime Hardening, Rich Session Diagnostics & Live Session Console Design

**Date:** 2026-12-12  
**Status:** Approved (2026-12-12)  
**Issues:** `#126` (Harden factory-managed runtime and expose detailed Copilot agentic session data), `#117` (Add near-real-time Copilot session console to the agentic run tab); `#121` reviewed and explicitly deferred (see §2)  
**Relates to:** ADRs 0004, 0005, 0010, 0011, 0018, 0020, 0021, 0022, 0023, 0024, 0030; `docs/superpowers/specs/2026-12-10-factory-managed-runtime-parity-design.md`

---

## 1. Intent and Root-Cause Investigation

Live owner runs of the Factory-managed runtime (`#116`, `#117`) revealed two tightly coupled problems: **inexplicable, expensive session failures** (`#126`) and **opaque observability** where the Run Detail page shows only coarse activity labels (`Ran a command`, `Edited files`) and GitHub-managed copy (`#117`, `#126`).

### Verified Root Causes (Reproduced Live Against `@github/copilot-sdk@1.0.34`)

Inspecting the retained runs in `data/factory.sqlite` (`68654047-b33d-41e5-80c1-ffb87b5854c0` on `#117` and `3ed43092-bb22-40d1-b0ab-d72e853d3dd0` on `#116`) and running a live disposable session against `@github/copilot-sdk@1.0.34` identified **four concrete defects**:

1. **CRITICAL — Wrong SDK permission approval kind (`src/server/runs/factory-managed/permission-guard.ts`):**  
   `permission-guard.ts` returns `{ kind: 'approved' }` and `{ kind: 'denied-by-rules', rules: [] }`. While those shapes exist in the SDK's generated TypeScript RPC types as *output/recorded* decision states, the `@github/copilot-sdk@1.0.34` native permission orchestrator expects **`{ kind: 'approve-once' }`** (the exact value returned by the SDK's own `approveAll` in `types.js:140`) and **`{ kind: 'reject', feedback }`** for denials.  
   Returning `{ kind: 'approved' }` causes **every** permission-checked `powershell`, `view`, and `write` call to fail inside the runtime with:
   ```
   native tool permission flow failed: GenericFailure, permission orchestrator internal error: unexpected user permission response: approved
   ```
   Because `local-sessions.ts` only observed `tool.execution_start` (never `tool.execution_complete.success/error`), the agent looped trying workarounds for 16–29 minutes per pass (~87–95 AI credits burned per run), reported `providerState: 'completed'`, triggered a blind `planner_fix` retry that hit the exact same bug, and finally failed with `"The pull request has no plan.md. plan.md is missing or empty."`.
   *Verified live:* Switching to `{ kind: 'approve-once' }` and `{ kind: 'reject', feedback }` made `create`, `powershell`, and denial of `git push` succeed immediately.

2. **HIGH — Relative file-tool paths resolve against `HOME` (`ephemeralHome`) instead of `workingDirectory`:**  
   In `@github/copilot-sdk@1.0.34`, when a model invokes the built-in `create` tool with a relative path like `docs/plans/issue-117/plan.md`, the runtime resolved it under `ephemeralHome` (`C:/Users/.../Temp/factory-local-home-*/docs/plans/...`) rather than the git checkout (`<data>/workspaces/<run-id>/`), failing with `Parent directory ... does not exist` unless the model discovered the absolute workspace path via shell.  
   *Fix:* Include the canonical absolute workspace directory path explicitly in `LocalInstructionSpec` context + rules (instructing file tools to use absolute paths under it or verify cwd), and pre-create `docs/plans/issue-<N>/` in the workspace before launching planner passes.

3. **HIGH — Zero failure telemetry, zero systemic-failure circuit-breaker, and zero transient self-correction (`local-sessions.ts`):**
   - `local-sessions.ts` ignores `tool.execution_complete` (`success: false`, `error.message`), permission decisions, `session.error`, and assistant messages.
   - `classifyLocalError()` collapses every non-`ApiFailure` error into generic `LOCAL_SESSION_FAILED: "Local Copilot session failed unexpectedly."` without category, redacted underlying error detail, or exit code/signal.
   - Transient failures (startup/spawn errors, transient network/provider disconnects, stalled heartbeats) fail the entire pass immediately with no bounded automatic retry or backoff, while systemic tool failures (e.g., 5+ consecutive tool errors or permission orchestrator failures) are allowed to spin for 30 minutes burning credits.

4. **MEDIUM — Sparse Sessions UI, GitHub-managed copy leakage, and no live Console (`RunDetailPage.svelte`, `reads.ts`):**
   - `RunDetailPage.svelte` displays `"Waiting for Copilot's pull request"`, `"The pull request has no plan.md"`, and `"Check GitHub status"` even during Factory-managed local planning before any PR exists.
   - The **Sessions** tab shows only Role / Piece / Model / State / Observed / Credits / `Local SDK` chip—hiding start/end timestamps, duration, pass kind, failure category, error detail, retry count, tool call summary, and status history.
   - There is no live Console tab (`#117`) to watch agent messages, tool calls, tool results, permission denials, and errors as they happen or inspect the persisted transcript after completion.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Scope Decision (Settled with Owner)
- **Combined `#126` + `#117`** on one shared local `run_local_session_events` store and `run_local_turns` telemetry schema so failure diagnostics, Sessions details, and the live Console tab share one source of truth with zero duplicate pipelines.
- **Explicitly deferred `#121`:** Issue `#121` (*"Add AI-assisted job definition and cron schedule generation to job creation page"*) was reviewed per `#126`'s context note and confirmed to be an unrelated Jobs-creation UI feature with no shared root causes or runtime defects; it remains tracked separately on `#121` and will be noted in the PR description.

### Goals
- **Fix live local SDK execution:** Switch `permission-guard.ts` to `{ kind: 'approve-once' }` and `{ kind: 'reject', feedback }` (verified against `@github/copilot-sdk@1.0.34`), pass canonical workspace path in local prompts, and pre-create `docs/plans/issue-<N>/` before planner passes.
- **Rich, categorized failure reporting (no silent failures):** Every failed local session records a structured `failureCategory` (`startup`, `auth`, `timeout`, `process_exit`, `tool_error`, `permission_denied`, `validation`, `interrupted`, `stalled`, `unknown`), a human-readable redacted `errorDetail`, optional `exitCode`/`signal`, and full `statusHistory` transitions.
- **Self-correcting local runtime:**
  - Bounded automatic retries with exponential backoff inside `LocalSessionSupervisor` for **transient** failures (`startup`, `process_exit` before meaningful output, transient SDK/network errors) on the **same `run_sessions` row** (zero duplicate sessions, commits, PRs, or comments).
  - Fail-fast with **zero automatic retries** on non-recoverable failures (`auth`, invalid model/config, policy denials, validation failures, owner aborts).
  - **Systemic tool-failure circuit breaker:** Abort early and classify as `tool_error` if repeated consecutive tool calls fail with an internal runtime/orchestrator error (preventing 20-minute credit burns).
  - **Stuck-session heartbeat watchdog:** Abort and classify as `stalled` if a running session produces zero SDK events/heartbeats for a configurable stall window (`defaultLocalTurnStallMs = 300_000`, 5 minutes), in addition to the 30-minute total pass timeout.
  - **Structured lifecycle logging:** Emit JSON logs at key lifecycle points (`queued`, `started`, `retry_scheduled`, `completed`, `failed`, `timed_out`, `stalled`, `aborted`) correlated with `runId`, `sessionRowId`, and `sessionId` — strictly zero tokens, secrets, prompts, or raw transcripts.
- **Shared local-only session event store (migration v37):** Persist an ordered, append-only, secret-redacted, size-bounded stream (`run_local_session_events`) strictly inside local `factory.sqlite` for every local SDK turn (status changes, prompt/task summary, assistant messages, tool starts, tool results/errors, permission decisions, retries, errors).
- **Additive API & enriched Sessions tab (`#126`):**
  - Extend `runDetail.sessions[]` with backward-compatible optional fields (`passKind`, `startedAt`, `endedAt`, `durationMs`, `failureCategory`, `errorCode`, `errorDetail`, `exitCode`, `retryCount`, `toolCalls`, `failedToolCalls`, `promptSummary`, `lastOutputExcerpt`, `statusHistory`).
  - Render expandable rich session detail & explicit categorized failure cards in `RunDetailPage.svelte`'s **Sessions** tab, and fix Factory-managed copy in `RunDetailPage.svelte` and `plan-v2.ts` diagnostics.
- **Near-real-time Console tab (`#117`) via SSE + `GET` snapshot (Approach A):**
  - `GET /api/runs/:id/console?sessionId=&afterSeq=&limit=` serves persisted transcript pages for initial load and completed/stopped runs.
  - `GET /api/runs/:id/console/stream?sessionId=&afterSeq=` streams `text/event-stream` frames (`id: <seq>`) fired **after** each SQLite commit (ADR 0005/0020) with `Last-Event-ID` / `afterSeq` gap-free, duplicate-free resume and 15s keepalive comments.
  - Add a **Console** tab to `RunDetailPage.svelte` alongside **Activity** (leaving the **Activity** tab and its data contract completely unchanged): monospace terminal-style append-only viewer, session selector when a run has multiple local sessions, distinct styling for agent messages / tool calls / tool output / permission denials / errors / status transitions, auto-scroll that pauses on upward scroll with a `"Jump to latest"` control, reconnect banner, truncation + expand for large tool outputs, waiting/empty states, and accessible keyboard navigation + non-flooding ARIA live region.

### Non-Goals
- Sending interactive user input into a running local session (`#117` out of scope).
- Changing how runs are started/stopped, BYOC runtime redesign, MCP/skills injection (`#118`/`#120`), OpenTelemetry (`#122`), or Jobs AI generation (`#121`).
- Syncing `run_local_session_events` or `errorDetail` / transcripts to `software-factory-artifacts-<owner-alias>` (ADR 0023 strictly forbids transcripts/prompts/excerpts on the Git artifact branch; cross-device snapshots continue to carry only safe structured metadata).

### Anti-Goals (Failure Conditions Even If Code Works)
- **Secrets, tokens, or credentials in `run_local_session_events`, `errorDetail`, `run_activity`, or server logs.** Every text persisted to `run_local_session_events` or `run_local_turns` passes a centralized secret redactor (`redactSecrets`) stripping GitHub tokens (`ghp_`, `ghu_`, `gho_`, `ghs_`, `github_pat_`), Bearer/Basic auth headers, JWTs, PEM keys, and known runtime tokens.
- **Transcripts leaking onto `software-factory-artifacts-*` or server stdout logs.** Local transcripts stay strictly in local `factory.sqlite` (`run_local_session_events`), accessible only to the authenticated owner over the local portal origin.
- **Breaking existing Activity tab or `github_managed` runs.** `detail.activity` and `github_managed` run flows remain 100% backward compatible.
- **Duplicate sessions, commits, PRs, or comments on retry.** Transient retries reuse the same `run_sessions` + `run_local_turns` row and reset the workspace before retrying.
- **Leaking open SSE connections on server shutdown or browser navigation.** Every SSE connection is tracked in a set and cleanly ended on `portal.close()` / Fastify `onClose` and client disconnect.
- **Unbounded SQLite or browser memory growth on long sessions.** Enforce per-event payload caps, per-turn event count caps, and UI truncation with on-demand expand.

---

## 3. Constraints and ADR Alignment

- **ADR 0004 (Storage):** Preserved. `run_local_session_events` and enriched `run_local_turns` columns live strictly in local `factory.sqlite` (no external log store or database).
- **ADR 0005 & ADR 0020 (Persist first, then push):** Preserved. Every console event is committed to SQLite (`run_local_session_events`) *before* the in-process SSE emitter notifies connected clients, so `Last-Event-ID` / `afterSeq` replay is gap-free and duplicate-free.
- **ADR 0011 (One owner, no feature flags):** Preserved. No feature flags; Console tab and rich session details are available for every run (showing an explicit empty state when a run has no local transcript, e.g., GitHub-managed or pre-v37 runs).
- **ADR 0018 (Idempotent state machine & effect ledger):** Preserved. Transient local-turn retries happen within a single `run_sessions` row before any commit/push effect is created; retries after a local commit still resume from `result_sha` via `run_effects`.
- **ADR 0021 (Module-owned tables & timestamped migrations):** Preserved. Forward-only migration `20261212120000-runs-local-session-telemetry.sql` (schema v37), registered in `migrations.ts`, covered in `migrations.test.ts`, and allowlisted in `.containerignore`.
- **ADR 0023 (Trust boundaries & redaction) — Clarified for local-only Console storage:** `docs/adr/0030-factory-managed-local-sdk-orchestrator.md` is updated to record that **local-only, secret-redacted, size-bounded** session console events (`run_local_session_events`) are stored in local `factory.sqlite` solely for owner inspection in the local portal UI—never written to server logs, `run_activity`, or the Git artifact branch (`snapshot-codec.ts` explicitly excludes them). All rendered text in the Console tab is escaped as plain text (no `innerHTML` / `{@html}`).
- **Desktop sidecar (`src-tauri/app/src/proxy.rs`):** Verified during recon that `NativeProxy` forwards Hyper `Incoming` bodies without buffering and cancels on `shutdown.changed()`, so SSE works natively in both Tauri desktop mode and container/local Node mode without Rust changes.

---

## 4. Approaches Considered (Live Console Delivery)

| Approach | Summary | Trade-offs | Decision |
|---|---|---|---|
| **A. Append-only SQLite event log + SSE (`/console/stream`) with `Last-Event-ID` resume + `GET /console` snapshot** | Persist every redacted SDK event to `run_local_session_events` with monotonic `seq`; push committed events over Fastify SSE (`text/event-stream`, 15s keepalive); replay missed rows via `Last-Event-ID`/`afterSeq`; use `GET /api/runs/:id/console` for completed runs and initial/paginated reads. | **For:** Sub-100ms live terminal experience; zero idle polling; implements ADR 0020 push model; works cleanly through Tauri's streaming Hyper proxy; zero new dependencies.<br>**Against:** ~150–200 extra lines vs polling for SSE framing, shutdown connection draining, and `EventSource` tests. | **Selected** |
| **B. Append-only SQLite event log + cursor polling (`GET /api/runs/:id/console?afterSeq=N`)** | Same SQLite table and `GET` endpoint, polled every ~1.5s while the run is active. | **For:** Simplest connection lifecycle.<br>**Against:** 1–2s update latency, steady polling requests while viewing active runs, less faithful terminal experience. | Rejected |

*(Using WebSockets was dropped because the console is strictly unidirectional server-to-client, `#117` marks interactive input out of scope, and SSE avoids adding a WebSocket dependency under ADR 0003.)*

---

## 5. Detailed Design

### 5.1 Root-Cause Fixes (`permission-guard.ts`, `instructions.ts`, `planning.ts`)

1. **`src/server/runs/factory-managed/permission-guard.ts`:**
   - Replace `{ kind: 'approved' }` with **`{ kind: 'approve-once' }`**.
   - Replace `{ kind: 'denied-by-rules', rules: [] }` with **`{ kind: 'reject', feedback: string }`** carrying a clear, non-secret reason (e.g., `'Path is outside the run workspace.'`, `'Modifying .git or .github/workflows is not allowed.'`, `'Remote git push/remote commands are owned by Software Factory.'`, `'External URL and MCP tool calls are disabled in Factory-managed sessions.'`).
   - Return `{ kind: 'no-result' }` if `request.managedApprovalRequired === true` (matching SDK's `approveAll`).
   - Add an optional `onDecision?: (entry: PermissionDecisionLog) => void` callback on `createPermissionGuard(workspaceRoot, options?)` so `LocalSessionSupervisor` records every permission denial (and optionally approval count) into `run_local_session_events` without logging file contents or secrets!
   - Align `GuardPermissionResult` directly with `@github/copilot-sdk`'s `PermissionRequestResult` union so TypeScript catches any future SDK contract drift.

2. **`src/server/runs/factory-managed/instructions.ts` & `planning.ts`:**
   - Add optional `workspacePath?: string` to `LocalInstructionSpec` (passed by `planning.ts`, `pieces.ts`, `conflicts.ts`) and include `Workspace root: <canonicalPath>` in the `## Context` section plus a rule: *"When invoking built-in file tools (`create`, `edit`, `view`), use paths inside the workspace root above (prefer absolute paths rooted at the workspace root so file tools never target a temporary home directory)."*
   - Before launching `planner_initial` / `planner_fix` / `planner_revise` / `planner_replan`, pre-create `join(wsPath, 'docs', 'plans', 'issue-' + run.parentIssueNumber)` (`mkdirSync(..., { recursive: true })`) so `create` never fails with `Parent directory does not exist`.
   - Fix `planProblemNote` / Factory-managed attention messaging in `planning.ts` so local runs never say `"The pull request has no plan.md"` when no PR exists yet—use `"The local planner did not produce docs/plans/issue-<N>/plan.md..."` (keeping `github-managed` wording untouched).

### 5.2 Failure Classification, Self-Correction & Watchdog (`local-sessions.ts`)

#### Failure Categories (`LocalFailureCategory`)
```ts
export const localFailureCategories = [
  'startup',
  'auth',
  'timeout',
  'stalled',
  'process_exit',
  'tool_error',
  'permission_denied',
  'validation',
  'interrupted',
  'unknown',
] as const;
export type LocalFailureCategory = (typeof localFailureCategories)[number];
```

- **Classification rules (`classifyLocalError` & post-turn validation):**
  - `ApiFailure` with `COPILOT_REAUTH_REQUIRED` / `GRANT_REAUTH_REQUIRED` / `AUTH_REQUIRED` / `ACCESS_DENIED` → `category: 'auth'`, **non-recoverable** (`retryable: false`).
  - Model/config error (e.g., `/model .* not available|invalid.*model|unsupported.*effort/i`) → `category: 'startup'`, `code: 'MODEL_UNAVAILABLE'`, **non-recoverable** (`retryable: false`).
  - Client spawn/start/createSession transport failure (before `sendAndWait` begins — zero workspace mutation) → `category: 'startup'`, **retryable** (`retryable: true`) for all pass kinds without needing a workspace reset.
  - Unexpected child process exit / EOF / stream closed mid-turn (captures `exitCode` / `signal` when present on error object) → `category: 'process_exit'`, **retryable** iff `prepareRetry` is provided (resetting workspace cleanly to `baseSha` before retry).
  - Total pass deadline exceeded (`turnTimeoutMs`, default 30m) → `category: 'timeout'`, **non-recoverable** at supervisor level (owner can manually retry).
  - Heartbeat stall watchdog exceeded (`stallTimeoutMs`, default 5m with zero SDK events) → `category: 'stalled'`, **retryable** once (bounded by retry cap) iff `prepareRetry` is provided.
  - **Systemic tool-error vs. policy-denial circuit breakers (builder-check settlement):**
    - Guard-rejected tool calls (`{ kind: 'reject', feedback }` — matched by `toolCallId` or `error.code === 'denied'`) are tracked **separately** from runtime tool failures and do **not** increment the `tool_error` counter, so a single blocked `git push` or protected-path attempt lets the agent recover gracefully.
    - **5 consecutive runtime tool failures** (`success === false` and not guard-rejected), OR **1 native permission-orchestrator/internal runtime error** (`/permission orchestrator internal error|native tool permission flow failed/i`), aborts immediately with `category: 'tool_error'` (`retryable: false`) + redacted error detail.
    - **5 consecutive guard policy denials** (or a fatal SDK `session.error` policy/authorization denial) aborts immediately with `category: 'permission_denied'` (`retryable: false`) + the last denial reason.
  - **Post-turn validation failures (`validation`, builder-check settlement):** When the SDK turn finishes (`run_local_turns.status` remains `'completed'`) but post-turn verification in `planning.ts`, `pieces.ts`, or `conflicts.ts` fails (`validateChanges`, `validatePlanDocuments`, `validateReviewDocument`, `scanConflictMarkers`, `noChanges`), the phase handler records `failureCategory: 'validation'`, `errorCode`, and redacted `errorDetail` on `run_local_turns` and appends a `kind: 'error'` console event so both the Sessions tab and Console tab display why the completed session's output was rejected.
  - All other unexpected errors → `category: 'unknown'`, preserving redacted `error.message` (max 1,000 chars) in `errorDetail`.

#### Self-Correction: Bounded Retries with Backoff & Workspace Hygiene
- **Configurable defaults** on `createLocalSessionSupervisor`:
  - `maxTransientRetries = 2` (total up to 3 attempts on the **same `run_sessions` row**; `retryCount` incremented in `run_local_turns`).
  - `retryBackoffMs = [5_000, 15_000]` (5s before retry 1, 15s before retry 2; aborts immediately if `abortForRun` / `abortAll` fires during backoff!).
  - `stallTimeoutMs = 300_000` (5 minutes with zero SDK events while running → aborts stuck child process and classifies as `'stalled'`).
  - `maxConsecutiveToolFailures = 5` and `maxConsecutivePermissionDenials = 5`.
- **Workspace hygiene on retry (builder-check settlement):**
  - **Pre-turn `startup` retries** (before `sendAndWait` starts) have not touched the workspace and run safely for **every** pass kind (including `planner_fix` and `resolve_conflicts`) without touching workspace files.
  - **Mid-turn retries (`process_exit`, `stalled`)** execute ONLY when the pass provides a `prepareRetry` callback:
    - `planner_initial`, `planner_revise`, `planner_replan`, `implement_piece`, `review_piece`, `fix_piece`, `fix_visual_evidence`: provide `prepareRetry` calling `workspace.resetToHead(wsPath, baseSha)` (and re-creating `docs/plans/issue-<N>/` for planner passes).
    - `planner_fix` and `resolve_conflicts`: intentionally omit `prepareRetry` so mid-turn failures never wipe uncommitted draft plan files or abort an active conflicted merge — `resolve_conflicts` falls cleanly into `conflicts.ts`'s existing 3-attempt automatic retry loop, and `planner_fix` surfaces directly to owner retry.
- **Structured JSON lifecycle logging:** Emit concise JSON lines via an injected `logger` (defaulting to Fastify/console structured output) containing `{ event, runId, sessionRowId, sessionId, passKind, model, attempt, status, failureCategory, exitCode, durationMs, toolCalls, failedToolCalls }` — **never** logging tokens, prompts, file contents, or tool stdout.

### 5.3 Secret Redaction Utility (`src/server/runs/factory-managed/redact.ts`)

Single pure module shared by `local-sessions.ts`, `git-exec.ts`, and console persistence:
- Strips known sensitive patterns:
  - GitHub tokens: `\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b`
  - Auth headers: `Authorization:\s*(?:Bearer|Basic|token)\s+\S+`
  - JWTs: `\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b`
  - Private keys: `-----BEGIN [A-Z ]+ PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+ PRIVATE KEY-----`
  - Explicit runtime token values passed in a `knownSecrets: readonly string[]` list (e.g., the ephemeral Copilot token acquired for the turn).
- Replaces matches with `[REDACTED]`.
- Enforces byte/character truncation (`maxInlineChars = 4_000` per console event body, `maxEventPayloadBytes = 8_192`, `maxEventsPerTurn = 2_000` with a terminal truncation notice event when capped).

### 5.4 Persistence Schema — Migration v37 (`20261212120000-runs-local-session-telemetry.sql`)

Single forward-only SQLite migration (version 37, registered in `migrations.ts`, allowlisted in `.containerignore`):

1. **Extend `run_local_turns` (additive nullable/defaulted columns):**
   - `failure_category TEXT CHECK (failure_category IS NULL OR failure_category IN ('startup', 'auth', 'timeout', 'stalled', 'process_exit', 'tool_error', 'permission_denied', 'validation', 'interrupted', 'unknown'))`
   - `error_detail TEXT CHECK (error_detail IS NULL OR length(error_detail) <= 2000)`
   - `exit_code INTEGER`
   - `exit_signal TEXT CHECK (exit_signal IS NULL OR length(exit_signal) <= 32)`
   - `retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0)`
   - `tool_call_count INTEGER NOT NULL DEFAULT 0 CHECK (tool_call_count >= 0)`
   - `failed_tool_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_tool_count >= 0)`
   - `prompt_summary TEXT CHECK (prompt_summary IS NULL OR length(prompt_summary) <= 500)`
   - `last_output_excerpt TEXT CHECK (last_output_excerpt IS NULL OR length(last_output_excerpt) <= 1000)`
   - `status_history_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(status_history_json) AND length(status_history_json) <= 16000)` *(ordered array of `{ status, at, note? }` transitions, capped at 32 entries)*

2. **Create `run_local_session_events` (STRICT, local-only — never synced to artifact branch):**
   ```sql
   CREATE TABLE run_local_session_events (
     seq INTEGER PRIMARY KEY AUTOINCREMENT,
     run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
     session_row_id TEXT NOT NULL REFERENCES run_sessions(id) ON DELETE CASCADE,
     kind TEXT NOT NULL CHECK (kind IN (
       'status', 'prompt', 'assistant_message', 'tool_start', 'tool_result',
       'permission', 'retry', 'error', 'usage', 'truncated'
     )),
     payload_json TEXT NOT NULL CHECK (json_valid(payload_json) AND length(payload_json) <= 16384),
     occurred_at INTEGER NOT NULL
   ) STRICT;
   CREATE INDEX run_local_session_events_by_run ON run_local_session_events(run_id, seq);
   CREATE INDEX run_local_session_events_by_session ON run_local_session_events(session_row_id, seq);
   ```

3. **Event payload shapes (all secret-redacted, plain-text fields):**
   - `status`: `{ status, passKind, attempt, note? }`
   - `prompt`: `{ passKind, summary, model, reasoningEffort }` *(short task summary, never raw untrusted dumps)*
   - `assistant_message`: `{ text, truncated, originalChars?, concluding }`
   - `tool_start`: `{ toolCallId?, toolName, category, summary? }` *(e.g., command preview or relative target path, redacted)*
   - `tool_result`: `{ toolCallId?, toolName, success, output?, error?, truncated, originalChars?, durationMs? }`
   - `permission`: `{ kind, decision: 'approve-once' | 'reject' | 'no-result', target?, reason? }` *(always logged on `reject`/`no-result`, summarized on `approve-once`)*
   - `retry`: `{ attempt, maxAttempts, delayMs, category, reason }`
   - `error`: `{ category, code, message, detail?, exitCode?, signal? }`
   - `usage`: `{ aiCredits, premiumRequests }`
   - `truncated`: `{ omittedCount, reason }`

### 5.5 API & Streaming Design (`routes.ts`, `schemas.ts`, `reads.ts`, `module.ts`)

1. **Additive fields on `GET /api/runs/:id` (`runDetail.sessions[]`):**
   Keep every existing field unchanged; add optional `local?: { ... }` (populated whenever a `run_local_turns` row exists for the session):
   ```ts
   local?: {
     passKind: LocalPassKind;
     status: LocalTurnStatus;
     startedAt: string | null;
     endedAt: string | null;
     durationMs: number | null;
     failureCategory: LocalFailureCategory | null;
     errorCode: string | null;
     errorNote: string | null;
     errorDetail: string | null;
     exitCode: number | null;
     exitSignal: string | null;
     retryCount: number;
     toolCallCount: number;
     failedToolCount: number;
     promptSummary: string | null;
     lastOutputExcerpt: string | null;
     statusHistory: { status: string; at: string; note?: string }[];
   }
   ```
   Also enrich persisted `turn.errorNote` (which flows into `runs.attention_note` and `run_activity` / `piece.blockerNote`) with a **safe, fixed category-prefixed summary** (e.g., `"Tool error: Local Copilot session aborted after repeated tool failures."`) — keeping raw redacted `errorDetail` strictly in local-only `run_local_turns.error_detail` / `runDetail.sessions[].local.errorDetail` and `run_local_session_events` so `snapshot-codec.ts` never syncs runtime error details or excerpts to `software-factory-artifacts-*` (builder-check settlement preserving ADR 0023). The portal's attention banner and Sessions tab surface `local.errorDetail` locally alongside the summary.

2. **Persisted Console Snapshot Endpoint:**
   - `GET /api/runs/:id/console?sessionId=<optional-row-id>&afterSeq=<optional-int>&limit=<optional-int, default 200, max 500>`
   - Authenticated via standard portal session cookie (`requester(request)`) and ownership/connection-access check (`visibleRun`).
   - Returns `{ runId, live: boolean, sessions: [...summary], events: ConsoleEvent[], nextSeq: number | null, hasMore: boolean }`.
   - `Cache-Control: no-store`.

3. **Near-Real-Time SSE Stream Endpoint (Approach A):**
   - `GET /api/runs/:id/console/stream?sessionId=<optional-row-id>&afterSeq=<optional-int>`
   - Authenticated identically via `requester(request)` + `visibleRun` BEFORE hijacking the reply (so unauthenticated or forbidden requests return normal JSON `ApiFailure` 401/404!).
   - Reads resume cursor from `Last-Event-ID` header (taking precedence on reconnect if valid integer) or `afterSeq` query param (default `0`).
   - Sets headers: `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, `X-Accel-Buffering: no`.
   - **Gap-free, duplicate-free sequence protocol:**
     1. Subscribe to the in-process `ConsoleEventBus` for `runId` first (buffering live events in a small local array during initial replay).
     2. Query SQLite `store.localSessionEvents(runId, { sessionRowId, afterSeq, limit: 500 })` and flush each frame as:
        ```
        id: <seq>
        event: console
        data: <JSON ConsoleEvent>

        ```
     3. Drain buffered live events whose `seq > lastSentSeq`, then switch to direct streaming as new commits arrive (`if (event.seq <= lastSentSeq) return;`).
     4. Send `: keepalive\n\n` every `15_000` ms while open.
     5. If the run reaches a terminal state (and no active local turn remains), send a final `event: done\ndata: {"state":"..."}\n\n` frame and end the response cleanly so clients don't reconnect forever.
     6. Track every open stream handle in `activeStreams` and close all of them immediately on server shutdown (`close()` / Fastify `onClose`) and on client `req.on('close')`.

### 5.6 Frontend UI Design (`src/web/runs/`)

1. **New `SessionConsole.svelte` component** (mounted inside a new **Console** tab in `RunDetailPage.svelte`, alongside `Pieces`, `Plan`, `Sessions`, `Activity`, `Cost` — **Activity** tab stays untouched!):
   - **Header bar:** Session picker (`All sessions` or individual session `#1 Planner · mai-code-2`, `#2 Implementer · ...`), connection badge (`Live` / `Reconnecting…` / `Snapshot` / `Waiting for session`), filter chips (`All`, `Messages`, `Tools`, `Errors`), and `"Jump to latest"` button (shown whenever auto-scroll is paused).
   - **Terminal viewport:** Monospace dark-surface append-only log container (using existing CSS design tokens + semantic ANSI-inspired accents for status, assistant messages, tool calls, tool output, permission denials, retries, and errors), keyboard-focusable (`tabindex="0"`, `role="log"`, `aria-label="Copilot session console"`), with a polite, throttled status summary ARIA live region (announcing connection/failure state changes, never flooding screen readers with every tool line).
   - **Smart auto-scroll:** Follows new lines automatically when scrolled near the bottom (within 40px); scrolling up pauses auto-scroll and reveals `"Jump to latest ↓"` with unread line count.
   - **Large output handling & memory bound:** Client retains up to `2,000` lines in the viewport (trimming oldest with a `"N earlier lines omitted"` banner), and collapses tool outputs > 12 lines or > 800 chars with a `"Show full output"` / `"Collapse"` toggle.
   - **States:**
     - Run waiting / queued before first event: explicit waiting state (`"Waiting for local Copilot SDK session to start…"`).
     - Completed / stopped / failed run with persisted transcript: loads via `GET /api/runs/:id/console` (no SSE connection opened).
     - Completed / GitHub-managed / pre-v37 run with no local transcript: explicit empty state (`"No local console transcript was recorded for this session."`).
     - SSE drop while active: shows `"Reconnecting…"` badge; `EventSource` automatically reconnects with `Last-Event-ID` (backed up by `afterSeq` query param on manual fallback) deduplicating by `seq`.

2. **Enriched Sessions Tab & Factory-Managed Copy in `RunDetailPage.svelte`:**
   - Expandable session rows in the **Sessions** tab showing: Pass kind, Duration (`1m 42s`), Started/Ended timestamps, Tool calls (`14 calls · 2 failed`), Retries (`1 retry`), Failure category chip + redacted error detail + exit code/signal when failed, Status transition timeline, Prompt/task summary, Last output excerpt, and a `"View in Console →"` button that switches directly to the **Console** tab pre-filtered to that session!
   - Fix GitHub-centric strings in `RunDetailPage.svelte` / `run-detail-model.ts` when `run.workMode === 'factory_managed'`:
     - Replace `"Waiting for Copilot's pull request"` → `"Running local Copilot SDK planner"` (while `planning` with no PR).
     - Replace `"Check GitHub status"` → `"Refresh run"` (or `"Check status"`).
     - Fix stop confirmation dialog in `RunDetailPage.svelte` for `factory_managed` (matching `RunView.svelte`: `"Active local SDK sessions will be aborted and the run workspace cleaned up."`).

---

## 6. Decisions Made vs. Calls Left to the Builder

### Decided with the owner
- **Scope:** Combine `#126` (runtime hardening, root-cause fixes, categorized failures, self-correction, rich session details) and `#117` (near-real-time Console tab) on one shared local `run_local_session_events` persistence layer; explicitly defer `#121` as an unrelated Jobs UI feature.
- **Live console transport:** Approach A — append-only SQLite `run_local_session_events` + Fastify SSE (`/api/runs/:id/console/stream`) with `Last-Event-ID` resume and `GET /api/runs/:id/console` snapshot fallback.

### Proposed defaults & builder-check calls (owner can adjust)
- **Transient retry policy:** Up to **2** automatic retries (`maxTransientRetries = 2`, 3 total attempts on the same session row) with `[5_000, 15_000]` ms backoff. Pre-turn `startup` retries apply to all passes (zero workspace mutation); mid-turn `process_exit`/`stalled` retries reset the workspace to `baseSha` for clean-start passes and are omitted for `planner_fix` (preserves draft files) and `resolve_conflicts` (already has its own 3-attempt conflict loop).
- **Watchdog & circuit breakers:** **5-minute** heartbeat stall timeout (`stallTimeoutMs = 300_000`); **5** consecutive runtime tool failures OR **1** native permission-orchestrator error trips `tool_error`; guard policy denials (`reject`) are counted separately and trip `permission_denied` after **5** consecutive denials. Post-turn validation failures keep `status = 'completed'` and attach `failureCategory = 'validation'` + console error event.
- **ADR 0023 separation for `errorDetail`:** Persisted `runs.attention_note` and `run_activity` carry only fixed category-prefixed summaries (safe to sync to `software-factory-artifacts-*`), while redacted `errorDetail` and `run_local_session_events` stay strictly local in `factory.sqlite` and surface via `runDetail.sessions[].local` and `/api/runs/:id/console`.
- **Storage & UI bounds:** Max `4,000` chars inline per console event body, `16,384` bytes per `payload_json`, `2,000` events per turn in SQLite, `2,000` lines rendered in browser memory, `15_000` ms SSE keepalive interval.

### Left to the builder (during implementation planning)
- Exact TypeScript decomposition (`redact.ts`, `console-bus.ts`, `failure-classification.ts`, `SessionConsole.svelte`, `console-client.ts`).
- Exact SQLite queries/indexes and SSE response cleanup wiring inside `routes.ts` / `module.ts`.
- Unit, integration (real HTTP SSE reconnect + abort tests), Vitest browser-mode UI tests, and live local-SDK smoke proof (`scripts/prove-factory-managed.sh` extended to verify `approve-once`/`reject` + event capture).

---

## 7. Verification Plan

1. **Live SDK proof (critical regression check):**
   - Run `scripts/prove-factory-managed.sh` with a live token verifying `createPermissionGuard` approves `create` + `powershell` with `{ kind: 'approve-once' }`, rejects `git push` with `{ kind: 'reject', feedback }`, writes `docs/plans/issue-*/plan.md` inside the git checkout (not `ephemeralHome`), and records `run_local_session_events`.
2. **Server tests (Vitest, Node 24.22.3, >=95% coverage):**
   - `permission-guard.test.ts`: asserts exact SDK 1.0.34 `approve-once` / `reject` / `no-result` return shapes and `onDecision` hook.
   - `redact.test.ts`: asserts redaction of GitHub tokens, Bearer/Basic headers, JWTs, PEM keys, and explicit runtime tokens + truncation bounds.
   - `local-sessions.test.ts`: failure classification across all 10 categories, bounded transient retries with backoff + workspace reset on same `run_sessions` row, non-recoverable fail-fast, systemic tool-error circuit breaker, stall watchdog, structured correlation logs (zero secrets), and `run_local_session_events` persistence + event-bus emission.
   - `migrations.test.ts` & `run-store.test.ts`: migration v37 upgrade, `run_local_turns` telemetry columns, `run_local_session_events` append/query/cascade.
   - `routes.test.ts` / console stream tests: `GET /api/runs/:id/console`, SSE streaming over real loopback HTTP, `Last-Event-ID` / `afterSeq` resume with zero duplicates/gaps, auth 401/404 before hijack, and clean shutdown draining.
   - `snapshot-codec.test.ts`: confirms `run_local_session_events` and local transcripts NEVER enter Git artifact branch snapshots (ADR 0023).
3. **UI tests (Vitest browser mode, >=95% coverage):**
   - `SessionConsole.test.ts`: event-to-line rendering (messages, tool calls, tool output, permission denials, retries, errors, status), live SSE append, `Last-Event-ID` reconnect indicator, auto-scroll pause + `"Jump to latest"`, large-output collapse/expand, waiting state, completed snapshot state, and empty state.
   - `RunDetailPage.test.ts`: enriched expandable **Sessions** tab (failure category/detail, tool counts, retries, duration, `"View in Console →"`), Factory-managed copy fixes, and unchanged **Activity** tab regression check.
4. **Full repo gates:** `npm run check`, `npx vitest run --maxWorkers=4 --coverage`, `npx vitest run --config vitest.ui.config.ts --coverage`, `npm run build`, and `npm run test:browser`.
