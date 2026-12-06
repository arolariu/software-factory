# Review: track remediation outcome

The two stop-path findings from round three remain in the current implementation.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/engine.ts",
      "line": 385,
      "summary": "A stopping run reconciles uncertain effects before entering the stop phase. Repeated rate limits when looking up an uncertain remediation comment prevent the session from being tracked or detached.",
      "suggestion": "Bypass or bound reconciliation for stopping runs so the stop phase can track the task or record a clean detach without retrying the write. Cover a rate-limited uncertain comment lookup."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/engine.ts",
      "line": 263,
      "summary": "During stop, observations of a running remediation task discard its model and measured usage. If the task later disappears or access is lost, detachment loses measurements already observed during stop.",
      "suggestion": "Persist the running task's model, provider state and measured usage before continuing to wait. Test that a later detach retains the last measurement."
    }
  ]
}
```
