# Review: `desktop-lifecycle`, round 1

The lifecycle, readiness, native proof, channel injection, shutdown, and request-streaming boundaries are present and covered by focused Rust and TypeScript tests. Direct sidecar access now requires the native channel and authoritative origin, and the supervised WebView is created only after the sidecar reports readiness.

One navigation boundary is still broader than the approved design. Any non-loopback `https:` URL produced by WebView navigation is opened by the system browser, not only an approved provider authorization destination. A compromised portal response can therefore turn navigation into a generic external-URL opener even though the architecture requires no general shell or arbitrary navigation surface.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src-tauri/app/src/adapter.rs",
      "line": 61,
      "summary": "should_open_externally accepts every non-loopback HTTPS host, creating a general external URL opener instead of limiting provider authorization.",
      "suggestion": "Require an explicit allowlist of the provider authorization hosts the Factory supports, while continuing to reject loopback, credentials, non-HTTPS schemes, and arbitrary redirects. Add rejection tests for unapproved HTTPS hosts."
    }
  ]
}
```
