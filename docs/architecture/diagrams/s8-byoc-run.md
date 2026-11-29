# S8 · BYOC run

**Question it answers:** how do leases, the planner, filing, implementers and reviewer rounds move a BYOC run from Configure run to draft pull requests that wait for the owner's merge?

```mermaid
sequenceDiagram
  autonumber
  actor Owner
  participant Portal
  participant Engine as Run engine and BYOC adapter
  participant Byoc as BYOC module<br/>scheduler, leases, token broker
  participant Runner as Runner<br/>factory-runner
  participant Session as Session containers
  participant Platform as Platform<br/>GitHub or Azure DevOps

  Owner->>Portal: Configure run with BYOC, a runner (the default preselected), models and loadouts
  Portal->>Engine: start, runtime byoc, runnerId
  Engine->>Byoc: Probe the runner
  Byoc-->>Engine: available, or busy with a reason
  Engine-->>Portal: 202, run queued
  Note over Engine,Byoc: Limits and loadouts pinned. The planner joins the account queue.
  Byoc->>Byoc: Room on the runner, and under the account limit
  Byoc->>Runner: lease.offer, planner, epoch 1
  Runner-->>Byoc: lease.accept
  Byoc->>Engine: session.started, then run.started (planning)
  Runner->>Session: Clone the base branch, start a container, create the session
  Session->>Runner: submit_plan
  Runner->>Byoc: tool.call submit_plan
  Byoc->>Engine: Plan revision, validated
  Engine->>Portal: plan.ready, Needs you for plan approval
  Runner->>Byoc: session.state parked
  Note over Runner,Session: The planner parks. No container, no room taken.
  Owner->>Portal: Approve revision 1
  Portal->>Engine: decidePlan, approve
  Engine->>Byoc: Revoke the planner lease
  Engine->>Platform: Filing effects. A work item per piece, parent links, dependencies, the plan comment
  Platform-->>Engine: References confirm each effect
  Engine->>Portal: piece.filed for each piece, run working
  loop While a piece is ready to start and there is room
    Engine->>Byoc: Queue the implementer of a piece
    Byoc->>Runner: lease.offer, implementer, piece, session branch
    Runner-->>Byoc: lease.accept
    Runner->>Session: Clone, start a container with the loadout, create the session
    Session->>Runner: Commits on the session branch
    Runner->>Byoc: token.get for a push, with the branch and head SHA
    Byoc->>Engine: Reserve push_branch
    Byoc-->>Runner: Short-lived repository token
    Runner->>Platform: Push the session branch, never forced
    Runner->>Byoc: git.pushed
    Byoc->>Engine: Branch head matches, confirm push_branch
    Engine->>Platform: Open the draft PR of the piece, an effect
    Engine->>Portal: pr.opened
  end
  opt A session asks the owner
    Session->>Runner: ask_owner
    Runner->>Byoc: question.ask
    Byoc->>Engine: question.asked
    Engine->>Portal: Needs you for a question
    alt The owner answers within 10 minutes
      Owner->>Portal: Answer
      Portal->>Engine: answer
      Engine->>Byoc: Deliver the answer
      Byoc->>Runner: question.answer
      Runner->>Session: Tool result, fenced as data
    else No answer for 10 minutes
      Runner->>Byoc: session.state parked
      Note over Byoc: Its room goes to the next ready session
      Owner->>Portal: Answer
      Portal->>Engine: answer
      Engine->>Byoc: Ready again, at the time of the answer
      Byoc->>Runner: lease.offer, resume, next epoch
      Runner->>Session: New container, same checkout and Copilot home
      Byoc->>Runner: question.answer
    end
  end
  loop Each review round, up to the limit
    Runner->>Byoc: session.state parked, the turn ended with a pushed head
    Engine->>Byoc: Queue a reviewer at the head of the PR
    Byoc->>Runner: lease.offer, reviewer, round, head SHA
    Runner->>Session: Check out the head, create the reviewer session
    Session->>Runner: report_finding, then submit_review
    Runner->>Byoc: tool.call submit_review
    Byoc->>Engine: review.completed, the verdict bound to the head
    alt Changes requested
      Engine->>Platform: Findings comment, an effect
      Engine->>Byoc: Queue the fix, resuming the parked implementer
      Byoc->>Runner: lease.offer, resume, next epoch
      Session->>Runner: Fix commits
      Runner->>Platform: Push through token.get and git.pushed, as above
    else Approved
      Engine->>Engine: Piece ready
    end
  end
  Engine->>Portal: Run ready_for_review, or waiting_for_merge
  Owner->>Platform: Merge the PR of a piece
  Engine->>Platform: Read the PR, every 30 or 60 seconds
  Platform-->>Engine: Merged
  Engine->>Byoc: Retire the sessions of the piece, queue its dependents
  Note over Owner,Platform: Every PR merged or closed, then the run is completed
```

## Legend

| Look | Meaning |
|---|---|
| Solid arrow | A call, a link message or a write |
| Dashed arrow | A reply |
| `loop`, `opt`, `alt` boxes | Implementers as room allows; a question; review rounds and their verdicts |

## Notes

- Everything drawn is planned: `main` has no runner, leases or pieces. Parking depends on BYOC Proof 4; without it a session ends with its turn, and a fix or an answer starts a new session from the branch head.
- `Engine` to `Platform` arrows go through the connector. Every write is an effect in the ledger, reserved first, confirmed by the platform's reference and marked; filing effects are run-wide, the push, pull request and findings comment belong to their piece.
- Room: each `lease.offer` follows a scheduler pass. A ready session waits in one queue for the account, oldest first, until its runner has room and fewer than the account limit (3 by default) run; parked sessions take no room. Waits show as `session.queued` (ADR 0020, proposed).
- On Azure DevOps, filing creates child work items with dependency links, and each push gets a fresh Entra token ([ADR 0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md)). On GitHub, each piece is a sub-issue with `blocked_by` dependencies, and its draft PR says `Fixes` and the sub-issue's number.
- After the last round's fix the piece is ready without another review. A verdict on a head that has moved is discarded and the round restarts.
- Not drawn: the planner's revisions (the planner resumes like the answer path), steer, retries, a lost runner and moving the run, stop. They are in the [design](../../superpowers/specs/2026-11-29-byoc-runs-and-dispatch-design.md), [S11](s11-stop-and-recovery.md) and [M4](m4-runner-and-lease-states.md); tool calls are in [S9](s9-mcp-tool-call.md).
- Proposed names: the lease fields piece, round, session branch and `resume`, for the BYOC runner design.

## Sources

[ADR 0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md) · [BYOC runs and dispatch design](../../superpowers/specs/2026-11-29-byoc-runs-and-dispatch-design.md) · [BYOC runner design](../../superpowers/specs/2026-11-29-byoc-runner-design.md) · [Runtime contract](../../superpowers/specs/2026-11-29-runtime-contract-design.md) · [ADR 0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) · [ADR 0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) · [S7](s7-pair-a-runner.md) · [L3](l3-issue-to-prs-byoc.md)
