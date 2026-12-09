# Review: verify-document, round 1

Verdict: **changes requested**. The documentation explains the timeout and
explicit recovery path, and preserves owner-initiated merge and the effect
ledger. The PR description, however, has not been brought up to the approved
piece's evidence requirements.

The PR remains draft. Its `Fixes #105` is a GitHub closing keyword, but differs
from the explicitly required `Closes #105`. The earlier open backend review
comments and the round-three refresh-feedback findings are acknowledged in
the run-engine spec; they are not new findings against this documentation
piece.

```json
{
  "schemaVersion": 2,
  "pieceId": "verify-document",
  "round": 1,
  "headSha": "b6b5046a92da9bd05b0cc54ee77779e11e040903",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "The run-engine spec describes timeout persistence on stage and attempt, needs_attention dispatch, and both former refresh paths at lines 68-73."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "M1 lines 29 and 87-88 and S5 lines 138-148 describe explicit validation; the run-engine spec lines 75-83 excludes resolver and merge effects."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "On Node 24.22.3, npm test (2,409 tests), npm run coverage (server and UI above 95%), npm run check (including Svelte), and npm run build passed."
    },
    {
      "index": 4,
      "status": "fail",
      "evidence": "The live PR is draft, but its body says Fixes #105 rather than Closes #105 and contains neither ADR references nor before/after screenshots."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "The GitHub PR file list is limited to conflict reconciliation, refresh feedback, their tests, plans/reviews, and directly affected documentation."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 4,
      "path": "docs/plans/issue-105/plan.md",
      "line": 294,
      "summary": "The PR description does not contain the required ADR references or before/after portal screenshots, and uses Fixes #105 instead of the specified Closes #105.",
      "suggestion": "Update the PR description with Closes #105, references to the relevant ADRs, and before/after portal screenshots. Also replace the planning-only summary with the actual fixes and include the required command evidence, as specified by the piece scope."
    }
  ]
}
```
