---
status: proposed
date: 2026-12-04
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Keep one Factory process behind a minimal Tauri desktop shell

## Context

Software Factory already has one Node 24/Fastify process that serves the Svelte portal, owns two SQLite databases, and runs the product's server-side authorization and runtime coordination. The repository also has two Windows Rust libraries: `factory-desktop-supervisor` owns a single-instance lock, starts Node in a Windows Job Object, carries a channel token and DPAPI-protected vault key over private pipes, and stops the child; `factory-desktop-vault-key` creates or loads that key without replacing one for an existing vault.

The server has a desktop sidecar entry point that reads the private 64-byte startup frame, binds an ephemeral numeric IPv4 loopback port, reports readiness, and closes the server when the control pipe closes. A Bash script stages pinned Windows Node, `dist`, and production dependencies and verifies that packaged native SQLite can migrate a database.

Those assets are not an application. There is no Tauri binary, configuration, WebView window, capabilities declaration, request proxy, NSIS configuration, installed-resource resolution, or Windows build/release workflow. Loopback alone is not an authorization boundary: ordinary browsers and other processes on the same Windows account may reach it. The native channel token must therefore be attached and validated without exposing it to WebView JavaScript.

The choice must preserve the accepted one-build/two-deployments architecture, the one-process modular monolith, the separate encrypted vault, and the exact-pin rules. It must also be compatible with the existing approved desktop design: Windows x64, per-user NSIS, WebView2 Evergreen, no system Node or container prerequisite, and no public release without real clean-machine evidence.

## Decision

Use Tauri 2 as a thin Windows application shell around the existing Node/Fastify application.

1. **Tauri owns native lifecycle only.** The Tauri binary composes `factory-desktop-supervisor`; it determines the per-user data/resource paths, starts the sidecar, waits for readiness, reports actionable startup failures, and owns the one window. The server remains the only Factory backend.
2. **Retain the existing Rust crates.** The supervisor remains the owner of the instance lock, Job Object, process pipes, readiness parsing, channel token, and child shutdown. The vault-key crate remains the owner of DPAPI key creation and loading. The Tauri layer adapts them to the application; it does not duplicate process management or key code.
3. **Keep the portal on one private origin.** The WebView loads the supervised `127.0.0.1:<ephemeral-port>` portal through a narrow native proxy. The proxy attaches the channel token and only permits the exact supervised loopback origin. The token, vault key, and setup proof never enter WebView JavaScript, page URLs, request history, command arguments, logs, or persistent application state.
4. **Do not trust the WebView or loopback implicitly.** Fastify continues to validate host, origin, channel and session conditions. An ordinary browser request and an application using only a known port are rejected. Navigation away from the Factory origin is denied; provider authorization opens in the system browser.
5. **Expose no generic native API.** Tauri capabilities and commands are allowlist-only for the minimal adapter. The Svelte application receives no shell, filesystem, process, arbitrary HTTP, or local file access through Tauri.
6. **Package the existing build, do not fork it.** The Tauri installer includes the pinned Windows Node executable, compiled `dist`, exact production dependencies, native SQLite artifacts, licenses, and build metadata. The hosted container and desktop continue to consume the same application build. Per-user NSIS is the supported installer; Windows x64 is the only desktop target.
7. **Verify the installed bytes once.** Build on a native Windows x64 MSVC runner, sign the installer, smoke-test clean install/lifecycle/upgrade and packaged SQLite, and promote the exact signed installer and checksum to a draft release. The release job does not rebuild.
8. **Delete by replacement, not in advance.** Remove only code, packaging assumptions, and `planned` documentation that become obsolete after their replacement passes native tests. No useful existing server, supervisor, vault-key or sidecar logic is removed merely because Tauri is introduced.

## Alternatives considered

### Rewrite the backend and storage layer in Rust

This could produce a smaller process tree, but it would duplicate the Fastify authorization model, TypeScript services, SQLite schemas and migrations, run engine, and Svelte API contract. It would weaken the existing one-process and one-build architecture and substantially enlarge the native trust boundary.

Rejected for the Windows shell. Native code is used only where the operating system, process lifecycle, DPAPI and WebView require it.

### Package Svelte as local Tauri assets and call Tauri commands for every operation

Serving Svelte assets directly could remove Node from the installer, but every HTTP route would need a Tauri command or Rust equivalent. That would split authorization and transport between Node and Rust, create a second backend, and break the same-origin contract.

Rejected because the product already has a complete server-owned transport and authorization boundary.

### Let the WebView call the loopback Fastify port directly

This has the simplest host code, and the browser can retain ordinary same-origin behavior. However, the WebView would either have to know the generated channel token or omit it, and a known local origin would not distinguish the supervised window from ordinary web pages or another local process.

Rejected. The native proxy is the only component that may hold and attach the channel secret.

### Put the hosted Factory behind a desktop window

A remote URL can make a desktop installer smaller and avoids bundling Node and SQLite. It cannot run Software Factory independently, preserve per-user local data, or meet the requirement that desktop install and launch do not depend on another Factory deployment.

Rejected as the default product. Connecting to a hosted instance remains outside this plan.

### Replace the supervisor crates with Tauri sidecar and lifecycle features

Tauri can launch and supervise a sidecar, but the repository already has Windows-specific single-instance locking, Job Object cleanup, DPAPI key validation, secret-bearing startup pipes, readiness parsing, and stop semantics. Rebuilding those with generic Tauri hooks would either duplicate or weaken tested controls.

Rejected. Tauri's process host is the application framework; the existing supervisor remains the owner of desktop lifecycle behavior.

### Keep the current directory-only packaging script and require manual launch

This preserves the existing staging code and avoids installer work. It does not provide a native application, user installation experience, WebView trust boundary, upgrade behavior, or release evidence.

Rejected because it does not close issue #35's native-desktop gap.

## Consequences

- The installer contains two processes: the Tauri application and the owned Node sidecar. Disk use and process diagnostics are correspondingly larger than a fully native rewrite, but the product keeps one implementation of its behavior.
- Native Rust changes must be tested on Windows x64; the existing Rust libraries compile to no useful implementation on other targets by design. Cross-platform type checks remain a supplement, not release evidence.
- Desktop startup requires correct resource layout, DPAPI availability, native SQLite loading, and a valid readiness frame. A missing resource or unsafe existing key fails closed instead of silently creating replacement state.
- The WebView's capabilities are deliberately small. New native functionality needs an explicit architectural review, capability entry, threat assessment, and test rather than exposure through a general command.
- Provider sign-in still occurs in the system browser. Any provider-specific proof or policy remains separately gated and is not implied by completing the installer.
- Loopback traffic remains locally reachable but is not sufficient for desktop trust. The proxy/channel check adds defense while the product continues to avoid claims of a sandbox against code already running as the same Windows user.
- Release promotion has separate build and release permissions. Digest, signature, and smoke evidence become part of the release contract, so release speed depends on a native install test.
- Once complete, the README and architecture diagrams can remove the `planned` status from the Tauri window and native proxy. The Linux container architecture remains unchanged.

## Compliance

This decision implements the one-origin and one-build deployment model in [ADR 0005](../../adr/0005-how-the-parts-connect.md), retains the Svelte static portal from [ADR 0002](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md), retains the Fastify modular monolith from [ADR 0003](../../adr/0003-backend-one-node-process-fastify-modular-monolith.md), and preserves the separate encrypted SQLite vault from [ADR 0004](../../adr/0004-storage-embedded-sqlite-and-a-separate-vault.md). It follows the accepted desktop intent and Windows packaging boundaries in `docs/superpowers/specs/2026-11-27-desktop-management-plane-design.md`.
