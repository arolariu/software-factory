# Review: add factory-merger, round 2

The round-one fixes allow draft or not-yet-green pull requests to enter
preparation, separate resolver completion from the owner's merge, and add
explicit escalation for unexpected head movement. The built-in remains
available through the existing skill store and loadouts.

The new head-tracking sequence still needs correction for a synchronization
that encounters conflicts. The previous implementation session reported the
focused suites, full tests, build and type checks passing; this review did not
rerun them.

```json
{
  "schemaVersion": 2,
  "pieceId": "add-factory-merger",
  "round": 2,
  "headSha": "a7ab8850d82dc10053eb89fdaec48fd7ed909c0a",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "The release seed list registers the parseable built-in; capability module and Settings/API tests cover its listing."
    },
    {
      "index": 2,
      "status": "fail",
      "evidence": "Head tracking records the synchronization result before conflict resolution, so a conflicted merge or rebase cannot yet supply the final expected head for the later recheck."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "The skill forbids force-pushing the base, bypassing required checks and discarding unrelated or uncommitted changes."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "The piece changes the built-in and scoped tests, not role schemas or orchestration; the loadout test selects merger in the implementer role."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/server/capabilities/builtins.ts",
      "line": 147,
      "summary": "The expected result SHA is recorded before synchronization conflicts are resolved.",
      "suggestion": "Record the original base and PR heads before starting, resolve conflicts and finish the authorized synchronization first, then record its actual resulting head as the expected own update before comparing it with the live PR head. Add a regression assertion for the conflicted synchronization sequence."
    }
  ]
}
```
