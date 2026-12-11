# S6 · Factory-managed run

**Question it answers:** how does the Factory-managed local Copilot SDK orchestrator run an issue end-to-end—through `planning`, `awaiting_approval`, sequential piece `working` (implement, visual evidence, local review, fix rounds), `resolving_conflicts`, `ready_for_review`, and owner merge—using zero GitHub cloud-agent APIs?

```mermaid
sequenceDiagram
  autonumber
  actor Owner
  participant Portal
  participant Engine as Factory (Engine · factory-managed)
  participant Sup as LocalSessionSupervisor (max 2 slots, 30m cap)
  participant SDK as Copilot SDK Local Session (file + shell, stripped env)
  participant Git as GitWorkspacePort (workspaces/run-id)
  participant Host as PullRequestHostPort and ArtifactStore (GitHub Phase 1)

  Owner->>Portal: Start factory-managed run (planner/implementer/reviewer/merger models)
  Portal->>Engine: POST /api/runs (workMode=factory_managed)
  Engine->>Engine: Probe push/PR/checks perms, Copilot account, git >= 2.38
  Engine-->>Portal: 202 run (state=planning)

  rect rgb(235, 244, 255)
    Note over Engine,Host: Phase 1 — Planning and Owner Approval (up to 3 revisions, 1 auto-fix)
    Engine->>Git: ensureWorkspace on factory/issue-N-runId (per-cmd in-mem auth, hooks off)
    Engine->>Sup: enqueue planner pass (planner model, fenced issue + docs)
    Sup->>SDK: createSession (customAgentsLocalOnly, empty mcpServers, permission guard)
    SDK->>Git: Explore repo and write docs/plans/issue-N/{plan.md, adr.md}
    SDK-->>Sup: Turn done -> getMetrics() -> captureCost(sdk) -> disconnect
    Sup-->>Engine: run_local_turns=completed, schedule immediate tick
    Engine->>Git: validateChanges + validatePlanDocuments (plan-v2) + commitAll (owner + trailer)
    Engine->>Git: push_branch (ledger effect, never force-pushed)
    Engine->>Host: create_pull (ledger effect, draft PR, Closes #N + run marker)
    Engine-->>Portal: state=awaiting_approval
    Owner->>Portal: Approve plan (or request changes -> new planner revision)
  end

  rect rgb(236, 250, 240)
    Note over Engine,Host: Phase 2 — Working (sequential pieces: implement, visual evidence, local review, up to 2 fix rounds)
    loop For each piece in dependency order
      Engine->>Git: ensureWorkspace synced to run.pull.headSha
      Engine->>Sup: enqueue implement_piece pass (implementer model)
      Sup->>SDK: Local session edits, runs builds/tests; stages screenshots if enabled
      SDK-->>Sup: Turn done -> record sdk cost checkpoint -> disconnect
      opt Visual evidence staged under .software-factory/visual-evidence/
        Engine->>Engine: Validate images with sharp + manifest schema
        Engine->>Host: Upload images to software-factory-artifacts-alias (ArtifactStore)
        Engine->>Git: Delete .software-factory/visual-evidence/ (never committed to PR branch)
        Engine->>Host: update_pull_body (ledger effect, neutralized Before and after section)
      end
      Engine->>Git: validateChanges (deny .git/, .github/workflows/, escapes, empty) + commitAll
      Engine->>Git: push_branch (ledger effect)
      Engine->>Sup: enqueue review_piece pass (reviewer model)
      Sup->>SDK: Local reviewer writes docs/plans/issue-N/reviews/piece-id-round-r.md only
      SDK-->>Sup: Turn done -> record sdk cost checkpoint -> disconnect
      Engine->>Git: Verify review-only diff + validateReviewDocument (verdict-v2) + commit + push_branch
      Engine->>Host: Read PR checks and statuses
      opt Actionable findings or failing checks (up to 2 fix rounds)
        Engine->>Sup: enqueue fix_piece pass (implementer model + findings/checks)
        Sup->>SDK: Fix issues, re-run tests
        SDK-->>Sup: Turn done -> commit + push_branch -> return to review_piece
      end
    end
  end

  rect rgb(255, 246, 232)
    Note over Engine,Host: Phase 3 — Conflict Resolution, Ready for Review and Owner Merge
    Engine->>Git: syncBaseAndTestMerge (git merge-tree --write-tree against origin/defaultBranch)
    opt Conflicts or base drift detected
      Engine->>Git: startConflictMerge (working-tree merge with conflict markers)
      Engine->>Sup: enqueue resolve_conflicts pass (merger model, up to 3 auto + guided retry)
      Sup->>SDK: Resolve conflict markers and run tests
      SDK-->>Sup: Turn done -> scanConflictMarkers + verify ancestry + commit + push_branch
    end
    Engine->>Host: Verify required checks green and visual evidence satisfied
    Engine-->>Portal: state=ready_for_review
    Owner->>Portal: Merge PR (or merge on GitHub)
    Engine->>Host: mark_ready + merge_pull (ledger effects, ADR 0026)
    Engine->>Git: cleanup (workspaces/run-id deleted immediately)
    Engine-->>Portal: state=completed
  end
```

## Legend

| Look | Meaning |
|---|---|
| Solid arrow | Call, tool action, or state update |
| Dashed arrow | Reply, metric capture, or portal status update |
| Shaded `rect` boxes | The three macro stages: Planning & Approval, Sequential Piece Working, and Conflicts & Merge |
| `loop` / `opt` boxes | Per-piece iteration, optional visual evidence upload, fix rounds, and conflict resolution |

## Notes

- Zero `@copilot` mentions, zero Copilot issue assignments, zero GitHub Agent Tasks API calls, and zero GitHub Copilot Code Review API calls are issued at any point ([ADR 0030](../../adr/0030-factory-managed-local-sdk-orchestrator.md)).
- `LocalSessionSupervisor` enforces a cap of 2 concurrent local SDK sessions per instance (at most 1 per run), runs turns asynchronously off the run-engine tick loop, streams category-only tool labels (`Edited files`, `Ran a command`, `Searched`, `Used a tool`) into `run_activity`, and enforces a 30-minute per-pass timeout.
- **Stop** aborts any active SDK session immediately (`supervisor.abortForRun`), marks `run_local_turns = aborted`, cleans `<data>/workspaces/<run-id>/` immediately, and transitions the run to `stopped`.
- **Restart recovery:** on startup, any `queued`/`running` `run_local_turns` row is marked `failed` (`LOCAL_SESSION_INTERRUPTED`) so the owner can retry; any already-`completed` turn with a committed `result_sha` resumes `push_branch`/`create_pull` through `run_effects` without re-running the LLM.
- Workspaces for `failed` or `needs_attention` runs are retained for 24 hours for diagnosis and then swept automatically.

## Sources

[ADR 0030](../../adr/0030-factory-managed-local-sdk-orchestrator.md) · [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) · [ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) · [ADR 0026](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md) · [Factory-managed runtime parity design](../../superpowers/specs/2026-12-10-factory-managed-runtime-parity-design.md) · [L2 · Issue to PR, factory-managed](l2-issue-to-pr-factory-managed.md)
