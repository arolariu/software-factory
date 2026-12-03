# C1 · System context

**Question it answers:** who uses Software Factory, and which outside systems do the factory and its runners talk to?

```mermaid
flowchart LR
  owner["Owner<br/>[Person]<br/>Drafts work items, starts and steers runs,<br/>manages customizations and runners"]
  team["Team<br/>[Person]<br/>Reviews and merges on the platform,<br/>never opens the portal"]

  subgraph product["Software Factory product"]
    factory["Software Factory<br/>[Software system]<br/>Portal, run engine, connectors,<br/>factory-managed runtime, MCP gateway"]
    runner["BYOC runner<br/>[Software system, planned]<br/>Runs session containers<br/>on the owner's computer"]
  end

  github["GitHub<br/>[External system]<br/>Repositories, issues, PRs, git, sign-in,<br/>Copilot cloud agent, Copilot code review"]
  ado["Azure DevOps<br/>[External system]<br/>Repositories, work items, PRs, git"]
  copilot["GitHub Copilot API<br/>[External system]<br/>Models for every local session"]
  mcp["Remote MCP servers<br/>[External systems]<br/>Tools the owner configures"]
  relay["Relay<br/>[External system, planned]<br/>Forwards encrypted link traffic<br/>when there is no direct path"]
  registries["Package registries<br/>[External systems]<br/>Dependencies for builds<br/>inside session containers"]

  owner -->|"Uses, in a browser"| factory
  owner -.->|"Installs and pairs"| runner
  team -->|"Reviews and merges"| github
  team -->|"Reviews and merges"| ado

  factory -->|"Sign-in, REST, GraphQL, git,<br/>starts and steers the cloud agent"| github
  factory -->|"REST, git"| ado
  factory -->|"Local sessions for factory-managed<br/>work and drafting"| copilot
  factory -.->|"Tool calls for BYOC sessions"| mcp

  runner -.->|"Runner link: leases, loadouts, tokens,<br/>events, questions, MCP calls"| factory
  runner -.->|"Local sessions"| copilot
  runner -.->|"Clone, push session branches"| github
  runner -.->|"Clone, push session branches"| ado
  runner -.->|"Fetch dependencies"| registries
  runner -.->|"Dials through it when<br/>there is no direct path"| relay
  factory -.->|"Keeps a relay connection<br/>for remote runners"| relay

  classDef person fill:#08427b,stroke:#052e56,color:#ffffff
  classDef system fill:#1168bd,stroke:#0b4884,color:#ffffff
  classDef systemPlanned fill:#1168bd,stroke:#0b4884,color:#ffffff,stroke-dasharray: 6 4
  classDef external fill:#6b6b6b,stroke:#4d4d4d,color:#ffffff
  classDef externalPlanned fill:#6b6b6b,stroke:#4d4d4d,color:#ffffff,stroke-dasharray: 6 4
  class owner,team person
  class factory system
  class runner systemPlanned
  class github,ado,copilot,mcp,registries external
  class relay externalPlanned
```

## Legend

| Look | Meaning |
|---|---|
| Dark blue | Person |
| Blue | Part of the Software Factory product |
| Grey | Outside system |
| Dashed border | Planned system |
| Solid arrow | Exists on `main` today, at least in part |
| Dotted arrow | Planned |

## Notes

- The factory's arrows to GitHub and Azure DevOps exist today for sign-in and reads. Writes, the cloud agent and Copilot code review are planned (ADRs 0012 and 0015). The arrow to the Copilot API exists today for the Copilot catalog and quota; local sessions are planned (ADR 0013).
- Local MCP servers (stdio) run as processes on the factory host, so they sit inside the factory in this view; see [C2](c2-containers.md).
- No platform calls the factory: there are no inbound webhooks (ADR 0005). The runner always dials out; both the runner and the factory keep outbound connections to the relay.
- Open: where plugins are installed from (ADR 0016).

## Sources

[ADR 0005](../../adr/0005-how-the-parts-connect.md) · [ADR 0007](../../adr/0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) · [ADR 0008](../../adr/0008-runners-reach-the-factory-over-one-iroh-link.md) · [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) · [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md) · BYOC runner spec (`docs/superpowers/specs/2026-11-29-byoc-runner-design.md`)
