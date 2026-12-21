# T1 · Trust boundaries and data flows

Which data leaves the process, and which data is visible to repository readers?

```mermaid
flowchart TB
  Owner["Owner browser or WebView"] <-->|Session, owner actions, rendered data| HTTP["Fastify routes"]
  HTTP --> App["Factory modules"]
  App <-->|Application records including private boards| DB[("factory.sqlite")]
  App <-->|Purpose-bound credentials| Vault[("Encrypted vault")]
  App <-->|Device flows, API and Git| GitHub["GitHub.com"]
  App -->|Issue edits, plan and review files, PR updates| Repo["Target repository"]
  App -->|Approved directory, verified refs| Local["Same-host Git repository"]
  Local -->|Committed source and untrusted tracker records| App
  App -->|Attachments, metadata, jobs and worker records| Branch["Artifact branch"]
  Repo -->|Untrusted text and code| App
  App -->|Fenced context| SDK["Local Copilot runtime"]
  SDK -->|Model requests| Copilot["Copilot"]
  SDK -->|Run tools only| Shell["Workspace and host shell"]
  App -->|Fenced brief, context and stage-specific posts| Peers["B4 · Tool-free brainstorming peers"]
  Peers -->|Independent model requests| Copilot
  Peers -->|Untrusted JSON checked by Issues| App
  App <-->|Private stdio| Gateway["Runner gateway"]
  Gateway <-->|Leases, tokens, events and tools over iroh| Runner["Owner's runner"]
  Runner <-->|Clone and push| GitHub
  Runner <-->|Workspace, read-only loadout and SDK| Session["BYOC session container"]
  Session -->|Model requests| Copilot
  App <-->|Tool requests with resolved headers| MCP["Remote HTTPS MCP server"]
  App -->|Sanitized operational records| Sink["Telemetry outputs"]
```

The [Classic Git connector](../../adr/0034-classic-git-local-repositories.md)
accepts a host-approved folder, not a path supplied by the web page.
The artifact branch has repository visibility. Instructions, feedback or screenshots
can disclose information even when no credential is present. Factory-managed shell
commands run as the service account, not in an OS sandbox. Do not run untrusted code
on a sensitive host. The [runner](c3b-runner-components.md) receives access tokens
for its work, not refresh tokens or [MCP server credentials](s9-mcp-tool-call.md).
[T2](t2-telemetry-flow.md) shows the diagnostic path.

Peer sessions have no checkout or tools. Sessions on a shared process
belong to the same board and account. Each fresh verdict session excludes
that peer's current proposal and all current verdicts. The owner reads the
library, [board](m3-draft-states.md) and recaps over authenticated HTTP
under the original repository binding. Live notices contain no post text.
Only the approved work item and connector metadata go to
GitHub or Classic Git, not a discussion checkpoint.

This shows current paths, not every proposed boundary in the [threat model](../threat-model.md).
See [ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
and [the storage inventory](../data-model.md).
