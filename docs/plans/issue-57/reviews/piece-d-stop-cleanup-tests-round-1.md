# Piece d review

The targeted server (227 tests) and browser (69 tests) suites and `npm run
check` pass. The full coverage run passed all 2,611 tests but failed the UI
branch threshold; a separate UI coverage run reproduced the same result.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/runs/StopDialog.test.ts",
      "line": 66,
      "summary": "Browser branch coverage is not reliably above the required 95% threshold.",
      "suggestion": "Add meaningful browser coverage for uncovered stop behavior so the existing threshold passes consistently. On Node 24.22.3, both npm run coverage and an independent UI coverage run reported 94.98% branches and exited with an error, despite all tests passing."
    },
    {
      "severity": "medium",
      "path": "docs/architecture/diagrams/s11-stop-and-recovery.md",
      "line": 103,
      "summary": "The recovery diagram claims its generic retry and needs_recovery flow applies to every effect, including stop cleanup.",
      "suggestion": "Document the stop-cleanup exception: an uncertain cleanup write is reconciled from live state, and an absent result fails the cleanup without reissuing the write or moving the stopped run to needs_recovery."
    }
  ]
}
```
