# S8 · BYOC run

Who pushes the branch, checks the plan and opens the pull request for a BYOC run?

```mermaid
sequenceDiagram
  autonumber
  actor Owner
  participant Portal
  participant Engine as Run engine
  participant Byoc as Runner services
  participant Runner as factory-runner
  participant Session as Session container
  participant Platform as GitHub

  Owner->>Portal: Choose BYOC and an eligible runner
  Portal->>Engine: POST /api/connections/:id/runs (workMode: byoc, runnerId)
  Engine->>Byoc: Check eligibility, bind runner and pin role loadouts
  Engine-->>Portal: 202, run planning
  Byoc->>Byoc: Check runner and account capacity
  Byoc->>Runner: lease.offer (planner_initial, epoch 1)
  Runner-->>Byoc: Accept lease
  Runner->>Byoc: Fetch pinned loadout and request Copilot and clone tokens
  Runner->>Session: Mount checkout at /workspace (rw) and /loadout (ro), start SDK
  Session->>Runner: Write plan.md and adr.md in the issue plan directory
  Runner->>Byoc: session.events (bounded, non-delta events)
  Byoc->>Portal: Stream committed activity
  Runner->>Byoc: token.get (repository push, branch, headSha)
  Byoc->>Engine: Reserve push_branch effect
  Byoc-->>Runner: Repository access token
  Runner->>Platform: Push the run branch from isolated push.git
  Runner->>Byoc: git.pushed + usage.report + session.state (ended)
  Engine->>Platform: Read changed paths and plan files at the pushed SHA
  Engine->>Platform: Open one draft PR after validation
  Engine->>Portal: Run awaiting_approval
  Owner->>Portal: Approve plan
  Portal->>Engine: Approve this revision and create pieces
  loop Sequential pieces in dependency order on the run branch
    Engine->>Byoc: Enqueue implement_piece lease
    Byoc->>Runner: lease.offer (implement_piece, headMustExist: true)
    Runner-->>Byoc: Accept lease
    Runner->>Session: Checkout branch, run implementer container with pinned loadout and MCP shim
    opt Agent calls remote HTTPS MCP tool
      Session->>Runner: Invoke pinned tool
      Runner->>Byoc: tool.call via the factory MCP gateway
      Byoc-->>Runner: Tool result (metadata logged to byoc_tool_audit)
      Runner-->>Session: Tool result
    end
    opt Agent asks the owner
      Session->>Runner: ask_owner (up to 64 choices)
      Runner->>Byoc: question.ask
      Byoc->>Portal: Open question card in RunDetailPage
      alt Owner answers within 10 minutes
        Owner->>Portal: Choose or type an answer
        Portal->>Engine: POST /api/runs/:id/questions/:questionId/answer
        Engine->>Byoc: answerQuestion
        Byoc->>Runner: question.answer
        Runner-->>Session: Fenced answer tool result
      else No answer for 10 minutes
        Runner-->>Session: Tool error (answer timed out)
      end
    end
    Runner->>Platform: Push implementation
    Engine->>Platform: Check changed paths
    loop Review with up to 2 fix rounds per piece
      Engine->>Byoc: Enqueue review_piece lease
      Byoc->>Runner: lease.offer (review_piece)
      Runner->>Session: Write a review for the piece and round
      Runner->>Platform: Push review document
      Engine->>Platform: Read changed paths, verdict and checks
      alt Changes requested and rounds remaining
        Engine->>Byoc: Enqueue fix_piece lease (implementer)
        Byoc->>Runner: lease.offer (fix_piece)
        Runner->>Platform: Push fix commits
      else Approved
        Engine->>Engine: Mark piece ready
      end
    end
  end
  opt PR has merge conflicts
    Engine->>Byoc: Enqueue resolve_conflicts with implementer loadout
    Byoc->>Runner: lease.offer (resolve_conflicts)
    Runner->>Platform: Merge defaultBranch, resolve conflicts, push
  end
  Byoc->>Platform: Rotate runner Copilot token when idle or stopped
  Engine->>Portal: Run ready_for_review (owner explicitly merges in portal or on GitHub)
```

The [BYOC phases](../../../src/server/slices/runs/runtimes/byoc/) use one branch
(`factory/issue-<N>-<first 8 characters of run ID>`). Each pass gets a new
[lease](m4-runner-and-lease-states.md); different issues can progress in parallel.
The diagram shows a successful run. A timeout waiting for an answer is a tool
error, not evidence that the run stopped.

[ADR 0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md) ·
[Pairing](s7-pair-a-runner.md) · [Pinned loadouts](l5-plugin-install-to-session.md) ·
[MCP calls](s9-mcp-tool-call.md) · [Stop and recovery](s11-stop-and-recovery.md)
