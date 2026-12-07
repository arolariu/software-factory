# Review: dangling findings visibility

The latest change exposes retained verdicts and round states, but mixed-version
and native-review evidence can still be misleading. Screenshots were waived
in the requester's implementation guidance.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/runs/run-detail-model.ts",
      "line": 8,
      "summary": "A pass with unknown round state is treated as concluded.",
      "suggestion": "Do not classify a pass as dangling solely because its optional state is absent. The preceding server version emits posted final-pass verdicts without state, so a mixed-version payload can still show a dangling count and unresolved list while ordinary checks are pending. Preserve the findings as evidence without asserting that the review has concluded."
    },
    {
      "severity": "medium",
      "path": "src/web/runs/RunDetailPage.svelte",
      "line": 683,
      "summary": "Latest findings in a partial mixed-version pass list have no status label.",
      "suggestion": "Show Unknown for a latest-review finding without status when it is not represented by the per-pass evidence. If reviewPasses contains an older verdict and piece.review contains a newer legacy verdict, the existing condition suppresses the newer finding's status even though its status is unknown."
    },
    {
      "severity": "medium",
      "path": "src/web/runs/RunDetailPage.svelte",
      "line": 653,
      "summary": "Native reviews with feedback are displayed as having no findings.",
      "suggestion": "Distinguish unavailable native-review finding details from an empty review. The native review path records changes_requested with an empty findings array when feedback exists, so the new per-pass evidence says No findings despite recorded feedback. Project safe native-review metadata or use an appropriately qualified label."
    }
  ]
}
```
