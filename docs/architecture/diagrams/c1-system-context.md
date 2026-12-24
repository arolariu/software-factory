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
  Factory -->|Owner-requested tool listing| MCP["Remote HTTPS MCP servers"]
  Factory -->|Optional export| Collector["OTLP collector"]
  classDef person fill:#08427b,color:#fff
  classDef product fill:#1168bd,color:#fff
  classDef outside fill:#6b6b6b,color:#fff
  class Owner person
  class Factory product
  class GitHub,Cloud,Copilot,MCP,Collector,Classic outside
```

Dark blue is the owner, blue the product, grey external repositories and services. Managed setup
registers GitHub.com. Its issues support GitHub-managed and factory-managed runs.
[Classic Git](../../operations.md#classic-git) uses factory-managed only. The
owner can list tools on a public HTTPS server without enabling them in a run.

[ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md) ·
[Runtime matrix](../runtime-capability-matrix.md) · [Processes](c2-containers.md)
