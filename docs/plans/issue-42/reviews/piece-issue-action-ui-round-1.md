# Review: issue-action-ui, round 1

## Scope

This review checks the final Issues-page controls, permissions, keyboard behavior, dialogs, optimistic updates, rollback, close removal, authoritative refresh handling, and browser coverage.

## Findings

### Stale overlays can restore revoked triage capability

An action overlay replaces the complete latest snapshot row when the issue revision still matches the revision the overlay was based on. GitHub write capability can change without changing the issue revision, so a fresh row that says triage is unavailable can be replaced by an older action response that says it is available. The owner then keeps seeing enabled controls that contradict the latest capability result.

Overlay application must preserve current capability metadata, or clear the overlay when the latest snapshot's triage capability differs. A browser regression should cover the same revision with newly revoked capability.

### The actual read-only reason is not explained

The GitHub provider emits `ISSUES_NOT_PERMITTED` when installation Issues permission is absent, but the UI does not recognize that reason. It falls through to an “unrecognized reason” message rather than explaining that write access is required.

Map `ISSUES_NOT_PERMITTED` to an actionable read-only explanation and render it in browser coverage.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/work/IssuesPage.svelte",
      "line": 131,
      "summary": "An action overlay can replace a fresh same-revision row whose triage capability was revoked with the overlay's stale available capability, re-enabling controls.",
      "suggestion": "Preserve the latest snapshot row's triage capability when applying an overlay, or discard the overlay when capability metadata changed; add same-revision revocation coverage."
    },
    {
      "severity": "medium",
      "path": "src/web/work/IssuesPage.svelte",
      "line": 240,
      "summary": "The provider's ISSUES_NOT_PERMITTED reason is not mapped, so read-only GitHub rows show an unrecognized reason instead of a write-access explanation.",
      "suggestion": "Handle ISSUES_NOT_PERMITTED like WRITE_ACCESS_REQUIRED and add browser coverage for the provider-emitted reason."
    }
  ]
}
```
