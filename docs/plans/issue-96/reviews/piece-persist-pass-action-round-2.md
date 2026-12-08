# Review: persist-pass-action

The previous admission, capability and cross-run blocking findings are addressed.
However, equivalent pass retries can still fail receipt replay.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/commands.ts",
      "line": 37,
      "summary": "Receipt fingerprints depend on JSON property order, so an equivalent pass retry can be rejected as REQUEST_ID_REUSED.",
      "suggestion": "Fingerprint the additional-pass fields in a fixed order while preserving the exact prompt. Test retrying an accepted request with the same values and request id but reordered JSON properties, and verify one receipt and one history row."
    }
  ]
}
```
