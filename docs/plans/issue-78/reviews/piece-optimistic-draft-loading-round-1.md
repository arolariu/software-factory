# Optimistic draft loading review: round 1

The request-scoped stages, cleanup, draft preservation, and reduced-motion behavior are covered by focused browser tests. The Preview overlay still allows interaction with obscured content.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/work/IssuesPage.svelte",
      "line": 770,
      "summary": "The loading overlay lets users activate hidden Preview links.",
      "suggestion": "Make the Preview content non-interactive for pointer and keyboard input while drafting, and add a browser test with a Markdown link. Activating an obscured link can navigate away and discard the unsaved draft."
    }
  ]
}
```
