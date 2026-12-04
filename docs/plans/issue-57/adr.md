---
status: proposed
date: 2026-12-04
supersedes: []
superseded_by: []
amends: ["0018 rule 16"]
amended_by: []
---

# A manual run stop names and executes its pull-request disposition

Before manually stopping a run with an associated pull request, the owner chooses whether the factory abandons it, marks it as draft or closes it. The factory persists that owner intent with the stop request, reaches `stopped` first, then applies compatible GitHub pull-request and branch changes through reconciled stop-owned effects; cleanup cannot resurrect or unstop the run.

## Context

- The stop route currently accepts only confirmation, creates a new operation on every click, moves a run to `stopping`, and does not change the associated pull request.
- [ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) requires owner operations to carry a request id, all external writes to use the effect ledger, and stop to make no new platform call except reads and the stop's own effects.
- ADR 0018 currently describes Stop as never closing pull requests and transitions the run to `stopped` when sessions and in-flight effects have ended. Issue #57 adds an explicit, owner-selected post-stop cleanup effect, but requires cleanup failure to remain non-fatal to the stopped run.
- [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md) requires every external write to start with an owner action. Close, draft conversion and branch deletion therefore cannot be inferred from a system transition or performed directly by the portal.
- The existing portal uses native modal `<dialog>` elements with `showModal()`, Escape cancellation and focus restoration, and it already has live pull-request state and reusable toast/error surfaces.

## Decision

1. A manual stop request with an associated pull request MUST name exactly one disposition: `abandon`, `draft` or `close`; a verified no-PR run MAY send `null`. The same request MUST include a request id and explicit confirmation, and the stop operation MUST replay the stored receipt for an identical request.
2. Cancel MUST NOT issue a stop request or make a platform call. A run with no recorded pull request MUST stop without prompting for a PR disposition.
3. The run engine MUST durably record the disposition and request receipt before moving the run to `stopping`. This records owner intent independently of later portal or process lifetime.
4. The run MUST reach the durable `stopped` state after its sessions end before any disposition write starts. A cleanup refusal, timeout, missing permission or reconciliation failure MUST NOT move the run out of `stopped`.
5. Abandon MUST close an open, unmerged pull request and then delete its remote branch; Draft MUST convert an open, ready pull request to draft and preserve its branch; Close MUST close an open, unmerged pull request and preserve its branch.
6. The factory MUST persist the branch observed for the run's pull request so Abandon can identify it even after the pull request disappears. Each close, draft conversion and branch deletion MUST be its own effect. Stop cleanup is the permitted stop-owned external effect, and uncertain outcomes MUST be reconciled from live state rather than blindly repeated.
7. Live merged pull requests MUST receive no destructive cleanup. Already-closed pull requests, already-draft pull requests and already-deleted branches MUST be treated as satisfied where that matches the requested end state; a closed pull request MUST never be reopened merely to draft it.
8. Cleanup status MUST be visible to the owner and scoped to the stopped run, with bounded safe text naming the failed part. Tokens and raw provider responses MUST NOT be persisted, logged or returned to the portal.
9. The portal MUST use one native modal dialog for manual single and bulk stops. It MUST require an explicit selection, explain that Abandon deletes the branch, support keyboard-only use, cancel on Esc, restore focus and send the chosen disposition to the server.
10. A system stop, failure or completion MUST NOT infer or apply any manual PR disposition. Only a stored owner stop request may authorize these writes.

## Considered options

- **Portal makes separate GitHub calls.** Rejected. It would expose write orchestration to the browser, break the server-owned effect ledger and make partial failure and restart recovery unsafe.
- **Perform cleanup before stopping.** Rejected. It lets a later stop failure leave platform state changed while the agent run continues, and it contradicts the issue's ordering requirement.
- **Keep the run in `stopping` until cleanup succeeds.** Rejected. Cleanup failure would falsely make the agent run appear active and can hold a terminal operation on an independent provider problem.
- **One opaque cleanup effect.** Rejected. Abandon has two ordered writes with different permissions and failure modes; per-operation effects permit exact reconciliation and part-specific errors.
- **Default every stop to Mark as draft.** Rejected. The owner must make a visible choice because each disposition has materially different consequences, particularly branch deletion.
- **Blindly retry failed cleanup.** Rejected. A lost response may still mean that GitHub applied the write; ADR 0018 requires evidence before any uncertain write is acted on again.

## Consequences

- **Good:** every manual stop has explicit, durable owner intent; platform cleanup is idempotent, auditable and recoverable without putting agent work back into motion.
- **Good:** the owner sees which part of an Abandon or other cleanup failed while the run remains correctly stopped.
- **Cost:** the run record gains stop-cleanup state, the worker must include stopped runs with pending cleanup, and GitHub gains three narrowly scoped operations.
- **Cost:** the stop modal must be shared by all current stop entry points so bulk and single-run behavior cannot drift.
- **Risk:** a branch deletion can be refused after the PR closes; the UI and stored result must represent that partial success rather than claim complete abandonment.
- **Follow-ups:** amend the stop section of the run-engine spec and `S11` when implementing; add connector and UI contract tests before approval; keep ADR 0018's no-new-work rule and add the explicit post-stop exception from this record.

## Diagrams

```mermaid
stateDiagram-v2
  [*] --> Live
  Live --> Stopping: owner stop + disposition
  Stopping --> Stopped: sessions ended
  Stopped --> CleanupPending: persist post-stop work
  CleanupPending --> Stopped: all parts satisfied
  CleanupPending --> Stopped: failed or reconciled-noop, with visible result
  Stopped --> Stopped: restart reconciles an uncertain cleanup
```

## References

- [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md)
- [ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md)
- [Run engine spec](../../superpowers/specs/2026-11-29-run-engine-design.md)
- [Stop and recovery diagram](../../architecture/diagrams/s11-stop-and-recovery.md)
