# Review: Add durable custom instructions to run start

The piece now meets its scope and acceptance checks. The start-run schema and persistence layer agree on the 4,000-character bound and both reject embedded NULs. Custom instructions are trimmed and persisted with the admitted run, participate in request replay identity, and reach both factory-managed and GitHub-managed planner starts and follow-up planning turns as labelled supplemental guidance.

Mandatory Software Factory planning rules remain authoritative, default starts omit the guidance, and custom instructions do not enter run activity, run events, or run-detail DTOs. The forward migration, store mapping, schema checks, capability admission and focused planner tests cover the requested behavior, including NUL and Unicode boundaries.

```json
{
  "verdict": "approve",
  "findings": []
}
```
