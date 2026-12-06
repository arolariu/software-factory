# Optimistic draft loading review: round 2

The Preview is inert during drafting, addressing the previous finding. The initial loading stage is not reliably announced.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/work/IssuesPage.svelte",
      "line": 515,
      "summary": "The initial stage is inserted together with its live region and may not be announced by screen readers.",
      "suggestion": "Keep an empty polite status region mounted before drafting starts, then update its text when the request begins and at each stage. A draft that completes before the first timer may otherwise produce no loading announcement."
    }
  ]
}
```
