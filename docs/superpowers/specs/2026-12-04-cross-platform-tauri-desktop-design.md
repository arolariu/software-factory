# Cross-platform Tauri desktop design

## Status

- Date: 2026-12-04
- Status: proposed
- Amends: `docs/plans/issue-35/plan.md` and `docs/plans/issue-35/adr.md`
- Scope: complete the desktop work started by pull request #36 and replace its Windows-only release boundary with three native, testable targets.

## Review of pull request #36

Pull request #36 establishes the right delivery boundary: Tauri owns the native shell, while the existing Node/Fastify process remains the only backend and the existing Svelte build remains the only portal. The private channel, native proxy, supervisor and DPAPI vault-key foundations are worth retaining.

The branch is not complete enough to ship:

- its `@tauri-apps/cli` pin is `2.13.0`, which is not published, so `npm ci` cannot install the branch;
- the application, supervisor, vault key, resource staging and smoke tests are explicitly Windows-only;
- the package output is NSIS rather than the requested MSI;
- no GitHub Actions workflow builds, tests, signs or publishes an artifact;
- the existing smoke scripts establish useful behavior, but not release evidence on clean native runners;
- there is no packaged-product end-to-end suite;
- the release plan requires signing and promotion of exact verified bytes, but PR #36 implements neither; and
- the current proposed ADR still excludes Linux, macOS, MSI and release automation.

The original Windows design was internally coherent. The requested Linux x64, Windows x64 MSI and Apple Silicon support changes the operating-system boundary and the release contract, so it requires this design rather than a target-list edit.

## Intent

Ship one self-contained Software Factory desktop product for:

1. Linux x86-64 as an AppImage;
2. Windows x86-64 as a per-user MSI; and
3. Apple Silicon as a signed and notarized DMG.

Every package embeds the same pinned Node runtime, compiled Svelte/Fastify product, production dependencies and platform-correct native SQLite module. Tauri remains a thin native lifecycle and WebView shell. Platform code owns only what the operating system must own: secure key storage, process-tree ownership, single-instance coordination, resource paths and installer integration.

## Why

The product is already one Svelte/Fastify application with a tested desktop-sidecar contract. Rewriting it in Rust would duplicate the server, schema, authorization and run-engine contracts. Loading the static Svelte files directly into Tauri would split the backend between Rust and Node. A remote desktop browser would no longer be a self-contained Factory.

The smallest safe completion is therefore a platform-neutral desktop contract with narrow native implementations.

## Goals

- Keep one `dist` and one Fastify sidecar for hosted and desktop deployments.
- Preserve the private startup frame: Rust owns the channel token and vault key; TypeScript receives them over inherited private pipes.
- Keep the Tauri WebView off the direct loopback origin; only the native proxy may attach the channel.
- Build exactly one supported release artifact per architecture/platform: AppImage, MSI and DMG.
- Exercise each final installer/package on the matching native GitHub-hosted runner.
- Verify clean launch, packaged UI, Fastify API, migrations, native SQLite, process ownership, duplicate launch, normal close, forced exit, persistence and upgrade.
- Make Windows per-user MSI and Linux AppImage installation require no elevation.
- Build, sign/notarize, smoke-test and publish the exact same bytes, in that order.
- Preserve the 95% TypeScript and Svelte coverage gates and add equivalent focused Rust coverage for new generic contracts.
- Fail closed when a platform's secure key store or private supervisor contract is unavailable.

## Non-goals

- Rewriting Fastify, Svelte, SQLite, identity, repository synchronization or runs in Rust.
- Shipping Linux ARM64, Windows ARM64, Intel macOS, mobile, Microsoft Store or a hosted-instance wrapper.
- Adding auto-update.
- Supporting every Linux distribution package format.
- Exposing shell, filesystem, process, database or generic HTTP commands to Svelte.
- Implementing provider sign-in inside the WebView.
- Producing a second product backend or a desktop-only API contract.

## Anti-goals

Do not accept any of these as a passing implementation:

- plaintext fallback when DPAPI, Keychain or Secret Service is unavailable;
- a second instance reusing the same data directory;
- a direct WebView URL containing a port, token, key or setup proof;
- test-only backdoors compiled into the published package;
- smoke tests that only inspect the staging directory or a cross-compiled binary;
- a release job that rebuilds after the smoke-tested artifact was produced;
- a Linux or macOS smoke job running x64 emulation while claiming native architecture coverage;
- a workflow that merely uploads a build without launching, installing and verifying it; or
- a documentation-only CI step substituting for a native package test.

## Constraints

The implementation must comply with:

- ADR 0002: one Svelte static application on the Factory origin;
- ADR 0003: one Node/Fastify modular-monolith backend;
- ADR 0004: embedded SQLite plus a separate encrypted vault;
- ADR 0005: one private desktop origin and one native-sidecar boundary;
- ADR 0011: no feature flags or disabled capabilities substituting for unfinished behavior;
- ADR 0023: untrusted text remains fenced and the channel remains outside diagnostics;
- ADR 0024: exact versions for Node, npm, Tauri, Rust and native protocol agreements; and
- the repository's 95% server/UI test and coverage requirements.

The current official target formats and runners are:

| Platform | Rust target | Package | Native GitHub runner |
| --- | --- | --- | --- |
| Linux x64 | `x86_64-unknown-linux-gnu` | AppImage | `ubuntu-22.04` |
| Windows x64 | `x86_64-pc-windows-msvc` | per-user MSI | `windows-2025` |
| Apple Silicon | `aarch64-apple-darwin` | signed/notarized DMG | `macos-15` |

`macos-15` is currently an M1/arm64 runner. The initial compatibility floor is Ubuntu 22.04-compatible Linux with glibc 2.35, Windows 10 with WebView2 Evergreen and macOS 11 on Apple Silicon. CI may run newer smoke runners after the lower-target package is built, but it must not replace evidence for the matching architecture.

Tauri supports platform-specific JSON configuration and the `appimage`, `msi` and `dmg` bundle targets. MSI can install for the current user without administrator access. Tauri's supported WebdriverIO service runs an embedded WebDriver provider, including on macOS; that provider will be feature-gated and excluded from release binaries.

## Approaches considered

### 1. Generalize the thin shell and keep Node

Keep the Tauri shell, proxy and inherited-pipe sidecar contract. Generalize the supervisor, vault key and resource path behind OS adapters. Package the existing Node/Fastify/Svelte build with a platform-correct Node runtime and SQLite binary.

This preserves the product and most of PR #36. It makes the platform-specific trust boundary explicit and allows one test strategy with native implementation evidence.

**Selected.**

### 2. Replace the Node/Fastify backend with Rust commands

Compile the Svelte portal into Tauri assets and implement routes, SQLite, identity and run orchestration in Rust commands.

Rejected. It creates a second backend, duplicates security-sensitive product behavior and contradicts ADRs 0002-0005.

### 3. Put the hosted application or direct loopback Fastify server in a WebView

Point a WebView at a hosted URL, or let it call the known loopback port directly.

Rejected. Hosted mode is not self-contained, and direct loopback access either exposes the channel to WebView JavaScript or weakens desktop trust.

### 4. Replace the supervisor and key crates with generic Tauri plugins

Use generic sidecar and secure-storage plugins and remove the existing Rust crates.

Rejected. That would discard tested Windows Job Object, DPAPI and inherited-pipe behavior in exchange for broader plugin permissions and OS-dependent plugin behavior. The reusable pieces remain platform adapters; they are not duplicated.

## Architecture

The production process graph remains:

```mermaid
flowchart LR
    O[Owner] --> W[Tauri WebView]
    W -->|same private origin| P[Native proxy]
    P -->|attach private channel proof| N[Bundled Node Fastify sidecar]
    A[Tauri application] --> L[Desktop lifecycle contract]
    L --> R[Platform process adapter]
    L --> K[Platform key-store adapter]
    R -->|private startup and control pipes| N
    K -->|vault key| N
    N --> S[Svelte portal]
    N --> D[(SQLite and encrypted vault)]
    W -. provider approval .-> B[System browser]
```

The WebView never receives the channel token, vault key or setup proof through JavaScript, a URL, a command, an event, browser storage or a diagnostic. The native proxy keeps them on the Rust side. Fastify continues to validate host, origin, channel and session state.

### Platform abstraction

Introduce one platform-neutral lifecycle contract used by the Tauri application. It owns:

- application and per-user data paths;
- one-instance acquisition and release;
- key-store load/create semantics;
- Node executable and resource resolution;
- sidecar startup and readiness;
- graceful stop and forced child-tree cleanup;
- startup diagnostics safe for the WebView; and
- normal, error and force-exit cleanup.

The contract delegates to narrow adapters:

| Concern | Windows | Linux | macOS |
| --- | --- | --- | --- |
| Key storage | Retain DPAPI vault-key implementation | Secret Service/keyring, fail closed if unavailable | Keychain, fail closed if unavailable |
| Child ownership | Retain Job Object | Dedicated Unix process group and group termination | Dedicated Unix process group and group termination |
| Single instance | Retain Windows handle/lock | Per-data-directory advisory file lock | Per-data-directory advisory file lock |
| Node binary | `node.exe` | `bin/node` | `bin/node` inside resources |
| External URLs | System browser through narrowly allowed opener | Same | Same |
| Forced shutdown | Job Object kill on parent death | process-group cleanup and stale-lock recovery | process-group cleanup and stale-lock recovery |

No cross-platform adapter may simulate another platform. Each native job is evidence for its own implementation.

### Secure key lifecycle

The existing 64-byte startup frame contract remains exact and private. Platform key adapters return the same fixed-size key to the supervisor:

- a missing key for a new data set may be created once;
- an existing vault with a missing/unreadable key fails closed;
- an invalid-length or invalid key is never replaced;
- upgrades preserve stable application identifiers and account names;
- zeroization is retained where the existing API permits it; and
- no key material is written to a log, event, manifest, command line or file controlled by the WebView.

Linux and macOS require their native secure stores. A permission-only file is not an acceptable substitute.

### Startup and navigation

1. The Tauri process acquires the per-data-directory instance lock.
2. It resolves the package-owned Node and product resources.
3. It obtains the platform-protected vault key.
4. It starts the sidecar with inherited private pipes and no secret arguments.
5. It waits for one bounded, valid readiness frame.
6. It starts the native proxy on an ephemeral loopback port.
7. It creates the one Tauri window and navigates only through the native proxy.
8. Close, fatal startup errors and signal/exit paths stop the sidecar and release the lock.

Off-origin navigation and arbitrary protocols are rejected. Product links with an explicit `_blank`/external intent continue in the system browser, not in the WebView. This includes GitHub, Copilot and Azure DevOps work, repository, pull-request and session URLs, plus configured documentation and provider approval URLs. The native opener accepts only absolute `https` URLs, rejects credentials and loopback/hosted internal origins, and never opens `file`, `javascript`, `data` or custom schemes. The server remains responsible for producing and neutralizing the URLs; native code only enforces the transport allowlist.

## Packaging design

Replace the one-off Windows staging flow with one deterministic target-aware resource packager. It is run natively on the target runner, not cross-compiled, so `better-sqlite3` is built for the package architecture.

Inputs:

- exact Node version from `package.json`;
- exact npm version from `package.json`;
- exact Node archive SHA-256 for the target from a checked-in manifest;
- `package-lock.json`;
- the compiled `dist`;
- production dependencies from the target's locked install;
- checked-in licenses and revision metadata; and
- an allowlisted resource manifest.

Outputs:

- package resources in a fixed tree;
- `runtime-manifest.json` with source revision, target, Node version and component digests;
- one package per target; and
- one SHA-256 file per final signed/notarized package.

The packager rejects missing, unexpected, oversized or architecture-mismatched native modules. It rejects development dependencies, proofs, fixture credentials, vaults, data directories, local npm configuration and environment files.

Tauri configuration is split into a common file plus:

- `tauri.linux.conf.json`: `appimage`;
- `tauri.windows.conf.json`: `msi` with a stable WiX upgrade code and per-user install mode; and
- `tauri.macos.conf.json`: `dmg` with the hardened runtime and stable bundle identifier.

The NSIS output and Windows-specific staging script are removed only after the MSI path and its smoke suite pass.

## Test architecture

### Level 1: generic contracts

Run in normal TypeScript and Rust jobs:

- sidecar startup-frame parsing, including fragmented and invalid frames;
- exact channel token and key length validation;
- readiness/error frame bounds and timeout behavior;
- origin, host, proof-cookie and request-method filtering;
- URL and cookie rewriting;
- lifecycle state transitions;
- lock identity and stale-lock state;
- resource-manifest allow/deny rules;
- target-to-Node-archive selection;
- no-secret diagnostic assertions; and
- package metadata and target architecture assertions.

These tests are necessary but are not package evidence.

### Level 2: packaged artifact smoke

Run separately on `ubuntu-22.04`, `windows-2025` and `macos-15`.

Each native runner verifies the real release package:

1. the package contains only the allowlisted resources;
2. Node and better-sqlite3 load from the installed resources;
3. the package installs into an isolated per-user/temporary location;
4. first launch creates the application data and both databases;
5. the native app opens the portal through the proxy;
6. the packaged Fastify API reports healthy and the Svelte route renders;
7. a normal browser cannot call the channel-protected API;
8. a second launch cannot claim the same data directory;
9. normal close leaves no child;
10. forced native exit leaves no child and stale state is recoverable;
11. restart preserves data;
12. an existing vault with an unavailable key fails closed;
13. all expected processes and file locks are cleaned up; and
14. the package digest is recorded with the smoke result.

Platform additions:

- **Linux:** execute the AppImage under Xvfb with an isolated DBus/Secret Service; verify the ELF architectures and process group cleanup.
- **Windows:** silently install and uninstall the MSI, verify no elevation for per-user mode, stable MSI upgrade behavior, WebView2, DPAPI failure paths and Job Object cleanup.
- **macOS:** mount the DMG, copy the app to a temporary Applications-like directory, launch the native arm64 binary, verify Keychain behavior, entitlements/signature and Gatekeeper/notarization state where release credentials exist.

Upgrade testing uses the immediately previous published artifact when one is available. It preserves the per-user data path and stable key-store identity. A first release records `upgrade-not-applicable` as explicit evidence; it is not treated as an untested successful upgrade.

### Level 3: installed-app end-to-end

Use the supported WebdriverIO Tauri service with an embedded driver only in a `desktop-e2e` Cargo feature. The feature is stripped from production packages. This suite runs against an installed AppImage, MSI and DMG test build on all three native runners.

The end-to-end journey asserts:

- a fresh Factory portal shell renders without a WebView error;
- shell navigation updates the route and page heading;
- static assets are served from the supervised Factory origin;
- browser and backend logs contain no channel token, vault key, setup proof or provider token;
- the Fastify health/status contract is reached through the native application;
- a user-visible recoverable startup error is shown for an intentionally missing sidecar resource;
- an expected API error is rendered without crashing the window;
- the external-approval action invokes the system browser boundary rather than navigating the WebView;
- no Tauri filesystem, shell, process or generic HTTP command is callable from the page; and
- shutdown after the journey leaves the sidecar and driver processes clean.

The E2E build proves the integrated UI and native transport with a test-only driver compiled in. The separate Level 2 package smoke proves the exact production artifact after signing/notarization, without the driver. The E2E build is not represented as the signed production bytes, and release promotion links both kinds of evidence. A release is blocked unless both pass.

## CI and release

### Pull request and main workflow

Add `desktop-ci.yml` with:

1. a fast TypeScript/Rust quality job;
2. a native matrix for Linux x64, Windows x64 and macOS arm64;
3. deterministic resource staging;
4. package construction;
5. exact-byte package smoke;
6. feature-gated installed-app end-to-end; and
7. package, log and evidence artifact upload.

No fork or pull-request job receives signing, notarization or release credentials. Pull-request jobs may test an unsigned local package, but cannot promote it.

### Release workflow

Add `desktop-release.yml`, triggered by a version tag or owner-approved dispatch. It:

1. rebuilds each package once on its native runner;
2. signs the Windows MSI and signs/notarizes the macOS DMG in a protected `desktop-release` environment;
3. signs the Linux checksum or package according to the configured release key policy;
4. smoke-tests the final signed/notarized bytes and E2E-tests the separately identified, feature-gated installed package;
5. writes immutable checksums and a machine-readable evidence summary;
6. uploads those final bytes as one run's artifacts; and
7. promotes the downloaded exact bytes to a draft GitHub Release in a separate no-build job.

Promotion verifies:

- expected target and package extension;
- architecture and bundle contents;
- final digest against the smoke evidence;
- signature/notarization where required;
- presence of smoke and E2E evidence for all three targets; and
- absence of build outputs or package generation commands in the promotion job.

Release credentials live only in the protected `desktop-release` GitHub Environment:

- Windows uses one configured code-signing certificate or trusted-signing account;
- macOS uses one Apple Developer signing identity, team and notarization credential set; and
- Linux uses one release signing key for the AppImage/checksum manifest.

The repository stores secret names, not secret values. The initial PR implements the environment contract and validation, but cannot create certificates, Apple agreements or private keys on the maintainer's behalf. The release workflow fails closed if any target, signing identity, signature, checksum or evidence item is unavailable. It does not publish a partial platform set.

## Documentation

Implementation updates:

- the issue-35 plan and proposed ADR from Windows-only scope to the target matrix in this design;
- the README with build, package, smoke, E2E and release commands for each target;
- the architecture overview and desktop diagram;
- the glossary only for new shared terms, if the implementation introduces them; and
- Windows-specific documentation and script names only after replacement tests pass.

## Delivery pieces

1. **Reproducible dependencies and cross-platform contracts**
   - repair the Tauri CLI/crate exact pins and lockfiles;
   - create platform traits and target mapping;
   - retain the sidecar and proxy protocols; and
   - add generic tests.
2. **Platform lifecycle**
   - retain/finish Windows Job Object and DPAPI;
   - add Linux and macOS process-group, lock and secure-key adapters; and
   - prove clean stop, crash cleanup and fail-closed key behavior.
3. **Deterministic packaging**
   - replace Windows-only staging;
   - add AppImage/MSI/DMG configuration and resource manifests; and
   - prove architecture and native SQLite.
4. **Packaged smoke and E2E**
   - add native install/lifecycle/upgrade scripts;
   - add the feature-gated WebdriverIO installed-app suite; and
   - validate the security boundary and real Svelte/Fastify journey.
5. **CI and release**
   - add PR/main native matrix;
   - add protected exact-byte signing/notarization/promotion; and
   - publish a draft release only when all three targets pass.
6. **Documentation and review**
   - update the architecture, ADR, README and diagrams; and
   - rerun all quality, coverage, package and native evidence gates.

## Acceptance criteria

This work is complete only when:

- `npm ci`, `npm run check`, `npm test`, `npm run coverage`, all Svelte checks and `npm run build` pass with repository-pinned Node/npm;
- Cargo formatting, Clippy and all locked Rust tests pass for the generic and platform target modules;
- Linux x64 AppImage, Windows x64 MSI and macOS arm64 DMG are produced with the exact target architecture;
- every package opens a healthy Factory portal and packaged Node/SQLite path on its native runner;
- the browser-proxy/channel, single-instance, clean-exit, forced-exit, persistence and missing-key cases pass for all targets;
- MSI per-user install/upgrade/uninstall, macOS signature/notarization and Linux AppImage launch pass;
- the installed WebdriverIO journey passes on all three targets;
- release artifacts are signed/notarized as required, hashed and promoted without rebuilding;
- CI evidence shows the tested digest equals the published digest for all three packages;
- no secret, prompt, token, transcript or test backdoor enters package contents, logs or evidence; and
- README, ADR and architecture diagrams accurately describe what shipped.

## Official references

- Tauri configuration, platform configuration and bundle targets: https://v2.tauri.app/reference/config/
- Tauri distribution and signing: https://v2.tauri.app/distribute/
- Tauri Windows MSI/NSIS behavior: https://v2.tauri.app/distribute/windows-installer/
- Tauri WebdriverIO support: https://v2.tauri.app/develop/tests/webdriver/
- GitHub-hosted runner labels and architecture: https://docs.github.com/en/actions/reference/runners/github-hosted-runners
- Pinned Node 24 release archives: https://nodejs.org/download/release/latest-v24.x/
