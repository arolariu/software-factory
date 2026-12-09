---
status: proposed
date: 2026-12-06
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# The Issues page recovers a failed snapshot once through the existing Sync operation

When issue snapshot loading fails, the Issues page shows a recoverable syncing state and attempts the same Sync operation as its manual control once for that load episode. The page reloads after the operation and presents recovered rows automatically; a failed operation produces one terminal, non-sensitive reason and leaves manual Sync available. A shared in-flight guard and the repository operation's queued/running uniqueness prevent duplicate automatic or owner-requested Sync.

## Context

- `src/web/work/IssuesPage.svelte` loads each in-scope repository through `loadScopedSnapshots`. That helper maps a rejected request or `freshness: 'unavailable'` to a failed repository and otherwise returns successfully.
- The page renders `Could not load issues for <repository>.` immediately for each failed repository. Its existing four-second poll follows failed state, but no frontend action starts from that error.
- `src/server/repositories/sync.ts` produces `unavailable` when a source has failed and has no usable revision. The first unavailable read returns immediately while a detached, cooldown-protected server recovery queues the existing `repository_sync` operation. Later reads report `syncing`.
- A server-recovery trigger is therefore not a guarantee that the portal has entered progress state. The first response is deliberately unavailable, and an implementation or operational condition can leave server recovery disabled, cooling down, queueing unsuccessfully, or finishing unsuccessfully.
- The manual Issues control already calls `syncConnections`, posts to `/api/connections/:id/sync`, polls `/api/operations/:id`, and reloads the page. The database unique in-flight invariant is the durable single-flight boundary for a connection generation.
- The page loader tracks request versions and clears data on a scope change. This is sufficient to ignore obsolete reads; the primary failure is the presentation of a known unavailable snapshot, not an identified repository-selection race.
- ADR 0023 requires logs and UI failure details to avoid tokens, provider text and sensitive request data.

## Decision

1. The Issues page MUST treat `failed` snapshot entries and an aggregate snapshot request failure with known targets as recoverable once per failure/load episode.
2. Automatic recovery MUST call the existing `syncConnections` operation used by the manual Issues **Sync** control. It MUST NOT call providers, add a queue, or implement a parallel retry algorithm.
3. Automatic and manual Sync MUST share one in-flight guard. A `syncing` snapshot MUST be treated as work already in progress and MUST NOT cause another Sync POST.
4. The page MUST mark an episode attempted before starting its first request. Failure, a rejected operation, or an unsuccessful reload MUST NOT automatically re-arm that episode.
5. The attempt marker MUST be scoped to the current navigation, repository scope, and issue-state load. A meaningful new navigation or successful reset MAY create a new attempt episode.
6. While automatic Sync is queued, running, or waiting for the first reload, the page MUST show a loading or syncing state in place of the raw terminal load error.
7. After the operation settles, the page MUST reload through its normal loader. A current result MUST become visible without a browser refresh or another owner action.
8. If Sync cannot start or completes in a terminal non-success state, the page MUST show one concise reason and keep the manual **Sync** control usable. It MUST NOT enter an automatic retry loop.
9. The shared helper MAY return structured internal outcome data, but the manual button's target list, route, busy behavior, polling, and visible status sentence MUST remain unchanged.
10. Diagnostics MUST be limited to connection/repository identifiers, stable problem codes, and operation states. They MUST NOT include CSRF values, headers, tokens, response bodies, prompts, transcripts, or upstream text.
11. Focused browser tests MUST assert the required request counts and state transitions. Frontend evidence for the affected Issues states MUST use fixture data and be attached to the pull request.

## Considered options

- **Only wait for the existing server-side automatic recovery.** Rejected. The first unavailable response is intentionally returned before recovery is queued, and the portal has no guarantee that queueing or completion succeeds. It is the reason the error remains visible.
- **Start a new frontend fetch or repository-provider retry loop.** Rejected. That would duplicate the Sync algorithm, lose durable deduplication, and cross the repository module's ownership boundary.
- **Trigger an automatic Sync from every poll failure without an episode guard.** Rejected. It can create repeated requests around failed operations and overlap owner actions.
- **Replace unavailable snapshots with an empty list.** Rejected. It hides the failure and would imply that an inaccessible or unsynced repository has no issues.
- **Auto-retry indefinitely until current.** Rejected. A deterministic failure should become visible once, preserve a manual recovery action, and avoid quota or load loops.
- **Reuse the existing Sync helper with one shared guard and operation outcome.** Chosen. It preserves the current route and worker while giving the Issues page a bounded recovery transition.

## Consequences

- **Good:** a normal visit recovers from a previously failed snapshot without a manual click when the repository becomes available.
- **Good:** the page uses the same durable single-flight operation and unique database invariant as owner-requested Sync.
- **Good:** automatic recovery cannot overlap manual Sync or repeat indefinitely in one navigation.
- **Good:** a successful operation is immediately followed by the normal data load, while a failure remains actionable.
- **Cost:** the Issues page owns a small episode-scoped recovery state machine and needs structured outcome data from the Sync helper.
- **Cost:** the browser tests need controlled deferred responses to prove that short-lived progress states do not flash to an error.
- **Risk:** changing a scope or state filter at the wrong time could associate a late result with a different repository set. The existing request version/abort signal and an episode key mitigate this; superseded outcomes must be ignored.
- **Risk:** stable operation codes are limited by the operation endpoint. The page must retain a generic but useful fallback reason when no code is available.
- **Follow-up:** implement and verify `implement-issues-recovery`, then cover the transition matrix in `verify-issues-recovery`. A broader background poll/rate-budget policy remains with ADR 0020, not this client recovery flow.

## Diagrams

```mermaid
flowchart LR
    E[Issue load episode] --> R[Snapshot read]
    R --> C[Current/stale rows]
    R --> F[Failed/unavailable]
    F --> O{Sync already active or attempted?}
    O -->|active| S[Show syncing state]
    O -->|not attempted| A[Existing Sync helper]
    A --> S
    S --> W[Reload normal snapshot]
    W --> C
    W --> X[One terminal reason]
    X --> M[Manual Sync remains available]
```

## Amendments

None.

## References

- [Issue #83](https://github.com/arolariu/software-factory/issues/83)
- [Issue #39 recovery decision](../issue-39/adr.md)
- [ADR 0020: polling and event delivery](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md)
- [ADR 0023: untrusted boundaries](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
- [Control Room Issues page](../../../src/web/work/IssuesPage.svelte)
- [Shared scope and Sync helpers](../../../src/web/work/scope-sync.ts)
- [Repository snapshot recovery](../../../src/server/repositories/sync.ts)
