# Review: Open run action

The Checks UI and its repository read path were removed, and the new action
has linked and disabled browser coverage. The following acceptance and
accessibility gaps remain.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "docs/plans/issue-84/plan.md",
      "line": 111,
      "summary": "The pull request has no attached, captioned before and after screenshots or visual-evidence section.",
      "suggestion": "Capture the Checks UI before and both Open run states after at the same viewport, attach the images to the pull request, and add accessible captions in its visual-evidence section."
    },
    {
      "severity": "medium",
      "path": "src/web/work/PullRequestsPage.svelte",
      "line": 287,
      "summary": "The disabled action's explanation is only a title on a disabled button, which keyboard users cannot focus to discover.",
      "suggestion": "Provide an accessible explanation alongside the disabled action, while retaining the disabled state and explanatory tooltip."
    },
    {
      "severity": "low",
      "path": "src/web/work/WorkPages.test.ts",
      "line": 1129,
      "summary": "The navigation test uses an invalid run ID and prevents navigation, so it passes even though the tested destination is rejected by the run-detail route.",
      "suggestion": "Use a valid run ID and exercise keyboard activation through the application router, asserting that the matching run-detail page opens."
    }
  ]
}
```
