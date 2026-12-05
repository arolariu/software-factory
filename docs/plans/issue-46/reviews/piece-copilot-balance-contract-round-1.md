# Review: `copilot-balance-contract`, round 1

The piece keeps request quota separate from AI credits, preserves the authenticated catalog path, and correctly returns `credits: null` because the pinned SDK does not expose an explicit account credit balance. Existing catalog behavior and token/account safeguards remain intact.

One contract defect remains:

- The AI-credit balance schema accepts contradictory states, so a payload can claim `unlimited: true` while also carrying a finite `limit`. That weakens validation before later rail code derives progress semantics from the DTO.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/shared/api/schemas.ts",
      "line": 207,
      "summary": "The credits schema accepts a balance with unlimited true and a finite limit, which is a contradictory state for a strict catalog contract.",
      "suggestion": "Represent credits as a discriminated union so unlimited balances require limit null, while finite balances require unlimited false and can retain a nullable limit. Add an invalid unlimited-with-finite-limit case to the schema tests."
    }
  ]
}
```
