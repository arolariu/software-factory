# Review: `composer-attachments`, round 2

Scope changes now preserve completed uploads, but recovery remains incomplete
across reloads and can race AI editing or miscount cancelled effects.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/work/IssuesPage.svelte",
      "line": 82,
      "summary": "Recovery commands, batch IDs and receipts exist only in component memory. Reloading or leaving the page after an uncertain write loses the original request identity and any way to recheck or abandon it, contrary to the plan's restart recovery requirement.",
      "suggestion": "Provide a durable, owner-bound way to restore outstanding upload identities and reconcile or abandon them after remount. Test a lost response followed by reload and an owner retry without creating a duplicate effect."
    },
    {
      "severity": "medium",
      "path": "src/web/work/IssuesPage.svelte",
      "line": 695,
      "summary": "Recheck remains enabled while an AI enhancement is running. It inserts and later replaces a placeholder in the description, but the AI response can overwrite that description with its earlier draft, silently losing the recovered screenshot and its reference.",
      "suggestion": "Prevent recovery and AI draft operations from overlapping, or merge their results without replacing intervening edits. Add a browser test with a delayed AI response and a successful recheck."
    },
    {
      "severity": "medium",
      "path": "src/web/work/IssuesPage.svelte",
      "line": 206,
      "summary": "Cancel treats any successful response as an abandoned effect and removes it from the local count, but the server returns 204 even for an already confirmed effect, which cannot be abandoned and still counts against the batch limit. A lost confirmed response followed by cancel can therefore make later uploads fail unexpectedly at the server limit.",
      "suggestion": "Reconcile the effect before dropping its local accounting, or make cancellation report whether it was abandoned or confirmed and retain confirmed receipts in the count. Test cancellation after a lost confirmed response."
    },
    {
      "severity": "medium",
      "path": "src/web/work/IssuesPage.svelte",
      "line": 717,
      "summary": "Cancelling the composer only hides it; it does not abandon outstanding recoveries as the plan requires. Unsettled effects continue to occupy the batch and the retained recovery state blocks a later draft, including when a network failure did not return an effect ID.",
      "suggestion": "Make explicit composer cancellation safely resolve or abandon each outstanding owner command, including an outcome with no returned effect ID, and reset the batch only when its cleanup outcome is known. Add a cancellation-and-reopen browser test."
    }
  ]
}
```
