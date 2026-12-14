# Unified Run Activity & Full Copilot SDK Event Propagation Design

**Date:** 2026-12-13  
**Status:** Approved (2026-12-13)  
**Issues / PR:** `#137`, PR `#139` (supersedes pre-merge drafts in `docs/plans/issue-137/`)  
**Relates to:** ADRs `0004`, `0005`, `0010`, `0011`, `0018`, `0020`, `0021`, `0023`, `0024`, `0030`; `docs/superpowers/specs/2026-12-12-factory-managed-hardening-and-console-design.md`

---

## 1. Intent and Why

Today the Run Detail page splits observability across two incomplete surfaces:

- The **Activity** tab renders at most 30 coarse `run_activity` rows (`state`, `effect`, `note`, `turn_started`, `turn_ended`, `tool`) polled every 8 seconds via `runDetail.activity`.
- The **Console** tab (merged on `main` via `#117`/`#126`) streams SSE events from `run_local_session_events`, but only for `factory_managed` runs and only after `local-sessions.ts` drops >95% of `@github/copilot-sdk@1.0.34`'s 158 `SessionEvent` types (observing only `tool.execution_start`, `tool.execution_complete`, `session.error`, `assistant.turn_start`, and `assistant.message`).

The owner wants **one unified, live, durable Activity tab** (merging the Console tab into Activity) that:
1. Surfaces the **full breadth of Copilot SDK events and data points** for **Factory-managed** and **BYOC** runs — including tool calls, sub-agent spawns and nested child activity, skill loads and invocations, reasoning and intent, assistant messages, permissions, hooks, MCP servers/tools, compaction/truncation, workspace file changes, usage/cost telemetry, warnings, errors, and unknown future events.
2. Surfaces **everything GitHub's REST API and Agent Tasks API return** for **GitHub-managed** runs (session discovery, state transitions, model resolution, credit/request usage deltas, errors, linked PR artifacts, PR head/check updates, review rounds, and engine lifecycle) without inventing unobservable events.
3. Organizes events into a **5-tier `LogLevel` severity/verbosity model** (`error`, `warn`, `info`, `debug`, `trace`) paired with **category/event-type filtering**, session/piece filtering, start/complete lifecycle pairing, nested sub-agent trees, and a raw chronological log view.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Merge Console into Activity:** Retire the separate Console tab in `RunDetailPage.svelte`; the **Activity** tab becomes the single live and historical observability surface for every run and every runtime.
- **Full 158-event Copilot SDK coverage:** Classify every `SessionEvent` variant in `@github/copilot-sdk@1.0.34` through one table-driven normalizer with an explicit `other` fallback so unrecognized or future SDK events are preserved and never crash a run or the UI.
- **Accurate sub-agent & nested tool hierarchy:** Correlate child events via `data.parentToolCallId` / `event.agentId` against `subagent.started.data.toolCallId` (and nested tool `toolCallId`), not the SDK's linear causal `event.parentId` chain.
- **5-tier LogLevel + event-type filtering:** Support cumulative severity threshold filtering (`error` <= `warn` <= `info` <= `debug` <= `trace`, defaulting to `info`) combined with multi-select category pills, session filter, and piece filter — backed by indexed SQL queries so multi-thousand-event sessions remain responsive.
- **Unified SSE + paginated REST delivery across all runtimes:** Persist first to SQLite, then push over one generalized run-level SSE bus (`GET /api/runs/:id/activity/stream` with `Last-Event-ID` resume and 15s keepalive), backed by cursor-paginated `GET /api/runs/:id/activity` and automatic REST polling fallback if SSE fails, stopping only once the backend reports `finalized: true`.
- **Single ingestion seam for Factory-managed, GitHub-managed, and BYOC:** Provide one `ActivityIngestPort` consumed by `local-sessions.ts`, `github-managed` / `engine.ts`, and a typed BYOC JSON-RPC batch ingestion contract.
- **Strict secret redaction & cross-device snapshot safety:** Redact tokens, keys, auth headers, and sensitive URL query params before persistence, enforce hard per-event and per-tier caps, and keep detailed local telemetry strictly out of `RunBranchSnapshot` (`run_activity` remains the compact cross-device summary).

### Non-Goals
- Sending interactive user input into a running session from the Activity tab.
- Changing agent behavior, enabling skills/MCP on Factory-managed sessions (ADR 0010), or adding a new runtime.
- Implementing full BYOC run-session dispatch or Rust `src-byoc` runner changes in this PR (this PR defines and tests the server-side `ActivityIngestPort` and BYOC JSON-RPC `session.activity_batch` wire contract so BYOC runner emission plugs straight in when session dispatch lands).
- Replacing the global multi-page SSE event hub planned in ADR 0020 (this run-scoped Activity stream stays compatible with a future global hub).
- Inventing tool/skill/sub-agent events for GitHub-managed runs that GitHub's Agent Tasks API does not expose.

### Anti-Goals
- **Leaking secrets, tokens, or raw skill bodies / opaque encrypted reasoning:** No GitHub tokens, JWTs, PEM keys, Authorization headers, secret URL query params, raw `skill.invoked.data.content`, `encryptedContent`, or `reasoningOpaque` may ever be persisted or returned.
- **Leaking detailed SDK telemetry onto the Git artifact branch (`software-factory-artifacts-*`):** `snapshot-codec.ts` MUST continue exporting only coarse `run_activity` entries — never `run_activity_events`.
- **SQLite or browser collapse from streaming deltas:** Per-token deltas (`assistant.message_delta`, `assistant.reasoning_delta`, `assistant.tool_call_delta`, `assistant.streaming_delta`) must never create per-chunk SQLite rows.
- **Breaking existing `runDetail.activity` consumers:** The 5-item summary on `RunDetailPage.svelte`'s Pieces tab, `RunView.svelte`, and mirrored cross-device runs must keep working unchanged.
- **Silent event drops on terminal transitions:** A run reaching `completed`, `failed`, `stopped`, or `rejected` must not cut off live updates before final session/engine observations are committed and marked `finalized`.

---

## 3. Constraints and ADR Alignment

- **ADR 0004 (Storage):** All detailed activity lives in embedded SQLite (`factory.sqlite`); no sidecar log files or external stores.
- **ADR 0005 & ADR 0020 (Persist first, then push):** Every event commits to `run_activity_events` before `activityBus` notifies SSE subscribers. Clients resume via `Last-Event-ID` / `afterSeq` and fall back to REST polling if SSE cannot connect.
- **ADR 0010 (Three runtimes behind one contract):** Normalization, persistence, API, and UI branch on observed event data and capabilities, never hard-coding runtime-specific UI views.
- **ADR 0011 (One owner, no feature flags):** Always enabled for every run; no flags or opt-in switches.
- **ADR 0021 (Module-owned tables & timestamped migrations):** Forward-only migration **v41** (`src/server/persistence/20261213220000-runs-unified-activity-events.sql`), registered in `migrations.ts`, covered in `migrations.test.ts`, and allowlisted in `.containerignore`.
- **ADR 0023 & ADR 0030 (Trust boundaries & local-only telemetry):** Detailed redacted SDK events are stored strictly in local `factory.sqlite` (`run_activity_events`) for owner inspection on the local portal origin — never written to server stdout logs, `run_activity`, or the Git artifact branch. All Activity UI text is rendered as escaped plain text (never `{@html}`).
- **Quality gates:** `npm run check` (`tsc` + `svelte-check`) clean; `npm run coverage` holds >= 95% lines/statements/branches/functions on both server and Svelte UI; every new file under `src/` is allowlisted in `.containerignore`.

---

## 4. Approaches Considered

| Approach | Summary | Trade-offs | Decision |
|---|---|---|---|
| **A. Unified Local Event Ledger (`run_activity_events`) + Generalized SSE Bus + Start/Complete Folding** | Keep `run_activity` untouched for cross-device `RunBranchSnapshot` and compact `runDetail.activity`. Add `run_activity_events` (backfilled from `run_local_session_events` in migration v41) for all runtimes with SQL-indexed `level` (1–5), `category`, `event_id`, `parent_event_id`, and `source_version` dedup. Generalize `console-bus.ts` into a run-wide Activity SSE bus and replace both Console and old Activity tabs with one unified `RunActivityTab.svelte`. | **For:** Zero ADR 0023 snapshot-leak risk; sub-100ms live SSE for all runtimes; fast SQL-indexed 5-tier + category filtering on long sessions; one normalizer and ingestion port for Factory-managed, BYOC, and GitHub-managed.<br>**Against:** One forward-only migration and replacing `SessionConsole.svelte` + `/console` routes with the unified Activity component and routes. | **Selected** |
| **B. Extend `run_activity` in place + filter in `snapshot-codec.ts`** | Store all SDK events directly in `run_activity`, drop `run_local_session_events`, and strip non-lifecycle rows during Git snapshot export. | **For:** One activity table.<br>**Against:** Higher ADR 0023 blast radius if snapshot filtering drifts; mixes cross-device mirrored rows with thousands of local `debug`/`trace` rows; harder migration of existing `run_local_session_events`. | Rejected |
| **C. SQLite metadata index + per-session NDJSON sidecar files on disk** | Store only envelopes in SQLite and write redacted JSON payloads into `<data>/session-events/<runId>/*.ndjson`. | **For:** Minimal SQLite file growth under heavy `trace` capture.<br>**Against:** Splits persistence across SQLite and disk (tension with ADR 0004), complicates atomic persist-then-push, backups, and run deletion cleanup; unnecessary given 16 KB bounded payloads and per-tier caps in SQLite WAL. | Rejected |

---

## 5. Complete Copilot SDK Event Taxonomy & 5-Tier LogLevel Mapping

Every event emitted by `@github/copilot-sdk@1.0.34` (158 variants in `session-events.d.ts`: 73 persisted, 85 ephemeral) and every synthetic `github.*` / `engine.*` / `supervisor.*` event maps deterministically to:
- **`level` (1–5):** `1 = error`, `2 = warn`, `3 = info` *(default UI threshold)*, `4 = debug`, `5 = trace`.
- **`category` (13 values):** `lifecycle`, `tool`, `subagent`, `skill`, `message`, `reasoning`, `permission`, `hook`, `mcp`, `context`, `usage`, `error`, `other`.
- **`status` (6 values):** `running`, `succeeded`, `failed`, `denied`, `cancelled`, `info`.

### 5.1 Complete Mapping Table

| Level | Category | SDK / Runtime Event Types | Key Extracted Data Points (`payload_json`) |
|---|---|---|---|
| **1 `error`** | `error` | `session.error`, `abort`, `model.call_failure`, GitHub task `failed`/`timed_out`/`cancelled`, supervisor circuit-break / unrecoverable failure | `errorType`, `errorCode`, `statusCode`, `remediation`, `reason`, `failureKind`, `providerErrorCode`, redacted `message` |
| **1 `error`** | `tool` | `tool.execution_complete` *(when `success === false`)* | `toolName`, `toolCallId`, `success: false`, `guardRejected`, `error.code`, redacted `error.message`, `shellExecution.exitCode`, `durationMs` |
| **1 `error`** | `subagent` | `subagent.failed` | `agentName`, `agentDisplayName`, `toolCallId`, `model`, `durationMs`, `totalTokens`, `totalToolCalls`, redacted `error` |
| **1 `error`** | `permission` | `permission.completed` *(denied/rejected)*, local guard `reject` | `requestId`, `toolCallId`, `decision`, `decisionSource`, `permissionKind`, redacted `feedback` |
| **1 `error`** | `hook` | `hook.end` *(when `success === false`)* | `hookInvocationId`, `hookType`, `success: false`, redacted `error` |
| **1 `error`** | `context` | `session.compaction_complete` *(when `success === false`)* | `compactionAttemptId`, `failureReason`, redacted `error`, `preCompactionTokens` |
| **1 `error`** | `mcp` | `mcp_app.tool_call_complete` *(when `success === false`)*, `session.mcp_server_status_changed` *(error/failed status)* | `serverName`, `toolName`, `status`, `errorClassification`, `durationMs`, redacted `error` |
| **2 `warn`** | `context` | `session.warning`, `session.truncation`, `session.session_limits_changed`, `session_limits_exhausted.requested`, `session_limits_exhausted.completed` | `warningType`, `remediation`, `messagesRemovedDuringTruncation`, `tokensRemovedDuringTruncation`, `tokenLimit`, redacted `message` |
| **2 `warn`** | `mcp` | `session.mcp_server_needs_reconnect`, `session.mcp_server_removed` | `serverName` |
| **2 `warn`** | `permission` | `permission.messageAuthorizationDegraded`, `session.permission_recovery` | `recoveryEpisodeId`, redacted summary |
| **2 `warn`** | `lifecycle` | `session.auto_tier_switch_failed`, supervisor transient `retry`, per-tier event cap `truncated` marker, GitHub task `waiting_for_user` | `attempt`, `backoffMs`, `category`, `droppedCount`, `tier`, redacted `reason` |
| **3 `info`** | `lifecycle` | `session.start`, `session.resume`, `session.task_complete`, `session.shutdown`, `session.model_change`, `session.mode_changed`, `session.plan_changed`, `session.todos_changed`, `session.workspace_file_changed`, `workflow.run_started`, `workflow.run_settled`, `engine.*` (run state, piece state, PR/check/review transitions, conflict stage), `github.*` (task discovered, state changed, model resolved, artifact linked) | `sessionId`, `selectedModel`, `previousModel`/`newModel`, `previousMode`/`newMode`, `operation`, `path`, `outcome`, `stopReason`, `codeChanges`, `totalNanoAiu`, `totalApiDurationMs`, `pullNumber`, `headSha`, `checks`, `verdict` |
| **3 `info`** | `tool` | `tool.execution_start`, `tool.execution_complete` *(when `success === true`)*, `tool.user_requested` | `toolName`, `toolCallId`, `mcpServerName`, `mcpToolName`, `readOnly`, `sandboxed`, `fileEdits` *(paths/counts)*, `shellExecution` *(exitCode/duration)*, `toolUsage`, redacted bounded `argumentsSummary` & `resultSummary` |
| **3 `info`** | `subagent` | `subagent.started`, `subagent.completed`, `subagent.selected` | `agentName`, `agentDisplayName`, `agentDescription`, `agentType`, `executionMode`, `toolCallId`, `model`, `cancelled`, `durationMs`, `totalTokens`, `totalToolCalls`, `tools` |
| **3 `info`** | `skill` | `session.skills_loaded`, `skill.invoked` | `skills` *(names/sources/counts)*; `name`, `path`, `pluginName`, `pluginVersion`, `source`, `trigger`, `allowedTools`, `invokedAtTurn`, `contentChars` *(never raw `content`)* |
| **3 `info`** | `message` | `assistant.turn_start`, `assistant.turn_end`, `assistant.message`, `assistant.intent`, `user.message`, `user_input.requested`, `user_input.completed`, supervisor `prompt` summary | `turnId`, `messageId`, `model`, `phase`, `intent`, `toolRequestCount`, `outputTokens`, redacted bounded `summary` & `detail` |
| **3 `info`** | `permission` | `permission.requested`, `permission.completed` *(approved)*, local guard `approve` | `requestId`, `toolCallId`, `permissionKind`, `decision`, `decisionSource`, `resolvedByHook` |
| **3 `info`** | `mcp` | `session.mcp_servers_loaded`, `session.mcp_server_status_changed` *(non-error)*, `mcp_app.tool_call_complete` *(when `success === true`)* | `servers` *(names/statuses)*, `serverName`, `status`, `toolName`, `durationMs` |
| **4 `debug`** | `reasoning` | `assistant.reasoning` | `reasoningId`, `turnId`, `model`, `chars`, redacted bounded `detail` *(never `encryptedContent` / `reasoningOpaque`)* |
| **4 `debug`** | `usage` | `assistant.usage`, `session.usage_info`, `session.usage_checkpoint`, `github.usage_observed`, supervisor `usage` | `model`, `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `reasoningTokens`, `cost`, `duration`, `finishReason`, `currentTokens`, `tokenLimit`, `totalNanoAiu`, `aiCredits`, `premiumRequests` |
| **4 `debug`** | `context` | `session.compaction_start`, `session.compaction_summarized`, `session.compaction_complete` *(when `success === true`)*, `session.info`, `instruction.update`, `system.notification` | `compactionAttemptId`, `trigger`, `preCompactionTokens`, `postCompactionTokens`, `tokensRemoved`, `messagesRemoved`, `infoType`, redacted `summary` |
| **4 `debug`** | `hook` | `hook.start`, `hook.end` *(when `success === true`)* | `hookInvocationId`, `hookType`, `success`, redacted bounded `inputSummary`/`outputSummary` |
| **4 `debug`** | `tool` | `tool.execution_progress`, `tool_search.activated`, `external_tool.requested`, `external_tool.completed`, `command.queued`, `command.execute`, `command.completed` | `toolCallId`, `progressMessage`, `strategy`, `toolNames`, `commandName`, `requestId` |
| **4 `debug`** | `subagent` | `subagent.configured`, `subagent.deselected` | `model`, `reasoningEffort`, `contextTier`, `multiTurn` |
| **4 `debug`** | `mcp` | `session.mcp_server_tools_loaded`, `mcp.oauth_required`, `mcp.oauth_completed`, `mcp.oauth_recovery_completed`, `mcp.headers_refresh_required`, `mcp.headers_refresh_completed`, `mcp.tools.list_changed`, `mcp.resources.list_changed`, `mcp.prompts.list_changed` | `serverName`, `toolCount`, event metadata *(strictly zero tokens/headers)* |
| **4 `debug`** | `lifecycle` | `session.tools_updated`, `session.custom_agents_updated`, `session.extensions_loaded`, `session.background_tasks_changed`, `session.completion_receipt`, `model.call_finished`, `elicitation.requested/completed`, `sampling.requested/completed`, `exit_plan_mode.requested/completed`, `human_response.recorded`, `capabilities.changed`, `commands.changed` | `model`, `agentCount`, `extensionCount`, `outcome`, `stopReason`, `successfulToolCount`, `failedToolCount`, `dispatchDurationMs` |
| **4 `debug`** | `other` | Any unrecognized / future SDK event type | `rawType`, `topLevelKeys`, redacted safe scalar summary |
| **5 `trace`** | `lifecycle` / `tool` / `permission` / `hook` / `context` / `other` | `session.idle`, `assistant.idle`, `assistant.message_start`, `hook.progress`, `permission.carriedForward`, `permission.messageAuthorization`, `permission.messageAuthorizationRead`, `permission.assentDetected`, `permission.contextualAuthorization`, `session.permissions_changed`, `auto_mode_switch.*`, `auto_mode_recovery_consent.*`, `auto_mode_recovery.outcome`, `session.auto_mode_resolved`, `session.auto_tier_recommendation`, `session.mode_notice_delivered`, `session.quota_observation`, `session.context_changed`, `session.context_cleared`, `session.handoff`, `session.snapshot_rewind`, `session.title_changed`, `session.remote_steerable_changed`, `session.journal_link`, `session.binary_asset`, `session.custom_notification`, `session.indexed_search`, `session.schedule_*`, `session.autopilot_*`, `session.managed_*`, `session.fusion_*`, `assistant.fusion_*`, `assistant.server_tool_progress`, `pending_messages.modified`, `system.message`, `workflow.run_updated`, `ide.*`, `session.canvas.*`, `session.extensions.attachments_pushed`, `ui.ephemeral_query`, and **coalesced** `tool.shell_output` / `tool.execution_partial_result` chunks | Bounded safe metadata; for coalesced shell/partial output: `toolCallId`, `stream`, `chunkCount`, redacted bounded text |

### 5.2 Streaming Delta & Coalescing Policy
- **Dropped from SQLite persistence (never persisted per token):** `assistant.message_delta`, `assistant.reasoning_delta`, `assistant.tool_call_delta`, `assistant.streaming_delta`. The completed `assistant.message` / `assistant.reasoning` / `tool.execution_start` events carry the authoritative content.
- **Coalesced before persistence (`trace` level):** `tool.shell_output` and `tool.execution_partial_result` are buffered per `toolCallId` in memory and flushed at most once every **500 ms** or **4,000 chars** (capped at 20 trace chunks per `toolCallId`), and flushed when `tool.execution_complete` arrives.

---

## 6. Persistence & Migration Design (Schema v41)

### 6.1 Table Separation (ADR 0023 Invariant)
- **`run_activity` (unchanged):** Continues storing compact cross-device lifecycle rows (`state`, `effect`, `note`, `turn_started`, `turn_ended`, `tool`). `snapshot-codec.ts` and `runDetail.activity` read only `run_activity`, guaranteeing zero local SDK payload leakage onto `software-factory-artifacts-*`.
- **`run_local_session_events` (retained as deprecated legacy table):** Existing rows are backfilled into `run_activity_events` during migration v41; new code writes only to `run_activity_events`. Keeping the table avoids destructive schema drops in forward-only migrations.
- **`runs.activity_finalized_at`:** Added via `ALTER TABLE runs ADD COLUMN activity_finalized_at INTEGER;` to record durable finalization once a terminal run's active observations have drained.

### 6.2 `run_activity_events` Schema (`20261213220000-runs-unified-activity-events.sql`)

```sql
ALTER TABLE runs ADD COLUMN activity_finalized_at INTEGER;

CREATE TABLE run_activity_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT,
  session_row_id TEXT,
  runtime_source TEXT NOT NULL CHECK (runtime_source IN (
    'factory_managed', 'byoc', 'github_managed', 'engine'
  )),
  event_id TEXT NOT NULL CHECK (length(event_id) BETWEEN 1 AND 256),
  source_version TEXT CHECK (source_version IS NULL OR length(source_version) <= 256),
  parent_event_id TEXT CHECK (parent_event_id IS NULL OR length(parent_event_id) <= 256),
  sdk_type TEXT NOT NULL CHECK (length(sdk_type) BETWEEN 1 AND 128),
  category TEXT NOT NULL CHECK (category IN (
    'lifecycle', 'tool', 'subagent', 'skill', 'message', 'reasoning',
    'permission', 'hook', 'mcp', 'context', 'usage', 'error', 'other'
  )),
  level INTEGER NOT NULL CHECK (level BETWEEN 1 AND 5),
  status TEXT NOT NULL CHECK (status IN (
    'running', 'succeeded', 'failed', 'denied', 'cancelled', 'info'
  )),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json) AND length(payload_json) <= 16384),
  occurred_at INTEGER NOT NULL
) STRICT;

CREATE INDEX run_activity_events_by_run
  ON run_activity_events(run_id, seq);
CREATE INDEX run_activity_events_by_run_level
  ON run_activity_events(run_id, level, seq);
CREATE INDEX run_activity_events_by_session
  ON run_activity_events(run_id, session_row_id, seq);
CREATE UNIQUE INDEX run_activity_events_dedup
  ON run_activity_events(run_id, source_version)
  WHERE source_version IS NOT NULL;
CREATE INDEX run_activity_events_prune
  ON run_activity_events(run_id, level)
  WHERE level >= 4;
CREATE INDEX runs_pending_activity_finalization
  ON runs(updated_at)
  WHERE activity_finalized_at IS NULL
    AND state IN ('completed', 'rejected', 'stopped', 'failed');
```

### 6.3 Migration Backfill
Inside migration v41's transaction:
1. Backfill existing `run_local_session_events` rows into `run_activity_events` (mapping `kind` → `category`/`level`/`status`/`sdk_type`, deriving `event_id` from `toolCallId` when present or `'legacy-console:' || seq`, and joining `run_sessions.piece_id` when available).
2. Backfill existing `run_activity` rows for runs that have no `run_activity_events` yet (and for `github_managed` / engine lifecycle history) using deterministic `source_version = 'legacy-activity:' || id`, so completed historical runs immediately display their full timeline in the unified Activity tab.
3. Mark already-terminal runs (`state IN ('completed', 'rejected', 'stopped', 'failed')`) with `activity_finalized_at = updated_at`.

### 6.4 Per-Turn Storage Caps & Tiered Retention
To prevent noisy `debug`/`trace` events from ever starving critical `error`/`warn`/`info` events in long sessions:
- **`error` (1) & `warn` (2):** Always persisted (subject to per-event 16 KB `payload_json` cap).
- **`info` (3):** Up to **2,000** events per session turn.
- **`debug` (4):** Up to **2,000** events per session turn.
- **`trace` (5):** Up to **1,000** events per session turn.
- When any tier hits its cap for a session turn, emit **one** `warn` event (`sdk_type: 'supervisor.events_capped'`, `category: 'lifecycle'`) noting the capped tier and continue recording uncapped tiers.
- **Tiered retention *(builder-check call — reconciles ADR 0020 rule 16 & ADR 0030)*:** 30 days after a run reaches a terminal state, `engine.ts`'s periodic retention job prunes `debug` (4) and `trace` (5) rows from `run_activity_events` (plus any legacy `run_local_session_events` rows), while retaining `error` (1), `warn` (2), and `info` (3) rows for the lifetime of the run so historical runs remain fully inspectable. ADR 0030 will be amended to document this tiered policy.

### 6.5 Cross-Device Mirrored Runs (`syncMode === 'mirrored'`) *(builder-check call)*
- Because `run_activity_events` is local-only and excluded from `RunBranchSnapshot`, `hydrateRunSnapshot()` projects incoming mirrored `run_activity` rows idempotently into `run_activity_events` (`runtime_source = 'engine'`, `category = 'lifecycle'`, `level = 3`, deterministic `source_version = 'mirror:' || sha256(occurredAt + kind + pieceId + label)`), publishes any newly inserted rows onto `activityBus`, and sets `activity_finalized_at = run.updatedAt` once the mirrored run reaches a terminal state.
- For non-terminal mirrored runs, `GET /api/runs/:id/activity` returns `live: false`, `finalized: false`, and `mirrored: true`. The Activity tab displays a `"Mirrored · synced snapshot"` badge and subscribes to SSE for snapshot-hydration updates rather than running an aggressive 3-second REST polling loop.

---

## 7. Normalization, Correlation, Redaction & Runtime Adapters

### 7.1 Module Layout (`src/server/runs/activity/`)
- **`types.ts`:** Canonical `ActivityLevelName` (`'error' | 'warn' | 'info' | 'debug' | 'trace'`), numeric `ActivityLevel` (`1..5`), `ActivityCategory`, `ActivityStatus`, `RuntimeSource`, `ActivityEventInput`, `ActivityEventRecord`, and `ActivityIngestPort`.
- **`redact.ts`:** Centralized redactor extending `src/server/runs/factory-managed/redact.ts` (re-exported for backwards compatibility). Strips:
  - PEM private keys, GitHub tokens (`gh[pousr]_*`, `github_pat_*`), JWTs, `Authorization:` Bearer/Basic/token headers,
  - Sensitive URL query parameters (`token`, `access_token`, `key`, `api_key`, `apikey`, `secret`, `password`, `passwd`, `sig`, `signature`, `auth`, `credential`),
  - Known runtime tokens passed via `knownSecrets`,
  - Disallowed SDK fields (`skill.invoked.data.content`, `encryptedContent`, `reasoningOpaque`, OAuth/header payloads).
  - Enforces `fitActivityPayload()` so serialized `payload_json` always satisfies `length(payload_json) <= 16000` (with binary-search shrinking on `detail`/`summary` even under JSON escaping).
- **`normalize.ts`:** Pure, table-driven `createSdkEventNormalizer()` stateful per session turn:
  - **Stable `eventId` pairing:**
    - `tool.execution_start` / `tool.execution_progress` / `tool.execution_complete` / coalesced shell output → `tool:<toolCallId>`
    - `subagent.started` / `subagent.completed` / `subagent.failed` → `subagent:<toolCallId>`
    - `hook.start` / `hook.progress` / `hook.end` → `hook:<hookInvocationId>`
    - `permission.requested` / `permission.completed` → `perm:<requestId>`
    - `session.compaction_start` / `session.compaction_summarized` / `session.compaction_complete` → `compaction:<compactionAttemptId ?? event.id>`
    - `external_tool.*`, `command.*`, `user_input.*`, `elicitation.*`, `sampling.*` → `<prefix>:<requestId>`
    - `workflow.run_*` → `workflow:<workflowRunId>`
    - All other events → `sdk:<event.id>` (fallback deterministic hash if `event.id` is absent)
  - **Parent correlation (`parentEventId`):**
    - Tracks `subagentToolCallIds: Set<string>` whenever `subagent.started` is seen.
    - When a child event carries `data.parentToolCallId` (e.g. tools, turns, messages, hooks spawned inside a sub-agent or nested tool), resolves `parentEventId = subagentToolCallIds.has(parentToolCallId) ? 'subagent:' + parentToolCallId : 'tool:' + parentToolCallId`.
    - Tracks `activeSubagentByAgentId: Map<string, string>` so events carrying `event.agentId` without `data.parentToolCallId` also attach cleanly to their spawning `subagent:<toolCallId>`.
    - Never fails on missing/out-of-order parents; normalizer wraps extraction in defensive validation so a malformed SDK payload produces a safe `other` event rather than throwing.
- **`bus.ts`:** Generalized from `console-bus.ts` into `ActivityEventBus` (`publish(event)`, `notifyFinalized(runId, state)`, `subscribe(runId, listener)`, `trackStream`, `closeAllStreams`, `activeStreamCount`). Always instantiated in `createRuns()` regardless of whether `local` workspace support is configured, so GitHub-managed, Factory-managed, and BYOC runs all share the same live push mechanism.
- **`ingest.ts`:** `ActivityIngestPort` that persists normalized events through `RunStore.appendActivityEvent(...)` (honoring `source_version` uniqueness via `INSERT OR IGNORE`), and **only after commit** publishes newly inserted rows to `activityBus`.

### 7.2 Three Runtime Adapters
1. **Factory-managed (`src/server/runs/factory-managed/local-sessions.ts`):**
   - Replaces the 5-event `if/else` chain with `normalizer.ingest(event)` inside `session.on(...)`.
   - Routes permission guard decisions, supervisor status transitions, prompt summaries, transient retries, stall/circuit-break errors, and final SDK usage metrics through the same `ActivityIngestPort`.
   - Continues writing coarse lifecycle entries to `run_activity` (preserving `RunBranchSnapshot` and `runDetail.activity`).
   - On turn completion/failure, flushes any buffered coalesced `tool.shell_output` chunks before marking the turn ended.
2. **GitHub-managed (`src/server/runs/github-managed/copilot-sessions.ts` & `src/server/runs/engine.ts`):**
   - Whenever `progressOf` observes an `AgentTask`, emits idempotent normalized events with deterministic `source_version` keys for:
     - Task discovered / state transition (`github.task_state`, `info` or `warn`/`error` for `waiting_for_user`/`failed`/`timed_out`/`cancelled`),
     - Provider model resolved (`github.model_resolved`, `info`),
     - Usage delta (`github.usage_observed`, `debug`, carrying `aiCredits` & `premiumRequests`),
     - Task error reported (`github.task_error`, `error`),
     - PR artifact linked (`github.artifact_linked`, `info`).
   - Whenever `engine.ts` writes a `run_activity` row (`state`, `effect`, `note`) or observes PR head SHA, check summary, or review verdict changes, it mirrors a structured `engine.*` event into `ActivityIngestPort` in the same logical step.
   - **Finalization & bounded post-terminal drain *(builder-check call)*:**
     - **Immediate finalization** (same transaction as the terminal state write, followed by `activityBus.notifyFinalized`): `commands.ts` plan `reject`, `mergeRun` completion, `ACCESS_LOST` / `ISSUE_GONE` terminations, and `factory_managed` runs once `local-sessions.ts` flushes its final turn events and no live session remains.
     - **Deferred final drain** (only when a `github_managed` run transitions to terminal with an unconfirmed/transiently-failed final `progressOf` task observation): `activity_finalized_at` remains `NULL`, and `engine.ts` drains pending rows via `runs_pending_activity_finalization` with bounded retry (max **3 attempts** or **60 seconds** since terminal transition, using exponential backoff `5s / 15s / 30s`). Permanent auth/404 errors (`ACCESS_LOST` / `NOT_FOUND`) or exhausting the 3-attempt / 60s bound records a `warn` `engine.finalization_incomplete` event and force-sets `activity_finalized_at = now()` + `activityBus.notifyFinalized(...)` so SSE and polling clients can never hang indefinitely.
3. **BYOC (`src/server/byoc/protocol.ts` & `ActivityIngestPort`) *(builder-check call)*:**
   - Define `session.activity_batch` as a **JSON-RPC 2.0 request (with `id` and `{ accepted, deduped }` ack response)** — matching every existing request in `src/server/byoc/protocol.ts` (`pair.claim`, `hello`, `heartbeat`, `runner.unpair`) so the Rust runner knows events persisted durably before discarding its buffer across iroh reconnects.
   - Payload shape: `{ runId, sessionRowId, pieceId, events: SessionEvent[] }` (bounded batch size `<= 100`).
   - Export the validated schema, parser branch, and a tested `createByocActivityIngestHandler(ingestPort)` helper (using `source_version = 'byoc:' + sessionRowId + ':' + event.id` for idempotent redelivery). Live dispatch wiring inside `byoc/module.ts` waits for BYOC session-ownership tracking so an unassociated runner can never write into another run's activity log.

---

## 8. HTTP API & SSE Wire Contract

### 8.1 Endpoints (Retiring `/console` and `/console/stream`)
Because this is a single-owner self-hosted SPA (ADR 0011) and Console is merged into Activity, `/api/runs/:id/console` and `/api/runs/:id/console/stream` are cleanly replaced by:

1. **`GET /api/runs/:id/activity`**
   - **Query (`runActivityQuery`):**
     - `minLevel?: 'error' | 'warn' | 'info' | 'debug' | 'trace'` *(default: `'info'`)*
     - `categories?: string` *(comma-separated valid `ActivityCategory` values; omitted = all)*
     - `sessionId?: string` *(matches `session_row_id`)*
     - `pieceId?: string`
     - `afterSeq?: string` *(incremental forward cursor)*
     - `beforeSeq?: string` *(older-history backward cursor)*
     - `tail?: '1' | 'true'` *(returns the newest `limit` matching events in ascending `seq` order)*
     - `limit?: string` *(`1..500`, default `200`)*
   - **Response (`runActivity`):**
     - `runId`, `workMode`, `live: boolean`, `finalized: boolean`, `mirrored: boolean`,
     - `sessions`: session summary list (role, pieceId, model, passKind, state, failureCategory, startedAt, endedAt),
     - `levelCounts`: `{ error: number, warn: number, info: number, debug: number, trace: number }` *(scoped to active `sessionId`/`pieceId` filters so tier badges stay accurate)*,
     - `events`: `RunActivityEventDto[]` (`seq`, `eventId`, `parentEventId`, `pieceId`, `sessionRowId`, `runtimeSource`, `sdkType`, `category`, `level`, `status`, `title`, `occurredAt`, `payload`),
     - `firstSeq`, `nextSeq`, `hasEarlier`, `hasMore`.

2. **`GET /api/runs/:id/activity/stream`**
   - **Query (`runActivityQuery`):** `minLevel`, `categories`, `sessionId`, `pieceId`, `afterSeq`. Also honors standard `Last-Event-ID` header.
   - **SSE Frames:**
     - `id: <seq>\nevent: activity\ndata: <RunActivityEventDto JSON>\n\n`
     - `: keepalive\n\n` every 15 seconds.
     - `event: done\ndata: {"runId":"...","state":"...","finalized":true}\n\n` once the run is terminal and `finalized === true`.
   - **Backpressure, Replay & Shutdown:** Reuses the proven replay-before-subscribe, socket backpressure, periodic session authorization check, and clean `closeAllStreams()` lifecycle from `routes.ts`.
   - **REST Fallback:** If `EventSource` errors repeatedly (e.g., buffering proxy), the client switches to incremental `GET /api/runs/:id/activity?afterSeq=<lastSeq>&minLevel=...` polling (configurable interval, default 3s while active) and stops only once `finalized === true`.

---

## 9. Unified Activity Tab UI/UX (`src/web/runs/RunActivityTab.svelte`)

### 9.1 Tab & Navigation Changes
- Remove the **Console** tab from `RunDetailPage.svelte`; the tab bar becomes `Pieces | Plan | Sessions | Activity | Cost`.
- Clicking a session's "Inspect activity" (formerly "Open console") action in the **Sessions** tab selects the **Activity** tab with `sessionId` pre-filtered.
- Keep `detail.activity.slice(0, 5)` on the Pieces summary card and `RunView.svelte` intact.

### 9.2 Layout Sketch

```text
+----------------------------------------------------------------------------------+
| Activity   [● Live]                         [Timeline | Raw log]   [Jump latest] |
+----------------------------------------------------------------------------------+
| Level:  [Error 2] [Warn 1] [● Info 34] [Debug 118] [Trace 42]                    |
| Types:  [All] [Tools] [Sub-agents] [Skills] [Messages] [Reasoning] [Permissions] |
|         [Hooks] [MCP] [Context] [Usage] [Lifecycle] [Errors] [Other]             |
| Scope:  [All sessions v]   [All pieces v]                     [Load earlier ↑]   |
+----------------------------------------------------------------------------------+
| 14:21:02  INFO  SESSION   Session started · claude-sonnet-4.5 · local SDK        |
| 14:21:03  INFO  SKILL     Skills loaded (2) · review-policy, test-runner         |
| 14:21:04  INFO  SUBAGENT  ▾ Explore codebase  [✓ 4.2s · 3 tools · 8.4k tok]     |
|           ├─ 14:21:04  INFO  TOOL  glob `src/server/runs/**/*.ts`  [✓ 12ms]      |
|           ├─ 14:21:05  INFO  TOOL  grep `session\.on`              [✓ 28ms]      |
|           └─ 14:21:06  INFO  TOOL  view `local-sessions.ts`        [✓ 9ms]       |
| 14:21:09  INFO  TOOL      edit `normalize.ts`  [✓ 45ms · +1 file]  [Details ▸]   |
| 14:21:12  ERR   TOOL      powershell `npm test` [✗ exit 1]         [Details ▾]   |
|           +--------------------------------------------------------------------+ |
|           | command: npm test  ·  exitCode: 1  ·  sdk: tool.execution_complete | |
|           | FAIL src/server/runs/activity/normalize.test.ts ...    [Show all]  | |
|           +--------------------------------------------------------------------+ |
+----------------------------------------------------------------------------------+
```

### 9.3 Key UI Behaviors
- **5-Tier Level Control:** Selecting a level shows all events with `level <= selectedLevel` (cumulative threshold). Changing the level or category filters re-queries `GET /api/runs/:id/activity?tail=1` and re-opens the SSE stream with the active filter so even huge `trace` histories stay bounded in browser memory (`MAX_CLIENT_EVENTS = 2,000`).
- **Two View Modes:**
  - **`Timeline` (default):** Folds paired events sharing the same `eventId` (e.g., `tool.execution_start` + `tool.execution_complete`, `subagent.started` + `subagent.completed/failed`, `hook.start` + `hook.end`, `permission.requested` + `permission.completed`, `compaction_start` + `compaction_complete`) into one live-updating row showing current status, elapsed duration, and merged input/output details. Groups child events by `parentEventId` under collapsible parent rows; orphans whose parent is not in the loaded window render safely at root with a parent badge and automatically attach if the parent arrives.
  - **`Raw log`:** Flat, monospace, chronological append-only stream showing every persisted event row individually with its exact `sdkType` tag (replaces the old terminal-style Console experience).
- **Expandable Truncated Details:** Details over 800 characters or 12 lines collapse by default with an accessible `<button type="button" aria-expanded={...}>` control.
- **Explicit States & Accessibility:** Distinct loading skeleton, empty-run vs. empty-filter states, retryable error banner, reconnecting / polling-fallback indicator, auto-scroll that pauses on upward scroll with a `"Jump to latest"` button, keyboard-navigable controls, and a non-flooding `aria-live="polite"` status region for connection/finalization changes.

---

## 10. What's Left to the Builder

- Exact visual styling, CSS tokens, color semantics per level/category, and icon mappings within `DESIGN.md` and existing `RunDetailPage.svelte` stylesheets.
- Exact internal helper decomposition inside `src/server/runs/activity/` and `src/web/runs/`.
- Specific unit/integration/browser test fixture payloads covering all 13 categories, all 5 levels, unknown `other` event degradation, sub-agent parent/child and orphan nesting, `source_version` deduplication, secret redaction, migration v41 backfill from both `run_local_session_events` and `run_activity`, SSE replay/fallback/finalization, and UI filtering/folding.
- Removing or updating `docs/plans/issue-137/` when implementing PR `#139` so repository docs stay consistent.
