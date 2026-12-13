# Review: add factory-merger, round 3

Reviewed commit `d9ec0c3751324479a0686950618bcc000809555f` against
`main`, isolating this piece from the previously accepted role consolidation.
The round-two finding is resolved: the skill starts synchronization, analyzes
and resolves conflicts, finishes the authorized synchronization, and only then
records the resulting local head. It compares the original live heads before
publication and the published head with its recorded result afterward.
The regression assertions cover that ordering.

The earlier lifecycle fixes remain intact. Preparation can start on a draft
pull request, resolver completion does not wait for the owner to merge, and
final-merge preconditions and post-merge verification remain distinct from
preparation. Repository-policy synchronization, semantic conflict handling,
validation and escalation retain the owner-controlled merge boundary.

Release seeding and the existing skill APIs include the new built-in; focused
tests cover parsing, release metadata, listings and selection in an existing
loadout role. No role schema, database constraint, run transition or provider
write path was changed. No blocking findings remain.

The preceding implementation session reported both focused Vitest groups,
`npm run check`, the build and the full test suite passing (3,194 passed,
3 skipped), with no CodeQL alerts. This review inspected the code and regression
assertions and did not rerun those commands. The round-three change is limited
to this review file.

```json
{
  "schemaVersion": 2,
  "pieceId": "add-factory-merger",
  "round": 3,
  "headSha": "d9ec0c3751324479a0686950618bcc000809555f",
  "verdict": "approve",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "builtInSkills registers factory-merger through the existing parsed, versioned release seed path; module and HTTP tests assert release metadata and Settings/API listings."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "The skill covers policy-based sync, both-side conflict analysis, validation, escalation and owner-merge verification. Result-head recording now follows conflict resolution and synchronization completion, with ordering assertions."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "The Never section explicitly prohibits force-pushing the base, bypassing required checks and discarding unrelated or uncommitted changes."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "Only the built-in and scoped tests implement the piece; no schema, transition or provider-write changes occur. The loadout test selects merger in the implementer role while retaining exactly three roles."
    }
  ],
  "findings": []
}
```
