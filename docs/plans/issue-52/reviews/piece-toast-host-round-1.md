# Review: `toast-host` (round 1)

The piece stays within the approved scope. The shell owns a reusable toast queue and bottom-right host outside the keyed route content, so independent notifications survive portal navigation. Each toast has a separate timer, explicit dismissal does not invoke activation, and activation removes the entry before calling its handler to prevent duplicate pointer or keyboard activation.

The host uses a persistent polite live region, native buttons for activation and dismissal, visible focus styling, and pauses auto-dismissal while a toast is hovered or focused. Existing settings status and alert markup is unchanged. Focused toast and shell tests cover concurrent entries, timers, dismissal, pointer/Enter/Space activation, single-shot behavior, route lifetime, and focused-toast timer behavior.

No acceptance-check failures or actionable defects were found. `npm run check` and the focused browser tests pass.

```json
{
  "verdict": "approve",
  "findings": []
}
```
