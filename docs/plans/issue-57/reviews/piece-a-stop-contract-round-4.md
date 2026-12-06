# Piece `a-stop-contract` review — round 4

The previous two stop-availability findings remain unresolved, and the current transition logic exposes one additional way to overwrite persisted owner intent while a run is already stopping.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/commands.ts",
      "line": 191,
      "summary": "Draft and Close stops still perform live branch hydration and can be blocked by provider access even though they do not need the branch.",
      "suggestion": "Perform the live branch lookup only when disposition is Abandon; persist Draft and Close without provider I/O."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/commands.ts",
      "line": 194,
      "summary": "Abandon still rejects a verified missing legacy PR, so the run remains active instead of completing the stop.",
      "suggestion": "Allow Abandon to persist with a null branch snapshot when the PR is verified absent, leaving that absence as a safe post-stop no-op."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/commands.ts",
      "line": 203,
      "summary": "A new request id can overwrite the selected stop disposition and cleanup state while the run is already stopping.",
      "suggestion": "Reject a non-replay stop request once state is stopping before calling recordStop, preserving the original owner intent."
    }
  ]
}
```
