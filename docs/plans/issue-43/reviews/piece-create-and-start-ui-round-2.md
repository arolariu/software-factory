# Review: Add create and start actions and dialog

The fixed flow meets the piece's scope and acceptance checks. The retained chained-start state suppresses the ordinary launcher, and successful starts now require a valid `planning` receipt before clearing retry state. Default and custom actions share the existing form validation, use the run-options catalog and defaults, and preserve the exact start request for owner retries.

The native dialog provides labelled fields, focus restoration and Escape cancellation. Focused browser coverage exercises both success flows, cancellation, native validation, duplicate submission, both failure boundaries, launcher suppression and unconfirmed receipts.

```json
{
  "verdict": "approve",
  "findings": []
}
```
