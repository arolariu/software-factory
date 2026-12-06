# Review: Require visual evidence in generated and created work items

The generation prompt, correction turn, manual publication gate, stable problem
mapping, draft preservation, documentation, and focused tests cover the
piece's integration paths. The shared parser becomes authoritative here, but
two existing edge cases can now incorrectly reject valid HTML evidence or
accept invisible descriptions during drafting.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/identity/visual-evidence-policy.ts",
      "line": 49,
      "summary": "The img regular expression terminates at a > inside a quoted attribute, so valid HTML evidence loses its remaining attributes and fails publication validation with missing labels or targets.",
      "suggestion": "Use the existing quote-aware HTML tag ranges to parse complete img tags, and add a create/draft regression with > inside alt text."
    },
    {
      "severity": "medium",
      "path": "src/server/identity/visual-evidence-policy.ts",
      "line": 139,
      "summary": "cleanText preserves HTML entity names, so invisible entities such as &nbsp; can satisfy both description and capture-instruction checks even though reviewers see no text.",
      "suggestion": "Decode or remove HTML entities before the letter-or-number checks, and add cases for whitespace/invisible-only entities in alt text and captions."
    }
  ]
}
```
