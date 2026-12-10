# Cross-platform Tauri wrapper

## Problem

Software Factory already has one Svelte portal and one Fastify backend. Desktop needs a native window and lifecycle owner without moving product behavior into Rust or requiring a separately installed Node runtime.

## Goal

Package the existing product as a thin Tauri 2 application for Linux x64, Windows x64 and Apple Silicon.

## Architecture

```mermaid
flowchart LR
    O[Owner] --> W[Tauri WebView]
    W -->|private loopback origin| P[Native proxy]
    P -->|channel token| S[Fastify sidecar]
    T[Tauri application] --> U[Desktop supervisor]
    U --> V[Vault-key store]
    U -->|private pipes| S
    S --> D[(SQLite and encrypted vault)]
    W -. provider approval .-> B[System browser]
```

- Tauri starts the supervisor, creates one WebView and owns shutdown.
- The supervisor owns the single-instance lock and directly supervises the bundled Node child (Windows Job Object; Unix process group with `umask(0o077)` and Linux `PR_SET_PDEATHSIG`).
- The supervisor passes the vault key and channel token through inherited anonymous pipes.
- The native proxy is the only component that attaches the channel token, binding a stable default loopback port (with ephemeral fallback) so WebView storage persists across restarts.
- A channel-authenticated first-run browser receives the bounded setup claim needed to start owner sign-in.
- The WebView receives no native command permissions, secrets or test hooks.

## Packages

| Host | Target | Package |
| --- | --- | --- |
| Linux x64 | `x86_64-unknown-linux-gnu` | AppImage |
| Windows x64 | `x86_64-pc-windows-msvc` | per-user NSIS |
| Apple Silicon | `aarch64-apple-darwin` | DMG |

Each package contains the exact pinned Node runtime, the shared `dist`, production dependencies and the target's native SQLite and Koffi modules.

## Validation

- `npm run check`, server/UI tests and 95% coverage.
- Locked Rust formatting, tests and Clippy.
- A target-native package build on Linux, Windows and macOS.
- Direct packaged-sidecar tests for first-run setup, Copilot availability, readiness, channel protection, restart, second-instance rejection and forced-cleanup behavior.
- A native secure-store test where the platform requires it.

## Deferred

Signing, notarization, auto-update, release promotion, upgrade testing and installed-package WebdriverIO journeys are intentionally not part of this first wrapper. They can be added after the runtime boundary is stable.

## Non-goals

- Reimplementing Fastify, Svelte, identity, SQLite or runs in Rust.
- Exposing shell, filesystem, process or generic HTTP commands to WebView code.
- Loading a hosted Factory in the WebView.
- Shipping target formats or architectures outside the table above.
