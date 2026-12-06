# Review: Apply merger to conflict resolution

The resolver reservation uses the pinned merger, and the existing observation
path can replace it with a provider-reported model. Conflict orchestration and
the owner merge boundary remain unchanged. Two attribution issues remain:
new runs do not consistently fall back to their pinned implementer, and the
overview can misidentify an unreported model as GitHub's choice.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/runs/capabilities.ts",
      "line": 197,
      "summary": "An unset or unavailable merger does not fall back to the admitted run's implementer.",
      "suggestion": "Resolve the fallback against the implementer actually pinned on the run. GitHub-managed admission pins implementer to auto but currently pins the catalog default as merger; cover unset and unavailable settings through admission and conflict entry."
    },
    {
      "severity": "medium",
      "path": "src/server/runs/control-room.ts",
      "line": 521,
      "summary": "The overview labels the configured merger as picked by GitHub even when the provider reports no model.",
      "suggestion": "Preserve attribution provenance for resolver sessions and distinguish the initial merger pin from a provider-reported model in model usage. Add coverage for a resolver task with usage but no reported model and for a later provider report."
    }
  ]
}
```
