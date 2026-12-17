---
status: proposed
date: 2026-12-10
supersedes: []
superseded_by: []
amends: ["0007"]
amended_by: []
---

# The BYOC runner ships as a single CLI binary with an embedded loopback UI and per-user OS service

> **Implementation scope.** The [packaging workflow](../../.github/workflows/byoc-runner-ci.yml)
> runs on pushes to `main`. The tag-triggered release path in rule 7 is proposed.

The BYOC runner (`factory-runner`) ships as one self-contained, zero-GUI Rust binary per target (`x86_64-pc-windows-msvc`, `aarch64-apple-darwin`, `x86_64-unknown-linux-gnu`), accompanied on Windows only by a tiny silent launcher (`factory-runnerw.exe`). It serves both headless servers and desktop owners from the same binary by embedding a hardened `127.0.0.1` web UI (`factory-runner ui`), a loopback local control channel, and per-user OS background service management (`factory-runner service`). While macOS archives remain unsigned, the runner stores its Ed25519 key in a `0600` key file rather than macOS Keychain.

## Context

- [ADR 0007](0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) established a single cross-platform Rust runner (`factory-runner`) paired with one Software Factory instance over the runner link ([ADR 0008](0008-runners-reach-the-factory-over-one-iroh-link.md)), and the initial [BYOC runner design](../superpowers/specs/2026-11-29-byoc-runner-design.md) deferred both a runner GUI and OS service installation as non-goals.
- In practice, owners run BYOC on two kinds of machines: headless Linux servers configured through CLI automation with no desktop libraries installed, and personal Windows/macOS/Linux workstations where the owner wants a simple visual setup flow and quiet background execution starting automatically on login and wake.
- Packaging a separate Tauri or native GUI wrapper per desktop OS would double release pipelines and introduce GTK/WebKit shared-library dependencies that must never reach headless Linux binaries.
- Windows console binaries flash a terminal window when launched by Task Scheduler or double-click, whereas switching `factory-runner.exe` itself to the Windows GUI subsystem would break terminal stdout/stderr piping for CLI usage.
- On macOS, unsigned binaries receive an ad-hoc code-directory hash (CDHash) that changes on every upgrade; macOS Keychain ACLs bound to that CDHash reject background `LaunchAgent` reads with `errSecInteractionNotAllowed`.

## Decision

1. **Single binary per platform plus Windows silent companion.** The runner MUST ship as one zero-GUI `factory-runner` binary for `x86_64-unknown-linux-gnu`, `aarch64-apple-darwin`, and `x86_64-pc-windows-msvc`. The Linux binary MUST NOT link X11, Wayland, GTK, WebKitGTK, or AppIndicator shared libraries. The Windows archive MUST additionally ship `factory-runnerw.exe`, a `#![windows_subsystem = "windows"]` companion that spawns sibling `factory-runner.exe` with `CREATE_NO_WINDOW` (defaulting to `ui` with no arguments, and forwarding arguments such as `run` for scheduled tasks).
2. **One core for CLI and embedded UI.** Every configuration, readiness (`doctor`), pairing, unpairing, status, and background-service action MUST share one implementation, one `settings.json` schema, one `pairing.json` record, and one key store so CLI and UI never diverge. Running `factory-runner` with no arguments MAY launch `ui` in an interactive desktop session and MUST print CLI usage and exit `2` on headless or piped invocations.
3. **Hardened loopback-only embedded web UI.** `factory-runner ui` MUST embed its static HTML, CSS, and JavaScript inside the binary with zero external network fetches, and MUST enforce all of the following boundaries (aligned with [threat-model.md](../architecture/threat-model.md)):
   - Bind strictly to `127.0.0.1:<port>` (ephemeral port `0` by default).
   - Reject any request whose `Host` header does not exactly match `127.0.0.1:<port>` or `localhost:<port>` with `403 Forbidden` (DNS rebinding guard).
   - Require a single-use 256-bit launch token at `GET /auth?token=<hex>`, verified in constant time and burned on first valid use, delivering an origin-scoped 256-bit session bearer token in page memory / `sessionStorage` (no localhost cookie, preventing cross-port cookie leakage on shared hosts) and stripping `/auth?token=` via `history.replaceState`.
   - Require `Authorization: Bearer <session-token>` (constant-time) on all `/api/*` routes, and additionally require a matching loopback `Origin` header and constant-time `X-CSRF-Token` header on every mutating route (`POST`, `PUT`, `DELETE`).
   - Send `Content-Security-Policy` (`default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store` on every response.
   - Never expose the runner private key, local control token, or pairing ticket secret in API responses, disk config, or logs.
4. **Authenticated local control channel.** While `factory-runner run` holds `<data>/runner.lock`, it MUST expose a loopback-only HTTP control server whose address and 256-bit bearer token are written to `<data>/control.json` (`0600` with `O_NOFOLLOW` on Unix; on Windows, relies on the inherited user-profile ACL under `%LOCALAPPDATA%`, and operators setting `FACTORY_RUNNER_HOME` on Windows MUST point it at a user-private directory) and removed on clean exit. CLI subcommands and `factory-runner ui` use this channel to query live runner link state and trigger immediate reloads or unpair transitions.
5. **Per-user OS background service.** `factory-runner service` (`install`, `uninstall`, `start`, `stop`, `restart`, `status`) MUST operate at per-user scope without administrator or root elevation:
   - **Windows x64:** per-user Scheduled Task (`SoftwareFactoryRunner`) triggered on Logon and SessionUnlock, invoking `factory-runnerw.exe run`.
   - **macOS arm64:** per-user `LaunchAgent` (`~/Library/LaunchAgents/dev.arolariu.softwarefactory.runner.plist`) managed with `launchctl`.
   - **Linux x64:** per-user `systemd --user` unit (`~/.config/systemd/user/factory-runner.service`), checking lingering via `loginctl` when available (attempting `loginctl enable-linger <user>` once and disclosing that this account-wide setting persists after `service uninstall` and can be reversed with `loginctl disable-linger <user>`, or warning if denied) and failing with actionable `factory-runner run` guidance when `systemd --user` is absent.
6. **Key store policy and unsigned macOS rule.** The runner MUST store its 32-byte Ed25519 private key in Windows Credential Manager on Windows, and in D-Bus Secret Service on Linux with an explicit fallback to `<data>/runner.key` (`0600`, `O_NOFOLLOW`) on headless Linux hosts without Secret Service, with no silent downgrade once a key exists in a backend. While macOS binaries ship unsigned, macOS builds MUST store the runner key in `<data>/runner.key` (`0600`, `O_NOFOLLOW` inside the `0700` data directory) so upgrades do not break `LaunchAgent` access; migration to macOS Keychain is deferred until Apple Developer ID signing is enabled.
7. **Cross-platform packaging and unsigned release disclosure.** Native packaging (`scripts/package-byoc-runner.sh`) and GitHub Actions (`.github/workflows/byoc-runner-ci.yml`) produce `.zip` (Windows) and `.tar.gz` (Linux, macOS) archives with SHA-256 checksums, smoke-test the extracted binaries (including the Linux `ldd` headless check and `ui --no-open` security checks), and publish draft GitHub releases on `runner-v<version>` tags noting that Windows and macOS artifacts are unsigned until signing credentials are configured.

## Considered options

- **Approach A: Headless CLI binary plus a separate Tauri 2 desktop tray/GUI app.** Gives a native tray icon and installers, but doubles release artifacts per desktop OS and pulls WebKitGTK/Tauri packaging into `src-byoc/`. Rejected.
- **Approach B: Single zero-GUI binary with an embedded `127.0.0.1` web UI, `factory-runnerw.exe` Windows launcher, and per-user OS service.** One small binary per platform, fast Rust-only CI, zero Linux GUI shared-library dependencies, and identical operation on desktops and over SSH port forwarding. **Chosen.**
- **Approach C: Headless CLI binary plus a pure-Rust GUI (`egui`/`iced`).** Avoids WebView, but introduces an unused GUI stack and still splits headless and GUI distributions. Rejected.
- **macOS Keychain on unsigned binaries.** Breaks background `LaunchAgent` key reads on every binary replacement (`errSecInteractionNotAllowed`). Deferred until Developer ID signing is configured.

## Consequences

- **Good:** Both desktop owners and headless Linux operators install the exact same audited binary; CLI and UI cannot drift; CI validates formatting, Clippy, tests, packaging, loopback UI security, and zero Linux GUI dependencies on all three platforms.
- **Cost:** Desktop owners open the UI in their default browser rather than a dedicated window with a native OS tray icon; Windows and macOS owners see OS unsigned-binary prompts until code signing is added.
- **Follow-ups:**
  - Accept this ADR alongside [ADR 0007](0007-byoc-sessions-run-in-containers-on-a-rust-runner.md).
  - Enable code signing, notarization, and macOS Keychain migration once signing credentials are provisioned in GitHub Actions.

## Amendments

- 2026-12-10: Proposed alongside the runner distribution, embedded loopback UI, per-user service, and CI packaging implementation.

## References

- [ADR 0007](0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) · [ADR 0008](0008-runners-reach-the-factory-over-one-iroh-link.md) · [ADR 0009](0009-byoc-credentials-are-issued-on-demand-and-rotated.md) · [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md)
- [Runner checks](../live-proofs.md#runner-checks) · [CLI](../../src-byoc/runner/src/cli.rs) · [Packager](../../scripts/package-byoc-runner.sh)
- [C3b · Runner components](../architecture/diagrams/c3b-runner-components.md)
- [Threat model](../architecture/threat-model.md) · [GLOSSARY.md](../../GLOSSARY.md)
