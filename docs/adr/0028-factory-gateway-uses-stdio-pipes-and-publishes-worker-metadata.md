---
status: proposed
date: 2026-12-10
supersedes: []
superseded_by: []
amends: ["0008"]
amended_by: []
---

# The factory gateway bridges runner links over private stdio NDJSON pipes and publishes worker metadata

The factory server supervises `factory-gateway` as a child process over private stdin/stdout newline-delimited JSON (NDJSON) pipes instead of a loopback WebSocket, runs per-runner GitHub Copilot authorization in isolated `runner_copilot_flows` and `runner_copilot_grants` tables, and asynchronously publishes non-secret immutable `workers/<runner-id>/meta-<rev>.json` snapshots onto ready repository artifact branches through namespace-scoped `ArtifactStore` reconciliation.

## Context

- [ADR 0008](0008-runners-reach-the-factory-over-one-iroh-link.md) (proposed) establishes that runners reach the factory over one iroh QUIC runner link terminated by a small Rust gateway child process, and originally described the gateway forwarding each runner link to a second loopback-only WebSocket listener in the factory server.
- Opening a loopback WebSocket listener requires adding WebSocket dependencies to both the Node server (`package.json`) and the Rust workspace (`src-byoc/Cargo.toml`) plus a second local TCP listener and channel-token handshake, even though the factory server already owns the `factory-gateway` child process and its stdio file descriptors.
- [ADR 0009](0009-byoc-credentials-are-issued-on-demand-and-rotated.md) and [ADR 0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) require each runner to hold its own BYOC grant of the instance's GitHub App, kept in the vault (`credentials.sqlite`) and rotated on unpair, separate from the owner's portal grant (`delegated_grants`).
- The [issue 91 decision](issue-decisions.md#artifact-storage) reserves `workers/` on the owner-scoped orphan artifact branch (`software-factory-artifacts-<owner-alias>`) with immutable digest checks in `ArtifactStore` (`artifact_effects`). Work-item `attachments/` uploads are owner-initiated foreground writes, while `workers/` metadata publication is a background non-blocking write that must never stall `attachments/` or fail local pairing mutations.

## Decision

1. **Private stdio NDJSON bridge (amends ADR 0008).** The factory server MUST spawn `factory-gateway` with `stdio: ['pipe', 'pipe', 'pipe']` and MUST NOT open a second loopback WebSocket listener for runner links. The server MUST deliver the vault-stored 32-byte Ed25519 gateway secret key only on stdin in the initial `init` NDJSON command (never in CLI arguments, environment variables, logs, or `factory.sqlite`). All gateway commands (`init`, `policy`, `send`, `close`, `shutdown`) and events (`ready`, `fatal`, `conn_opened`, `frame`, `conn_closed`, `error`) MUST travel over stdin/stdout as NDJSON lines capped at 1 MiB.
2. **Connection admission and destructive-reset guardrail.** `factory-gateway` MUST enforce the server-pushed `allowedKeys`, `revokedKeys`, and `allowPairing` policy (bounding concurrent unauthenticated pairing connections to 8 with a 15-second handshake deadline). QUIC application close code `NOT_ALLOWED` (`refused: true`) MUST be sent only for revoked/unpaired keys or unknown keys when pairing is closed; protocol-version mismatches (`UNSUPPORTED_PROTOCOL`) and transient errors MUST return JSON-RPC errors and close gracefully so a runner never wipes valid local credentials. An unpaired runner's public key MUST NOT be accepted again.
3. **Isolated per-runner BYOC Copilot flows and grants.** Per-runner GitHub App device flows MUST live in `runner_copilot_flows` (owned by `byoc`) rather than `management_flows`, and completed grants MUST persist encrypted tokens in `credentials.sqlite` referenced by `runner_copilot_grants` (owned by `identity`) rather than `delegated_grants`. Completion MUST verify the approving GitHub account matches the owner's identity. Unpairing (whether owner-initiated or runner-initiated via `runner.unpair`) MUST cancel any active runner flow, revoke the runner's key in `factory-gateway`, and best-effort rotate and delete its vault entry.
4. **Non-secret immutable `workers/` metadata and namespace-scoped reconciliation.** On pairing claim (`pair.claim`), Copilot approval completion, rename, and unpair, the factory SHOULD asynchronously publish an immutable `workers/<runner-id>/meta-<rev>.json` record via `ArtifactStore` (`artifact_effects`) onto each connected GitHub repository whose artifact branch is `ready`. The payload MUST follow a strict non-secret allowlist (`schemaVersion`, `revision`, `runnerId`, `name`, `publicKey`, `gatewayId`, `platform`, `arch`, `version`, `state`, `pairedAt`, `updatedAt`) and MUST NOT include direct/LAN IP addresses, relay URLs, tokens, or secrets. Local SQLite runner mutations MUST commit first and MUST NOT fail when artifact branches are unavailable or drifted. `ArtifactStore` reconciliation MUST be namespace-scoped so unsettled background `workers/` effects are marked `abandoned` rather than triggering `ARTIFACT_BRANCH_NEEDS_RECOVERY` on `attachments/`.
5. **Packaging and preconditions.** `factory-gateway` MUST be built with the pinned Rust `1.95.0` toolchain using `--locked` (ADR 0024) and packaged at `dist/bin/factory-gateway` (`.exe` on Windows) in both the container image and the desktop sidecar runtime stage. If the binary is missing or fails to bind, the factory server MUST continue serving and report gateway state `unavailable` (returning `CAPABILITY_UNAVAILABLE` on pairing creation) without feature flags (ADR 0011).

## Considered options

- **Private stdio NDJSON pipes between Fastify and `factory-gateway` (Chosen).** Zero new npm or Rust networking dependencies, no second local TCP listener or channel-token handshake, keeps untrusted QUIC packet parsing isolated from Fastify's vault address space, and supports both in-memory pipe unit tests and real-binary loopback QUIC integration tests.
- **Loopback WebSocket between `factory-gateway` and Fastify.** Matches ADR 0008's original wording literally, but adds WebSocket libraries on both sides (`ws`/`@fastify/websocket` and `tokio-tungstenite`) plus an extra local port and auth handshake for no security or operational benefit when Fastify owns the child process.
- **In-process Node native addon (`napi-rs`) wrapping `factory-link`.** Avoids pipe framing, but places untrusted QUIC parsing and `unsafe` FFI inside Fastify's vault process, risks Tokio-inside-libuv shutdown hangs, complicates cross-OS native packaging, and reverses ADR 0008's rejection of Node bindings.
- **Reusing `management_flows`/`delegated_grants` or overwriting one `workers/<runner-id>/meta.json` path.** Leaks runner device flows into Settings authorization endpoints, risks clobbering the owner's portal grant, and conflicts with `ArtifactStore`'s immutable digest verification.

## Consequences

- **Good:** Zero new npm or Rust networking dependencies; no extra local ports; strict memory isolation between untrusted QUIC traffic and the vault; clean separation between owner portal grants and per-runner BYOC grants; durable non-secret runner metadata on ready artifact branches without risking work-item attachment availability.
- **Cost:** Adds a Rust builder stage (`rust:1.95.0-slim-bookworm` pinned by digest) to `Containerfile`, adds `factory-gateway` compilation to `scripts/package-desktop-sidecar.sh`, and adds two forward-only migrations (`20261210140000-byoc-runners-and-pairings.sql` and `20261210140100-identity-runner-copilot-grants.sql`).
- **Follow-ups:** Record this amendment in [ADR 0008](0008-runners-reach-the-factory-over-one-iroh-link.md) when accepted; update [S7 Pair a runner](../architecture/diagrams/s7-pair-a-runner.md) and [C3a Factory server components](../architecture/diagrams/c3a-factory-server-components.md) in the same PR; wire real-binary `scripts/test-byoc.sh` into Wave 4 CI checks (ADR 0025).

## Amendments

- 2026-12-10: Proposed alongside the BYOC pairing, gateway, and runner management implementation.

## References

- [Pairing instructions](../operations.md#pair-a-runner) · [Gateway supervisor](../../src/server/slices/runners/gateway-supervisor.ts) · [Worker snapshots](../../src/server/slices/runners/worker-artifacts.ts)
- [ADR 0008](0008-runners-reach-the-factory-over-one-iroh-link.md) · [ADR 0009](0009-byoc-credentials-are-issued-on-demand-and-rotated.md) · [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) · [ADR 0021](0021-each-module-owns-its-tables-and-migrations-are-timestamped.md) · [ADR 0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) · [ADR 0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) · [ADR 0024](0024-the-factory-pins-sdk-runtime-and-protocol-versions.md)
- [issue 91 decision](issue-decisions.md#artifact-storage)
- [S7 Pair a runner](../architecture/diagrams/s7-pair-a-runner.md) · [C3a Factory server components](../architecture/diagrams/c3a-factory-server-components.md)
