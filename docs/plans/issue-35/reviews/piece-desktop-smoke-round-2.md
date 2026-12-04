# Review: `desktop-smoke`, round 2

The prior-artifact and database-path findings are fixed. Only the explicit prior launch accepts the legacy `ready` marker; current launches require an exact numeric loopback origin, and the upgrade test records the unique prior database path and verifies that the current in-place install uses it without creating a second database.

The piece now meets its checks: it installs the NSIS output, proves real WebView2 page completion, rejects direct proxy/sidecar browser requests, covers duplicate launch, normal and forced shutdown, verifies the owned Node child, preserves a database marker, proves missing-key failure, and records current/prior installer digests.

```json
{
  "verdict": "approve",
  "findings": []
}
```
