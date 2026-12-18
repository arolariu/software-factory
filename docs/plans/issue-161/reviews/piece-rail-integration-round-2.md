# Review: `rail-integration` round 2

## Summary

Changes are requested. The three interaction findings from round 1 are fixed:
dragging focuses the separator, teardown settles the active drag, and keyboard
actions and reset win over a subsequent pointer release. The required visual
evidence remains unresolved: the PR description has no Before and after
section, and the screenshots in the implementation comment show the light
palette even under the dark browser scheme. The portal explicitly sets
`color-scheme: light`; no owner clarification deferring the dark evidence is
present in the PR conversation.

## Verification

- Reviewed the piece diff against `main` and the round 1 findings at
  `a6ed8f92f49d737843b4cd92a27dca068700105f`.
- `npm run check` and `npm run build` passed.
- The focused Chromium suites including tooltip regression coverage passed 134
  of 135 tests on rerun. The remaining mobile header-height assertion failed
  at 99px versus 84px and was reproduced on the unchanged baseline in the
  implementation session. Three navigation assertions also failed in an
  initial run concurrent with build and diagnostics, but passed on rerun.
- The implementation session reported server and UI coverage above all four
  95% thresholds; its full coverage run failed two UI layout assertions that
  it reproduced on the unchanged baseline.

```json
{
  "schemaVersion": 2,
  "pieceId": "rail-integration",
  "round": 2,
  "headSha": "a6ed8f92f49d737843b4cd92a27dca068700105f",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "Shell and divider tests cover bounds, reflow and keyboard resizing; pointer start now focuses the separator and supports subsequent arrow keys."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "Shell tests cover strict restore and rendering-only viewport clamps; active drags are now settled on collapse and mobile breakpoint removal."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "Divider tests cover ARIA values, double-click and Enter reset; recognized keyboard actions finalize an active drag before their final write."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "Rail styles independently ellipsize labels and badge text; Chromium tests cover minimum, default and maximum widths."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "Shell tests cover the 48px collapsed rail, 208px mobile drawer, Menu, Escape and focus return."
    },
    {
      "index": 6,
      "status": "fail",
      "evidence": "The PR description still lacks the required Before and after section, and the comment screenshots use the light palette even for the dark browser scheme."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 6,
      "path": "docs/plans/issue-161/plan.md",
      "line": 106,
      "summary": "The required PR description section and genuine dark-theme comparisons remain missing.",
      "suggestion": "Add the matching evidence under a Before and after heading in the PR description. Provide actual light and dark theme captures at the requested sizes, or obtain owner clarification if the portal cannot support dark-theme evidence without changing scope."
    }
  ]
}
```
