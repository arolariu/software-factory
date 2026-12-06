---
status: proposed
date: 2026-12-05
supersedes: []
superseded_by: []
amends: [0004, 0018, 0021]
amended_by: []
---

# Persist source-aware stage costs and hydrate them on startup

Run cost is a durable run fact owned by the `runs` module. The factory records normalized per-stage checkpoints when live work observes usage, and a bounded non-blocking startup hydrator re-reads missing checkpoints from still-available Tasks API or Copilot SDK sources. Run projections read checkpoints from SQLite instead of re-deriving earlier-stage costs from a mutable latest session sample.

## Context

Issue #69 reports that planning and implementation costs disappear from the run page after a restart followed by review. Current cost data is produced by two sources:

- The Copilot SDK session port returns normalized AI-credit and premium-request metrics for a completed turn.
- The GitHub Tasks API adapter reads cumulative `ai_credits` and `premium_requests` from an agent task's sessions.

`src/server/runs/usage.ts` selects Tasks API data when it is measured and otherwise uses the SDK sample. Phase observers write the selected sample to `run_sessions.usage_source`, `ai_credits`, and `premium_requests`; `src/server/runs/reads.ts` and the portal then aggregate those session rows.

That storage is durable, but it is insufficient as a stage ledger. `run_sessions` stores only the latest selected sample for a logical pass. A GitHub task can be reused for a later mention, so several logical planner, implementer, reviewer or resolver rows can refer to one provider `sessionId`. The Tasks API value is cumulative for that task. Both the server and portal deduplicate those rows by `sessionId`, retaining only the latest observation. When a later stage updates or is rediscovered after process reconstruction, the reused task's latest cumulative value can replace the earlier stage in the projection. SDK metrics, meanwhile, are returned only when the relevant turn is read; there is no separate durable checkpoint if shutdown occurs before that read.

The startup path currently recreates the SQLite-backed run store and starts the ordinary run worker. It reconciles interrupted effects and advances live phases, but no cost-specific backfill rebuilds missing stage observations. Persisted latest session rows therefore remain available, yet the boundary that says which portion belongs to each stage can be lost or conflated.

ADR 0004 and ADR 0021 require SQLite, forward-only timestamped migrations and one owner module per table. ADR 0018 requires a restart-safe run engine and single-flight state movement. ADR 0020 forbids prompts, transcripts, tokens and secrets in run events and operational logs. ADR 0023 treats provider text and session data as untrusted.

## Decision

1. The `runs` module MUST own a separate cost checkpoint table. A checkpoint identifies a run, stage, logical pass (the run session row), and normalized source identity. It stores finite non-negative AI credits, premium requests, observation ordering and source coverage; either measured unit MAY be unknown (`NULL`).
2. A timestamped forward-only migration MUST create the table. The implementation MUST NOT edit a merged migration.
3. Live phase observation MUST write a checkpoint in SQLite at the point it accepts a normalized SDK or Tasks API sample. A provider response MUST NOT be retained only in process memory.
4. Repeated writes for the same deterministic identity MUST be idempotent. Upserts MUST update only a newer observation and MUST NOT add a second count for the same sample.
5. A cumulative provider task reused across passes MUST retain a source baseline. The cost layer MUST attribute the pass from the observed delta while preserving the total represented by the provider; an earlier stage MUST NOT be overwritten by or double-count the later cumulative sample.
6. The existing normalization remains authoritative: Tasks API usage wins when measured, SDK metrics are the fallback, credit conversion remains unchanged, and unknown values are distinct from zero.
7. Stage names are `planning`, `implementation`, `review`, and `merge_conflict_solving` for measured Copilot work. Merge is owner/platform work with no Copilot source. It MAY be shown as a no-data stage but MUST NOT receive a fabricated zero cost.
8. Startup MUST launch one bounded background hydration pass after modules are constructed and migrations are complete. It MUST use the normal run access and provider ports, query only runs with source identities, and never block server readiness.
9. Hydration MUST call the same checkpoint upsert as live observation. Transactional stale-write checks make it safe to race with a newer live sample. A repeated startup MUST produce the same rows and totals.
10. Per-run hydration failure MUST be isolated. Revoked access, missing/expired source data, malformed values and provider errors MUST leave prior checkpoints intact and advance the worker. Logs contain progress counts, run/stage/source identifiers and safe stable reason codes only.
11. Hydrating a run started before the migration is best effort. When the original source is available, the worker backfills it. When historical evidence is insufficient to prove a stage split, the factory shows the durable information it has and reports the rest as unmeasured rather than guessing.
12. Run detail, list and overview aggregation MUST read durable checkpoints and MUST NOT depend solely on latest-row-by-`sessionId` deduplication. Existing cost UI may continue to group the normalized projection by role; it is not redesigned.
13. Checkpoints and their measured usage MUST remain with the run. The table stores no prompts, transcripts, tokens, credentials, raw provider errors, or review/provider text.

## Considered options

- **Treat the latest `run_sessions` row as sufficient.** Rejected. It can still conflate cumulative samples when one task crosses stage rows, and it cannot restore a stage checkpoint that was never read before shutdown.
- **Clear and recalculate all costs from the current Tasks API value at startup.** Rejected. A cumulative value does not preserve which portion belongs to planning, implementation or review, and unavailable historical sources would erase existing data.
- **Store only one total per run.** Rejected. It satisfies restart-safe totals but cannot meet per-stage display or source-change/audit requirements.
- **Append every SDK/Tasks polling sample and sum it.** Rejected. Repeated observations of cumulative metrics would double-count; it would also retain unnecessary transient samples.
- **Store a source-aware, monotonic checkpoint per logical pass.** Chosen. It preserves stage boundaries, makes replay idempotent, and allows provider reuse without a destructive session-row overwrite.
- **Make hydration part of run reconciliation and readiness.** Rejected. Provider outages or slow historical reads could stall all runs and the portal. Cost recovery is independent best-effort state repair.
- **Use `task_sdk_usage` for run costs.** Rejected. That table is latest-per-task, belongs to the historical supervised-task path, and does not record run or stage attribution.
- **Store separate cost columns on `run_sessions` only.** Rejected as the complete solution. It remains a latest-value record and cannot represent a deterministic historical checkpoint keyed independently from a mutable session identity.

## Consequences

- **Good:** Planning, implementation, review and resolver costs survive process reconstruction and repeated hydration without accumulating duplicates.
- **Good:** Existing phase logic and provider units remain unchanged; the run worker, startup hydrator and read projections share one persistence contract.
- **Good:** Provider reuse is explicit, so one cumulative GitHub task cannot erase or double-count earlier stage work.
- **Good:** A slow, unavailable or expired provider source does not block startup or remove data already measured.
- **Cost:** The runs schema and store gain one owned table and a small normalization/checkpoint layer.
- **Cost:** Historical source reads add bounded background GitHub/Copilot traffic at startup; the hydrator must respect existing access and rate-limit behavior.
- **Risk:** Older runs may contain only a reused cumulative source value, so exact historical stage attribution is impossible without a prior checkpoint. Those runs remain partially measured rather than incorrectly exact.
- **Security:** Only normalized numeric usage and non-secret stable identifiers are retained. Logs and events contain no source payloads or session conversation data.
- **Follow-up:** Implementation tests must simulate restart by constructing a fresh run store/reads module over the same SQLite file and must cover idempotency, racing writes, partial data and unavailable sources.

## Diagram

```mermaid
flowchart LR
  tasks["Tasks API cumulative sample"] --> normalize["Existing usage selection"]
  sdk["Copilot SDK metrics"] --> normalize
  normalize --> live["Live stage observer"]
  source["Persisted run session/source identity"] --> hydrate["Startup background hydrator"]
  hydrate --> normalize
  live --> checkpoint["Runs-owned stage checkpoint upsert"]
  normalize --> checkpoint
  checkpoint --> sqlite[("factory.sqlite")]
  sqlite --> projection["Run cost projection"]
  projection --> portal["Run detail and overview"]
  unavailable["Source unavailable"] -.-> hydrate
  unavailable -.-> portal
```

## Amendments

- 2026-12-05: Initial proposed decision for issue #69.

## References

- Issue #69: Persist and rehydrate run cost data across Software Factory restarts.
- [ADR 0004](../../adr/0004-storage-embedded-sqlite-and-a-separate-vault.md)
- [ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md)
- [ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md)
- [ADR 0021](../../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md)
- [ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
- [Run engine spec](../../superpowers/specs/2026-11-29-run-engine-design.md)
- [Data model](../../architecture/data-model.md)
