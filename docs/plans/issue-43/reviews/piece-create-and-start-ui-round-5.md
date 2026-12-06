# Review: Add create and start actions and dialog

The final implementation meets the piece's scope and acceptance checks. Default and custom create-and-start actions reuse the existing validation, model catalog, defaults and start helper; the native dialog is labelled, modal, Escape-cancellable and restores focus. Submission is guarded, all actions are disabled while busy, and cancellation creates no work item.

The retained chained-start state prevents the ordinary launcher from bypassing its selected options and request id. Confirmed starts require a valid `planning` receipt with an opaque run id, while failures keep the created issue and retry the exact start body without recreating it. Focused browser coverage exercises success, cancellation, validation, re-entry, and both failure boundaries.

```json
{
  "verdict": "approve",
  "findings": []
}
```
