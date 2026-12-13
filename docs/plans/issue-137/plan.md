# Surface complete Copilot session activity in Run detail

## Problem

The run pages already have an Activity tab, but the server returns only the
latest 30 coarse `run_activity` rows from the run-detail read. The existing
labels cover lifecycle changes, effects, a turn start/end pair and local tool
categories; they do not retain stable source identities, statuses, payload
summaries, parent relationships, or a complete historical sequence.

GitHub-managed runs currently poll Agent Tasks for state, model and usage but do
not normalize detailed session events. Factory-managed runs observe local SDK
events, but deliberately collapse them to category-only labels. The two paths
therefore cannot provide one Activity view containing tool calls, skills, skill
invocations, sub-agent spawns, messages, errors, completion and unknown future
event kinds. The current 8-second run-detail polling also stops as soon as the
run becomes terminal, without guaranteeing a final activity drain.

## Goals

- Normalize all observable Copilot session activity for GitHub-managed and
  factory-managed runs into one runtime-agnostic, schema-typed event model.
- Preserve each stable event identity, run and session association, event time,
  type, display name, status, bounded input/output summary, and parent event.
- Treat unknown or malformed source events as generic `other` entries instead
  of dropping them or failing a poll.
- Persist only safe metadata: redact secrets and tokens, bound every summary,
  and never store prompts, transcripts, command stdout/stderr or raw provider
  payloads in activity.
- Poll or monitor each source incrementally, deduplicate event versions, retry
  transient source failures with bounded backoff, and perform a final drain when
  the session or run becomes terminal.
- Expose paginated historical activity and an incremental `after` read so the
  browser receives only new or changed event versions after its first page.
- Render chronological, type-distinct events in the Activity tab, group child
  and sub-agent events under a parent, and offer expandable truncated details.
- Keep loading, empty, live-error and historical states explicit, and stop live
  polling only after the terminal run has returned its final event version.
- Preserve the existing lifecycle Activity entries and the current run-detail
  summary while moving the complete history to a dedicated typed read.

## Non-goals

- Changing Copilot agent behavior, enabling skills on factory-managed sessions,
  adding a runtime, or changing run lifecycle decisions.
- Persisting or displaying complete prompts, agent reasoning transcripts, tool
  argument values, command output, tokens, or credentials.
- Implementing the planned global event hub/SSE architecture from ADR 0020 for
  unrelated pages.
- Replacing the Pieces, Plan, Sessions, Cost, Runs or Active Sessions views.
- Guaranteeing events that a runtime does not expose; unrecognized exposed
  events are still retained as generic entries.
- Adding webhooks or a provider-independent raw Copilot session export service.

## Approach

### Normalize and persist one Activity projection

Keep the current `run_activity` ownership and lifecycle feed, but evolve it into
the durable normalized projection consumed by the run page. A forward-only
migration preserves every legacy row and adds the external stable event id,
normalized type, status, session id, source-event/version identities, bounded
input/output summaries and optional parent event id. Legacy `state`, `effect`,
turn and note entries receive deterministic ids and map to the closest generic
type so historical runs remain readable.

The write path is append-only for event versions: a stable event id identifies
the logical action, while a changed status or summary creates a new version.
The source-event version key prevents repeated polls from inserting duplicate
versions. The read model returns the newest version of each event for an
initial historical page and reuses the local row sequence as its incremental
cursor. This lets the portal replace a started event with its succeeded or
failed version without changing the event's identity.

One pure parser owns runtime-shape normalization. It recognizes tool calls,
skill loads, skill invocations, sub-agent spawns, messages, errors and
completion; missing or future kinds become `other`. It never copies an
arbitrary payload. It selects only event metadata and creates short,
redacted summaries of structured input/output. A single sanitizer bounds
display names and summaries, removes credential and URL-query patterns, and
normalizes unparseable timestamps/parents without throwing.

### Observe both runtimes behind one adapter boundary

Introduce a narrow activity-source contract whose runtime adapters return
normalized candidate events plus an incremental marker and final/completed
state. GitHub-managed detail reads parse the task/session collection already
fetched by the Agent Tasks path; list responses remain discovery-only.
Factory-managed local sessions feed the same parser from SDK callbacks rather
than issuing an extra provider read.

Each active GitHub-managed session is observed from the existing run-engine
advance path and retains its cursor/last-seen marker in `runs`-owned state.
Transient fetch failures leave the marker unchanged and use the engine's
bounded backoff. Local SDK delta events are ignored as transport noise, while
meaningful start/completion/tool/skill/agent/error events are persisted
immediately. The monitor is single-flight per run.

A terminal finalizer is separate from ordinary provider polling. When a
runtime reports its session terminal, or the run itself first enters a terminal
state, the finalizer drains every available page and records a final marker.
Failures leave it retryable without reversing the run state. The Activity API
returns a `finalized` indicator so the portal knows when it may stop requesting
new events; completed historical runs with no observable session source report
finalized at once.

### Serve typed historical and incremental reads

Add a runs-owned `GET /api/runs/{id}/activity` read with the existing
authenticated route/module conventions. TypeBox defines the normalized event,
query and response. With no cursor it returns the latest bounded page in
chronological order plus an older-page cursor; with `after` it returns only
new or changed versions and advances to the next local sequence. Both modes are
idempotent, allow pagination to the complete historical activity, and remain
backward compatible with `runDetail.activity`, which continues to serve the
latest compact labels for the page summary.

The runs read authorizes the same requester and run as `runDetail`, does not
invoke a provider on page load, and never reads arbitrary raw session payloads.
It orders by source timestamp, stable event id and local sequence, while
incremental cursors continue to use local insertion order so late-arriving
provider events cannot be skipped.

### Render and live-update the Activity tab

Extract a focused Svelte activity component used by the control-room run page
and the compact `RunView`. It requests the latest historical page on mount,
stores events by stable id, merges incremental versions, sorts them
chronologically and builds a parent/child forest. A sub-agent's events appear
under its spawn event; orphaned or out-of-order parents remain visible at the
root rather than disappearing.

The component gives each normalized type a text and icon/treatment distinction,
shows status, uses existing `When` formatting, truncates long summaries with a
native expand/collapse control, and paginates older history. It has explicit
initial loading, historical loading, empty, retryable error and active-live
states. Existing repository polling conventions keep the component from
issuing concurrent reads or refreshing a hidden page.

For active runs the component polls the incremental Activity endpoint at a
configurable interval and uses bounded backoff after failures. When the run
detail becomes terminal, it performs a final `after` drain until no next page
remains, then continues only until the API says the backend finalizer is done.
After that it stops polling. A completed run opens directly from durable
history and requires no agent-session request.

```mermaid
sequenceDiagram
  participant GH as GitHub task detail
  participant SDK as Factory-managed SDK
  participant Monitor as Runtime activity monitor
  participant Parser as Normalize + redact
  participant DB as run_activity
  participant API as GET /runs/:id/activity
  participant Tab as Run Activity tab

  loop Active run
    Monitor->>GH: Incremental task/session poll
    SDK-->>Monitor: Meaningful session event
    Monitor->>Parser: Untrusted runtime event
    Parser->>DB: Stable event version with safe summaries
  end
  Tab->>API: Initial latest page
  API->>DB: Latest version per event
  DB-->>Tab: Events + older cursor + latest sequence
  loop While active
    Tab->>API: after=latest sequence
    API->>DB: New or changed versions
    DB-->>Tab: Incremental events
  end
  Monitor->>GH: Final drain on terminal transition
  Monitor->>DB: Mark activity finalized
  Tab->>API: Final after drain
  Tab-->>Tab: Stop polling after finalized
```

## Risks

- **A provider may reuse or omit event identities.** Source adapters derive a
  deterministic fallback id from the source session, supplied cursor/position,
  normalized type and timestamp, and parser tests cover repeated and missing
  identities. The local cursor is never treated as a provider identity.
- **An event shape or SDK version may change.** Type guards accept unknown
  envelope fields, alias known provider/SDK names, and map all unrecognized
  shapes to `other`; malformed fields are omitted rather than aborting the
  source poll.
- **Raw payloads can carry secrets or proprietary content.** The write path
  never persists the raw event and has one allowlist/redaction boundary plus
  character and byte caps. Tests use realistic fake token, prompt and output
  patterns and assert that none survive.
- **A final drain can race a terminal transition.** Finalization state is
  durable and retryable, and the UI continues the final `after` read until
  finalized rather than relying on one last detail refresh.
- **Incremental events can arrive out of order.** Storage order uses the local
  append sequence, presentation order uses timestamp/id fallback, and the
  frontend keeps missing parents as roots until a later event fills the
  relationship.
- **A long session can grow without bound.** The store and endpoint use indexed
  pages, the initial view is capped, old history loads on demand, and no API
  response or DOM update materializes an unlimited provider payload.
- **Activity from reused GitHub tasks can be associated with the wrong pass.**
  The normalized event retains its provider task/session source, and runtime
  observation binds it only to the current run session while the existing task
  reuse and pass rules determine ownership.
- **A status transition could appear as a duplicate action.** Event versions
  share one stable external id; source-version deduplication blocks repeated
  polls, and the UI's keyed map replaces the old version instead of appending
  it.
- **Provider polling can increase quota usage.** The monitor reuses the task
  detail read already required by `progressOf`, stores a marker, keeps one
  in-flight read per run and applies the existing rate-limit/backoff behavior.

## Pieces

The first piece establishes the shared contract, safety boundary and durable
event shape. Runtime ingestion follows, then the typed API can expose the
persisted projection. The UI depends on that contract and read. Cross-runtime
fixtures, finalization and full-repository verification close the sequence.

See [adr.md](adr.md).

```json
{
  "schemaVersion": 2,
  "issueNumber": 137,
  "summary": "Extend the runs-owned activity projection with a stable, redacted, versioned session-event model; normalize GitHub task detail and factory-managed SDK events behind one adapter; expose cursor-paginated history; and render live, nested, expandable activity for active and completed runs.",
  "goal": "Show every observable Copilot session action in the run Activity tab for both supported runtimes without exposing raw secrets, prompts, transcripts or payloads.",
  "nonGoals": [
    "Do not change agent behavior, runtime availability, skills delivery, or add a new runtime.",
    "Do not persist or display raw prompts, reasoning transcripts, command output, credentials, or arbitrary provider payloads.",
    "Do not implement the unrelated global SSE event hub or alter other run-page tabs."
  ],
  "constraints": [
    "Keep activity behind the runs module and retain existing run-detail lifecycle compatibility.",
    "Use a forward-only SQLite migration and the repository's TypeBox, Fastify and Svelte conventions.",
    "Use existing configurable run polling, single-flight, rate-limit and authentication behavior.",
    "Persist and return only bounded, redacted summaries; unknown source events must remain non-fatal.",
    "Maintain historical access through cursor pagination and preserve chronological presentation."
  ],
  "risks": [
    {
      "risk": "Provider or SDK event shapes change or omit stable identities.",
      "mitigation": "Use guarded aliases, deterministic fallback identities, and generic other events with fixture coverage for malformed payloads."
    },
    {
      "risk": "Session event data contains tokens, prompts, transcript text or sensitive output.",
      "mitigation": "Parse from an allowlist only, redact common credentials and URLs, apply strict size limits, and assert unsafe payloads never reach storage or the API."
    },
    {
      "risk": "A provider transition races terminal state and drops the final events.",
      "mitigation": "Persist retryable finalization state, drain all source pages before marking finalized, and make the UI perform a final incremental drain."
    },
    {
      "risk": "Out-of-order or duplicate source observations create noisy or missing activity.",
      "mitigation": "Deduplicate by stable event and source-version keys, append local sequence order, and replace keyed event versions in the UI while retaining timestamp order."
    },
    {
      "risk": "Very long sessions make reads or the DOM unbounded.",
      "mitigation": "Use indexed cursor pages, latest-first initial reads, paginated older history, and bounded per-response and per-field limits."
    }
  ],
  "pieces": [
    {
      "id": "normalize-activity",
      "title": "Normalize, sanitize and persist rich activity events",
      "scope": "Define the shared normalized activity event and adapter interfaces, migrate the runs-owned activity projection to retain stable event ids, event/source versions, status, session, summaries and parent ids, preserve legacy lifecycle rows, and add an idempotent store API. Implement one pure parser and sanitizer for tool calls, skill load, skill invocation, sub-agent spawn, message, error, completion and unknown events. Add TypeBox wire schemas, historical mapping, bounded redaction and parser/store fixtures; do not wire provider observations or portal rendering yet.",
      "targetPaths": [
        "src/server/runs/types.ts",
        "src/server/runs/activity.ts",
        "src/server/runs/activity.test.ts",
        "src/server/persistence/20261213143000-runs-session-activity.sql",
        "src/server/persistence/migrations.ts",
        "src/server/persistence/migrations.test.ts",
        "src/server/persistence/run-store.ts",
        "src/server/persistence/run-store.test.ts",
        "src/shared/api/schemas.ts",
        "src/shared/api/schemas.test.ts",
        "src/shared/branch-metadata.ts",
        "src/shared/branch-metadata.test.ts"
      ],
      "acceptanceChecks": [
        "Parser fixtures cover every required type, unknown and malformed events, nested parent ids, and out-of-order versions",
        "Repeated source-event versions insert once while a changed status becomes a replacement version with the same stable id",
        "Fake tokens, credentials, prompt text and command output are absent from persisted and returned summaries",
        "Every summary and display field is bounded, and legacy lifecycle rows remain readable after migration",
        "The normalized API schema accepts TypeBox-validated events and rejects oversized or secret-bearing fields"
      ],
      "verification": [
        "npx vitest run src/server/runs/activity.test.ts src/server/persistence/run-store.test.ts src/server/persistence/migrations.test.ts src/shared/api/schemas.test.ts src/shared/branch-metadata.test.ts",
        "npm run check"
      ],
      "dependsOn": [],
      "visualEvidenceRequired": false
    },
    {
      "id": "ingest-runtime-activity",
      "title": "Monitor GitHub and local SDK session activity",
      "scope": "Add a runs-owned single-flight monitor and durable finalization marker behind the common activity-source boundary. Parse GitHub Agent Task session detail during the existing task observation, keep a last-seen marker, and feed meaningful factory-managed SDK callback events into the same parser/store. Support session-not-started and final-task states, incremental paging, transient retry with backoff, deduplication, parent associations, and a final drain before each source is marked finalized. Keep GitHub list calls for discovery and never add provider calls to the portal.",
      "targetPaths": [
        "src/server/runs/activity-poller.ts",
        "src/server/runs/activity-poller.test.ts",
        "src/server/runs/github/agent-tasks.ts",
        "src/server/runs/github/agent-tasks.test.ts",
        "src/server/runs/github-managed/copilot-sessions.ts",
        "src/server/runs/github-managed/copilot-sessions.test.ts",
        "src/server/runs/factory-managed/local-sessions.ts",
        "src/server/runs/factory-managed/local-sessions.test.ts",
        "src/server/runs/engine.ts",
        "src/server/runs/engine.test.ts"
      ],
      "acceptanceChecks": [
        "GitHub task-detail fixtures produce normalized tool, skill, invocation, sub-agent, message, error and completion events",
        "Factory-managed SDK fixtures produce the same normalized types without persisting raw deltas, prompts or command output",
        "A source cursor advances only after a successful page, and repeated or out-of-order pages do not duplicate logical events",
        "Transient failures retry with bounded existing backoff; session-not-started is empty rather than an error",
        "A terminal source drains all available pages and is marked finalized once, including sub-agent children",
        "Monitoring remains single-flight and never races the run engine's terminal state write"
      ],
      "verification": [
        "npx vitest run src/server/runs/activity-poller.test.ts src/server/runs/github/agent-tasks.test.ts src/server/runs/github-managed/copilot-sessions.test.ts src/server/runs/factory-managed/local-sessions.test.ts src/server/runs/engine.test.ts",
        "npm run check"
      ],
      "dependsOn": [
        "normalize-activity"
      ],
      "visualEvidenceRequired": false
    },
    {
      "id": "serve-activity",
      "title": "Expose paginated historical and incremental activity",
      "scope": "Add GET /api/runs/{id}/activity through the existing runs module, PortalModules and Fastify route conventions. Authorize with the run detail read, define validated initial/older/after query and response modes, return the latest version of each stable event in initial historical pages, and return new event versions after the local cursor. Include next/older cursors, the latest sequence and backend finalization state. Preserve the compact activity array on run detail. Add read, route, authorization, cursor, pagination, long-history and malformed-query tests plus the typed portal read helper.",
      "targetPaths": [
        "src/server/runs/reads.ts",
        "src/server/runs/reads.test.ts",
        "src/server/runs/module.ts",
        "src/server/runs/module.test.ts",
        "src/server/http/portal-modules.ts",
        "src/server/http/routes.ts",
        "src/server/http/routes.test.ts",
        "src/web/runs/run-api.ts"
      ],
      "acceptanceChecks": [
        "The endpoint is schema-typed, requester-authorized and returns only activity belonging to the requested run",
        "Initial reads are bounded and can page backward through complete historical activity",
        "An after cursor returns only new or changed event versions and never skips late provider events",
        "Repeated incremental reads are idempotent and preserve chronological ordering at presentation time",
        "The response exposes finalized state, and invalid, foreign, excessive or tampered cursors fail with the repository's typed problem behavior",
        "runDetail continues to expose its existing compact latest activity without a breaking shape change"
      ],
      "verification": [
        "npx vitest run src/server/runs/reads.test.ts src/server/runs/module.test.ts src/server/http/routes.test.ts",
        "npm run check"
      ],
      "dependsOn": [
        "ingest-runtime-activity"
      ],
      "visualEvidenceRequired": false
    },
    {
      "id": "render-activity-ui",
      "title": "Render live nested activity in run pages",
      "scope": "Create a focused Svelte activity timeline/paginator and integrate it into RunDetailPage's Activity tab and the compact RunView. Fetch older historical pages on demand, merge new versions by stable id, order chronologically, group children under spawn parents, distinguish required event types and statuses, and provide truncated expandable summaries. Implement loading, empty, error, active, finalized and historical states; single-flight polling, hidden-tab behavior and bounded retry; and a final after-cursor drain when run state becomes terminal. Add browser tests for main types, unknown events, nesting, expansion, live merging, duplicates, errors and completed history, then capture visual evidence from one populated fixture.",
      "targetPaths": [
        "src/web/runs/RunActivity.svelte",
        "src/web/runs/RunActivity.test.ts",
        "src/web/runs/RunDetailPage.svelte",
        "src/web/runs/RunDetailPage.test.ts",
        "src/web/runs/RunView.svelte",
        "src/web/runs/RunView.test.ts",
        "docs/architecture/data-model.md",
        "docs/architecture/runtime-capability-matrix.md",
        "docs/architecture/diagrams/s3-poll-event-log-live-update.md"
      ],
      "acceptanceChecks": [
        "GitHub-managed and factory-managed fixtures display tool, skill, invocation, sub-agent, message, error and completion entries",
        "Sub-agent children are visibly grouped under the spawn event and orphaned children remain visible",
        "Large input/output summaries are truncated by default and expandable without rendering raw unsafe HTML",
        "Active runs gain new events without reload, deduplicate repeated updates, retry failures, and stop only after terminal finalization",
        "Completed runs page through complete history, and loading, empty and error states have accessible text",
        "Focused browser tests, npm run check, existing full tests, coverage and build pass on the pinned toolchain",
        "Before and after images show the old compact activity and the populated, nested timeline from the same fixture and viewport"
      ],
      "verification": [
        "npx vitest run --config vitest.ui.config.ts src/web/runs/RunActivity.test.ts src/web/runs/RunDetailPage.test.ts src/web/runs/RunView.test.ts",
        "npm run check",
        "npm test",
        "npm run coverage",
        "npm run build"
      ],
      "dependsOn": [
        "serve-activity"
      ],
      "visualEvidenceRequired": true
    }
  ]
}
```
