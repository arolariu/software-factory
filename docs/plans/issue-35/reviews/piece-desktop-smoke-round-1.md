# Review: `desktop-smoke`, round 1

The harness covers clean install, WebView readiness, direct/proxy browser rejection, repeat launch, normal and forced shutdown, persistence, and missing-key failure. Upgrade verification needs two corrections before it can reliably prove compatibility with the immediately prior layout.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "scripts/windows-install-smoke.sh",
      "line": 84,
      "summary": "The common launch helper rejects the prior installer's legacy readiness marker because that implementation wrote ready rather than a loopback URL.",
      "suggestion": "Allow the documented legacy marker only for the prior artifact, while requiring the current artifact to report and validate its exact loopback origin."
    },
    {
      "severity": "medium",
      "path": "scripts/windows-install-smoke.sh",
      "line": 127,
      "summary": "Persistence checks select the first factory.sqlite recursively, so upgrade can silently validate the stale prior-layout database instead of the database used by the current app.",
      "suggestion": "Record the prior database's exact resolved path, require the upgraded launch to use that same path, and fail if an additional factory.sqlite appears."
    }
  ]
}
```
