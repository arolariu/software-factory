# S11 · Stop and recovery

Why does stopping work differ from recovering an interrupted write?

```mermaid
sequenceDiagram
  actor Owner
  participant Portal
  participant Engine
  participant Store
  participant Runtime
  participant GitHub
  alt Owner stops eligible runs
    Portal->>Portal: Require successful reads for current access and scope
    alt From the Runs queue
      Owner->>Portal: Review selected attempts
      Portal-->>Owner: List visible and filtered attempts
    else From run detail
      Owner->>Portal: Review stopping the current run
    else Duplicate runs in Issues or run detail
      Owner->>Portal: Choose one attempt to stop
      Portal-->>Owner: Identify the selected and untouched attempts
    end
    Owner->>Portal: Confirm stop
    loop Each reviewed attempt
      alt Bulk stop
        Portal->>Portal: Check scope, access and remaining targets before and after CSRF
        break Review no longer matches
          Portal-->>Owner: Review again before sending more stops
        end
      else Single run
        Portal->>Portal: Recheck scope, binding, ownership and stop availability after CSRF
        break Target or access changed
          Portal-->>Owner: Review the current run before stopping
        end
      else Duplicate runs
        Portal->>Portal: Check both IDs, ownership and access before and after CSRF
        break Pair or access changed
          Portal-->>Owner: Review both attempts again
        end
      end
      alt Mirrored duplicate
        Portal->>Engine: Request remote stop with previewed epoch and intent stop
        Engine->>GitHub: Conditionally record ownership change and stopping
      else Owned attempt
        Portal->>Engine: Request local stop for this run
      end
      Engine->>Store: Enter stopping
      Engine-->>Portal: Accepted, not settled
    end
    alt Local turns
      Engine->>Runtime: Abort active turn and clean workspace
    else BYOC leases
      Engine->>Store: Revoke outstanding leases
      Engine->>Runtime: Send revocation for offered work
      Engine->>GitHub: Rotate lent runner Copilot token if needed
    else Cloud tasks
      Engine->>GitHub: Observe outstanding work
    end
    Engine->>Store: Record stopped when settled
  else Server restarts
    Engine->>Store: Mark in-flight effects uncertain
    Engine->>Store: Recover interrupted local turns
    opt BYOC runner reconnects
      Runtime->>Engine: Report held sessions
      Engine->>Store: Reconcile leases and advance matching epochs
    end
    Engine->>GitHub: Reconcile effects with remote evidence
    alt Outcome verified
      Engine->>Store: Record result and resume eligible work
    else Outcome still unknown
      Engine->>Store: Hold affected work for recovery
    end
  end
```

Do not assume an interrupted write failed or that a remote task stopped with
the server. Stop does not revoke an existing PR or delete a branch. The [engine](../../../src/server/slices/runs/engine/engine.ts)
also checks for external merges while reconciling a run.

When both attempts are mirrored, either choice uses the remote stop operation.
This is distinct from [taking over a run to resume work](s14-run-takeover.md).

[M6 · Effects](m6-effect-ledger-entry.md) · [Engine design](../../superpowers/specs/2026-11-29-run-engine-design.md#restart) ·
[ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md)
