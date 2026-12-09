---
status: proposed
date: 2026-12-06
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Build Insights from one server-side run-cost projection

Issue #98 adds a dedicated, typed Insights summary and paginated run-drill read over the runs-owned durable cost projection. Overview and Insights share one exact time-window definition, while model, stage, matrix and cost-bucket widgets all derive from the same in-window session allocations on the server.

## Context

The current Insights page reads `/api/runs` and the historical `/api/statistics` endpoint independently. `/api/runs` supplies the Overview model with existing ranges, daily credits, a model list and run rows. `/api/statistics` has repository and weekly task outcomes but no equivalent range query. The page therefore mixes differently scoped facts and has no contract for model/stage intersection or run-level pagination.

The existing cost path is already durable. `run_cost_checkpoints` belongs to `runs` and stores normalized AI credits and premium requests by run, stage, logical session, source and observation order. `run_sessions` adds model and role attribution. `durableUsage` resolves Tasks API/SDK precedence and source reuse without double-counting. The implementation must consume that projection rather than sum raw provider samples or change pricing.

Overview currently defines 13 selectors in `src/web/runs/control-room-client.ts` and a matching server range map in `src/server/runs/control-room.ts`: from 1 hour through 10 years. Issue #98 explicitly requires the same windows but does not permit a new selector or behavior change on Overview.

ADR 0004 requires SQLite; ADR 0018 treats run and stage facts as restart-safe; ADR 0021 gives `runs` ownership of these tables and requires timestamped forward-only migrations. No analytics data needs a new owner or denormalized table if indexed reads and bounded projections are sufficient.

## Decision

1. Overview and Insights MUST consume one shared definition of the accepted time windows, labels and durations. Overview MUST retain its current option order, default and visible behavior.
2. A runs-owned Insights read MUST project one set of in-window session allocations using the existing `durableUsage` rules. Every aggregate, bucket and run drill MUST derive from that set; the portal MUST NOT recalculate measured credits.
3. The window is the half-open interval `[now - selected duration, now]`. A session's provider observation time selects its interval; the existing updated time is a fallback only when observation is absent.
4. The durable stage vocabulary is the work type: `planning`, `implementation`, `review` and `merge_conflict_solving`. No second task taxonomy is created for this feature. Missing or blank model/stage attribution is normalized to a stable `Unknown` category.
5. A null usage value means unmeasured, not zero. Aggregate responses MUST expose unmeasured counts; average credits MUST divide by measured runs only and return `null` for an empty denominator.
6. Cost buckets are fixed and classified by the run's measured in-window total: `0 <= credits < 100`, `100 <= credits < 300`, `300 <= credits < 1000`, and `credits >= 1000`. The classifier, bucket ids and labels MUST live in shared code and MUST have exact boundary tests.
7. An unmeasured run is excluded from cost buckets. A partly measured run uses its known lower-bound total in its bucket and carries an unmeasured indicator; the sum of the four bucket credit totals MUST equal the aggregate measured-credit total.
8. The summary contract MUST include per-model, per-stage, model-by-stage and cost-bucket rows, each with enough count/credit fields to provide a table alternative and drill control.
9. `GET /api/insights` MUST return the summary for `range` and optional `repoId`. `GET /api/insights/runs` MUST accept the same scope plus optional model, stage and bucket filters and bounded cursor/limit pagination. TypeBox MUST validate every query and response.
10. A drill cursor MUST be signed and bound to the range, repository, model, stage and bucket that produced it. The read MUST reject a tampered or mismatched cursor and cap a page at 100.
11. The runs read MUST avoid an aggregation or storage query per run. The implementation SHOULD use existing indexes first, prove a large representative query plan, and add only necessary timestamped runs-owned indexes and migration tests when the plan is not bounded.
12. Insights MUST keep existing page-shell, signed-out, coverage, loading and retry conventions. Drill controls MUST be native keyboard controls, and every visual matrix or chart MUST have text labels or an equivalent semantic table; color MUST NOT be the sole signal.
13. The UI piece MUST capture and attach Before and After images from the same seeded data, selected window and viewport. After MUST show a model, stage or bucket drill, and the images MUST replace the PR evidence placeholders.
14. This decision MUST NOT alter Overview behavior, provider pricing, durable cost capture, the run state machine, effects or historical task statistics.

## Considered options

- **Extend the Overview `/api/runs` response.** Rejected. It already serves lifecycle-focused cards and returns no paginated aggregate drill. Expanding it would couple Insights dimensions to Overview behavior and make the new matrix/bucket cursor contract harder to evolve independently.
- **Compute Insights in Svelte from all run rows.** Rejected. It would download unbounded data, duplicate durable-usage rules in the browser and make reconciliation and pagination difficult.
- **Keep `/api/statistics` as an independent chart source.** Rejected. Its historical task data has no time window and cannot share model/stage attribution with durable run costs; retaining it would leave Insights widgets on inconsistent windows.
- **Add a denormalized analytics table.** Rejected for this scope. Runs and checkpoints are already durable, and a maintained rollup would add write-time consistency, migration and retention work before query evidence shows it is necessary.
- **One opaque analytics endpoint with mode parameters.** Rejected. Separate typed summary and paginated run resources match existing route conventions and make response validation and caching boundaries clear.
- **User-configurable bucket boundaries.** Rejected. Issue #98 fixes four buckets, and shared constants prevent the UI and API from disagreeing.
- **Derive server aggregation from the existing durable usage projection.** Chosen. It preserves Tasks API/SDK precedence, cumulative-task separation and `null` semantics in one authoritative read path.

## Consequences

- **Good:** Every Insights widget agrees on window, scope and measured totals, and the owner can trace an aggregate to individual runs.
- **Good:** Overview gains a shared definition rather than a duplicated list, while its observable behavior remains unchanged.
- **Good:** Boundary and missing-data behavior is explicit in code, contracts, tests and UI copy.
- **Good:** A bounded SQL projection and cursor pagination keep large windows from returning every session to the browser.
- **Cost:** The `runs` module gains purpose-specific aggregation/read code, two contracts and two routes.
- **Cost:** The UI gain is larger than the current cards and needs focused keyboard, table-alternative and visual-evidence work.
- **Risk:** One run may contribute to several model/stage cells but one cost bucket. The UI and tests must state that dimensional run counts need not sum, while bucket credit totals reconcile.
- **Risk:** Historical or partly recorded sessions may not map cleanly to a stage or model. `Unknown` and unmeasured counts preserve what is known without inventing a value.
- **Risk:** A broad analytics query may need supporting indexes. The aggregation piece measures its query plan and adds only runs-owned forward-only indexes if evidence requires them.
- **Follow-up:** Update the directly affected API, data-model and architecture notes during implementation if the query adds an index or changes the read-model description.

## Diagram

```mermaid
sequenceDiagram
  participant Portal as Insights page
  participant API as Insights routes
  participant Reads as Runs-owned projection
  participant DB as factory.sqlite

  Portal->>API: GET /api/insights?range=7d&repoId=...
  API->>Reads: Validate and resolve shared window
  Reads->>DB: Read runs + sessions + cost checkpoints in scope
  DB-->>Reads: Durable session allocations
  Reads-->>API: Models, stages, matrix, buckets, unmeasured
  API-->>Portal: Typed summary
  Portal->>API: GET /api/insights/runs?model=...&stage=...&cursor=...
  API->>Reads: Verify signed filter-bound cursor
  Reads->>DB: Read one bounded run page
  DB-->>Reads: Matching runs
  Reads-->>API: Items and nextCursor
  API-->>Portal: Typed drilldown
```

## Amendments

- 2026-12-06: Initial proposed decision for issue #98.

## References

- Issue #98: Expand Insights pane with time windows, per-model/stage drilldowns, and cost buckets.
- [ADR 0004](../../adr/0004-storage-embedded-sqlite-and-a-separate-vault.md)
- [ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md)
- [ADR 0021](../../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md)
- [Issue #69 cost-durability ADR](../issue-69/adr.md)
- [Issue #77 visual-evidence ADR](../issue-77/adr.md)
- [Data model](../../architecture/data-model.md)
