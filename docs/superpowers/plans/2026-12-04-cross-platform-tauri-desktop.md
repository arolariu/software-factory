# Cross-platform Tauri Desktop Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Complete PR #36 so one Fastify/Svelte product ships as tested Linux x64 AppImage, Windows x64 MSI and Apple Silicon DMG artifacts with exact-byte native smoke evidence and installed-app E2E coverage.

**Architecture:** Keep the Node sidecar and Svelte/Fastify product unchanged at the trust boundary. Generalize the Rust supervisor and vault key behind platform adapters, stage one target-correct Node/production-dependency tree, and drive both production package smoke and a separately identified feature-gated WebdriverIO E2E package through native GitHub Actions runners.

**Tech Stack:** TypeScript 6.0.3, Node 24.22.3, npm 12.2.3, Rust 1.95, Tauri 2.12.6, better-sqlite3 13.2.0, WebdriverIO 10.2.0, Bash/GitHub Actions, WiX MSI, AppImage, DMG.

**Spec:** `docs/superpowers/specs/2026-12-04-cross-platform-tauri-desktop-design.md`

## Global Constraints

- Exact Node 24.22.3, npm 12.2.3, Rust 1.95.0, Tauri crate/CLI 2.12.6 and locked dependency graph.
- Build only native `x86_64-unknown-linux-gnu`, `x86_64-pc-windows-msvc` and `aarch64-apple-darwin` packages; no emulated release evidence.
- Linux output is one AppImage, Windows output is one per-user MSI, and Apple Silicon output is one DMG.
- Initial support floors: Ubuntu 22.04-compatible glibc 2.35 Linux, Windows 10 with WebView2 Evergreen and macOS 11.
- Keep all channel tokens, vault keys and setup proofs out of WebView state, URLs, command arguments, events and logs.
- Preserve the one-process Fastify backend, one Svelte build and separate encrypted vault required by ADRs 0002-0005.
- No plaintext key fallback, direct WebView loopback, general native command API, preview switch or production WebdriverIO plugin.
- 95% TypeScript/server/UI thresholds stay enforced; locked Rust tests and native package evidence are release gates.
- Release bytes are signed/notarized, smoke-tested and promoted without rebuilding.

## File Map

### Dependency and target contract

- Modify `package.json` and `package-lock.json`: valid Tauri and WebdriverIO pins plus desktop scripts.
- Modify `src-tauri/Cargo.toml`, `src-tauri/*/Cargo.toml` and `src-tauri/Cargo.lock`: exact compatible Tauri/platform/test dependencies.
- Create `scripts/desktop-targets.json`: target, Node archive/checksum, executable, SQLite prebuild, bundle and output extension.
- Create `src/server/management/desktop-targets.test.ts`: validates the checked-in target manifest and package identity.
- Create `src-tauri/app/tauri.linux.conf.json`, `tauri.windows.conf.json` and `tauri.macos.conf.json`: exact platform bundle targets.
- Modify `src-tauri/app/src/tests.rs`: validates common and platform Tauri configuration.

### Secure key and process lifecycle

- Modify `src-tauri/vault-key/src/lib.rs`: platform-neutral `VaultKey` and `load_or_initialize`.
- Create `src-tauri/vault-key/src/key-store.rs`: atomic secure-store contract and in-memory test store.
- Create `src-tauri/vault-key/src/windows.rs`: existing DPAPI implementation behind the contract.
- Create `src-tauri/vault-key/src/unix.rs`: Secret Service and Keychain-backed key storage.
- Modify `src-tauri/vault-key/src/tests.rs`: generic fail-closed and restart cases.
- Modify `src-tauri/supervisor/src/lib.rs`: public `Sidecar` API and platform-independent readiness/proof lifecycle.
- Create `src-tauri/supervisor/src/readiness.rs`: bounded ready/error frame parser.
- Create `src-tauri/supervisor/src/platform/mod.rs`, `windows.rs` and `unix.rs`: lock, executable layout, spawn and child-tree cleanup.
- Modify `src-tauri/supervisor/src/tests.rs`: generic plus native packaged-child tests.

### Tauri shell and security boundary

- Modify `src-tauri/app/src/main.rs`: one cross-platform Tauri entry point and startup-error dialog.
- Modify `src-tauri/app/src/adapter.rs`: platform-neutral startup binding and stop lifecycle.
- Create `src-tauri/app/src/external.rs`: external HTTPS URL validation.
- Modify `src-tauri/app/src/proxy.rs`: strict origin/proof/channel forwarding tests.
- Modify `src-tauri/app/src/tests.rs`: origin, external URL, config and E2E capability assertions.
- Create `src-tauri/app/tauri.e2e.conf.json`: test-only capability merge.
- Create `src-tauri/app/capabilities/desktop-e2e.json`: only the WebdriverIO permissions needed by E2E.
- Replace incomplete/invalid icons under `src-tauri/app/icons/` and add the checked-in source `icon.svg`.

### Packaging and validation

- Delete/replace `scripts/package-windows-sidecar.sh` with `scripts/package-desktop-sidecar.sh`.
- Delete/replace `scripts/check-windows-resources.sh` with `scripts/check-desktop-resources.sh`.
- Create `scripts/desktop-package-smoke.sh`, `scripts/desktop-smoke-linux.sh`, `scripts/desktop-smoke-windows.sh` and `scripts/desktop-smoke-macos.sh`.
- Remove or replace the NSIS-specific `scripts/windows-package-smoke.sh` and `scripts/windows-install-smoke.sh`.
- Create `tests/desktop/wdio.conf.ts` and `tests/desktop/specs/installed-app.e2e.ts`.
- Create `src/web/desktop-e2e.ts` and `vite.desktop-e2e.config.ts`: the E2E-only frontend plugin entry and build.
- Create `.github/workflows/desktop-ci.yml` and `.github/workflows/desktop-release.yml`.
- Create `scripts/check-desktop-workflows.sh` and `scripts/verify-desktop-release.sh`: fail-closed workflow and promotion contracts.
- Create `scripts/sign-windows-msi.sh`, `scripts/notarize-macos-dmg.sh` and `scripts/sign-linux-manifest.sh`: target-specific release operations.
- Modify `README.md`, `docs/plans/issue-35/adr.md`, `docs/plans/issue-35/plan.md`, `docs/architecture/README.md`, `docs/adr/README.md` and the affected Mermaid diagram.

## Review Focus

1. Existing vault with an unavailable key must fail without replacement or mutation; cover in `vault-key/src/tests.rs` and each native smoke script.
2. A forced or failed Tauri launch must not leave a Node listener, process or instance lock; cover in supervisor integration tests and all three package smoke scripts.
3. A package rebuilt for the wrong OS/architecture or with a wrong Node/SQLite prebuild must fail before launch; cover in target-manifest and resource-tree tests.
4. An ordinary browser or forged WebView request must not receive the proxy proof or channel; cover in proxy Rust tests and production package smoke.
5. A release job must not upload bytes different from the signed/notarized package that passed smoke; cover in release-manifest verification and workflow dry-run tests.

---

## Task 1: Repair exact dependencies and define the target contract

**Files:**
- Create: `scripts/desktop-targets.json`
- Create: `src/server/management/desktop-targets.test.ts`
- Create: `src-tauri/app/tauri.linux.conf.json`
- Create: `src-tauri/app/tauri.windows.conf.json`
- Create: `src-tauri/app/tauri.macos.conf.json`
- Modify: `package.json`
- Modify: `package-lock.json`
- Modify: `src-tauri/Cargo.toml`
- Modify: `src-tauri/app/Cargo.toml`
- Modify: `src-tauri/supervisor/Cargo.toml`
- Modify: `src-tauri/vault-key/Cargo.toml`
- Modify: `src-tauri/Cargo.lock`
- Modify: `src-tauri/app/src/tests.rs`
- Test: `src/server/management/desktop-targets.test.ts`, Rust app tests

**Interfaces:**
- Consumes: the pinned Node 24.22.3 archives listed by the official `SHASUMS256.txt`.
- Produces: one validated target row for each supported target, and installable locked npm/Cargo graphs.

The manifest rows are:

| target | archive | SHA-256 | Node executable | SQLite prebuild | Copilot package | bundle |
| --- | --- | --- | --- | --- | --- | --- |
| `x86_64-unknown-linux-gnu` | `node-v24.22.3-linux-x64.tar.xz` | `4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb` | `bin/node` | `linux-x64.node` | `@github/copilot-sdk-linux-x64` | `appimage` |
| `x86_64-pc-windows-msvc` | `node-v24.22.3-win-x64.zip` | `e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f` | `node.exe` | `win32-x64.node` | `@github/copilot-sdk-win32-x64` | `msi` |
| `aarch64-apple-darwin` | `node-v24.22.3-darwin-arm64.tar.gz` | `ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd` | `bin/node` | `darwin-arm64.node` | `@github/copilot-sdk-darwin-arm64` | `dmg` |

- [ ] **Step 1: Write the failing target-manifest test**

  Add `desktop-targets.test.ts` with a test named `pins_one_exact_runtime_and_bundle_per_supported_target` that reads `scripts/desktop-targets.json` and asserts the complete table above, rejects unknown targets and rejects duplicate targets, bundle names or Node archives.

- [ ] **Step 2: Add failing Tauri configuration tests**

  Extend `src-tauri/app/src/tests.rs` with tests named `declares_exact_cross_platform_bundle_targets` and `keeps_e2e_capability_out_of_production`. Assert `tauri.conf.json` has no pre-created windows, and each platform config declares only its expected `bundle.targets`.

- [ ] **Step 3: Run the tests to verify they fail**

  Run `npm exec -- vitest run src/server/management/desktop-targets.test.ts` and `cargo test --locked --manifest-path src-tauri/Cargo.toml`.

  Expected: FAIL because `scripts/desktop-targets.json` and the platform configs do not exist.

- [ ] **Step 4: Add the manifest and compatible exact pins**

  Create the manifest with exactly the three table rows and add the matching platform Tauri config files with only their bundle target. Pin `@tauri-apps/cli` `2.12.6`, `@wdio/cli`, `@wdio/local-runner`, `@wdio/mocha-framework`, `@wdio/spec-reporter` `10.2.0`, `@wdio/tauri-service` and `@wdio/tauri-plugin` `1.5.1`.

  Pin workspace Rust dependencies to `tauri` `2.12.6`, `tauri-build` `2.7.5`, `tauri-plugin-opener` `2.5.5`, `tauri-plugin-dialog` `2.8.0`, `tauri-plugin-wdio` and `tauri-plugin-wdio-webdriver` `1.5.1`, `keyring` `4.2.0`, `libc` `0.2.183` and `sha2` `0.11.3`. Regenerate both lockfiles with the pinned Node/npm/Rust tools.

- [ ] **Step 5: Add exact desktop scripts**

  Add:

  - `desktop:package`: `bash scripts/package-desktop-sidecar.sh`
  - `desktop:smoke`: `bash scripts/desktop-package-smoke.sh`
  - `desktop:e2e`: `wdio run tests/desktop/wdio.conf.ts`

- [ ] **Step 6: Verify dependency and target tests**

  Run `npm ci`, `npm exec -- vitest run src/server/management/desktop-targets.test.ts`, and `cargo test --locked --manifest-path src-tauri/Cargo.toml`.

  Expected: install completes and both focused suites pass.

- [ ] **Step 7: Commit**

  Run:

  ```text
  git add package.json package-lock.json scripts/desktop-targets.json src/server/management/desktop-targets.test.ts src-tauri
  git commit -m "build: pin cross-platform Tauri dependencies"
  ```

  Include the required `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>` trailer.

## Task 2: Generalize the secure vault-key owner

**Files:**
- Create: `src-tauri/vault-key/src/key-store.rs`
- Create: `src-tauri/vault-key/src/windows.rs`
- Create: `src-tauri/vault-key/src/unix.rs`
- Modify: `src-tauri/vault-key/src/lib.rs`
- Modify: `src-tauri/vault-key/src/tests.rs`
- Modify: `src-tauri/vault-key/Cargo.toml`
- Test: `src-tauri/vault-key/src/tests.rs`

**Interfaces:**
- Consumes: an application-owned canonical data directory and the existing `credentials.sqlite` existence state.
- Produces: `pub type VaultKey = Zeroizing<[u8; 32]>` and `pub fn load_or_initialize(data_dir: &Path) -> io::Result<VaultKey>`.
- Internal store contract: `fn load(&self, identity: &KeyIdentity) -> io::Result<Option<VaultKey>>` and `fn create_if_absent(&self, identity: &KeyIdentity, key: &VaultKey) -> io::Result<VaultKey>`.

- [ ] **Step 1: Write generic failing key-store tests**

  Add tests named `creates_and_reopens_one_key`, `existing_vault_missing_key_fails_closed`, `invalid_key_length_fails_without_mutation` and `concurrent_initialization_returns_one_key` in `vault-key/src/tests.rs` using an in-memory `KeyStore`.

- [ ] **Step 2: Run the tests to verify they fail**

  Run `cargo test --locked --manifest-path src-tauri/vault-key/Cargo.toml`.

  Expected: FAIL because `KeyStore`, `KeyIdentity` and platform-neutral `load_or_initialize` do not exist.

- [ ] **Step 3: Move the DPAPI implementation**

  Move the current Windows behavior into `windows.rs` without changing its `desktop-vault.key.dpapi`, fail-closed or atomic-persist semantics. Implement the new `KeyStore` contract around it.

- [ ] **Step 4: Add Unix secure stores**

  In `unix.rs`, create a `keyring::Entry` keyed by the fixed service `dev.arolariu.softwarefactory.desktop-vault` and a SHA-256 identity derived from the canonical data-directory path. Enable only `zbus-secret-service-keyring-store` on Linux and `apple-native-keyring-store` on macOS. Do not add a file fallback.

- [ ] **Step 5: Implement the platform-neutral state machine**

  In `lib.rs`, check for `credentials.sqlite`, then hold the private data directory's persistent `desktop-vault-key.lock` across store load/create/publish. Create a 32-byte random key only for a genuinely new data set and publish once; this lock makes the `create_if_absent` guarantee inter-process rather than an assumption about the supervisor. Map unavailable secure stores to actionable `io::Error` values without including secret bytes or provider messages.

- [ ] **Step 6: Verify generic and platform behavior**

  Run `cargo test --locked --manifest-path src-tauri/vault-key/Cargo.toml`. On Windows, also run the existing DPAPI tests. Add one ignored native Unix keyring test that the Linux/macOS smoke environment runs with `--include-ignored` inside its isolated Secret Service/Keychain session.

  Expected: all generic and available platform tests pass; an existing vault is never changed when its key is absent.

- [ ] **Step 7: Commit**

  Commit `src-tauri/vault-key` with `feat: support desktop vault keys cross-platform` and the required trailer.

## Task 3: Generalize process supervision and readiness

**Files:**
- Create: `src-tauri/supervisor/src/readiness.rs`
- Create: `src-tauri/supervisor/src/platform/mod.rs`
- Create: `src-tauri/supervisor/src/platform/windows.rs`
- Create: `src-tauri/supervisor/src/platform/unix.rs`
- Create: `src-tauri/supervisor/src/guardian.rs`
- Create: `src-tauri/supervisor/src/bin/guardian.rs`
- Modify: `src-tauri/supervisor/src/lib.rs`
- Modify: `src-tauri/supervisor/src/tests.rs`
- Modify: `src-tauri/supervisor/Cargo.toml`
- Test: `src-tauri/supervisor/src/tests.rs`

**Interfaces:**
- Consumes: `load_or_initialize` from Task 2 plus a stage directory produced by the packaging task.
- Produces: the same public `Sidecar::start`, `port`, `channel_token` and `stop` methods for every desktop target.
- Internal platform contract: `RuntimePaths::resolve`, `InstanceLock::acquire`, `OwnedChild::spawn`, `OwnedChild::stop_tree` and `OwnedChild::force_stop_tree`.

- [ ] **Step 1: Write failing generic protocol and lock tests**

  Add tests named `reads_only_exact_allowlisted_readiness`, `rejects_oversized_readiness`, `locks_only_one_owner_for_a_data_directory` and `releases_lock_after_start_failure` in `supervisor/src/tests.rs`.

- [ ] **Step 2: Write failing Unix/Windows child-cleanup tests**

  Add ignored native tests named `packaged_sidecar_starts_and_stops`, `forced_supervisor_exit_kills_descendants` and `second_sidecar_cannot_claim_directory`. Replace `FACTORY_TEST_WINDOWS_STAGE` with `FACTORY_TEST_DESKTOP_STAGE`.

- [ ] **Step 3: Run the tests to verify they fail**

  Run `cargo test --locked --manifest-path src-tauri/supervisor/Cargo.toml`.

  Expected: non-ignored new tests fail to compile on Linux or macOS because the crate remains Windows-only.

- [ ] **Step 4: Extract readiness and runtime paths**

  Move `read_ready` to `readiness.rs`; bound it to 32 bytes plus the newline and retain sanitized `owner`, `vault`, `assets`, `locked` and `startup` messages. Resolve `node.exe`/`bin/node` and `dist/server/management/desktop-sidecar.js` through `RuntimePaths`.

- [ ] **Step 5: Implement platform child ownership**

  Keep the Windows Job Object in `platform/windows.rs`. In `platform/unix.rs`, create a dedicated process group with `CommandExt::process_group(0)`, hold the per-data-directory advisory lock, signal the owned group gracefully and use a negative process-group kill for forced cleanup. Spawn an exec'd `factory-desktop-guardian` instead of forking an in-process death watcher. The parent assigns the guardian to the Job/process group before writing the 64-byte frame; the guardian then spawns Node into that same group, relays the private frame/readiness pipe, and owns child cleanup if the native parent dies. One force-kill therefore reaches the guardian, Node and Node descendants atomically without a multithreaded `fork`. The guardian exits only after normal child cleanup. The supervisor observes exit without reaping (`waitid`/`WNOWAIT`), keeps the leader PID reserved through the force decision, and if the deadline expires sends one group `SIGKILL` while the leader is unreaped; only then may it reap and return. Never wait indefinitely on `Child::wait` before the bounded decision, and never signal after reaping when the PGID may have been reused.

- [ ] **Step 6: Rebuild the platform-neutral `Sidecar`**

  Keep the 64-byte inherited startup frame, ephemeral port and zeroized token. Stop on control-pipe close, normal stop and drop. Remove `githubClientId` from args if the packaged server can read the baked default, keeping the existing optional app id otherwise public and non-secret.

- [ ] **Step 7: Verify and commit**

  Run `cargo fmt --manifest-path src-tauri/Cargo.toml -- --check`, `cargo clippy --locked --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`, and `cargo test --locked --manifest-path src-tauri/supervisor/Cargo.toml`.

  Commit `src-tauri/supervisor` with `feat: supervise desktop sidecar cross-platform` and the required trailer.

## Task 4: Run one Tauri shell on every supported platform

**Files:**
- Create: `src-tauri/app/src/external.rs`
- Modify: `src-tauri/app/src/main.rs`
- Modify: `src-tauri/app/src/adapter.rs`
- Modify: `src-tauri/app/src/proxy.rs`
- Modify: `src-tauri/app/src/tests.rs`
- Modify: `src-tauri/app/Cargo.toml`
- Modify: `src-tauri/app/build.rs`
- Modify: `src-tauri/app/tauri.conf.json`
- Modify: `src-tauri/app/tauri.linux.conf.json`
- Modify: `src-tauri/app/tauri.windows.conf.json`
- Modify: `src-tauri/app/tauri.macos.conf.json`
- Create: `src-tauri/app/tauri.e2e.conf.json`
- Create: `src-tauri/app/capabilities/desktop-e2e.json`
- Test: `src-tauri/app/src/tests.rs`, `src-tauri/app/src/proxy.rs`

**Interfaces:**
- Consumes: Task 3's `Sidecar` on every desktop target.
- Produces: `pub fn should_open_externally(&Url) -> bool`, one `DesktopAdapter::start(...) -> io::Result<WindowBinding>`, and the same private proof origin/proxy behavior on all targets.

- [ ] **Step 1: Write failing cross-platform shell tests**

  Add tests named `external_https_urls_open_outside_webview`, `loopback_credentials_and_non_https_stay_blocked`, `requests_with_untrusted_proxy_origin_are_rejected`, and `production_capability_has_no_native_permissions`.

  Assert exact rejection for loopback, `file:`, `javascript:`, URLs with credentials, non-443 ports and present but malformed/mismatched origin headers. Browser top-level navigation may omit `Origin`, so every request still requires the exact proof cookie while the proxy synthesizes `https://factory.localhost` upstream.

- [ ] **Step 2: Run the tests to verify they fail**

  Run `cargo test --locked --manifest-path src-tauri/app/Cargo.toml`.

  Expected: FAIL on the current provider-device-only opener rule, Windows `cfg`s and NSIS-only config.

- [ ] **Step 3: Implement the external URL boundary**

  Move the opener decision into `external.rs`. Permit only absolute `https` URLs with no credentials, no loopback host, no IP-literal host and default port 443. Preserve target-blank intent; reject all custom, file and data schemes.

- [ ] **Step 4: Remove Windows-only shell gates**

  Build `tauri` and `tauri-plugin-opener` for all supported targets. Keep `windows-sys` only in the Windows target dependency section. Move startup-error presentation to `tauri-plugin-dialog` so Linux, Windows and macOS receive a native actionable dialog.

- [ ] **Step 5: Generalize lifecycle and navigation**

  Remove `#[cfg(windows)]` from `DesktopAdapter`, `run` and `main`. Keep the no-window-before-readiness behavior, one main window, same-origin navigation, new-window denial and feature-gated ready-file marker. Stop the session for exit, requested exit and main-window close.

- [ ] **Step 6: Define target and E2E configuration**

  Keep `tauri.conf.json` platform-neutral and add exactly `appimage`, `msi` and `dmg` to the matching platform config. Add `desktop-e2e` as an optional Cargo feature that registers `tauri-plugin-wdio` and `tauri-plugin-wdio-webdriver`; merge only `desktop-e2e.json` through `tauri.e2e.conf.json`. Production permissions remain `[]`.

- [ ] **Step 7: Verify shell and proxy behavior**

  Run `cargo test --locked --manifest-path src-tauri/app/Cargo.toml`, `cargo clippy --locked --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`, and `npm run check`.

  Expected: all URL/proxy/lifecycle/config tests pass and production capability inspection finds no WDIO permission.

- [ ] **Step 8: Commit**

  Commit with `feat: run Tauri desktop shell cross-platform` and the required trailer.

## Task 5: Stage and build deterministic AppImage, MSI and DMG packages

**Files:**
- Create: `scripts/package-desktop-sidecar.sh`
- Create: `scripts/check-desktop-resources.sh`
- Create: `scripts/desktop-resource-manifest.mjs`
- Create: `scripts/desktop-package-tests.sh`
- Modify: `scripts/build-artifacts.sh`
- Delete: `scripts/package-windows-sidecar.sh`
- Delete: `scripts/check-windows-resources.sh`
- Modify: `.containerignore`
- Modify: `src-tauri/app/tauri.*.conf.json`
- Modify: `src-tauri/app/icons/*`
- Create: `src-tauri/app/icons/icon.svg`
- Modify: `package.json`
- Test: `scripts/desktop-package-tests.sh`, package build and resource smoke

**Interfaces:**
- Consumes: the three-row target manifest from Task 1, the compiled product and Task 4's cross-platform Tauri app.
- Produces: `node_modules`, Node, `dist`, licenses and `runtime-manifest.json` under one allowlisted `src-tauri/target/desktop-resources`, then exactly one package for the selected target.
- Command: `bash scripts/package-desktop-sidecar.sh <target> <new-output-directory>`.

- [ ] **Step 1: Write failing resource staging tests**

  In `desktop-package-tests.sh`, create a synthetic runtime and assert rejection for a missing `dist/web/index.html`, wrong Node target, wrong SQLite prebuild, extra `.sqlite`, `.pfx`, `.p12`, `.env` or dev dependency, a changed recursive digest and an undeclared executable.

- [ ] **Step 2: Run the tests to verify they fail**

  Run `bash scripts/desktop-package-tests.sh`.

  Expected: FAIL because the target-aware checker does not exist.

- [ ] **Step 3: Implement target-aware runtime staging**

  Replace the Windows-only packager. Require clean tracked packaging inputs at `HEAD`; execute every helper, manifest and WiX generator from the archived `HEAD` copy rather than the dirty checkout. Validate the target row, download/extract the exact Node archive, verify its SHA-256, install the exact npm globally inside scratch, clear ambient build and run-metadata variables, build committed `HEAD`, install production dependencies natively, remove dev-only/proof outputs and collect package/Node licenses. Set a deterministic source epoch from the commit and normalize the inputs for every bundle format, not only MSI.

- [ ] **Step 4: Implement the allowlisted resource checker**

  Emit `resources.paths`, `resources.sha256` and `runtime-manifest.json`. Verify architecture and binary container/machine format through packaged Node output and direct PE/ELF/Mach-O inspection, exact `better-sqlite3` package version plus one target prebuild, exact Copilot SDK package/version, and the matching `factory-desktop-guardian` executable/version. Build an authoritative production package inventory from the locked dependency graph; reject every unowned `node_modules` tree and package-name/version mismatch. Refuse source maps, databases (including `.sqlite3`), environment variants, key/signing files, proofs/tests/fixtures, credentials, other `@github/copilot-sdk-*` packages and undeclared executables. Scan bytes in text and binary files for concrete credential formats, never skip a file merely because it contains NUL. Re-run the checker against the staged snapshot after both Tauri phases and bind the final hashes to that immutable snapshot.

- [ ] **Step 5: Build platform packages**

  Select only the matching Tauri platform config and bundle:

  - Linux: `--bundles appimage --target x86_64-unknown-linux-gnu`;
  - Windows: `--bundles msi --target x86_64-pc-windows-msvc`;
  - macOS: `--bundles dmg --target aarch64-apple-darwin`.

  Copy one package, `runtime-manifest.json`, a SHA-256 sidecar and a machine-readable build evidence file to the new output directory. Reserve the user-selected output path atomically before work begins; on failure remove only that empty owner-created reservation, and never move a completed build under a destination that appeared during the run.

- [ ] **Step 6: Generate complete bundle icons**

  Generate valid Windows ICO, Linux PNG sizes and macOS ICNS from one checked-in source. Add a test that decodes every configured icon and rejects tiny/invalid placeholder files.

- [ ] **Step 7: Verify packaging locally and commit**

  Run `bash scripts/desktop-package-tests.sh` and, on Windows x64, `bash scripts/package-desktop-sidecar.sh x86_64-pc-windows-msvc <temporary-output>`.

  Expected: resource tests pass and Windows produces exactly one MSI, no NSIS file, a valid digest and a package smoke-compatible runtime.

  Commit with `build: package Tauri desktop targets` and the required trailer.

## Task 6: Add native package smoke and installed-app E2E

**Files:**
- Create: `scripts/desktop-package-smoke.sh`
- Create: `scripts/desktop-smoke-linux.sh`
- Create: `scripts/desktop-smoke-windows.sh`
- Create: `scripts/desktop-smoke-macos.sh`
- Modify: `scripts/package-desktop-sidecar.sh`
- Modify: `scripts/desktop-resource-manifest.mjs`
- Modify: `scripts/desktop-package-tests.sh`
- Delete: `scripts/windows-package-smoke.sh`
- Delete: `scripts/windows-install-smoke.sh`
- Create: `tests/desktop/wdio.conf.ts`
- Create: `tests/desktop/specs/installed-app.e2e.ts`
- Create: `src/web/desktop-e2e.ts`
- Create: `vite.desktop-e2e.config.ts`
- Modify: `src/web/main.ts`
- Modify: `src-tauri/app/src/main.rs`
- Modify: `src-tauri/app/src/tests.rs`
- Modify: `package.json`
- Modify: `tsconfig.test.json`
- Test: all three native smoke scripts and the WebdriverIO suite

**Interfaces:**
- Consumes: one output from Task 5 and the optional immediately previous package.
- Produces: `desktop-smoke-<target>.json` with target, package SHA-256, prior SHA-256, launch/cleanup/persistence/upgrade cases and elapsed timestamps.
- Command: `bash scripts/desktop-package-smoke.sh <target> <package> [prior-package]`; `FACTORY_DESKTOP_APP=<installed-app> npm run desktop:e2e`.

- [ ] **Step 1: Write the carried package-scanner fixtures**

  Extend `desktop-package-tests.sh` with fixtures for `Header Authorization: Bearer abc`, `Authorization: Basic abc`, `{ token: "abc", type: "String" }`, an angle-wrapped URL with real query credentials, a parenthesized `??`/`||` fallback, a `README.md` containing `token=abc`, a quoted password with spaces and exact benign placeholders. Every real literal must fail; only exact placeholders may pass.

- [ ] **Step 2: Run the carried scanner tests to verify they fail**

  Run `bash scripts/desktop-package-tests.sh`.

  Expected: FAIL because the Task 5 breaker cases are still accepted or misclassified.

- [ ] **Step 3: Replace the remaining line/context heuristic**

  Make credential candidates independent of file suffix, enclosing object metadata/type labels and whole-line wording. Parse `Header`/`-H`/quoted Authorization values, strip URL angle delimiters, expand nested logical/default fallbacks and restore `secret_value` without treating generic `cache_key`/`label_key` as credentials. Apply only exact candidate-value placeholder recognition.

- [ ] **Step 4: Run the carried scanner tests to verify they pass**

  Run `bash scripts/desktop-package-tests.sh`.

  Expected: every carried real credential fixture fails the checker, while exact placeholders and dynamic runtime expressions pass.

- [ ] **Step 5: Write failing E2E selectors and journey**

  Add one installed-app spec with tests named `renders_the_packaged_Fastify_origin`, `reaches_health_through_the_native_proxy`, `keeps_the_channel_out_of_page_state`, `rejects_native_capability_access` and `exits_without_child_processes`.

  Add `data-factory-app-ready="true"` to the mounted portal root so the test waits on a production-safe, non-secret marker.

- [ ] **Step 6: Write failing native smoke contract expectations**

  Add tests inside each smoke script for clean install, first launch, ordinary-browser rejection, direct sidecar rejection, one child, second-instance rejection, normal close, forced exit, restart persistence, missing-key fail-closed, cleanup and optional upgrade.

- [ ] **Step 7: Run the focused checks to verify the harness fails**

  Run `npm run desktop:e2e` without `FACTORY_DESKTOP_APP`.

  Expected: configuration fails with `FACTORY_DESKTOP_APP must name an installed desktop executable`; no silent default path is accepted.

- [ ] **Step 8: Implement shared lifecycle observations**

  Each smoke script records the app, Node/guardian/child PID plus process creation identity, listening ports and package digest before testing. It continues cleanup from recorded identities even if the root exits, never targets a reused PID. It starts with a clean profile, reserves a contained E2E root, and deletes only its own validated temporary directories. It scans captured app/backend/package logs for 64-byte channel-like values and the actual decrypted/current key material. Evidence fields come from observations, never constants, and are validated against a shared JSON schema before the dispatcher accepts them.

- [ ] **Step 9: Implement platform installation and cleanup**

  - Linux executes and installs/relocates the AppImage under Xvfb and an isolated DBus/Secret Service session.
  - Windows uses `msiexec` for silent per-user install, stable Product/Upgrade codes and uninstall.
  - macOS mounts the DMG, copies the `.app` into a temporary Applications-like root and launches the arm64 executable with an isolated Keychain.
  - Every prior-package input must have matching target, production mode and provenance evidence. Windows uninstall verifies both files and per-user uninstall registration removal; all targets verify that a post-close relaunch can acquire the lock instead of hardcoding `activeLocks: 0`.

- [ ] **Step 10: Implement installed-app E2E**

  Extend `package-desktop-sidecar.sh` with an explicit `--e2e` mode and derive package IDs, names and evidence from the build mode so production and E2E installers can never collide. Build the separate package with `--features desktop-e2e` and `vite.desktop-e2e.config.ts`, which is the only build that imports `@wdio/tauri-plugin`. Use the embedded WebdriverIO provider on all targets. The page waits for `data-factory-app-ready`, calls `fetch('/healthz')` through the proxy and asserts a 200 response, inspects that no channel/key value is present in `window` or storage, and drives a safe shell route without mock provider credentials. Production smoke checks the rendered DOM marker through the native readiness marker, while production `dist/web` contains no WDIO plugin marker. Reject arbitrary WDIO profile paths outside a validated task-owned temporary root.

- [ ] **Step 11: Verify native evidence**

  In CI, run `desktop-package-smoke.sh` on production-signed/notarized bytes and `desktop:e2e` on the feature-gated package for each target. Locally on Windows, run the MSI variant end to end and inspect the JSON evidence.

  Expected: all required cases are present, production and E2E packages are labeled differently, and no child/listener survives the final case.

- [ ] **Step 12: Commit**

  Commit scripts and E2E with `test: verify packaged Tauri applications` and the required trailer.

## Task 7: Add native CI, protected promotion and desktop documentation

**Files:**
- Create: `.github/workflows/desktop-ci.yml`
- Create: `.github/workflows/desktop-release.yml`
- Create: `scripts/check-desktop-workflows.sh`
- Create: `scripts/verify-desktop-release.sh`
- Create: `scripts/sign-windows-msi.sh`
- Create: `scripts/notarize-macos-dmg.sh`
- Create: `scripts/sign-linux-manifest.sh`
- Modify: `README.md`
- Modify: `docs/plans/issue-35/adr.md`
- Modify: `docs/plans/issue-35/plan.md`
- Modify: `docs/architecture/README.md`
- Modify: `docs/architecture/diagrams/d1-deployment-and-runner-topologies.md`
- Modify: `docs/adr/README.md`
- Modify: `.containerignore`
- Test: workflow syntax/diff, native matrix on a pull request, local release-manifest verification

**Interfaces:**
- Consumes: package/smoke commands and evidence from Tasks 5-6.
- Produces: CI artifacts for every target and, on a release trigger, one draft GitHub Release containing exactly the three verified packages plus checksums/evidence.

- [ ] **Step 1: Write workflow contract tests**

  Add `scripts/check-desktop-workflows.sh` for the two workflow files. Assert:

  - `ubuntu-22.04`, `windows-2025` and arm64 `macos-15` are all required;
  - no fork pull-request job references `desktop-release` secrets;
  - production smoke precedes artifact upload;
  - the promotion job has no `package-desktop-sidecar.sh`, `npm run build` or `tauri build`;
  - the three expected extensions are required; and
  - a release without all three smoke files fails.

- [ ] **Step 2: Run the workflow contract check to verify it fails**

  Run `bash scripts/check-desktop-workflows.sh`.

  Expected: FAIL because neither workflow exists.

- [ ] **Step 3: Add the pull-request/main native workflow**

  `desktop-ci.yml` installs exact Node/npm/Rust per runner, runs `npm ci`, `npm run check`, server/UI coverage, Cargo format/Clippy/tests, `package-desktop-sidecar.sh`, production package smoke and feature-gated E2E. Fork jobs build and test unsigned packages only.

- [ ] **Step 4: Add the protected release workflow**

  `desktop-release.yml` runs on a desktop version tag or owner-approved dispatch. In the `desktop-release` environment, `sign-windows-msi.sh` signs the MSI, `notarize-macos-dmg.sh` signs/notarizes the DMG, and `sign-linux-manifest.sh` signs the AppImage checksum manifest. Each script fails before producing output when its protected identity is missing. Re-run package smoke after signing/notarization and upload evidence.

- [ ] **Step 5: Promote exact verified bytes**

  In a separate publish job, download the completed matrix artifacts, run `verify-desktop-release.sh` to compare each package SHA-256 and target to its smoke record, verify all target signatures/evidence, and use `gh release create/upload` for one draft release. Do not invoke a build command in this job.

- [ ] **Step 6: Update desktop documentation**

  Replace the issue-35 Windows-only statements with the approved target matrix. Record the three package commands, clean-profile smoke, E2E distinction, signing environment prerequisites, minimum OS floors, upgrade evidence and exact promotion rule. Update the architecture overview and Mermaid diagram in the same change.

- [ ] **Step 7: Verify the full branch**

  Run:

  ```text
  npm ci
  npm run check
  npm test
  npm run coverage
  npm run build
  cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
  cargo clippy --locked --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
  cargo test --locked --manifest-path src-tauri/Cargo.toml
  bash scripts/desktop-package-tests.sh
  ```

  Expected: all commands pass, Windows MSI package smoke/E2E passes locally, and GitHub Actions supplies passing native Linux/macOS evidence for their matching artifacts.

- [ ] **Step 8: Review and commit**

  Run a fresh whole-branch code review against latest `main`, fix all material findings, then commit workflow/docs with `ci: release verified Tauri desktop packages` and the required trailer.

## Plan Self-Review

- Spec coverage: runtime adapters (Tasks 2-4), package/resource staging (Task 5), smoke/E2E (Task 6), signing/promotion and all three native runners (Task 7), and documentation (Task 7) cover every approved goal and anti-goal.
- Interface consistency: `Sidecar` preserves its public API; `VaultKey` and `load_or_initialize` are introduced only once; target triples flow unchanged through manifest, Tauri CLI and workflows.
- Review focus: each named failure mode has a generic test plus a native/artifact check.
- Proportion: tasks define tests, commands and interfaces without prescribing routine function bodies.
