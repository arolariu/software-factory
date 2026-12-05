---
status: proposed
date: 2026-12-04
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Unavailable repository reports schedule one existing background Sync

The factory treats an unavailable repository report as a request to recover, not as a new owner command. It schedules the repository's existing durable Sync operation in detached background work, with a configurable enabled-by-default policy, per-connection cooldown and the database's current queued/running uniqueness guard. The triggering report keeps its original unavailable result, while later status reads can report that recovery is syncing.

## Context

- `createRepositoryService().snapshot()` in `src/server/repositories/sync.ts` is the common source of `freshness: 'unavailable'` for work-item and pull-request lists.
- `createRepositoryService().sync()` already creates a durable `repository_sync` row. The partial unique index in `src/server/persistence/003-repository-sync.sql` permits at most one queued or running operation for a connection generation.
- `createConfiguredPortal.start()` drains `runNextOperation()` on the existing 500 ms single-flight worker tick. Manual Sync uses the same queue through `POST /api/connections/:id/sync`.
- The repository module's Sync worker already turns provider outcomes into completed, partial or failed operation status and retains only validated snapshots. The portal reads snapshots as the source of truth.
- ADR 0011 allows every shipped capability by default and forbids feature-gated unfinished work. Issue #39 nevertheless requires an operator escape hatch; this decision treats enablement as an operational recovery policy with a safe default, not as a runtime capability or preview gate.
- ADR 0020 requires at most one background poll or Sync per connection and proposes exponential backoff after a failed platform check. This issue is narrower: it reuses the current Sync queue and adds a local trigger cooldown until the background poller is implemented.
- ADR 0023 and the threat model prohibit tokens, provider text, prompts and transcripts in logs. Recovery logs can safely contain the connection/operation identifier and stable reason code only.

## Decision

1. The repository service MUST hook automatic recovery only at the point that it produces `freshness: 'unavailable'`. A `not_synced`, current or stale snapshot MUST NOT become an automatic-Sync trigger.
2. The first eligible read MUST return the unavailable snapshot without awaiting the automatic operation.
3. Automatic recovery MUST call the repository service's existing `sync()` entry point and the existing worker. It MUST NOT call providers or publish snapshots through a parallel path.
4. The repository service MUST deduplicate background work with the existing queued/running database invariant. Repeated unavailable reads during an active operation MUST NOT add a new row or request a follow-up Sync.
5. Automatic recovery MUST keep the most recent trigger time per connection in memory and enforce a configurable cooldown. The timestamp survives normal operation completion and failure, so repeatedly failing repositories do not retry continuously. Restart recovery remains bounded by the persisted in-flight invariant.
6. Automatic recovery MUST be enabled by default. `FACTORY_REPOSITORY_AUTO_SYNC` disables only this hook, and manual owner-triggered Sync remains available. `FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS` configures the positive cooldown.
7. Every automatic trigger MUST log the connection identifier and the reason `unavailable`. A queue failure or failed automatic operation MUST be logged with stable codes; neither MUST alter the response or crash the worker.
8. The triggering read MUST report `unavailable`. A subsequent read while an existing operation is queued or running SHOULD report `freshness: 'syncing'` so the portal can distinguish recovery in progress.
9. A successful Sync MUST continue to use the existing save path, clearing source failure only after validated provider data is stored. The next normal read then reports current.

## Alternatives considered

- **Retry inline from the read route.** Rejected: provider calls would delay the report and couple API latency to upstream availability.
- **Add a separate scheduler and retry table.** Rejected for this issue: the `repository_sync` worker and unique index already provide durable execution and single-flight behavior; another scheduler would duplicate ownership and recovery rules.
- **Back off by global time only.** Rejected: one failing repository must not delay or suppress recovery for an unrelated repository.
- **Queue on every unavailable read and rely on the in-flight index.** Rejected: it would re-trigger immediately after each failed operation and permit a Sync storm.
- **Use the eventual events poller instead of recovery Sync.** Deferred: ADR 0020's poll cursors, rate budgets and notices are not built yet. This change must work with the existing Sync implementation now.
- **Persist trigger metadata in a new table.** Rejected for the first change: the requirement is bounded retries during one process lifetime, and the current database invariant prevents duplicate active work. A durable retry scheduler belongs with the future poller so trigger, poll and budget policy have one owner.

## Consequences

- **Good:** an unavailable report no longer leaves recovery entirely manual; the response stays non-blocking and uses the tested Sync queue.
- **Good:** one failing repository cannot create unbounded work for itself, and the policy does not alter manual Sync.
- **Good:** the portal can distinguish recovery in progress from a source that is merely unavailable.
- **Cost:** the repository service holds a small per-connection cooldown map, and the snapshot/status schema gains one freshness value.
- **Cost:** operators who disable automatic recovery must set startup configuration explicitly; no new owner-facing settings UI is required.
- **Risk:** a process restart forgets a completed trigger's cooldown. The durable active-operation invariant still prevents concurrent duplicates, and a repository becomes current if the restarted recovery succeeds.
- **Follow-up:** the future `events` poller should own durable poll cursors, failure backoff and rate budgets (ADR 0020), and may replace the in-process trigger timestamp if a broader recovery scheduler supersedes this policy.

## References

- [Issue #39](https://github.com/arolariu/software-factory/issues/39)
- [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md)
- [ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md)
- [ADR 0021](../../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md)
- [ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
- [S2 · Connect a repository and sync](../../architecture/diagrams/s2-connect-a-repository-and-sync.md)
