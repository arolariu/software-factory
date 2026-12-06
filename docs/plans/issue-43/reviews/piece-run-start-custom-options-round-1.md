# Review: Add durable custom instructions to run start

The piece otherwise preserves the existing model/default selection, fingerprints custom instructions through the existing `startRequestId` replay mechanism, persists them for later planning, fences them as supplemental owner guidance, and keeps them out of run-detail DTOs and activity. The migration and focused tests cover ordinary admission, persistence and planner use.

## Findings

The bounded-text contract is incomplete for strings containing an embedded NUL. SQLite's `length()` stops at the first NUL, so `"\u0000"` is rejected as length zero even though the TypeBox schema accepts it, while a long string prefixed with NUL can bypass the database's 4,000-character `CHECK`. A browser-supplied value can therefore make an otherwise valid run fail at persistence, and direct store callers do not receive the same bound.

Reject NUL in the shared `startRun.customInstructions` schema and enforce `instr(custom_instructions, char(0)) = 0` in the migration's constraint. Add tests for NUL-bearing values and a Unicode boundary case to keep the wire and storage contracts aligned.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/persistence/20261204184200-runs-custom-instructions.sql",
      "line": 2,
      "summary": "SQLite length checks stop at embedded NULs, so the persisted 4,000-character bound can be bypassed and schema-valid input can fail storage.",
      "suggestion": "Reject NUL at the shared schema boundary, add instr(custom_instructions, char(0)) = 0 to the database CHECK, and test NUL and Unicode boundary inputs."
    }
  ]
}
```
