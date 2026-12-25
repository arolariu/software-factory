# M6 · Effect ledger entry

When can the engine act on a reserved write and when must it reconcile first?

```mermaid
stateDiagram-v2
  [*] --> reserved : reserve once per run, kind and subject
  reserved --> in_flight : begin
  in_flight --> confirmed : provider evidence
  in_flight --> reserved : defer or release
  in_flight --> failed : refusal or abandonment
  in_flight --> uncertain : interrupted or unknown result
  uncertain --> confirmed : evidence found
  uncertain --> reserved : safe release
  uncertain --> failed : abandon with problem code
  failed --> reserved : explicit release
  confirmed --> [*]
```

This is the normal path through [run-effects.ts](../../../src/server/slices/runs/store/run-effects.ts).
Reconciliation can also confirm a previously unconfirmed row from evidence.
An interrupted write becomes `uncertain`. The engine repeats it only after a lookup proves
that it never landed, and marks it `failed` after three attempts. `abandoned` in
[ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md)
is proposed, not a sixth stored state. See [recovery](s11-stop-and-recovery.md).
