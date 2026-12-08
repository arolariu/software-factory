# C2 · Containers

**Question it answers:** which processes and stores make up the factory and the runner, and how do they talk to each other and to the outside?

```mermaid
flowchart TB
  owner["Owner<br/>[Person]"]

  subgraph browser["Owner's browser"]
    portal["Portal<br/>[Svelte 5 SPA]<br/>Triage, drafts, runs,<br/>customizations, runners"]
  end

  subgraph factoryhost["Factory host: hosted container, cross-platform desktop or npm start"]
    server["Factory server<br/>[Node 24, Fastify 5]<br/>API and server-sent events, run engine,<br/>connectors, runtime adapters, stores, MCP gateway"]
    store[("factory.sqlite<br/>[SQLite, WAL]<br/>Snapshots, drafts, runs, event log,<br/>effect ledger, customization stores")]
    vault[("credentials.sqlite<br/>[Encrypted vault]<br/>Grant tokens, MCP secrets")]
    copilotrt["Copilot runtime<br/>[Copilot CLI child of the Node SDK]<br/>Factory-managed and drafting sessions"]
    workspaces[("Task workspaces<br/>[Directories, planned]<br/>One checkout per factory-managed task")]
    localmcp["Local MCP servers<br/>[Processes, planned]<br/>Low privilege, own secrets only"]
    gateway["Gateway<br/>[Rust factory-gateway, planned]<br/>Accepts runner links"]
  end

  subgraph runnerhost["Runner host: the owner's workstation, server or VM"]
    runner["Runner<br/>[Rust factory-runner, planned]<br/>Link client, leases, git,<br/>loadouts, MCP shim"]
    sessions["Session containers<br/>[Docker or Podman, planned]<br/>Copilot runtime, checkout, .copilot/"]
  end

  github["GitHub<br/>[External system]"]
  ado["Azure DevOps<br/>[External system]"]
  copilotapi["GitHub Copilot API<br/>[External system]"]
  remotemcp["Remote MCP servers<br/>[External systems]"]

  owner -->|"HTTPS"| portal
  portal -->|"JSON API, server-sent events"| server
  server -->|"SQL"| store
  server -->|"Encrypted reads and writes"| vault
  server -->|"JSON-RPC over stdio"| copilotrt
  copilotrt -->|"Model calls"| copilotapi
  copilotrt -.->|"File tools only"| workspaces
  server -.->|"git clone, commit, push"| workspaces
  server -->|"REST, GraphQL, git"| github
  server -->|"REST, git"| ado
  server -.->|"MCP over HTTP"| remotemcp
  server -.->|"MCP over stdio"| localmcp
  gateway -.->|"WebSocket on loopback"| server
  runner -.->|"Runner link, iroh QUIC"| gateway
  runner -.->|"Create, start, stop"| sessions
  sessions -.->|"MCP tool calls through the shim"| runner
  sessions -.->|"Model calls"| copilotapi
  runner -.->|"Clone, push"| github
  runner -.->|"Clone, push"| ado

  classDef person fill:#08427b,stroke:#052e56,color:#ffffff
  classDef built fill:#1168bd,stroke:#0b4884,color:#ffffff
  classDef planned fill:#1168bd,stroke:#0b4884,color:#ffffff,stroke-dasharray: 6 4
  classDef external fill:#6b6b6b,stroke:#4d4d4d,color:#ffffff
  class owner person
  class portal,server,store,vault,copilotrt built
  class workspaces,localmcp,gateway,runner,sessions planned
  class github,ado,copilotapi,remotemcp external
```

## Legend

| Look | Meaning |
|---|---|
| Dark blue | Person |
| Blue, solid border | Container that exists on `main` today, at least in part |
| Blue, dashed border | Planned container |
| Grey | Outside system |
| Dotted arrow | Planned interaction |

## Notes

- The factory server serves the portal from its own origin (ADR 0002). The portal never talks to a platform or a runner directly.
- The Node SDK starts the Copilot runtime on demand and talks to it over stdio (ADR 0003). Factory-managed sessions get file tools only, and the factory server does all git (accepted default, ADR 0013).
- Local MCP servers run as separate low-privilege processes with no vault access, each receiving only its own secrets (accepted default, ADR 0017).
- The gateway accepts runner links and hands each one to the server on loopback (ADR 0008). Open: how a runner on the same machine reaches a gateway that runs inside the factory's container (ADR 0008 amendment).
- Each session container mounts the checkout read-write, the loadout read-only and the Copilot home read-write (BYOC spec). MCP calls leave the container only through the runner's shim, and MCP secrets never enter it (ADR 0017).
- The runner clones and pushes from its own bare repository with the host's git, to the session branch only (BYOC spec). The factory opens the pull requests.

## Sources

[ADR 0002](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md) · [ADR 0003](../../adr/0003-backend-one-node-process-fastify-modular-monolith.md) · [ADR 0004](../../adr/0004-storage-embedded-sqlite-and-a-separate-vault.md) · [ADR 0007](../../adr/0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) · [ADR 0008](../../adr/0008-runners-reach-the-factory-over-one-iroh-link.md) · [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) · BYOC runner spec (`docs/superpowers/specs/2026-11-29-byoc-runner-design.md`)
