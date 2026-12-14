# S8 · BYOC run

**Question it answers:** how do leases, pinned loadouts, planner/implementer/reviewer/conflict passes, `ask_owner` questions, and token rotation move a v1 single-PR BYOC run from Run launch to `ready_for_review`?

```mermaid
sequenceDiagram
  autonumber
  actor Owner
  participant Portal
  participant Engine as Run engine &amp; runs/byoc
  participant Byoc as BYOC module<br/>leases, scheduler, token broker, MCP gw
  participant Runner as Runner<br/>factory-runner
  participant Session as Session container<br/>copilot-cli 1.0.117
  participant Platform as GitHub API &amp; Git

  Owner->>Portal: Launch run (workMode: byoc, runnerId defaulted to default online runner)
  Portal->>Engine: POST /api/runs (runtime byoc, runnerId)
  Engine->>Byoc: Check runner preconditions &amp; pin run loadouts (run_loadouts)
  Engine-->>Portal: 202, run planning
  Byoc->>Byoc: Scheduler checks runner room &amp; account_session_limit (default 3)
  Byoc->>Runner: lease.offer (planner_initial, epoch 1, allowedWritePrefixes: docs/plans/issue-&lt;N&gt;/)
  Runner-->>Byoc: { accepted: true }
  Runner->>Byoc: loadout.get + blob.get (SHA-256 verified) + token.get (copilot &amp; git clone)
  Runner->>Session: Clone base branch, mount /workspace (rw) &amp; /loadout (ro), start SDK session
  Session->>Runner: Writes docs/plans/issue-&lt;N&gt;/{adr,plan}.md (WriteScope enforced)
  Runner->>Byoc: session.events (redacted &lt;=4 KiB console excerpts)
  Byoc->>Portal: Live SessionConsole stream (run_local_session_events)
  Runner->>Byoc: token.get (repository push, branch, headSha)
  Byoc->>Engine: Reserve push_branch effect
  Byoc-->>Runner: Short-lived repository token
  Runner->>Platform: Host git push factory/issue-&lt;N&gt;-&lt;runId8&gt; (never forced)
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
    Runner->>Session: Checkout branch, run implementer container with pinned skills/plugins/MCP shim
    opt Agent asks the owner
      Session->>Runner: ask_owner
      Runner->>Byoc: question.ask
      Byoc->>Portal: Open question card in RunDetailPage
      alt Owner answers within 10 minutes
        Owner->>Portal: POST /api/runs/:id/questions/:qid/answer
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

## Legend

| Look | Meaning |
|---|---|
| Solid arrow | JSON-RPC message over iroh QUIC, HTTP API call, or GitHub API/Git operation |
| Dashed arrow | Reply or tool result |
| `loop`, `opt`, `alt` boxes | Sequential piece passes, `ask_owner` interaction, review rounds, and conflict resolution |

## Notes

- **v1 single-PR runtime parity (2026-12-13 proposed amendment to ADR 0019):** Implemented in `src/server/runs/byoc/`, `src/server/byoc/`, and `src-byoc/runner/`. All passes for a run share one branch (`factory/issue-<N>-<8-char-runId>`) and one draft PR, while multiple runs on different issues execute in parallel across runner capacity up to `account_session_limit` (default `3`). Zero repository code or `git` runs on the Factory host: all path and plan/review validations read pushed commits via the GitHub API.
- **Deferred multi-PR swarm & parking:** Sub-issue filing with `blocked_by`, parallel per-piece draft PRs, `waiting_for_merge`, Azure DevOps connectors, and cross-container session parking (ADR 0019) remain deferred to a follow-up slice; the `sessions.v1` / `mcp.shim.v1` lease/epoch wire protocol already supports them without redesign.
- **Recovery & stop:** Transient QUIC drops readopt live sessions on `hello.heldSessions` with bumped epochs and replay unacknowledged `outbox.jsonl` events + undelivered `question.answer` replies. Stopping a run invokes `lease.revoke` and rotates the runner's Copilot token.
- MCP tool calls during any pass are drawn in [S9](s9-mcp-tool-call.md); runner/lease state transitions are in [M4](m4-runner-and-lease-states.md).

## Sources

[ADR 0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md) (including 2026-12-13 v1 amendment) · [BYOC runner and Software Factory runtime integration](../../superpowers/specs/2026-12-13-byoc-runtime-integration-design.md) · [BYOC runs and dispatch design](../../superpowers/specs/2026-11-29-byoc-runs-and-dispatch-design.md) · [BYOC runner design](../../superpowers/specs/2026-11-29-byoc-runner-design.md) · [ADR 0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) · [ADR 0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) · [S7](s7-pair-a-runner.md) · [S9](s9-mcp-tool-call.md)
