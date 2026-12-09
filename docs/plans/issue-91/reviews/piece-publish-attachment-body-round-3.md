# Review: `publish-attachment-body`, round 3

The prior Markdown, preview-size and container-context findings are addressed.
Publication still needs repository identity verification and active-batch
enforcement. This is a backend-only piece, so before-and-after images do not
apply.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "src/server/identity/portal.ts",
      "line": 261,
      "summary": "Issue creation posts to the cached repository name without verifying its provider repository ID. If the original repository is transferred or deleted and another repository takes its name, a still-valid grant can publish the issue and attachment URLs to the wrong repository.",
      "suggestion": "Verify that the current GitHub repository ID matches the selected connection before publishing, and reject a mismatch. Cover name reuse with a provider response for a different repository ID and assert no issue POST occurs."
    },
    {
      "severity": "medium",
      "path": "src/server/repositories/attachment-publication.ts",
      "line": 76,
      "summary": "The batch check only compares the receipt with the caller-supplied batch ID; no server-side state determines whether that batch is still active. A receipt from a published or abandoned composer can therefore be reused by supplying its old batch ID.",
      "suggestion": "Track and validate the active batch lifecycle for the owner and connection, and reject receipts from batches that have ended. Test reuse after publication or abandonment as well as a currently active batch."
    }
  ]
}
```
