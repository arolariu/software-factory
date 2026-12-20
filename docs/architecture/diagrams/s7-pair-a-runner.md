# S7 · Pair and authorize a runner

What does the pairing ticket establish and what still needs GitHub approval?

```mermaid
sequenceDiagram
  actor Owner
  participant Factory
  participant Gateway as Rust gateway
  participant Runner
  participant GitHub
  Owner->>Factory: Add runner in Runners
  Factory-->>Owner: Single-use ticket, valid ten minutes
  Owner->>Runner: Pair via stdin (POSIX or PowerShell) or local UI
  Runner->>Gateway: Connect by iroh, directly or via relay
  Gateway->>Factory: Report connection over private stdio
  Runner->>Factory: pair.claim through gateway
  Factory->>Factory: Consume ticket and bind runner key
  Factory-->>Runner: needs_copilot
  Owner->>Factory: Authorize this runner
  Factory->>GitHub: Start separate device flow
  Owner->>GitHub: Approve
  Factory->>GitHub: Verify owner
  Factory->>Factory: Store runner grant in vault
  Factory-->>Runner: pairing.updated with paired state
  loop Connected
    Runner->>Factory: Heartbeat through gateway
    Factory-->>Runner: Pairing state
  end
```

The [pairing panel](../../../src/web/slices/runners/RunnerPairingPanel.svelte)
offers a replacement after expiry. CLI examples use `--ticket-stdin` rather
than a ticket argument. Use the local UI to keep the ticket out of shell history.
A runner can stay connected while awaiting approval. Its heartbeat interval is
30 seconds. Worker metadata is published asynchronously to ready artifact branches.
Unpairing removes access; do not reuse a revoked runner key. This sequence does
not schedule a session.

[Runner API](../../../src/server/slices/runners/routes.ts) · [Protocol](../../../src/server/slices/runners/protocol/protocol.ts) ·
[ADR 0028](../../adr/0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md) ·
[Deployment paths](d1-deployment-and-runner-topologies.md)
