# Review: `add-credit-tooltip` round 5

The tooltip is now hoverable and can be dismissed with Escape while the credits link has keyboard focus. Escape dismissal is still incomplete: a pointer-opened tooltip does not receive key events because the handler exists only on the link, so pressing Escape while focus remains elsewhere leaves the tooltip visible.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/AppShell.svelte",
      "line": 456,
      "summary": "Escape is handled only on the credits link, so a tooltip opened by hover cannot be dismissed when focus is elsewhere.",
      "suggestion": "Handle Escape at document or window scope while the tooltip is visible, and add a browser test that dismisses a hover-opened tooltip without changing focus or pointer position."
    }
  ]
}
```
