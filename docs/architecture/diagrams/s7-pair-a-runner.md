# S7 · Pair a runner

**Question it answers:** how does the owner pair a runner with the factory, on the same host, on the same network and remotely, up to its first heartbeat?

```mermaid
sequenceDiagram
  autonumber
  actor Owner as Owner
  participant Portal as Portal
  participant Factory as Factory server<br/>pairing and runner registry
  participant Gateway as Gateway<br/>Rust, iroh
  participant Relay as Relay
  participant Runner as Runner<br/>factory-runner
  participant GitHub as GitHub<br/>device flow

  Owner->>Portal: Add runner (Settings › Runners)
  Portal->>Factory: POST /api/runners/pairings
  Factory->>Factory: Create a one-time secret and sf-pair-1.{base64url} ticket valid 10 minutes
  Note over Factory: Ticket: gateway key, direct addresses, relay, one-time secret, instance name.<br/>Pairing state waiting; gateway allowPairing = true. Unused after 10 minutes: expired.
  Factory-->>Portal: 201 with pairingId, ticket and expiresAt
  Portal-->>Owner: Ticket and factory-runner pair command
  Owner->>Runner: factory-runner pair {ticket} (or paste in local runner UI)
  Runner->>Runner: Create the runner key, keep it in the OS key store
  alt Same host
    Runner->>Gateway: Dial the gateway key on loopback
    Note over Runner,Gateway: Factory in a container: 127.0.0.1 and the published UDP port from the ticket
  else Same network
    Runner->>Gateway: Dial the gateway key at the ticket's direct addresses
  else Remote
    alt The routers allow hole punching
      Runner->>Gateway: Dial the gateway key on a hole-punched path
    else Otherwise
      Runner->>Relay: Dial through the ticket's relay
      Relay->>Gateway: Forward ciphertext on the gateway's relay connection
    end
  end
  Note over Runner,Gateway: Both ends verify each other's keys (ALPN software-factory/runner-link/1).<br/>A relay sees only ciphertext.
  Gateway->>Factory: conn_opened over private stdio NDJSON pipes
  Note over Runner,Factory: From here on, 1 MiB-capped JSON-RPC frames pass over stdin/stdout NDJSON
  Runner->>Factory: pair.claim (secret, runnerName, platform, arch, version, protocolVersions)
  critical Check the one-time secret once (IMMEDIATE SQLite transaction)
    Factory->>Factory: Bind runner key to owner (state needs_copilot, rev 1) and push gateway policy
    Factory--)GitHub: Async non-blocking workers/{runnerId}/meta-1.json (ready artifact branches)
  option Secret is used, wrong, expired, or protocol unsupported
    Factory-->>Runner: JSON-RPC error and graceful close
  option Key was previously unpaired
    Factory-->>Runner: Close with QUIC NOT_ALLOWED (refused)
  end
  Factory-->>Runner: pair.claim result (instanceName, runnerId, state: needs_copilot)
  Note over Factory: Pairing state needs_copilot
  Portal->>Factory: Poll GET /api/runners/pairings/{id}
  Factory-->>Portal: needs_copilot (runnerId)
  Owner->>Portal: Approve Copilot for this runner
  Portal->>Factory: POST /api/runners/{id}/copilot-grant
  Factory->>GitHub: Device authorization request (isolated runner_copilot_flows)
  GitHub-->>Factory: User code and verification address
  Factory-->>Portal: Show the code
  Owner->>GitHub: Enter the code and approve
  loop Until ready or expired
    Factory->>GitHub: Background poll for the BYOC grant
    Portal->>Factory: Poll GET /api/runners/{id}/copilot-grant/{flowId}
  end
  Portal->>Factory: POST /api/runners/{id}/copilot-grant/{flowId}/complete
  Factory->>Factory: Verify owner identity, store BYOC grant in vault (runner_copilot_grants), set paired (rev 2)
  Factory--)GitHub: Async non-blocking workers/{runnerId}/meta-2.json (ready artifact branches)
  Note over Factory: Pairing state paired
  Factory-->>Runner: pairing.updated ({ state: "paired" })
  Runner->>Factory: hello (runnerId, version, platform, arch, protocolVersions, capacity)
  Factory-->>Runner: welcome (protocolVersion, pairingState, heartbeatIntervalSecs)
  loop Every 30 seconds
    Runner->>Factory: heartbeat (capacity, runningSessions, parkedSessions, path)
    Factory-->>Runner: { ok: true, pairingState }
  end
  Note over Runner,Factory: 3 minutes without a heartbeat: offline. The runner redials the link, backing off from 1 to 30 seconds.
```

## Notes

- **Which state comes when.** This diagram follows the pairing API's states: `waiting`, `needs_copilot`, `paired`, `expired`. The key is bound at `needs_copilot`, and the pairing is `paired` only once the runner's BYOC grant exists.
- **Routes:** `GET /api/runners` reads gateway status, BYOC settings, and non-unpaired runners; `POST /api/runners/pairings` answers `201 { pairingId, ticket, expiresAt }`; `GET /api/runners/pairings/{id}` gives the state; `DELETE /api/runners/pairings/{id}` cancels an unused pairing; `POST /api/runners/{id}/copilot-grant`, `GET /api/runners/{id}/copilot-grant/{flowId}`, `POST /api/runners/{id}/copilot-grant/{flowId}/complete`, and `DELETE /api/runners/{id}/copilot-grant/{flowId}` drive the isolated per-runner device flow; `PATCH /api/runners/{id}` renames or sets the default runner; `DELETE /api/runners/{id}` unpairs, revokes the key, sends `runner.unpaired`, and best-effort rotates/deletes the BYOC grant.
- **Private stdio NDJSON bridge ([ADR 0028](../../adr/0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md), proposed).** Fastify spawns `factory-gateway` with private stdin/stdout NDJSON pipes instead of opening a loopback WebSocket, passing the vault-stored gateway Ed25519 secret key only via stdin `init`.
- **Worker metadata publication (ADR 0028).** Pairing claim, Copilot approval completion, rename, and unpair asynchronously write immutable, non-secret `workers/<runner-id>/meta-<rev>.json` files (omitting direct IPs, relay URLs, tokens, and secrets) through `ArtifactStore` onto ready repository artifact branches without ever blocking local pairing or `attachments/` uploads.
- Pairing starts only from the owner's click ([ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md), rule 7). The `sf-pair-1.<base64url>` ticket is single-use and valid 10 minutes, and an unpaired key is permanently rejected with QUIC `NOT_ALLOWED` ([M4](m4-runner-and-lease-states.md)).
- **Same host with a containerized factory.** The factory's container publishes the gateway's UDP port on `127.0.0.1` only (`FACTORY_GATEWAY_PORT`), and `FACTORY_GATEWAY_ADVERTISE_ADDR` puts `127.0.0.1:<port>` into generated tickets (ADR 0008's proposed amendment). On desktop, direct-only mode binds `127.0.0.1:<port>` directly. Topologies are drawn in [D1](d1-deployment-and-runner-topologies.md).
- **Same network.** No discovery: addresses come only from the ticket and the relay. Without a relay, a changed address needs a new pairing.
- **Remote.** The relay admits any key with a per-client rate limit; the gateway decides who gets in ([ADR 0008](../../adr/0008-runners-reach-the-factory-over-one-iroh-link.md)).
- The BYOC grant is the grant of the instance's GitHub App that only this runner uses, stored in `credentials.sqlite` and referenced by `runner_copilot_grants` ([ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md), proposed; ADR 0028). Its refresh token never leaves the vault, and the factory rotates and deletes it on unpair ([ADR 0009](../../adr/0009-byoc-credentials-are-issued-on-demand-and-rotated.md)).
- A runner in `needs_copilot` keeps its link (`hello`/`welcome`/`heartbeat` report `pairingState: "needs_copilot"`) so the owner can finish approval later from **Settings › Runners**, at which point the server pushes `pairing.updated`.
- Pairing and live sessions on the link use the ALPN `software-factory/runner-link/1` and newline-delimited JSON-RPC 2.0 (`pair.claim`, `hello`, `welcome`, `heartbeat`, `pairing.updated`, `runner.unpair`, `runner.unpaired`).

## Sources

[ADR 0008](../../adr/0008-runners-reach-the-factory-over-one-iroh-link.md) · [ADR 0009](../../adr/0009-byoc-credentials-are-issued-on-demand-and-rotated.md) · [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md) · [ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) · [ADR 0028](../../adr/0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md) · [BYOC pairing, gateway, and runner management design](../../superpowers/specs/2026-12-10-factory-byoc-pairing-and-gateway-design.md) · [BYOC runner design](../../superpowers/specs/2026-11-29-byoc-runner-design.md) · [BYOC diagrams](../byoc-runner/README.md)
