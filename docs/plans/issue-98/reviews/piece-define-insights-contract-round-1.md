# Review: define-insights-contract

The shared window extraction preserves the 13 existing Overview options and the 7-day fallback. Boundary and wire-schema tests cover every required edge value, invalid query values, and the fixed bucket metadata.

One typed-contract defect remains: the generated cost-bucket tuple widens its members to `TSchema` through an unsafe cast, so `ApiDto<'insights'>['costBuckets'][number]` is `unknown`. The later UI/server pieces would need unsafe casts to consume documented bucket fields, contrary to the requirement for typed contracts.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/shared/api/schemas.ts",
      "line": 191,
      "summary": "The Insights bucket tuple loses the static object types for its four bucket entries.",
      "suggestion": "Build the four TypeBox bucket schemas without widening their elements to TSchema, preserving each tuple member's object shape so ApiDto<'insights'> exposes id, label, minimumCredits, and maximumCreditsExclusive with concrete types."
    }
  ]
}
```
