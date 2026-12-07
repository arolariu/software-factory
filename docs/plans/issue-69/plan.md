# Persist run cost data across restarts

## Problem

A run detail page derives costs from `run_sessions`: the Tasks API or Copilot SDK supplies `aiCredits` and `premiumRequests`, `run_sessions` stores the latest selected sample, and the server and portal aggregate that sample by task and role. A stage is not a durable cost entity today. It is inferred from `SessionRecord.role` and, for implementation and review, `pieceId`.

The current observation model loses the boundaries needed to reconstruct stage costs:

- `run_sessions` holds only one latest usage sample per session row. A later sample replaces the previous one.
- GitHub can resume or reuse one Copilot task for several passes in a run. Different planner, implementer, reviewer or resolver rows can therefore name the same `sessionId`.
- The GitHub Tasks API reports cumulative task usage. `countedSessions` and the portal's matching task deduplication retain only the row observed last, so moving from implementation to review can remove the older stage from the displayed breakdown and can present the reused task's cumulative value as review cost.
- SDK usage exists in the resumed session metrics at the end of a read, but it is returned to orchestration only when a turn is read. If the process stops first, no independent run/stage checkpoint exists.

The numeric columns in `run_sessions` are already in SQLite and survive an ordinary process restart. The restart defect is not simply that all usage is memory-only: it is that cumulative, transiently sampled usage is the only model from which stage boundaries are later re-derived. Startup reconstructs the run store and immediately resumes the worker, but it has no durable stage-cost observation to restore and no separate backfill path. Reads and live work can then encounter the reused-task deduplication differently from before the restart.

## Goals

- Persist normalized usage for every measured run stage as it is observed, with stable run, stage and source identity.
- Preserve planning, implementation, review and merge-conflict-resolution attribution when one provider task is reused.
- Make startup hydration recover missing or stale cost observations without blocking portal startup or crashing when a provider is unavailable.
- Make the run detail and overview reads use durable stage costs and keep aggregate and per-stage values stable across restarts.
- Handle partial samples, source changes, no-data stages, retries, multiple restarts and concurrent hydration/live writes idempotently.
- Test the restart from SQLite reconstruction, not from reused in-memory objects.

## Non-goals

- Redesigning the run data page, navigation or cost presentation.
- Changing the provider's AI-credit or premium-request units, SDK normalization, or the existing Tasks API-over-SDK source preference.
- Inventing cost for merge. Owner merge is not a Copilot session and contributes no measured cost; it is represented as a no-data stage, not zero.
- Changing run lifecycle, merge readiness, external effects, plan review, or stage scheduling.
- Storing prompts, transcripts, tokens, SDK event logs or other sensitive provider data in the cost records.
- Reconstructing a historical stage boundary that no persisted or provider source can prove; unavailable data remains visibly unmeasured.

## Approach

Introduce one runs-owned, append-safe usage checkpoint table in a timestamped migration. Each checkpoint identifies the run, stage, logical pass (`run_session` row), and source object. It stores normalized AI credits, premium requests, a monotonic observation marker, and the source sample's coverage where cumulative values need to be related across reused tasks. The exact source identity is unique enough to support `ON CONFLICT` updates; repeated hydration of the same observation changes neither totals nor row count.

The existing source adapters remain authoritative. `run_sessions` continues to hold the latest live session sample for lifecycle reads, while the cost store records an immutable or monotonic checkpoint whenever usage is produced. For a cumulative provider task reused by a new role, the checkpoint logic must retain the previous task baseline and attribute the current pass from the task delta, rather than replacing the earlier role or counting the same cumulative amount twice. Unknown units remain `null`; a source-unavailable stage does not become zero. Tasks API data continues to win over SDK data when both measure the same pass, as `pickUsage` does today.

Startup launches a bounded cost hydrator from the identity/portal worker after migrations and module construction. It runs asynchronously and never participates in readiness. It selects existing or in-progress runs with persisted source identities, opens provider ports through the normal access layer, and asks the same Tasks API/SDK source adapters for missing usage. A hydrate checkpoint uses the same idempotent store operation as a live observation. Individual run, access, malformed-source and provider failures are counted and logged with only run/stage/source identifiers and stable error codes; the worker continues. Live updates use a conflict-safe "do not move backward" observation rule so a slower hydration result cannot replace newer data.

The read model will join or obtain durable checkpoints through the run store and return one aggregate plus stage attribution. Existing DTO fields remain usable, so the portal can continue its current table and role cards without a UI redesign. The existing latest-run-session fields remain available for state and links, but totals no longer depend on deduplicating rows with one provider task. The cost view receives stage/checkpoint data already normalized for planning, implementation, review, resolver and no-data merge.

Hydration is best effort for data predating the table. If a session row identifies a source and that source still reports usage, it is backfilled. If GitHub or the Copilot session is gone, if access was revoked, or if a cumulative task lacks enough historical checkpoints to separate old stages, existing durable samples remain visible and missing values are reported as unmeasured rather than invented.

```mermaid
sequenceDiagram
  participant Provider as Tasks API / Copilot SDK
  participant Observer as Run phase observer
  participant Store as Runs-owned cost checkpoints
  participant Worker as Startup hydrator
  participant Read as Run detail / portal

  Provider-->>Observer: Normalized usage sample
  Observer->>Store: Upsert run + stage + pass + source
  Note over Store: Preserve prior baseline and reject stale samples

  opt Factory starts again
    Worker->>Store: Find missing/stale source checkpoints
    Worker->>Provider: Re-read available source usage
    Provider-->>Worker: Cumulative or final sample
    Worker->>Store: Idempotent upsert
    Note over Worker: Failure is logged and does not block readiness
  end

  Read->>Store: Read durable stage checkpoints
  Store-->>Read: Aggregate + planning / implementation / review / resolver
  Read-->>Read: Missing merge data remains unmeasured
```

## Pieces

The pieces use the existing `runs` ownership boundary. Persistence is delivered first, then all producers and recovery feed it, then projections and documentation are updated.

## Verification

Focused tests will:

1. Reconstruct `RunStore` against the same database and assert that planning and implementation checkpoints survive.
2. Reuse one Tasks API task across planning, implementation and review, proving stage boundaries are preserved and the cumulative amount is not double-counted.
3. Run the hydrator twice and assert the same keys, counts and totals.
4. Simulate partial source data, a later stale hydration response racing with a live write, source absence and repeated process reconstruction.
5. Verify the detail, overview and current portal cost model return identical totals before and after reconstruction, with resolver and no-data merge behavior explicit.
6. Verify migration freshness/registration, TypeScript, Svelte checks, targeted Vitest suites, the complete existing test suite and build.

## Risks and mitigations

- **A cumulative provider sample can be mistaken for one stage's incremental cost.** Persist the source sample with its pass boundary and the previous checkpoint for that source, and keep source precedence unchanged.
- **Hydration can race with the live run worker.** Store writes are transactional and compare observation markers; an older sample cannot overwrite a newer one.
- **Provider access can disappear or historical tasks can expire.** Hydration catches failures per run, keeps existing checkpoints, and leaves only the unavailable portion unmeasured.
- **The startup worker could delay readiness.** Queue it after startup through an unreferenced background promise/timer and cap each pass; it has no readiness dependency.
- **A repeated source update could double-count.** Use a deterministic key and monotonic upsert semantics, with idempotency and multi-restart tests.
- **Cost values are cross-platform untrusted provider data.** Validate finite non-negative values at the existing adapters/store boundary; persist no prompts, URLs beyond approved references, tokens or raw payloads.
- **An implementation could accidentally change established task usage behavior.** Keep `readCopilotUsage`, unit conversion and `pickUsage` contracts in place; the new durable layer consumes their normalized output.
- **Older runs may not contain enough evidence for exact historical attribution.** Backfill every source that can be re-read; otherwise show the existing measured data and mark the rest unmeasured rather than fabricating an exact split.

## ADR

See [adr.md](adr.md).

```json
{
  "summary": "Make per-stage cost an owned, durable run fact instead of a value re-derived from mutable cumulative session samples. Add monotonic source-aware checkpoints, populate them from live observations and a non-blocking startup hydrator, and make run projections use those checkpoints so planning, implementation, review and resolver costs remain identical across repeated restarts while unavailable data stays unmeasured.",
  "pieces": [
    {
      "id": "durable-cost-store",
      "title": "Add durable per-stage cost checkpoints",
      "scope": "Add a forward-only timestamped runs-owned migration and run-store types/operations for source-aware per-run, per-stage cost checkpoints. Preserve normalized AI credits and premium requests, pass identity, source identity, observation ordering and unknown values; enforce deterministic idempotent upsert keys and stale-write protection. Register the migration and migration/schema tests. Leave provider capture, startup hydration and portal reads to later pieces.",
      "acceptanceChecks": [
        "A runs-owned migration stores immutable or monotonic checkpoints keyed by run, stage, pass and source without editing a merged migration.",
        "Store tests round-trip AI credits, premium requests and null measurements, and prove repeated upserts do not duplicate costs.",
        "A stale observation cannot replace a newer checkpoint from the same pass/source.",
        "A store reconstructed over the same SQLite database reads the same checkpoints."
      ],
      "dependsOn": []
    },
    {
      "id": "capture-and-hydrate-costs",
      "title": "Capture live costs and backfill them after startup",
      "scope": "Feed normalized Tasks API and Copilot SDK observations into the durable checkpoint store at planner, implementer, reviewer and resolver observation boundaries, preserving cumulative-task baselines when a provider task is reused. Add a bounded asynchronous startup hydrator that selects old or in-progress runs with missing checkpoints, re-reads available original sources through existing access/provider ports, uses the same idempotent upsert, and continues after per-run failures. Log only progress counts and stable safe codes; do not block startup. Keep unit conversion, source precedence and lifecycle transitions unchanged.",
      "acceptanceChecks": [
        "Every produced measured sample is checkpointed with planning, implementation, review or resolver attribution.",
        "One reused cumulative task does not erase the previous stage or count the same cumulative usage twice.",
        "Hydration is safe to rerun, tolerates unavailable access or source data, and does not block app readiness.",
        "Tests cover partial live samples, unavailable sources, multiple restarts and a stale hydration response racing with a newer live update.",
        "Hydration logs contain no prompts, transcripts, tokens, raw provider payloads or credential material."
      ],
      "dependsOn": [
        "durable-cost-store"
      ]
    },
    {
      "id": "serve-durable-costs",
      "title": "Read and display durable run costs",
      "scope": "Update run detail, list and overview projection helpers to aggregate durable checkpoints rather than reconstructing stage totals solely by deduplicating run-session task IDs. Preserve the existing API shape where possible and keep the current run data UI, while adding enough stage attribution for planning, implementation, review, resolver and no-data merge to remain explicit. Update server and UI model tests to simulate a restart by rebuilding modules and reads from SQLite only, and prove aggregate/per-stage costs are unchanged.",
      "acceptanceChecks": [
        "After a simulated restart following implementation, run detail shows planning and implementation costs beside later review costs.",
        "Aggregate totals and every measured stage remain identical across the restart and multiple hydration runs.",
        "A stage with no source data is unmeasured rather than zero, and merge adds no fabricated Copilot cost.",
        "Overview/list totals and the current cost table/cards consume the durable projection without a visual redesign.",
        "Existing run read, control-room and portal model tests pass."
      ],
      "dependsOn": [
        "capture-and-hydrate-costs"
      ]
    },
    {
      "id": "document-cost-durability",
      "title": "Document cost durability and restart recovery",
      "scope": "Update the directly affected data model, GitHub/factory-managed runtime notes and run restart specification/diagram to explain the new runs-owned checkpoint table, cumulative-source attribution, non-blocking hydration, idempotency and missing-source behavior. Record that measured run usage remains with its run and that merge has no measured Copilot session cost. Do not change unrelated run or UI behavior.",
      "acceptanceChecks": [
        "Architecture docs identify who produces, owns, hydrates and reads run cost checkpoints.",
        "The documented restart sequence matches the implementation and states that hydration failures do not block startup.",
        "Documentation preserves the Tasks API-over-SDK rule and null-as-unmeasured semantics.",
        "The data model lists the table owner, key, retention and source, and affected diagrams use glossary terms.",
        "npm run check, npm test, coverage thresholds and npm run build are clean."
      ],
      "dependsOn": [
        "serve-durable-costs"
      ]
    }
  ]
}
```
