# Review: `add-credit-tooltip` round 2

The implementation preserves the link and estimate behavior, but the tooltip remains incomplete as accessible hover content. A pointer cannot enter it because pointer events are disabled, the gap is outside the wrapper's hover box, and there is no way to dismiss it with Escape while retaining focus.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/AppShell.svelte",
      "line": 556,
      "summary": "The tooltip cannot be hovered or dismissed without leaving the trigger, so the custom hover-content interaction is not fully accessible.",
      "suggestion": "Keep the tooltip open while the pointer enters it, remove or bridge the non-hoverable gap, handle Escape dismissal, and test those interactions."
    }
  ]
}
```
