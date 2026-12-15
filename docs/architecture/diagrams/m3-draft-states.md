# M3 · Draft states

> **Proposed.** The current [issue composer](s4-draft-and-publish-a-work-item.md) does not persist a draft conversation.

**Question it answers:** which states does a draft pass through, from **New work item** to published or discarded, and what happens when publishing fails or the factory restarts?

```mermaid
stateDiagram-v2
  state open {
    state "Idle" as idle
    state "Turn running" as turn_running
    [*] --> idle
    idle --> turn_running : Owner sends a message
    turn_running --> idle : Turn ends with a new version or a reply only
    idle --> idle : Owner saves an edit, a new version
  }

  state publishing {
    state "Creating" as creating
    state "Checking the marker" as checking
    state "Waiting for Recheck" as awaiting_recheck
    [*] --> creating
    creating --> checking : Outcome unknown, or a factory restart
    checking --> creating : Marker proven absent, at most 3 attempts in all
    checking --> awaiting_recheck : Cannot settle
    awaiting_recheck --> checking : Owner clicks Recheck
  }

  [*] --> open : Owner clicks New work item
  open --> publishing : Owner clicks Create on the current version
  open --> discarded : Owner discards
  publishing --> published : Confirmed by the platform id and URL
  publishing --> open : Platform refused, with the reason
  published --> [*]
  discarded --> [*]

  note right of published
    A draft.published change notice is written.
    The draft links its work item and is read-only.
  end note
  note right of discarded
    A draft.discarded change notice is written.
    The draft is read-only.
  end note
```

## Notes

- The four states are `open`, `publishing`, `published` and `discarded` ([ADR 0014](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md) rule 8). The sub-states inside `open` and `publishing` are proposed in the design and are not stored as draft states: a turn's status lives with the draft's messages, and the publish steps follow the `create_work_item` effect in the effect ledger.
- `publishing` lasts exactly while the effect is reserved, in flight or uncertain. The draft never returns to `open` while the outcome is unknown, so the owner can't publish the same draft twice.
- Reconcile on restart: a draft found in `publishing` after a restart goes to *Checking the marker*. The connector searches the work items the owner created since the reservation, open or closed: a found marker confirms, a proven absence creates again, and anything unclear waits for **Recheck**.
- A refusal by the platform (a validation error or a missing permission) returns the draft to `open` with the reason, so the owner can fix it and click **Create** again.
- While a turn runs, saves and **Create** return `409 TURN_IN_PROGRESS`. A restart during a turn loses only that turn; the draft stays `open`.
- Draft events are change notices with ids only: `draft.changed` (a version, a message, a turn or a state change), `draft.published` and `draft.discarded` ([ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md), proposed); effect kinds are proposed in ADR 0018.

## Sources

[ADR 0014](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md) · [persistent drafting proposal](../../superpowers/specs/2026-11-29-factory-managed-runtime-and-drafting-design.md) · [S4 · Draft and publish a work item](s4-draft-and-publish-a-work-item.md)
