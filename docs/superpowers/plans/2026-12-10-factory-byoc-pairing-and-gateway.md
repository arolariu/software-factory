# Software Factory BYOC Pairing, Gateway, and Runner Management Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Wire the Software Factory server, Svelte portal, Rust `factory-gateway` child process, and `ArtifactStore` `workers/` publisher so an owner can generate `sf-pair-1` pairing tickets, pair and communicate bidirectionally with `factory-runner` over `iroh`, complete per-runner Copilot device-flow authorization, and publish non-secret runner metadata to ready artifact branches.

**Architecture:** Fastify spawns a small Rust `factory-gateway` binary (`src-byoc/gateway`) sharing `factory-link` (`iroh 1.5.0`, ALPN `software-factory/runner-link/1`) and communicates over private stdin/stdout NDJSON pipes with zero extra TCP ports or WebSocket libraries. Fastify owns pairing secrets, runner registry, isolated per-runner Copilot device flows, JSON-RPC 2.0 handling, and async `workers/<runner-id>/meta-<rev>.json` commits through `ArtifactGitHubService`, while a new `/settings/runners` Svelte page drives the full owner workflow.

**Tech Stack:** Rust 1.95.0 (edition 2024, `iroh = "=1.5.0"`, `factory-link`, `tokio`, `serde`, `serde_json`, `zeroize`), Node 24.22.3, Fastify 5.12.8, TypeScript 6.0.3, TypeBox 1.4.7, `better-sqlite3`, Svelte 5.58.0, Vitest 5.1.1 (Node + Playwright browser mode).

**Spec:** `docs/superpowers/specs/2026-12-10-factory-byoc-pairing-and-gateway-design.md` (interoperates with `docs/superpowers/specs/2026-12-10-byoc-runner-distribution-and-ui-design.md` on `feat/byoc-runner-distribution`).

## Global Constraints

- **Node & Rust pins:** Node `24.22.3` (`npm 12.2.3`), Rust `1.95.0` edition `2024`, exact `=x.y.z` Cargo pins, `cargo ... --locked`, `unsafe_code = "forbid"` in `src-byoc/`, sibling `tests.rs` modules in Rust crates.
- **Zero new dependencies:** no new packages in `package.json` and no new crates in `src-byoc/Cargo.toml` (reuse existing workspace deps: `factory-link`, `tokio`, `serde`, `serde_json`, `hex`, `uuid`, `zeroize`).
- **Wire compatibility:** ticket `sf-pair-1.<base64url-nopad(utf8-json)>` (`<= 4096` bytes); ALPN `software-factory/runner-link/1`; newline-delimited JSON-RPC 2.0 (`<= 1 MiB` per line); canonical `platform` (`"windows" | "macos" | "linux"`) and `arch` (`"x64" | "arm64"`); `pairing.updated` payload `{ "state": "needs_copilot" | "paired" }`; runner-initiated `runner.unpair`; QUIC `NOT_ALLOWED` (`refused: true`) reserved strictly for revoked/unpaired keys or unknown keys when no pairing window is open.
- **HTTP & security:** every `/api/runners/*` and `/api/settings/byoc` route requires owner session + `Cache-Control: no-store`, mutations require `Origin` + `X-CSRF-Token`, unavailable gateway returns `409 CAPABILITY_UNAVAILABLE` (matching `src/server/http/problems.ts`). Zero feature flags (ADR 0011).
- **Secret hygiene:** gateway private key, pairing one-time secret, and runner Copilot tokens never appear in `factory.sqlite` plaintext, logs, audit rows, `GET` DTOs, error messages, or `workers/` commits. Private/LAN IPs and relay URLs never appear in `workers/` commits.
- **Vault discipline:** vault writes commit separately from SQLite; compensate failed SQLite commits by deleting new vault entries, and delete replaced/revoked vault entries only after SQLite commits.
- **Migrations & container allowlist:** timestamped forward-only SQL migrations (`YYYYMMDDHHMMSS-<module>-<slug>.sql`) registered in `src/server/persistence/migrations.ts`; every new source file under `src/` and required `src-byoc/` paths added to `.containerignore`; Bash-only scripts (`scripts/*.sh`).
- **Verification gates:** `npm run check` (`tsc` + `svelte-check`), `npm run coverage` (both 95% server and UI thresholds), `bash scripts/test-byoc.sh` (`cargo fmt --check`, `cargo clippy -D warnings`, `cargo test --locked`).

## Review Focus

- **Revoked runner key attempting to claim a fresh pairing ticket:** an unpaired key must be rejected at both the gateway QUIC handshake (`revokedKeys` checked before `allowPairing`) and the SQLite claim transaction without consuming the new ticket (pinned in Tasks 1 and 2).
- **Uncertain background `workers/` artifact write followed by owner attachment upload:** a failed/uncertain `workers/<runner-id>/meta-<rev>.json` commit must never trigger `ARTIFACT_BRANCH_NEEDS_RECOVERY` on `attachments/`, and the next `workers/` publish must auto-abandon stale unsettled `workers/` effects (pinned in Task 5).
- **Oversized (> 1 MiB) or malformed NDJSON line during an open pairing window:** an unauthenticated peer flooding a > 1 MiB line without `\n` or sending invalid JSON must be disconnected cleanly without OOM, gateway crash, or `NOT_ALLOWED` on valid paired runners (pinned in Tasks 1 and 4).
- **Duplicate connection for the same runner key & live `needs_copilot` → `paired` upgrade:** opening a second connection for an already-connected `remoteKey` supersedes the old `connId` cleanly without flipping the runner offline, and completing Copilot approval pushes `pairing.updated` (`{ state: "paired" }`) live on the active connection (pinned in Task 5).
- **Page reload mid-Copilot approval & pairing cancellation isolation:** reloading `/settings/runners` restores the runner's in-progress device code from `GET /api/runners`, `GET /api/authorization/flows` never exposes runner device codes to `Management.svelte`, and cancelling an active pairing stops polling and clears `allowPairing` on the gateway (pinned in Tasks 6 and 7).

---

## File Structure

### Rust (`src-byoc/`)
- Modify: `src-byoc/Cargo.toml` — add `"gateway"` to workspace `members`.
- Create: `src-byoc/gateway/Cargo.toml` — binary `factory-gateway` using existing workspace deps (`factory-link`, `tokio`, `serde`, `serde_json`, `hex`, `uuid`, `zeroize`).
- Create: `src-byoc/gateway/src/lib.rs` — stdio NDJSON protocol types, `PolicyState`, bounded-line reader/writer, connection loop (`run_gateway`).
- Create: `src-byoc/gateway/src/main.rs` — thin binary entry running `factory_gateway::run_stdio()`.
- Create: `src-byoc/gateway/src/tests.rs` — unit & loopback QUIC tests for admission policy, 1 MiB cap, pairing deadline, `NOT_ALLOWED` vs graceful close.

### Shared API (`src/shared/`)
- Create: `src/shared/api/byoc-schemas.ts` — TypeBox schemas and DTO types for `/api/runners/*` and `/api/settings/byoc`.
- Create: `src/shared/api/byoc-schemas.test.ts` — schema validation & rejection tests.

### Server Persistence & Repositories (`src/server/persistence/`, `src/server/repositories/`)
- Create: `src/server/persistence/20261210140000-byoc-runners-and-pairings.sql` — `byoc_settings`, `runners`, `runner_pairings`, `runner_copilot_flows` + partial unique indexes.
- Create: `src/server/persistence/20261210140100-identity-runner-copilot-grants.sql` — `runner_copilot_grants`.
- Modify: `src/server/persistence/migrations.ts` — register migrations 30 and 31 + required tables/indexes.
- Modify: `src/server/persistence/migrations.test.ts` — upgrade tests and schema assertions.
- Modify: `src/server/repositories/artifact-github.ts` — scope `reconcilePriorUnsettled` by namespace and auto-abandon stale unsettled `workers/` effects on subsequent `workers/` writes.
- Modify: `src/server/repositories/artifact-github.test.ts` — namespace isolation and `workers/` auto-abandonment tests.

### Server BYOC Module & HTTP Wiring (`src/server/byoc/`, `src/server/http/`, `src/server/management/`)
- Create: `src/server/byoc/store.ts` & `store.test.ts` — SQLite + vault persistence for `byoc_settings`, gateway link key, `runners`, `runner_pairings`, `runner_copilot_flows`, and `runner_copilot_grants`.
- Create: `src/server/byoc/protocol.ts` & `protocol.test.ts` — `sf-pair-1.<base64url>` ticket encoder/decoder, text sanitizer, JSON-RPC 2.0 codec and schema validators.
- Create: `src/server/byoc/gateway-supervisor.ts` & `gateway-supervisor.test.ts` — `factory-gateway` binary discovery, child-process lifecycle, stdio NDJSON bridge, port persistence/fallback, crash backoff, plus real-binary loopback QUIC test.
- Create: `src/server/byoc/copilot-flows.ts` & `copilot-flows.test.ts` — isolated per-runner GitHub device-flow service, background poller, identity verification, vault grant write/rotation/revocation.
- Create: `src/server/byoc/worker-artifacts.ts` & `worker-artifacts.test.ts` — async non-blocking `workers/<runner-id>/meta-<rev>.json` publisher over `ArtifactGitHubService`.
- Create: `src/server/byoc/module.ts` & `module.test.ts` — top-level `createByocModule` coordinating gateway, store, RPC dispatch, Copilot flows, and worker artifact publication.
- Create: `src/server/http/byoc-routes.ts` & `byoc-routes.test.ts` — `/api/runners/*` and `/api/settings/byoc` routes.
- Modify: `src/server/management/runtime.ts`, `src/server/http/management-routes.ts`, `src/server/build-app.ts`, `src/server/main.ts` — wire BYOC lifecycle (`start`, `stop`, `close`) and HTTP routes.

### Portal UI (`src/web/`)
- Modify: `src/web/shell/icons.ts` — add `'runners'` icon path.
- Modify: `src/web/shell/routes.ts` & `routes.test.ts` — add `/settings/runners` (`PageId: 'runners'`, `RailId: 'runners'`).
- Modify: `src/web/AppShell.svelte` & `AppShell.test.ts` — lazy-load `RunnersPage.svelte`, show online runners badge in rail.
- Modify: `src/web/settings/Management.svelte` — add link to **Runners** (`/settings/runners`).
- Create: `src/web/settings/runners-client.ts` & `runners-client.test.ts` — typed CSRF-aware API client for `/api/runners/*` and `/api/settings/byoc`.
- Create: `src/web/settings/RunnersPage.svelte` & `RunnersPage.test.ts` — full Runners page (gateway banner, relay settings, Add runner ticket + countdown + live poll + inline Copilot device flow, runner list + rename/default/unpair).

### Packaging, CI, and Docs
- Modify: `Containerfile`, `.containerignore`, `scripts/package-desktop-sidecar.sh`, `scripts/test-byoc.sh`.
- Create: `docs/adr/0027-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md` (proposed amendment to ADR 0008).
- Modify: `docs/adr/README.md`, `docs/architecture/diagrams/s7-pair-a-runner.md`, `docs/architecture/diagrams/c3a-factory-server-components.md`.

---

### Task 1: Rust `factory-gateway` Binary (`src-byoc/gateway`)

**Files:**
- Modify: `src-byoc/Cargo.toml:1-4`
- Create: `src-byoc/gateway/Cargo.toml`
- Create: `src-byoc/gateway/src/lib.rs`
- Create: `src-byoc/gateway/src/main.rs`
- Create: `src-byoc/gateway/src/tests.rs`

**Interfaces:**
- Consumes: `factory_link::{LinkAddr, LinkConnection, LinkEndpoint, LinkError, PathKind, RelayChoice, ALPN}` from `src-byoc/link/src/lib.rs`.
- Produces: Binary `factory-gateway` speaking newline-delimited JSON on stdin/stdout:
  - Stdin commands (`GatewayCommand`):
    - `Init { secret_hex, bind_addr, direct_paths, relay, allowed_keys, revoked_keys, allow_pairing }` (`type = "init"`, camelCase fields)
    - `Policy { allowed_keys, revoked_keys, allow_pairing }` (`type = "policy"`)
    - `Send { conn_id, line }` (`type = "send"`)
    - `Close { conn_id, refused: bool }` (`type = "close"`)
    - `Shutdown` (`type = "shutdown"`)
  - Stdout events (`GatewayEvent`):
    - `Ready { addr: LinkAddr, bound_port: u16 }` (`type = "ready"`)
    - `Fatal { code: String, message: String }` (`type = "fatal"`)
    - `ConnOpened { conn_id, remote_key, path: Option<"direct"|"relay">, authenticated: bool }` (`type = "conn_opened"`)
    - `Frame { conn_id, line }` (`type = "frame"`)
    - `ConnClosed { conn_id, reason }` (`type = "conn_closed"`)
    - `Error { message }` (`type = "error"`)

- [ ] **Step 1: Add `gateway` crate scaffold and write failing tests in `src-byoc/gateway/src/tests.rs`**

Add `"gateway"` to `members` in `src-byoc/Cargo.toml`, create `src-byoc/gateway/Cargo.toml` referencing workspace deps (`factory-link`, `hex`, `serde`, `serde_json`, `tokio`, `uuid`, `zeroize`) with `[lints] workspace = true`, create stub `src-byoc/gateway/src/lib.rs` and `main.rs`, and write tests in `src-byoc/gateway/src/tests.rs`:
- `policy_rejects_revoked_key_even_while_pairing_is_open` — asserts `PolicyState::admit(revoked_key)` returns `Admit::Reject` even when `allow_pairing = true`, while an unknown key returns `Admit::Pairing` up to the 8-connection cap and `Admit::Reject` on the 9th.
- `bounded_line_reader_rejects_lines_over_1mib` — feeds `(1 << 20) + 1` bytes without `\n` into `read_bounded_line` and asserts `Err(LineError::TooLarge)`.
- `gateway_accepts_pairing_for_unknown_key_then_forwards_frames_and_enforces_refused_close` — binds real loopback gateway via `run_gateway` over `tokio::io::duplex`, sends `Init` with `allowPairing: true`, reads `Ready`, dials with a `factory_link::LinkEndpoint`, sends `{"jsonrpc":"2.0","id":1,"method":"pair.claim"}\n`, asserts `ConnOpened { authenticated: false }` and `Frame`, sends `Send` reply and verifies runner receives exact line, then sends `Close { refused: true }` and verifies runner observes `LinkError::Refused`.
- `gateway_closes_unauthenticated_stream_after_deadline` — verifies a silent unauthenticated pairing connection closes after the configured pairing deadline (parameterized to 150 ms in test, 15 s in production) without sending `NOT_ALLOWED` to an unrelated paired runner.
- `gateway_full_lifecycle_over_real_loopback_quic` — binds a real loopback `factory-gateway` via `run_gateway` over `tokio::io::duplex`, drives the complete sequence with a real `factory_link::LinkEndpoint` client (`pair.claim` → `needs_copilot` → `policy` update adding the runner key → reconnect + `hello`/`welcome` → `heartbeat` → `pairing.updated { "state": "paired" }` → `runner.unpaired` + `Close { refused: true }` → `policy` update moving key to `revokedKeys`), and asserts subsequent dial returns `LinkError::Refused` even when `allowPairing: true` (Done-when #1 + Review Focus #1).

- [ ] **Step 2: Run `cargo test` to verify tests fail**

Run: `cargo test --locked --manifest-path src-byoc/Cargo.toml -p factory-gateway`
Expected: FAIL (stub functions unimplemented / `todo!()`).

- [ ] **Step 3: Implement `src-byoc/gateway/src/lib.rs` and `src-byoc/gateway/src/main.rs`**

Implement:
- `pub const MAX_LINE_BYTES: usize = 1 << 20;` (1 MiB), `pub const MAX_UNAUTHENTICATED_CONNS: usize = 8;`, `pub const PAIRING_IDLE_TIMEOUT: Duration = Duration::from_secs(15);`.
- `pub async fn run_gateway<R, W>(reader: R, writer: W, pairing_timeout: Duration) -> ExitCode` (generic over `AsyncBufRead + Unpin` and `AsyncWrite + Unpin` for in-process testing; `main.rs` calls it with `tokio::io::BufReader::new(tokio::io::stdin())` and `tokio::io::stdout()`).
- Decode `secretHex` into `Zeroizing<[u8; 32]>`, zeroize the raw string immediately, bind via `LinkEndpoint::bind_on`, extract `bound_port` from `addr.direct` (or `0`), emit `Ready`.
- Maintain `Arc<Mutex<PolicyState>>` checked inside `LinkEndpoint::accept` callback: reject if `revoked_keys.contains(id)`; allow if `allowed_keys.contains(id)`; else allow only if `allow_pairing && unauth_active < MAX_UNAUTHENTICATED_CONNS` (incrementing/decrementing `unauth_active` with an RAII guard).
- Note on `LinkConnection`: extend `factory-link`'s `LinkConnection` only if needed to expose `pub fn close_refused(&self)` / `pub fn close_graceful(&self)` (keeping `NOT_ALLOWED = VarInt::from_u32(1)` private to `factory-link` so `Close { refused: true }` uses `NOT_ALLOWED` and `Close { refused: false }` uses `VarInt::from_u32(0)`). Add a unit test in `src-byoc/link/src/tests.rs` if `LinkConnection` gains those two methods.
- Spawn one accept task + per-connection read/write tasks using an `mpsc::channel` back to a single stdout writer task so lines never interleave. Enforce `MAX_LINE_BYTES` via chunked byte reading up to `\n` (never unbounded `read_line`). Enforce `pairing_timeout` on `accept_stream()` and idle reads for unauthenticated connections. On `Shutdown` or stdin EOF, close endpoint cleanly and exit `0`.

- [ ] **Step 4: Run Rust formatting, clippy, and tests**

Run: `bash scripts/test-byoc.sh -p factory-gateway -p factory-link`
Expected: PASS with zero clippy warnings.

- [ ] **Step 5: Commit**

```bash
git add src-byoc/Cargo.toml src-byoc/Cargo.lock src-byoc/link src-byoc/gateway
git commit -m "feat(byoc): add Rust factory-gateway stdio NDJSON iroh bridge"
```

---

### Task 2: SQLite Migrations & BYOC/Identity Persistence Stores

**Files:**
- Create: `src/server/persistence/20261210140000-byoc-runners-and-pairings.sql`
- Create: `src/server/persistence/20261210140100-identity-runner-copilot-grants.sql`
- Modify: `src/server/persistence/migrations.ts`
- Modify: `src/server/persistence/migrations.test.ts`
- Create: `src/server/byoc/store.ts`
- Create: `src/server/byoc/store.test.ts`

**Interfaces:**
- Consumes: `CredentialVault`, `Tokens` from `src/server/identity/credentials.ts`; `openDatabase` / `migrate` from `src/server/persistence/`.
- Produces: `createByocStore(db: SQLite.Database, vault: CredentialVault, now?: () => number): ByocStore` with exact methods:
  - `getSettings(): ByocSettingsRecord`
  - `ensureGatewayKey(): { secretHex: string; keyRef: string }`
  - `saveGatewayPort(port: number): void`
  - `updateSettings(input: { version: number; relayMode: RelayMode; relayUrl: string | null; accountSessionLimit?: number }): ByocSettingsRecord`
  - `createPairing(userId: string, secretHash: string, expiresAt: number): PairingRecord`
  - `getPairing(userId: string, pairingId: string): PairingRecord | undefined`
  - `cancelPairing(userId: string, pairingId: string): boolean`
  - `sweepExpiredPairings(): number`
  - `hasActivePairing(): boolean`
  - `claimPairing(input: { secretHash: string; publicKey: string; name: string; platform: RunnerPlatform; arch: RunnerArch; version: string; protocolVersion: number }): ClaimPairingResult` (`{ kind: 'claimed'; runner: RunnerRecord; pairingId: string } | { kind: 'revoked_key' } | { kind: 'duplicate_key' } | { kind: 'invalid_or_expired' }`)
  - `listRunners(userId: string): RunnerRecord[]` (non-unpaired)
  - `getRunner(userId: string, runnerId: string): RunnerRecord | undefined`
  - `getRunnerByKey(publicKey: string): RunnerRecord | undefined`
  - `policyKeys(): { allowedKeys: string[]; revokedKeys: string[]; allowPairing: boolean }`
  - `recordHello(runnerId: string, patch: { version: string; platform: RunnerPlatform; arch: RunnerArch; capacity: number; linkPath: LinkPath | null }): RunnerRecord | undefined`
  - `recordHeartbeat(runnerId: string, patch: { capacity: number; runningSessions: number; parkedSessions: number; linkPath: LinkPath | null }): RunnerRecord | undefined`
  - `updateRunner(userId: string, runnerId: string, patch: { name?: string; isDefault?: boolean }): RunnerRecord | undefined`
  - `unpairRunner(runnerId: string, userId?: string): { runner: RunnerRecord; grantRefToDelete: string | null; canceledFlowRefs: string[] } | undefined`
  - `createCopilotFlow(...)`, `getCopilotFlow(...)`, `getActiveCopilotFlowForRunner(runnerId: string)`, `listDueCopilotFlows()`, `markCopilotFlowReady(...)`, `finishCopilotFlow(...)`, `completeCopilotGrant(...)`, `readRunnerCopilotTokens(runnerId: string)` (for rotation on unpair).

- [ ] **Step 1: Write failing migration and store tests**

Update `src/server/persistence/migrations.test.ts` to assert schema version `31` and verify upgrading from v29 creates `byoc_settings`, `runners`, `runner_pairings`, `runner_copilot_flows`, `runner_copilot_grants`, `one_default_runner_per_user`, and `one_active_copilot_flow_per_runner`.
Create `src/server/byoc/store.test.ts` testing:
- `ensureGatewayKey` creates once in vault under `["byoc","gateway-key","v1"]`, reuses on second call, never stores `secretHex` in `factory.sqlite`, and compensates by deleting the vault entry if SQLite fails.
- `createPairing` + `claimPairing` atomicity: single-use claim transitions pairing & runner to `needs_copilot` with `metadata_revision = 1` and sets `is_default = 1` for the first runner; second claim with same secret returns `invalid_or_expired`.
- **Review Focus #1:** `unpairRunner` marks runner `unpaired`, clears `is_default`, adds `public_key` to `policyKeys().revokedKeys`, and a subsequent `claimPairing` with a fresh valid ticket using that same `public_key` returns `revoked_key` without consuming the fresh ticket.
- `updateSettings` enforces optimistic concurrency (`SETTINGS_CHANGED` on stale `version`) and SQLite `CHECK` constraints (`relay_mode = 'url'` requires `https://...`, otherwise `relay_url IS NULL`).
- `completeCopilotGrant` writes vault entry first, atomically upserts `runner_copilot_grants` + flips `runners.state` and `runner_pairings.state` to `paired` + increments `metadata_revision`, compensates vault on DB rollback, and deletes any replaced vault entry only after commit.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/persistence/migrations.test.ts src/server/byoc/store.test.ts`
Expected: FAIL (migrations 30/31 and `store.ts` missing).

- [ ] **Step 3: Create the two SQL migrations, register in `migrations.ts`, and implement `src/server/byoc/store.ts`**

Create `20261210140000-byoc-runners-and-pairings.sql` and `20261210140100-identity-runner-copilot-grants.sql` with exact `STRICT` tables, `CHECK` constraints, and partial unique indexes from Spec §6.2. Register both in `src/server/persistence/migrations.ts` (`migrations`, `requiredTables`, `requiredIndexes`). Update existing migration rollback lines in `migrations.test.ts` where earlier tests drop newer tables before rolling `user_version` back.
Implement `createByocStore` in `src/server/byoc/store.ts` using `IMMEDIATE` transactions for claims, default switching, settings updates, unpairing, and grant completion.

- [ ] **Step 4: Run migration and store tests**

Run: `npx vitest run src/server/persistence/migrations.test.ts src/server/byoc/store.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/persistence/20261210140000-byoc-runners-and-pairings.sql src/server/persistence/20261210140100-identity-runner-copilot-grants.sql src/server/persistence/migrations.ts src/server/persistence/migrations.test.ts src/server/byoc/store.ts src/server/byoc/store.test.ts
git commit -m "feat(byoc): add runner pairing, settings, and copilot grant migrations and store"
```

---

### Task 3: Shared TypeBox Schemas & Ticket / JSON-RPC Protocol Codec

**Files:**
- Create: `src/shared/api/byoc-schemas.ts`
- Create: `src/shared/api/byoc-schemas.test.ts`
- Create: `src/server/byoc/protocol.ts`
- Create: `src/server/byoc/protocol.test.ts`

**Interfaces:**
- Consumes: `FlowStart`, `FlowStatus` from `src/shared/api/management-schemas.ts`; `stripHiddenCharacters` (or hidden-char utilities) from `src/server/capabilities/hidden-characters.ts`.
- Produces:
  - `src/shared/api/byoc-schemas.ts`: `RunnerPlatform`, `RunnerArch`, `LinkPath`, `RelayMode`, `GatewayStatusDto`, `ByocSettingsDto`, `UpdateByocSettingsBody`, `RunnerSummaryDto`, `RunnersResponseDto`, `PairingCreatedDto`, `PairingStatusDto`, `UpdateRunnerBody`, `RunnerUnpairedDto`, `RunnerIdParam`, `PairingIdParam`, `RunnerFlowParam` (all `additionalProperties: false`).
  - `src/server/byoc/protocol.ts`:
    - `PAIRING_TICKET_PREFIX = 'sf-pair-1.'`, `PAIRING_TICKET_MAX_BYTES = 4096`, `PROTOCOL_VERSION = 1`, `HEARTBEAT_INTERVAL_SECS = 30`, `ONLINE_WINDOW_MS = 180_000`.
    - `encodePairingTicket(payload: PairingTicketPayload): string` & `decodePairingTicket(raw: string): PairingTicketPayload`
    - `sanitizeRunnerName(raw: string): string` (strips control/hidden characters, trims, enforces 1..64 chars)
    - `parseJsonRpcMessage(line: string): ParsedRpc` (validates JSON-RPC 2.0 request/params for `pair.claim`, `hello`, `heartbeat`, `runner.unpair`, or returns structured JSON-RPC error code `-32700` / `-32600` / `-32601` / `-32602`)
    - `jsonRpcResult(id, result): string`, `jsonRpcError(id, code, message, data?): string`, `jsonRpcNotification(method, params): string`
    - Error constants: `RPC_INVALID_PAIRING = -32001`, `RPC_RUNNER_MISMATCH = -32002`, `RPC_UNSUPPORTED_PROTOCOL = -32004`.

- [ ] **Step 1: Write failing schema and protocol tests**

Create `src/shared/api/byoc-schemas.test.ts` checking valid payloads and rejecting unknown properties, non-`https://` `relayUrl`, invalid `platform`/`arch`, out-of-range `accountSessionLimit` (0 or 65), and malformed IDs.
Create `src/server/byoc/protocol.test.ts` checking:
- `encodePairingTicket` produces `sf-pair-1.<base64url-nopad>` matching the runner spec JSON (`v: 1`, `gateway: { id, direct, relay }`, `secret`, `instanceName`), rejects payloads over 4096 bytes, and rejects empty `direct` when `relay` is `null`.
- `parseJsonRpcMessage` validates `pair.claim` (`platform: "windows" | "macos" | "linux"`, `arch: "x64" | "arm64"`, `protocolVersions: [1]`), `hello`, `heartbeat`, `runner.unpair`, rejects unknown `arch` like `"x86_64"` with `-32602`, rejects unknown method with `-32601`, and rejects invalid JSON with `-32700`.
- `jsonRpcNotification('pairing.updated', { state: 'paired' })` serializes exact key `state` (never `pairingState`).
- `sanitizeRunnerName` strips zero-width/bidi/control characters and rejects empty results.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/shared/api/byoc-schemas.test.ts src/server/byoc/protocol.test.ts`
Expected: FAIL (files missing).

- [ ] **Step 3: Implement `src/shared/api/byoc-schemas.ts` and `src/server/byoc/protocol.ts`**

Write exact TypeBox schemas matching Spec §6.5 and protocol codec matching Spec §6.3.

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/shared/api/byoc-schemas.test.ts src/server/byoc/protocol.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/shared/api/byoc-schemas.ts src/shared/api/byoc-schemas.test.ts src/server/byoc/protocol.ts src/server/byoc/protocol.test.ts
git commit -m "feat(byoc): add TypeBox wire schemas and runner-link ticket/JSON-RPC codec"
```

---

### Task 4: Gateway Process Supervisor (`src/server/byoc/gateway-supervisor.ts`)

**Files:**
- Create: `src/server/byoc/gateway-supervisor.ts`
- Create: `src/server/byoc/gateway-supervisor.test.ts`

**Interfaces:**
- Consumes: `GatewayStatusDto`, `RelayMode`, `LinkPath` from `src/shared/api/byoc-schemas.ts`.
- Produces:
  - `resolveGatewayBinary(options: { envBin?: string; artifactDir: string; repoRoot?: string }): string | null`
  - `createGatewaySupervisor(options: GatewaySupervisorOptions): GatewaySupervisor`
    - `start(): void`
    - `restart(config: GatewayLaunchConfig): Promise<void>`
    - `stop(): Promise<void>`
    - `status(): GatewayStatusDto`
    - `ticketAddresses(): { id: string; direct: string[]; relay: string | null } | null`
    - `updatePolicy(policy: { allowedKeys: string[]; revokedKeys: string[]; allowPairing: boolean }): void`
    - `send(connId: string, line: string): void`
    - `closeConnection(connId: string, refused?: boolean): void`
    - Callbacks on `options`: `onReady(boundPort)`, `onConnOpened(event)`, `onFrame(connId, line)`, `onConnClosed(connId, reason)`, `onReset()` (fired on child crash/restart so active connection map clears).

- [ ] **Step 1: Write failing unit tests and real-binary integration test**

Create `src/server/byoc/gateway-supervisor.test.ts`:
- `resolveGatewayBinary` tests exact precedence: `FACTORY_GATEWAY_BIN` → `<artifactDir>/bin/factory-gateway[.exe]` → `src-byoc/target/release/...` → `debug/...` → `null` (`GATEWAY_BINARY_MISSING`).
- Mocked `spawn` tests:
  - Writes `init` line on stdin without passing `secretHex` in args or env; transitions `starting` → `ready` on stdout `ready` line; persists `boundPort`; applies `FACTORY_GATEWAY_ADVERTISE_ADDR` override in `ticketAddresses()`.
  - When `relayMode === 'none'` and not container, binds `127.0.0.1:<port>`; when `relayMode !== 'none'` or container, binds `0.0.0.0:<port>`.
  - Retries once with port `0` when saved port fails with `fatal` bind error.
  - **Review Focus #3:** malformed stdout line or line > 1 MiB from gateway logs a non-secret warning without crashing Fastify; unexpected child exit triggers `onReset()` and respawns with 1 s → 30 s exponential backoff; `stop()` sends `shutdown`, closes stdin, and kills after timeout if hung.
- Real-binary integration test (runs unconditionally when `src-byoc/target/{release,debug}/factory-gateway[.exe]` or `FACTORY_GATEWAY_BIN` exists): spawns the real `factory-gateway` binary from Task 1, receives a real `ready` `LinkAddr`, updates policy, and shuts down cleanly with exit code `0`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/byoc/gateway-supervisor.test.ts`
Expected: FAIL (`gateway-supervisor.ts` missing).

- [ ] **Step 3: Implement `src/server/byoc/gateway-supervisor.ts`**

Implement injectable `spawn` factory (defaulting to `node:child_process.spawn`), line-buffered NDJSON stdout parser with 1 MiB guard, `init` / `policy` / `send` / `close` / `shutdown` writers, bind-address & `FACTORY_GATEWAY_ADVERTISE_ADDR` resolution, occupied-port retry, crash backoff timer (`.unref()`), and deterministic `stop()`.

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/server/byoc/gateway-supervisor.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/byoc/gateway-supervisor.ts src/server/byoc/gateway-supervisor.test.ts
git commit -m "feat(byoc): add factory-gateway child-process supervisor and NDJSON bridge"
```

---

### Task 5: Per-Runner Copilot Flows, `workers/` Artifact Publisher, and BYOC Module

**Files:**
- Modify: `src/server/repositories/artifact-github.ts:1300-1380` (scope `reconcilePriorUnsettled` by namespace; auto-abandon stale unsettled `workers/` effects on subsequent `workers/` writes)
- Modify: `src/server/repositories/artifact-github.test.ts`
- Create: `src/server/byoc/copilot-flows.ts` & `copilot-flows.test.ts`
- Create: `src/server/byoc/worker-artifacts.ts` & `worker-artifacts.test.ts`
- Create: `src/server/byoc/module.ts` & `module.test.ts`

**Interfaces:**
- Consumes: `ByocStore` (Task 2), `protocol.ts` (Task 3), `GatewaySupervisor` (Task 4), `createGitHubDeviceFlow` (`src/server/identity/device-flow.ts`), `ArtifactGitHubService` (`src/server/repositories/artifact-github.ts`), `SetupStore` (`src/server/management/setup.ts`).
- Produces:
  - `createRunnerCopilotFlows(options)` — `start(requester, sessionId, runnerId)`, `status(requester, sessionId, runnerId, flowId)`, `complete(requester, sessionId, runnerId, flowId)`, `cancel(requester, sessionId, runnerId, flowId)`, `pollNext()`, `rotateAndRevoke(runnerId, tokens)`.
  - `createWorkerArtifactPublisher(options)` — `publishRunner(requester, runner, gatewayId): Promise<void>` writing immutable `workers/<runner-id>/meta-<revision>.json` to every `ready` GitHub artifact branch of the owner without blocking callers.
  - `createByocModule(options): ByocModule` — full façade used by HTTP routes and `openManagementRuntime` (`start()`, `stop()`, `close()`, `list(requester)`, `createPairing(requester)`, `getPairing(requester, id)`, `cancelPairing(requester, id)`, `updateRunner(...)`, `unpairRunner(requester, id)`, `updateSettings(requester, input)`, `startCopilotGrant(...)`, `getCopilotGrantStatus(...)`, `completeCopilotGrant(...)`, `cancelCopilotGrant(...)`).

- [ ] **Step 1: Write failing tests for namespace-scoped reconciliation, Copilot flows, worker artifacts, and BYOC module**

- In `src/server/repositories/artifact-github.test.ts` (**Review Focus #2**): add a test inserting an `uncertain` `workers/r1/meta-1.json` effect, then calling `putArtifact` for `attachments/...` and asserting the attachment succeeds (no `ARTIFACT_BRANCH_NEEDS_RECOVERY`), and then calling `putArtifact` for `workers/r1/meta-2.json` and asserting the stale uncertain `workers/` effect is marked `abandoned` and `meta-2.json` commits cleanly.
- In `src/server/byoc/copilot-flows.test.ts`: test start → poll (`pending` → `slow_down` → `ready` with owner identity match; reject mismatched GitHub subject with `ACCESS_DENIED`) → complete (writes `runner_copilot_grants`, flips runner to `paired`, leaves `delegated_grants` untouched) → cancel → rotate on unpair (posts refresh-token rotation to GitHub with 5 s timeout, still completes unpair when GitHub is unreachable).
- In `src/server/byoc/worker-artifacts.test.ts`: test publishing `workers/<runner-id>/meta-<rev>.json` across ready GitHub branches, skipping drifted/unavailable branches, never throwing on GitHub failure, and asserting zero secrets, zero `direct` IPs, and zero `relay` URLs in serialized JSON.
- In `src/server/byoc/module.test.ts`:
  - Full RPC lifecycle (`pair.claim` → `needs_copilot` → `hello`/`welcome` → `heartbeat` → Copilot grant complete → live `pairing.updated { state: "paired" }` push → `heartbeat` returns `pairingState: "paired"` → `DELETE` sends `runner.unpaired` + closes `refused: true` + rotates grant).
  - Runner-initiated `runner.unpair` revokes key, rotates grant, replies `{ ok: true }`, closes gracefully.
  - Destructive-reset guardrail: unsupported protocol `-32004` (`UNSUPPORTED_PROTOCOL`), bad pairing secret `-32001`, and mismatched `runnerId` `-32002` close with `refused: false` (never `NOT_ALLOWED`).
  - **Review Focus #4:** opening a second connection for an already-connected `remoteKey` closes the prior `connId` gracefully without flipping the runner offline; completing Copilot approval pushes `pairing.updated { state: "paired" }` on the live connection.
  - **Secret-hygiene canary test:** inject distinct canary strings for gateway key, pairing secret, and runner Copilot access/refresh tokens; assert none appear anywhere in `factory.sqlite` tables, `list()` DTOs, or published `workers/` JSON.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/repositories/artifact-github.test.ts src/server/byoc/copilot-flows.test.ts src/server/byoc/worker-artifacts.test.ts src/server/byoc/module.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement namespace-scoped reconciliation and the three BYOC modules**

- In `src/server/repositories/artifact-github.ts`: pass `namespace` into `reconcilePriorUnsettled` so `attachments/` reconciles only `attachments`/`manifest` unsettled effects, while `workers/` reconciles prior `workers/` unsettled effects and auto-abandons any that remain unsettled after verification so background metadata writes never wedge the branch.
- Implement `src/server/byoc/copilot-flows.ts`, `src/server/byoc/worker-artifacts.ts`, and `src/server/byoc/module.ts` with exact RPC handlers and background timers (10 s pairing expiry sweep + 1 s runner Copilot flow poller, both `.unref()` and stopped cleanly in `stop()`/`close()`).

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/server/repositories/artifact-github.test.ts src/server/byoc/copilot-flows.test.ts src/server/byoc/worker-artifacts.test.ts src/server/byoc/module.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/repositories/artifact-github.ts src/server/repositories/artifact-github.test.ts src/server/byoc/copilot-flows.ts src/server/byoc/copilot-flows.test.ts src/server/byoc/worker-artifacts.ts src/server/byoc/worker-artifacts.test.ts src/server/byoc/module.ts src/server/byoc/module.test.ts
git commit -m "feat(byoc): implement runner RPC lifecycle, isolated copilot flows, and workers artifact publisher"
```

---

### Task 6: Fastify HTTP Routes & Management Runtime Wiring

**Files:**
- Create: `src/server/http/byoc-routes.ts`
- Create: `src/server/http/byoc-routes.test.ts`
- Modify: `src/server/http/management-routes.ts`
- Modify: `src/server/management/runtime.ts`
- Modify: `src/server/main.ts`

**Interfaces:**
- Consumes: `ByocModule` (Task 5), TypeBox schemas from `src/shared/api/byoc-schemas.ts` (Task 3), `sendProblem` / `ApiFailure` from `src/server/http/problems.ts`, `sessionId` from `src/server/http/routes.ts`.
- Produces: `registerByocRoutes(app, { origin, byoc, identity })` exposing all 11 endpoints in Spec §6.5, wired through `openManagementRuntime` (`artifactDir`, `container`, `env` passed from `startServer` in `main.ts`) and `registerManagementRoutes`.

- [ ] **Step 1: Write failing route and isolation tests**

Create `src/server/http/byoc-routes.test.ts` testing:
- Auth & CSRF enforcement: `401 AUTH_REQUIRED` without session, `403 CSRF_INVALID` on missing/wrong `Origin` or `X-CSRF-Token`, `Cache-Control: no-store` on every response.
- `GET /api/runners`, `POST /api/runners/pairings` (`201` when ready, `409 CAPABILITY_UNAVAILABLE` when gateway unavailable), `GET /api/runners/pairings/:id`, `DELETE /api/runners/pairings/:id` (`204`), `PATCH /api/runners/:id`, `DELETE /api/runners/:id`, `PATCH /api/settings/byoc` (`409 SETTINGS_CHANGED` on stale version).
- Isolated Copilot grant routes (`POST/GET/POST complete/DELETE /api/runners/:id/copilot-grant...`).
- **Review Focus #5:** starting a runner Copilot flow via `POST /api/runners/:id/copilot-grant` surfaces `activeCopilotFlow` on `GET /api/runners` while `GET /api/authorization/flows` still returns `{ flow: null }`; cancelling a pairing via `DELETE /api/runners/pairings/:id` immediately clears `allowPairing` on the gateway.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/http/byoc-routes.test.ts`
Expected: FAIL (`byoc-routes.ts` missing).

- [ ] **Step 3: Implement `src/server/http/byoc-routes.ts` and wire into runtime & server startup**

Implement `registerByocRoutes` in `src/server/http/byoc-routes.ts`.
Update `src/server/management/runtime.ts` (`ManagementOptions` accepts `artifactDir?`, `container?`, `gatewayBin?`, `gatewayPort?`, `gatewayAdvertiseAddr?`, `gatewaySpawn?`), instantiate `createByocModule` when `configured && settings` exist (skipping in `cloudTrial` mode), start/stop/close it cleanly alongside `authorization`, and expose `byoc` on the returned `ManagementRoutes`.
Update `src/server/http/management-routes.ts` to call `registerByocRoutes` when `management.byoc` is present, and pass `artifactDir` / `container` / env overrides from `src/server/main.ts`.

- [ ] **Step 4: Run server route and startup tests**

Run: `npx vitest run src/server/http/byoc-routes.test.ts src/server/http/management-routes.test.ts src/server/main.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/http/byoc-routes.ts src/server/http/byoc-routes.test.ts src/server/http/management-routes.ts src/server/management/runtime.ts src/server/main.ts
git commit -m "feat(byoc): expose /api/runners HTTP routes and wire gateway lifecycle into server startup"
```

---

### Task 7: Portal Client & `Settings › Runners` Svelte UI

**Files:**
- Modify: `src/web/shell/icons.ts`
- Modify: `src/web/shell/routes.ts` & `src/web/shell/routes.test.ts`
- Modify: `src/web/AppShell.svelte` & `src/web/AppShell.test.ts`
- Modify: `src/web/settings/Management.svelte`
- Create: `src/web/settings/runners-client.ts` & `src/web/settings/runners-client.test.ts`
- Create: `src/web/settings/RunnersPage.svelte` & `src/web/settings/RunnersPage.test.ts`

**Interfaces:**
- Consumes: `src/shared/api/byoc-schemas.ts` DTO types, `PageHeader`, `StatusChip`, `When`, `useShell()` from `src/web/`.
- Produces: Route `/settings/runners` (`PageId: 'runners'`, `RailId: 'runners'`, title `'Runners'`), `runners-client.ts` (`readRunners`, `createRunnerPairing`, `readRunnerPairing`, `cancelRunnerPairing`, `startRunnerCopilotGrant`, `readRunnerCopilotGrant`, `completeRunnerCopilotGrant`, `cancelRunnerCopilotGrant`, `updateRunner`, `unpairRunner`, `updateByocSettings`), and `RunnersPage.svelte`.

- [ ] **Step 1: Write failing route, client, and browser UI tests**

- Update `src/web/shell/routes.test.ts` for `/settings/runners` and `railHref('runners', ...)`.
- Create `src/web/settings/runners-client.test.ts` covering CSRF token acquisition, request methods/URLs, and structured problem error mapping.
- Create `src/web/settings/RunnersPage.test.ts` (Vitest browser mode):
  - Renders unavailable gateway banner and disables `Add runner` when `gateway.state === 'unavailable'`.
  - Clicking `Add runner` displays one-time ticket, CLI command, countdown, copy buttons, and polls pairing status every 2 s (`waiting` → transitions to inline Copilot device-code approval when claimed → completes to `paired`).
  - **Review Focus #5:** mounting `RunnersPage` when a runner already has `activeCopilotFlow` immediately restores its device-code approval card; clicking `Cancel` on an active pairing calls `DELETE /api/runners/pairings/:id` and stops polling.
  - Renders runner rows (`Online · direct`, `Online · relay`, `Needs Copilot`, `Offline`), supports `Rename`, `Set default`, `Unpair` (with inline confirmation), and `Save` relay settings (`none` / `n0` / `url` + account limit).
  - Cleanly clears polling intervals on unmount.

- [ ] **Step 2: Run UI tests to verify they fail**

Run: `npx vitest run --config vitest.ui.config.ts src/web/shell/routes.test.ts src/web/settings/runners-client.test.ts src/web/settings/RunnersPage.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement routes, icon, AppShell wiring, client, and `RunnersPage.svelte`**

- Add `'runners'` icon to `src/web/shell/icons.ts`, `/settings/runners` to `src/web/shell/routes.ts` (under `factory` group right before `settings`), lazy-load `RunnersPage.svelte` in `src/web/AppShell.svelte` (fetching `/api/runners` in `loadSession` to display online runner count badge when `> 0`), and add a quick navigation link from `src/web/settings/Management.svelte`.
- Implement `src/web/settings/runners-client.ts` and `src/web/settings/RunnersPage.svelte` matching Spec §6.6 and `DESIGN.md` tokens (no raw HTML injection; pause polling on `document.hidden`, abort in-flight requests on unmount).

- [ ] **Step 4: Run UI tests and `svelte-check`**

Run: `npx vitest run --config vitest.ui.config.ts src/web/shell/routes.test.ts src/web/AppShell.test.ts src/web/settings/runners-client.test.ts src/web/settings/RunnersPage.test.ts` and `npm run check`
Expected: PASS with zero TypeScript or Svelte diagnostics.

- [ ] **Step 5: Commit**

```bash
git add src/web/shell/icons.ts src/web/shell/routes.ts src/web/shell/routes.test.ts src/web/AppShell.svelte src/web/AppShell.test.ts src/web/settings/Management.svelte src/web/settings/runners-client.ts src/web/settings/runners-client.test.ts src/web/settings/RunnersPage.svelte src/web/settings/RunnersPage.test.ts
git commit -m "feat(web): add Settings > Runners portal page and pairing UI"
```

---

### Task 8: Packaging, Container Allowlist, Desktop Sidecar, and Docs/ADRs

**Files:**
- Modify: `Containerfile`
- Modify: `.containerignore`
- Modify: `scripts/package-desktop-sidecar.sh`
- Modify: `scripts/test-byoc.sh`
- Create: `docs/adr/0027-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md`
- Modify: `docs/adr/README.md`
- Modify: `docs/architecture/diagrams/s7-pair-a-runner.md`
- Modify: `docs/architecture/diagrams/c3a-factory-server-components.md`

**Interfaces:**
- Consumes: `src-byoc/gateway` binary (Task 1) and all new `src/` files (Tasks 2–7).
- Produces: Container image and desktop sidecar bundles containing `dist/bin/factory-gateway[.exe]`, updated `.containerignore`, real-binary test step in `scripts/test-byoc.sh`, and updated ADR/architecture documentation.

- [ ] **Step 1: Update `Containerfile` and `.containerignore`**

- In `Containerfile`, add a pinned Rust `1.95.0` stage (`ARG RUST_IMAGE=docker.io/library/rust:1.95.0-slim-bookworm@sha256:<verified-digest>`) that copies `src-byoc/` and runs `cargo build --release --locked --manifest-path src-byoc/Cargo.toml --bin factory-gateway`. Copy `/app/src-byoc/target/release/factory-gateway` into both `build` (at `/app/src-byoc/target/release/factory-gateway` so `--network=none npm test` executes the real-binary loopback QUIC test) and `runtime` (at `/app/dist/bin/factory-gateway`).
- In `.containerignore`, add allowlist entries for `src-byoc/` (`!src-byoc/`, `src-byoc/**`, `!src-byoc/Cargo.toml`, `!src-byoc/Cargo.lock`, plus member manifests and `link/` + `gateway/` source trees) and every new file added under `src/shared/api/`, `src/server/byoc/`, `src/server/http/`, `src/server/persistence/`, and `src/web/settings/`.

- [ ] **Step 2: Update `scripts/package-desktop-sidecar.sh` and `scripts/test-byoc.sh`**

- In `scripts/package-desktop-sidecar.sh`, compile `cargo build --release --locked --manifest-path "$repo/src-byoc/Cargo.toml" --bin factory-gateway --target "$target"` and copy the produced binary to `$stage/dist/bin/factory-gateway` (or `.exe` on Windows).
- In `scripts/test-byoc.sh`, after `cargo test`, build `--bin factory-gateway` and run `npx vitest run src/server/byoc/gateway-supervisor.test.ts` with `FACTORY_GATEWAY_BIN` set so the real-binary loopback QUIC test always runs in CI.

- [ ] **Step 3: Add ADR 0027 and update ADR index & diagrams**

- Create `docs/adr/0027-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md` (`status: proposed`, `amends: ["0008"]`) documenting the private stdin/stdout NDJSON bridge and non-secret `workers/<runner-id>/meta-<rev>.json` publication.
- Update `docs/adr/README.md`, `docs/architecture/diagrams/s7-pair-a-runner.md`, and `docs/architecture/diagrams/c3a-factory-server-components.md`.

- [ ] **Step 4: Validate scripts and allowlist**

Run: `bash -n scripts/package-desktop-sidecar.sh && bash -n scripts/test-byoc.sh` and verify every new `src/` file from Tasks 2–7 is listed in `.containerignore`.
Expected: exit `0`, zero missing `.containerignore` entries.

- [ ] **Step 5: Commit**

```bash
git add Containerfile .containerignore scripts/package-desktop-sidecar.sh scripts/test-byoc.sh docs/adr/0027-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md docs/adr/README.md docs/architecture/diagrams/s7-pair-a-runner.md docs/architecture/diagrams/c3a-factory-server-components.md
git commit -m "chore(byoc): bundle factory-gateway in container/desktop builds and update ADR 0008 docs"
```

---

### Task 9: End-to-End Real-Binary Verification & Full Quality Gates

**Files:**
- Verify only (add missing edge-case test assertions if any coverage branch falls below 95%).

**Interfaces:**
- Consumes: Complete implementation from Tasks 1–8.
- Produces: Verified green evidence across Rust, TypeScript, Svelte, and both 95% coverage gates.

- [ ] **Step 1: Run Rust + real-binary gateway integration suite**

Run: `bash scripts/test-byoc.sh`
Expected: `cargo fmt --check`, `cargo clippy -D warnings`, `cargo test --locked`, and the real-binary `gateway-supervisor.test.ts` all PASS.

- [ ] **Step 2: Run full type checks (`tsc` + `svelte-check`)**

Run: `npm run check`
Expected: exit `0`, zero errors.

- [ ] **Step 3: Run full server + UI coverage suites on Node 24.22.3**

Run: `node -v && npm run coverage`
Expected: `v24.22.3`; all server and UI tests PASS; both `coverage/server` and `coverage/ui` meet the 95% lines/statements/branches/functions thresholds.

- [ ] **Step 4: Run `npm run build` and verify clean git status**

Run: `npm run build && git --no-pager status -sb`
Expected: clean production build and no untracked temporary files.
