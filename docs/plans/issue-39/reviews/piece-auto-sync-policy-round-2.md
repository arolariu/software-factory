# Review: `auto-sync-policy`, round 2

The desktop finding from round 1 is fixed: the sidecar parses and validates the same policy, before `startServer()` opens Factory data, and has focused failure coverage. The default, documented disable path, cooldown validation, repository-service injection and manual Sync path otherwise meet the piece's scope.

Two configuration validation/startup gaps remain:

- The boolean parser indexes an ordinary object. Inherited keys such as `constructor`, `toString` and `__proto__` pass the undefined check and produce a non-boolean `enabled` value instead of rejecting invalid configuration.
- The isolated Copilot portal-trial entry point calls `startServer()` directly without parsing or passing the policy. It therefore ignores the documented environment configuration and accepts invalid values by falling back to the default.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/repositories/sync.ts",
      "line": 52,
      "summary": "The ordinary-object lookup accepts inherited keys such as constructor, toString and __proto__ as enabled policy values, so invalid configuration is not rejected.",
      "suggestion": "Parse the enabled value with an explicit switch, a Map or a null-prototype table, and require the selected value to be boolean."
    },
    {
      "severity": "medium",
      "path": "src/server/tasks/copilot-portal-trial.ts",
      "line": 42,
      "summary": "The portal-trial entry point starts the server without parsing or passing the documented automatic-Sync environment policy.",
      "suggestion": "Parse FACTORY_REPOSITORY_AUTO_SYNC and FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS at the portal-trial startup boundary and pass the result through management.repositoryAutoSync before startServer()."
    }
  ]
}
```
