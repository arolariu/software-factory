# Native Windows Tauri application plan

## Problem

The repository has the beginning of a Windows desktop runtime, but not a desktop application. `src-tauri/supervisor` can protect one data directory, load a DPAPI-protected vault key, start the Node sidecar, wait for `ready <port>`, and terminate the child through a Windows Job Object. `src-tauri/vault-key` can initialize and recover that key without replacing an existing key. The Node entry point in `src/server/management/desktop-sidecar.ts` already accepts the private 64-byte startup frame, binds an ephemeral loopback port, and closes on loss of the parent channel.

The missing native layer is substantial: there is no Tauri workspace or entry point, Tauri configuration, capabilities policy, window, native proxy, installer, or Windows build pipeline. The existing `scripts/package-windows-sidecar.sh` stages a pinned Node runtime and the built application, but it only produces a directory. Nothing verifies that the staged resources can be installed or launched by a Tauri application. The README and deployment diagrams consequently still describe the Tauri window and native proxy as planned.

This plan implements the native boundary rather than redesigning the Factory. It follows the approved [desktop distribution design](../../superpowers/specs/2026-11-27-desktop-management-plane-design.md), which keeps one Svelte/Fastify application and adds a supervised Windows x64 Tauri wrapper.

## Goals

- Ship one Windows x64, per-user NSIS Tauri installer containing the pinned Node runtime, compiled Svelte/Fastify application, production dependencies, and native SQLite artifacts.
- Reuse and strengthen the existing supervisor and DPAPI vault-key crates instead of rewriting the server in Rust.
- Show the supervised loopback service through one Tauri window only after its readiness frame succeeds.
- Preserve the private channel: only native code may add the channel token, and the vault key and setup proof must never enter WebView URLs, JavaScript state, command arguments, or logs.
- Stop the sidecar on normal exit, startup failure, window close, parent-channel loss, and forced native shutdown; reject a second instance using the same data directory.
- Prove clean install, relaunch, forced exit, upgrade, vault failure, and native SQLite loading on real Windows x64.
- Produce a release only from the exact signed installer and checksum that passed smoke testing.

## Non-goals

- Reimplementing Fastify, Svelte, SQLite, identity, repositories, or the run engine in Rust.
- macOS, Linux desktop, MSI, auto-update, elevation-required installation, or a browser wrapper for a hosted instance.
- A general Tauri command API, shell API, filesystem API, plugin surface, or arbitrary URL navigation.
- Bundling provider credentials, vault keys, signing credentials, or a fixed loopback port.
- Changing provider authorization capabilities or implementing Copilot execution in the native shell.

## Assessment

The current Rust crates are the right foundation and should be retained:

| Existing asset | Assessment | Action |
| --- | --- | --- |
| `src-tauri/supervisor` | Implements the difficult Windows lifecycle boundary, including the single-instance lock, Job Object, private startup pipes, readiness parser, channel token and graceful stop. It is a library rather than an application. | Reuse behind the Tauri application; add the window/proxy adapter and lifecycle integration. |
| `src-tauri/vault-key` | Implements fail-closed, DPAPI-protected key creation and loading. | Retain; cover it through native integration tests and do not expose it to WebView code. |
| `src/server/management/desktop-sidecar.ts` | Already supplies the loopback sidecar contract and parent-pipe shutdown. | Retain and make only contract fixes shown by real Tauri testing. |
| `scripts/package-windows-sidecar.sh` | Produces a useful staged runtime and smoke-opens SQLite, but has no Tauri resource contract, allowlist, installer output, or artifact handoff. | Refactor it into deterministic resource staging, then consume it from the Tauri build rather than deleting and recreating it. |
| Tauri shell, config, capabilities and installer | Absent. | Add only the minimum Tauri 2 application needed to host the portal and own the sidecar. |

No current Rust source is obsolete enough to delete before replacement exists. During implementation, delete only staging assumptions, duplicate lifecycle code, temporary scaffolding, or obsolete `planned` documentation that the completed installer tests make inaccurate. The implementation should not carry two packaging or supervision paths in parallel.

## Approach

```mermaid
flowchart LR
    O[Owner] --> W[Tauri WebView window]
    W -->|same-loopback requests| P[Native proxy]
    P -->|attach private channel token| S[Fastify sidecar]
    T[Tauri application] -->|start and stop| U[factory-desktop-supervisor]
    U -->|DPAPI key plus control frame over stdio| S
    U -->|load or initialize| K[desktop-vault-key]
    S --> D[(factory.sqlite and encrypted vault)]
    W -.->|open provider approval| B[System browser]
    R[NSIS installer resources] --> T
```

The Tauri process will own the supervisor and expose no general shell or filesystem commands to Svelte. A narrow native proxy forwards only requests for the supervised `127.0.0.1:<ephemeral-port>` origin and adds the generated channel token. The WebView receives no token or vault key. Requests from an ordinary browser or another WebView remain untrusted; host, origin, and native-channel checks therefore remain server-side even though the window is supervised.

Packaging will preserve the one-build/two-deployments decision: the same `dist` is used by the hosted container and desktop, while desktop adds pinned Windows runtime resources. The shell and supervisor are a delivery boundary, not a second backend. Native lifecycle integration and packaging tests will use the real Node child rather than a mock for the critical startup and SQLite paths.

The plan is aligned with [ADR 0002](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md), [ADR 0003](../../adr/0003-backend-one-node-process-fastify-modular-monolith.md), [ADR 0004](../../adr/0004-storage-embedded-sqlite-and-a-separate-vault.md), and [ADR 0005](../../adr/0005-how-the-parts-connect.md). The desktop trust and packaging decisions are additionally recorded in `adr.md` in this directory.

## Risks and controls

- **Loopback is reachable to local software.** Do not treat it as private by itself. Keep the native channel token out of the WebView, constrain origin/host navigation, and require the server-side desktop checks for every protected request.
- **Shutdown and upgrades can orphan Node.** Retain the Job Object and data-directory lock, drain the sidecar on all native exit paths, and smoke-test normal close, forced exit, relaunch, and upgrade.
- **Native SQLite or WebView packaging can differ from developer builds.** Stage an allowlisted resource tree and exercise the exact installed artifact on clean Windows x64.
- **Secret material could enter diagnostics.** Keep the key, channel token, and setup proof in zeroized native/Node buffers where possible; never place them in URLs, arguments, events, panic output, or logs.
- **A rebuilt release could differ from the tested installer.** Sign and smoke-test one installer, upload its checksum and evidence, and promote that exact artifact without rebuilding.
- **Tauri capabilities can expand the attack surface.** Start from no application commands beyond the required private adapter and grant only the capabilities the shell and proxy need.

## Pieces

The pieces are ordered so each Copilot implementer can land one reviewable part in the same draft pull request. Acceptance checks are expected to be automated where practical and verified on native Windows where required.

```json
{
  "summary": "Turn the existing Windows sidecar and Rust lifecycle crates into a minimal Tauri 2 desktop shell. Add the shell and private proxy first, connect its lifecycle second, make deterministic Windows installer resources third, prove the installed application fourth, and publish/document only the exact verified artifact last.",
  "pieces": [
    {
      "id": "tauri-shell",
      "title": "Add the minimal Tauri 2 desktop shell",
      "scope": "Create the Windows-only Tauri workspace, binary entry point, exact dependency pins, tauri.conf.json, per-user desktop metadata, capability policy, and testable native adapter types. Reuse factory-desktop-supervisor and factory-desktop-vault-key. Do not yet change release automation or broad package staging. Expose no general shell, filesystem, or arbitrary navigation API to the WebView.",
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
      "title": "Build deterministic Tauri Windows resources",
      "scope": "Refactor scripts/package-windows-sidecar.sh into an allowlisted resource stage consumed by the Tauri build, including pinned node.exe, built dist, production dependencies, native SQLite modules, licenses, and revision metadata. Add the per-user NSIS build and a Windows x64 packaging smoke test. Replace duplicate or obsolete staging behavior only after the new path is covered; do not add release publishing.",
      "acceptanceChecks": [
        "The resource tree fails on an unexpected or missing required file, a wrong pinned Node checksum/version, or a missing native SQLite artifact.",
        "A Tauri build produces one per-user NSIS installer for x86_64-pc-windows-msvc without requiring system Node or a container engine at install time.",
        "The packaged Fastify application migrates and opens its real databases, while no build credential, token, test secret, or vault key is present in the installer."
      ],
      "dependsOn": [
        "desktop-lifecycle"
      ]
    },
    {
      "id": "desktop-smoke",
      "title": "Prove install, restart, failure, and upgrade behavior",
      "scope": "Add a native Windows smoke harness for the exact NSIS output: clean per-user install, first launch, ordinary browser rejection, repeat launch, normal close, forced exit, no orphaned process, missing-key failure, persistence, and upgrade from the immediately supported prior layout. Exercise the real WebView2 and packaged Node/better-sqlite3 path. Keep signing and promotion in the final piece.",
      "acceptanceChecks": [
        "A clean Windows x64 machine installs without elevation, Node, Podman, or Docker and opens the Factory portal in Tauri.",
        "Relaunch and forced-exit recovery preserve databases and leave at most one owned Node process; a missing key for an existing vault fails closed.",
        "An ordinary browser cannot claim the desktop instance or use the native channel, while the Tauri window completes the local trusted flow.",
        "Upgrade from the prior supported artifact preserves the per-user data path and records the exact installer digest tested."
      ],
      "dependsOn": [
        "desktop-package"
      ]
    },
    {
      "id": "desktop-release",
      "title": "Publish the verified installer and finish desktop docs",
      "scope": "Add native Windows artifact and protected release workflows that sign the installer, run the smoke contract, upload checksum/evidence, and attach the exact verified bytes to a draft GitHub Release without rebuilding. Mark the Tauri/native-proxy surfaces as built, update README and editable architecture diagrams, and remove obsolete planned or duplicate packaging text. Do not broaden supported operating systems, installer types, or auto-update.",
      "acceptanceChecks": [
        "Pull requests and forks cannot access release signing or feed credentials, and missing smoke evidence, signature, or digest mismatch blocks promotion.",
        "A release job verifies and publishes the digest of the already-smoked signed installer rather than rebuilding it.",
        "README, ADR 0005 status references, and the editable Windows deployment diagram match the shipped Tauri/supervisor resource layout.",
        "npm check, all TypeScript and Svelte coverage gates, locked Windows Rust tests, package smoke, and installer smoke evidence are recorded in the pull request."
      ],
      "dependsOn": [
        "desktop-smoke"
      ]
    }
  ]
}
```
