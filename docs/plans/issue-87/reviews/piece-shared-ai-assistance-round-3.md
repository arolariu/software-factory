# Review: shared-ai-assistance, round 3

Label-free drafting and creation now work when options are unavailable, and
the picker can navigate beyond the first page. However, the field generator's
allowed choices do not cover the selections the paginated picker retains.
The owner previously waived create screenshots and PR-description updates.

```json
{
  "schemaVersion": 2,
  "pieceId": "shared-ai-assistance",
  "round": 3,
  "headSha": "9f97214ac3d83556eb467ba3d5eb4e6b59d47e86",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "IssuesPage uses the host-agnostic AiAssistance component; the edit dialog is the subsequent piece."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "Whole-draft progress, preview and undo remain covered, and label-free creation and drafting work during pending or failed option reads."
    },
    {
      "index": 3,
      "status": "fail",
      "evidence": "Label generation on a later page cannot retain selected labels from another page: the server permits only current-page choices."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "Generated choices are constrained against server-fetched labels; the picker offers paginated host choices."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "Component and Issues browser tests cover result, loading, failure, retry, cancellation and undo."
    },
    {
      "index": 6,
      "status": "pass",
      "evidence": "The owner waived create screenshots and PR-description updates in the implementation retry."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 3,
      "path": "src/server/identity/portal.ts",
      "line": 425,
      "summary": "Label generation permits only the current page even though the picker retains and displays selected labels from other pages. Generating on page two therefore either rejects a model result preserving a selected page-one label or replaces the selection without it.",
      "suggestion": "Align field generation with all selectable current values using bounded, server-verified choices, without trusting browser-supplied label names. Add a regression selecting labels across pages and generating while preserving valid off-page selections."
    }
  ]
}
```
