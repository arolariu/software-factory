# Review: document remediation loop

The failure-policy documentation is aligned, but the required coverage
acceptance check remains unmet.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/persistence/migrations.test.ts",
      "line": 306,
      "summary": "The latest npm run coverage fails because two migration tests expect schema version 18 while migrate applies version 19. The separately run UI coverage previously reported six test failures.",
      "suggestion": "Resolve the coverage failures in their appropriate scope and rerun the complete coverage command on the pinned Node version without weakening the coverage thresholds."
    }
  ]
}
```
