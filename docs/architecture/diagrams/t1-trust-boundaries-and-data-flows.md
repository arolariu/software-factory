# T1 · Trust boundaries and data flows

Which data leaves the process, and which data is visible to repository readers?

```mermaid
flowchart TB
  Owner["Owner browser or WebView"] <-->|Session, owner actions, bounded review evidence| HTTP["Fastify routes"]
  HTTP --> App["Factory modules"]
  App <-->|Application records| DB[("factory.sqlite")]
  App <-->|Purpose-bound credentials| Vault[("Encrypted vault")]
  App <-->|Device flows, API and Git| GitHub["GitHub.com"]
  GitHub -->|Head-bound native feedback and check results| App
  App -->|Issue edits, plan and review files, PR updates| Repo["Target repository"]
  App -->|Approved directory, verified refs| Local["Same-host Git repository"]
  Local -->|Committed source and untrusted tracker records| App
  App -->|Attachments, metadata, jobs and worker records| Branch["Artifact branch"]
  Repo -->|Untrusted text and code| App
  App -->|Fenced context| SDK["Local Copilot runtime"]
  SDK -->|Model requests| Copilot["Copilot"]
  SDK -->|Run tools only| Shell["Workspace and host shell"]
  App <-->|Private stdio| Gateway["Runner gateway"]
  Gateway <-->|iroh| Runner["Owner's runner"]
  App -->|Sanitized operational records| Sink["Telemetry outputs"]
```

The [Classic Git connector](../../adr/0034-classic-git-local-repositories.md)
accepts a host-approved folder, not a path supplied by the web page.
The artifact branch has repository visibility. Instructions, feedback or screenshots
can disclose information even when no credential is present. Factory-managed shell
commands run as the service account, not in an OS sandbox. Do not run untrusted code
on a sensitive host. [T2](t2-telemetry-flow.md) shows the diagnostic path.

This shows current paths, not every proposed boundary in the [threat model](../threat-model.md).
See [ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
and [the storage inventory](../data-model.md).
