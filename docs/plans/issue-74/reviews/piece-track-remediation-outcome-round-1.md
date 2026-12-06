# Review: track remediation outcome

The normal success and failure paths record lifecycle activity, but terminal
observation on stop, the completion head check, and stored review text need
attention before this piece meets its acceptance checks.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/engine.ts",
      "line": 234,
      "summary": "Stopping a tracked remediation polls its task but discards the terminal state, model and usage. Usage first reported at completion is therefore not aggregated, and a failed or completed task leaves the round and activity reporting only that remediation started.",
      "suggestion": "Persist the tracked task's terminal observation, including model and measured or unmeasured usage, and record its remediation outcome before retiring it. Record a clean detach when no task is associated, and test both cases."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/github-managed/pieces.ts",
      "line": 135,
      "summary": "A remediation can be marked failed after a successful push if the push and task completion occur between the tick's pull read and task observation. The completion check compares against the earlier pull snapshot instead of the head at completion.",
      "suggestion": "Refresh the pull after observing a terminal task before deciding whether remediation changed the head, and cover a push between the initial pull read and the terminal observation."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/github-managed/pieces.ts",
      "line": 449,
      "summary": "The round verdict persists inline review comment bodies as finding summaries, contrary to the outcome acceptance check requiring round and activity reporting without stored review prose.",
      "suggestion": "Persist only bounded non-prose outcome metadata and counts for the native review; keep the review text transient for the fix pass and test that it is absent from stored round and activity records."
    }
  ]
}
```
