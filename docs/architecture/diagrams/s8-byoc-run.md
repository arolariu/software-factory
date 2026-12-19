# S8 · BYOC run

**Question it answers:** how do leases, pinned loadouts, planner/implementer/reviewer/conflict passes, remote HTTPS MCP calls, `ask_owner` questions, and token rotation move a v1 single-PR BYOC run from launch to `ready_for_review`?

```mermaid
sequenceDiagram
  autonumber
  actor Owner
  participant Portal
  participant Engine as Run engine and runs/runtimes/byoc
  participant Byoc as Runners and MCP gateway<br/>slices/runners, slices/mcp-gateway
  participant Runner as Runner<br/>factory-runner
  participant Session as Session container<br/>copilot-cli 1.0.117
  participant Platform as GitHub API and Git

  Owner->>Portal: Launch run (workMode: byoc, runnerId defaulted to default online runner)
  Portal->>Engine: POST /api/runs (workMode: byoc, runnerId)
  Engine->>Byoc: Check runner preconditions and pin run loadouts (run_loadouts)
  Engine-->>Portal: 202, run planning
  Engine->>Platform: Read the default branch SHA for the initial planner
  Engine->>Engine: Retain the initial planning base across leases
  Engine->>Engine: Bind the role pin and scope before measuring pass Markdown
  Byoc->>Byoc: Scheduler checks runner room and account_session_limit (default 3)
  Byoc->>Runner: lease.offer (planner_initial, epoch 1, allowedWritePrefixes: docs/plans/issue-N/)
  Runner-->>Byoc: { accepted: true }
  Runner->>Byoc: loadout.get + blob.get (SHA-256 verified) + token.get (copilot and git clone)
  Runner->>Session: gitoxide clone, mount /workspace (rw) and /loadout/plugin (ro), start copilot-sdk 2.0.4
  Session->>Runner: Writes docs/plans/issue-N/{adr,plan}.md (WriteScope enforced)
  Runner->>Byoc: session.events (158 Copilot SDK event types)
  Byoc->>Portal: Unified run_activity_events (runtime_source='byoc') to RunActivityTab
  Runner->>Byoc: token.get (repository push, branch, headSha)
  Byoc->>Engine: Reserve push_branch effect
  Byoc-->>Runner: Short-lived repository token
  Runner->>Platform: Isolated host push.git to factory/issue-N-runId8 (never forced)
  Runner->>Byoc: git.pushed + usage.report + session.state (ended)
  Engine->>Platform: Verify the run branch from the original base, both exact paths and both documents
  Note over Engine,Platform: Check the branch before retry even when the planner failed or reported no push
  Note over Engine,Platform: A scope hold retains the branch and base even before a PR exists
  Engine->>Platform: Open/update single draft PR via run_effects (create_pull)
  Engine->>Platform: Verify complete file listing and stable head
  Engine->>Portal: Run awaiting_approval
  Owner->>Portal: Approve plan
  Portal->>Engine: Approve the named plan revision
  Engine->>Platform: Revalidate the head, documents and full planning diff before creating pieces
  loop Sequential pieces in dependency order on the run branch
    Engine->>Byoc: Enqueue implement_piece lease
    Byoc->>Runner: lease.offer (implement_piece, headMustExist: true)
    Runner-->>Byoc: { accepted: true }
    Runner->>Session: Checkout branch, run implementer container with pinned /loadout/plugin and MCP shim
    opt Agent calls remote HTTPS MCP tool
      Session->>Runner: server__tool
      Runner->>Byoc: tool.call to src/server/slices/mcp-gateway/ (schema-hash check, vault secrets)
      Byoc-->>Runner: Tool result (metadata logged to byoc_tool_audit)
      Runner-->>Session: Tool result
    end
    opt Agent asks the owner
      Session->>Runner: ask_owner (up to 64 choices)
      Runner->>Byoc: question.ask
      Byoc->>Portal: Open question card in RunDetailPage
      alt Owner answers within 10 minutes
        Owner->>Portal: POST /api/runs/:id/questions/:questionId/answer
        Portal->>Byoc: answerQuestion
        Byoc->>Runner: question.answer
        Runner-->>Session: Fenced answer tool result
      else No answer for 10 minutes
        Runner->>Byoc: session.state (ended / timed out)
      end
    end
    Runner->>Platform: Push implementer commits via token.get + git.pushed
    Engine->>Platform: Verify protected paths and turn-start diff via GitHub compare API
    loop Review with up to 2 automatic fixes per piece
      Engine->>Byoc: Enqueue review_piece lease (allowedWritePrefixes: docs/plans/issue-N/)
      Byoc->>Runner: lease.offer (review_piece)
      Runner->>Session: Reviewer inspects files without shell and writes docs/plans/issue-N/reviews/piece-id-round-r.md
      Runner->>Platform: Push review doc via token.get + git.pushed
      Engine->>Platform: Verify only the assigned file changed and validate the verdict for the code head
      Engine->>Platform: Observe complete checks on the published review head and verify that head again
      Note over Engine,Platform: Evidence refresh rechecks the review-only diff and the published verdict
      opt Unresolved with no further automatic fix or only proven unrelated failures
        Engine->>Engine: Hold the reviewed piece and record the evidence identity
        Note over Engine,Platform: A piece command rechecks the head and evidence without offering a lease
        opt Owner requests another fix
          Engine->>Platform: Verify evidence and head again before dispatch
          Engine->>Engine: Claim decision with implementer session
          Engine->>Byoc: Enqueue one fix_piece with the original implementer pin
        end
      end
      alt Actionable findings or failures and budget remaining
        Engine->>Byoc: Enqueue fix_piece lease without proven unrelated failures
        Byoc->>Runner: lease.offer (fix_piece)
        Runner->>Platform: Push fix commits only if changed
      else Waiting for checks or approval
        Engine->>Engine: Keep the posted review without a decision
      else Clear
        Engine->>Engine: Mark piece ready
      end
      opt Fix completion reports the original head and no owner question remains open
        Engine->>Platform: Verify unchanged head and complete empty comparison
        Engine->>Byoc: Request one fresh review without a push
        Note over Engine,Portal: Any remaining blockers need a fresh decision
      end
    end
  end
  Engine->>Platform: Verify the final PR target and reviewed head
  opt PR has merge conflicts
    Engine->>Engine: Check the implementer pin against the prepared-merge procedure
    break Incompatible legacy merger skill
      Engine-->>Portal: Pinned loadout unavailable, stop and start a new run
    end
    Engine->>Platform: Check ancestry of bound base and head
    break Base already integrated or ancestry unavailable
      Engine-->>Portal: Hold without offering a lease
    end
    Engine->>Byoc: Enqueue resolve_conflicts with approved intent and implementer pin
    Byoc->>Runner: lease.offer (resolve_conflicts)
    Runner->>Runner: Prepare merge before container start
    Runner->>Session: Resolve the prepared merge and verify
    opt Incompatible intentions
      Session->>Runner: Ask for the smallest owner choice via ask_owner or native ask_user
      Runner->>Byoc: question.ask
    end
    Runner->>Platform: Commit in container and push after validation
    break Unanswered question at lease end
      Byoc->>Engine: Report failure even if the runner reported a commit
      Engine-->>Portal: Hold for an owner retry or a verified correction
      Note over Portal,Engine: Recheck cannot accept the questioned head or request another lease
    end
    Engine->>Platform: Verify both ancestors, protected paths on both branches, markers and checks
  end
  Byoc->>Platform: Rotate runner Copilot token when idle or stopped
  Engine->>Portal: Run ready_for_review (owner explicitly merges in portal or on GitHub)
```

## Notes

- **Live v1 single-PR runtime parity (2026-12-13 amendment to ADR 0019):** Implemented in `src/server/slices/runs/runtimes/byoc/`, `src/server/slices/runners/`, `src/server/slices/mcp-gateway/`, and `src-byoc/runner/`. All passes for a run share one branch (`factory/issue-<N>-<8-char-runId>`) and one draft PR, while multiple runs on different issues execute in parallel across runner capacity up to `account_session_limit` (default `3`). Zero repository code or local `git` runs on the Factory host.
- **Deferred multi-PR swarm &amp; parking:** Sub-issue filing with `blocked_by`, parallel per-piece draft PRs, `waiting_for_merge`, Azure DevOps connectors, visual evidence screenshots, BYOC scheduled jobs, and cross-container session parking (`parkedSessions: 0`) remain deferred; the `sessions.v1` / `mcp.shim.v1` wire contract supports them without redesign.
- **Recovery &amp; stop:** Transient QUIC drops readopt live sessions on `hello.heldSessions` with bumped epochs and replay unacknowledged `outbox.jsonl` events and undelivered `question.answer` replies. Copilot grants refresh single-flight when under 70 minutes remain (`token.rotated`). Stopping a run sends `lease.revoke` and rotates the runner's Copilot token.
- MCP tool calls are detailed in [S9](s9-mcp-tool-call.md); runner and lease states are in [M4](m4-runner-and-lease-states.md).

## Sources

[ADR 0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md) · [BYOC runner and Software Factory runtime integration](../../superpowers/specs/2026-12-13-byoc-runtime-integration-design.md) · [BYOC runs and dispatch design](../../superpowers/specs/2026-11-29-byoc-runs-and-dispatch-design.md) · [BYOC runner design](../../superpowers/specs/2026-11-29-byoc-runner-design.md) · [ADR 0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) · [ADR 0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) · [S7](s7-pair-a-runner.md) · [S9](s9-mcp-tool-call.md)
