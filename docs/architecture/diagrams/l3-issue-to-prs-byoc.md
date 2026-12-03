# L3 · Issue to PRs, BYOC

**Question it answers:** who acts at each step of a BYOC run, from the owner's choice of runner to the merged pull requests, and where does the factory wait for room?

```mermaid
flowchart TB
  subgraph laneOwner["Owner"]
    direction LR
    o1["(1) Owner picks the runner<br/>in Configure run and starts"]
    o7["(7) Owner approves the plan,<br/>asks for changes or rejects"]
    oAnswer["Owner answers a question<br/>or steers (Needs you)"]
    oRecover["Owner retries on the runner<br/>or moves the run"]
    o20["(20) Owner merges each<br/>piece's PR on the platform"]
  end

  subgraph laneFactory["Factory"]
    direction LR
    f2["(2) Probe the runner,<br/>queue the planner"]
    room{"Room on the runner and<br/>under the account limit?"}
    wait["Wait in the account queue,<br/>oldest ready first"]
    f3["(3) Offer a lease<br/>at a new epoch"]
    f6["(6) Record the plan revision,<br/>Needs you: plan approval"]
    fReject["Run rejected,<br/>planner lease revoked"]
    f8["(8) File the pieces as<br/>run-wide effects"]
    f10["(10) Queue an implementer<br/>for each piece ready to start"]
    f13["(13) Check the lease, reserve<br/>the push, issue a short token"]
    f15["(15) Confirm the push, open<br/>the piece's draft PR"]
    f17["(17) Queue a reviewer<br/>at the PR head"]
    f19["(19) Post findings and queue a fix,<br/>or mark the piece ready"]
    f21["(21) See the merge, retire the<br/>piece's sessions, start dependents"]
    fLost["Runner offline past the<br/>lapse window: needs_recovery"]
  end

  subgraph laneRunner["Runner"]
    direction LR
    r4["(4) Accept the lease, clone,<br/>start a container with the loadout"]
    r12["(12) Ask token.get<br/>for the push"]
    r14["(14) Push the session branch<br/>with host git, never forced"]
    rPark["Park the session: container gone,<br/>checkout and Copilot home kept"]
  end

  subgraph laneSessions["Sessions, one container each"]
    direction LR
    s5["(5) Planner calls<br/>submit_plan"]
    s11["(11) Implementer commits<br/>on the session branch"]
    s18["(18) Reviewer calls<br/>submit_review at the head"]
    sAsk["A session calls ask_owner"]
  end

  subgraph lanePlatform["Platform: GitHub or Azure DevOps"]
    direction LR
    p9["(9) Sub-issues with blocked_by,<br/>or child work items with links"]
    p16["(16) One draft PR<br/>per piece"]
  end

  o1 --> f2 --> room
  room -->|"no room"| wait
  wait -->|"room frees"| room
  room -->|"room"| f3 --> r4
  r4 -->|"planner"| s5 --> f6 --> o7
  r4 -->|"implementer or fix"| s11
  r4 -->|"reviewer"| s18
  o7 -->|"changes"| room
  o7 -->|"reject"| fReject
  o7 -->|"approve"| f8 --> p9 --> f10 --> room
  s11 --> r12 --> f13 --> r14 --> f15 --> p16
  f15 -->|"turn ended, session parks"| rPark
  rPark --> f17 --> room
  s18 --> f19
  f19 -->|"findings, a round left"| room
  f19 -->|"ready"| o20 --> f21
  f21 -->|"dependents"| f10
  sAsk -->|"no answer in 10 minutes"| rPark
  sAsk --> oAnswer -->|"resume when there is room"| room
  fLost --> oRecover -->|"new sessions from the pushed heads"| room

  classDef person fill:#08427b,stroke:#052e56,color:#ffffff
  classDef planned fill:#1168bd,stroke:#0b4884,color:#ffffff,stroke-dasharray: 6 4
  classDef external fill:#6b6b6b,stroke:#4d4d4d,color:#ffffff
  class o1,o7,oAnswer,oRecover,o20 person
  class f2,room,wait,f3,f6,fReject,f8,f10,f13,f15,f17,f19,f21,fLost,r4,r12,r14,rPark planned
  class s5,s11,s18,sAsk,p9,p16 external
```

## Legend

| Look | Meaning |
|---|---|
| Lanes | Owner · Factory (run engine, BYOC module, connector) · Runner (`factory-runner` on the owner's computer) · Sessions (planner, implementers, reviewers, each in its own session container) · Platform (GitHub or Azure DevOps) |
| Dark blue | A step by the owner |
| Blue, dashed border | A factory or runner step; planned, as none of this flow is on `main` |
| Grey | A step by a Copilot session or by the platform |
| Diamond | Where the factory waits for room: every planner, implementer, reviewer, fix and resumed session passes it |
| Numbered step | The main path, in order; unnumbered boxes are side paths |

## Notes

- **Room** is the run's runner's capacity (what it reports, or the owner's lower limit) and the account limit, 3 running sessions by default across all runners. Parked sessions take no room. The queue is one for the account, oldest ready first; a full runner never holds back sessions bound for another ([design](../../superpowers/specs/2026-11-29-byoc-runs-and-dispatch-design.md)).
- Every factory step that writes to the platform is an effect in the ledger, reserved first and confirmed by the platform's reference: filing (8), the push (13 to 15), the pull request (15) and the findings comment (19). Filing effects are run-wide; the others belong to their piece.
- Step 9 on GitHub: one sub-issue per piece, with `blocked_by` dependencies and a plan comment. On Azure DevOps: one child work item per piece, of the connection's piece type, with dependency links ([ADR 0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md)). A piece with an unmerged prerequisite is `blocked`, and a run with nothing else to do is `waiting_for_merge` until step 20.
- Step 19 binds the verdict to the reviewed head. After the last round's fix the piece is ready without another review, and the factory never marks the PR ready or merges it.
- The owner acts at 1, 7 and 20, and on the side paths: answers, steers, retries, moves and Stop (not drawn). A lost runner never fails over by itself: the factory waits for it for the lapse window (30 minutes by default), then the run goes to `needs_recovery` with `RUNNER_LOST`.
- Not drawn: the planner's question path (it parks like any session), retries of a piece or a review, stop and the factory's restart ([S11](s11-stop-and-recovery.md)). [S8](s8-byoc-run.md) has the messages; [M4](m4-runner-and-lease-states.md) the lease states.

## Sources

[ADR 0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md) · [BYOC runs and dispatch design](../../superpowers/specs/2026-11-29-byoc-runs-and-dispatch-design.md) · [BYOC runner design](../../superpowers/specs/2026-11-29-byoc-runner-design.md) · [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md) · [Runtime capability matrix](../runtime-capability-matrix.md)
