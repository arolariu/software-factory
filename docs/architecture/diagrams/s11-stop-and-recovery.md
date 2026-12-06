# S11 · Stop and recovery

**Question it answers:** what happens when the owner stops a run, and when the factory crashes in the middle of a write and restarts, so that nothing is lost or written twice (proposed in ADR 0018)?

```mermaid
sequenceDiagram
  autonumber
  actor Owner as Owner
  participant Portal as Portal
  participant Engine as Run engine
  participant Costs as Cost hydrator
  participant Store as Runs-owned checkpoints
  participant Ledger as Effect ledger and runner
  participant Adapter as Runtime adapter
  participant Upstream as Platform or runner

  Note over Owner,Upstream: (1) The owner stops a run
  Owner->>Portal: Choose a pull-request disposition and confirm stop
  Portal->>Engine: stop with a request id and disposition
  critical One transaction
    Engine->>Engine: store the request, state stopping, append run.state_changed
    Engine->>Ledger: reserved effects that have not started fail with RUN_STOPPED
    Engine->>Engine: close every open run-scoped Needs you item
  end
  Engine-->>Portal: 202 with the receipt, then the event after the commit
  opt An effect is in flight
    Ledger->>Upstream: reads only, to settle it by its answer or a recheck
  end
  Engine->>Adapter: cancel
  alt GitHub-managed
    Adapter->>Upstream: cancel_agent_task if an API allows it, else link the task
    Upstream-->>Adapter: no task queued, in_progress or waiting_for_user, polled every 60 s
  else Factory-managed
    Adapter->>Adapter: abort the session, discard the workspace, stop the runtime after 30 s
  else BYOC
    Adapter->>Upstream: lease.revoke for every lease, and token.get refused from now on
    Upstream-->>Adapter: sessions ended, containers stopped within 30 s
  end
  Adapter->>Engine: session.ended for each session
  Engine->>Ledger: one last recheck of uncertain effects, the rest become abandoned
  Engine->>Engine: state stopped, append run.state_changed, commit
  Engine-->>Portal: run.state_changed, after the commit
  opt Owner selected pull-request cleanup
    Engine->>Ledger: reserve a separate effect for each cleanup write
    Ledger->>Upstream: read live state, close or draft PR, optionally delete branch
    Ledger->>Upstream: confirm each write by a live read
    Ledger->>Engine: cleanup result or uncertain outcome; run remains stopped
  end

  Note over Owner,Upstream: (2) The factory crashes during a write and restarts
  Adapter->>Ledger: effect post_comment, subject fix:1
  Ledger->>Ledger: reserved, then in_flight, committed
  Ledger->>Upstream: post the comment with its marker
  break The factory process dies before the answer is stored
    Upstream-->>Ledger: the answer is lost
  end
  Note over Engine,Ledger: Restart. Migrations after a backup (ADR 0021). Runs marked pending, owner requests stored but not applied.
  opt Background cost hydration, independent of readiness
    Costs->>Store: select bounded candidates, missing measurements first
    Costs->>Store: recover provable persisted boundaries
    Costs->>Adapter: open run access and read available usage
    Adapter-->>Costs: normalized source sample, or unavailable
    Costs->>Store: idempotent upsert, reject stale observation
  end
  Engine->>Ledger: every in_flight effect becomes uncertain
  Ledger->>Upstream: recheck: the marker among the owner's comments since the reservation
  alt Found
    Upstream-->>Ledger: the comment and its id
    Ledger->>Engine: confirmed, the run goes on
  else Proven absent, attempts left
    Upstream-->>Ledger: a complete search, no marker
    Ledger->>Engine: reserved again, performed again in a later step
  else Unknown
    Upstream-->>Ledger: the search hit its page bound, or failed
    Engine->>Engine: needs_recovery for the run or its piece, open recovery, commit
    Engine-->>Portal: run.state_changed, after the commit
    Owner->>Portal: Recheck, once the evidence can exist
    Portal->>Engine: retry with the target recheck
  end
  opt An uncertain stop-cleanup effect on a stopped run
    Engine->>Ledger: reconcile cleanup effect without repeating the write
    Ledger->>Upstream: read live PR or branch state
    alt Desired state observed
      Ledger->>Engine: confirm effect and continue cleanup
    else Desired state not observed
      Ledger->>Engine: abandon effect and report the failed cleanup part
    else Read temporarily unavailable
      Ledger->>Engine: keep cleanup pending and schedule another read
    else Access refused
      Ledger->>Engine: report the failed cleanup part
    end
    Note over Engine,Ledger: The run remains stopped throughout
  end
  Engine->>Adapter: reconcile each non-terminal run, oldest first
  alt GitHub-managed
    Adapter->>Upstream: re-read assignees, tasks, the PR, marked comments and reviews
  else Factory-managed
    Adapter->>Engine: session.ended with failed, then needs_attention (SESSION_LOST)
  else BYOC
    Upstream->>Adapter: hello with its sessions, leases readopted at a new epoch
  end
  Engine->>Engine: apply the stored owner requests in order, resume advance
```

## Legend

| Look | Meaning |
|---|---|
| Solid arrow | A call, a write, or the owner's action |
| Dotted arrow | An answer from upstream, or the engine telling the portal after the commit |
| `critical` box | Steps that commit together in one transaction |
| `break` box | Where the factory process dies; nothing after it in the box happens |

Every step is planned: PR #13 built reserve, claim and confirm for `main`'s tasks, and PR #22 built a run ledger for an older design.

## Notes

- **Stop** never closes issues. With a pull request, the owner selects Abandon, Mark as draft or Close only; only after the run is stopped does the factory perform the selected cleanup through separate effects. A cleanup failure leaves the run stopped. The same stop request replays its receipt. From `stopping` on, the run makes no platform call except reads and the stop's own effects.
- **Unverified stop.** If access is lost before active sessions can be observed ending, the run stops but its pending pull-request cleanup fails without a platform write. Unresolved or previously attempted merge and ready writes also prevent cleanup unless their outcome is confirmed.
- **Legacy cleanup intent.** Pending dispositions recorded before explicit selection was available are marked failed on upgrade, rather than treated as authorization for platform writes.
- **Needs you closes at once.** Run-scoped items close in the stop's transaction, before the sessions end, so the owner is never offered an action that would be refused.
- **Bounds.** A GitHub-managed run stays `stopping` while GitHub reports a live task; without a cancel API (ADR 0012's spike) the run page links the task, and GitHub's own task limit ends it. A BYOC lease that lapses (3 minutes without a heartbeat) counts as ended, because it gets no token and can't push. After 5 minutes the run page says what it still waits for.
- **Abandoned.** An effect still unknown after the last recheck keeps an unknown outcome as `abandoned`; the stopped run lists it as "may have been posted" ([M6](m6-effect-ledger-entry.md)).
- **Restart order.** Migrations, then in-flight effects to uncertain and rechecks, then each run's reconcile, oldest first. Owner requests stored before or during the restart apply only after their run's reconcile, in request order, under their subjects; meanwhile the API keeps storing requests and answering `202`. The [run engine spec](../../superpowers/specs/2026-11-29-run-engine-design.md#restart) lists the seven steps.
- **Cost hydration is separate.** After worker recovery, one bounded asynchronous pass selects sessions without a measured checkpoint first, then active and inactive sessions with a measured checkpoint, and reads available Tasks API or SDK sources through run access. It never waits on readiness or changes run states; individual access or provider failures leave checkpoints intact and do not stop the remaining candidates. Repeated upserts do not duplicate costs, and missing measurements or unprovable stage boundaries remain unmeasured.
- **Per runtime.** GitHub-managed work went on during the outage and is read back. A factory-managed local session ended with the factory process (ADR 0013's spike confirms), so its run needs attention and Retry starts a new session. BYOC sessions went on, with events kept in the runner's outbox; a lease without `hello` lapses 3 minutes after the restart and then follows ADR 0019's lapse window.
- The comment in part (2) illustrates ordinary effects; evidence differs by kind. Stop-cleanup effects use the separate live-state reconciliation shown above, never the ordinary retry or `needs_recovery` path ([run engine spec](../../superpowers/specs/2026-11-29-run-engine-design.md#the-effect-ledger)).

## Sources

[ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) · [Run engine spec](../../superpowers/specs/2026-11-29-run-engine-design.md#stop) · [ADR 0012](../../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) · [ADR 0013](../../adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) · [ADR 0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md) · [ADR 0021](../../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md) · [M6 · Effect ledger entry](m6-effect-ledger-entry.md) · [M4 · Runner and lease states](m4-runner-and-lease-states.md)
