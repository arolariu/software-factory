# L2 · Issue to PR, factory-managed

**Question it answers:** who acts at each phase of a factory-managed run, from the owner's start through planning, approval, piece implementation, local review/fix, visual evidence, conflict resolution, and owner merge: the owner, the factory, local Copilot SDK sessions, or the Git host?

```mermaid
flowchart TB
  subgraph ownerLane["Owner"]
    direction LR
    o1["(1) Starts a factory-managed run<br/>with planner/implementer/reviewer/merger models"]
    o6["(6) Reviews plan.md & adr.md:<br/>approves, requests changes (<=3), or rejects"]
    o15["(15) Reviews draft PR & checks;<br/>merges in portal or on GitHub"]
  end

  subgraph factoryLane["Factory (engine · LocalSessionSupervisor · GitWorkspacePort · PullRequestHostPort)"]
    direction LR
    f2["(2) Probes push/PR/checks permissions,<br/>Copilot account & git >= 2.38"]
    f3["(3) Clones into &lt;data&gt;/workspaces/&lt;run-id&gt;/<br/>on factory/issue-N-runId (hooks off)"]
    f5["(5) Validates plan-v2 (<=1 auto-fix), commits,<br/>pushes (push_branch), opens draft PR (create_pull)"]
    f7["(7) Creates run_pieces and advances<br/>sequentially in dependency order"]
    f9["(9) Validates diff (blocks .git/ &amp; workflows),<br/>commits &amp; pushes (push_branch)"]
    f10["(10) Visual evidence (if enabled): validates via sharp,<br/>uploads to software-factory-artifacts-&lt;alias&gt;,<br/>deletes staging dir, patches PR body (update_pull_body)"]
    f12["(12) Validates verdict-v2 &amp; CI checks;<br/>dispatches up to 2 fix rounds per piece"]
    f14["(14) Detects base drift via git merge-tree;<br/>validates conflict markers &amp; required checks,<br/>commits &amp; pushes -> ready_for_review"]
    f16["(16) Marks ready &amp; merges on owner action<br/>(mark_ready + merge_pull); cleans workspace"]
  end

  subgraph sessionLane["Local Copilot SDK Sessions (file + workspace shell tools, stripped env, max 2/instance)"]
    direction LR
    s4["(4) Planner pass:<br/>writes docs/plans/issue-N/{plan.md, adr.md}"]
    s8["(8) Implementer pass:<br/>edits, builds, tests; stages visual evidence<br/>in .software-factory/visual-evidence/"]
    s11["(11) Reviewer pass (distinct model):<br/>writes reviews/piece-id-round-r.md only"]
    s13["(13) Conflict resolver pass (merger model):<br/>resolves working-tree merge markers (<=3 auto + guided retry)"]
  end

  subgraph platformLane["Git Host (GitHub Phase 1; ADO / GitLab / Local Git follow)"]
    direction LR
    p1["(P1) Git remote: run branch<br/>+ software-factory-artifacts-&lt;alias&gt;"]
    p2["(P2) Draft PR, CI checks &amp; merge<br/>(zero @copilot, zero Agent Tasks, zero Copilot Review API)"]
  end

  o1 --> f2 --> f3 --> s4 --> f5 --> o6
  o6 -->|"request changes"| s4
  o6 -->|"approve"| f7 --> s8 --> f10 --> f9 --> s11 --> f12
  f12 -->|"findings / failed checks (<=2 rounds)"| s8
  f12 -->|"next piece"| f7
  f12 -->|"all pieces passed"| f14
  f14 -->|"conflicts detected"| s13 --> f14
  f14 -->|"clean + checks green"| o15 --> f16

  f5 -.->|"push_branch · create_pull"| p2
  f9 -.->|"push_branch"| p1
  f10 -.->|"ArtifactStore upload"| p1
  f10 -.->|"update_pull_body"| p2
  f14 -.->|"push_branch · check reads"| p2
  f16 -.->|"mark_ready · merge_pull"| p2

  classDef person fill:#08427b,stroke:#052e56,color:#ffffff
  classDef built fill:#1168bd,stroke:#0b4884,color:#ffffff
  classDef external fill:#6b6b6b,stroke:#4d4d4d,color:#ffffff
  class o1,o6,o15 person
  class f2,f3,f5,f7,f9,f10,f12,f14,f16,s4,s8,s11,s13 built
  class p1,p2 external
```

## Legend

| Look | Meaning |
|---|---|
| Lane **Owner** | Owner actions in the portal or on the Git host |
| Lane **Factory** | Run engine, `LocalSessionSupervisor`, `GitWorkspacePort`, `PullRequestHostPort`, and `ArtifactStore` |
| Lane **Local Copilot SDK Sessions** | In-process `@github/copilot-sdk` local sessions running in `<data>/workspaces/<run-id>/` with file + workspace shell tools |
| Lane **Git Host** | GitHub in Phase 1 (behind platform-neutral ports for future local Git, Azure DevOps, and GitLab adapters) |
| Dark blue | Owner step |
| Blue | Built factory or local SDK step |
| Grey | External Git host step |
| Dashed arrow | Idempotent ledger write (`push_branch`, `create_pull`, `update_pull_body`, `mark_ready`, `merge_pull`) or artifact upload |

## Notes

- Zero GitHub cloud-agent API calls occur anywhere in this flow: no `@copilot` mentions, no Copilot issue assignments, no Agent Tasks API, and no GitHub Copilot Code Review API ([ADR 0030](../../adr/0030-factory-managed-local-sdk-orchestrator.md)).
- `LocalSessionSupervisor` runs up to 2 concurrent local SDK sessions per instance (at most 1 per run), queueing additional turns FIFO without blocking the engine tick loop; each pass times out after 30 minutes (`1_800_000` ms).
- Before every commit, `GitWorkspacePort.validateChanges` refuses `.git/**`, `.github/workflows/**`, symlink/workspace escapes, and empty diffs; reviewer passes that modify non-review code files are also rejected.
- Visual evidence is staged in `.software-factory/visual-evidence/`, validated with `sharp`, uploaded to `software-factory-artifacts-<owner-alias>`, deleted before committing so binary images never enter the PR branch, and patched into `pull.body` via `update_pull_body`.
- Workspaces are deleted immediately on terminal states (`completed`, `rejected`, `stopped`) and retained 24 hours on `failed` or `needs_attention` for diagnosis.

## Sources

[ADR 0030](../../adr/0030-factory-managed-local-sdk-orchestrator.md) · [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) · [ADR 0026](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md) · [Factory-managed runtime parity design](../../superpowers/specs/2026-12-10-factory-managed-runtime-parity-design.md) · [S6 · Factory-managed run](s6-factory-managed-run.md) · [Runtime capability matrix](../runtime-capability-matrix.md)
