# Review: Add the centralized frontend visual-evidence policy, round 3

The round-1 and round-2 findings are addressed. Two HTML/Markdown edge cases
remain: valid image tags can be truncated at `>` inside a quoted attribute, and
HTML whitespace entities can masquerade as meaningful descriptions.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/identity/visual-evidence-policy.ts",
      "line": 48,
      "summary": "The img regular expression stops at a > inside a quoted attribute, so a valid image tag can lose its src and be rejected with MISSING_TARGET.",
      "suggestion": "Read img elements from quote-aware HTML tag ranges rather than terminating tags at the first >, and add a regression test with > inside alt text."
    },
    {
      "severity": "medium",
      "path": "src/server/identity/visual-evidence-policy.ts",
      "line": 123,
      "summary": "cleanText retains HTML entities such as &nbsp;, allowing entries with no visible description to pass the letter-or-number check.",
      "suggestion": "Decode supported HTML entities or remove entity syntax before checking descriptive text, and test whitespace or other invisible-only entities."
    }
  ]
}
```
