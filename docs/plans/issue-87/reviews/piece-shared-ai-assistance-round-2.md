# Review: shared-ai-assistance, round 2

The round-one findings are addressed: selections stay structured, the picker
and AI validate against server choices, and enhancement preserves more than ten
selected labels. The new choice-loading path introduces two create-flow
regressions. The owner previously waived screenshot attachments and PR updates.

```json
{
  "schemaVersion": 2,
  "pieceId": "shared-ai-assistance",
  "round": 2,
  "headSha": "c7f8f2de135245b64d895b30273b17a61d801979",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "IssuesPage uses the host-agnostic AiAssistance component; the edit dialog is the next piece."
    },
    {
      "index": 2,
      "status": "fail",
      "evidence": "An unsuccessful label-options lookup disables whole-draft generation and even label-free creation, although labels were optional before this change."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "Field requests have independent controls and undo; structured label arrays preserve comma-containing names through create and enhancement."
    },
    {
      "index": 4,
      "status": "fail",
      "evidence": "The constrained picker prevents unknown selections but cannot select valid repository labels beyond the first GitHub page."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "Component and Issues browser tests cover loading, results, errors, retry, cancellation, undo and exact label values."
    },
    {
      "index": 6,
      "status": "pass",
      "evidence": "The owner waived screenshots and PR updates in the implementation retry; the PR description contains no images."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/web/work/IssuesPage.svelte",
      "line": 59,
      "summary": "A failed or pending optional label-options lookup blocks whole-draft AI and all issue creation, even when no labels are selected.",
      "suggestion": "Allow label-free drafting and creation when options are unavailable while preserving and validating any selected labels; add a regression for a failed lookup."
    },
    {
      "severity": "medium",
      "criterionIndex": 4,
      "path": "src/server/identity/portal.ts",
      "line": 378,
      "summary": "Create options read only the first 100 GitHub labels. The constrained picker has no way to select valid labels on later pages, whereas the old composer could submit them.",
      "suggestion": "Provide bounded pagination or search over authoritative host labels to the picker and align label generation with that choice source; test a repository with more than 100 labels."
    }
  ]
}
```
