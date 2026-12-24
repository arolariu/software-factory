# M3 · Brainstorm states

When can peers work, when can the owner publish and what survives a restart?

```mermaid
stateDiagram-v2
  [*] --> discussing : Start with 2 to 20 peers
  discussing --> discussing : Objection or guidance with rounds left
  discussing --> paused : Limit, pause, error, restart or changed recovery context
  discussing --> ready : Unanimous idea verdicts and matching saved draft
  paused --> discussing : Continue one round or confirm recovery
  ready --> discussing : Refine for one round
  ready --> paused : Late guidance saved
  discussing --> archived : Archive
  paused --> archived : Archive
  ready --> archived : Archive
  archived --> paused : Resume without model calls
  ready --> publishing : Approve displayed version
  publishing --> paused : Prepared content changed
  publishing --> ready : Refused or proven not written
  publishing --> uncertain : Unconfirmed dispatch or incomplete evidence
  uncertain --> publishing : Recheck evidence only
  publishing --> published : Connector confirms issue
  published --> [*]
```

## Notes

- A dispatched round counts even if guidance interrupts it. Posting while
  paused saves the message without starting work. The initial allowance is
  three rounds. No restart, archive or message restores that allowance.
  A cleanup failure after consensus leaves the board ready for approval.
- After a network failure, other peers can finish the same stage. The next
  stage waits for recovery. A stop deadline does not free a worker slot.
  A later confirmed stop frees the slot and counts toward releasing the
  board for another attempt.
- A writer timeout leaves the prior draft intact. Once the previous workers
  have stopped, a confirmed retry with verified, unchanged context finishes
  missing steps only. Changed or unverifiable context needs new verdicts. So
  does a round saved before checkpoints, because nobody recorded its context.
  An older draft with unanimous version votes stays ready. See [recovery costs](../../operations.md#recover-a-paused-brainstorm).
- The owner can return through **Issues > Brainstorming** in the rail or
  the **Brainstorms** button on the Issues page.
  The original connection generation must still have access. Leaving a view or pausing
  the Event horizon animation does not pause the discussion.
- A restart makes an in-flight create uncertain. **Recheck** reads GitHub
  marker evidence or the Classic Git operation receipt; it never sends a
  second create. A unique issue from the expected author with the exact
  marker still counts after a body edit; the receipt flags the difference.
  A failed receipt for the original binding permits fresh
  approval. Missing or mismatched receipts leave creation uncertain. The
  published board is read-only. See [retention](../data-model.md#work-item-brainstorming).
- This applies only to **Brainstorm with AI**. Persistent conversations for
  ordinary drafts remain a [separate proposal](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md).

## Sources

[Board transitions](../../../src/server/slices/issues/brainstorming/store.ts) ·
[Publication recovery](../../../src/server/slices/issues/brainstorming/publication-store.ts) ·
[Proposed ADR 0035](../../adr/0035-work-item-brainstorms-use-a-private-message-board.md) ·
[S4 · Draft and publish a work item](s4-draft-and-publish-a-work-item.md)
