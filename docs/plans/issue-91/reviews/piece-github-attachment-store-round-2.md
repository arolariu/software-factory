# Review: `github-attachment-store`, round 2

The upload boundary and connector are present, but several recovery paths
cannot reconcile a receipt after provider errors or changing branch history.
The preview and publication pieces remain outside this review.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "src/server/repositories/attachment-github.ts",
      "line": 337,
      "summary": "A rejected image write becomes permanently failed if the immediate absence check fails or the process stops before that check completes.",
      "suggestion": "Persist the definitive rejection separately from unknown writes, and let an owner recheck or retry perform the absence check later before releasing the effect, subject to the attempt limit. Cover rate limiting or an unavailable read and restart between failure and reconciliation."
    },
    {
      "severity": "medium",
      "path": "src/server/repositories/attachment-github.ts",
      "line": 339,
      "summary": "A GitHub 409 or 422 leaves the receipt permanently failed without any subsequent reconciliation, even when the generated path is absent.",
      "suggestion": "Surface the conflict, but allow an owner recheck to inspect the branch and path and safely release a definitively rejected write when absence is established, without retrying an unknown write blindly. Add conflict-and-recheck coverage."
    },
    {
      "severity": "medium",
      "path": "src/server/repositories/attachment-github.ts",
      "line": 313,
      "summary": "A successful write's returned commit and blob are lost if the verification read fails; recovery only inspects the current branch head.",
      "suggestion": "Persist bounded candidate commit/blob evidence before verification and recheck that exact immutable commit. Test recovery when verification fails and the attachment branch is subsequently changed or deleted."
    }
  ]
}
```
