# S8 · BYOC run

**Question it answers:** how do leases, pinned loadouts, planner/implementer/reviewer/conflict passes, remote HTTPS MCP calls, `ask_owner` questions, and token rotation move a v1 single-PR BYOC run from launch to `ready_for_review`?

```mermaid
sequenceDiagram
  autonumber
  actor Owner
  participant Portal
  participant Engine as Run engine &amp; runs/runtimes/byoc
  participant Byoc as Runners &amp; MCP gateway<br/>slices/runners, slices/mcp-gateway
  participant Runner as Runner<br/>factory-runner
  participant Session as Session container<br/>copilot-cli 1.0.117
  participant Platform as GitHub API &amp; Git

  Owner->>Portal: Launch run (workMode: byoc, runnerId defaulted to default online runner)
  Portal->>Engine: POST /api/runs (workMode: byoc, runnerId)
  Engine->>Byoc: Check runner preconditions &amp; pin run loadouts (run_loadouts)
  Engine-->>Portal: 202, run planning
  Byoc->>Byoc: Scheduler checks runner room &amp; account_session_limit (default 3)
  Byoc->>Runner: lease.offer (planner_initial, epoch 1, allowedWritePrefixes: docs/plans/issue-&lt;N&gt;/)
  Runner-->>Byoc: { accepted: true }
  Runner->>Byoc: loadout.get + blob.get (SHA-256 verified) + token.get (copilot &amp; git clone)
  Runner->>Session: gitoxide clone, mount /workspace (rw) &amp; /loadout/plugin (ro), start copilot-sdk 2.0.4
  Session->>Runner: Writes docs/plans/issue-&lt;N&gt;/{adr,plan}.md (WriteScope enforced)
  Runner->>Byoc: session.events (158 Copilot SDK event types)
  Byoc->>Portal: Unified run_activity_events (runtime_source='byoc') -&gt; RunActivityTab
  Runner->>Byoc: token.get (repository push, branch, headSha)
  Byoc->>Engine: Reserve push_branch effect
  Byoc-->>Runner: Short-lived repository token
  Runner->>Platform: Isolated host push.git -&gt; factory/issue-&lt;N&gt;-&lt;runId8&gt; (never forced)
  Runner->>Byoc: git.pushed + usage.report + session.state (ended)
  Engine->>Platform: GitHub compare + contents API (verify scoped paths &amp; validatePlanDocuments)
  Engine->>Platform: Open/update single draft PR via run_effects (create_pull)
  Engine->>Portal: Run awaiting_approval
  Owner->>Portal: Approve plan
  Portal->>Engine: Plan approval -&gt; create run_pieces
  loop Sequential pieces in dependency order on the run branch
    Engine->>Byoc: Enqueue implement_piece lease
    Byoc->>Runner: lease.offer (implement_piece, headMustExist: true)
    Runner-->>Byoc: { accepted: true }
    Runner->>Session: Checkout branch, run implementer container with pinned /loadout/plugin &amp; MCP shim
    opt Agent calls remote HTTPS MCP tool
      Session->>Runner: &lt;server&gt;__&lt;tool&gt;
      Runner->>Byoc: tool.call -&gt; src/server/slices/mcp-gateway/ (schema-hash check, vault secrets)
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
    Engine->>Platform: Verify forbidden paths via GitHub compare API
    loop Up to 2 review rounds per piece
      Engine->>Byoc: Enqueue review_piece lease (allowedWritePrefixes: docs/plans/issue-&lt;N&gt;/)
      Byoc->>Runner: lease.offer (review_piece)
      Runner->>Session: Reviewer writes docs/plans/issue-&lt;N&gt;/reviews/piece-&lt;id&gt;-round-&lt;r&gt;.md
      Runner->>Platform: Push review doc via token.get + git.pushed
      Engine->>Platform: GitHub compare API + validateReviewDocument + readChecks
      alt Changes requested &amp; rounds remaining
        Engine->>Byoc: Enqueue fix_piece lease (implementer)
        Byoc->>Runner: lease.offer (fix_piece)
        Runner->>Platform: Push fix commits
      else Approved
        Engine->>Engine: Mark piece ready
      end
    end
  end
  opt PR has merge conflicts
    Engine->>Byoc: Enqueue resolve_conflicts lease
    Byoc->>Runner: lease.offer (resolve_conflicts)
    Runner->>Platform: Merge defaultBranch, resolve conflicts, push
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
