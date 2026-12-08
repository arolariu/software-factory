# Review: Add the Archived issue view to the portal

The selector requests the selected view and uses native buttons with the
existing labelled group. Browser tests cover selection, keyboard access,
archived rows, search, empty and snapshot-error states, Sync and pagination.
Two issues remain with view transitions and the required visual evidence.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/work/IssuesPage.svelte",
      "line": 359,
      "summary": "Switching to Archived keeps the previous view's rows visible while loading and after a connections-read failure.",
      "suggestion": "Associate loaded rows with their requested view and show the loading or error state rather than another view's rows when switching. Add a browser test that delays or fails the connections read after Open has loaded, and verify Open rows and run controls are not shown under Archived."
    },
    {
      "severity": "medium",
      "path": "PR description",
      "summary": "The PR description has no Before and after section or attached images.",
      "suggestion": "Attach real, accessible Before and After images showing the same viewport and interaction state, with descriptive labels or captions, in a Before and after section."
    }
  ]
}
```
