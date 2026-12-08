# D1 · Deployment and runner topologies

**Question it answers:** where does each part of the factory run in hosted, desktop and local mode, and how does a runner reach the gateway on the same host, on the same network or remotely?

```mermaid
flowchart TB
  subgraph hostedMode["Hosted mode"]
    ingress["HTTPS ingress<br/>[Operator's reverse proxy]"]
    subgraph hostedBox["Factory container: Podman or Rancher Desktop, non-root, read-only root"]
      hServer["Factory server<br/>[Node 24, port 3000]<br/>Run engine, factory MCP gateway,<br/>factory-managed sessions"]
      hGateway["Gateway<br/>[Rust factory-gateway]<br/>QUIC on a UDP port"]
      hMcp["Local MCP processes<br/>[Process sandbox, own secrets only]"]
    end
    hData[("Volume /data<br/>factory.sqlite, credentials.sqlite,<br/>vault key file, task workspaces")]
  end

  subgraph desktopMode["Desktop mode: Linux x64, Windows x64, macOS arm64"]
    dSupervisor["Guardian and supervisor<br/>[Rust]<br/>Vault key in OS secure store"]
    dServer["Factory server sidecar<br/>[Node 24 on 127.0.0.1]<br/>Run engine, factory MCP gateway,<br/>factory-managed sessions"]
    dGateway["Gateway<br/>[Rust factory-gateway]"]
    dMcp["Local MCP processes<br/>[Process sandbox, own secrets only]"]
    dData[("Data directory<br/>factory.sqlite, credentials.sqlite,<br/>task workspaces")]
  end

  subgraph localMode["Local mode: npm start, development only"]
    lServer["Factory server<br/>[Node 24 on 127.0.0.1:3000]"]
    lData[("./data, or FACTORY_DATA_DIR")]
  end

  ingress -->|"HTTPS to port 3000"| hServer
  hServer -->|"SQL, encrypted vault"| hData
  hGateway -.->|"WebSocket on loopback"| hServer
  hServer -.->|"stdio"| hMcp
  dSupervisor -->|"Starts it, passes the key<br/>and a channel token"| dServer
  dServer -->|"SQL, encrypted vault"| dData
  dGateway -.->|"WebSocket on loopback"| dServer
  dServer -.->|"stdio"| dMcp
  lServer -->|"SQL, encrypted vault"| lData

  subgraph topologies["Runner topologies, for a hosted or desktop instance"]
    subgraph factoryHost["Factory host"]
      tGateway["Gateway<br/>[QUIC over UDP]"]
      tPort["Published UDP port<br/>[127.0.0.1 only]<br/>When the factory runs in a container"]
    end
    rSame["Runner on the same host"]
    rLan["Runner on the same network"]
    rRemote["Remote runner"]
    relay["Relay<br/>[iroh-relay, smallest Azure Linux VM]<br/>TCP 443, UDP 7842"]
    n0["n0 public relays<br/>[Development only, no SLA]"]
  end

  rSame -.->|"(1a) Direct on loopback"| tGateway
  rSame -.->|"(1b) 127.0.0.1 and the port from the ticket"| tPort
  tPort -.->|"Forwarded by the container engine"| tGateway
  rLan -.->|"(2) Direct, addresses from the ticket"| tGateway
  rRemote -.->|"(3a) Hole-punched when the routers allow"| tGateway
  rRemote -.->|"(3b) Otherwise dials the relay"| relay
  tGateway -.->|"Keeps a relay connection"| relay
  rRemote -.->|"While building: instead of the relay"| n0

  classDef built fill:#1168bd,stroke:#0b4884,color:#ffffff
  classDef planned fill:#1168bd,stroke:#0b4884,color:#ffffff,stroke-dasharray: 6 4
  classDef external fill:#6b6b6b,stroke:#4d4d4d,color:#ffffff
  classDef externalPlanned fill:#6b6b6b,stroke:#4d4d4d,color:#ffffff,stroke-dasharray: 6 4
  class hServer,hData,dSupervisor,dServer,dData,lServer,lData built
  class hGateway,hMcp,dGateway,dMcp,tGateway,tPort,rSame,rLan,rRemote planned
  class ingress,n0 external
  class relay externalPlanned
```

## Legend

| Look | Meaning |
|---|---|
| Blue, solid border | Part of the product that exists on `main` today, at least in part |
| Blue, dashed border | Planned part of the product |
| Grey | Outside system |
| Grey, dashed border | Planned outside system that the operator runs: the relay |
| Solid arrow | Exists today |
| Dotted arrow | Planned |
| 1a to 3b | The path a runner takes in each topology |

## Notes

- **Same host.** On desktop, the gateway runs on the host and the runner dials it on loopback. When the factory runs in a container on the runner's host, the container publishes the gateway's QUIC (UDP) port on the host's loopback address only, and the pairing ticket carries `127.0.0.1:<port>` (ADR 0008's proposed amendment). Nothing is reachable from outside the host.
- **Same network.** Direct, with the addresses the ticket carries. There is no discovery, and no phase is assigned yet (BYOC design). Open: a containerized factory that runners on the network should reach needs its UDP port published on the host's network address too; nothing decides that yet.
- **Remote.** Hole-punched when the routers allow, otherwise through the self-hosted relay. The runner and the gateway both dial out to the relay; the relay sees only ciphertext, admits any key with a per-client rate limit, and the gateway decides who gets in ([ADR 0008](../../adr/0008-runners-reach-the-factory-over-one-iroh-link.md)). n0's public relays have no SLA and serve only while building. Outbound UDP makes direct paths more likely. Without a relay, a changed address needs a new pairing.
- The link takes the best path it finds; the topology is not a setting. Pairing on each path is in [S7](s7-pair-a-runner.md).
- **Gateway.** A Rust program the factory starts; it ships in the container image and the desktop runtime stage, and hands each runner link to the server's loopback-only WebSocket, so the factory's HTTP API is never exposed (ADR 0008). Whether `npm start` also starts it is left to the builder.
- **Factory MCP gateway and local MCP processes.** The factory MCP gateway is a module of the server. Local (stdio) MCP servers run as separate processes in a process sandbox with no vault access, each with only its own secrets, one per server version per run, with a working directory under the data directory ([ADR 0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md)). In hosted mode they run inside the factory's container. The sandbox is [ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) rules 12–13 (proposed), and they don't merge before spike G-1 proves it.
- **Vault and data.** `credentials.sqlite` sits next to `factory.sqlite` in the data directory; its key stays outside both databases: a key file on the `/data` volume in hosted mode, and Secret Service, DPAPI, or Keychain in desktop mode. Task workspaces for factory-managed runs are planned under the data directory ([ADR 0013](../../adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md)). The runner's side is in [C3b](c3b-runner-components.md).
- Local mode is development only (ADR 0005, point 9). The relay's exact VM size is left to the builder; the BYOC design says the smallest Azure Linux VM, with a DNS name and a certificate.

## Sources

[ADR 0008](../../adr/0008-runners-reach-the-factory-over-one-iroh-link.md) and its amendment · [ADR 0007](../../adr/0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) · [ADR 0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) · [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md) · [ADR 0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md) (proposed) · [ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) (proposed) · [BYOC runner design](../../superpowers/specs/2026-11-29-byoc-runner-design.md) · [Desktop management plane](../../superpowers/specs/2026-11-27-desktop-management-plane-design.md) · [Storage and container design](../../superpowers/specs/2026-11-26-storage-and-container-design.md) · [Architecture overview](../README.md) · [C2 Containers](c2-containers.md)
