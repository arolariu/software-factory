# Unified Run Activity & Full Copilot SDK Event Propagation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Merge the Console tab into a single live, durable Activity tab that propagates all 158 `@github/copilot-sdk@1.0.34` events (for Factory-managed and BYOC) and all GitHub REST/Agent Tasks observations (for GitHub-managed) with 5-tier log levels, category filtering, start/complete folding, and nested sub-agent trees.

**Architecture:** Keep `run_activity` untouched for cross-device `RunBranchSnapshot` and compact `runDetail.activity` summaries, and introduce local-only `run_activity_events` (schema v41, backfilled from `run_local_session_events` and historical `run_activity`) behind one table-driven SDK normalizer, secret redactor, tier-capped `ActivityIngestPort`, and generalized run-level SSE bus (`GET /api/runs/:id/activity` + `/stream`). Replace `SessionConsole.svelte` and the old Activity list with one `RunActivityTab.svelte` offering Timeline (folded & nested) and Raw log views.

**Tech Stack:** TypeScript 6, Node 24 (`24.22.3`), Fastify 5, `better-sqlite3` (STRICT SQLite tables), TypeBox 1.4, `@github/copilot-sdk@1.0.34`, Svelte 5, Vitest (server + Playwright browser mode).

**Spec:** [docs/superpowers/specs/2026-12-13-unified-run-activity-design.md](../specs/2026-12-13-unified-run-activity-design.md)

## Global Constraints

- **Node version:** Run all tests and checks on pinned Node `24.22.3` (`package.json` engines).
- **Coverage & type safety:** `npm run check` (`tsc --noEmit && tsc -p tsconfig.test.json && svelte-check --tsconfig ./tsconfig.web.json`) clean; `npm run coverage` holds >= 95% lines/statements/branches/functions on both server and Svelte UI.
- **ADR 0023 / 0030 boundary:** Never persist secrets, tokens, raw `skill.invoked.data.content`, `encryptedContent`, or `reasoningOpaque`; never export `run_activity_events` in `snapshot-codec.ts`; render all UI text escaped (no `{@html}`).
- **ADR 0021 migrations:** Forward-only migration **v41** (`20261213220000-runs-unified-activity-events.sql`), registered in `migrations.ts`, verified in `migrations.test.ts`, and allowlisted in `.containerignore`.
- **Container allowlist:** Every new file under `src/` must have a `!path` line in `.containerignore` (and new directories need `!dir/` + `dir/**` before file lines); deleted files must be removed from `.containerignore`.
- **No feature flags (ADR 0011):** Unified Activity is always on for every run and runtime.
- **Commit trailer:** Include `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>` on commits.

## Review Focus

1. **Out-of-order sub-agent parent or cross-page orphan children:** A child event carrying `parentEventId = 'subagent:call-sub-1'` arrives before `subagent.started` (or in a page without its parent) — UI must render it safely at root with a parent badge, never drop it, and re-parent it cleanly without duplicate keys once `subagent.started` arrives *(pinned in Task 7 `activity-model.test.ts` and Task 8 `RunActivityTab.test.ts`)*.
2. **NUL/control-char JSON expansion + URL query secrets in oversized payloads:** A 20 KB tool output containing `\u0000` (which expands 6x under `JSON.stringify`) and `https://api.example.com/v1?access_token=tok_secret&ok=1` must have its query secret redacted AND fit within `JSON.stringify(payload).length <= 16000` so SQLite's `<= 16384` CHECK constraint never throws *(pinned in Task 2 `redact.test.ts`)*.
3. **High-volume `trace`/`debug` flood vs. `error`/`warn`/`info` starvation:** A turn emitting 1,200 `trace` events followed by an `error` (`session.error`) and an `info` (`tool.execution_complete`) must cap `trace` at 1,000, emit exactly one `warn` `supervisor.events_capped` event, and still persist all subsequent `error`/`warn`/`info` events *(pinned in Task 4 `ingest.test.ts`)*.
4. **SSE buffering proxy / dead stream on an active run:** Repeated `EventSource` errors while `finalized === false` must switch `activity-client.ts` to incremental `GET /api/runs/:id/activity?afterSeq=<lastSeq>` REST polling without duplicating already-seen `seq`s, stopping only once `finalized === true` *(pinned in Task 7 `activity-client.test.ts`)*.
5. **Upgrading an existing v40 database with legacy `run_local_session_events` and terminal `run_activity` rows:** Migration v41 must backfill both tables into `run_activity_events` cleanly, mark already-terminal runs with `activity_finalized_at = updated_at`, and keep `run_activity` unchanged for `RunBranchSnapshot` *(pinned in Task 1 `migrations.test.ts`)*.

---

## File Structure

### Created
- `src/server/persistence/20261213220000-runs-unified-activity-events.sql` — Schema v41 migration (`run_activity_events`, `runs.activity_finalized_at`, indexes, backfill from `run_local_session_events` and `run_activity`).
- `src/server/runs/activity/types.ts` — Canonical 5-tier levels (`1..5` + names), 13 categories, 6 statuses, runtime sources, `ActivityEventRecord`, and `ActivityIngestPort`.
- `src/server/runs/activity/redact.ts` + `redact.test.ts` — Centralized secret + URL-query redactor, disallowed-field stripper, and JSON-safe 16,000-char payload fitter.
- `src/server/runs/activity/normalize.ts` + `normalize.test.ts` — Stateful per-turn table-driven normalizer covering all 158 `@github/copilot-sdk@1.0.34` events + `other` fallback, sub-agent/tool correlation, delta exclusion, and 500ms/4KB shell-output coalescing.
- `src/server/runs/activity/bus.ts` + `bus.test.ts` — Run-wide in-process SSE `ActivityEventBus` (generalized from `console-bus.ts`).
- `src/server/runs/activity/ingest.ts` + `ingest.test.ts` — `createActivityIngest()` implementing tier-isolated per-turn caps, persist-first SQLite writes (`INSERT OR IGNORE` on `source_version`), and post-commit bus publish.
- `src/web/runs/activity-client.ts` + `activity-client.test.ts` — Typed `readRunActivity` + `openRunActivityStream` with `Last-Event-ID` resume and automatic REST `afterSeq` polling fallback.
- `src/web/runs/activity-model.ts` + `activity-model.test.ts` — Pure Timeline start/complete folding by `eventId` and parent/child + orphan sub-agent tree builder.
- `src/web/runs/RunActivityTab.svelte` + `RunActivityTab.test.ts` — Unified Activity tab (5-tier selector with counts, 13 category chips, session/piece filters, Timeline vs. Raw log toggle, nested expandable rows, auto-scroll, pagination).

### Modified
- `src/server/persistence/migrations.ts` + `migrations.test.ts` — Register v41 and required table/indexes.
- `src/server/runs/types.ts` — Add `activityFinalizedAt` to `RunRecord` and re-export activity types.
- `src/server/persistence/run-store.ts` + `run-store.test.ts` — Add `run_activity_events` CRUD/query/count/prune and `activity_finalized_at` methods.
- `src/server/runs/factory-managed/redact.ts` — Re-export from `../activity/redact.js`.
- `src/server/runs/factory-managed/local-sessions.ts` + `local-sessions.test.ts` — Feed all SDK events, permission decisions, retries, status, and usage through `createSdkEventNormalizer()` + `ActivityIngestPort`.
- `src/server/runs/github-managed/copilot-sessions.ts` + `copilot-sessions.test.ts` — Emit deduplicated `github.*` observations into `ActivityIngestPort`.
- `src/server/runs/engine.ts` + `engine.test.ts` & `src/server/runs/commands.ts` — Mirror `engine.*` lifecycle events, handle immediate + bounded post-terminal finalization drain (3 attempts / 60s), and run tiered 30-day pruning.
- `src/server/runs/snapshot-hydrator.ts` + `snapshot-hydrator.test.ts` — Project mirrored `run_activity` rows idempotently into `run_activity_events` and notify `activityBus`.
- `src/server/byoc/protocol.ts` + `protocol.test.ts` — Add `session.activity_batch` JSON-RPC 2.0 request parser and `createByocActivityIngestHandler()`.
- `src/shared/api/schemas.ts` + `schemas.test.ts` — Replace `runConsole*` wire schemas with `runActivity*` schemas.
- `src/server/http/portal-modules.ts`, `src/server/runs/reads.ts` + `reads.test.ts`, `src/server/runs/module.ts` + `module.test.ts`, `src/server/http/routes.ts` + `routes.test.ts` — Wire `GET /api/runs/:id/activity` and `GET /api/runs/:id/activity/stream`, retire `/console` routes.
- `src/web/runs/RunDetailPage.svelte` + `RunDetailPage.test.ts` — Remove Console tab, mount `RunActivityTab.svelte`, point Sessions `"Inspect activity"` to Activity tab with `sessionId`.
- `docs/adr/0030-factory-managed-local-sdk-orchestrator.md`, `.containerignore`, `docs/plans/issue-137/` — Amend ADR 0030 tiered retention, update `.containerignore` allowlist, mark/clean superseded pre-merge plan docs.

### Removed
- `src/server/runs/factory-managed/console-bus.ts` + `console-bus.test.ts`
- `src/web/runs/console-client.ts` + `console-client.test.ts`
- `src/web/runs/SessionConsole.svelte` + `SessionConsole.test.ts`

---

### Task 1: Schema v41 Migration & `RunStore` Unified Activity Persistence

**Files:**
- Create: `src/server/persistence/20261213220000-runs-unified-activity-events.sql`
- Modify: `src/server/persistence/migrations.ts`
- Modify: `src/server/persistence/migrations.test.ts`
- Modify: `src/server/runs/types.ts`
- Modify: `src/server/persistence/run-store.ts`
- Modify: `src/server/persistence/run-store.test.ts`

**Interfaces:**
- Consumes: Existing `runs`, `run_sessions`, `run_activity`, `run_local_session_events` tables (schema v40).
- Produces:
  - Schema v41 table `run_activity_events`, column `runs.activity_finalized_at`, indexes `run_activity_events_by_run`, `run_activity_events_by_run_level`, `run_activity_events_by_session`, `run_activity_events_dedup`, `run_activity_events_prune`, `runs_pending_activity_finalization`.
  - `RunRecord.activityFinalizedAt: number | null` in `src/server/runs/types.ts`.
  - `RunStore` methods:
    - `appendActivityEvent(input: NewActivityEvent): ActivityEventRecord | null` (`null` when ignored by `source_version` dedup)
    - `activityEvents(runId: string, query: ActivityEventQuery): ActivityEventRecord[]` (always returned in ascending `seq` order)
    - `activityLevelCounts(runId: string, scope?: { sessionRowId?: string; pieceId?: string }): Record<'error' | 'warn' | 'info' | 'debug' | 'trace', number>`
    - `markActivityFinalized(runId: string, at?: number): boolean`
    - `runsPendingActivityFinalization(limit?: number): RunRecord[]`
    - `pruneOldActivityEvents(olderThanMs: number): number` (deletes `run_activity_events` where `level >= 4` for runs terminal with `updated_at <= olderThanMs`, plus legacy `run_local_session_events`)

- [ ] **Step 1: Write failing migration v41 backfill & schema tests in `src/server/persistence/migrations.test.ts`**

Add a test `upgrades v40 database with legacy console and activity rows into run_activity_events` (covers Review Focus #5):
- Apply migrations 1..40 onto an in-memory SQLite DB, seed a terminal `factory_managed` run (with `run_sessions`, `run_local_session_events` of kinds `tool_start`, `error`, `usage`, and `run_activity` rows) plus an active `github_managed` run (with `run_activity` rows).
- Run `migrate(db)` to v41.
- Assert `schemaVersion === 41`, `hasCurrentSchema(db) === true`.
- Assert `run_activity_events` contains backfilled rows from `run_local_session_events` (with mapped `category`, `level`, `status`, `sdk_type`, `piece_id`) and from `run_activity` (with `source_version = 'legacy-activity:' || id`), while `run_activity` rows remain untouched.
- Assert the already-terminal run has `activity_finalized_at === updated_at` and the active run has `activity_finalized_at === null`.

- [ ] **Step 2: Run migration test to verify it fails**

Run: `npx vitest run src/server/persistence/migrations.test.ts`
Expected: FAIL (`schemaVersion` is 40, `run_activity_events` missing).

- [ ] **Step 3: Create `src/server/persistence/20261213220000-runs-unified-activity-events.sql` and register v41 in `src/server/persistence/migrations.ts`**

Implement the exact SQL from spec §6.2–6.3:
- `ALTER TABLE runs ADD COLUMN activity_finalized_at INTEGER;`
- `CREATE TABLE run_activity_events (...) STRICT;` and all 6 indexes (`run_activity_events_by_run`, `run_activity_events_by_run_level`, `run_activity_events_by_session`, `run_activity_events_dedup`, `run_activity_events_prune`, `runs_pending_activity_finalization`).
- `INSERT OR IGNORE INTO run_activity_events (...)` backfilling `run_local_session_events` (mapping `error`→`level 1, category 'error', status 'failed'`; `retry`/`truncated`→`level 2`; `usage`→`level 4, category 'usage'`; `tool_start`→`level 3, category 'tool', status 'running'`; `tool_result`→`level 1/3` based on `json_extract(payload_json, '$.success')`; `permission`→`level 1/3` based on `decision`; `assistant_message`/`prompt`→`level 3, category 'message'`; `status`→`level 3, category 'lifecycle'`).
- `INSERT OR IGNORE INTO run_activity_events (...)` backfilling `run_activity` with `runtime_source = 'engine'`, `source_version = 'legacy-activity:' || id`, `level = 3`, `category = 'lifecycle'`.
- `UPDATE runs SET activity_finalized_at = updated_at WHERE state IN ('completed', 'rejected', 'stopped', 'failed') AND activity_finalized_at IS NULL;`
- Register v41 and all new table/index names in `migrations.ts`.

- [ ] **Step 4: Run migration tests**

Run: `npx vitest run src/server/persistence/migrations.test.ts`
Expected: PASS.

- [ ] **Step 5: Write failing `RunStore` tests in `src/server/persistence/run-store.test.ts`**

Add tests for:
- `appendActivityEvent` persists rows, returns `null` on duplicate `(run_id, source_version)`, and allows multiple rows when `source_version` is `null`.
- `activityEvents` filters accurately by `minLevel` (`level <= minLevel`), `categories[]`, `sessionRowId`, `pieceId`, `afterSeq`, `beforeSeq`, and `tail` (returning ascending `seq`).
- `activityLevelCounts` returns exact counts per tier (`error`, `warn`, `info`, `debug`, `trace`) scoped by `sessionRowId`/`pieceId`.
- `markActivityFinalized` and `runsPendingActivityFinalization` track terminal runs awaiting drain.
- `pruneOldActivityEvents(cutoff)` deletes only `level >= 4` rows (and legacy `run_local_session_events`) for runs terminal with `updated_at <= cutoff`, keeping `level <= 3` rows and active runs intact.

- [ ] **Step 6: Run `run-store.test.ts` to verify failure**

Run: `npx vitest run src/server/persistence/run-store.test.ts`
Expected: FAIL (`appendActivityEvent is not a function`).

- [ ] **Step 7: Add `activityFinalizedAt` to `src/server/runs/types.ts` and implement the new methods in `src/server/persistence/run-store.ts`**

Map `activity_finalized_at` in `RunRow` → `RunRecord.activityFinalizedAt`. Build parameterized SQL queries for `activityEvents` and `activityLevelCounts` with strict allowlisted category bindings (no string interpolation of user values). Keep existing `addActivity()`/`activity()` untouched.

- [ ] **Step 8: Run persistence tests and commit**

Run: `npx vitest run src/server/persistence/migrations.test.ts src/server/persistence/run-store.test.ts`
Expected: PASS.

```bash
git add src/server/persistence/20261213220000-runs-unified-activity-events.sql src/server/persistence/migrations.ts src/server/persistence/migrations.test.ts src/server/runs/types.ts src/server/persistence/run-store.ts src/server/persistence/run-store.test.ts
git commit -m "feat(runs): add schema v41 run_activity_events table and store queries

Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 2: Activity Types, Centralized Secret/URL Redactor & Payload Fitter

**Files:**
- Create: `src/server/runs/activity/types.ts`
- Create: `src/server/runs/activity/redact.ts`
- Create: `src/server/runs/activity/redact.test.ts`
- Modify: `src/server/runs/factory-managed/redact.ts`

**Interfaces:**
- Consumes: None (pure module).
- Produces:
  - `ACTIVITY_LEVEL_NAMES = ['error', 'warn', 'info', 'debug', 'trace'] as const`
  - `ACTIVITY_CATEGORIES = ['lifecycle', 'tool', 'subagent', 'skill', 'message', 'reasoning', 'permission', 'hook', 'mcp', 'context', 'usage', 'error', 'other'] as const`
  - `ACTIVITY_STATUSES = ['running', 'succeeded', 'failed', 'denied', 'cancelled', 'info'] as const`
  - `levelToNumber(name: ActivityLevelName): ActivityLevel` (`1..5`) and `numberToLevel(n: ActivityLevel): ActivityLevelName`
  - `ActivityEventInput`, `ActivityEventRecord`, `ActivityIngestPort`
  - `redactSecrets(text: string, knownSecrets?: readonly string[]): string`
  - `redactUrlQuerySecrets(text: string): string`
  - `redactAndTruncate(text: string, options?: { maxChars?: number; knownSecrets?: readonly string[] }): { text: string; truncated: boolean; originalChars?: number }`
  - `fitActivityPayload(payload: Record<string, unknown>, maxJsonChars?: number): Record<string, unknown>` (default `16_000`)

- [ ] **Step 1: Write failing redaction & payload-fitter tests in `src/server/runs/activity/redact.test.ts`**

Cover:
- Existing secret patterns (PEM keys, `ghp_`/`github_pat_`, JWTs, `Authorization: Bearer/Basic/token`, known secrets + base64).
- URL query parameter redaction (`token`, `access_token`, `key`, `api_key`, `apikey`, `secret`, `password`, `passwd`, `sig`, `signature`, `auth`, `credential`) preserving non-sensitive params (`ok=1`, `page=2`).
- **Review Focus #2:** A 20 KB payload containing `\u0000` control bytes (expanding 6x under JSON escaping) and `https://api.example.com/v1?access_token=tok_secret&ok=1` produces a redacted payload whose `JSON.stringify(result).length <= 16_000`, `result.truncated === true`, and contains zero occurrences of `tok_secret`.
- Oversized `summary` fallback when deleting `detail` is still > 16,000 chars.

- [ ] **Step 2: Run test to verify failure**

Run: `npx vitest run src/server/runs/activity/redact.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement `types.ts`, `redact.ts`, and re-export from `src/server/runs/factory-managed/redact.ts`**

Move the redaction and `fitActivityPayload` logic (previously duplicated in `local-sessions.ts`'s `fitConsolePayload` + `factory-managed/redact.ts`) into `src/server/runs/activity/redact.ts`, adding URL query secret redaction and deep-redacting string values in payload records. Re-export `maxConsoleInlineChars`, `redactSecrets`, `truncateConsoleText`, `redactAndTruncate` from `src/server/runs/factory-managed/redact.ts`.

- [ ] **Step 4: Run redactor tests and commit**

Run: `npx vitest run src/server/runs/activity/redact.test.ts src/server/runs/factory-managed/redact.test.ts`
Expected: PASS.

```bash
git add src/server/runs/activity/types.ts src/server/runs/activity/redact.ts src/server/runs/activity/redact.test.ts src/server/runs/factory-managed/redact.ts
git commit -m "feat(runs): add unified activity types, URL/secret redactor, and payload fitter

Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 3: Table-Driven 158-Event Copilot SDK Normalizer & Shell Output Coalescer

**Files:**
- Create: `src/server/runs/activity/normalize.ts`
- Create: `src/server/runs/activity/normalize.test.ts`

**Interfaces:**
- Consumes: `src/server/runs/activity/types.ts`, `src/server/runs/activity/redact.ts`.
- Produces:
  - `RawSdkEvent` (superset of `@github/copilot-sdk` `SessionEvent` envelope `{ id?: string; parentId?: string | null; timestamp?: string; agentId?: string; ephemeral?: boolean; type: string; data?: Record<string, unknown> }`)
  - `SDK_EVENT_CLASSIFICATIONS: Readonly<Record<string, SdkEventRule>>` (covers every one of the 158 `@github/copilot-sdk@1.0.34` event types)
  - `createSdkEventNormalizer(options: { runId: string; sessionRowId: string; pieceId: string | null; runtimeSource: 'factory_managed' | 'byoc'; knownSecrets?: () => readonly string[]; now?: () => number }): SdkEventNormalizer`
    - `ingest(event: RawSdkEvent): ActivityEventInput[]` (returns `[]` for dropped deltas or buffered chunks, or 1+ normalized events)
    - `flush(): ActivityEventInput[]` (flushes all buffered coalesced shell/partial-output chunks)

- [ ] **Step 1: Write failing normalizer tests in `src/server/runs/activity/normalize.test.ts`**

Cover:
- **Exhaustiveness check:** Verify every single event type string listed in `@github/copilot-sdk`'s `SessionEvent` union (all 158 types, or every non-delta type + the 4 dropped delta types) resolves to a defined rule without hitting the `other` fallback.
- **5-tier level & category assertions:** Representative fixtures across all 5 levels (`error`, `warn`, `info`, `debug`, `trace`) and all 13 categories (`tool`, `subagent`, `skill`, `message`, `reasoning`, `permission`, `hook`, `mcp`, `context`, `usage`, `lifecycle`, `error`, `other`), including outcome-dependent elevation (`tool.execution_complete` `success: true` → `info`, `success: false` → `error`; `hook.end`, `session.compaction_complete`, `mcp_app.tool_call_complete`, `permission.completed` denied → `error`).
- **Disallowed field stripping:** `skill.invoked` strips `data.content` while keeping `name`, `path`, `pluginName`, `source`, `trigger`, `allowedTools`, `contentChars`; `assistant.message`/`assistant.reasoning` strip `encryptedContent` and `reasoningOpaque`.
- **Stable `eventId` pairing & sub-agent parent correlation:**
  - `subagent.started` (`toolCallId: 'sub-1'`) → `eventId: 'subagent:sub-1'`, `status: 'running'`.
  - Child `tool.execution_start` (`toolCallId: 't-1'`, `parentToolCallId: 'sub-1'`) → `eventId: 'tool:t-1'`, `parentEventId: 'subagent:sub-1'`.
  - Child `tool.execution_complete` (`toolCallId: 't-1'`, `parentToolCallId: 'sub-1'`, `success: true`) → same `eventId: 'tool:t-1'`, `parentEventId: 'subagent:sub-1'`, `status: 'succeeded'`.
  - Child event with `agentId` matching an active sub-agent (and no `parentToolCallId`) attaches to `subagent:sub-1`.
  - `subagent.completed` (`toolCallId: 'sub-1'`) → `eventId: 'subagent:sub-1'`, `status: 'succeeded'`, retains `durationMs`, `totalTokens`, `totalToolCalls`.
- **Delta drop & shell-output coalescing:**
  - `assistant.message_delta`, `assistant.reasoning_delta`, `assistant.tool_call_delta`, `assistant.streaming_delta` return `[]`.
  - Rapid `tool.shell_output` chunks buffer and flush once `>= 500 ms` elapses, `>= 4,000` chars accumulate, `tool.execution_complete` arrives, or `flush()` is called; capped at 20 trace chunks per `toolCallId`.
- **Unknown & malformed fallback:** Unrecognized `type: 'future.quantum_event'` produces `level: 4 ('debug')`, `category: 'other'`, `sdkType: 'future.quantum_event'`, safe scalar summary; malformed `data` (null/primitive/circular) never throws.

- [ ] **Step 2: Run test to verify failure**

Run: `npx vitest run src/server/runs/activity/normalize.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement `src/server/runs/activity/normalize.ts`**

Build the static `SDK_EVENT_CLASSIFICATIONS` lookup table matching spec §5.1 verbatim across all 158 event types, plus per-category safe payload extractors (always passing extracted strings through `redactSecrets` + `fitActivityPayload`), stateful `subagentToolCallIds` / `activeSubagentByAgentId` correlation maps, and per-`toolCallId` shell/partial-output coalescer (`500 ms`, `4_000 chars`, `max 20 chunks`). Wrap extraction in `try/catch` degrading safely to `other`.

- [ ] **Step 4: Run normalizer tests and commit**

Run: `npx vitest run src/server/runs/activity/normalize.test.ts`
Expected: PASS.

```bash
git add src/server/runs/activity/normalize.ts src/server/runs/activity/normalize.test.ts
git commit -m "feat(runs): implement 158-event Copilot SDK normalizer and coalescer

Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 4: Generalized Activity SSE Bus & Tier-Capped `ActivityIngestPort`

**Files:**
- Create: `src/server/runs/activity/bus.ts`
- Create: `src/server/runs/activity/bus.test.ts`
- Create: `src/server/runs/activity/ingest.ts`
- Create: `src/server/runs/activity/ingest.test.ts`

**Interfaces:**
- Consumes: `RunStore.appendActivityEvent`, `src/server/runs/activity/types.ts`, `src/server/runs/activity/redact.ts`.
- Produces:
  - `ActivityStreamMessage = { type: 'event'; event: ActivityEventRecord } | { type: 'done'; runId: string; state: string; finalized: true }`
  - `ActivityEventBus`: `publish(event)`, `notifyFinalized(runId, state)`, `subscribe(runId, listener)`, `trackStream(closeFn)`, `closeAllStreams()`, `activeStreamCount()`
  - `createActivityEventBus(): ActivityEventBus`
  - `createActivityIngest(deps: { store: RunStore; bus: ActivityEventBus; now?: () => number; caps?: Partial<Record<'info' | 'debug' | 'trace', number>> }): ActivityIngestPort`
    - `record(input: ActivityEventInput): ActivityEventRecord | null`
    - `recordMany(inputs: readonly ActivityEventInput[]): ActivityEventRecord[]`
    - `finalize(runId: string, state: string, at?: number): void`

- [ ] **Step 1: Write failing bus & ingest tests (`bus.test.ts`, `ingest.test.ts`)**

Cover:
- `bus.test.ts`: per-run fanout, listener error isolation, unsubscribe cleanup, `notifyFinalized`, `trackStream`/`closeAllStreams`.
- `ingest.test.ts`:
  - Persists to `RunStore` *before* publishing to `ActivityEventBus`; duplicate `sourceVersion` returns `null` and does **not** publish to the bus.
  - **Review Focus #3:** With `caps: { trace: 1000 }` (and default `info: 2000`, `debug: 2000`), ingesting 1,200 `trace` events for one `sessionRowId` persists 1,000 `trace` rows + exactly **one** `warn` `supervisor.events_capped` row (`level: 2`), drops the remaining 200 `trace` rows, and still persists subsequent `error` (`level: 1`), `warn` (`level: 2`), and `info` (`level: 3`) events for the same `sessionRowId`.
  - `finalize(runId, state)` marks `activity_finalized_at` in `RunStore` and calls `bus.notifyFinalized(runId, state)`.

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run src/server/runs/activity/bus.test.ts src/server/runs/activity/ingest.test.ts`
Expected: FAIL (modules not found).

- [ ] **Step 3: Implement `bus.ts` and `ingest.ts`**

Track per-`(sessionRowId, level)` counts in `ingest.ts` (keyed only for capped tiers `3 | 4 | 5` with an LRU/bounded map or per-session reset so memory stays bounded). Redact/fit `payload` via `fitActivityPayload` before `store.appendActivityEvent`, then publish returned record to `bus`.

- [ ] **Step 4: Run tests and commit**

Run: `npx vitest run src/server/runs/activity/bus.test.ts src/server/runs/activity/ingest.test.ts`
Expected: PASS.

```bash
git add src/server/runs/activity/bus.ts src/server/runs/activity/bus.test.ts src/server/runs/activity/ingest.ts src/server/runs/activity/ingest.test.ts
git commit -m "feat(runs): add generalized ActivityEventBus and tier-capped ActivityIngestPort

Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 5: Runtime Adapters — Factory-Managed, GitHub-Managed, Engine/Finalizer, Snapshot Hydrator & BYOC Contract

**Files:**
- Modify: `src/server/runs/factory-managed/local-sessions.ts` + `local-sessions.test.ts`
- Modify: `src/server/runs/github-managed/copilot-sessions.ts` + `copilot-sessions.test.ts`
- Modify: `src/server/runs/engine.ts` + `engine.test.ts`
- Modify: `src/server/runs/commands.ts`
- Modify: `src/server/runs/snapshot-hydrator.ts` + `snapshot-hydrator.test.ts`
- Modify: `src/server/byoc/protocol.ts` + `src/server/byoc/protocol.test.ts`

**Interfaces:**
- Consumes: `ActivityIngestPort` (Task 4), `createSdkEventNormalizer` (Task 3), `RunStore` v41 methods (Task 1).
- Produces:
  - `LocalSessionSupervisorOptions.activityIngest: ActivityIngestPort` (replacing `consoleBus`).
  - `PhaseContext.activityIngest?: ActivityIngestPort` for GitHub-managed `progressOf` and `engine.ts`.
  - `HydrateRunSnapshotInput.activityIngest?: ActivityIngestPort` for mirrored runs.
  - `ParsedRpc` variant `{ kind: 'request'; id: RpcId; method: 'session.activity_batch'; params: SessionActivityBatchParams }` and `createByocActivityIngestHandler(ingest: ActivityIngestPort)` returning `{ accepted: number; deduped: number }`.

- [ ] **Step 1: Write failing tests for Factory-managed full-SDK ingestion in `local-sessions.test.ts`**

Add tests verifying that `local-sessions.ts` ingests `subagent.started` → nested `tool.execution_start`/`complete` → `subagent.completed`, `skill.invoked` (without raw `content`), `assistant.reasoning`, `assistant.intent`, `session.compaction_start`/`complete`, `session.warning`, `hook.start`/`end`, `session.usage_info`, permission guard approve/reject, transient retry (`warn`), and flushes coalesced `tool.shell_output` chunks when the turn ends — while still recording coarse `run_activity` entries and keeping circuit-breaker/stall-watchdog behavior intact.

- [ ] **Step 2: Write failing tests for GitHub-managed observations, engine finalization drain & tiered pruning (`copilot-sessions.test.ts`, `engine.test.ts`)**

Cover:
- `progressOf` emits deduplicated `github.task_state`, `github.model_resolved`, `github.usage_observed`, `github.task_error`, and `github.artifact_linked` events; repeated identical polls insert zero duplicates.
- Immediate finalization on `reject`, `mergeRun`, `ACCESS_LOST`, and completed `factory_managed` turns.
- Deferred finalization on a `github_managed` terminal transition whose final observation fails transiently: `engine.advanceFinalizations()` retries up to 3 times (`5s/15s/30s` backoff) and force-finalizes with a `warn` `engine.finalization_incomplete` event on exhaustion or `ACCESS_LOST`.
- Tiered 30-day retention in `engine.ts` calls `store.pruneOldActivityEvents(cutoff)` keeping `error`/`warn`/`info` and pruning `debug`/`trace`.

- [ ] **Step 3: Write failing tests for mirrored snapshot projection (`snapshot-hydrator.test.ts`) and BYOC `session.activity_batch` (`byoc` protocol tests)**

Cover:
- `hydrateRunSnapshot` projects mirrored `run_activity` rows into `run_activity_events` with deterministic `source_version = 'mirror:...'`, notifies `activityBus`, is idempotent on re-hydration, and sets `activity_finalized_at` when the mirrored run is terminal.
- `parseJsonRpcMessage` accepts `session.activity_batch` requests with `id` and `events.length <= 100` (rejecting > 100 or missing `id`), and `createByocActivityIngestHandler` normalizes raw SDK events with `source_version = 'byoc:' + sessionRowId + ':' + event.id`, returning `{ accepted, deduped }`.

- [ ] **Step 4: Run tests to verify failure**

Run: `npx vitest run src/server/runs/factory-managed/local-sessions.test.ts src/server/runs/github-managed/copilot-sessions.test.ts src/server/runs/engine.test.ts src/server/runs/snapshot-hydrator.test.ts`
Expected: FAIL.

- [ ] **Step 5: Implement all four adapters (`local-sessions.ts`, `copilot-sessions.ts`, `engine.ts`/`commands.ts`, `snapshot-hydrator.ts`, `byoc/protocol.ts`)**

- In `local-sessions.ts`: instantiate `createSdkEventNormalizer` per attempt, feed every `session.on(event)` into it + `activityIngest.recordMany(...)`, preserve stall timer, tool/failure counters, circuit breaker, and coarse `run_activity` writes; call `normalizer.flush()` in `finally`/completion before ending the turn.
- In `copilot-sessions.ts`: pass `activityIngest` on `PhaseContext` and emit deterministic `sourceVersion` events whenever `task.state`, `resolvedModel`, `usage`, `task.error`, or `pullNumbers` are observed.
- In `engine.ts` & `commands.ts`: mirror `engine.*` lifecycle events on `addActivity` / state / check / review changes; call `activityIngest.finalize(run.id, run.state)` immediately on non-deferred terminal transitions; add bounded post-terminal finalization drain loop (3 attempts / 60s max, backoff `5s/15s/30s`) reading `store.runsPendingActivityFinalization()`; switch retention job to `store.pruneOldActivityEvents()`.
- In `snapshot-hydrator.ts`: project incoming `snapshot.activity` into `activityIngest` (with SHA-256 deterministic `sourceVersion`) and finalize terminal mirrored runs.
- In `src/server/byoc/protocol.ts`: add `SessionActivityBatchParamsSchema` (`events` array `maxItems: 100`), parse branch, and `createByocActivityIngestHandler(ingest)`.

- [ ] **Step 6: Run adapter test suite and commit**

Run: `npx vitest run src/server/runs/factory-managed/local-sessions.test.ts src/server/runs/github-managed/copilot-sessions.test.ts src/server/runs/engine.test.ts src/server/runs/snapshot-hydrator.test.ts src/server/byoc/`
Expected: PASS.

```bash
git add src/server/runs/factory-managed/local-sessions.ts src/server/runs/factory-managed/local-sessions.test.ts src/server/runs/github-managed/copilot-sessions.ts src/server/runs/github-managed/copilot-sessions.test.ts src/server/runs/engine.ts src/server/runs/engine.test.ts src/server/runs/commands.ts src/server/runs/snapshot-hydrator.ts src/server/runs/snapshot-hydrator.test.ts src/server/byoc/
git commit -m "feat(runs): wire Factory-managed, GitHub-managed, mirrored, and BYOC activity adapters

Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 6: Shared TypeBox Wire Schemas, `Runs` Reads/Stream & Fastify HTTP Routes

**Files:**
- Modify: `src/shared/api/schemas.ts` + `schemas.test.ts`
- Modify: `src/server/http/portal-modules.ts`
- Modify: `src/server/runs/reads.ts` + `reads.test.ts`
- Modify: `src/server/runs/module.ts` + `module.test.ts`
- Modify: `src/server/http/routes.ts` + `routes.test.ts`
- Delete: `src/server/runs/factory-managed/console-bus.ts` + `console-bus.test.ts`

**Interfaces:**
- Consumes: `ActivityEventBus`, `ActivityIngestPort`, `RunStore.activityEvents`, `RunStore.activityLevelCounts`.
- Produces:
  - TypeBox schemas in `ApiSchemas`: `runActivityLevel`, `runActivityCategory`, `runActivityStatus`, `runActivityQuery`, `runActivityEvent`, `runActivity` (retiring `runConsoleQuery`, `runConsoleEvent`, `runConsole`).
  - `GET /api/runs/:id/activity` returning `ApiDto<'runActivity'>` (`{ runId, workMode, live, finalized, mirrored, sessions, levelCounts, events, firstSeq, nextSeq, hasEarlier, hasMore }`).
  - `GET /api/runs/:id/activity/stream` emitting SSE `event: activity` (`id: <seq>`) filtered by `minLevel`, `categories`, `sessionId`, `pieceId`, with `Last-Event-ID` resume, 15s `: keepalive`, periodic authorization re-checks, and `event: done` (`{ runId, state, finalized: true }`) once terminal & finalized.

- [ ] **Step 1: Write failing schema, reads, module, and HTTP route tests**

Update & expand tests in `schemas.test.ts`, `reads.test.ts`, `module.test.ts`, and `routes.test.ts` covering:
- `GET /api/runs/:id/activity` with default `minLevel=info`, explicit `minLevel=debug`/`trace`, comma-separated `categories=tool,subagent`, `sessionId`, `pieceId`, `tail=1`, `beforeSeq`, `afterSeq`, returning accurate `levelCounts`, `finalized`, and `mirrored`.
- Rejecting invalid `minLevel` or unknown `categories` with 400 validation error.
- `GET /api/runs/:id/activity/stream` replays matching SQLite rows first, applies `minLevel`/`categories`/`sessionId`/`pieceId` filters to live bus events too, honors `Last-Event-ID`, emits `event: done` only when `finalized === true`, and works for **both** `factory_managed` and `github_managed` runs.
- `GET /api/runs/:id/console` returns 404 (cleanly retired) and `runDetail.activity` remains unchanged.

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run src/shared/api/schemas.test.ts src/server/runs/reads.test.ts src/server/runs/module.test.ts src/server/http/routes.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement schemas, `reads.ts`, `module.ts`, `portal-modules.ts`, `routes.ts`, and remove `console-bus.ts`**

- Always instantiate `activityBus = createActivityEventBus()` and `activityIngest = createActivityIngest({ store, bus: activityBus, now })` in `createRuns()` regardless of whether `local` is configured.
- Pass `activityIngest` into `supervisor`, `createRunEngine`, and `hydrateRunSnapshot`.
- Close all SSE streams via `activityBus.closeAllStreams()` on server shutdown.
- Delete `src/server/runs/factory-managed/console-bus.ts` and `console-bus.test.ts`.

- [ ] **Step 4: Run server test suite for touched modules and commit**

Run: `npx vitest run src/shared/api/schemas.test.ts src/server/runs/reads.test.ts src/server/runs/module.test.ts src/server/http/routes.test.ts`
Expected: PASS.

```bash
git add -A src/shared/api/ src/server/http/ src/server/runs/
git commit -m "feat(http): expose unified GET /api/runs/:id/activity and SSE stream

Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 7: Frontend Activity Client (SSE + REST Fallback) & Pure Timeline Folding / Nesting Model

**Files:**
- Create: `src/web/runs/activity-client.ts`
- Create: `src/web/runs/activity-client.test.ts`
- Create: `src/web/runs/activity-model.ts`
- Create: `src/web/runs/activity-model.test.ts`
- Delete: `src/web/runs/console-client.ts` + `console-client.test.ts`

**Interfaces:**
- Consumes: `ApiDto<'runActivity'>`, `ApiDto<'runActivityEvent'>`, `readPortal` (`src/web/portal-read.ts`).
- Produces:
  - `ActivityConnectionState = 'connecting' | 'live' | 'reconnecting' | 'polling' | 'closed'`
  - `readRunActivity(runId: string, options: ReadRunActivityOptions, signal: AbortSignal): Promise<ApiDto<'runActivity'>>`
  - `openRunActivityStream(runId: string, options: OpenRunActivityStreamOptions): { close(): void }`
  - `FoldedActivityNode`: `{ key: string; eventId: string; parentEventId: string | null; firstSeq: number; lastSeq: number; startedAt: string; endedAt: string | null; durationMs: number | null; level: ActivityLevelName; category: ActivityCategory; status: ActivityStatus; sdkType: string; title: string; pieceId: string | null; sessionRowId: string | null; runtimeSource: RuntimeSource; payload: Record<string, unknown>; rawEvents: ApiDto<'runActivityEvent'>[]; children: FoldedActivityNode[]; orphanParentId: string | null }`
  - `buildActivityTimeline(events: readonly ApiDto<'runActivityEvent'>[]): FoldedActivityNode[]` (folds by `eventId` and builds nested parent/child forest with safe orphan handling)

- [ ] **Step 1: Write failing tests in `activity-client.test.ts` and `activity-model.test.ts`**

Cover:
- `activity-client.test.ts`:
  - Query serialization for `minLevel`, `categories[]`, `sessionId`, `pieceId`, `afterSeq`, `beforeSeq`, `tail`, `limit`.
  - SSE `activity` frame deduplication by `seq` and `done` termination.
  - **Review Focus #4:** After 3 consecutive `EventSource` errors on an active run, closes `EventSource`, transitions state to `'polling'`, polls `GET /api/runs/:id/activity?afterSeq=<lastSeq>` on `pollIntervalMs` (default `3_000`, injectable for tests), deduplicates `seq`, and stops + invokes `onDone` only when `response.finalized === true`.
- `activity-model.test.ts`:
  - Folds paired `tool.execution_start` + `tool.execution_complete` (and `subagent.started` + `subagent.completed`, `hook.start` + `hook.end`, `permission.requested` + `permission.completed`, `compaction_start` + `compaction_complete`) into one `FoldedActivityNode` with computed `durationMs`, final `status`/`level`, and merged `arguments`/`result`/`error` payload.
  - Nests child nodes under their `parentEventId` (`subagent:<id>` or `tool:<id>`).
  - **Review Focus #1:** When child event arrives *before* its `subagent.started` parent, `buildActivityTimeline([child])` returns the child at root with `orphanParentId: 'subagent:sub-1'`; when `subagent.started` arrives later, `buildActivityTimeline([child, parent])` nests the child cleanly under `parent.children` with `orphanParentId: null` and zero duplicate keys.

- [ ] **Step 2: Run UI unit tests to verify failure**

Run: `npx vitest run --config vitest.ui.config.ts src/web/runs/activity-client.test.ts src/web/runs/activity-model.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `activity-client.ts`, `activity-model.ts`, and remove `console-client.ts`**

Keep `activity-model.ts` 100% pure (zero DOM/Svelte imports) so timeline folding and tree construction are trivial to test and memoize with `$derived`.

- [ ] **Step 4: Run tests and commit**

Run: `npx vitest run --config vitest.ui.config.ts src/web/runs/activity-client.test.ts src/web/runs/activity-model.test.ts`
Expected: PASS.

```bash
git add -A src/web/runs/activity-client.ts src/web/runs/activity-client.test.ts src/web/runs/activity-model.ts src/web/runs/activity-model.test.ts src/web/runs/console-client.ts src/web/runs/console-client.test.ts
git commit -m "feat(web): add unified activity SSE/polling client and timeline tree model

Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 8: Unified `RunActivityTab.svelte`, `RunDetailPage.svelte` Integration, Docs & Final Verification

**Files:**
- Create: `src/web/runs/RunActivityTab.svelte`
- Create: `src/web/runs/RunActivityTab.test.ts`
- Modify: `src/web/runs/RunDetailPage.svelte` + `RunDetailPage.test.ts`
- Delete: `src/web/runs/SessionConsole.svelte` + `SessionConsole.test.ts`
- Modify: `docs/adr/0030-factory-managed-local-sdk-orchestrator.md`
- Modify: `.containerignore`
- Remove or update: `docs/plans/issue-137/adr.md`, `docs/plans/issue-137/plan.md`

**Interfaces:**
- Consumes: `activity-client.ts`, `activity-model.ts` (Task 7), `RunDetail` (`control-room-client.ts`), `When.svelte`.
- Produces:
  - `<RunActivityTab {runId} runState={run.state} workMode={run.workMode} mirrored={isMirroredRun(run)} pieces={detail.pieces} sessions={sortedSessions} selectedSessionId={activitySessionId} onSelectSession={...} />`

- [ ] **Step 1: Write failing component tests in `src/web/runs/RunActivityTab.test.ts` and update `RunDetailPage.test.ts`**

Cover:
- Renders 5-tier Log Level selector (`Error`, `Warn`, `Info` default active, `Debug`, `Trace`) with `levelCounts` badges; clicking `Debug` or `Trace` re-queries `readRunActivity` with `minLevel` and re-opens the stream.
- Renders multi-select category filter chips (Tools, Sub-agents, Skills, Messages, Reasoning, Permissions, Hooks, MCP, Context, Usage, Lifecycle, Errors, Other) and session/piece dropdowns.
- Timeline mode folds paired start/complete events, nests sub-agent children under collapsible parent rows, renders orphan children safely at root and re-parents when parent arrives over SSE *(Review Focus #1)*.
- Raw log mode displays individual events with `sdkType` badges.
- Truncates payloads > 800 chars or > 12 lines with accessible `<button type="button" aria-expanded>` expand/collapse; never injects raw HTML.
- Explicit loading, empty, error+retry, `"Load earlier"`, `"Jump to latest"`, `"Mirrored · synced snapshot"`, `"Polling fallback"`, and `"Finalizing…"` / `"Complete"` states.
- `RunDetailPage.test.ts`: confirms no Console tab exists, Activity tab renders `RunActivityTab`, Sessions `"Inspect activity"` jumps to Activity pre-filtered to that session, and Pieces tab still renders `detail.activity.slice(0, 5)`.

- [ ] **Step 2: Run UI tests to verify failure**

Run: `npx vitest run --config vitest.ui.config.ts src/web/runs/RunActivityTab.test.ts src/web/runs/RunDetailPage.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `RunActivityTab.svelte`, update `RunDetailPage.svelte`, and remove `SessionConsole.svelte`**

Follow spec §9 verbatim (5-tier selector, 13 category chips, session/piece selects, Timeline vs. Raw log toggle, recursive/collapsible sub-agent rows, `MAX_CLIENT_EVENTS = 2_000`, `COLLAPSE_CHARS = 800`, `COLLAPSE_LINES = 12`, non-flooding `aria-live="polite"` status region). Remove `SessionConsole.svelte` and `SessionConsole.test.ts`.

- [ ] **Step 4: Update `docs/adr/0030-factory-managed-local-sdk-orchestrator.md`, `.containerignore`, and supersede `docs/plans/issue-137/`**

- Amend ADR 0030 with the unified `run_activity_events` table and tiered 30-day retention (`debug`/`trace` pruned after 30 days; `error`/`warn`/`info` retained for run lifetime).
- Update `.containerignore`: add `!src/server/persistence/20261213220000-runs-unified-activity-events.sql`, `!src/server/runs/activity/`, `src/server/runs/activity/**`, and every new `.ts`/`.svelte` file; remove deleted `console-bus.*`, `console-client.*`, and `SessionConsole.*` entries.
- Remove the stale pre-merge `docs/plans/issue-137/` drafts (superseded by `docs/superpowers/specs/2026-12-13-unified-run-activity-design.md` and this plan).

- [ ] **Step 5: Run full type-check and coverage verification**

Run: `npm run check`
Expected: 0 errors from `tsc` and `svelte-check`.

Run: `npm run coverage`
Expected: All server and Svelte UI tests PASS with >= 95% lines/statements/branches/functions coverage on both suites.

- [ ] **Step 6: Commit**

```bash
git add -A src/web/runs/ docs/adr/0030-factory-managed-local-sdk-orchestrator.md .containerignore docs/plans/issue-137/
git commit -m "feat(web): merge Console into unified live RunActivityTab with 5-tier levels

Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```
