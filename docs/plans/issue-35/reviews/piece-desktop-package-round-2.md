# Review: `desktop-package`, round 2

The round-one review exposed two missing guarantees; this revision adds stronger mechanisms, but the package build and its readiness proof still do not close cleanly enough to approve.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "high",
      "path": "scripts/check-windows-resources.sh",
      "line": 13,
      "summary": "Validation requires resources.sha256 before the checker creates it, so every package run fails its top-level allowlist comparison.",
      "suggestion": "Allow the checksum file to be absent during the pre-hash validation, then create it and include it only in later installed-runtime checks."
    },
    {
      "severity": "high",
      "path": "scripts/package-windows-sidecar.sh",
      "line": 91,
      "summary": "The expected recursive manifest is generated from the same staged tree being validated, so arbitrary nested files bless themselves and are accepted.",
      "suggestion": "Derive the expected manifest from known build inputs, a package graph, and explicitly allowed generated outputs, then reject every extra or missing staged path before hashing."
    },
    {
      "severity": "medium",
      "path": "scripts/windows-package-smoke.sh",
      "line": 58,
      "summary": "The readiness marker variable is inherited by the Node sidecar and the smoke can accept the marker without proving the native Tauri process remains alive.",
      "suggestion": "Remove the marker variable from the child environment and require the Tauri process to be alive when an otherwise valid marker is accepted."
    }
  ]
}
```
