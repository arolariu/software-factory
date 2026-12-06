# Review: Require visual evidence in generated and created work items, round 2

Round 1's HTML parsing and entity-cleanup issues are addressed in the policy.
One integration-order issue remains: the draft and create paths validate after
neutralization has altered ampersands, which can make invisible entity-only
description and capture text appear meaningful.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/identity/portal.ts",
      "line": 230,
      "summary": "Create validation runs after neutralization inserts a zero-width character into HTML entity references, so invisible descriptions and capture instructions can pass the visual-evidence checks and be published.",
      "suggestion": "Validate the original title/body/labels before neutralization, then neutralize accepted text before the provider write. Apply the same ordering to parsed AI drafts and optionally recognize neutralized entity forms defensively."
    }
  ]
}
```
