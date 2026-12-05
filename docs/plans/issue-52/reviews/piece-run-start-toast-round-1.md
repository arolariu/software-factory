# Review: `run-start-toast` (round 1)

The piece stays within the approved scope. `RunLaunch`, shared by the Issues page and repository workbench, publishes one toast only after a current response confirms the `planning` state. The message includes the issue reference and title, a safe returned identifier preserves the existing callback and creates an encoded `/runs/<id>` activation through the shell navigation port, and a confirmed response without a safe identifier still produces a non-activating toast.

Pending, refused, stale and non-`planning` responses do not publish success feedback. The existing toast host removes an entry before activation, so click, Enter and Space navigate once. Queue entries and their immutable callbacks remain independent for rapid starts. Legacy single-task and work-item creation paths are unchanged.

Focused coverage includes both valid and missing/unsafe identifiers, pointer and keyboard activation, pending/failure behavior, and rapid independent destinations. The implementation's targeted launcher/toast/shell and Issues/workbench suites passed, as did `npm run check`.

No acceptance-check failures or actionable defects were found.

```json
{
  "verdict": "approve",
  "findings": []
}
```
