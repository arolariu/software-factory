# T1 · Trust boundaries and data flows

Which data leaves the process, and which data is visible to repository readers?

```mermaid
flowchart TB
  Owner["Owner browser or WebView"] <-->|Session, owner actions, rendered data| HTTP["Fastify routes"]
  HTTP --> App["Factory modules"]
  App <-->|Application records| DB[("factory.sqlite")]
  App <-->|Purpose-bound credentials| Vault[("Encrypted vault")]
  App <-->|Device flows, API and Git| GitHub["GitHub.com"]
  App -->|Issue edits, plan and review files, PR updates| Repo["Target repository"]
  App -->|Attachments, metadata, jobs and worker records| Branch["Artifact branch"]
  Repo -->|Untrusted text and code| App
  App -->|Fenced context| SDK["Local Copilot runtime"]
  SDK -->|Model requests| Copilot["Copilot"]
  SDK -->|Run tools only| Shell["Workspace and host shell"]
  App <-->|Private stdio| Gateway["Runner gateway"]
  Gateway <-->|Leases, tokens, events and tools over iroh| Runner["Owner's runner"]
  Runner <-->|Clone and push| GitHub
  Runner <-->|Workspace, read-only loadout and SDK| Session["BYOC session container"]
  Session -->|Model requests| Copilot
  App <-->|Tool requests with resolved headers| MCP["Remote HTTPS MCP server"]
  App -->|Sanitized operational records| Sink["Telemetry outputs"]
```

The artifact branch has repository visibility. Instructions, feedback or screenshots
can disclose information even when no credential is present. Factory-managed shell
commands run as the service account, not in an OS sandbox. Do not run untrusted code
on a sensitive host. The [runner](c3b-runner-components.md) receives access tokens
for its work, not refresh tokens or [MCP server credentials](s9-mcp-tool-call.md).
[T2](t2-telemetry-flow.md) shows the diagnostic path.

This shows current paths, not every proposed boundary in the [threat model](../threat-model.md).
See [ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
and [the storage inventory](../data-model.md).
