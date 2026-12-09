# Documentation lifecycle review

The lifecycle prose and verdict contract largely reflect the implementation. The L1 flow omits the all-pieces-ready gate, however, and the required full verification and exact PR-description wording remain outstanding. The existing `Fixes #88` wording is a GitHub closing keyword, but does not meet the specified literal wording.

```json
{
  "schemaVersion": 2,
  "pieceId": "document-dangling-fix",
  "round": 1,
  "headSha": "8af434b27d8285d2903c27a0de5113a14636c13d",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "fail",
      "evidence": "L1 routes a completed review's checks directly to hidden recovery without waiting for the remaining pieces; githubPieces invokes recovery only when no current piece remains."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "The runtime spec describes optional verdict fields, legacy unknown normalization, later explicit classification, and the stable per-review ledger subject used by the parser and recovery."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "The glossary distinguishes review round, ordinary fix pass and hidden recovery, while ADR 0012 keeps the ordinary two-fix-round limit."
    },
    {
      "index": 4,
      "status": "fail",
      "evidence": "The implementation report records eight failing server tests under npm run coverage and one failing focused server test; full 95% coverage was not verified. Local rerun was unavailable because Vitest was not installed."
    },
    {
      "index": 5,
      "status": "fail",
      "evidence": "PR #93 is draft, but its description says Fixes #88 rather than the specifically required Closes #88."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 1,
      "path": "docs/architecture/diagrams/l1-issue-to-pr-github-managed.md",
      "line": 59,
      "summary": "The L1 flow starts hidden recovery after a single piece's review, even if other pieces remain.",
      "suggestion": "Show the remaining-pieces loop or an explicit all-pieces-ready gate before hidden recovery and conflict resolution."
    },
    {
      "severity": "medium",
      "criterionIndex": 4,
      "path": "package.json",
      "line": 15,
      "summary": "The required full coverage and focused server verification did not pass.",
      "suggestion": "Reconcile the affected acceptance tests, rerun the required checks and 95% coverage on Node 24.22.3, and record passing commands and results in the PR."
    },
    {
      "severity": "medium",
      "criterionIndex": 5,
      "path": "docs/plans/issue-88/plan.md",
      "line": 299,
      "summary": "The draft PR description does not contain the explicitly required Closes #88 text.",
      "suggestion": "Add Closes #88 to the PR description while retaining draft status; do not alter the protected plan."
    }
  ]
}
```
