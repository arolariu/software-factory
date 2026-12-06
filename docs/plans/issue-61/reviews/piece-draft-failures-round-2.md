# Review: piece `draft-failures`, round 2

The round-1 zero-length title, body and label finding is fixed: each now reaches its precise `EMPTY_*` result, and regressions cover both zero-length and whitespace-only values. The success shape, strict all-or-nothing validation, message mapping and retry eligibility otherwise remain within the approved scope.

Timeouts that report `The operation was aborted due to timeout` with a `TimeoutError` name are still classified as cancellation. Generic abort matching runs before timeout recognition, so this real repository timeout shape gets cancellation guidance instead of timeout guidance.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/shared/work-item-draft.ts",
      "line": 57,
      "summary": "Timeout DOMExceptions whose message says \"aborted due to timeout\" match cancellation before the classifier checks TimeoutError.",
      "suggestion": "Classify explicit timeout names, statuses and timeout messages before generic abort/cancellation matching, while continuing to treat intentional AbortError values as cancellation; add the repository's timeout DOMException shape as a regression test."
    }
  ]
}
```
