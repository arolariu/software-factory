# Review: verify-issues-recovery, round 1

The verification piece adds focused browser coverage for recovery success, start and operation failures, existing Sync, manual re-entry, and overlapping scopes, and it was run with the pinned Node toolchain through focused tests, coverage, checks, and build. Two acceptance gaps remain: an Open/Closed replacement can render stale rows after a failed load, and the terminal-operation test does not prove retry exhaustion.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/work/IssuesPage.svelte",
      "line": 658,
      "summary": "A replacement Open/Closed load can retain and render the previous episode's rows when it fails because the view checks only whether loader.data exists, not whether data.episode matches the current filter.",
      "suggestion": "Treat episode-mismatched data as unavailable or loading in the render branch, and add a state-toggle regression test whose replacement load fails and verifies old rows disappear."
    },
    {
      "severity": "medium",
      "path": "src/web/work/WorkPages.test.ts",
      "line": 110,
      "summary": "The terminal-operation test switches permanently to a current snapshot, so it never proves that a failed automatic operation exhausts its retry budget after a later failed poll.",
      "suggestion": "Keep the post-operation snapshot failed or unavailable, wait through at least one polling interval, and assert the single terminal error and exactly one automatic Sync POST."
    }
  ]
}
```
