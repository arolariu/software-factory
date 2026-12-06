# Review: issue-action-ui, round 2

## Scope

This round rechecks the grouped row controls, capability states, optimistic/authoritative updates, dialogs, keyboard focus, pending state, and viewport menu behavior after the round-1 fixes.

## Findings

No significant problems remain.

## Verification

- Write-capable open GitHub rows expose all seven grouped actions; unsupported, closed, and read-only rows are disabled with actionable explanations.
- Status actions update in place, close actions remove rows, failed actions roll back, and authoritative refreshes supersede stale action overlays without re-enabling revoked capability.
- Duplicate-of has focus, labels, syntax/self/server validation, cancellation, and pending protection; close actions require confirmation.
- Keyboard navigation, disabled pending controls, error announcements, dialog focus, and post-close focus restoration are covered by browser tests.
- Action menus use viewport-clamped fixed positioning and remain visible in single-row, lower-row, and narrow/scrolling layouts.
- Focused WorkPages browser tests pass on Node 24.22.3 and the TypeScript/Svelte checks are clean.

```json
{
  "verdict": "approve",
  "findings": []
}
```
