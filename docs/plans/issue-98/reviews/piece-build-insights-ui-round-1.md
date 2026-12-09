# Insights UI review, round 1

Reviewed `70b8c58` against the plan, decision and UI diff against `main`. The summary and drill use the typed Insights endpoints, and the tests exercise the main drill paths, scope changes and stale cursors. The Overview selector remains unchanged.

The implementation session reported passing `npm run check`, the complete test and coverage suites, and the build on Node 24.22.3. I did not rerun them in this review: dependencies are absent and this review is restricted to one file. The implementation session reported a final CodeQL timeout. The earlier server window-boundary disagreement remains outside this UI review.

```json
{
  "schemaVersion": 2,
  "pieceId": "build-insights-ui",
  "round": 1,
  "headSha": "70b8c58ef4c4e2acde6dd789baeb1dc465ac381f",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "Range changes reload the single summary, reset the drill and discard late responses; Overview retains the shared 13 options and 7d default."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "Model, stage, matrix and bucket controls initiate matching drills; filter selectors support intersections and pagination appends current results."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "The browser test opens model and matrix drills and loads another page with Enter, checking accessible names and retained focus."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "Component tests cover loading, retry, empty results, Unknown attribution and unmeasured costs, and assert that NaN is absent."
    },
    {
      "index": 5,
      "status": "fail",
      "evidence": "Tables provide named text rather than color-only graphics, but their horizontal overflow regions are not keyboard focusable in browsers that do not focus scroll containers automatically."
    },
    {
      "index": 6,
      "status": "fail",
      "evidence": "PR #99's current body has no Before and after section or images; the implementation reply confirms that neither image was captured or attached."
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
      "line": 71,
      "summary": "Insights no longer refreshes automatically, so an open page can show indefinitely stale totals beside newly fetched drill results.",
      "suggestion": "Restore a coordinated refresh or otherwise detect and clearly identify stale summaries before drilling. The previous loader polled every 30 seconds; retain safe cursor and focus handling when updating the summary."
    },
    {
      "severity": "medium",
      "path": "src/web/insights/InsightsPage.svelte",
      "line": 27,
      "summary": "Rounding credits to two decimals can misrepresent values and even overstate a claimed lower bound.",
      "suggestion": "Format costs without implying a higher lower bound than measured, and distinguish small nonzero amounts from zero. For example, 5.499 currently renders as ≥ 5.5 and 99.999 can appear as 100 in the <100 bucket; cover these cases."
    },
    {
      "severity": "medium",
      "criterionIndex": 5,
      "path": "src/web/insights/InsightsPage.svelte",
      "line": 198,
      "summary": "Horizontally overflowing tables lack a keyboard-focusable scroll region.",
      "suggestion": "Make each overflowing table wrapper a focusable, named region, following the existing portal table pattern, and test keyboard access at a narrow viewport."
    },
    {
      "severity": "medium",
      "path": "src/web/insights/InsightsPage.svelte",
      "line": 83,
      "summary": "Retrying a failed drill removes the focused Retry runs button without moving focus.",
      "suggestion": "Keep the retry control mounted while loading or move focus predictably to a stable control, and add a keyboard regression test for the retry path."
    },
    {
      "severity": "medium",
      "criterionIndex": 6,
      "path": "docs/plans/issue-98/plan.md",
      "line": 94,
      "summary": "The required before-and-after visual evidence is missing from PR #99.",
      "suggestion": "Capture and upload captioned Before and After screenshots using the same seeded fixture, range and viewport, with an open drilldown in After, and add them to the PR's Before and after section."
    }
  ]
}
```
