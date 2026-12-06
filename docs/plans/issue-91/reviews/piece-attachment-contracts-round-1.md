# Review: `attachment-contracts`, round 1

The piece stays within scope and adds the shared contracts, bounded migration,
repositories-owned effect store, state guards, documentation and focused
tests. Most acceptance checks are covered.

## Finding

The image validator accepts container/signature shells without proving that the
encoded image data is valid. This violates the requirement to reject spoofed
or otherwise invalid image content. For example, the accepted PNG test fixture
has an IDAT payload that is not a valid zlib stream and incorrect CRCs, while
the implementation reads chunk boundaries and never validates either. The
JPEG, GIF and WebP branches similarly rely on selected structural markers
without decoding or integrity-checking their image payloads.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/shared/attachments.ts",
      "line": 95,
      "summary": "Malformed or spoofed image payloads can pass signature and container checks as valid PNG, JPEG, GIF or WebP data.",
      "suggestion": "Validate the encoded image payload and required integrity data, not only headers and chunk boundaries. Use a robust decoder/validator (or equivalent format-specific checks) and add positive real fixtures plus malformed CRC, compression-stream, frame and chunk cases for every accepted format."
    }
  ]
}
```
