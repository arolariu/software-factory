# Review: Add the centralized frontend visual-evidence policy

The piece covers frontend-label classification, section extraction, both image
syntaxes, structured problems, and the draft/completion split. Three validation
gaps prevent the acceptance checks from being reliable: non-attributes can be
treated as `alt` and `src`, punctuation-only text counts as a description, and
placeholder sides are not tied to their Before/After labels.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/identity/visual-evidence-policy.ts",
      "line": 48,
      "summary": "The HTML attribute regular expression matches suffixes in data-alt and data-src, so an img without a real alt or src can pass validation even though it is not an accessible renderable image.",
      "suggestion": "Require a whole attribute name preceded by whitespace (or otherwise parse the tag attributes) so only the actual alt and src attributes are accepted, and add tests for data-alt/data-src."
    },
    {
      "severity": "medium",
      "path": "src/server/identity/visual-evidence-policy.ts",
      "line": 194,
      "summary": "cleanText retains punctuation and describe only checks for a non-empty result, so alt text or captions such as 'Before: !!!' count as descriptive evidence.",
      "suggestion": "Require descriptive text to contain at least one letter or number after labels and formatting are removed, and add punctuation-only cases."
    },
    {
      "severity": "medium",
      "path": "src/server/identity/visual-evidence-policy.ts",
      "line": 165,
      "summary": "Any recognized placeholder is marked independently of its entry label, so swapped placeholders or two BEFORE_SCREENSHOT_URL values labeled Before and After pass draft validation.",
      "suggestion": "Track the placeholder side and require a Before-labeled entry to use BEFORE_SCREENSHOT_URL and an After-labeled entry to use AFTER_SCREENSHOT_URL, with tests for swapped and duplicated placeholders."
    }
  ]
}
```
