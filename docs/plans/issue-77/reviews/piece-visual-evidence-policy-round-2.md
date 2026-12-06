# Review: Add the centralized frontend visual-evidence policy, round 2

Round 1's HTML attribute, descriptive-text, and placeholder-side findings are
addressed. One parser gap remains: Markdown image syntax inside an HTML
attribute is counted as a separate rendered image, so a single `<img>` can
falsely satisfy the two-screenshot requirement.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/identity/visual-evidence-policy.ts",
      "line": 154,
      "summary": "The Markdown image parser runs across HTML tags, so image-like text inside an img attribute can be counted as a second screenshot even though only one image renders.",
      "suggestion": "Mask or exclude HTML tag ranges before scanning for Markdown images, or reject Markdown matches that overlap an HTML tag. Add a regression test using data-note or another img attribute containing Markdown image syntax."
    }
  ]
}
```
