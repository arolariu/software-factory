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

  Owner->>Portal: Add runner (Settings, Runners)
  Portal->>Factory: POST /api/runners/pairings
  Factory->>Factory: Create a one-time secret and a ticket valid 10 minutes
  Note over Factory: Ticket: gateway key, addresses, relay, one-time secret.<br/>Pairing state waiting. Unused after 10 minutes: expired.
  Factory-->>Portal: 201 with the pairing id, ticket and expiry
  Portal-->>Owner: Ticket and the pair command
  Owner->>Runner: factory-runner pair, with the ticket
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
  Note over Runner,Gateway: Both ends verify each other's keys. A relay sees only ciphertext.
  Gateway->>Factory: Hand the link over on loopback (WebSocket)
  Note over Runner,Factory: From here on, link messages pass through the gateway
  Runner->>Factory: Present the one-time secret
  critical Check the secret once
    Factory->>Factory: Bind the runner key to the owner
  option The secret is used, wrong or expired
    Factory-->>Runner: Refuse and close the link
  end
  Factory-->>Runner: Key bound, waiting for the Copilot approval
  Note over Factory: Pairing state needs_copilot
  Portal->>Factory: Read the pairing state
  Factory-->>Portal: needs_copilot
  Owner->>Portal: Approve Copilot for this runner
  Portal->>Factory: Start the runner's BYOC grant
  Factory->>GitHub: Device authorization request
  GitHub-->>Factory: User code and verification address
  Factory-->>Portal: Show the code
  Owner->>GitHub: Enter the code and approve
  loop Until approved or the code expires
    Factory->>GitHub: Poll for the grant
  end
  GitHub-->>Factory: BYOC grant
  Factory->>Factory: Keep the refresh token in the vault
  Note over Factory: Pairing state paired
  Factory-->>Runner: Paired
  Runner->>Factory: hello (protocol versions, capacity)
  Factory-->>Runner: welcome
  loop Every 30 seconds
    Runner->>Factory: heartbeat (capacity)
  end
  Note over Runner,Factory: 3 minutes without a heartbeat: offline. The runner redials the link, backing off from 1 to 30 seconds.
```

## Notes

- **Which state comes when.** This diagram follows the pairing API's states: `waiting`, `needs_copilot`, `paired`, `expired`. The key is bound at `needs_copilot`, and the pairing is `paired` only once the runner's BYOC grant exists. The BYOC design's own sequence says "Paired" before the Copilot approval, while its Excalidraw frame 06 shows "paired" after the grant; the API's states settle it.
- **Routes** (BYOC design): `POST /api/runners/pairings` answers `201 {pairingId, ticket, expiresAt}`; `GET /api/runners/pairings/{id}` gives the state; `POST /api/runners/{id}/copilot-grant` starts the grant; `DELETE /api/runners/{id}` unpairs and sends `runner.unpaired`.
- Pairing starts only from the owner's click ([ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md), rule 7). The ticket is single-use and valid 10 minutes, and an unpaired key is never accepted again ([M4](m4-runner-and-lease-states.md)).
- **Same host with a containerized factory.** The factory's container publishes the gateway's UDP port on 127.0.0.1 only, and the ticket carries `127.0.0.1:<port>` (ADR 0008's proposed amendment). On desktop, the gateway listens on loopback directly. Topologies are drawn in [D1](d1-deployment-and-runner-topologies.md).
- **Same network.** No discovery: addresses come only from the ticket and the relay. Without a relay, a changed address needs a new pairing.
- **Remote.** The relay admits any key with a per-client rate limit; the gateway decides who gets in ([ADR 0008](../../adr/0008-runners-reach-the-factory-over-one-iroh-link.md)).
- The BYOC grant is the grant of the instance's GitHub App that only this runner uses, for its sessions' Copilot calls and its git on GitHub ([ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md), proposed). Its refresh token never leaves the vault, and the factory rotates it when the runner's work ends ([ADR 0009](../../adr/0009-byoc-credentials-are-issued-on-demand-and-rotated.md)). When it needs renewal, the runner goes back to `needs_copilot`, and Needs you asks "Approve Copilot again for {runner}".
- Proposed: a runner in `needs_copilot` keeps its link but gets no leases, and the owner can finish the approval later from the runner's page in Settings.
- Provisional: the BYOC protocol names the message that presents the secret and the one that says "paired"; `hello`, `welcome` and `heartbeat` are its names. Pairing on the link uses the ALPN `software-factory/runner-link/1` (BYOC proofs plan).

## Sources

[ADR 0008](../../adr/0008-runners-reach-the-factory-over-one-iroh-link.md) and its amendment · [ADR 0009](../../adr/0009-byoc-credentials-are-issued-on-demand-and-rotated.md) · [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md) · [ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) · [BYOC runner design](../../superpowers/specs/2026-11-29-byoc-runner-design.md) · [BYOC runner proofs](../../superpowers/plans/2026-11-29-byoc-runner-proofs.md) · [BYOC diagrams](../byoc-runner/README.md)
