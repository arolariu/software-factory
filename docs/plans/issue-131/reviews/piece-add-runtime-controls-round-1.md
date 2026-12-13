# Piece review: `add-runtime-controls` (round 1)

## Verdict

Changes are requested. The runtime labels, scoped table headers, neutral `Unknown` fallback, native URL-backed filter, AND composition, and focused browser coverage are implemented as scoped. The reviewed commit and issue-plan evidence do not include the required same-viewport, same-fixture before/after screenshots or captioned pull-request evidence, leaving acceptance criterion 7 unmet.

```json
{
  "schemaVersion": 2,
  "pieceId": "add-runtime-controls",
  "round": 1,
  "headSha": "3f7bc6336fafeeb1ee30f02205d77cebe844941d",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "RunsPage.svelte renders scope=\"col\" Runtime headers and text badges in active and recently finished tables; ActiveRuns.svelte renders the normalized badge in paginated rows."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "runtimeText returns Unknown for null and unrecognized values; filterAndSort excludes nonmatching Unknown rows whenever runtimeFilter is non-null."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "The labeled native select contains All, GitHub, software-factory and BYOC; tests exercise arrow-key changes and clearing back to the full list."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "filterAndSort applies scope beforehand and runtime, search, stage and facets as AND predicates before the existing sort and partitionRuns grouping."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "setRuntimeFilter mutates only runtime in the current URL, deletes that key for All, and tests assert unrelated repo and view parameters survive."
    },
    {
      "index": 6,
      "status": "pass",
      "evidence": "Focused tests cover active/finished rendering, all labels, Unknown, composition, sort coexistence, URL state, keyboard operation and clearing."
    },
    {
      "index": 7,
      "status": "fail",
      "evidence": "The reviewed commit adds no before/after images or captioned evidence, and the issue-plan tree contains no matching screenshots."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 7,
      "path": "docs/plans/issue-131/plan.md",
      "line": 156,
      "summary": "Required visual evidence is absent from the reviewed commit and plan artifacts.",
      "suggestion": "Capture before and after screenshots of the Runs page from the same viewport and fixture. The after image must show the Runtime column and a non-default filter; include both images with captions in the pull-request evidence."
    }
  ]
}
```
