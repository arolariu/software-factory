# Review: Add the Archived issue view to the portal

The view-switch fix clears prior rows and ignores late pagination results;
focused browser tests cover the original loading and failure scenario. The
post-creation failure path and the required visual evidence remain unresolved.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/work/IssuesPage.svelte",
      "line": 272,
      "summary": "Creating a work item from Archived hides its confirmation and run-start recovery if the subsequent Open reload fails.",
      "suggestion": "Keep the creation receipt and any pending run error and retry visible independently of the snapshot load, without displaying the previous view's rows. Add a browser test where creation succeeds, the Open connections read fails, and run start fails."
    },
    {
      "severity": "medium",
      "path": "PR description",
      "summary": "The PR description still has no Before and after section or attached images.",
      "suggestion": "Attach real, accessible Before and After images showing the same viewport and interaction state, with descriptive labels or captions, in a Before and after section."
    }
  ]
}
```
