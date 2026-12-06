# Capture and hydration review

The implementation adds bounded background hydration and checkpoint capture, but task switching and recovery of existing stage boundaries need correction.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "src/server/runs/github-managed/copilot-sessions.ts",
      "line": 100,
      "summary": "A tentative prior task is checkpointed as the new pass even when GitHub later starts a different task.",
      "suggestion": "Do not retain a stage cost for a tentative prior task before take-up is established, or reconcile it when the row switches tasks. Cover the existing completed-old-task-then-new-task scenario with increasing cumulative usage: otherwise an old task's late usage is attributed to the new stage and remains alongside the actual new-task checkpoint."
    },
    {
      "severity": "high",
      "path": "src/server/runs/hydrate-costs.ts",
      "line": 74,
      "summary": "Pre-checkpoint reused tasks cannot be backfilled even when persisted session samples establish the earlier boundary.",
      "suggestion": "Recover trustworthy historical boundaries from the persisted run-session source, usage and observation timing before hydrating the latest pass. For example, a planner sample of 1 credit observed before an implementation pass and a later cumulative sample of 2 credits can preserve both stages; currently the missing prior checkpoint makes hydration skip the task entirely. Keep genuinely unprovable splits unmeasured."
    }
  ]
}
```
