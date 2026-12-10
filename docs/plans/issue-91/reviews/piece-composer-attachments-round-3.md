# Review: `composer-attachments`, round 3

The AI/recheck race and confirmed-cancellation accounting are addressed, but
recovery and screenshot preservation still have gaps.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/work/IssuesPage.svelte",
      "line": 69,
      "summary": "The batch, receipts and recovery commands exist only in component memory. Reloading or leaving during or after an uncertain upload loses the request identity and prevents the owner from rechecking or abandoning the effect, contrary to the plan's restart recovery requirement.",
      "suggestion": "Restore owner-bound upload identities and receipts after remount, including commands whose response was lost, and test retry after reload without a duplicate effect."
    },
    {
      "severity": "medium",
      "path": "src/web/work/IssuesPage.svelte",
      "line": 724,
      "summary": "Cancelling the composer only hides it; it neither abandons unsettled uploads nor resets the batch. Reopening retains the recovery and blocks publication, and a lost response without an effect ID has no cancellation control.",
      "suggestion": "Resolve or abandon each outstanding owner command on explicit composer cancellation, including when its effect ID is unknown, and reset the batch only after cleanup is known. Cover cancellation and reopening."
    },
    {
      "severity": "medium",
      "path": "src/web/work/IssuesPage.svelte",
      "line": 406,
      "summary": "After an AI edit, attaching or recovering a screenshot leaves Undo AI edit enabled. Undo restores the older full-body snapshot, silently removing the later screenshot reference and any subsequent description edits.",
      "suggestion": "Prevent stale AI undo from discarding later attachment changes and edits, and cover attaching or recovering an image after an AI edit followed by undo."
    }
  ]
}
```
