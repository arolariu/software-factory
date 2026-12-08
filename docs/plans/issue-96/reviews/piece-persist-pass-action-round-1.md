# Review: persist-pass-action

The persistence, receipt and projection paths are present, but admission and
serialization leave the availability checks incomplete and can stall other runs.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/module.ts",
      "line": 262,
      "summary": "A pass requested during an active merge can be accepted after the merge fails.",
      "suggestion": "Reject new pass requests while the merge is active, while still replaying an existing receipt first. Add a test that submits a pass during an in-flight merge that subsequently fails, and verifies that no pass is created."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/commands.ts",
      "line": 63,
      "summary": "Pass admission and availability ignore whether runs are currently offered on the connection.",
      "suggestion": "Include the current run capability availability in the admission and detail projection. Test disabling team runs while a run is ready, before the engine parks it, and verify that no new pass is accepted."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/module.ts",
      "line": 262,
      "summary": "A pass admission holds the engine-wide lock during the live GitHub read, blocking unrelated runs.",
      "suggestion": "Coordinate admission and merge per run without holding the global worker lock across the provider read. Test that a delayed pass read does not block another run's worker tick or merge."
    }
  ]
}
```
