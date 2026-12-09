---
status: proposed
date: 2026-12-04
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Keep one Factory process behind a Tauri shell

## Context

Software Factory already has a complete Node 24/Fastify backend and Svelte portal. The product also has a desktop sidecar contract and native supervisor/vault-key foundations. Duplicating those responsibilities in Rust would create a second backend and enlarge the trust boundary.

Loopback alone does not authenticate the Tauri window. A native channel must remain private to Rust and the supervised Node child.

## Decision

Use Tauri 2 only as the native lifecycle and WebView shell.

1. The Fastify process remains the only Factory backend, and the compiled Svelte application remains the only portal.
2. Tauri starts `factory-desktop-supervisor`, creates the one Factory window after readiness, and stops the sidecar on close or failure.
3. The supervisor owns the data-directory instance lock, guardian, inherited-pipe protocol and process-tree cleanup. On Unix, the guardian is a private session leader; on Linux, the guardian and outer supervisor adopt orphaned Node descendants before proving cleanup.
4. The vault-key crate owns Secret Service, DPAPI or Keychain. It fails closed when an existing vault loses its key.
5. A native proxy attaches the private channel token. The channel-authenticated WebView receives a bounded setup claim for a fresh desktop data directory, but never the channel token, vault key, or a native setup command.
6. Only an exact supervised loopback origin may navigate inside the WebView. Approved HTTPS product/provider links open in the system browser.
7. Packages contain one exact Node runtime, the shared `dist`, production dependencies and the target's native modules. AppImage, per-user MSI and DMG are the three initial formats.
8. The initial PR proves locked builds, Rust contracts and the real staged sidecar. Signing, notarization, upgrade policy and release publication are separate future work.

## Alternatives

### Move the backend into Rust

Rejected. It duplicates authorization, identity, SQLite migrations and the run engine.

### Serve Svelte as Tauri assets

Rejected. Every route would need a Rust command or duplicate server implementation.

### Navigate directly to Fastify

Rejected. It either exposes the desktop channel to WebView JavaScript or lets an ordinary browser impersonate the native window.

### Add a release system now

Rejected for this scope. Signing, provenance and upgrade tests obscured the wrapper and produced more maintenance surface than runtime behavior. Add them after the native boundary is stable.

## Consequences

- The install contains a Tauri application plus an owned guardian/Node tree. Unix contains children that move to separate process groups; Linux's two subreapers also recover children that create a new session when they retain the non-secret process-scope marker. Unreadable markers fail cleanup proof, and unmarked external browser processes remain outside the sidecar scope.
- Startup fails when required resources, a secure key store or a valid readiness frame are unavailable.
- Startup errors are shown as one allowlisted action for instance locks, data access, secure-store access or installation repair; raw paths and OS details stay out of the dialog.
- The WebView and loopback remain untrusted; the proxy and server-side channel check are both required.
- A fresh desktop instance can proceed to owner GitHub approval without a terminal setup code; direct loopback clients and regular hosts retain the existing explicit pairing flow.
- A local `desktop:dev` command and one package command exercise the same resource layout.
- Current CI artifacts are unsigned development packages, not public releases.

## Compliance

This implements [ADR 0002](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md), [ADR 0003](../../adr/0003-backend-one-node-process-fastify-modular-monolith.md), [ADR 0004](../../adr/0004-storage-embedded-sqlite-and-a-separate-vault.md) and the desktop boundary in [ADR 0005](../../adr/0005-how-the-parts-connect.md).
