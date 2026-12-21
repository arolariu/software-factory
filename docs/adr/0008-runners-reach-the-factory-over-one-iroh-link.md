---
status: proposed
date: 2026-11-29
supersedes: []
superseded_by: []
amends: ["0005 point 1"]
amended_by: ["0016", "0017", "0028"]
---

# Runners reach the factory over one runner link, made with iroh

The runner uses one **runner link**. The [wire protocol](../../src/server/slices/runners/protocol/)
and [session manager](../../src-byoc/runner/src/session_manager.rs) cover:

- pairing, heartbeats and capacity;
- session leases with pinned loadouts, never MCP secrets;
- tokens, on demand;
- normalized activity, usage and states;
- questions and answers, and the `software-factory` tools;
- pushes, stops and unpairing.

The link is a QUIC connection made with **iroh**. The runner dials the instance's **gateway** by its key, and both ends verify each other's keys. The link goes directly when the two share a computer or a network, hole-punches across the internet when the routers allow it, and otherwise falls back to a **relay** that sees only ciphertext.

- **Pairing** binds a runner's key to a requester, with a single-use ticket that expires in 10 minutes.
- **The gateway** is a small Rust program that the factory starts. It forwards link
  events over private standard input and output, not a second HTTP listener.
- **The protocol** is JSON-RPC 2.0, with leases and epochs, events stored before they're acknowledged, idempotent commands, and versions negotiated in `hello`.
- **The relay.** There's none on one computer. n0's public relays serve while building. Then the operator runs a self-hosted `iroh-relay` on the smallest Azure Linux VM. It's open to any key, with a per-client rate limit, because the gateway decides who gets in. An access check that admits only paired keys can follow, with a one-time pairing key in each ticket.

## Why

- **Desktop instances can sit behind NAT.** The [desktop sidecar](../architecture/README.md#deployment)
  listens on loopback. The gateway can reach remote runners without exposing the portal.
- **Keys are identity.** After pairing, no password travels on the wire, and unpairing a key ends that runner's access at once.
- **The relay can't read anything,** because the encryption is end to end between the two keys.
- **Direct paths keep it fast.** Nothing leaves the computer or the LAN when it doesn't need to.
- **One protocol for every network shape** keeps the factory's side simple. It speaks to the gateway over stdio, whatever path a runner took.

## Considered options

- **A WebSocket from the runner to the factory's address,** with an opt-in LAN listener on desktops, and the requester's own VPN or tunnel across the internet.
  - For: one standard transport.
  - Against: a desktop behind NAT needs a VPN or tunnel for every remote runner.
  - Rejected by the requester.
- **The factory dials the runner.**
  - Against: it fails for runners behind NAT, which is the usual case.
  - Rejected.
- **AHP for the conversation, plus a smaller link.**
  - Against: two protocols, and an experimental host API.
  - Rejected (see [ADR 0007](0007-byoc-sessions-run-in-containers-on-a-rust-runner.md)).
- **Azure Web PubSub or SignalR as the relay.**
  - For: managed.
  - Against:
    - everything is relayed, even on a LAN;
    - Azure can read it unless we encrypt it again;
    - the factory must hold an Azure key;
    - the free tier's 20,000 messages of 2 KB a day is spent by one busy runner, and Standard costs about $49 a month.
  - Rejected.
- **Table Storage as a mailbox.**
  - Against: polling is slow and chatty for live progress and questions.
  - Rejected.
- **Tailscale, Cloudflare Tunnel or Dev Tunnels.**
  - For: mature.
  - Against: an account and setup per requester, and the factory would depend on a third party's control plane.
  - Not needed.

## Consequences

- **Rust on the factory's side.** The gateway ships in the desktop runtime stage and in the container image. iroh's Node binding isn't used.
- **A young dependency.** iroh reached 1.0 in June 2026. The protocol doesn't depend on it, so another transport can replace it behind the gateway.
- **The operator runs a relay for remote runners:** a small VM with a DNS name, a certificate, TCP 443 and UDP 7842, and a per-client rate limit. n0's relays have no SLA, and are for development only.
- **Outbound UDP** makes direct connections more likely. Without it, traffic goes through the relay.
- **One private bridge.** The gateway owns the network transport. The factory supervises the child process.

```mermaid
flowchart LR
    subgraph H[Requester's computer]
      R[Runner]
    end
    subgraph I[Factory host]
      G[Gateway, Rust] -->|private stdio NDJSON| F[Factory server]
    end
    RL[(Relay<br/>ciphertext only)]
    R -->|direct: same computer or LAN| G
    R -.->|hole-punched across the internet| G
    R -.->|fallback| RL
    RL -.-> G
```

See the [design](../superpowers/specs/2026-11-29-byoc-runner-design.md#the-runner-link) and the [runner components](../architecture/diagrams/c3b-runner-components.md).

## Amendments

- 2026-12-10, [ADR 0028](0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md)
  supersedes the loopback WebSocket sketch with the implemented stdio bridge.

- 2026-11-29, proposed with [ADR 0016](0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md): The link also carries plugin content, addressed by content hash: the runner fetches each session's loadout manifest with `loadout.get` and the files it lacks with `blob.get`. Leases carry the run's pinned loadouts.
- 2026-11-29, proposed with [ADR 0017](0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md): Every MCP tool call travels over the link as `tool.call`, with tool names namespaced as `<server>__<tool>`, to the factory MCP gateway. Leases carry no MCP secrets, and `tools.list` and `tools.listed` are retired, because the factory lists local servers itself.
- 2026-11-29, proposed in Wave 2 with [D1](../architecture/diagrams/d1-deployment-and-runner-topologies.md) and [S7](../architecture/diagrams/s7-pair-a-runner.md): On the same host as a factory that runs in a container, the container publishes the gateway's QUIC (UDP) port on the host's loopback address only, and the pairing ticket carries `127.0.0.1:<port>`. A runner on that host dials it directly, without a relay.
- 2026-11-29, following [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) (accepted): "requester" in this record means the owner.
