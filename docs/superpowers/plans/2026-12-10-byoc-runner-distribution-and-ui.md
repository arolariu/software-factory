# BYOC Runner Distribution, OS Service, and Embedded Local UI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn `src-byoc/` into a cross-platform installable `factory-runner` binary (Windows x64 with `factory-runnerw.exe` silent launcher, macOS arm64, Linux x64) with full CLI control, per-user OS background service installation, pairing/heartbeat link client, an embedded `127.0.0.1` web UI, and GitHub Actions packaging/release CI.

**Architecture:** All logic lives in `factory_runner` (`src-byoc/runner`) with `unsafe_code = "forbid"` across the entire `src-byoc/` workspace. CLI commands, the background `run` daemon (exposing an authenticated loopback control channel via `<data>/control.json`), and the on-demand embedded `127.0.0.1` web UI all drive the same `Settings`, `KeyStore`, `PairingStore`, `ServiceManager`, `doctor`, and `factory-link` (iroh QUIC) modules.

**Tech Stack:** Rust 1.95 (edition 2024), `tokio`, `clap`, `iroh` (`factory-link`), `hyper` + `http` + `http-body-util` + `hyper-util`, `keyring` 4.2, `subtle`, `zeroize`, `serde`/`serde_json`, vanilla HTML/CSS/JS embedded via `include_str!`, Bash (`scripts/package-byoc-runner.sh`), GitHub Actions.

**Spec:** [docs/superpowers/specs/2026-12-10-byoc-runner-distribution-and-ui-design.md](../specs/2026-12-10-byoc-runner-distribution-and-ui-design.md)

## Global Constraints

- Rust workspace (`src-byoc/`): `edition = "2024"`, `rust-version = "1.95"`, exact `=x.y.z` dependency pins in `src-byoc/Cargo.toml`, `unsafe_code = "forbid"` on `runner` and `link`, `cargo … --locked`, unit tests in sibling `tests.rs` modules.
- Supported targets: `x86_64-pc-windows-msvc`, `aarch64-apple-darwin`, `x86_64-unknown-linux-gnu` — built natively on `windows-2025`, `macos-15`, `ubuntu-22.04`.
- Headless Linux guarantee: Linux `factory-runner` must have zero GTK, WebKit, X11, or Wayland shared-library dependencies (`ldd` checked in CI) and must work without D-Bus Secret Service.
- Loopback security (`threat-model.md`): bind strictly to `127.0.0.1`, enforce `Host` header (`127.0.0.1:<port>` or `localhost:<port>`), one-time launch token → `HttpOnly; SameSite=Strict` cookie (`303` redirect), `Origin` + `X-CSRF-Token` on all mutating `/api/*` routes, `frame-ancestors 'none'`, `textContent`-only DOM rendering, zero external assets, styled with `DESIGN.md` tokens.
- Secret hygiene: neither the pairing ticket's `secret` nor the runner's 32-byte Ed25519 private key may ever appear in `pairing.json`, `settings.json`, `control.json`, logs, `status --json`, `/api/state`, or error strings; wrap secret buffers in `Zeroizing`.
- No feature flags or stub switches (ADR 0011). Repository automation scripts are Bash only (`scripts/*.sh`).
- Terminology (`GLOSSARY.md`): use **owner**, **runner**, **runner link**, **pairing ticket**, **gateway**, **relay**, **session** (avoid "requester" and "worker" in user-facing copy).

## Review Focus

1. **Stale `control.json` after a crash or forced kill** — if `<data>/control.json` points to a dead port, `status`, `config`, `pair`, `unpair`, and `ui` must treat the daemon as `stopped` without hanging or failing, and the next `run` must overwrite `control.json` cleanly after acquiring `runner.lock`. (Pinned in Task 5.)
2. **Clipboard whitespace, oversized tickets, and invalid settings payloads** — pasting a pairing ticket with leading/trailing newlines must succeed, tickets > 4 KiB or malformed JSON/out-of-range `PUT /api/settings` must fail with `400` field errors without touching disk. (Pinned in Tasks 1, 3, and 7.)
3. **Browser refresh and replay of the single-use `/auth?token=...` URL** — refreshing `/` with the `sf_runner_ui` cookie must keep working, re-hitting `/auth?token=<same>` without a cookie must return `401`, and foreign `Host` or missing `X-CSRF-Token`/`Origin` must return `403`. (Pinned in Task 7.)
4. **Concurrent `run` daemon and self-path `service install`** — a second `factory-runner run` against the same `FACTORY_RUNNER_HOME` must fail immediately on `runner.lock` without modifying `control.json`; running `service install` when the executable already sits at the target install path must skip copying onto itself cleanly. (Pinned in Tasks 5 and 6.)
5. **Canary secret scan across all persisted files and responses** — after both failed and successful pairing, a canary substring in the ticket `secret` and the runner private key (raw, hex, base64) must never appear in `pairing.json`, `settings.json`, `control.json`, `status --json`, `/api/state`, or returned error strings. (Pinned in Tasks 3, 4, and 7.)

---

## File Structure

| Path | Responsibility |
| --- | --- |
| `src-byoc/Cargo.toml`, `src-byoc/runner/Cargo.toml` | Pinned workspace/crate dependencies (`factory-link`, `bytes`, `http`, `http-body-util`, `hyper`, `hyper-util`, `subtle`, `keyring`) and `factory-runnerw` binary target |
| `src-byoc/runner/src/atomic.rs` (+ `tests.rs`) | Atomic temp-file write + `sync_all` + rename (`write_atomic`, `write_private_atomic` with `0600` on Unix) |
| `src-byoc/runner/src/settings.rs` (+ `tests.rs`) | `Settings` serialization, validation, `apply_patch`, `save`, `reset` |
| `src-byoc/runner/src/keystore.rs` (+ `tests.rs`) | Platform runner Ed25519 key storage (`KeyStore`, `KeyBackendKind`, Windows Credential Manager, unsigned macOS `file-0600`, Linux Secret Service + `file-0600` fallback, no silent downgrade) |
| `src-byoc/runner/src/ticket.rs` (+ `tests.rs`) | `sf-pair-1.<base64url>` pairing ticket parser/validator (`PairingTicket`, `Zeroizing` secret) |
| `src-byoc/runner/src/pairing.rs` (+ `tests.rs`) | `PairingRecord` / `PairingState` atomic store (`pairing.json`, non-secret) |
| `src-byoc/runner/src/protocol.rs` (+ `tests.rs`) | Newline-delimited JSON-RPC 2.0 framing (1 MiB cap) and runner-link wire types (`pair.claim`, `hello`, `welcome`, `heartbeat`, `runner.unpair`, `pairing.updated`, `runner.unpaired`, canonical `platform`/`arch`) |
| `src-byoc/runner/src/link_client.rs` (+ `tests.rs`) | `pair_with_gateway`, `unpair_runner`, and `LinkWorker` reconnect/heartbeat/notification loop + loopback iroh mock-gateway tests |
| `src-byoc/runner/src/control.rs` (+ `tests.rs`) | `control.json` persistence, authenticated loopback control HTTP server (`GET /control/status`, `POST /control/reload`, `POST /control/unpair`), and `ControlClient` |
| `src-byoc/runner/src/daemon.rs` (+ `tests.rs`) | Single-instance `runner.lock` + `run_daemon` coordinating `LinkWorker`, `Settings`, `PairingStore`, and `ControlServer` |
| `src-byoc/runner/src/service.rs`, `service/{windows,macos,linux,tests}.rs` | `ServiceManager` trait, `CommandRunner` seam, Windows Scheduled Task XML, macOS LaunchAgent plist, Linux `systemd --user` + `loginctl` linger check, binary copy-to-stable-path with self-copy guard |
| `src-byoc/runner/src/ui.rs`, `ui/assets/{index.html,app.css,app.js}`, `ui/tests.rs` | Loopback `127.0.0.1` web UI server, security middleware (`Host`, single-use `/auth`, `HttpOnly; SameSite=Strict`, `Origin`, `X-CSRF-Token`, CSP), embedded static assets, browser opener |
| `src-byoc/runner/src/cli.rs` (+ `tests.rs`), `src-byoc/runner/src/main.rs` | Full CLI subcommands (`doctor`, `config`, `pair`, `unpair`, `status`, `run`, `service`, `ui`) and interactive no-args dispatch |
| `src-byoc/runner/src/bin/factory-runnerw.rs` | Windows `windows_subsystem = "windows"` silent launcher forwarding to sibling `factory-runner.exe` with `CREATE_NO_WINDOW` |
| `scripts/package-byoc-runner.sh` | Cross-platform release archiver + SHA-256 generator |
| `.github/workflows/byoc-runner-ci.yml` | 3-OS test, package, smoke-test (including Linux `ldd` check), and `runner-v*` draft release workflow |
| `docs/adr/0027-byoc-runner-embedded-ui-and-per-user-service.md`, `docs/adr/README.md`, `docs/architecture/diagrams/c3b-runner-components.md` | Proposed ADR amending ADR 0007 + updated ADR index and runner component diagram |

---

### Task 1: Workspace dependencies, atomic writes, and `Settings` persistence

**Files:**
- Modify: `src-byoc/Cargo.toml`
- Modify: `src-byoc/runner/Cargo.toml`
- Create: `src-byoc/runner/src/atomic.rs`
- Create: `src-byoc/runner/src/atomic/tests.rs`
- Modify: `src-byoc/runner/src/settings.rs`
- Modify: `src-byoc/runner/src/settings/tests.rs`
- Modify: `src-byoc/runner/src/engine/discovery.rs` (derive `Serialize` on `MountPathStyle` if not already present)
- Modify: `src-byoc/runner/src/lib.rs`

**Interfaces:**
- Produces (`atomic.rs`):
  - `pub fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()>`
  - `pub fn write_private_atomic(path: &Path, bytes: &[u8]) -> io::Result<()>` (mode `0600` on Unix)
- Produces (`settings.rs`):
  - `Settings` derives `Serialize`, `PartialEq`
  - `pub struct SettingsPatch { pub capacity: Option<Option<u32>>, pub cpus_per_session: Option<Option<f64>>, pub memory_gib_per_session: Option<Option<u32>>, pub mount_paths: Option<Option<MountPathStyle>> }`
  - `Settings::apply_patch(&self, patch: SettingsPatch) -> Result<Settings, SettingsError>`
  - `Settings::save(&self, data: &Path) -> Result<(), SettingsError>`
  - `Settings::reset(data: &Path) -> Result<(), SettingsError>`
  - `Settings::path(data: &Path) -> PathBuf`

- [ ] **Step 1: Add pinned dependencies to `src-byoc/Cargo.toml` and `src-byoc/runner/Cargo.toml`**

Pin exact versions matching existing lockfiles (`bytes = "=1.12.2"`, `http = "=1.5.0"`, `http-body-util = "=0.1.5"`, `hyper = { version = "=1.13.0", features = ["client", "server", "http1"] }`, `hyper-util = { version = "=0.1.21", features = ["client-legacy", "http1", "tokio"] }`, `subtle = "=2.6.1"`, `keyring = { version = "=4.2.0", default-features = false }`) and wire `factory-link.workspace = true` plus platform-conditional `keyring` features (`windows-native-keyring-store` + `v1` on Windows; `zbus-secret-service-keyring-store` + `v1` on Linux; no `keyring` on macOS while unsigned) in `src-byoc/runner/Cargo.toml`. Refresh `src-byoc/Cargo.lock` with `cargo check --manifest-path src-byoc/Cargo.toml`.

- [ ] **Step 2: Write failing tests for `atomic` and `Settings` persistence**

In `src-byoc/runner/src/atomic/tests.rs`:
```rust
#[test]
fn write_private_atomic_replaces_existing_file_and_sets_private_mode() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("secret.dat");
    write_private_atomic(&target, b"first").unwrap();
    write_private_atomic(&target, b"second").unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), b"second");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&target).unwrap().permissions().mode() & 0o777, 0o600);
    }
}
```
In `src-byoc/runner/src/settings/tests.rs`, add tests:
- `save_and_reload_round_trips_settings` (verifies `capacity`, `cpus_per_session`, `memory_gib_per_session`, `mount_paths` round-trip via `Settings::save` + `Settings::load`).
- `apply_patch_rejects_out_of_range_without_touching_disk` (Review Focus #2: `capacity: Some(Some(0))` and `cpus_per_session: Some(Some(99.0))` return `Err(SettingsError::Invalid { field: Some("capacity" | "cpusPerSession"), .. })`, leaving existing `settings.json` unchanged).
- `reset_removes_settings_file_and_succeeds_when_missing`.

- [ ] **Step 3: Run tests to verify failure**

Run: `cargo test --manifest-path src-byoc/Cargo.toml -p factory-runner atomic settings`
Expected: FAIL (missing `atomic` module and `Settings::save`/`apply_patch`/`reset`).

- [ ] **Step 4: Implement `atomic.rs` and `Settings` persistence methods**

Implement `write_atomic` and `write_private_atomic` in `src-byoc/runner/src/atomic.rs` (unique temp filename in the target's parent directory using `getrandom`, `write_all`, `sync_all`, rename; on Unix create temp file with `OpenOptionsExt::mode(0o600)` for `write_private_atomic`). Expose `pub mod atomic;` in `src-byoc/runner/src/lib.rs`.
Add `Serialize` to `MountPathStyle` (in `engine/discovery.rs`, matching `#[serde(rename_all = "kebab-case")]`) and `Settings`, plus `SettingsPatch`, `Settings::apply_patch`, `Settings::save` (validates before calling `write_atomic`), `Settings::reset` (ignores `NotFound`), and `Settings::path`.

- [ ] **Step 5: Verify tests, clippy, and formatting pass**

Run: `cargo test --locked --manifest-path src-byoc/Cargo.toml -p factory-runner atomic settings && cargo clippy --locked --manifest-path src-byoc/Cargo.toml --workspace --all-targets -- -D warnings`
Expected: PASS, 0 warnings.

- [ ] **Step 6: Commit**

```bash
git add src-byoc/Cargo.toml src-byoc/Cargo.lock src-byoc/runner/
git commit -m "feat(byoc): add atomic file writes and settings persistence"
```

---

### Task 2: Runner key store (`os-keyring` + `file-0600` policy)

**Files:**
- Create: `src-byoc/runner/src/keystore.rs`
- Create: `src-byoc/runner/src/keystore/tests.rs`
- Modify: `src-byoc/runner/src/lib.rs`

**Interfaces:**
- Consumes: `atomic::write_private_atomic`, `zeroize::Zeroizing`
- Produces (`keystore.rs`):
  - `pub type RunnerSecretKey = Zeroizing<[u8; 32]>;`
  - `#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)] #[serde(rename_all = "kebab-case")] pub enum KeyBackendKind { OsKeyring, File0600 }`
  - `pub trait OsKeyringAdapter: Send + Sync { fn load(&self, account: &str) -> Result<Option<RunnerSecretKey>, KeyringProbeError>; fn store(&self, account: &str, key: &[u8; 32]) -> Result<(), KeyringProbeError>; fn delete(&self, account: &str) -> Result<(), KeyringProbeError>; }`
  - `pub enum KeyringProbeError { Unavailable(String), LockedOrFailed(String) }`
  - `pub struct KeyStore { .. }` with:
    - `pub fn system(data_dir: &Path) -> Self`
    - `pub fn with_adapter(data_dir: &Path, use_os_keyring: bool, allow_file_fallback: bool, adapter: Box<dyn OsKeyringAdapter>) -> Self`
    - `pub fn load(&self) -> Result<Option<(RunnerSecretKey, KeyBackendKind)>, KeyStoreError>`
    - `pub fn store(&self, key: &[u8; 32]) -> Result<KeyBackendKind, KeyStoreError>`
    - `pub fn delete(&self) -> Result<(), KeyStoreError>`
    - `pub fn active_backend(&self) -> Result<Option<KeyBackendKind>, KeyStoreError>`

- [ ] **Step 1: Write failing tests in `src-byoc/runner/src/keystore/tests.rs`**

Test cases using an in-memory mock `OsKeyringAdapter`:
- `stores_and_loads_from_os_keyring_when_available`: returns `KeyBackendKind::OsKeyring` and does not create `<data>/runner.key`.
- `falls_back_to_file_0600_when_linux_secret_service_unavailable`: adapter returns `KeyringProbeError::Unavailable`; `store` writes `<data>/runner.key` (`0600` on Unix) and returns `KeyBackendKind::File0600`; `load` reads the exact 32 bytes back.
- `never_silently_downgrades_when_os_keyring_is_locked`: adapter returns `KeyringProbeError::LockedOrFailed`; `load` and `store` return `Err(KeyStoreError::Keyring(..))` without creating or reading `runner.key`.
- `unsigned_macos_mode_uses_file_0600_directly`: `use_os_keyring = false, allow_file_fallback = true` stores/loads/deletes `<data>/runner.key` without touching keyring.
- `delete_clears_key_and_is_idempotent_when_absent`.
- `account_name_is_derived_from_canonical_data_dir_hash`: two different temp dirs produce distinct account keys.

- [ ] **Step 2: Run tests to verify failure**

Run: `cargo test --manifest-path src-byoc/Cargo.toml -p factory-runner keystore`
Expected: FAIL (module `keystore` does not exist).

- [ ] **Step 3: Implement `keystore.rs`**

Implement `KeyStore` with service name `"software-factory-runner"` and account name `format!("runner-key-{}", hex_sha256_of_canonical_data_dir)`.
Platform defaults in `KeyStore::system(data_dir)`:
- Windows (`cfg(windows)`): `use_os_keyring = true`, `allow_file_fallback = false`, adapter backed by `keyring::Entry` (Windows Credential Manager).
- macOS (`cfg(target_os = "macos")`): `use_os_keyring = false`, `allow_file_fallback = true` (unsigned builds use `<data>/runner.key` `0600` per owner decision).
- Linux (`cfg(target_os = "linux")`): `use_os_keyring = true`, `allow_file_fallback = true`, adapter backed by `keyring::Entry` (Secret Service), mapping D-Bus/no-service errors to `KeyringProbeError::Unavailable` and locked/auth errors to `KeyringProbeError::LockedOrFailed`.
On Unix, open `<data>/runner.key` with `O_NOFOLLOW` when reading and write with `atomic::write_private_atomic`. Reject files whose length != 32 bytes. Expose `pub mod keystore;` in `src-byoc/runner/src/lib.rs`.

- [ ] **Step 4: Run tests and clippy**

Run: `cargo test --locked --manifest-path src-byoc/Cargo.toml -p factory-runner keystore && cargo clippy --locked --manifest-path src-byoc/Cargo.toml --workspace --all-targets -- -D warnings`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src-byoc/runner/src/keystore.rs src-byoc/runner/src/keystore/tests.rs src-byoc/runner/src/lib.rs
git commit -m "feat(byoc): add cross-platform runner key store with headless fallback"
```

---

### Task 3: Pairing ticket parser, `pairing.json` store, and `factory-link` JSON-RPC wire types

**Files:**
- Modify: `src-byoc/link/src/lib.rs`
- Modify: `src-byoc/link/src/tests.rs`
- Create: `src-byoc/runner/src/ticket.rs`
- Create: `src-byoc/runner/src/ticket/tests.rs`
- Create: `src-byoc/runner/src/pairing.rs`
- Create: `src-byoc/runner/src/pairing/tests.rs`
- Create: `src-byoc/runner/src/protocol.rs`
- Create: `src-byoc/runner/src/protocol/tests.rs`
- Modify: `src-byoc/runner/src/lib.rs`

**Interfaces:**
- Consumes: `factory_link::LinkAddr`, `atomic::write_atomic`, `zeroize::Zeroizing`
- Produces (`factory-link`):
  - `pub fn validate_endpoint_id(id: &str) -> Result<(), LinkError>`
  - `pub fn public_id_from_secret(secret: &[u8; 32]) -> String`
- Produces (`ticket.rs`):
  - `pub const TICKET_PREFIX: &str = "sf-pair-1.";`
  - `pub const MAX_TICKET_BYTES: usize = 4096;`
  - `pub struct PairingTicket { pub gateway: LinkAddr, pub secret: Zeroizing<String>, pub instance_name: Option<String> }` (`Debug` redacts `secret`)
  - `PairingTicket::parse(raw: &str) -> Result<PairingTicket, TicketError>`
  - `PairingTicket::encode_for_test(...) -> String` (`#[cfg(test)]` or `pub` helper for tests)
- Produces (`pairing.rs`):
  - `#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)] #[serde(rename_all = "snake_case")] pub enum PairingState { NeedsCopilot, Paired }`
  - `#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)] #[serde(rename_all = "camelCase")] pub struct PairingRecord { pub version: u32, pub runner_id: String, pub instance_name: String, pub runner_name: String, pub gateway: LinkAddr, pub paired_at: String, pub state: PairingState }`
  - `PairingRecord::load(data: &Path) -> Result<Option<PairingRecord>, PairingError>`
  - `PairingRecord::save(&self, data: &Path) -> Result<(), PairingError>`
  - `PairingRecord::remove(data: &Path) -> Result<(), PairingError>`
- Produces (`protocol.rs`):
  - `pub const PROTOCOL_VERSION: u32 = 1;`
  - `pub const MAX_FRAME_BYTES: usize = 1024 * 1024;`
  - `pub fn host_platform() -> &'static str` (`"windows" | "macos" | "linux"`)
  - `pub fn host_arch() -> &'static str` (`"x64" | "arm64"`)
  - JSON-RPC 2.0 envelope + typed payloads (`PairClaimParams`, `PairClaimResult`, `HelloParams`, `WelcomeResult`, `HeartbeatParams`, `HeartbeatResult`, `UnpairParams`, `PairingUpdatedParams`, `JsonRpcMessage`) and async `write_frame` / `read_frame` helpers over `AsyncWrite` / `AsyncBufRead` enforcing `MAX_FRAME_BYTES`.

- [ ] **Step 1: Write failing tests for `ticket`, `pairing`, and `protocol`**

- `ticket/tests.rs`:
  - `parses_valid_ticket_and_trims_clipboard_whitespace` (Review Focus #2: leading/trailing `\r\n ` succeeds).
  - `rejects_oversized_wrong_prefix_bad_version_empty_secret_or_unroutable_gateway` (Review Focus #2: >4096 bytes, `sf-pair-2.`, empty `secret`, `direct: []` with `relay: None`, invalid endpoint ID).
  - `debug_and_error_output_never_contain_secret_canary` (Review Focus #5: assert `!format!("{ticket:?}").contains("CANARY-SECRET")`).
- `pairing/tests.rs`:
  - `save_load_update_and_remove_round_trip` and `serialized_json_contains_only_expected_non_secret_fields`.
- `protocol/tests.rs`:
  - `frame_round_trip_and_rejects_over_1_mib_frame`.
  - `host_platform_and_arch_match_canonical_values`.
  - `parses_request_response_error_and_notification_envelopes`.

- [ ] **Step 2: Run tests to verify failure**

Run: `cargo test --manifest-path src-byoc/Cargo.toml -p factory-runner ticket pairing protocol`
Expected: FAIL.

- [ ] **Step 3: Implement `factory-link` ID helpers, `ticket.rs`, `pairing.rs`, and `protocol.rs`**

Add `validate_endpoint_id` (parses `iroh::EndpointId`) and `public_id_from_secret` (`SecretKey::from_bytes(secret).public().to_string()`) in `src-byoc/link/src/lib.rs` with unit tests in `src-byoc/link/src/tests.rs`, keeping `iroh` encapsulated inside `factory-link`. Use `base64::engine::general_purpose::URL_SAFE_NO_PAD` and `factory_link::validate_endpoint_id` in `ticket.rs`. Custom `Debug` on `PairingTicket` and `PairClaimParams` prints `"<redacted>"` for `secret`. Expose `pub mod ticket; pub mod pairing; pub mod protocol;` in `src-byoc/runner/src/lib.rs`.

- [ ] **Step 4: Run tests and clippy**

Run: `cargo test --locked --manifest-path src-byoc/Cargo.toml -p factory-runner ticket pairing protocol && cargo clippy --locked --manifest-path src-byoc/Cargo.toml --workspace --all-targets -- -D warnings`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src-byoc/runner/src/ticket.rs src-byoc/runner/src/ticket/tests.rs src-byoc/runner/src/pairing.rs src-byoc/runner/src/pairing/tests.rs src-byoc/runner/src/protocol.rs src-byoc/runner/src/protocol/tests.rs src-byoc/runner/src/lib.rs src-byoc/link/
git commit -m "feat(byoc): add pairing ticket, pairing store, and runner-link JSON-RPC protocol"
```

---

### Task 4: Pairing client, unpair flow, and `LinkWorker` over `factory-link`

**Files:**
- Create: `src-byoc/runner/src/link_client.rs`
- Create: `src-byoc/runner/src/link_client/tests.rs`
- Modify: `src-byoc/runner/src/lib.rs`

**Interfaces:**
- Consumes: `factory_link::{LinkEndpoint, RelayChoice, backoff, generate_secret, PathKind}`, `keystore::KeyStore`, `ticket::PairingTicket`, `pairing::{PairingRecord, PairingState}`, `protocol::*`, `settings::Settings`, `capacity::{probe, capacity}`
- Produces (`link_client.rs`):
  - `#[derive(Debug, Clone, PartialEq, Eq, Serialize)] #[serde(rename_all = "snake_case")] pub enum LinkState { Unpaired, Connecting, Connected, Reconnecting, UpdateRequired, Error }`
  - `#[derive(Debug, Clone, PartialEq, Eq, Serialize)] #[serde(rename_all = "camelCase")] pub struct LinkSnapshot { pub state: LinkState, pub path: Option<String>, pub capacity: Option<u32>, pub last_heartbeat_at: Option<String>, pub last_error: Option<String>, pub pairing_state: Option<PairingState> }`
  - `pub async fn pair_with_gateway(data_dir: &Path, key_store: &KeyStore, raw_ticket: &str, runner_name: Option<String>) -> Result<PairingRecord, LinkClientError>`
  - `pub struct UnpairOutcome { pub notified_factory: bool, pub was_paired: bool }`
  - `pub async fn unpair_runner(data_dir: &Path, key_store: &KeyStore) -> Result<UnpairOutcome, LinkClientError>`
  - `pub struct LinkWorker` with `pub async fn run(data_dir: PathBuf, key_store: KeyStore, status: Arc<RwLock<LinkSnapshot>>, mut reload_rx: watch::Receiver<u64>, mut shutdown_rx: watch::Receiver<bool>)`
  - `pub fn default_runner_name() -> String` (sanitized hostname, fallback `"factory-runner"`)

- [ ] **Step 1: Write failing integration tests in `src-byoc/runner/src/link_client/tests.rs`**

Spin up a real in-process loopback `factory_link::LinkEndpoint` (`bind_on(..., RelayChoice::None, true, Some("127.0.0.1:0"))`) acting as a mock gateway:
- `pair_succeeds_writes_pairing_json_and_never_leaks_secret_or_key` (Review Focus #5: checks `needs_copilot` persisted, key in store, canary ticket secret & private key hex/base64 absent from `pairing.json` and `Debug` strings).
- `pair_refuses_when_already_paired` (no network dial, existing pairing untouched).
- `pair_failure_leaves_no_pairing_json_or_orphan_key` (gateway returns JSON-RPC error `INVALID_SECRET`; assert `PairingRecord::load == Ok(None)` and `key_store.load == Ok(None)`).
- `worker_connects_exchanges_hello_welcome_updates_state_and_heartbeats` (mock gateway returns `welcome { pairingState: "paired", heartbeatIntervalSecs: 1 }`, receives `heartbeat` with capacity >= 1 and `path: "direct"`, then pushes `pairing.updated` notification and verifies `pairing.json` updates).
- `worker_wipes_pairing_on_runner_unpaired_and_on_key_refused` (tests both `runner.unpaired` notification and QUIC `LinkError::Refused` after handshake).
- `worker_preserves_pairing_on_unsupported_protocol_error` (mock gateway responds to `hello` with JSON-RPC error `UNSUPPORTED_PROTOCOL`; worker transitions to `LinkState::UpdateRequired` and keeps `pairing.json` and runner key intact).
- `worker_reconnects_after_gateway_drop`.
- `unpair_notifies_reachable_gateway_and_succeeds_locally_when_offline`.

- [ ] **Step 2: Run tests to verify failure**

Run: `cargo test --manifest-path src-byoc/Cargo.toml -p factory-runner link_client`
Expected: FAIL.

- [ ] **Step 3: Implement `link_client.rs`**

Implement `pair_with_gateway`, `unpair_runner`, and `LinkWorker`. Use 15 s timeout for pairing handshake, 5 s best-effort timeout for `runner.unpair`, `factory_link::backoff` on reconnects, and `tokio::select!` in `LinkWorker` over incoming frames, heartbeat timer, `reload_rx` (re-reads `settings.json` and `pairing.json` cleanly, reconnecting/idling as needed), and `shutdown_rx`. Return JSON-RPC `-32601` for unknown incoming request methods. Expose `pub mod link_client;` in `src-byoc/runner/src/lib.rs`.

- [ ] **Step 4: Run tests and clippy**

Run: `cargo test --locked --manifest-path src-byoc/Cargo.toml -p factory-runner link_client && cargo clippy --locked --manifest-path src-byoc/Cargo.toml --workspace --all-targets -- -D warnings`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src-byoc/runner/src/link_client.rs src-byoc/runner/src/link_client/tests.rs src-byoc/runner/src/lib.rs
git commit -m "feat(byoc): implement pairing client, unpair flow, and link worker"
```

---

### Task 5: Single-instance `run` daemon and authenticated local control channel

**Files:**
- Create: `src-byoc/runner/src/control.rs`
- Create: `src-byoc/runner/src/control/tests.rs`
- Create: `src-byoc/runner/src/daemon.rs`
- Create: `src-byoc/runner/src/daemon/tests.rs`
- Modify: `src-byoc/runner/src/lib.rs`

**Interfaces:**
- Consumes: `atomic::write_private_atomic`, `link_client::{LinkWorker, LinkSnapshot}`, `keystore::KeyStore`, `subtle::ConstantTimeEq`, `hyper` / `hyper_util`
- Produces (`control.rs`):
  - `pub const CONTROL_FILE: &str = "control.json";`
  - `pub struct ControlFile { pub pid: u32, pub addr: String, pub token: String }` (`Debug` redacts `token`)
  - `pub struct ControlClient` with:
    - `pub async fn query_status(data_dir: &Path) -> Option<LinkSnapshot>` (returns `None` on missing or stale/unreachable `control.json`)
    - `pub async fn notify_reload(data_dir: &Path) -> bool`
    - `pub async fn notify_unpair(data_dir: &Path) -> bool`
  - `pub struct ControlServer` bound on `127.0.0.1:0`, enforcing loopback `Host` + constant-time `Authorization: Bearer <token>`, exposing `GET /control/status`, `POST /control/reload`, `POST /control/unpair`
- Produces (`daemon.rs`):
  - `pub const LOCK_FILE: &str = "runner.lock";`
  - `pub struct DaemonLock` (holds `File` with `try_lock`)
  - `pub fn acquire_daemon_lock(data_dir: &Path) -> Result<DaemonLock, DaemonError>`
  - `pub async fn run_daemon(data_dir: PathBuf, key_store: KeyStore, shutdown_rx: watch::Receiver<bool>) -> Result<(), DaemonError>`

- [ ] **Step 1: Write failing tests in `control/tests.rs` and `daemon/tests.rs`**

- `control/tests.rs`:
  - `rejects_missing_or_wrong_bearer_token_and_foreign_host` (`401` / `403`).
  - `stale_control_json_returns_none_without_hanging` (Review Focus #1: write `control.json` pointing to a closed loopback port; assert `ControlClient::query_status` returns `None` in < 2 s and `notify_reload` returns `false`).
  - `authenticated_client_reads_status_and_triggers_reload`.
- `daemon/tests.rs`:
  - `second_daemon_fails_fast_without_clobbering_control_json` (Review Focus #4: first `run_daemon` acquires `runner.lock` and writes `control.json`; second `acquire_daemon_lock` returns `Err(DaemonError::AlreadyRunning)` and `control.json` still matches the first daemon).
  - `daemon_overwrites_stale_control_json_and_removes_it_on_clean_shutdown` (Review Focus #1).

- [ ] **Step 2: Run tests to verify failure**

Run: `cargo test --manifest-path src-byoc/Cargo.toml -p factory-runner control daemon`
Expected: FAIL.

- [ ] **Step 3: Implement `control.rs` and `daemon.rs`**

Build the loopback `hyper` HTTP/1.1 server in `control.rs`, validate `Host` (`127.0.0.1:<port>` or `localhost:<port>`) and `Authorization: Bearer <token>` with `subtle::ConstantTimeEq`. Keep `ControlClient` request timeout tight (2 s) so dead/stale `control.json` never stalls CLI or UI.
In `daemon.rs`, acquire `<data>/runner.lock` with `File::try_lock()` (mapping `TryLockError::WouldBlock` to `DaemonError::AlreadyRunning`), start `ControlServer`, write `<data>/control.json` via `write_private_atomic`, run `LinkWorker`, and remove `<data>/control.json` in a drop/shutdown guard. Expose `pub mod control; pub mod daemon;` in `src-byoc/runner/src/lib.rs`.

- [ ] **Step 4: Run tests and clippy**

Run: `cargo test --locked --manifest-path src-byoc/Cargo.toml -p factory-runner control daemon && cargo clippy --locked --manifest-path src-byoc/Cargo.toml --workspace --all-targets -- -D warnings`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src-byoc/runner/src/control.rs src-byoc/runner/src/control/tests.rs src-byoc/runner/src/daemon.rs src-byoc/runner/src/daemon/tests.rs src-byoc/runner/src/lib.rs
git commit -m "feat(byoc): add single-instance daemon and authenticated local control channel"
```

---

### Task 6: Per-user OS background service manager (`service`)

**Files:**
- Create: `src-byoc/runner/src/service.rs`
- Create: `src-byoc/runner/src/service/windows.rs`
- Create: `src-byoc/runner/src/service/macos.rs`
- Create: `src-byoc/runner/src/service/linux.rs`
- Create: `src-byoc/runner/src/service/tests.rs`
- Modify: `src-byoc/runner/src/lib.rs`

**Interfaces:**
- Consumes: `atomic::write_atomic`, `directories::BaseDirs`
- Produces (`service.rs`):
  - `#[derive(Debug, Clone, PartialEq, Eq, Serialize)] #[serde(rename_all = "camelCase")] pub struct ServiceStatus { pub supported: bool, pub installed: bool, pub running: bool, pub binary_path: Option<PathBuf>, pub detail: String, pub warnings: Vec<String> }`
  - `#[derive(Debug, Clone, PartialEq, Eq, Serialize)] #[serde(rename_all = "camelCase")] pub struct InstallResult { pub status: ServiceStatus, pub warnings: Vec<String> }`
  - `pub trait CommandRunner: Send + Sync { fn run(&self, program: &str, args: &[&str]) -> io::Result<CommandOutput>; }`
  - `pub struct ServiceController` with:
    - `pub fn system() -> Self`
    - `pub fn install(&self, in_place: bool) -> Result<InstallResult, ServiceError>`
    - `pub fn uninstall(&self) -> Result<ServiceStatus, ServiceError>`
    - `pub fn start(&self) -> Result<ServiceStatus, ServiceError>`
    - `pub fn stop(&self) -> Result<ServiceStatus, ServiceError>`
    - `pub fn restart(&self) -> Result<ServiceStatus, ServiceError>`
    - `pub fn status(&self) -> Result<ServiceStatus, ServiceError>`
  - Platform unit/manifest renderers exposed as pure functions for cross-OS testing:
    - `windows::render_task_xml(launcher_path: &Path, user_id: &str) -> String`
    - `macos::render_launch_agent_plist(binary_path: &Path, log_dir: &Path) -> String`
    - `linux::render_systemd_unit(binary_path: &Path) -> String`

- [ ] **Step 1: Write failing tests in `src-byoc/runner/src/service/tests.rs`**

All tests run on every OS via pure renderers and a fake `CommandRunner`:
- `windows_task_xml_includes_logon_and_session_unlock_triggers_hidden_and_runnerw`: asserts XML escapes paths, contains `LogonTrigger`, `SessionStateChangeTrigger` (`SessionUnlock`), `<Hidden>true</Hidden>`, `<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>`, `<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>`, and `factory-runnerw.exe` with `<Arguments>run</Arguments>`.
- `macos_plist_includes_run_at_load_keep_alive_and_background_type`.
- `linux_systemd_unit_includes_exec_start_and_restart_on_failure`.
- `linux_install_checks_linger_attempts_enable_and_warns_when_polkit_denies`: fake `CommandRunner` returns `Linger=no`, then denies `loginctl enable-linger`; install succeeds with a warning naming `sudo loginctl enable-linger`.
- `linux_install_returns_actionable_error_when_systemd_user_absent`: fake `systemctl --user` fails with missing D-Bus/systemd; returns `Err(ServiceError::Unsupported(..))` mentioning `factory-runner run`.
- `copy_to_stable_path_skips_when_source_equals_destination` (Review Focus #4: canonical path equality check avoids self-overwrite/locking error).

- [ ] **Step 2: Run tests to verify failure**

Run: `cargo test --manifest-path src-byoc/Cargo.toml -p factory-runner service`
Expected: FAIL.

- [ ] **Step 3: Implement `service.rs` and `service/{windows,macos,linux}.rs`**

Implement per-user paths from the spec:
- Windows: `%LOCALAPPDATA%\factory-runner\bin\factory-runner.exe` + sibling `factory-runnerw.exe` (copies both when installing from another dir; Task Scheduler task `SoftwareFactoryRunner` invokes `factory-runnerw.exe run` if present, else `factory-runner.exe run`).
- macOS: `~/Library/Application Support/factory-runner/bin/factory-runner`, plist `~/Library/LaunchAgents/dev.arolariu.softwarefactory.runner.plist`, logs `~/Library/Logs/factory-runner/`.
- Linux: `~/.local/bin/factory-runner`, unit `~/.config/systemd/user/factory-runner.service`, `loginctl` linger check + single enable attempt + warning fallback.
Implement safe `stage_binary(source, dest)` that compares canonicalized paths first and skips copying when already installed at `dest`. Expose `pub mod service;` in `src-byoc/runner/src/lib.rs`.

- [ ] **Step 4: Run tests and clippy**

Run: `cargo test --locked --manifest-path src-byoc/Cargo.toml -p factory-runner service && cargo clippy --locked --manifest-path src-byoc/Cargo.toml --workspace --all-targets -- -D warnings`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src-byoc/runner/src/service.rs src-byoc/runner/src/service/ src-byoc/runner/src/lib.rs
git commit -m "feat(byoc): add per-user OS background service manager"
```

---

### Task 7: Embedded loopback web UI (`ui`)

**Files:**
- Create: `src-byoc/runner/src/ui.rs`
- Create: `src-byoc/runner/src/ui/assets/index.html`
- Create: `src-byoc/runner/src/ui/assets/app.css`
- Create: `src-byoc/runner/src/ui/assets/app.js`
- Create: `src-byoc/runner/src/ui/tests.rs`
- Modify: `src-byoc/runner/src/lib.rs`

**Interfaces:**
- Consumes: `settings::Settings`, `doctor::run`, `keystore::KeyStore`, `pairing::PairingRecord`, `link_client::{pair_with_gateway, unpair_runner}`, `control::ControlClient`, `service::ServiceController`, `subtle::ConstantTimeEq`, `hyper` / `hyper_util`
- Produces (`ui.rs`):
  - `pub struct UiOptions { pub port: u16, pub open_browser: bool }`
  - `pub struct RunningUi { pub addr: SocketAddr, pub auth_url: String, .. }` with `pub async fn wait(self) -> Result<(), UiError>` and `pub fn shutdown(&self)`
  - `pub async fn start_ui(data_dir: PathBuf, key_store: KeyStore, service: ServiceController, options: UiOptions) -> Result<RunningUi, UiError>`
  - `pub fn open_in_browser(url: &str) -> io::Result<()>` (`cmd /c start "" <url>` on Windows, `open <url>` on macOS, `xdg-open <url>` on Linux)

- [ ] **Step 1: Write failing security and API tests in `src-byoc/runner/src/ui/tests.rs`**

Start `start_ui` on `127.0.0.1:0` with `open_browser: false` and test over real loopback TCP:
- `rejects_foreign_host_header_with_403` (Review Focus #3: `Host: evil.example:1234` → `403`).
- `unauthenticated_api_returns_401_and_auth_token_is_single_use` (Review Focus #3: `GET /api/state` without cookie → `401`; first `GET /auth?token=<t>` → `303` to `/` with `Set-Cookie: sf_runner_ui=...; HttpOnly; SameSite=Strict; Path=/`; refreshing `GET /` with cookie → `200`; second `GET /auth?token=<t>` without cookie → `401`).
- `mutating_routes_require_matching_origin_and_csrf_token` (Review Focus #3: `PUT /api/settings` without `Origin`, with foreign `Origin: https://evil.example`, or with wrong `X-CSRF-Token` → `403`; with valid cookie + `Origin` + `X-CSRF-Token` → `200`).
- `responses_carry_strict_csp_and_security_headers` (`frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`).
- `settings_put_validates_and_rejects_bad_values_with_400` (Review Focus #2: `{"capacity": 0}` → `400` with field error, `settings.json` untouched; valid payload writes `settings.json` and reflects in `GET /api/state`).
- `api_state_and_pair_errors_never_expose_secrets` (Review Focus #5: canary secret in bad ticket and private key hex/base64 absent from `/api/state` and error JSON).
- `post_shutdown_stops_ui_server_cleanly`.
- `embedded_assets_contain_no_external_urls_or_inner_html` (static scan of `index.html`, `app.css`, `app.js` asserting zero `http://`/`https://` external resource refs and zero `.innerHTML` usage).

- [ ] **Step 2: Run tests to verify failure**

Run: `cargo test --manifest-path src-byoc/Cargo.toml -p factory-runner ui`
Expected: FAIL.

- [ ] **Step 3: Implement `ui.rs` and embedded assets (`index.html`, `app.css`, `app.js`)**

Implement `start_ui` with:
- Exact route table:
  - `GET /auth?token=<hex>` (single-use `AtomicBool` / `Option` burn, constant-time compare, `Set-Cookie`, `303` to `/`)
  - `GET /`, `GET /app.css`, `GET /app.js` (served from `include_str!`; `/` requires valid cookie or renders a minimal "Restart `factory-runner ui` for a fresh link" notice with `401`)
  - `GET /api/state` (returns `csrfToken`, `version`, `publicKeyId`, `keyBackend`, `pairing`, `daemon`, `service`, `settings`, `settingsPath`, `dataDir`)
  - `POST /api/doctor` (`{ "build": bool }` → `doctor::run(build)`)
  - `PUT /api/settings` (`SettingsPatch` → validate + save + `ControlClient::notify_reload`)
  - `POST /api/settings/reset` (`Settings::reset` + `ControlClient::notify_reload`)
  - `POST /api/pair` (`{ "ticket", "name"? }` → `pair_with_gateway` + `ControlClient::notify_reload`)
  - `POST /api/unpair` (`unpair_runner` + `ControlClient::notify_unpair`)
  - `POST /api/service` (`{ "action": "install"|"uninstall"|"start"|"stop"|"restart" }`)
  - `POST /api/shutdown` (triggers UI server shutdown signal)
- Style `app.css` strictly with `DESIGN.md` tokens (`#f7f8fd` canvas, `#ffffff` surface, `#413a9d` primary action, `#242949` ink, `#535b76` muted ink, `#d4d7e8` divider, `#bc2634` danger, `#fff0d7`/`#81410e` amber banner, 4px radius, system font stack).
- Build `app.js` using pure DOM creation (`createElement`, `textContent`, never `innerHTML`) for the four cards sketched in the spec (Connection, Background Service, Host Readiness / Doctor with Re-check & Build image, Settings with inline errors & Reset defaults), polling `/api/state` every 4 s while `document.visibilityState === "visible"`.
Expose `pub mod ui;` in `src-byoc/runner/src/lib.rs`.

- [ ] **Step 4: Run tests and clippy**

Run: `cargo test --locked --manifest-path src-byoc/Cargo.toml -p factory-runner ui && cargo clippy --locked --manifest-path src-byoc/Cargo.toml --workspace --all-targets -- -D warnings`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src-byoc/runner/src/ui.rs src-byoc/runner/src/ui/ src-byoc/runner/src/lib.rs
git commit -m "feat(byoc): add hardened embedded loopback web UI"
```

---

### Task 8: Unified CLI entry point (`main.rs`) and Windows silent launcher (`factory-runnerw`)

**Files:**
- Modify: `src-byoc/runner/Cargo.toml` (declare `[[bin]] name = "factory-runnerw"` with `path = "src/bin/factory-runnerw.rs"`)
- Create: `src-byoc/runner/src/cli.rs`
- Create: `src-byoc/runner/src/cli/tests.rs`
- Modify: `src-byoc/runner/src/main.rs`
- Create: `src-byoc/runner/src/bin/factory-runnerw.rs`
- Modify: `src-byoc/runner/src/lib.rs`

**Interfaces:**
- Consumes: `doctor`, `settings`, `keystore`, `pairing`, `link_client`, `control`, `daemon`, `service`, `ui`, `paths`
- Produces (`cli.rs`):
  - `#[derive(Parser)] pub struct Cli { #[command(subcommand)] pub command: Option<Command> }`
  - `Command`: `Doctor { build, json }`, `Config { action: ConfigAction }`, `Pair { ticket, name, json }`, `Unpair { json }`, `Status { json }`, `Run`, `Service { action: ServiceAction }`, `Ui { port, no_open }`
  - `pub fn should_auto_open_ui(is_terminal_stdout: bool, has_desktop_env: bool) -> bool`
  - `pub fn resolve_sibling_runner(current_exe: &Path) -> PathBuf` (for `factory-runnerw`)

- [ ] **Step 1: Write failing tests in `src-byoc/runner/src/cli/tests.rs`**

- `parses_all_subcommands_and_flags` (`doctor --build --json`, `config show --json`, `config set --capacity 4 --cpus-per-session 2.5 --memory-gib-per-session 4 --mount-paths native`, `config set --capacity auto`, `config reset`, `pair <ticket> --name box`, `unpair --json`, `status --json`, `run`, `service install --in-place`, `service uninstall`, `service start|stop|restart|status --json`, `ui --port 8765 --no-open`, and bare no-args).
- `no_args_opens_ui_only_on_interactive_desktop` (`(true, true) -> true`; `(false, true) -> false`; `(true, false) -> false`).
- `resolve_sibling_runner_maps_runnerw_to_runner_exe`.

- [ ] **Step 2: Run tests to verify failure**

Run: `cargo test --manifest-path src-byoc/Cargo.toml -p factory-runner cli`
Expected: FAIL.

- [ ] **Step 3: Implement `cli.rs`, wire `main.rs`, and create `src/bin/factory-runnerw.rs`**

- Wire every subcommand in `main.rs` using one shared `tokio::runtime::Runtime`, calling `ControlClient::notify_reload` / `notify_unpair` after mutating CLI commands (`config set/reset`, `pair`, `unpair`), and handling Ctrl+C / `SIGTERM` cleanly in `run` and `ui`.
- For bare `factory-runner` with no subcommand: on Windows/macOS treat desktop as present when stdout is a terminal (or on Windows when launched with no console / attached console via Explorer); on Linux check `DISPLAY` or `WAYLAND_DISPLAY` and `stdout.is_terminal()`. When headless or piped, print concise CLI help to stderr and return `ExitCode::from(2)`.
- Implement `src-byoc/runner/src/bin/factory-runnerw.rs` with `#![cfg_attr(windows, windows_subsystem = "windows")]`: resolves sibling `factory-runner.exe` (or `factory-runner` on non-Windows so `--all-targets` compiles cleanly everywhere), passes forwarded args (defaulting to `["ui"]` when invoked with no arguments), sets `CommandExt::creation_flags(0x0800_0000)` (`CREATE_NO_WINDOW`) on Windows, and exits with the child's exit code.

- [ ] **Step 4: Run full workspace test suite, fmt, and clippy**

Run: `bash scripts/test-byoc.sh`
Expected: PASS (`cargo fmt --check`, `cargo clippy --locked --all-targets -D warnings`, `cargo test --locked --workspace`).

- [ ] **Step 5: Commit**

```bash
git add src-byoc/runner/
git commit -m "feat(byoc): wire unified runner CLI and Windows silent launcher"
```

---

### Task 9: Cross-platform packaging script, GitHub Actions CI/release workflow, and ADR/diagram updates

**Files:**
- Create: `scripts/package-byoc-runner.sh`
- Create: `.github/workflows/byoc-runner-ci.yml`
- Create: `docs/adr/0027-byoc-runner-embedded-ui-and-per-user-service.md`
- Modify: `docs/adr/README.md`
- Modify: `docs/architecture/diagrams/c3b-runner-components.md`

**Interfaces:**
- Consumes: `factory-runner` and (on Windows) `factory-runnerw` binaries from `src-byoc/Cargo.toml`
- Produces:
  - `bash scripts/package-byoc-runner.sh [target] [output-dir]` → `<output-dir>/factory-runner-<ver>-<target>.{zip|tar.gz}` + `.sha256`
  - `.github/workflows/byoc-runner-ci.yml` (jobs: `test`, `package`, `release` on `runner-v*` tags)
  - Proposed ADR 0027 amending ADR 0007, registered in `docs/adr/README.md`, and updated `c3b-runner-components.md` diagram showing the embedded local UI, local control channel, and OS service manager.

- [ ] **Step 1: Write `scripts/package-byoc-runner.sh`**

Follow `scripts/package-desktop-sidecar.sh` conventions (`#!/usr/bin/env bash`, `set -euo pipefail`, `export LC_ALL=C`):
- Detects native target (`x86_64-unknown-linux-gnu`, `x86_64-pc-windows-msvc`, `aarch64-apple-darwin`) when omitted; validates host OS/arch matches requested target.
- Reads `version` from `src-byoc/runner/Cargo.toml`.
- Runs `cargo build --release --locked --manifest-path src-byoc/Cargo.toml --target "$target" --bin factory-runner` (plus `--bin factory-runnerw` when target is `x86_64-pc-windows-msvc`).
- Stages binary(ies) and a concise `README.txt` (desktop UI quick start, headless server CLI + `systemd`/supervisor notes, unsigned build notice) into a scratch dir.
- Archives to `.zip` (Windows, via `zip` or `python3 -m zipfile` / `powershell Compress-Archive` fallback — use `node` or `tar`/`zip` available on GitHub runners; on `windows-2025` bash, `7z` or `python -m zipfile` or PowerShell via `pwsh`/`powershell.exe` is always present, prefer `python3`/`7z` or `tar -a -cf` which is built into Windows 11/Server 2025 `bsdtar`!).
- Writes `<archive>.sha256` in standard `<hex>  <filename>` format.

- [ ] **Step 2: Write `.github/workflows/byoc-runner-ci.yml`**

Mirror `.github/workflows/desktop-ci.yml` pinned action SHAs and Rust `1.95.0`:
- `test` matrix on `ubuntu-22.04`, `windows-2025`, `macos-15`: `cargo fmt --check`, `cargo clippy --locked --workspace --all-targets -- -D warnings`, `cargo test --locked --workspace`.
- `package` matrix on the same 3 runners (`needs: test`):
  - Runs `bash scripts/package-byoc-runner.sh "${{ matrix.target }}" "$RUNNER_TEMP/byoc-package"`.
  - Extracts archive to a clean temp dir with `FACTORY_RUNNER_HOME="$RUNNER_TEMP/smoke-home"` and runs smoke assertions:
    1. `factory-runner --version` matches `Cargo.toml` version (and on Windows verifies `factory-runnerw.exe` exists in the archive).
    2. `factory-runner config set --capacity 2`, `config show --json`, `config reset`.
    3. `factory-runner doctor --json` outputs valid JSON with expected check names (`data`, `settings`, `engine`, `limits`, `git`, `resources`, `image`, `network`).
    4. Starts `factory-runner ui --no-open`, parses printed auth URL, verifies `curl` with `-H "Host: evil.example:1"` returns `403`, exchanges `/auth?token=...` to capture cookie, verifies `GET /api/state` returns `200` JSON without secrets, and stops the UI cleanly.
    5. On Linux, checks `ldd factory-runner` does NOT match `libgtk|libwebkit|libX11|libwayland|libayatana`.
  - Uploads archive + `.sha256` artifact.
- `release` job (`if: startsWith(github.ref, 'refs/tags/runner-v')`, `needs: package`, `permissions: { contents: write }`):
  - Checks tag version equals `src-byoc/runner/Cargo.toml` version.
  - Downloads all 3 artifacts, concatenates `SHA256SUMS.txt`, and publishes a draft release via `gh release create --draft` noting unsigned Windows/macOS builds.

- [ ] **Step 3: Add ADR 0027 and update `docs/adr/README.md` and `docs/architecture/diagrams/c3b-runner-components.md`**

Write `docs/adr/0027-byoc-runner-embedded-ui-and-per-user-service.md` following `docs/adr/template.md` (`status: proposed`, `amends: ["0007"]`), documenting the single binary + `factory-runnerw.exe` companion, embedded `127.0.0.1` web UI with security boundaries, per-user OS service, and unsigned macOS `0600` key-file rule. Add the row to `docs/adr/README.md` and add the `Embedded local UI`, `Local control channel`, and `OS service manager` components to `docs/architecture/diagrams/c3b-runner-components.md`.

- [ ] **Step 4: Run local packaging and smoke test on this host**

Run: `bash scripts/test-byoc.sh && bash scripts/package-byoc-runner.sh`
Expected: PASS; produces `src-byoc/target/release-package/factory-runner-0.1.0-x86_64-pc-windows-msvc.zip` (containing `factory-runner.exe`, `factory-runnerw.exe`, `README.txt`) and `.sha256`, and running extracted `factory-runner.exe --version`, `config`, `doctor --json`, and `ui --no-open` loopback smoke checks all pass.

- [ ] **Step 5: Commit**

```bash
git add scripts/package-byoc-runner.sh .github/workflows/byoc-runner-ci.yml docs/adr/0027-byoc-runner-embedded-ui-and-per-user-service.md docs/adr/README.md docs/architecture/diagrams/c3b-runner-components.md
git commit -m "ci(byoc): add cross-platform runner packaging, CI workflow, and ADR 0027"
```
