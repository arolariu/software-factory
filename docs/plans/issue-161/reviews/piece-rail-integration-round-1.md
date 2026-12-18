# Review: `rail-integration` round 1

## Summary

Changes are requested. The desktop rail uses the shared divider and the
requested bounds, and the normal keyboard, pointer, reset, collapse, and mobile
paths have focused coverage. However, real-browser checks found that switching
from pointer to keyboard leaves focus on the prior control, a keyboard action
during a drag is overwritten on release, and removing the divider during a drag
discards the new width.

The PR description does not contain the required Before and after section. The
implementation comment includes matching screenshots, but explicitly notes that
the requested dark-browser captures still display the light palette. Genuine
dark-theme evidence is therefore not established.

## Verification

- Reviewed the five piece files and their interaction with the shared divider
  against commit `1dd5cec` and the approved plan.
- Targeted Chromium suite: 118 passed, one failed on the existing mobile header
  height assertion; the implementation session reproduced that failure on the
  unchanged baseline.
- `npm run check` passed.
- In Chromium, a 258px pointer resize left focus on Collapse navigation and
  ArrowRight did not resize. During another drag, Enter reset to 208px, but
  pointer-up stored 318px and reload restored it.
- Crossing below 768px during a drag from 420px to 370px and then returning to
  desktop restored 420px instead of settling the 370px gesture.
- The implementation session reported both coverage summaries above 95% and a
  successful build; its full UI run had two baseline-reproduced layout failures.

```json
{
  "schemaVersion": 2,
  "pieceId": "rail-integration",
  "round": 1,
  "headSha": "1dd5cec797d4e9153093876f272251d15a8cb93c",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "fail",
      "evidence": "Bounds and reflow are covered, but after a pointer drag focus remains on the previous control and ArrowRight does not resize the rail."
    },
    {
      "index": 2,
      "status": "fail",
      "evidence": "Crossing the mobile breakpoint during a drag destroys the divider without saving the moved width; expanding the viewport restores the previous saved width."
    },
    {
      "index": 3,
      "status": "fail",
      "evidence": "Enter resets the visible rail to 208px during a drag, but the subsequent pointer-up restores the older drag value in storage, which returns on reload."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "Rail styles independently constrain and ellipsize navigation and badge text; Chromium component tests cover 192px, 208px and 420px without overlap."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "Shell and Rail tests cover the 48px collapsed rail, 208px mobile drawer, Menu, Escape and focus return."
    },
    {
      "index": 6,
      "status": "fail",
      "evidence": "The PR description lacks a Before and after section; images in the implementation comment use the light palette even for the dark browser scheme."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 1,
      "path": "src/web/shell/layout/PaneDivider.svelte",
      "line": 52,
      "summary": "Starting a rail drag prevents the pointer's default focus action without focusing the separator.",
      "suggestion": "Focus the separator without scrolling when the drag begins, and test switching directly from a pointer drag to arrow-key resizing."
    },
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/web/shell/AppShell.svelte",
      "line": 608,
      "summary": "Removing the rail divider during an active drag loses the latest width and restores the previous preference on remount.",
      "suggestion": "Finalize an active drag when the divider is destroyed, including when collapse or the mobile breakpoint removes it; test the resulting restored width."
    },
    {
      "severity": "medium",
      "criterionIndex": 3,
      "path": "src/web/shell/layout/PaneDivider.svelte",
      "line": 83,
      "summary": "A keyboard resize or reset during a pointer drag is overwritten in storage by the later pointer-up.",
      "suggestion": "Finish the active drag before applying a recognized keyboard action so that the keyboard resize or reset is the final persisted choice; test reload after pointer-up."
    },
    {
      "severity": "medium",
      "criterionIndex": 6,
      "path": "docs/plans/issue-161/plan.md",
      "line": 106,
      "summary": "The required PR description section and genuine dark-theme comparisons are missing.",
      "suggestion": "Add the matching evidence under a Before and after heading in the PR description. Provide actual light and dark theme captures at the requested sizes, or obtain owner clarification if the portal cannot support dark-theme evidence without changing scope."
    }
  ]
}
```
