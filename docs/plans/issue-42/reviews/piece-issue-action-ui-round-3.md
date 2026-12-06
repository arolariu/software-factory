# Review: issue-action-ui, round 3

## Scope

This round verifies the final grouped controls, state and capability updates, dialog behavior, viewport-safe menu placement, and keyboard accessibility after both previous fix passes.

## Findings

### Tabbing does not dismiss the action menu

The action menu supports arrow keys, Home, End, and Escape, but not Tab. Its menu items remain in normal sequential tab navigation, so Tab can walk through every command and then leave the menu open after focus moves elsewhere. That violates the expected ARIA menu interaction model and can leave the floating menu detached from the keyboard focus position.

The menu should close on Tab or Shift+Tab while allowing normal focus movement, and use a roving focus strategy so menu items are not independent sequential tab stops.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/work/IssuesPage.svelte",
      "line": 329,
      "summary": "Tab and Shift+Tab do not dismiss the open action menu, and its role=menuitem buttons remain sequential tab stops.",
      "suggestion": "Close the menu on Tab while preserving normal focus movement, and give menu items roving tabindex focus managed by the existing arrow-key handler."
    }
  ]
}
```
