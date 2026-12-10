# Review: `github-attachment-store`, round 1

The receipt store can now confirm an uncertain effect, but no production
upload boundary or GitHub attachment connector uses it. The requested piece
therefore remains incomplete. The preview endpoint and publication binding
belong to the next piece and are not findings here.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "src/server/http/routes.ts",
      "line": 332,
      "summary": "There is no authenticated, CSRF-protected attachment upload, recheck, or cancellation boundary; the existing issue routes cannot accept screenshots.",
      "suggestion": "Add the owner-command routes and repository port, enforce connection and grant authorization, validate decoded uploads and batch limits, and return bounded typed responses including the pinned and same-origin preview URLs."
    },
    {
      "severity": "high",
      "path": "src/server/repositories/github.ts",
      "line": 54,
      "summary": "The GitHub repository connector does not upload attachments or reconcile effects; the attachment store and validator have no production callers.",
      "suggestion": "Implement the locked, owner-grant-backed reserve/perform/confirm flow on the attachment branch, verify path/blob/commit evidence and host-aware URLs, and reconcile uncertain or restarted effects without blind writes. Allow bounded retries only after absence is safely proved; never reset unexpected branch history."
    },
    {
      "severity": "medium",
      "path": "src/server/repositories/attachment-effects.test.ts",
      "line": 54,
      "summary": "Tests cover isolated ledger transitions but not the required upload routes or GitHub connector, so authorization, serialization, provider failures, reconciliation and pinned URLs are unverified.",
      "suggestion": "Add route and connector tests covering the piece's acceptance checks, including validation and count limits, wrong connections, concurrent uploads, uncertain outcomes, bounded owner retry and cancellation, and host-aware URLs."
    }
  ]
}
```
