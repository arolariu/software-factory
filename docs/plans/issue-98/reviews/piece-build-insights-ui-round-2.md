# Insights UI review, round 2

Reviewed `52ef8a9` against the plan, prior review and UI diff against `main`. The credit formatting, named scroll regions and drill-retry focus findings are addressed with regression tests. Refresh now preserves active drills and focus, but a hung summary request can still leave stale data unmarked. The earlier server window-boundary disagreement remains outside this UI review.

The implementation session reported passing `npm run check`, the full test and coverage suites, and the build on Node 24.22.3. I did not rerun them: dependencies are absent and this review is restricted to one file. The implementation session reported a final CodeQL timeout.

```json
{
  "schemaVersion": 2,
  "pieceId": "build-insights-ui",
  "round": 2,
  "headSha": "52ef8a9b55a7c870c4a4676cfe4a7e22080a64b4",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "Range changes reload the shared summary and reset the drill; Overview retains the same 13 options and 7d default."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "Model, stage, matrix and bucket controls initiate matching drills; filter selectors support intersections and pagination appends current results."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "Browser tests open drills and load another page with Enter, checking accessible names and retained focus."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "Component tests cover loading, retry, empty results, Unknown attribution and unmeasured costs, and assert that NaN is absent."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "Semantic tables provide named text rather than color-only graphics, and tests verify named keyboard-scrollable regions at a narrow width."
    },
    {
      "index": 6,
      "status": "fail",
      "evidence": "PR #99's body has no Before and After images; the implementation reply confirms that the images were not captured or attached."
    },
    {
      "index": 7,
      "status": "pass",
      "evidence": "The implementation session reported passing check, full tests, coverage and build on Node 24.22.3; those commands were not rerun in this review."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/insights/InsightsPage.svelte",
      "line": 107,
      "summary": "A hung summary request prevents subsequent polling and leaves stale totals unmarked, even when the owner opens a drill.",
      "suggestion": "Bound or supersede stalled summary requests and mark the existing summary stale while refresh is overdue. Add a regression where a poll never resolves and the owner starts a drill without manually refreshing."
    },
    {
      "severity": "medium",
      "criterionIndex": 6,
      "path": "docs/plans/issue-98/plan.md",
      "line": 94,
      "summary": "The required before-and-after visual evidence is still missing from PR #99.",
      "suggestion": "Capture and upload captioned Before and After screenshots using the same seeded fixture, range and viewport, with an open drilldown in After, and add them to the PR."
    }
  ]
}
```
