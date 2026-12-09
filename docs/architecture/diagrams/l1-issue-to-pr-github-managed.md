# L1 · Issue to PR, GitHub-managed

**Question it answers:** who acts at each step of a GitHub-managed run, from the owner's start to the merge: the owner, the factory, GitHub or Copilot?

```mermaid
flowchart TB
  subgraph laneOwner["Owner"]
    direction LR
    o1["(1) Owner starts a run<br/>on an issue"]
    o6["(6) Owner approves the plan,<br/>asks for changes or rejects"]
    oWorkflow["Owner approves held runs<br/>on GitHub (Needs you)"]
    o18["(18) Owner explicitly<br/>merges the pull request"]
  end

  subgraph laneFactory["Factory"]
    direction LR
    f2["(2) Probe, then assign the issue<br/>to Copilot with the plan prompt"]
    f5["(5) Link the PR by evidence, record<br/>the plan revision at its SHA"]
    f7["(7) Post the @copilot comment:<br/>implement, or revise"]
    fReject["Close the draft PR with a comment,<br/>unassign Copilot: rejected"]
    f10["(10) Approve held workflow runs<br/>as the owner"]
    f11["(11) Request @copilot mention review<br/>of the head"]
    f12["(12) After an explicit clean verdict,<br/>request API fallback for that SHA"]
    f14["(14) Post one @copilot fix pass<br/>with findings and review topics"]
    fHidden["Internal hidden dangling-review pass<br/>one ledger-backed attempt per eligible review"]
    f16["(16) Optional bounded conflict<br/>resolution revalidates the PR"]
    f17["(17) Run is ready_for_review,<br/>with the PR still draft"]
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
    cReview["Cloud agent performs the mention review<br/>and commits only the verdict file"]
    c13["(13) Copilot code review<br/>comments on the head"]
    c15["(15) Cloud agent pushes fixes<br/>on the same PR"]
  end

  o1 --> f2 --> g3 --> c4 --> f5 --> o6
  o6 -->|"approve or request changes"| f7
  o6 -->|"reject"| fReject
  f7 -->|"revise, up to 3 revisions"| c4
  f7 -->|"implement"| c8
  c8 --> g9 --> f10
  f10 -->|"workflow files changed"| oWorkflow
  c8 -->|"turn ended"| f11 --> cReview
  cReview -->|"changes_requested and a fix round left"| f14 --> c15
  cReview -->|"changes_requested and no fix round left"| checks
  cReview -->|"approve, zero findings"| f12 --> c13
  c13 -->|"findings and a fix round left"| f14 --> c15
  c13 -->|"findings and no fix round left"| checks
  c13 -->|"clean or skipped after bounded wait"| checks["Existing checks"]
  checks -->|"passed, timed out, or no fix round left"| pieces{"All pieces ready?"}
  pieces -->|"no: next movable piece"| f7
  pieces -->|"yes"| fHidden --> f16
  checks -->|"failed and a fix round is left"| f14
  c15 -->|"new head returns to mention review"| f11
  f16 --> f17 --> o18

  classDef person fill:#08427b,stroke:#052e56,color:#ffffff
  classDef planned fill:#1168bd,stroke:#0b4884,color:#ffffff,stroke-dasharray: 6 4
  classDef external fill:#6b6b6b,stroke:#4d4d4d,color:#ffffff
  class o1,o6,oWorkflow,o18 person
  class f2,f5,f7,fReject,f10,f11,f12,f14,fHidden,f16,f17 planned
  class g3,g9,c4,c8,cReview,c13,c15 external
```

## Legend

| Look | Meaning |
|---|---|
| Lanes | Owner · Factory · GitHub (issues, pull requests, Actions, the agent tasks API) · Copilot (the cloud agent and Copilot code review) |
| Dark blue | A step by the owner |
| Blue, dashed border | A factory step; planned, as none of this flow is on `main` |
| Grey | A step by GitHub or Copilot, outside systems |
| Numbered step | The main path, in order; steps 9 and 10 run beside 11 to 16, and unnumbered boxes are side paths |

## Notes

- `ready_for_review` is a run state proposed in ADR 0018, and so are the Needs you kinds.
- Every factory step that writes to GitHub (2, 7, 10, 11, 12, 14, 16 and the reject path) is an effect in the ledger, reserved first and confirmed by GitHub's reference; every comment carries a hidden marker.
- Step 9 can follow any push by Copilot, plan commits included, and the run doesn't wait for checks. The factory never approves a held run when the pull request changes `.github/workflows/` or `copilot-setup-steps`, a deployment review, a moved head or an incomplete file list.
- A review round starts with step 11. Copilot performs that mention review and changes only its verdict file. Step 12 runs only after an explicit clean verdict and is idempotent per head SHA. Native review waits at most 30 minutes; a terminal skip warns and continues, while findings go through step 14 and return to step 11 on the new head. Both review sources share at most 2 fix rounds.
- After all pieces are ready, the hidden pass follows ordinary review and precedes conflict resolution. It records no-op or a single submitted/completed/failed recovery per eligible review and continues even on failure; it is not a new review round, station or owner action.
- Not drawn: questions and steering (both `@copilot` comments, see [S5](s5-github-managed-run.md)), Stop, and the `needs_attention` paths (see [M2](m2-github-agent-task-states.md)).
- Step 18: merge is owner-initiated through ADR 0026; the owner's merge action runs `mark_ready` first while the pull request is still draft. Where approving reviews are required, someone other than the owner must approve because Copilot's pull request is attributed to the owner; the factory never merges automatically.

## Sources

[ADR 0012](../../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) · [GitHub-managed runtime spec](../../superpowers/specs/2026-11-29-github-managed-runtime-design.md) · [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md) · [Runtime capability matrix](../runtime-capability-matrix.md)
