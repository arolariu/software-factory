---
status: proposed
date: 2026-12-13
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Use one durable, redacted session-activity projection for both run runtimes

Issue #137 adds the complete observable Copilot session timeline to the
existing Activity tab. The two supported run runtimes continue to observe
sessions differently, but their parser, persistence, API and Svelte consumer
share one normalized event contract.

## Context

The run detail API currently returns at most 30 rows from `run_activity`. Those
rows are an implementation log with the coarse kinds `state`, `effect`,
`turn_started`, `turn_ended`, `tool` and `note`; they have a local integer id,
one label and no session, stable source identity, status, nested relation or
input/output summary.

GitHub-managed observation reads Agent Task detail through
`src/server/runs/github/agent-tasks.ts` to obtain state, usage and model.
`github-managed/copilot-sessions.ts` uses those reads while the engine advances
one run at a time. Factory-managed observation receives Copilot SDK events in
`local-sessions.ts`, but only writes category labels such as `Edited files` and
`Ran a command`. In both cases, the Activity UI is a compact list over
`runDetail.activity`; the larger run page refreshes every 8 seconds and stops
once the run state is terminal.

ADR 0020 and the runtime contract describe a future append-only `run_events`
log and one SSE event stream. That global event hub is not implemented on the
current branch. Implementing it as part of this issue would couple an Activity
read requirement to a repository-wide live-update migration. At the same time,
adding runtime-specific browser endpoints or rendering raw Copilot records
would duplicate persistence, polling and security policy.

The trust model remains decisive: runtime events and platform text are
untrusted. Existing ADRs prohibit prompts, transcripts, tokens and secrets in
events and logs. A complete visible activity timeline therefore means every
observable action event with safe metadata, not a verbatim conversation or tool
payload export.

## Decision

1. The `runs` module MUST own one normalized Activity projection based on the
   existing `run_activity` table. A forward-only migration MUST preserve legacy
   rows and add a stable event id, normalized event type, event/source version,
   session identity, status, bounded display/input/output fields and parent
   event id.
2. The external event id MUST remain stable across source status transitions.
   Provider observations MUST produce a deterministic source version key. A
   repeated version is idempotent; a new status or safe summary is another
   version of the same event that the read and UI replace by id.
3. The normalized type vocabulary MUST include at least `tool_call`,
   `skill_load`, `skill_invocation`, `subagent_spawn`, `message`, `error`,
   `completion` and `other`. Existing lifecycle activity maps to `other`.
4. One parser MUST normalize both GitHub Agent Task detail and local SDK
   events. Known aliases produce their semantic type; unrecognized or
   malformed source kinds produce `other` when an identity and safe display
   can be derived. A parser failure MUST not fail the runtime poll.
5. The parser MUST be an allowlist boundary. It MUST never copy a raw provider
   object, prompt, reasoning body, tool argument, command, stdout/stderr,
   transcript or URL query into persistence. It may retain bounded event names,
   roles, state, field keys/counts, byte lengths and redacted summaries.
6. One redaction policy MUST apply before persistence, not only in Svelte.
   Token-like values, authorization material, secret/key/password fields and
   sensitive URL components MUST be removed; each string and the complete
   response page MUST have hard size limits.
7. Runtime adapters MUST sit behind a common activity-source port. The
   GitHub-managed adapter parses detail obtained during the existing Agent Task
   observation; it does not poll through the browser or add a list-oriented
   endpoint. The factory-managed adapter observes the SDK event callback and
   routes meaningful events through the same parser.
8. Activity observation MUST be single-flight per run. The stored
   source cursor/last-seen marker advances only after a successful page.
   Duplicate, stale and out-of-order observations are harmless, and transient
   failures use bounded backoff without replacing the marker.
9. A source's terminal or run-terminal transition MUST start a durable final
   drain. The drain pages through all available events and records a
   `finalized` marker. A failed final drain remains retryable; reaching run
   state `completed`, `rejected`, `stopped` or `failed` MUST NOT be interpreted
   by the Activity client as proof that all source events are durable.
10. The server MUST expose a requester-authorized, schema-typed
    `GET /api/runs/{id}/activity` read. An initial read returns the newest
    bounded historical page and an older-history cursor. An `after` read
    returns only event versions after the local database sequence, plus the
    latest sequence and finalization state. A client can therefore obtain all
    historical pages or only increments.
11. The local database sequence is the API cursor. Source timestamps and ids
    control presentation order, because source timestamps can arrive late or
    out of order. The latest event version is used for initial history; the
    portal deduplicates versions by stable id during an incremental read.
12. The Activity tab MUST merge by stable id, sort chronologically, render
    unknown values as `other`, associate children by `parentId`, and retain
    orphaned children if their parent has not arrived. Large summaries are
    truncated by default and expanded through a native accessible control.
13. For active runs the portal MAY continue its current REST polling model
    with a separately configurable Activity interval and bounded retry. On the
    transition to terminal, it MUST perform a final `after` drain and stop
    only when the response says the backend source is finalized.
14. `runDetail.activity` MUST remain as the compact latest-label projection for
    existing page summaries. The complete timeline MUST not be embedded into
    the unbounded run-detail object, event snapshots or an ad-hoc browser-only
    cache.
15. This decision does not implement the global SSE event hub in ADR 0020 and
    does not change the agent runtime, permissions, lifecycle or external
    effect ledger. The normalized projection remains compatible with a later
    `run_events` migration.

## Alternatives

### Add the global `run_events` and SSE architecture in this issue

This is the long-term direction in ADR 0020, but it is a repository-wide
change affecting event hub ownership, connection limits, replay, retention and
every portal page. It would make issue #137's focused Activity requirement
depend on several unimplemented subsystems. Rejected for this scope; the
normalized rows and cursor contract can be migrated later.

### Poll from Svelte and render each provider payload directly

Direct browser calls would expose tokens or require a proxy endpoint, duplicate
GitHub and SDK semantics, break authorization and persist no historical event
record. Rendering raw runtime data would also create a prompt/transcript and
secret boundary in the portal. Rejected.

### Keep `runDetail.activity` as one larger array

Increasing the 30-row cap would make every run-page detail read grow
unboundedly, repeatedly download old events and still provide no durable source
cursor or stable version replacement. It would not address finalization or
full historical sessions. Rejected.

### Maintain separate GitHub and factory-managed activity tables and views

Separate paths could follow provider-native shapes more directly, but would
duplicate sanitization, pagination, final-drain behavior and UI logic. It
would make unknown event handling and long-session behavior drift. Rejected.

### Treat every source record as an immutable event and append duplicates

This simplifies writes, but repeated polls and a tool's `started` to
`succeeded` transition would become visually duplicated, ambiguous actions.
The frontend could hide duplicates, but the store and historical export would
still contain unbounded repeated observations. Rejected.

### Extend `run_activity`, normalize once, and expose a cursor read

Chosen. It preserves the current table owner, REST and Svelte architecture,
keeps historical data durable, and isolates runtime differences behind source
adapters. Stable ids plus append-only event versions provide idempotence and
incremental updates without a global stream.

## Consequences

- **Good:** GitHub-managed and factory-managed runs use one parser, persisted
  model, pagination contract and Activity component.
- **Good:** Unknown events remain visible, and malformed or future runtime
  payloads cannot break a run poll or the portal.
- **Good:** Completed runs read durable history instead of depending on a
  provider session still being available.
- **Good:** The browser can receive only new versions after its first page and
  receives a reliable backend `finalized` signal before stopping.
- **Good:** Parent ids preserve sub-agent/tool nesting even when child events
  arrive before their spawn event.
- **Cost:** `runs` gains a migration, richer persistence fields, source markers,
  a monitor/finalizer and another typed read. Existing tests and snapshot
  compatibility need extension.
- **Cost:** The Activity page gains pagination, keyed merging, retry and
  expandable-detail state beyond the present compact list.
- **Risk:** A provider that does not expose a specific activity field cannot be
  made to reveal it. The implementation reports only observable events and
  maps every exposed unknown event to `other`; it does not invent activity.
- **Risk:** The normalized summaries are intentionally less complete than raw
  transcripts. This is required to uphold the existing no-prompts,
  no-transcripts and no-secrets event policy.
- **Follow-up:** A later ADR 0020 implementation may move this projection into
  the global `run_events`/SSE path, preserving event ids and the normalized
  cursor contract rather than redesigning the portal.

## Diagram

```mermaid
flowchart LR
  GitHub["GitHub Agent Task detail"] --> GHA["GitHub activity adapter"]
  SDK["Copilot SDK callback"] --> LA["Local activity adapter"]
  GHA --> P["Common parser and redactor"]
  LA --> P
  P --> D[("run_activity + source markers")]
  D --> R["Runs-owned paged Activity read"]
  R --> U["Svelte Activity timeline"]
  D --> F["Durable finalizer"]
  F --> R
```

## References

- [ADR 0020: polling and live events](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md)
- [ADR 0023: untrusted boundaries](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
- [ADR 0030: factory-managed local SDK orchestrator](../../adr/0030-factory-managed-local-sdk-orchestrator.md)
- [Runtime contract: normalized run events](../../superpowers/specs/2026-11-29-runtime-contract-design.md#normalized-run-events)
- [Events and live updates design](../../superpowers/specs/2026-11-29-events-and-live-updates-design.md)
- [Run engine design](../../superpowers/specs/2026-11-29-run-engine-design.md)
- [Data model](../../architecture/data-model.md)
- [Threat model](../../architecture/threat-model.md)
