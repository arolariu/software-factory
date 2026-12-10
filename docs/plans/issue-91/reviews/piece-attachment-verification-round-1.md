# Review: `attachment-verification`, round 1

The quality gates passed and the architecture documents describe the attachment
boundary. Two required proofs are still missing.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/AppShell.e2e.test.ts",
      "line": 123,
      "summary": "The Playwright test stubs the factory upload, preview and issue endpoints and captures the browser request, not the actual GitHub issue body. Separate server tests with a mocked provider do not prove the composer-to-server-to-GitHub flow end to end.",
      "suggestion": "Run the composer against the real factory routes with a private-repository-shaped mocked GitHub transport, and assert the resulting provider issue body and authenticated preview contain only the currently referenced receipt."
    },
    {
      "severity": "high",
      "path": "docs/architecture/README.md",
      "line": 107,
      "summary": "The required authenticated private-repository rendering smoke proof remains open, so the proposed pinned URL has not been shown to render for an authorized issue viewer.",
      "suggestion": "Before merge, record a real private-repository upload and issue proof showing the exact pinned image request succeeds and renders nonzero pixels for another authorized viewer; check the GHE host behavior where available."
    }
  ]
}
```
