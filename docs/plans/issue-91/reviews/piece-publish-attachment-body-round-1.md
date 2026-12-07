# Review: `publish-attachment-body`, round 1

The receipt and preview flow has integration coverage, but the container build,
large-image preview and Markdown binding have gaps. This is a backend-only piece;
visual before-and-after evidence does not apply.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": ".containerignore",
      "line": 24,
      "summary": "The container build context excludes the new attachment limits and publication modules even though production code imports them.",
      "suggestion": "Allowlist src/shared/attachment-limits.ts and src/server/repositories/attachment-publication.ts, plus the new test file, and verify the Containerfile checks and build."
    },
    {
      "severity": "medium",
      "path": "src/server/repositories/attachment-github.ts",
      "line": 444,
      "summary": "Preview checks the path through the contents API using the default JSON media type, which GitHub does not support for files between 1 and 100 MB. Allowed screenshots above 1 MB therefore cannot be reliably verified or previewed.",
      "suggestion": "Use the supported object media type for the pinned path check, or an equivalent verified tree lookup, and cover a larger-than-1-MB image with a provider response matching GitHub's documented behavior."
    },
    {
      "severity": "medium",
      "path": "src/server/repositories/attachment-publication.ts",
      "line": 86,
      "summary": "An image nested in another image's alt text is counted as a rendered receipt: ![![screen](receipt-url)](https://example.com/other.png) passes binding but renders the outer image instead.",
      "suggestion": "Count only image nodes that actually render as images, not nested alt-text tokens, and test that this body cannot satisfy a receipt reference."
    },
    {
      "severity": "medium",
      "path": "src/server/repositories/attachment-publication.ts",
      "line": 95,
      "summary": "A code span or fenced code block containing a literal reserved-path URL is rejected even when no attachment is being referenced, breaking otherwise valid existing issue bodies.",
      "suggestion": "Distinguish literal code from rendered image destinations and allow code examples while continuing to reject unbound rendered attachment URLs."
    }
  ]
}
```
