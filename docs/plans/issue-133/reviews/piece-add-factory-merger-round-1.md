# Review: add factory-merger

The new built-in is registered through the existing release seed path, appears
in the skill and Settings listings, and can be selected in the implementer
loadout without introducing another persisted role. The rendered skill retains
the shared section structure and explicitly prohibits the requested
destructive actions.

The merger guidance needs changes before approval. Its start and completion
conditions conflict with the resolver's position before the owner-controlled
merge, and it does not prescribe escalation for an unexpectedly changed head.
The prior implementation session reported both focused Vitest groups and
`npm run check` passing; this review did not rerun them.

```json
{
  "schemaVersion": 2,
  "pieceId": "add-factory-merger",
  "round": 1,
  "headSha": "de91c1cffa25c21bb11a32857ac357fdab8bd435",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "The skill is parsed and registered in builtInSkills; module, capability API and management tests cover release seeding and listings."
    },
    {
      "index": 2,
      "status": "fail",
      "evidence": "The skill gates conflict preparation on final-merge preconditions, gates resolver completion on a later owner merge, and omits the required stop on unexpected head movement."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "The Never section prohibits force-pushing the base, bypassing required checks and discarding unrelated or uncommitted changes."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "Only the six scoped built-in and test files changed in the piece; the loadout test selects merger in the existing implementer role."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/server/capabilities/builtins.ts",
      "line": 144,
      "summary": "Final-merge preconditions are required before conflict resolution can start.",
      "suggestion": "Allow synchronization and conflict preparation for a draft or not-yet-green pull request. Require review, non-draft status and green required checks at the appropriate final-merge boundary instead. ADR 0026 permits mark_ready as part of the owner merge, after conflict resolution."
    },
    {
      "severity": "high",
      "criterionIndex": 2,
      "path": "src/server/capabilities/builtins.ts",
      "line": 153,
      "summary": "Resolver completion requires the owner's final merge to have already happened.",
      "suggestion": "Complete the resolver after synchronization, conflict resolution and validation; make post-merge verification a separate follow-up when an owner-authorized merge actually occurs. ADR 0026 requires conflict resolution to finish before the owner is offered the merge action."
    },
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/server/capabilities/builtins.ts",
      "line": 149,
      "summary": "Rechecking the pull request head does not say to stop if it moved unexpectedly.",
      "suggestion": "Bind the work to the expected base and pull-request heads, distinguish the resolver's own expected update, and explicitly stop and escalate on an unexpected change before continuing. Add a regression assertion for that failure path."
    }
  ]
}
```
