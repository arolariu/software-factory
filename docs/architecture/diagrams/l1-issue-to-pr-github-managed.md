# L1 · Issue to PR, GitHub-managed

**Question it answers:** who acts at each step of a GitHub-managed run, from the owner's start to the merge: the owner, the factory, GitHub or Copilot?

```mermaid
flowchart TB
  subgraph laneOwner["Owner"]
    direction LR
    o1["(1) Owner starts a run<br/>on an issue"]
    o6["(6) Owner approves the plan,<br/>asks for changes or rejects"]
    oWorkflow["Owner approves held runs<br/>on GitHub (Needs you)"]
    o16["(16) Owner or team<br/>merges on GitHub"]
  end

  subgraph laneFactory["Factory"]
    direction LR
    f2["(2) Probe, then assign the issue<br/>to Copilot with the plan prompt"]
    f5["(5) Link the PR by evidence, record<br/>the plan revision at its SHA"]
    f7["(7) Post the @copilot comment:<br/>implement, or revise"]
    fReject["Close the draft PR with a comment,<br/>unassign Copilot: rejected"]
    f10["(10) Approve held workflow runs<br/>as the owner"]
    f11["(11) Request Copilot code review<br/>of the head"]
    f13["(13) Post one @copilot fix pass<br/>with the review topics"]
    f15["(15) Run is ready_for_review"]
  end

  subgraph laneGitHub["GitHub"]
    direction LR
    g3["(3) Start an agent task<br/>for the issue"]
    g9["(9) Hold workflow runs<br/>on Copilot's pushes"]
  end

  subgraph laneCopilot["Copilot: cloud agent and code review"]
    direction LR
    c4["(4) Cloud agent commits the plan<br/>and opens a draft PR"]
    c8["(8) Cloud agent implements<br/>on the same PR"]
    c12["(12) Copilot code review<br/>comments on the head"]
    c14["(14) Cloud agent pushes fixes<br/>on the same PR"]
  end

  o1 --> f2 --> g3 --> c4 --> f5 --> o6
  o6 -->|"approve or request changes"| f7
  o6 -->|"reject"| fReject
  f7 -->|"revise, up to 3 revisions"| c4
  f7 -->|"implement"| c8
  c8 --> g9 --> f10
  f10 -->|"workflow files changed"| oWorkflow
  c8 -->|"turn ended"| f11 --> c12
  c12 -->|"findings"| f13 --> c14
  c12 -->|"no findings"| f15
  c14 -->|"a round left, up to 2"| f11
  c14 -->|"last round done"| f15
  f15 --> o16

  classDef person fill:#08427b,stroke:#052e56,color:#ffffff
  classDef planned fill:#1168bd,stroke:#0b4884,color:#ffffff,stroke-dasharray: 6 4
  classDef external fill:#6b6b6b,stroke:#4d4d4d,color:#ffffff
  class o1,o6,oWorkflow,o16 person
  class f2,f5,f7,fReject,f10,f11,f13,f15 planned
  class g3,g9,c4,c8,c12,c14 external
```

## Legend

| Look | Meaning |
|---|---|
| Lanes | Owner · Factory · GitHub (issues, pull requests, Actions, the agent tasks API) · Copilot (the cloud agent and Copilot code review) |
| Dark blue | A step by the owner; step 16 may be the team's |
| Blue, dashed border | A factory step; planned, as none of this flow is on `main` |
| Grey | A step by GitHub or Copilot, outside systems |
| Numbered step | The main path, in order; steps 9 and 10 run beside 11 to 14, and unnumbered boxes are side paths |

## Notes

- `ready_for_review` is a run state, provisional (ADR 0018). Needs you items are provisional too.
- Every factory step that writes to GitHub (2, 7, 10, 11, 13 and the reject path) is an effect in the ledger, reserved first and confirmed by GitHub's reference; every comment carries a hidden marker.
- Step 9 can follow any push by Copilot, plan commits included, and the run doesn't wait for checks. The factory never approves a held run when the pull request changes `.github/workflows/` or `copilot-setup-steps`, a deployment review, a moved head or an incomplete file list.
- A review round is steps 11 to 14. Without findings the fix pass is skipped. After the last round's fix pass the run is ready, and that fix isn't reviewed again.
- Not drawn: questions and steering (both `@copilot` comments, see [S5](s5-github-managed-run.md)), Stop, and the `needs_attention` paths (see [M2](m2-github-agent-task-states.md)).
- Step 16: where approving reviews are required, someone other than the owner must approve, because Copilot's pull request is attributed to the owner. The factory never marks the pull request ready or merges it.

## Sources

[ADR 0012](../../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) · [GitHub-managed runtime spec](../../superpowers/specs/2026-11-29-github-managed-runtime-design.md) · [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md) · [Runtime capability matrix](../runtime-capability-matrix.md)
