# Review: `publish-attachment-body`, round 4

The repository ID check rejects a reused name at lookup time. Active-batch
enforcement remains missing, and publication can proceed after a connection
loses authorization during that lookup. This is a backend-only piece, so
before-and-after images do not apply.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/repositories/attachment-publication.ts",
      "line": 76,
      "summary": "The batch check only compares the receipt with the caller-supplied batch ID; no server-side state determines whether the batch remains active. A confirmed receipt can be reused after its original composer was published or abandoned.",
      "suggestion": "Track and validate the owner and connection's active batch lifecycle, including safe handling of uncertain publication outcomes. Reject receipts from ended batches and test publication and abandonment as well as an active batch."
    },
    {
      "severity": "medium",
      "path": "src/server/identity/portal.ts",
      "line": 263,
      "summary": "Issue creation uses the cached grant after an asynchronous repository lookup without rechecking the connection. If the owner disconnects or changes the connection while that lookup is pending, the issue and its attachment URLs can still be posted with the old token.",
      "suggestion": "Revalidate the selected connection generation, target and grant immediately before the actual provider write, including after any write-spacing wait. Test a disconnect or grant change while the repository lookup is paused and assert no issue POST occurs."
    }
  ]
}
```
