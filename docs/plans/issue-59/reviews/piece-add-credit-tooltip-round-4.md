# Review: `add-credit-tooltip` round 4

The previously reported accessibility gap remains unresolved. The tooltip is visually shown on hover or focus, but it cannot receive pointer interaction and there is no Escape dismissal behavior, so additional hover content cannot be inspected or dismissed independently of the trigger.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/AppShell.svelte",
      "line": 556,
      "summary": "The tooltip uses pointer-events: none, has a gap from the trigger, and has no Escape handler, so it remains non-hoverable and non-dismissible.",
      "suggestion": "Make the tooltip pointer-interactive across the trigger gap, keep it visible while hovered, add Escape dismissal without moving focus, and cover both interactions in AppShell browser tests."
    }
  ]
}
```
