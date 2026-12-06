# Review: `rail-credits-integration`, round 1

The integration uses the existing Copilot account list and account catalog operation, with the established default-account-then-first-account selection rule. It refreshes after Settings changes the default account, coalesces duplicate catalog reads and versions both account-list and credit requests so late responses cannot replace the current selection.

No-account, SDK/catalog failure and unreported-balance states remain local to the rail as a muted unavailable display. The credits section remains directly below the unchanged repository/account summary, and browser coverage verifies switching, failures, stale responses and the constrained rail layout. Full server, browser, type and production-build checks passed.

```json
{
  "verdict": "approve",
  "findings": []
}
```
