---
status: proposed
date: 2026-12-09
supersedes: []
superseded_by: []
amends: ["0018", "0026"]
amended_by: []
---

# Reconcile conflict-resolution timeouts from explicit refresh

An explicit owner refresh may replace a conflict-resolution timeout's
stale local conclusion with complete live GitHub evidence. This reconciliation
is an observation-and-state-correction path: it does not repeat a resolver
effect, extend the automatic deadline, bypass validation or merge the pull
request.

## Context

- The optional GitHub-managed conflict stage has a copied deadline, a durable
  mutable stage record and ordered attempt records. The run engine's deadline
  expiry path writes `CONFLICT_RESOLUTION_TIMEOUT`, completes the active
  attempt as failed, retires the resolver session and transitions a resolving
  run to `needs_attention`. The conflict orchestrator records the same terminal
  outcome when final validation crosses the deadline.
- The resolver can publish a clean pull request before the factory learns that
  its validation completed. A terminal local timeout therefore can disagree
  with GitHub, where the pull request is already mergeable.
- The Runs page Refresh reloads the persisted overview only. The in-run refresh
  endpoint does call the run engine, but the GitHub-managed phase dispatch has
  no phase for a timeout-held `needs_attention` run. Neither path currently
  asks the conflict orchestrator to reconcile the latest live pull request.
- The separate conflict Recheck owner action can reset the stage, but the
  issue requires recovery through either Refresh control. Recheck's existing
  action semantics should not be silently reused as a new resolver write.
- [ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md)
  owns transitions, single-flight ticks and uncertain effects. An uncertain
  write is not evidence of failure and must never be blindly repeated.
- [ADR 0026](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md)
  permits merge only from `ready_for_review` after conflict resolution is
  `skipped` or `resolved`, and keeps the merge itself an explicit owner write
  bound to the expected head.
- [ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
  applies unchanged: refresh reconciliation uses provider facts and safe
  problem codes, not agent text, prompts, transcripts, tokens or raw provider
  errors.

## Decision

1. `POST /api/runs/:id/refresh` MUST remain the authoritative owner-requested
   live reconciliation endpoint for one run. The run engine serializes it
   with normal advancement and the merge command.
2. A GitHub-managed run in `needs_attention` for a conflict-stage problem MAY
   be reconciled on explicit refresh. First the engine reads the live open
   pull request. A provider read failure MUST propagate a typed refresh error
   and MUST NOT rewrite the run, stage or attempt.
3. `indeterminate` mergeability is unchanged evidence. Refresh MUST NOT treat
   unknown as clean and MUST NOT mutate the persisted timeout merely because
   GitHub has not computed mergeability.
4. A `conflicted` live pull request remains needs-attention. Reconciliation
   MUST ensure the latest attempt outcome and stage outcome for that head are
   consistent and MUST retain the accurate safe problem message and
   owner-guided relaunch action.
5. A clean pull request becomes authoritative only after the existing
   bound-head conflict validation passes: the same supported target, reviewed
   lineage, required checks, complete marker scan and visual-evidence gate.
   A repeated head read MUST still match the evidence being committed.
6. When clean validation succeeds, the run store MUST atomically mark the
   latest applicable attempt and stage resolved, record the current head,
   clear conflict attention and transition to `ready_for_review`. This is a
   state correction, not a resolver or external write effect.
7. Reconciliation MUST be idempotent. A repeated refresh of a recovered run
   follows normal ready-for-review GitHub observation and creates no conflict
   attempt, comment, push or merge effect.
8. Reconciliation MUST NOT extend the automatic resolver deadline, alter
   `maxAttempts`, add a fallback model/runtime or relaunch a resolver. The
   copied deadline remains the limit for unattended conflict work.
9. The Runs page Refresh MAY call the single-run refresh endpoint for the
   displayed runs currently held by a conflict problem, using bounded
   concurrency, then reload the overview. It MUST retain partial successful
   results and show clear recovered, unchanged and error feedback.
10. The in-run refresh and Runs page refresh MUST use the same backend
    reconciliation result. Svelte MUST NOT duplicate mergeability,
    checks or conflict-attempt state rules.
11. Merge remains disabled until the server returns `ready_for_review` with
    merge available. The existing merge command still re-reads the pull, head,
    conflict-stage outcome, evidence and checks before an owner merge effect.

## Alternatives

### Reload only and wait for the background worker

Rejected. A timeout-held run has no `needs_attention` conflict phase, so a
reload or ordinary tick never validates GitHub's newer state. It preserves
the stale failure indefinitely.

### Reuse **Recheck** inside both Refresh controls

Rejected. Recheck is an existing owner action that resets the stage and can
lead toward another provider/effect path. Refresh should first observe live
evidence and reconcile without initiating a resolver attempt.

### Treat any clean `mergeable` value as resolved in the portal

Rejected. The portal must not become the source of truth or omit head,
lineage, required-check, marker or visual-evidence validation. A UI override
would diverge from the server's existing merge guards.

### Extend the stage deadline after expiry

Rejected. That changes the copied automatic-work contract and can resume work
the owner did not request. Explicit reconciliation is bounded to one refresh
read and does not consume another automatic attempt.

### Introduce a new run state or migration

Rejected. Existing `needs_attention`, `resolving_conflicts`,
`ready_for_review`, stage outcomes and attempt records can represent the
recovery. Refresh can heal already-stuck rows from live evidence without
rewriting stored history.

### Blindly mark an already-resolved attempt as stage success

Rejected. Attempt completion can predate a later head or base change. Refresh
must still validate GitHub's current pull request, and it must preserve
attempt/stage consistency for the bound head.

## Consequences

### Positive

- A transient timeout no longer permanently blocks an actually clean,
  mergeable pull request.
- Existing stuck runs recover without a migration or new lifecycle.
- Both refresh controls use one authoritative backend reconciliation and
  provide visible results.
- Genuine conflicts retain the existing attention and guided re-launch
  experience.
- Stage and latest-attempt outcomes agree after owner reconciliation.
- ADR 0026 remains intact: recovery only enables an explicit owner merge,
  whose endpoint performs a fresh guard.

### Costs and risks

- Refresh now has narrowly scoped write behavior: it may correct a timeout
  from successful live evidence. Tests must distinguish this from automatic
  advancement and external retry.
- Runs page Refresh can issue one live read per displayed conflict-held run,
  so the portal needs bounded concurrency and partial-error reporting.
- Correctness depends on the current conflict validator remaining reusable
  without posting resolver work.
- Provider mergeability can remain indeterminate; such a refresh reports
  unchanged rather than guaranteeing recovery.

## References

- [ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md)
- [ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
- [ADR 0026](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md)
- [Conflict-resolution stage plan](../issue-64/plan.md)
- [Owner-guided relaunch plan](../issue-76/plan.md)
- [Run states diagram](../../architecture/diagrams/m1-run-states.md)
- [GitHub-managed run diagram](../../architecture/diagrams/s5-github-managed-run.md)
- [Issue #105](https://github.com/arolariu/software-factory/issues/105)
