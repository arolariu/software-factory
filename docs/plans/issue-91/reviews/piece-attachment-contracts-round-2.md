# Review: `attachment-contracts`, round 2

The image-decoder fix added robust server-side validation, but the original
piece still exposes a second shared validator that accepts structurally
plausible yet undecodable payloads. The decoded implementation currently has
no production caller, so later upload code can continue to call the weaker
contract and violate the acceptance criterion.

The attachment effect's idempotency key also cannot distinguish different
image bytes. Metadata equality alone allows one request id to be reused with a
different screenshot of the same MIME, size and sanitized name.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/shared/attachments.ts",
      "line": 188,
      "summary": "The exported shared validator still accepts payloads that are not decodable, while the strict decoder-backed validator is isolated and unused by production code.",
      "suggestion": "Replace or retire the shared full-validation API. Keep browser-safe checks explicitly preflight-only and ensure the server attachment boundary uses one exported decoder-backed validator; add tests proving the public server contract rejects the same malformed fixtures."
    },
    {
      "severity": "medium",
      "path": "src/server/repositories/attachment-effects.ts",
      "line": 79,
      "summary": "Idempotent reservation compares metadata but not image bytes, so a reused request id can represent different screenshots with identical MIME, size and filename.",
      "suggestion": "Compute a digest of the validated bytes, persist the bounded digest in the attachment effect, and include it in NewAttachmentEffect equivalence checks before reuse, reconciliation or provider writes."
    }
  ]
}
```
