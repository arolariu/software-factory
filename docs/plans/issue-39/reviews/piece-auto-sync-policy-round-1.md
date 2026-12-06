# Review: `auto-sync-policy`

The policy parser, positive enabled-by-default cooldown, repository-service injection, manual Sync coverage and README settings are scoped to the approved piece. Type checks and the targeted repository, startup and route tests pass.

One startup path does not receive or validate the new configuration:

- `src/server/main.ts` parses the two environment variables only in `runCli()`.
- `src/server/management/desktop-sidecar.ts` calls `startServer()` directly and provides no `repositoryAutoSync` value.
- `openManagementRuntime()` therefore silently falls back to the default policy for desktop startup. Invalid desktop configuration is ignored rather than rejected.

This breaks the documented operator option for desktop deployments, although the hosted CLI path works. The policy should be parsed at a startup boundary shared with the sidecar, or the sidecar should explicitly parse and pass the same validated policy.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/main.ts",
      "line": 194,
      "summary": "Environment policy parsing happens only in runCli(), so the desktop sidecar starts through startServer() without the configured auto-sync policy or validation.",
      "suggestion": "Parse and validate FACTORY_REPOSITORY_AUTO_SYNC and FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS at a startup boundary shared by runCli and the desktop sidecar, or explicitly pass the parsed policy from the sidecar."
    }
  ]
}
```
