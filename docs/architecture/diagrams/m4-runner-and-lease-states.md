# M4 · Runner and lease states

> **Live in v1 single-PR BYOC runs** (except cross-container session parking: `parkedSessions: 0` remains deferred, so turns end cleanly instead of parking). [Pairing and heartbeat](s7-pair-a-runner.md) work independently of lease dispatch.

**Question it answers:** which states do a runner and a lease pass through, from pairing to unpairing and from queued to ended, and what moves them?

```mermaid
stateDiagram-v2
  state Runner {
    state "Pairing, ticket issued" as pairing
    state "Needs Copilot" as needs_copilot
    state "Paired, online" as paired_online
    state "Paired, offline" as paired_offline
    state "Unpaired" as unpaired
    [*] --> pairing : owner adds a runner
    pairing --> needs_copilot : secret checked once, key bound
    pairing --> [*] : ticket unused for 10 minutes, expired
    needs_copilot --> paired_online : BYOC grant approved, hello and welcome
    paired_online --> paired_offline : 3 minutes without a heartbeat
    paired_offline --> paired_online : hello again
    paired_online --> needs_copilot : BYOC grant lost
    needs_copilot --> unpaired : owner unpairs
    paired_online --> unpaired : owner unpairs
    paired_offline --> unpaired : owner unpairs
    unpaired --> [*] : key never accepted again
  }

  state Lease {
    state "Waiting for owner" as waiting_for_owner
    state "Needs recovery" as needs_recovery
    state "Re-adopted" as readopted
    [*] --> queued : the run needs a session
    queued --> offered : room on the runner, under the account limit
    offered --> queued : lease.decline or no answer
    offered --> starting : lease.accept
    starting --> working : container up, session created
    starting --> failed : container or session fails to start
    working --> waiting_for_owner : question.ask
    waiting_for_owner --> working : answer within 10 minutes
    waiting_for_owner --> parked : no answer for 10 minutes
    working --> parked : turn ends
    parked --> starting : follow-up or answer, when there is room
    parked --> ended : work done or run stopped
    starting --> stopping : lease.revoke
    working --> stopping : lease.revoke
    waiting_for_owner --> stopping : lease.revoke
    stopping --> ended : container stopped, checkout deleted
    working --> failed : container crashed and does not resume
    starting --> lapsed : 3 minutes without a heartbeat
    working --> lapsed : 3 minutes without a heartbeat
    waiting_for_owner --> lapsed : 3 minutes without a heartbeat
    parked --> lapsed : 3 minutes without a heartbeat
    lapsed --> readopted : runner back, session found, new epoch
    lapsed --> ended : lease.revoke
    lapsed --> needs_recovery : runner lost
    needs_recovery --> readopted : runner back, outcome settled, new epoch
    needs_recovery --> ended : owner stops, retries or moves the run
    readopted --> working : container still running
    readopted --> parked : container gone, checkout kept
    readopted --> failed : session missing on the runner
    ended --> [*]
    failed --> [*]
  }
```

## Notes

- **Runner and the pairing API.** `pairing` is the pairing record before a runner key exists (API state `waiting`); `needs_copilot` matches the API state of that name; `paired_online` and `paired_offline` are both `paired`; the end reached from `pairing` is `expired`. The order follows [S7](s7-pair-a-runner.md): key bound first, BYOC grant second.
- A runner is offline after 3 minutes without a heartbeat; it reconnects with back-off from 1 to 30 s. Probes then answer `RUNNER_OFFLINE` ([runtime contract](../../superpowers/specs/2026-11-29-runtime-contract-design.md)).
- Proposed here: `paired_online` → `needs_copilot` when the runner's BYOC grant can't be refreshed, which raises a `grant_renewal` Needs you item for that runner.
- Unpairing sends `runner.unpaired`, rotates the runner's BYOC grant ([ADR 0009](../../adr/0009-byoc-credentials-are-issued-on-demand-and-rotated.md)) and ends that key's access at once; the key is never accepted again.
- **Room.** A runner's room counts its `offered`, `starting`, `working`, `waiting_for_owner` and `stopping` leases; parked ones take none. A lease leaves `queued` when the runner has room and the account-wide limit allows it (default 3, a value the owner can tune; no separate per-run cap). [ADR 0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md) (proposed) settles the waiting order in rule 6.
- **Epochs.** Each grant of a lease carries an epoch, and a re-grant always gets a higher one. Epochs only grow; the factory refuses messages with an older epoch, so a lease has one holder.
- **Parking.** A session parks after its turn or after 10 minutes without an answer: its container goes, its checkout and Copilot home stay. A follow-up or an answer resumes it in a new container, but only when there is room. Parking depends on BYOC Proof 4; without it, `working` → `parked` becomes `working` → `ended`, and a follow-up starts a new session.
- **Lapsed and lost.** A lease lapses when its runner's heartbeats stop for 3 minutes; the factory no longer knows whether the session runs. When the runner comes back and reports the session (containers found by label), the lease is re-adopted with a new epoch; if the run no longer needs it, it is revoked. A lapsed lease counts as lost after the lapse window, 30 minutes (ADR 0019, proposed): its runner is lost, and the run goes to `needs_recovery` with `RUNNER_LOST`, which it shows as a `recovery` Needs you item. Nothing fails over by itself; the owner retries on the runner or moves the run.
- **Ends.** `stopping` → `ended` stops the container (killed after 30 s) and deletes the checkout and Copilot home; nothing is pushed after a stop. From `failed` the piece offers Retry piece, which starts a new lease.
- **Changed from the BYOC Excalidraw frame 09:** `failed` now has arrows in and out; `queued`, `offered` and `readopted` are drawn; a parked session resumes only when there is room; `lapsed` sits between a lost heartbeat and recovery.
- Lease states are records of the BYOC module, not run states. The runtime contract maps them to run events (`session.progress` states, `session.ended`, `needs_recovery`).

## Sources

[ADR 0007](../../adr/0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) · [ADR 0008](../../adr/0008-runners-reach-the-factory-over-one-iroh-link.md) · [ADR 0009](../../adr/0009-byoc-credentials-are-issued-on-demand-and-rotated.md) · [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md) (rule 8) · [ADR 0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md) (proposed) · [BYOC runner design](../../superpowers/specs/2026-11-29-byoc-runner-design.md) · [Runtime contract](../../superpowers/specs/2026-11-29-runtime-contract-design.md) · [runner components](c3b-runner-components.md)
