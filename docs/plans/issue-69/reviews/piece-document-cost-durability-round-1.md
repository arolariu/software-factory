# Cost durability documentation review

The documentation covers checkpoint ownership, attribution and recovery, but the restart description misstates candidate selection and the reported coverage results do not meet the acceptance check.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "docs/superpowers/specs/2026-11-29-run-engine-design.md",
      "line": 131,
      "summary": "The restart description incorrectly limits hydration candidates to sessions with incomplete checkpoints.",
      "suggestion": "Describe the actual selection order: missing measurements first, followed by active and then inactive sessions with measurements, up to the shared limit. Correct the same restriction in the restart diagram; run-store.ts selects all three groups."
    },
    {
      "severity": "medium",
      "path": "package.json",
      "line": 15,
      "summary": "The required coverage acceptance check is not clean.",
      "suggestion": "Restore and demonstrate the required coverage checks before approval. The implementation report records server branch coverage at 94.42%, below the configured 95% threshold; a separate UI coverage run also reported seven failing tests."
    }
  ]
}
```
