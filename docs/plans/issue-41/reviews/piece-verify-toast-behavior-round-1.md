# Review: `verify-toast-behavior`, round 1

## Scope

Reviewed `70bb34d` and the cumulative toast, shell and Settings test coverage against the `verify-toast-behavior` scope and all four acceptance checks in the approved plan. The review covered resolved saves, rejected and non-OK writes, ARIA roles, placement, manual and timed dismissal, replacement and stale timers, logging, duplicate-click guards, and the requested verification commands.

## Findings

The shell toast tests satisfy role, placement, dismissal, timing and stale-notification lifecycle coverage. Resolved saves and duplicate-save protection are also exercised for all three Settings forms, and the focused browser suite, full test suite, static checks and build passed under the repository-pinned Node version.

Failure-path coverage is not complete across the three save forms. Team runs cover a non-OK response but not a rejected promise, while run defaults cover rejection but not a non-OK response. The default-loadouts suite has validation/error-response cases, but those cases assert the inline alert rather than the error toast and absence of a success toast. These gaps leave required save failure combinations able to regress without failing the suite.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/settings/Management.test.ts",
      "line": 458,
      "summary": "Failure-path assertions are split unevenly: team runs cover only a non-OK response, while run defaults cover only a rejected promise.",
      "suggestion": "Add the missing rejected team-runs test and non-OK run-default test, asserting the error toast, console error, enabled Save control after settlement, and absence of a success toast."
    },
    {
      "severity": "medium",
      "path": "src/web/settings/DefaultLoadouts.test.ts",
      "line": 679,
      "summary": "Existing non-OK and validation response cases assert only the inline alert, not toast outcome reporting.",
      "suggestion": "For each rejected or non-OK default-loadouts save case, assert the error toast and logged error, and verify no success toast is present."
    }
  ]
}
```
