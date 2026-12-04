# Review: `desktop-package`, round 1

The piece adds the pinned Tauri build, a current-user NSIS bundle, packaged-runtime checks, native dependency checks, licenses, revision/checksum metadata, and real SQLite migration code. Two acceptance gaps remain in the evidence that prevents unexpected content and proves a usable installed application.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "scripts/windows-package-smoke.sh",
      "line": 43,
      "summary": "The smoke accepts timeout status from a process that may be blocked in the startup-error dialog, so it cannot distinguish a healthy installed application from startup failure.",
      "suggestion": "Require a positive readiness signal from the installed app, such as an owned Node process and authenticated portal response, and fail on timeout or any exit without that evidence."
    },
    {
      "severity": "medium",
      "path": "scripts/check-windows-resources.sh",
      "line": 19,
      "summary": "Only top-level entries and a few file classes are allowlisted; unexpected nested files can be added under dist, node_modules, or licenses and still be installed.",
      "suggestion": "Generate or compare a complete recursive path manifest of the expected packaged tree and reject every missing or additional path, with a content scan for credentials in all included files."
    }
  ]
}
```
