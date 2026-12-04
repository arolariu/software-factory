# Review: `add-credit-tooltip` round 1

The content, screen-reader relationship, missing-data behavior, and tests cover the piece's functional checks. The custom tooltip is not fully accessible hover content, however: its CSS prevents pointer interaction, and it cannot remain visible while a pointer moves from the link across the gap into the tooltip. It also has no Escape dismissal path.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/AppShell.svelte",
      "line": 556,
      "summary": "The tooltip cannot be hovered because pointer-events is disabled, and no state or handler allows Escape to dismiss the overlay.",
      "suggestion": "Make the tooltip hoverable across the link-to-tooltip gap, add Escape dismissal without moving focus, and add browser assertions for both behaviors."
    }
  ]
}
```
