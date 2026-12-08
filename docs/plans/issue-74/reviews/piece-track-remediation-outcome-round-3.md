# Review: track remediation outcome

The normal and previously reported recovery paths have focused coverage, but
stop can still be delayed indefinitely and can lose observed usage.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/engine.ts",
      "line": 385,
      "summary": "A stopping run reconciles uncertain effects before entering the stop phase. If lookup of an uncertain remediation comment keeps returning rate limits, reconciliation throws on every tick and the session is never detached or tracked to completion.",
      "suggestion": "Bypass or bound reconciliation for stopping runs so the stop phase can record a clean detach without retrying the write. Add a stop regression with a rate-limited uncertain comment lookup."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/engine.ts",
      "line": 263,
      "summary": "While stopping, a tracked remediation task that is still running is polled but its model and measured usage are discarded. If the task subsequently disappears or access is lost, the run detaches without aggregating usage already observed during stop.",
      "suggestion": "Persist model, provider state and measured usage from running task observations before continuing to wait, and test that a later detach retains the last measurement."
    }
  ]
}
```
