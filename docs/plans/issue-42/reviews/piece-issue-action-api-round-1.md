# Review: issue-action-api, round 1

## Scope

This review checks the authenticated, CSRF-protected endpoint, shared request schema, portal integration, action/effect delegation, error mapping, idempotent responses, and confirmed snapshot updates for the seven issue actions.

## Findings

### A concurrent sync can overwrite a confirmed action

Issue actions and repository syncs update `repository_rows` independently. A sync can fetch the old issue list, the action can then patch the confirmed row, and the older sync can subsequently replace the whole source with its stale fetch. Because the old fetch is still marked current, a confirmed status change or close can disappear from the portal until another sync.

Actions and syncs need per-connection ordering, or the sync commit must detect/reapply confirmed effects created after the fetch baseline. A one-row patch is not sufficient when the whole source can be replaced later.

### Status mutation can remove unrelated labels added concurrently

The GitHub status path reads the full label list and then PATCHes the entire list with only the requested reserved status label. A non-status label added after the read and revision check but before the PATCH is silently removed. The accepted requirement that unrelated labels are preserved is therefore not guaranteed under an ordinary concurrent editor.

The provider should mutate only the reserved workflow labels through scoped add/remove operations, or otherwise use an operation that cannot clobber unrelated labels added concurrently.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/repositories/sync.ts",
      "line": 274,
      "summary": "An in-progress sync can commit a pre-action issue list after the endpoint patches the confirmed result, overwriting the action in a snapshot marked current.",
      "suggestion": "Serialize issue actions and syncs per connection, or make sync commit reapply confirmed effects newer than its fetch baseline instead of replacing the affected row with stale data."
    },
    {
      "severity": "medium",
      "path": "src/server/repositories/github.ts",
      "line": 266,
      "summary": "Status changes replace the complete GitHub label array from an earlier read, so an unrelated label added before the PATCH can be silently deleted.",
      "suggestion": "Use scoped operations to remove the other reserved workflow labels and add the selected one without replacing unrelated labels."
    }
  ]
}
```
