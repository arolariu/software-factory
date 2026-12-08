# Cross-platform Tauri application plan

## Problem

The repository has a cross-platform desktop runtime and must keep it integrated with the same Factory application. `src-tauri/supervisor` protects one data directory, starts Node through a platform-owned process tree, waits for `ready <port>`, and terminates the child. `src-tauri/vault-key` uses Secret Service, DPAPI, or Keychain and refuses to replace an existing vault key. The Node entry point in `src/server/management/desktop-sidecar.ts` accepts the private 64-byte startup frame, binds an ephemeral loopback port, and closes on loss of the parent channel.

The shipped implementation adds the Tauri workspace and entry point, capability policy, native proxy, deterministic AppImage/MSI/DMG staging, installed-package smoke tests, feature-gated WebdriverIO coverage, and protected release provenance. This plan is retained as the implementation record for issue #35.

This plan implements the native boundary rather than redesigning the Factory. It follows the approved [desktop distribution design](../../superpowers/specs/2026-11-27-desktop-management-plane-design.md), which keeps one Svelte/Fastify application and adds supervised native wrappers.

## Goals

- Ship Linux x64 AppImage, Windows x64 per-user MSI, and Apple Silicon DMG packages containing the pinned Node runtime, compiled Svelte/Fastify application, production dependencies, and native SQLite artifacts.
- Reuse and strengthen the existing supervisor and OS-secure-store vault-key crates instead of rewriting the server in Rust.
- Show the supervised loopback service through one Tauri window only after its readiness frame succeeds.
- Preserve the private channel: only native code may add the channel token, and the vault key and setup proof must never enter WebView URLs, JavaScript state, command arguments, or logs.
- Stop the sidecar on normal exit, startup failure, window close, parent-channel loss, and forced native shutdown; reject a second instance using the same data directory.
- Prove clean install, relaunch, forced native and sidecar exit, upgrade, vault failure, and native SQLite loading on all three native runners.
- Produce a release only from exact signed/notarized packages and checksums that passed native smoke and corresponding installed E2E.

## Non-goals

- Reimplementing Fastify, Svelte, SQLite, identity, repositories, or the run engine in Rust.
- Auto-update, elevation-required installation, a browser wrapper for a hosted instance, and desktop targets outside the declared x64/AppImage, x64/MSI, and arm64/DMG matrix.
- A general Tauri command API, shell API, filesystem API, plugin surface, or arbitrary URL navigation.
- Bundling provider credentials, vault keys, signing credentials, or a fixed loopback port.
- Changing provider authorization capabilities or implementing Copilot execution in the native shell.

## Assessment

The current Rust crates are the right foundation and should be retained:

| Existing asset | Assessment | Action |
| --- | --- | --- |
| `src-tauri/supervisor` | Implements the cross-platform lifecycle boundary, including the single-instance lock, owned process tree, private startup pipes, readiness parser, channel token and graceful stop. | Reuse behind the Tauri application; add the window/proxy adapter and lifecycle integration. |
| `src-tauri/vault-key` | Implements fail-closed key creation and loading in Secret Service, DPAPI, or Keychain. | Retain; cover it through native integration tests and do not expose it to WebView code. |
| `src/server/management/desktop-sidecar.ts` | Already supplies the loopback sidecar contract and parent-pipe shutdown. | Retain and make only contract fixes shown by real Tauri testing. |
| `scripts/package-desktop-sidecar.sh` | Produces the deterministic target resource stage and consumes it from the Tauri build. | Retain the allowlist, exact native dependency selection, licenses, evidence, and target package handoff. |
| Tauri shell, config, capabilities and packages | The minimum native delivery boundary. | Add only the Tauri 2 application needed to host the portal and own the sidecar. |

No current Rust source is obsolete enough to delete before replacement exists. During implementation, delete only staging assumptions, duplicate lifecycle code, temporary scaffolding, or obsolete `planned` documentation that the completed installer tests make inaccurate. The implementation should not carry two packaging or supervision paths in parallel.

## Approach

```mermaid
flowchart LR
    O[Owner] --> W[Tauri WebView window]
    W -->|same-loopback requests| P[Native proxy]
    P -->|attach private channel token| S[Fastify sidecar]
    T[Tauri application] -->|start and stop| U[factory-desktop-supervisor]
    U -->|secure-store key plus control frame over stdio| S
    U -->|load or initialize| K[desktop-vault-key]
    S --> D[(factory.sqlite and encrypted vault)]
    W -.->|open provider approval| B[System browser]
    R[AppImage/MSI/DMG resources] --> T
```

The Tauri process will own the supervisor and expose no general shell or filesystem commands to Svelte. A narrow native proxy forwards only requests for the supervised `127.0.0.1:<ephemeral-port>` origin and adds the generated channel token. The WebView receives no token or vault key. Requests from an ordinary browser or another WebView remain untrusted; host, origin, and native-channel checks therefore remain server-side even though the window is supervised.

Packaging preserves the one-build/multiple-deployments decision: the same `dist` is used by the hosted container and desktop, while desktop adds pinned target runtime resources. The shell and supervisor are a delivery boundary, not a second backend. Native lifecycle integration and packaging tests use the real Node child rather than a mock for the critical startup and SQLite paths.

The plan is aligned with [ADR 0002](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md), [ADR 0003](../../adr/0003-backend-one-node-process-fastify-modular-monolith.md), [ADR 0004](../../adr/0004-storage-embedded-sqlite-and-a-separate-vault.md), and [ADR 0005](../../adr/0005-how-the-parts-connect.md). The desktop trust and packaging decisions are additionally recorded in `adr.md` in this directory.

## Risks and controls

- **Loopback is reachable to local software.** Do not treat it as private by itself. Keep the native channel token out of the WebView, constrain origin/host navigation, and require the server-side desktop checks for every protected request.
- **Shutdown and upgrades can orphan Node.** Retain the Job Object and data-directory lock, drain the sidecar on all native exit paths, and smoke-test normal close, forced exit, relaunch, and upgrade.
- **Native SQLite or WebView packaging can differ from developer builds.** Stage an allowlisted resource tree and exercise the exact installed artifact on all supported native runners.
- **Secret material could enter diagnostics.** Keep the key, channel token, and setup proof in zeroized native/Node buffers where possible; never place them in URLs, arguments, events, panic output, or logs.
- **A rebuilt release could differ from the tested package.** Sign or notarize and smoke-test one package, upload its checksum and evidence, and promote that exact artifact without rebuilding.
- **Tauri capabilities can expand the attack surface.** Start from no application commands beyond the required private adapter and grant only the capabilities the shell and proxy need.

## Pieces

The pieces are ordered so each Copilot implementer can land one reviewable part in the same draft pull request. Acceptance checks are automated where practical and verified on all three supported native runners.

```json
{
  "summary": "Turn the existing sidecar and Rust lifecycle crates into a cross-platform Tauri 2 desktop shell. Add the shell and private proxy first, connect its lifecycle second, make deterministic target resources third, prove the installed application fourth, and publish/document only exact verified artifacts last.",
  "pieces": [
    {
      "id": "tauri-shell",
      "title": "Add the minimal Tauri 2 desktop shell",
      "scope": "Create the cross-platform Tauri workspace, binary entry point, exact dependency pins, tauri.conf.json, desktop metadata, capability policy, and testable native adapter types. Reuse factory-desktop-supervisor and factory-desktop-vault-key. Expose no general shell, filesystem, or arbitrary navigation API to the WebView.",
      "acceptanceChecks": [
        "The Tauri application and both existing Rust crates build on the x86_64-pc-windows-msvc target with locked, exact pins.",
        "Capabilities grant only the commands required by the desktop adapter; no shell, filesystem, or generic HTTP plugin is enabled.",
        "Rust unit tests cover configuration and the native adapter's rejection paths."
      ],
      "dependsOn": []
    },
    {
      "id": "desktop-lifecycle",
      "title": "Connect the supervised window and sidecar lifecycle",
      "scope": "Use the supervisor to start the bundled Node sidecar, wait for readiness, create the single Factory window, and proxy same-loopback requests while attaching the native channel token. Handle startup diagnostics, clean close, parent/native crash cleanup, and the instance lock. Open provider authorization in the system browser. Make only narrowly justified changes to the existing TypeScript sidecar contract; leave installer staging and release CI to later pieces.",
      "acceptanceChecks": [
        "The window navigates only after a valid ready frame and never receives the channel token or vault key in JavaScript, URL, command line, event, or log.",
        "A direct request without the native proxy and an off-origin navigation are rejected; provider approval leaves the WebView for the system browser.",
        "Native tests cover clean stop, startup failure, second launch on one data directory, and forced process cleanup without an orphaned Node child.",
        "The existing TypeScript desktop-sidecar tests and 95% TypeScript coverage gate remain green."
      ],
      "dependsOn": [
        "tauri-shell"
      ]
    },
    {
      "id": "desktop-package",
      "title": "Build deterministic Tauri target resources",
      "scope": "Build one allowlisted resource stage for the target, including pinned Node, dist, production dependencies, native SQLite modules, licenses, and revision metadata. Produce the exact Linux x64 AppImage, Windows x64 MSI, or Apple Silicon DMG and validate package contracts.",
      "acceptanceChecks": [
        "The resource tree fails on an unexpected or missing required file, a wrong pinned Node checksum/version, or a missing native SQLite artifact.",
        "A Tauri build produces exactly one supported package for each declared target without requiring system Node or a container engine at install time.",
        "The packaged Fastify application migrates and opens its real databases, while no build credential, token, test secret, or vault key is present in any package."
      ],
      "dependsOn": [
        "desktop-lifecycle"
      ]
    },
    {
      "id": "desktop-smoke",
      "title": "Prove install, restart, failure, and upgrade behavior",
      "scope": "Add native smoke harnesses for the exact target output: clean install or extraction, first launch, ordinary browser rejection, repeat launch, normal close, forced native and sidecar exit, no orphaned process, missing-key failure, persistence, and upgrade from the immediately previous verified package.",
      "acceptanceChecks": [
        "A clean Linux, Windows, or macOS runner installs or extracts without system Node, Podman, or Docker and opens the Factory portal in Tauri.",
        "Relaunch and forced-exit recovery preserve databases and leave at most one owned Node process; a missing key for an existing vault fails closed.",
        "An ordinary browser cannot claim the desktop instance or use the native channel, while the Tauri window completes the local trusted flow.",
        "Upgrade from the prior supported artifact preserves the per-user data path and records the exact package digest tested."
      ],
      "dependsOn": [
        "desktop-package"
      ]
    },
    {
      "id": "desktop-release",
      "title": "Publish the verified packages and finish desktop docs",
      "scope": "Add native artifact and protected release workflows that sign or notarize each package, run smoke and installed-app E2E contracts, upload checksum/evidence, and attach the exact verified bytes to a draft GitHub Release without rebuilding. Mark the Tauri/native-proxy surfaces as built and update README and editable architecture diagrams.",
      "acceptanceChecks": [
        "Pull requests and forks cannot access release signing or feed credentials, and missing smoke evidence, signature, or digest mismatch blocks promotion.",
        "A release job verifies and publishes the digest of each already-smoked signed package rather than rebuilding it.",
        "README, ADR 0005 status references, and the editable deployment diagram match the shipped Tauri/supervisor resource layout.",
        "npm check, all TypeScript and Svelte coverage gates, locked Rust tests, package smoke, and installed-package evidence are recorded in the pull request."
      ],
      "dependsOn": [
        "desktop-smoke"
      ]
    }
  ]
}
```
