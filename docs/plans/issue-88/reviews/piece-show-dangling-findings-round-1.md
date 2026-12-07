# Review: dangling findings visibility

The optional projection and recovery labels are in place, but the following
cases hide review evidence or misdescribe a recovery outcome. Screenshots were
waived in the requester's implementation guidance.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/reads.ts",
      "line": 79,
      "summary": "A posted review with a stored verdict is omitted from per-pass evidence.",
      "suggestion": "Project posted rounds with verdicts as well as concluded and followed-up rounds. While checks or a fix mention are pending, the current verdict is stored as posted, but the latest-review projection strips its statuses, so its pass and addressed/unaddressed/unknown classifications are not shown."
    },
    {
      "severity": "medium",
      "path": "src/web/runs/RunView.svelte",
      "line": 229,
      "summary": "Historical unresolved findings disappear from the compact view when the new server supplies legacy review passes.",
      "suggestion": "Preserve the existing finding evidence when pass-limit or status metadata is absent, showing its status as unknown rather than assuming it is unaddressed. The server now emits reviewPasses for concluded legacy verdicts, which lack passLimitReached, so the new branch returns an empty list instead of the previously displayed findings."
    },
    {
      "severity": "medium",
      "path": "src/web/runs/run-detail-model.ts",
      "line": 12,
      "summary": "The no-op label says there were no findings even when findings existed but were ineligible for recovery.",
      "suggestion": "Use a label such as 'no eligible findings' or 'no action needed'. The recovery code also records no_op for addressed or unknown findings and for findings on non-final passes, so 'no findings' contradicts the evidence shown alongside it."
    }
  ]
}
```
