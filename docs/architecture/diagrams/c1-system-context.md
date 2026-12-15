# C1 · System context

What does the owner control, and what work leaves the factory?

```mermaid
flowchart LR
  Owner["Owner"] -->|Browser or desktop| Factory["Software Factory"]
  Owner -->|Approves device flows| GitHub["GitHub.com"]
  Factory -->|Issues, PRs, checks, artifacts| GitHub
  GitHub -->|Issue assignment and mentions| Cloud["Copilot cloud agent"]
  Cloud -->|Commits and reviews| GitHub
  Factory -->|Local SDK sessions| Copilot["GitHub Copilot"]
  Runner["Paired runner"] <-->|Registration and status| Factory
  Factory -->|Optional export| Collector["OTLP collector"]
  classDef person fill:#08427b,color:#fff
  classDef product fill:#1168bd,color:#fff
  classDef outside fill:#6b6b6b,color:#fff
  class Owner person
  class Factory,Runner product
  class GitHub,Cloud,Copilot,Collector outside
```

Dark blue is the owner, blue the product, grey external services. Managed setup
registers GitHub.com. A paired runner is not a third launch option.

[ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md) ·
[Runtime matrix](../runtime-capability-matrix.md) · [Processes](c2-containers.md)
