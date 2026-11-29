# M6 · Effect ledger entry

**Question it answers:** how does one write outside the factory move from reserved to confirmed, and when does its run, or only its piece, go to `needs_recovery` (effect states proposed in ADR 0018)?

```mermaid
stateDiagram-v2
  [*] --> reserved : RunHost.effect, unique per run, kind and subject
  reserved --> in_flight : the effects runner starts the write
  reserved --> failed : a precondition fails first, or the run stops
  in_flight --> confirmed : the platform's reference comes back
  in_flight --> failed : a definitive refusal
  in_flight --> reserved : rate limited or unauthorized, nothing written
  in_flight --> uncertain : no answer, a timeout or a crash
  uncertain --> confirmed : recheck finds the marker or the reference
  uncertain --> reserved : proven absent, attempts left
  uncertain --> failed : proven absent, 3 attempts used
  uncertain --> abandoned : its target no longer matters
  confirmed --> [*]
  failed --> [*]
  abandoned --> [*]

  note right of uncertain
    Moves the run, or only its piece, to needs_recovery.
    Nothing writes again until evidence settles it.
    A search that hits its page bound never proves absence.
  end note
  note left of reserved
    The subject comes from durable state: request id,
    revision, piece, round and attempt, so asking again
    finds the same row instead of a second write.
  end note
```

## Notes

- **One row per write.** `(run, kind, subject)` is unique (`(draft, kind, subject)` for a draft's `create_work_item`), so a replayed request or a restarted step finds its row instead of writing twice. `confirmed` always carries the platform's reference: an id, a URL, a commit or the relation.
- **Markers.** Every write with a text field ends with the hidden marker `software-factory run=<run-id> effect=<effect-id>` in an HTML comment, appended after neutralization ([connectors spec](../../superpowers/specs/2026-11-29-connectors-and-azure-devops-design.md#markers)). A recheck looks for it among what the owner's identity created since the reservation; pushes are found by branch and commit, links by the relation, pull requests by branch as well.
- **What moves the run.** Only `uncertain` sends work to `needs_recovery`: the run's, or only its piece's when the effect names a piece. A `failed` effect sends the run or piece to `needs_attention` (`EFFECT_FAILED`; `PROVIDER_ERROR` after 3 attempts, PR #22's R78). A rate limit or an auth failure (`needs_auth`) only delays the write.
- **Back to `reserved`.** Performing again after evidence proved the write absent is not a blind retry. Attempts count performs; the third proven absence fails the effect.
- **New state: `abandoned`.** Added by ADR 0018 because `failed` claims the write didn't happen, while an abandoned effect's outcome stays unknown for good. It covers PR #22's R91 (a piece retried after its pull request closed), a run stopped while the effect was still uncertain after one last recheck, and a run that failed because its target is gone. The run page lists abandoned writes as "may have been posted".
- **At stop**, reserved effects that haven't started fail with `RUN_STOPPED`; effects in flight settle by their answer or a recheck, never by a new write (PR #22's R68).
- Evidence per effect kind, subjects and scopes are in the [run engine spec](../../superpowers/specs/2026-11-29-run-engine-design.md#the-effect-ledger).

## Sources

[ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) · [Run engine spec](../../superpowers/specs/2026-11-29-run-engine-design.md) · [Runtime contract spec](../../superpowers/specs/2026-11-29-runtime-contract-design.md#effects) · [ADR 0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md) · [S11 · Stop and recovery](s11-stop-and-recovery.md)
