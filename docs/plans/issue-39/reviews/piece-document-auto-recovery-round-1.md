# Review: `document-auto-recovery`

The README and architecture overview correctly describe the configuration, default, cooldown, immediate response, single-flight use of the existing worker, status transition, failure isolation and unchanged manual Sync. The S2 sequence diagram has two notation/provider problems.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "docs/architecture/diagrams/s2-connect-a-repository-and-sync.md",
      "line": 64,
      "summary": "The recovery worker is drawn as reading only GitHub, although the existing provider selection also recovers Azure DevOps connections.",
      "suggestion": "Use a generic repository-platform participant or separate GitHub and Azure DevOps recovery branches."
    },
    {
      "severity": "medium",
      "path": "docs/architecture/diagrams/s2-connect-a-repository-and-sync.md",
      "line": 63,
      "summary": "Syncing and current transitions use the diagram's event arrow, but the implementation reports them only as responses to later portal snapshot reads.",
      "suggestion": "Draw explicit portal read requests and normal dashed responses for syncing and current instead of server-sent event arrows."
    }
  ]
}
```
