# C1 · System context

What does the owner control, and what work leaves the factory?

```mermaid
flowchart LR
  Owner["Owner"] -->|Browser or desktop| Factory["Software Factory"]
  Owner -->|Approves device flows| GitHub["GitHub.com"]
  Factory -->|Issues, PRs, checks, artifacts| GitHub
  Factory <-->|Committed refs, tracker and local PRs| Classic["Classic Git on the factory host"]
  GitHub -->|Issue assignment and mentions| Cloud["Copilot cloud agent"]
  Cloud -->|Commits and reviews| GitHub
  Factory -->|Local SDK sessions| Copilot["GitHub Copilot"]
  Runner["Paired runner (BYOC)"] <-->|iroh 1.5.0: leases, loadouts, events, tool.call| Factory
  Runner -->|Git clone & push| GitHub
  Runner -->|Container model calls| Copilot
  Factory -->|Remote HTTPS MCP| MCP["Remote HTTPS MCP servers"]
  Factory -->|Optional export| Collector["OTLP collector"]
  classDef person fill:#08427b,color:#fff
  classDef product fill:#1168bd,color:#fff
  classDef outside fill:#6b6b6b,color:#fff
  class Owner person
  class Factory,Runner product
  class GitHub,Cloud,Copilot,MCP,Collector,Classic outside
```

Dark blue is the owner, blue the product, grey external repositories and services. Managed setup
registers GitHub.com. All three runtimes — GitHub-managed, factory-managed and
Bring-Your-Own-Compute (BYOC) — can execute GitHub.com issue runs.
[Classic Git](../../operations.md#classic-git) uses factory-managed only. Remote HTTPS MCP
secrets stay in the factory vault; local stdio MCP returns `SANDBOX_UNAVAILABLE`.

[ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md) ·
[Runtime matrix](../runtime-capability-matrix.md) · [Processes](c2-containers.md)
