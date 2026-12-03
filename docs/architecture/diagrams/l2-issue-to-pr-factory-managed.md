# L2 · Issue to PR, factory-managed

**Question it answers:** who acts at each step of a factory-managed run, from the owner's start to the merge: the owner, the factory, the local session or the platform?

```mermaid
flowchart TB
  subgraph ownerLane["Owner"]
    direction LR
    o1["(1) Starts a factory-managed run<br/>in Configure run"]
    o8["(8) Answers a question<br/>or steers (optional)"]
    o15["(15) Reviews the draft PR,<br/>then merges or closes it"]
  end

  subgraph factoryLane["Factory"]
    direction LR
    f2["(2) Probes, and queues the run<br/>while the task-session slot is taken"]
    f3["(3) Takes the slot, clones the base<br/>branch at depth 1 over HTTPS"]
    f5["(5) Starts one local session<br/>with file tools only"]
    f10["(10) Releases the slot and<br/>reviews the diff mechanically"]
    fx["(10a) Refused: the run needs<br/>attention, nothing is pushed"]
    f11["(11) Commits as the owner and<br/>pushes the run branch"]
    f13["(13) Opens one draft PR<br/>through the connector"]
    f16["(16) Sees the merge or close,<br/>and completes the run"]
  end

  subgraph sessionLane["Local session"]
    direction LR
    s6["(6) Views, creates, edits and<br/>searches files in the tree"]
    s7["(7) Asks the owner<br/>a question (optional)"]
    s9["(9) Finishes its turn<br/>with a summary"]
  end

  subgraph platformLane["Platform: GitHub or Azure DevOps"]
    direction LR
    p4["(4) Serves the shallow clone"]
    p12["(12) Receives the branch"]
    p14["(14) Shows the draft PR,<br/>and CI runs on it"]
  end

  o1 --> f2 --> f3 --> p4 --> f5 --> s6
  s6 --> s7 --> o8
  o8 -->|"answer or steer"| s6
  s6 --> s9 --> f10
  f10 -->|"accepted"| f11 --> p12 --> f13 --> p14 --> o15 --> f16
  f10 -->|"refused"| fx

  classDef person fill:#08427b,stroke:#052e56,color:#ffffff
  classDef built fill:#1168bd,stroke:#0b4884,color:#ffffff
  classDef planned fill:#1168bd,stroke:#0b4884,color:#ffffff,stroke-dasharray: 6 4
  classDef external fill:#6b6b6b,stroke:#4d4d4d,color:#ffffff
  class o1,o8,o15 person
  class f2,f3,f5,f10,fx,f11,f13,f16,s6,s7,s9 planned
  class p4,p12,p14 external
```

## Legend

| Look | Meaning |
|---|---|
| Lane **Owner** | The owner's actions in the portal and on the platform |
| Lane **Factory** | The run engine, the factory-managed adapter and the connector |
| Lane **Local session** | The Copilot runtime on the factory host, working in the task workspace |
| Lane **Platform** | GitHub or Azure DevOps |
| Dark blue | A step the owner takes |
| Blue, dashed border | A step by the factory or the session: planned, not built on `main` |
| Grey | A step on the platform |
| Numbers in brackets | The order of steps; (10a) is the refusal branch |

## Notes

- Steps 7 and 8 happen only when the session asks or the owner steers. An unanswered question ends the session after 30 minutes, and the run needs attention with its workspace kept 24 hours.
- Step 10 checks for changes outside the tree, to a `.git` path, under `.github/workflows/`, to symlinks or LFS paths, and for no change at all ([ADR 0013](../../adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) rule 18).
- Steps 11 and 13 each go through the effect ledger (`push_branch`, `open_pull_request`); the commit is authored by the owner with a `Software-Factory-Run` trailer, and the pull request carries `Fixes` with the issue number on GitHub or a work-item link on Azure DevOps.
- Releasing the slot at step 10 lets the next queued run start during steps 11 to 14.
- There is no plan or review phase: the owner is the reviewer, and the platform's CI is the first test, because the session ran no build or test.
- Effect kinds and run states are provisional (ADR 0018).

## Sources

[ADR 0013](../../adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) · [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) · [Factory-managed runtime and work-item drafting design](../../superpowers/specs/2026-11-29-factory-managed-runtime-and-drafting-design.md) · [S6 · Factory-managed run](s6-factory-managed-run.md) · [Runtime capability matrix](../runtime-capability-matrix.md)
