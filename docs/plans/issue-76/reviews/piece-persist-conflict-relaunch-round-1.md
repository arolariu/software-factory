# Review: persist conflict attempts and admit an idempotent re-launch action

The persistence, DTO and admission pieces cover the request receipt,
attempt ordering, merger attribution and bounded history. However, this
piece also connects the accepted request to the resolver orchestration so the
engine can post a fresh resolver request immediately. That external-write work
is explicitly assigned to `run-guided-conflicts`, while this piece says not to
post a resolver request.

## Verdict

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/github-managed/conflicts.ts",
      "line": 490,
      "summary": "This piece consumes the owner retry in the conflict orchestrator and gives the resolver a fresh comment subject, causing the accepted action to post an external resolver request before the later orchestration piece.",
      "suggestion": "Keep this piece limited to durable admission, state reset and run-detail projection. Move owner-attempt activation, resolver subject generation, provider attribution and completion into run-guided-conflicts, with its prompt and external-write tests."
    }
  ]
}
```
