# Software Factory BYOC Pairing, Gateway, and Runner Management

**Date:** 2026-12-10  
**Status:** Approved (2026-12-10)  
**Relates to:** [BYOC runner design](2026-11-29-byoc-runner-design.md), [BYOC runner distribution, OS service, and embedded local UI](2026-12-10-byoc-runner-distribution-and-ui-design.md), [Artifact branch storage](2026-12-09-artifact-branch-storage-design.md), [ADRs 0004–0009, 0011, 0018, 0021–0024](../../adr/README.md), [S7 Pair a runner](../../architecture/diagrams/s7-pair-a-runner.md), [D1 Deployment and runner topologies](../../architecture/diagrams/d1-deployment-and-runner-topologies.md)

---

## 1. Intent and the Why

A parallel stream is completing the `factory-runner` MVP inside `src-byoc/` ([2026-12-10-byoc-runner-distribution-and-ui-design.md](2026-12-10-byoc-runner-distribution-and-ui-design.md)): a single cross-platform binary with CLI and embedded local web UI that pairs using a `sf-pair-1.<base64url>` ticket over `factory-link` (`iroh 1.5.0`, ALPN `software-factory/runner-link/1`), claims a pairing via `pair.claim`, and maintains a persistent bidirectional JSON-RPC 2.0 session (`hello`/`welcome`, `heartbeat`, `runner.unpaired`).

Today, nothing on the Software Factory server or portal side can generate those tickets, terminate the iroh QUIC link, manage paired runners, approve a runner's BYOC Copilot grant, or publish durable runner metadata.

This design wires all missing Software Factory-side pieces so that an owner can:

1. Generate a single-use, 10-minute pairing ticket in **Settings › Runners** (or **Runners** in the rail).
2. Paste that ticket into `factory-runner` (CLI or local runner UI) on the same computer, on the same LAN, or across the internet via an iroh relay.
3. Complete the runner's dedicated GitHub Copilot device-flow grant (`needs_copilot` → `paired`) inside Software Factory.
4. See live runner state (online/offline, `direct` vs `relay` path, platform/version, reported capacity) and manage runners (rename, set default, unpair, configure relay).
5. Have Software Factory publish durable, non-secret `workers/<runner-id>/meta-<rev>.json` records onto ready repository artifact branches (`software-factory-artifacts-<owner-alias>`) for cross-device visibility while keeping live control and reconnection on iroh.

### Done-when criteria

The work is complete when:

1. A real `factory-gateway` binary spawned by Fastify accepts a real `factory-link` client over loopback QUIC, completes `pair.claim` → `needs_copilot` → Copilot device-flow grant → `paired` → `hello`/`welcome` → `heartbeat` → `runner.unpaired`, and permanently rejects the unpaired runner's public key on subsequent reconnects.
2. Fault cases pass in automated tests: expired ticket, reused ticket, unknown method on an unauthenticated pairing stream, invalid/mismatched `runnerId`, gateway crash and automatic respawn by Fastify, and secret-hygiene scans proving neither the gateway private key, pairing secret, nor runner Copilot token appears in `factory.sqlite`, logs, HTTP DTOs, or artifact-branch JSON.
3. Non-secret `workers/<runner-id>/meta-<rev>.json` commits succeed via `ArtifactStore` (`artifact_effects`) when a repository's artifact branch is `ready`, and never block pairing/unpairing when branches are unavailable or drifted.
4. **Settings › Runners** renders cleanly under [DESIGN.md](../../../DESIGN.md) tokens, supports the full add/approve/manage/unpair/relay lifecycle, and passes Vitest browser tests.
5. `npm run check`, `npm run coverage` (both 95% server and UI thresholds), `bash scripts/test-byoc.sh` (`cargo fmt --check`, `cargo clippy -D warnings`, `cargo test --locked`), and packaging scripts (`Containerfile` / `scripts/package-desktop-sidecar.sh`) are green.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals

- **Zero-dependency Rust gateway bridge (`src-byoc/gateway`):** a small `factory-gateway` binary in the existing `src-byoc/` Cargo workspace reusing `factory-link` (`iroh 1.5.0`) and communicating with Fastify over private stdin/stdout NDJSON pipes.
- **Exact interoperability with the `src-byoc` runner MVP:** implements the `sf-pair-1.<base64url>` ticket format and newline-delimited JSON-RPC 2.0 messages (`pair.claim`, `hello`, `welcome`, `heartbeat`, `runner.unpaired`) defined in [2026-12-10-byoc-runner-distribution-and-ui-design.md](2026-12-10-byoc-runner-distribution-and-ui-design.md).
- **End-to-end pairing and per-runner Copilot authorization:** creates single-use 10-minute pairings, binds runner Ed25519 keys, runs the per-runner GitHub App device flow (`needs_copilot` → `paired`), and rotates/revokes the grant on unpair ([ADR 0009](../../adr/0009-byoc-credentials-are-issued-on-demand-and-rotated.md)).
- **Resilient reconnection via iroh relay:** supports `none` (direct loopback/LAN), `n0` (dev public relay), and `url` (self-hosted `iroh-relay`) so `EndpointId + RelayUrl` survives IP/NAT changes without re-pairing.
- **Factory-published `workers/` artifact metadata:** commits non-secret `workers/<runner-id>/meta-<rev>.json` snapshots to ready artifact branches through the existing single-writer `ArtifactStore` ledger ([2026-12-09-artifact-branch-storage-design.md](2026-12-09-artifact-branch-storage-design.md)).
- **Complete portal UI:** dedicated **Runners** page (`/settings/runners`) with ticket creation, live pairing progress, inline Copilot device approval, runner list/actions, and relay settings.
- **Packaging parity:** builds and bundles `factory-gateway` in `Containerfile` and `scripts/package-desktop-sidecar.sh`, while degrading cleanly to `CAPABILITY_UNAVAILABLE` if the binary is absent in a raw dev checkout.

### Non-Goals

- **BYOC run dispatch, leases, session containers, loadout fetching, and MCP tool forwarding** (covered by [2026-11-29-byoc-runs-and-dispatch-design.md](2026-11-29-byoc-runs-and-dispatch-design.md); this slice establishes the authenticated bidirectional channel those RPCs plug into).
- **Runner-side reading or writing of the Git artifact branch.** Runners hold zero GitHub tokens at rest ([ADR 0009](../../adr/0009-byoc-credentials-are-issued-on-demand-and-rotated.md)); a disconnected runner cannot authenticate to a private repository, so live reconnection relies on iroh relays while the Factory remains the sole writer of `software-factory-artifacts-<owner-alias>`.
- **Provisioning or automating the Azure `iroh-relay` VM** (delivery slice 7 of the BYOC runner spec).
- **Multi-owner or shared runners** ([ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md)).

### Anti-Goals (Failure Conditions Even If Code Works)

- **Secrets leaked anywhere:** the gateway Ed25519 secret key, pairing one-time secret, or runner Copilot tokens written to `factory.sqlite` plaintext, logs, audit rows, error responses, `GET` DTOs, or `workers/<runner-id>/meta-<rev>.json`.
- **Network/IP leakage on GitHub:** committing loopback, LAN, or host IP addresses into `workers/<runner-id>/meta-<rev>.json` (connected repositories may be public).
- **Exposed Factory HTTP API or extra unauthenticated local ports:** runners or external hosts able to reach Fastify's HTTP server directly.
- **Resurrecting an unpaired runner key:** an unpaired Ed25519 key ever accepted again on reconnect or re-pairing.
- **Feature flags or stub toggles:** violating [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md). Unavailability must reflect a real precondition (for example, `factory-gateway` binary missing or failed to bind).
- **Blocking local pairing on artifact-branch errors:** local SQLite commits first ([ADR 0005](../../adr/0005-how-the-parts-connect.md)); drifted or unavailable artifact branches must never prevent pairing or unpairing.

---

## 3. Constraints and ADR Alignment

- **Stack & storage ([ADR 0002](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md)–[ADR 0005](../../adr/0005-how-the-parts-connect.md)):** Svelte 5 SPA, Node 24.22.3 + Fastify 5.12.8 modular monolith, `better-sqlite3` (`factory.sqlite`) + separate encrypted vault (`credentials.sqlite`), TypeBox wire schemas. Zero new npm dependencies required.
- **Proposed amendment to [ADR 0008](../../adr/0008-runners-reach-the-factory-over-one-iroh-link.md):** replaces the gateway-to-server loopback WebSocket with private stdin/stdout NDJSON pipes between Fastify and its spawned `factory-gateway` child process, eliminating extra local TCP listeners and WebSocket dependencies on both sides while keeping the exact process trust boundary.
- **One owner & preconditions ([ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md)):** every runner route requires the authenticated owner session plus `Origin` + `X-CSRF-Token` on mutations. Every external write (creating a pairing, approving a BYOC grant, unpairing, publishing `workers/` metadata) originates from an explicit owner action.
- **Module ownership & migrations ([ADR 0021](../../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md)):** `src/server/byoc/` owns `byoc_settings`, `runners`, and `runner_pairings`; `src/server/identity/` owns `runner_copilot_grants`. New migrations use timestamped forward-only filenames (`YYYYMMDDHHMMSS-<module>-<slug>.sql`) registered in `src/server/persistence/migrations.ts`, with both `factory.sqlite` and `credentials.sqlite` backed up automatically prior to migration.
- **Vault discipline ([ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md)):** vault writes commit separately from SQLite; failed SQLite writes compensate by deleting newly written vault entries, and replaced/revoked vault entries are deleted only after SQLite commits.
- **Untrusted inputs ([ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)):** every incoming frame from `factory-gateway` is capped at 1 MiB, JSON-parsed defensively, and TypeBox-validated; runner-supplied strings (`runnerName`, `platform`, `arch`, `version`) are strictly length-capped and stripped of control/hidden characters before storage or display.
- **Rust & repo conventions ([ADR 0024](../../adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md)):** `src-byoc/gateway` uses edition 2024, Rust `1.95.0`, exact `=x.y.z` workspace pins, `unsafe_code = "forbid"`, `cargo ... --locked`, and sibling `tests.rs` unit tests. Automation scripts remain Bash-only (`scripts/*.sh`). Every new source file under `src/` and `src-byoc/` required by the container build is added to `.containerignore`.

---

## 4. Approaches Considered

*(Direct HTTPS/WebSocket from `factory-runner` to Fastify was dropped before comparison because it contradicts the `factory-link` / iroh contract already being implemented in `src-byoc` and fails for desktop instances behind NAT without a VPN or tunnel.)*

| Approach | Shape | Trade-offs | Outcome |
| --- | --- | --- | --- |
| **1. Rust `factory-gateway` child process over private stdio NDJSON pipes** | Add `src-byoc/gateway` sharing `factory-link`. Fastify spawns it, sends bootstrap config (vault link key, port, relay) on stdin, and exchanges multiplexed NDJSON connection/frame events on stdin/stdout. | **For:** Zero new npm or Rust networking dependencies; no extra local TCP port or channel-token auth to harden; keeps untrusted QUIC parsing isolated from Fastify's vault memory; deterministic child-process teardown; easy Vitest mocking plus real-binary integration tests.<br>**Against:** Narrowly amends ADR 0008's loopback WebSocket detail; requires ~120 lines of child-process supervision in Fastify and bundling `factory-gateway` in container/desktop builds. | **Selected by the owner** |
| **2. Rust `factory-gateway` child process over a loopback WebSocket** | Same `src-byoc/gateway` binary spawned by Fastify, bridging each iroh link to a second loopback-only WebSocket listener in Fastify authenticated with a per-launch channel token. | **For:** Matches ADR 0008's original wording literally.<br>**Against:** Adds WebSocket libraries to both `package.json` (`ws`/`@fastify/websocket`) and `src-byoc/Cargo.toml` (`tokio-tungstenite`) plus an extra loopback TCP port and auth handshake for zero gain when Fastify already owns the child process. | Not chosen |
| **3. In-process Node native addon (`napi-rs`) wrapping `factory-link`** | Compile `factory-link` as a `.node` native addon loaded inside the Node 24 process. | **For:** Single process, no pipe framing.<br>**Against:** Puts untrusted QUIC packet parsing and `unsafe` FFI in the same address space as the credential vault; risks tokio-inside-libuv shutdown hangs in Fastify and Vitest; complicates cross-OS native addon packaging; reverses ADR 0008's rejection of Node bindings. | Rejected |

---

## 5. Architecture Overview

```mermaid
flowchart TB
  subgraph Browser["Owner Browser (Zone 1)"]
    UI["Settings › Runners<br/>Ticket · Device Approval · List · Relay"]
  end

  subgraph Factory["Factory Server Process — Node 24 + Fastify 5 (Zone 2)"]
    Routes["HTTP Routes<br/>/api/runners/* · /api/settings/byoc"]
    ByocSvc["BYOC Service (src/server/byoc/)<br/>Pairing · Registry · Heartbeats · JSON-RPC"]
    AuthSvc["Authorization Service (management/identity)<br/>Per-Runner GitHub Device Flow"]
    ArtSvc["ArtifactStore (repositories)<br/>workers/&lt;runner-id&gt;/meta-&lt;rev&gt;.json"]
    Sup["Gateway Supervisor<br/>spawn · stdio NDJSON · crash restart"]
    DB[("factory.sqlite<br/>runners · runner_pairings<br/>byoc_settings · runner_copilot_grants")]
    Vault[("credentials.sqlite (Zone 3)<br/>gateway link key · runner BYOC grants")]
  end

  subgraph Gateway["factory-gateway — Rust Child Process (Zone 2b)"]
    Link["factory-link (iroh 1.5.0)<br/>Ed25519 mutual auth · QUIC<br/>ALPN: software-factory/runner-link/1"]
  end

  subgraph Remote["Runner Host (Zone 7)"]
    Runner["factory-runner<br/>CLI + embedded 127.0.0.1 UI"]
  end

  subgraph External["External Services"]
    Relay["iroh Relay<br/>(n0 dev or self-hosted iroh-relay)<br/>ciphertext only"]
    GitHub["GitHub<br/>Device Flow + software-factory-artifacts-&lt;alias&gt;"]
  end

  UI -->|"HTTPS + Session + CSRF"| Routes
  Routes --> ByocSvc
  Routes --> AuthSvc
  ByocSvc --> DB
  ByocSvc --> Vault
  AuthSvc --> Vault
  AuthSvc --> GitHub
  ByocSvc -.->|"async non-blocking"| ArtSvc
  ArtSvc -->|"sole writer"| GitHub
  ByocSvc <--> Sup
  Sup <-->|"private stdin/stdout NDJSON"| Link
  Runner <-->|"QUIC direct / hole-punched"| Link
  Runner <-.->|"QUIC ciphertext fallback"| Relay
  Relay <-.-> Link
```

---

## 6. Detailed Design

### 6.1 `src-byoc/gateway` (`factory-gateway`) and Stdio NDJSON Protocol

Add `gateway` as a workspace member in `src-byoc/Cargo.toml` (`members = ["runner", "link", "gateway", "proofs"]`), producing one binary: `factory-gateway` (`factory-gateway.exe` on Windows). It depends only on crates already pinned in `src-byoc/Cargo.toml` (`factory-link`, `tokio`, `serde`, `serde_json`, `hex`, `uuid`, `zeroize`), keeping `unsafe_code = "forbid"`.

#### Startup and key delivery

1. Fastify spawns `factory-gateway` with `stdio: ['pipe', 'pipe', 'pipe']` and no secrets in CLI arguments or environment variables.
2. Fastify writes one `init` JSON line to stdin containing the hex-encoded 32-byte Ed25519 secret key (read from the vault), desired UDP bind address, relay configuration, and initial key policy:
   ```json
   {
     "type": "init",
     "secretHex": "<64-lowercase-hex>",
     "bindAddr": "127.0.0.1:0",
     "directPaths": true,
     "relay": { "mode": "none" },
     "allowedKeys": ["<endpoint-id>"],
     "revokedKeys": ["<endpoint-id>"],
     "allowPairing": false
   }
   ```
   - `relay` is one of `{ "mode": "none" }`, `{ "mode": "n0" }`, or `{ "mode": "url", "url": "https://..." }`.
   - `factory-gateway` decodes `secretHex` into a `Zeroizing<[u8; 32]>`, binds `LinkEndpoint::bind_on(...)`, clears the input string, calls `endpoint.addr().await` (with `LinkEndpoint`'s 10 s relay wait), and writes one `ready` line to stdout:
     ```json
     {
       "type": "ready",
       "addr": {
         "id": "<iroh-endpoint-id>",
         "direct": ["127.0.0.1:41234"],
         "relay": null
       },
       "boundPort": 41234
     }
     ```
   - If `init` fails (invalid key, port unavailable, relay unreachable), `factory-gateway` writes `{ "type": "fatal", "code": "...", "message": "..." }` to stdout and exits non-zero. If the saved `gateway_port` is occupied on startup, Fastify retries once with port `0` and saves the new port.

#### Bind interface and container address advertisement *(designer's call)*

- **Direct-only on desktop/dev (`relay.mode === 'none'` and not `--container`):** binds `127.0.0.1:<port>` so same-host runners connect with zero Windows Firewall prompt.
- **Relay-enabled (`n0` or `url`) or `--container`:** binds `0.0.0.0:<port>` (so LAN/hole-punched direct paths and container UDP port publishing work).
- **Containerized same-host override ([ADR 0008 amendment](../../adr/0008-runners-reach-the-factory-over-one-iroh-link.md), [D1](../../architecture/diagrams/d1-deployment-and-runner-topologies.md)):** optional env vars `FACTORY_GATEWAY_PORT` (pins container UDP port) and `FACTORY_GATEWAY_ADVERTISE_ADDR` (comma-separated `host:port` list, e.g. `127.0.0.1:41234`). When set, Fastify puts the advertised direct address(es) into generated pairing tickets instead of the container's internal bridge IP.

#### Connection admission and stream forwarding

- `factory-gateway` maintains an in-memory `PolicyState` (`allowedKeys: HashSet<String>`, `revokedKeys: HashSet<String>`, `allowPairing: bool`) updated atomically via stdin `{ "type": "policy", ... }`.
- In `LinkEndpoint::accept`, a remote `EndpointId` is admitted if and only if:
  1. It is **not** in `revokedKeys`, AND
  2. Either it is in `allowedKeys`, OR (`allowPairing == true` AND active unauthenticated pairing connections `< 8`).
- Any other key is closed immediately with `NOT_ALLOWED` (QUIC application error code `1`), which `factory-link` surfaces on the runner as `LinkError::Refused`.
- For each admitted connection, `factory-gateway`:
  1. Assigns a UUID `connId`, accepts the runner's bidirectional stream (`accept_stream()` with a 15 s deadline), and emits `{ "type": "conn_opened", "connId", "remoteKey", "path": "direct" | "relay" | null, "authenticated": boolean }`.
  2. Reads `\n`-delimited lines from `RecvStream` (enforcing a hard 1 MiB line cap — over-limit lines close the connection immediately) and emits `{ "type": "frame", "connId", "line": "<raw-json-rpc-line>" }`.
  3. Writes each stdin `{ "type": "send", "connId", "line": "<raw-json-rpc-line>" }` command as `line + "\n"` to `SendStream` and flushes.
  4. Handles `{ "type": "close", "connId", "refused": boolean }` (closing with `NOT_ALLOWED` when `refused` is true, or graceful close otherwise) and emits `{ "type": "conn_closed", "connId", "reason": "..." }` when the stream or QUIC connection ends.
  5. Enforces a 15-second idle/handshake timeout on unauthenticated (`authenticated == false`) connections so open pairing windows cannot be held open indefinitely.
- On stdin EOF or `{ "type": "shutdown" }`, `factory-gateway` calls `endpoint.close().await` and exits `0`.

#### Supervision in Fastify (`src/server/byoc/gateway-supervisor.ts`)

- Fastify starts the gateway asynchronously after `openManagementRuntime` opens SQLite and the vault (and never blocks HTTP startup if the gateway binary is missing or slow to reach a relay).
- Binary discovery order:
  1. `FACTORY_GATEWAY_BIN` environment variable (if set).
  2. `<artifactDir>/bin/factory-gateway[.exe]` (container and packaged desktop stage).
  3. `<repoRoot>/src-byoc/target/release/factory-gateway[.exe]`, then `debug/factory-gateway[.exe]` (local `npm start` development convenience).
- If no binary is found, gateway state is `'unavailable'` with reason `GATEWAY_BINARY_MISSING`; Fastify keeps running normally and runner mutations return `409 CAPABILITY_UNAVAILABLE` (matching `src/server/http/problems.ts`).
- If the child exits unexpectedly while the server is running, Fastify marks active in-memory connections closed, logs a non-secret warning, and respawns with exponential backoff (1 s → 30 s cap). Updating relay settings performs a clean stop-and-restart with the new config.
- During `server.close()`, Fastify sends `{ "type": "shutdown" }`, closes stdin, and kills the child if it does not exit within 3 seconds.

---

### 6.2 Persistence, Vault, and Identity Integration

#### Vault entries (`credentials.sqlite`)

- **Gateway Ed25519 link key:** 32 random bytes stored under vault binding `JSON.stringify(['byoc', 'gateway-key', 'v1'])` as `{ secretHex: string }`, referenced by `byoc_settings.gateway_key_ref`. Generated once on first gateway startup; if persisting `byoc_settings` fails, the newly created vault entry is deleted immediately.
- **Per-runner BYOC Copilot grants:** stored under vault binding `JSON.stringify([userId, 'runner_copilot', hostId, identityId, registrationBinding, grantId])` with the same `Tokens` structure (`{ accessToken, refreshToken, expiresAt }`) used by `src/server/identity/credentials.ts`.

#### New forward-only SQLite migrations

1. **`YYYYMMDDHHMMSS-byoc-runners-and-pairings.sql`** (owned by `byoc`):
   - `byoc_settings` (`STRICT`, singleton `CHECK (singleton = 1)`):
     - `singleton INTEGER PRIMARY KEY CHECK (singleton = 1)`
     - `version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0)`
     - `gateway_key_ref TEXT`
     - `gateway_port INTEGER CHECK (gateway_port IS NULL OR gateway_port BETWEEN 1 AND 65535)`
     - `relay_mode TEXT NOT NULL DEFAULT 'none' CHECK (relay_mode IN ('none', 'n0', 'url'))`
     - `relay_url TEXT CHECK ((relay_mode = 'url' AND relay_url IS NOT NULL AND relay_url LIKE 'https://%') OR (relay_mode <> 'url' AND relay_url IS NULL))`
     - `account_session_limit INTEGER NOT NULL DEFAULT 3 CHECK (account_session_limit BETWEEN 1 AND 64)`
     - `updated_at INTEGER NOT NULL CHECK (updated_at >= 0)`
   - `runners` (`STRICT`):
     - `id TEXT PRIMARY KEY`
     - `user_id TEXT NOT NULL REFERENCES users(id)`
     - `public_key TEXT NOT NULL UNIQUE`
     - `name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64)`
     - `platform TEXT NOT NULL CHECK (platform IN ('windows', 'macos', 'linux'))`
     - `arch TEXT NOT NULL CHECK (arch IN ('x64', 'arm64'))`
     - `version TEXT NOT NULL CHECK (length(version) BETWEEN 1 AND 64)`
     - `protocol_version INTEGER NOT NULL CHECK (protocol_version >= 1)`
     - `state TEXT NOT NULL CHECK (state IN ('needs_copilot', 'paired', 'unpaired'))`
     - `is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1))`
     - `metadata_revision INTEGER NOT NULL DEFAULT 0 CHECK (metadata_revision >= 0)`
     - `capacity INTEGER NOT NULL DEFAULT 0 CHECK (capacity >= 0)`
     - `running_sessions INTEGER NOT NULL DEFAULT 0 CHECK (running_sessions >= 0)`
     - `parked_sessions INTEGER NOT NULL DEFAULT 0 CHECK (parked_sessions >= 0)`
     - `link_path TEXT CHECK (link_path IS NULL OR link_path IN ('direct', 'relay'))`
     - `connected_at INTEGER`
     - `last_heartbeat_at INTEGER`
     - `created_at INTEGER NOT NULL`
     - `updated_at INTEGER NOT NULL`
     - `unpaired_at INTEGER`
     - `CHECK ((state = 'unpaired' AND unpaired_at IS NOT NULL AND is_default = 0) OR (state <> 'unpaired' AND unpaired_at IS NULL))`
     - Partial unique index: `one_default_runner_per_user ON runners(user_id) WHERE is_default = 1 AND state <> 'unpaired'`.
   - `runner_pairings` (`STRICT`):
     - `id TEXT PRIMARY KEY`
     - `user_id TEXT NOT NULL REFERENCES users(id)`
     - `secret_hash TEXT NOT NULL UNIQUE CHECK (length(secret_hash) = 64)`
     - `state TEXT NOT NULL CHECK (state IN ('waiting', 'needs_copilot', 'paired', 'expired'))`
     - `expires_at INTEGER NOT NULL`
     - `runner_id TEXT REFERENCES runners(id)`
     - `created_at INTEGER NOT NULL`
     - `updated_at INTEGER NOT NULL`
     - `CHECK ((state IN ('needs_copilot', 'paired') AND runner_id IS NOT NULL) OR (state IN ('waiting', 'expired') AND runner_id IS NULL))`
   - `runner_copilot_flows` (`STRICT`, owned by `byoc`):
     - *(Designer's call: kept separate from `management_flows` so per-runner device flows never leak into `GET /api/authorization/flows` / `Management.svelte`, never overwrite `delegated_grants`, and survive page reloads scoped to their exact runner.)*
     - `id TEXT PRIMARY KEY`
     - `runner_id TEXT NOT NULL REFERENCES runners(id)`
     - `user_id TEXT NOT NULL REFERENCES users(id)`
     - `session_hash TEXT NOT NULL`
     - `state TEXT NOT NULL CHECK (state IN ('pending', 'ready', 'complete', 'cancelled', 'expired', 'failed'))`
     - `credential_ref TEXT` (`NULL` once terminal; holds pending device code or verified tokens in the vault)
     - `expires_at INTEGER NOT NULL`
     - `next_poll INTEGER NOT NULL`
     - `interval_ms INTEGER NOT NULL`
     - Partial unique index: `one_active_copilot_flow_per_runner ON runner_copilot_flows(runner_id) WHERE state IN ('pending', 'ready')`.

2. **`YYYYMMDDHHMMSS-identity-runner-copilot-grants.sql`** (owned by `identity`):
   - *(Designer's call: kept as a dedicated table rather than rebuilding `delegated_grants` + `connection_access` + `copilot_defaults` in this slice; satisfies ADR 0009's separate per-runner grant invariant cleanly and can unify if Wave 2's identity migration lands later.)*
   - `runner_copilot_grants` (`STRICT`):
     - `id TEXT PRIMARY KEY`
     - `runner_id TEXT NOT NULL UNIQUE REFERENCES runners(id)`
     - `user_id TEXT NOT NULL REFERENCES users(id)`
     - `identity_id TEXT NOT NULL`
     - `host_id TEXT NOT NULL`
     - `registration_binding TEXT NOT NULL`
     - `credential_ref TEXT` (`NULL` once revoked)
     - `state TEXT NOT NULL CHECK (state IN ('active', 'needs_reauth', 'revoked'))`
     - `created_at INTEGER NOT NULL`
     - `updated_at INTEGER NOT NULL`
     - `revoked_at INTEGER`
     - `FOREIGN KEY (identity_id, user_id) REFERENCES identities(id, user_id)`
     - `CHECK ((state = 'revoked' AND credential_ref IS NULL AND revoked_at IS NOT NULL) OR (state <> 'revoked' AND credential_ref IS NOT NULL AND revoked_at IS NULL))`

Both migrations register in `src/server/persistence/migrations.ts` (`requiredTables`, `requiredIndexes`, `schemaVersion`), and migration tests update accordingly.

---

### 6.3 Wire Protocol, Pairing Flow, and Per-Runner Copilot Grant

Every message on the QUIC stream matches [2026-12-10-byoc-runner-distribution-and-ui-design.md](2026-12-10-byoc-runner-distribution-and-ui-design.md) exactly (newline-delimited JSON-RPC 2.0):

#### Ticket format

- `sf-pair-1.<base64url-nopad(utf8-json)>`, total length strictly `<= 4096` bytes:
  ```json
  {
    "v": 1,
    "gateway": {
      "id": "<iroh-endpoint-id>",
      "direct": ["127.0.0.1:41234"],
      "relay": "https://relay.example.com"
    },
    "secret": "<43-char-base64url-256bit-secret>",
    "instanceName": "Software Factory"
  }
  ```
- Valid for **10 minutes** (`600_000` ms) and **single-use**. Only `SHA-256(secret)` is persisted in `runner_pairings.secret_hash`.
- While at least one `waiting` pairing has `expires_at > now`, Fastify sets `allowPairing = true` on `factory-gateway`; as soon as the pairing is claimed, cancelled, or expires (swept on a 10 s timer and on every read), Fastify sets `allowPairing = false`.

#### Pairing handshake (`pair.claim`)

- Canonical host metadata matches the runner spec: `platform` is `"windows" | "macos" | "linux"` and `arch` is `"x64" | "arm64"`.
- Runner connects over iroh and sends JSON-RPC request:
  ```json
  {
    "jsonrpc": "2.0",
    "id": 1,
    "method": "pair.claim",
    "params": {
      "secret": "<single-use-secret>",
      "runnerName": "my-workstation",
      "platform": "windows",
      "arch": "x64",
      "version": "0.1.0",
      "protocolVersions": [1]
    }
  }
  ```
- Factory validates:
  1. `protocolVersions` contains `1` (else JSON-RPC error `-32004`, data `{ "code": "UNSUPPORTED_PROTOCOL" }`, followed by graceful close — **never** `NOT_ALLOWED`).
  2. `remoteKey` does not already exist in `runners` (including `unpaired` — permanently refused with `refused: true` / `NOT_ALLOWED`).
  3. Inside an `IMMEDIATE` SQLite transaction, `secret_hash === sha256(params.secret)` matches a `waiting` row with `expires_at > now` (else JSON-RPC error `-32001`, "Pairing ticket is invalid or expired", followed by graceful close).
- Inside that same transaction:
  1. Creates the `runners` row in state `'needs_copilot'` with `metadata_revision = 1` (setting `is_default = 1` if the owner has no other active runner).
  2. Updates `runner_pairings` to `state = 'needs_copilot'`, `runner_id = <new-id>`.
  3. Sends updated `policy` (`allowedKeys` + updated `allowPairing`) to `factory-gateway`.
- Replies:
  ```json
  {
    "jsonrpc": "2.0",
    "id": 1,
    "result": {
      "instanceName": "Software Factory",
      "runnerId": "<uuid>",
      "state": "needs_copilot"
    }
  }
  ```
- Triggers async non-blocking `workers/<runner-id>/meta-1.json` publication.

#### Live session (`hello`, `welcome`, `heartbeat`, `pairing.updated`, `runner.unpair`, `runner.unpaired`)

- **Destructive-reset guardrail (matching the runner spec):** QUIC close code `NOT_ALLOWED` (`refused: true`) is reserved **strictly** for revoked/unpaired keys (and unknown keys rejected at the QUIC handshake when `allowPairing === false`). Protocol-version mismatches (`-32004` / `UNSUPPORTED_PROTOCOL`), malformed requests, and transient errors MUST return JSON-RPC error responses and close gracefully so the runner never wipes its local pairing credentials accidentally.
- On any connection whose `remoteKey` is in `allowedKeys`:
  - **`hello`** (`{ runnerId, runnerName?, version, platform, arch, protocolVersions, capacity }`):
    - Verifies `runnerId` matches the `runners.id` bound to `remoteKey` (mismatch returns JSON-RPC `-32002` and closes gracefully).
    - Verifies `protocolVersions` contains `1` (else JSON-RPC `-32004` with `data: { code: "UNSUPPORTED_PROTOCOL" }` and graceful close).
    - Updates `version`, `platform`, `arch`, `capacity`, `link_path`, `connected_at`, `last_heartbeat_at`. If an earlier `connId` was registered for this runner, closes the old `connId` gracefully.
    - Replies with `welcome` result:
      ```json
      {
        "protocolVersion": 1,
        "pairingState": "needs_copilot",
        "heartbeatIntervalSecs": 30
      }
      ```
  - **`heartbeat`** (`{ capacity, runningSessions?, parkedSessions?, path? }`):
    - Updates `capacity`, `running_sessions`, `parked_sessions`, `link_path`, `last_heartbeat_at`.
    - Replies `{ "ok": true, "pairingState": "<needs_copilot|paired>" }`.
  - **`runner.unpair`** (`{ runnerId }`, runner-initiated unpair from `factory-runner unpair`):
    - Verifies `runnerId` matches the `runners.id` authenticated by `remoteKey`.
    - Runs the exact same revocation path as owner-initiated unpair (marks `runners.state = 'unpaired'`, increments `metadata_revision`, pushes `policy` moving `public_key` into `revokedKeys`, best-effort rotates and deletes the BYOC Copilot grant in the vault, queues `workers/<runner-id>/meta-<rev>.json`).
    - Replies `{ "ok": true }`, then closes the connection cleanly.
  - **Unknown method:** returns JSON-RPC `-32601 Method not found`.
  - **Online status:** derived as `activeConnection !== undefined && (now - last_heartbeat_at) < 180_000` (3 minutes, matching [M4](../../architecture/diagrams/m4-runner-and-lease-states.md)).
  - **State transition on Copilot approval:** when the owner finishes approving Copilot for a `needs_copilot` runner, Fastify flips `runners.state` and `runner_pairings.state` to `'paired'`, increments `metadata_revision`, triggers `workers/<runner-id>/meta-<rev>.json` publication, and—if the runner is connected—sends notification `{ "jsonrpc": "2.0", "method": "pairing.updated", "params": { "state": "paired" } }` (exact key `state` matching the runner spec; the next `heartbeat` response and `welcome` also reflect `pairingState: "paired"`).
  - **Owner-initiated unpair (`DELETE /api/runners/:id`):** sets `runners.state = 'unpaired'`, `is_default = 0`, `unpaired_at = now`, increments `metadata_revision` (if the unpaired runner was default, does not silently guess another default). Cancels any active `runner_copilot_flows` row for that runner and deletes its pending vault secret. Sends `{ "jsonrpc": "2.0", "method": "runner.unpaired", "params": { "runnerId": "<id>" } }` on the active connection, pushes updated `policy` (`revokedKeys` includes `public_key`, removed from `allowedKeys`), closes the connection with `refused: true`, best-effort refreshes (rotates) and deletes the runner's Copilot vault entry ([ADR 0009](../../adr/0009-byoc-credentials-are-issued-on-demand-and-rotated.md)), and queues async `workers/<runner-id>/meta-<rev>.json` publication.

#### Per-runner Copilot device flow (isolated from `delegated_grants`)

- Reuses `createGitHubDeviceFlow` (`src/server/identity/device-flow.ts`), `transport.verifyIdentity`, and `vault`, driven by a dedicated runner-flow worker in `src/server/byoc/` backed by `runner_copilot_flows` (polled every 1 s alongside the existing management authorization worker).
- Isolated endpoints (`POST /api/runners/:id/copilot-grant`, `GET /api/runners/:id/copilot-grant/:flowId`, `POST /api/runners/:id/copilot-grant/:flowId/complete`, `DELETE /api/runners/:id/copilot-grant/:flowId`) and `activeCopilotFlow` on `GET /api/runners`:
  - Verifies the runner belongs to the authenticated owner and is in `needs_copilot` (or `paired` with `needs_reauth`).
  - Verifies the GitHub user approved in the device flow matches the Factory owner's GitHub identity (`owner.host` + `owner.subject`).
  - Persists the encrypted token pair to `credentials.sqlite` and upserts `runner_copilot_grants` (`state = 'active'`) + transitions `runners.state` / `runner_pairings.state` to `'paired'` + increments `metadata_revision` in one atomic SQLite transaction (never touching `delegated_grants`, with vault compensation on failure and deleting any replaced runner grant's vault entry only after commit).
  - Never exposes runner device codes on `GET /api/authorization/flows`, so `Management.svelte` and `RunnersPage.svelte` stay completely decoupled and reloading `/settings/runners` resumes the exact runner's in-progress device code.

---

### 6.4 Factory-Published `workers/` Metadata on the Artifact Branch

- Uses the existing `ArtifactGitHubService.putArtifact` (`src/server/repositories/artifact-github.ts`), whose `artifact_effects` table already allows `namespace = 'workers'` and `repository_path GLOB 'workers/*'`.
- **Immutable versioned paths + namespace-isolated reconciliation *(designer's call)*:**
  - `ArtifactGitHubService` treats artifact paths as immutable (throwing `ATTACHMENT_CONFLICT` if a path already exists with a different digest) and [2026-12-09-artifact-branch-storage-design.md](2026-12-09-artifact-branch-storage-design.md) defines `workers/` as `versioned-hash-pinned`. Therefore each runner metadata update writes an **immutable revision file** at `workers/<runner-id>/meta-<revision>.json` (using `runners.metadata_revision`, deterministic `requestId: 'runner-meta:<runner-id>:<revision>'`, `mimeType: 'application/json'`).
  - `reconcilePriorUnsettled()` in `src/server/repositories/artifact-github.ts` is scoped by namespace (`attachments` vs `workers` vs `jobs`), and stale unsettled background `workers/` effects that cannot be confirmed on the next `workers/` publish are marked `abandoned` rather than raising `ARTIFACT_BRANCH_NEEDS_RECOVERY` on `attachments/`. This guarantees a transient GitHub timeout on a background `workers/` commit can **never** block owner-initiated work-item image uploads.
- Triggered asynchronously (serialized per connection through `ArtifactGitHubService`'s existing per-repo lock) whenever a runner is claimed, completes Copilot approval, is renamed, or is unpaired, for each of the owner's connected GitHub repositories where `artifact_branches.state === 'ready'`.
- Schema (strictly non-secret — **no private/LAN IPs, no relay URLs, no secrets, no tokens** *(designer's call: omits relay URL as well as direct IPs so public repositories never leak operator infrastructure hostnames or LAN topology)*):
  ```json
  {
    "schemaVersion": 1,
    "revision": 2,
    "runnerId": "<uuid>",
    "name": "build-box-1",
    "publicKey": "<iroh-endpoint-id>",
    "gatewayId": "<factory-gateway-endpoint-id>",
    "platform": "windows",
    "arch": "x64",
    "version": "0.1.0",
    "state": "paired",
    "pairedAt": "2026-12-10T12:00:00.000Z",
    "updatedAt": "2026-12-10T12:05:00.000Z"
  }
  ```
- Errors (rate limits, drifted/unavailable branch, network errors) are recorded in `artifact_effects` / non-secret logs and never fail the owner's local runner mutation.

---

### 6.5 HTTP API Contract

New TypeBox schemas in `src/shared/api/byoc-schemas.ts` and routes in `src/server/http/byoc-routes.ts` (registered alongside management routes). All endpoints require the authenticated owner session, set `Cache-Control: no-store`, and require `Origin` + `X-CSRF-Token` on `POST`/`PATCH`/`DELETE`.

| Method & Path | Request | Response | Notes |
| --- | --- | --- | --- |
| `GET /api/runners` | — | `200 { gateway, settings, runners }` | `gateway`: `{ state: 'ready' \| 'starting' \| 'unavailable', reason?: string, endpointId: string \| null, directAddresses: string[], relayUrl: string \| null }`. `settings`: `{ version, relayMode, relayUrl, accountSessionLimit }`. `runners`: list of non-unpaired runners with derived `online`, `linkPath`, `capacity`, `runningSessions`, `parkedSessions`, `copilotGrantState`, `activeCopilotFlow: FlowStart \| null`, `lastHeartbeatAt`. |
| `POST /api/runners/pairings` | `{}` | `201 { pairingId, ticket, expiresAt }` | Single-use 10-min ticket shown once. Returns `409 CAPABILITY_UNAVAILABLE` if gateway is not `ready`. |
| `GET /api/runners/pairings/:id` | — | `200 { pairingId, state, expiresAt, runnerId }` | `state`: `'waiting' \| 'needs_copilot' \| 'paired' \| 'expired'`. |
| `DELETE /api/runners/pairings/:id` | — | `204` | Cancels an unused `waiting` pairing early and closes the pairing window if none remain. |
| `POST /api/runners/:id/copilot-grant` | `{}` | `200 FlowStart` | Starts isolated per-runner GitHub device flow (`409 AUTH_FLOW_ACTIVE` if one is already pending for this runner). |
| `GET /api/runners/:id/copilot-grant/:flowId` | — | `200 FlowStatus` | Reads runner Copilot device flow state (`pending \| ready \| complete \| cancelled \| expired \| failed`). |
| `POST /api/runners/:id/copilot-grant/:flowId/complete` | `{}` | `200 RunnerSummary` | Completes runner Copilot device flow, stores grant in `runner_copilot_grants`, flips runner to `paired`, pushes `pairing.updated`, publishes `workers/` metadata. |
| `DELETE /api/runners/:id/copilot-grant/:flowId` | — | `204` | Cancels an in-progress runner Copilot device flow and deletes its pending vault entry. |
| `PATCH /api/runners/:id` | `{ name?, isDefault? }` | `200 RunnerSummary` | Renames or promotes default runner (`409` if unpaired). |
| `DELETE /api/runners/:id` | — | `200 { runnerId, state: 'unpaired' }` | Unpairs runner, sends `runner.unpaired`, revokes key on gateway, rotates/deletes BYOC grant, publishes `workers/` update. |
| `PATCH /api/settings/byoc` | `{ version, relayMode, relayUrl?, accountSessionLimit? }` | `200 ByocSettings` | Optimistic-lock `version` (`409 SETTINGS_CHANGED`). Restarts `factory-gateway` when relay settings change. |

---

### 6.6 Portal UI (`Settings › Runners`)

Add route `/settings/runners` (`PageId: 'runners'`, `RailId: 'runners'`) under the `factory` group in `src/web/shell/routes.ts` (alongside `Skills` and `MCP servers`, with a muted online count badge when `> 0`) plus a quick link from `Settings`. Styled strictly with [DESIGN.md](../../../DESIGN.md) tokens.

```text
Runners                                                                [Add runner]
───────────────────────────────────────────────────────────────────────────────────
Gateway   ● Ready · Endpoint ab12…ef90 · Direct only (127.0.0.1:41234)
Relay     (•) Direct only   ( ) n0 public relay (dev)   ( ) Custom iroh-relay URL
          [ https://relay.example.com               ]   Account limit [ 3 ]  [Save]

┌─ Pair a new runner · expires in 09:42 ──────────────────────────────── [Cancel] ─┐
│  Run on your machine, or paste the ticket into factory-runner's local UI:        │
│  [ sf-pair-1.eyJ2IjoxLC...                                       ] [Copy ticket] │
│  $ factory-runner pair sf-pair-1.eyJ2IjoxLC...                   [Copy command]  │
│  ● Waiting for runner to connect…                                                │
└──────────────────────────────────────────────────────────────────────────────────┘
  (Once claimed: switches inline to GitHub device-code card "Approve Copilot for
   build-box-1" with code ABCD-1234, link to github.com/login/device, and auto-poll
   until paired.)

Paired runners
  build-box-1 [Default]  Windows x64 · 0.1.0 · ● Online (direct) · 0 of 4 running
                         [Rename]  [Unpair]
  work-mac               macOS arm64 · 0.1.0 · ○ Needs Copilot
                         [Approve Copilot]  [Set default]  [Rename]  [Unpair]
  linux-box              Linux x64 · 0.1.0 · ○ Offline · last seen 2 h ago
                         [Set default]  [Rename]  [Unpair]
```

- While a pairing ticket is active (`waiting`), polls `GET /api/runners/pairings/:id` every 2 s (paused on hidden tab / cleared on unmount).
- While the page is open, refreshes `GET /api/runners` every 10 s (paused on hidden tab) so newly connected/disconnected runners and heartbeats appear live without manual reload.
- When `gateway.state === 'unavailable'`, shows a clear non-alarmist precondition banner explaining why (for example, `factory-gateway` binary not found in dev) and disables `[Add runner]`.
- Unpair asks for inline confirmation before calling `DELETE /api/runners/:id`, noting that the runner's key will be permanently revoked.

---

### 6.7 Packaging, Build, and Documentation Updates

- **`Containerfile` *(designer's call)*:** add a pinned Rust `1.95.0` builder stage (`rust:1.95.0-slim-bookworm` pinned by digest) that builds `cargo build --release --locked --manifest-path src-byoc/Cargo.toml --bin factory-gateway` against `crates.io` (matching `desktop-ci.yml` and `byoc-runner-ci.yml`, pinned by `src-byoc/Cargo.lock`), and copies `/app/src-byoc/target/release/factory-gateway` into **both** the Node `build` stage (at `/app/src-byoc/target/release/factory-gateway`, so loopback QUIC real-binary gateway tests run inside `--network=none npm test`) and the final Node `runtime` stage (at `/app/dist/bin/factory-gateway`).
- **Real-binary test execution *(designer's call)*:** all `src/server/byoc/` unit tests run with in-memory mock pipes during `npm test` (meeting the 95% coverage threshold on any checkout); the real-binary `factory-gateway` ↔ `factory-link` integration test runs inside `npm test` whenever `factory-gateway` is built (including inside `Containerfile`) and is built and executed unconditionally by `scripts/test-byoc.sh`.
- **`.containerignore`:** add allowlist entries for `src-byoc/Cargo.toml`, `src-byoc/Cargo.lock`, `src-byoc/link/**`, `src-byoc/gateway/**` (plus minimal workspace member manifests if Cargo requires them to parse the workspace lockfile) and every new file under `src/shared/api/`, `src/server/byoc/`, `src/server/http/`, `src/server/persistence/`, and `src/web/settings/`.
- **`scripts/package-desktop-sidecar.sh`:** build `factory-gateway` for the native desktop target (`cargo build --release --locked --manifest-path "$repo/src-byoc/Cargo.toml" --bin factory-gateway --target "$target"`) and stage it into `$stage/bin/factory-gateway[.exe]`.
- **`scripts/test-byoc.sh`:** already runs workspace `fmt`, `clippy`, and `test --locked` on `src-byoc/Cargo.toml`, so `gateway` is automatically covered.
- **ADRs & diagrams:** add a short `proposed` ADR amending ADR 0008 (private stdio NDJSON bridge + `workers/<runner-id>/meta-<rev>.json` publication), and update `docs/adr/README.md`, `docs/architecture/diagrams/s7-pair-a-runner.md`, and `docs/architecture/diagrams/c3a-factory-server-components.md`.

---

## 7. What's Left to the Builder

- Exact file split inside `src/server/byoc/` (for example `store.ts`, `gateway-supervisor.ts`, `protocol.ts`, `worker-artifacts.ts`, `module.ts`) and `src/web/settings/` (`RunnersPage.svelte`, `runners-client.ts`, sub-components).
- Exact `factory-gateway` internal Tokio task layout (channel buffer sizes, per-connection task supervision) within the 1 MiB line cap, 15 s pairing deadline, and 8-connection unauthenticated cap.
- Exact Rust base image digest in `Containerfile` (verified against `docker.io/library/rust:1.95.0-slim-bookworm` at build time).
- Exact token-rotation helper behavior on unpair (calling GitHub's refresh-token endpoint with a bounded 5 s timeout before deleting the vault entry, logging a non-secret warning and still completing unpair if GitHub is temporarily unreachable).
- Exact Vitest and Playwright test file names colocated alongside each new module.
