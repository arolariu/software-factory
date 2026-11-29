# L4 · Draft to published work item

**Question it answers:** who acts at each step of drafting and publishing a work item: the owner, the factory, the drafting session or the platform?

```mermaid
flowchart TB
  subgraph ownerLane["Owner"]
    direction LR
    o1["(1) Opens New work item: a goal,<br/>related work items, a template"]
    o5["(5) Reads the draft, then sends<br/>a message or edits by hand"]
    o7["(7) Clicks Create<br/>on the version shown"]
    od["Discards the draft<br/>(optional)"]
  end

  subgraph factoryLane["Factory"]
    direction LR
    f2["(2) Creates an open draft and<br/>builds the prompt from the snapshot"]
    f4["(4) Validates, with one correction turn,<br/>neutralizes and stores a version"]
    f6["(6) Stores the owner's edit<br/>as a new version"]
    f8["(8) Reserves create_work_item,<br/>the draft is publishing"]
    f10["(10) Confirms with the id and URL:<br/>published, then queues a sync"]
    fr["(9a) Refused: back to open,<br/>with the reason"]
    fu["(9b) Outcome unknown: reconciles<br/>by the marker, never twice"]
    fd["The draft is discarded"]
  end

  subgraph sessionLane["Drafting session"]
    direction LR
    s3["(3) Offline, with no tools: replies<br/>and proposes a draft"]
  end

  subgraph platformLane["Platform: GitHub or Azure DevOps"]
    direction LR
    p9["(9) Creates the work item, with<br/>a hidden marker, via the connector"]
    p11["(11) The work item is live,<br/>and the team sees it"]
  end

  o1 --> f2 --> s3 --> f4 --> o5
  o5 -->|"message"| s3
  o5 -->|"edit"| f6 --> o5
  o5 --> o7 --> f8 --> p9 --> f10 --> p11
  p9 -->|"refused"| fr --> o5
  p9 -->|"no answer or restart"| fu
  fu -->|"marker found"| f10
  fu -->|"proven absent"| p9
  o5 -->|"discard"| od --> fd

  classDef person fill:#08427b,stroke:#052e56,color:#ffffff
  classDef built fill:#1168bd,stroke:#0b4884,color:#ffffff
  classDef planned fill:#1168bd,stroke:#0b4884,color:#ffffff,stroke-dasharray: 6 4
  classDef external fill:#6b6b6b,stroke:#4d4d4d,color:#ffffff
  class o1,o5,o7,od person
  class f2,f4,f6,f8,f10,fr,fu,fd,s3 planned
  class p9,p11 external
```

## Legend

| Look | Meaning |
|---|---|
| Lane **Owner** | The owner's actions in the Workbench and the draft editor |
| Lane **Factory** | The drafts module, the effect ledger and the connector |
| Lane **Drafting session** | An offline local session on factory-managed: no tools, no customizations, no repository access |
| Lane **Platform** | GitHub or Azure DevOps |
| Dark blue | A step the owner takes |
| Blue, dashed border | A step by the factory or the session: planned, not built on `main` |
| Grey | A step on the platform |
| Numbers in brackets | The order of steps; (9a) and (9b) are the refusal and the unknown outcome |

## Notes

- Steps 3 to 6 repeat as often as the owner likes. Each accepted proposal and each save is a new version; **Create** at step 7 names the version the owner sees.
- Nothing reaches the platform before step 7 ([ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md) rule 7). Step 9 runs through the connector, as the `create_work_item` effect.
- 9b covers a timeout and a factory restart during `publishing`: the connector searches the owner's work items created since the reservation for the marker. A draft whose outcome stays unclear waits in `publishing` for the owner's **Recheck**, and never returns to `open` meanwhile.
- The sync queued at step 10 makes the new work item appear in the Workbench.
- Effect kinds are provisional (ADR 0018).

## Sources

[ADR 0014](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md) · [Factory-managed runtime and work-item drafting design](../../superpowers/specs/2026-11-29-factory-managed-runtime-and-drafting-design.md) · [S4 · Draft and publish a work item](s4-draft-and-publish-a-work-item.md) · [M3 · Draft states](m3-draft-states.md)
