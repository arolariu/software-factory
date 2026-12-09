# Piece `resolve-pr-run` review

The pure resolver covers connection-scoped URL matching, same-repository number
fallback, active and completed runs, no-match behavior, and deterministic
newest-run tie breaking. The Pull Requests loader also preserves the table and
checks API for the next piece.

The optional runs read is nonblocking, but its detached lifetime can accumulate
stalled requests while the page polls an unsynced or failed snapshot. A single
stalled request does not block pull-request data, yet repeated four-second
polls can open more requests using the lifetime signal until the component is
destroyed.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/work/PullRequestsPage.svelte",
      "line": 62,
      "summary": "The detached runs-overview request can accumulate on every four-second snapshot poll while a prior request remains stalled.",
      "suggestion": "Keep one overview read in flight until it settles, or abort superseded reads with a per-load controller or bounded timeout, while preserving nonblocking PR snapshot rendering."
    }
  ]
}
```
