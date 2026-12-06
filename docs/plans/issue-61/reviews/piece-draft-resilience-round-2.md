# Review: piece `draft-resilience`, round 2

The delayed-factory cleanup and startup timer race from round 1 are fixed: a late-created runtime is force-stopped without being started or read, and wall-clock deadline checks run after creation and startup. The remaining retry, parsing, no-tools and non-retryable paths otherwise match the approved piece.

The absolute-deadline invariant is still incomplete at the final operation boundary. `read(client)` is raced with `remaining() + 1`, and there is no post-resolution wall-clock check. A provider completion at the deadline can therefore beat the wrapper timer and be accepted just beyond the deadline. The analogous draft turn path can likewise resolve from its local timeout race without checking the shared deadline after the await.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/identity/copilot-runtime.ts",
      "line": 65,
      "summary": "The final runtime read uses remaining plus one millisecond and has no post-await wall-clock deadline check, allowing completion at or just beyond the absolute deadline.",
      "suggestion": "Race the read with the exact remaining duration and check the absolute deadline immediately after it resolves; apply the same post-resolution check to draft turns so a boundary completion cannot return a successful proposal."
    }
  ]
}
```
