# M4 · Runner and lease states

When does a paired runner get work, and what happens if it disconnects?

```mermaid
stateDiagram-v2
  state Runner {
    [*] --> needs_copilot : ticket claimed
    needs_copilot --> paired : runner grant approved
    needs_copilot --> unpaired : unpair
    paired --> unpaired : unpair
    unpaired --> [*]
  }
  state Lease {
    [*] --> queued : pass requested
    queued --> offered : eligible runner and free slots
    offered --> queued : decline or timeout
    offered --> failed : third consecutive refusal or timeout
    offered --> active : accepted
    active --> waiting_owner : question
    waiting_owner --> active : answer
    active --> completed : session ended
    active --> failed : session failed
    active --> lapsed : stale heartbeat
    waiting_owner --> lapsed : stale heartbeat
    lapsed --> active : matching session on reconnect
    lapsed --> waiting_owner : matching session with open question
    lapsed --> failed : session missing or deadline expired
    active --> revoked : stop or unpair
    completed --> [*]
    failed --> [*]
    revoked --> [*]
  }
```

**Pairing is not availability.** A [runner](../../../src/shared/slices/runners/constants.ts)
can be `paired` but offline. The [scheduler](../../../src/server/slices/runners/scheduler.ts)
requires a live link, a heartbeat less than three minutes old, an active Copilot
grant, a working container engine and room on both the runner and account.
Offers time out after 60 seconds. A retry of the offer increments the epoch.

**Recovery is not parking.** Offered, active and waiting leases consume slots,
as do lapsed leases during the 30-minute grace period. On reconnect the
[store](../../../src/server/slices/runners/store/leases-questions-store.ts) checks
the held lease, session and epoch. It increments the epoch for a match and
fails missing active, waiting or lapsed sessions with `SESSION_MISSING`.
Expiry fails a lapsed lease with `RUNNER_LOST`; the [run](../../../src/server/slices/runs/byoc-bridge.ts)
can enter `needs_recovery`. There is no automatic failover. When the owner
selects [Recheck](../../../src/server/slices/runs/commands/decisions-and-actions.ts),
the factory prefers the original runner if eligible. Otherwise it can rebind
the run to the eligible default or first eligible runner. The runtime stays BYOC.

For clarity the diagram shows revocation and session completion only from
`active`. Stop or unpair can revoke any outstanding lease. A waiting session
can also finish or fail, cancelling its open questions. An `ask_owner` timeout
does not park the session.

[Pairing](s7-pair-a-runner.md) · [BYOC run](s8-byoc-run.md) · [Run states](m1-run-states.md) ·
[Timing constants](../../../src/server/slices/runners/constants.ts) ·
[ADR 0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md)
