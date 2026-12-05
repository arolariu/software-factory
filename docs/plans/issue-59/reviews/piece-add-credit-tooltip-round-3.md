# Review: `add-credit-tooltip` round 3

The required estimate text, `role="tooltip"`, `aria-describedby`, unchanged navigation, and null-data behavior are present. One accessibility defect remains: the tooltip cannot receive the pointer and cannot be dismissed with Escape, so users cannot inspect or dismiss the additional content as an accessible hover-content interaction.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/AppShell.svelte",
      "line": 556,
      "summary": "Pointer events are disabled and no Escape behavior exists, making the visible tooltip neither hoverable nor dismissible.",
      "suggestion": "Allow pointer entry into the tooltip, retain its visible state across the gap, implement Escape dismissal without focus loss, and cover both in AppShell browser tests."
    }
  ]
}
```
