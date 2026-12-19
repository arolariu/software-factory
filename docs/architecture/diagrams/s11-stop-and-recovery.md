# S11 · Stop and recovery

Why does stopping work differ from recovering an interrupted write?

```mermaid
sequenceDiagram
  actor Owner
  participant Engine
  participant Store
  participant Runtime
  participant GitHub
  alt Owner stops an eligible run
    Owner->>Engine: Confirm stop
    Engine->>Store: Enter stopping
    alt Local turns
      Engine->>Runtime: Abort active turn and clean workspace
    else Cloud tasks
      Engine->>GitHub: Observe outstanding work
    end
    Engine->>Store: Record stopped when settled
  else Server restarts
    Engine->>Store: Mark in-flight effects uncertain
    Engine->>Store: Recover interrupted local turns
    Engine->>GitHub: Reconcile effects with remote evidence
    alt Outcome verified
      Engine->>Store: Record result and resume eligible work
      opt Failed owner fix
        Engine->>GitHub: Verify the branch from the original fix head
        alt Published a valid change
          Engine->>Store: Recover review only
        else Verified original head
          Engine->>Store: Require fresh intent for remaining blockers
        end
      end
    else Outcome still unknown
      Engine->>Store: Hold affected work for recovery
    end
  end
```

Do not assume an interrupted write failed or that a remote task stopped with
the server. Stop does not revoke an existing PR or delete a branch. The [engine](../../../src/server/slices/runs/engine/engine.ts)
also checks for external merges while reconciling a run.

[M6 · Effects](m6-effect-ledger-entry.md) · [Engine design](../../superpowers/specs/2026-11-29-run-engine-design.md#restart) ·
[ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md)
