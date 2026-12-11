# BYOC runner distribution, OS service, and embedded local UI

**Status:** Approved (2026-12-10). Extends [BYOC runner](2026-11-29-byoc-runner-design.md) and proposes amending [ADR 0007](../../adr/0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) to lift the earlier non-goals around a runner GUI and OS service installation. Uses terms from the [glossary](../../../GLOSSARY.md).

## Intent and why

The BYOC runner (`factory-runner`, under `src-byoc/`) currently builds as a workspace crate exposing only `factory-runner doctor`, with no release packaging, no OS background lifecycle, no pairing/run commands, and no visual interface.

The goal of this design is to turn `src-byoc/` into a cross-platform installable binary for **Windows x64**, **macOS arm64**, and **Linux x64** that works equally well for two audiences:

- **Technical owners and automation (including headless Linux servers):** can install, configure, pair, and run the runner purely programmatically via CLI subcommands and `settings.json`, with zero GUI or desktop library dependencies.
- **Non-technical desktop owners:** can launch the exact same binary, get a simple local GUI in their browser to connect the runner to a Software Factory instance, check host readiness, adjust resource limits, and turn on quiet background execution that starts automatically on login/wake.

Both modes drive the exact same core logic, `settings.json`, OS key store, and pairing state so CLI and GUI never diverge.

**Scope boundary (owner's decision):** this work covers the **runner side and CI/release publishing inside `src-byoc/`** first. Implementing the factory-side `factory-gateway`, pairing HTTP routes (`POST /api/runners/pairings`, etc.), and `Settings › Runners` portal UI in `src/server/` and `src/web/` is a separate follow-on slice. The runner implements the pairing and link client contract over `factory-link` now so it is ready to connect as soon as the factory gateway lands, and tests verify the link end-to-end against an in-process mock `factory-link` gateway.

## Goals, non-goals, and anti-goals

### Goals

- **Self-contained distribution per target:** `factory-runner` for `x86_64-pc-windows-msvc`, `aarch64-apple-darwin`, and `x86_64-unknown-linux-gnu` (plus a tiny companion `factory-runnerw.exe` Windows-subsystem launcher inside the Windows `.zip` so background tasks and double-click launches never flash a console window), with zero desktop/WebView/GTK shared library dependencies so the exact same Linux binary runs on headless servers.
- **Dual-mode control (CLI + embedded local web UI):** every configuration, readiness, pairing, and background-service operation works identically from the CLI and from an embedded `127.0.0.1` web UI.
- **Quiet background execution + start on login/wake:** per-user OS background service installation (`Windows Scheduled Task`, `macOS LaunchAgent`, `Linux systemd --user`) requiring no administrator/root privileges.
- **Pairing-ticket connection flow:** keeps [ADR 0008](../../adr/0008-runners-reach-the-factory-over-one-iroh-link.md)'s single-use pairing ticket over `factory-link` (iroh), avoiding URLs, open ports, or credentials on the wire.
- **Automated cross-platform CI and release artifacts:** native GitHub Actions builds, tests, smoke checks, and draft release archives with SHA-256 checksums on `runner-v<version>` tags.

### Non-goals

- **Factory-side gateway, pairing API, and portal `Settings › Runners` UI** (follow-on slice in `src/server/` and `src/web/`).
- **BYOC session dispatch, loadout materialization, MCP shim, and full run execution loop** (covered by [BYOC runner](2026-11-29-byoc-runner-design.md) slices 4–6; this design builds the pairing, link connection, heartbeat, and control skeleton that session execution plugs into).
- **Native system tray icon or Tauri/Electron wrapper** (explicitly rejected by choosing Approach B).
- **Runner auto-update** and **code signing / notarization** *(designer's call, matching [desktop-ci.yml](../../../.github/workflows/desktop-ci.yml) and issue #35's deferred signing decision)*: both Windows and macOS draft releases ship unsigned with SHA-256 checksums and clear release-note notices until protected signing credentials are configured in GitHub Actions.
- **Shared or multi-owner runners** ([ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md): one owner per factory, one factory per runner).

### Anti-goals

Any of the following is a failure even if the binary builds:

- **Broken headless Linux execution:** the Linux binary failing to start on a minimal server without X11, Wayland, GTK, WebKitGTK, or D-Bus Secret Service.
- **Network-exposed local UI or control API:** listening on any interface other than `127.0.0.1`, or accepting requests from foreign `Host`/`Origin` headers (DNS rebinding or CSRF per [threat-model.md](../../architecture/threat-model.md)).
- **Secrets on disk or in browser/logs:** the pairing ticket's one-time secret written to disk, logs, or API responses; or the runner's Ed25519 private key sent to the browser, written to `pairing.json`, or logged.
- **CLI/GUI drift:** GUI writing a different config schema, performing different validation, or maintaining separate state from the CLI.
- **Feature flags or stub switches:** violating [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md). Unpaired or unreachable states come from real preconditions, never flags.

## Constraints

- **Rust workspace conventions (`src-byoc/`):** edition 2024, Rust `1.95.0`, exact `=x.y.z` dependency pins in `src-byoc/Cargo.toml`, `cargo … --locked`, unit tests in sibling `tests.rs` modules. `unsafe_code = "forbid"` remains enforced on `runner` and `link` (if any OS API needs FFI, isolate it in a tiny dedicated crate or prefer safe crates such as `keyring` 4.x).
- **Targets:** `x86_64-pc-windows-msvc`, `aarch64-apple-darwin`, `x86_64-unknown-linux-gnu` — built natively on matching GitHub Actions runners (`windows-2025`, `macos-15`, `ubuntu-22.04`).
- **Repository automation:** Bash scripts only (`scripts/*.sh`), no PowerShell automation scripts.
- **Visual language:** the embedded local web UI follows [DESIGN.md](../../../DESIGN.md) tokens (`Production Proof` palette, typography, radii, and spacing) with zero external network fetches (no CDN fonts, icons, or scripts).
- **ADR alignment:** implementation adds a short `proposed` ADR amending [ADR 0007](../../adr/0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) to allow the embedded loopback UI and per-user OS background service, and updates [docs/adr/README.md](../../adr/README.md) and [c3b-runner-components.md](../../architecture/diagrams/c3b-runner-components.md).

## Approaches

Three ways to build this inside `src-byoc/` were considered:

| Approach | Shape | Trade-offs | Outcome |
| --- | --- | --- | --- |
| **A. Headless CLI binary + Tauri 2 tray/GUI app** | Two binaries per desktop OS: standalone zero-GUI `factory-runner` plus a thin Tauri 2 tray app packaged as NSIS `.exe`, `.dmg`, and `.AppImage` (reusing `src-tauri/` patterns). | Best native desktop feel (tray icon + double-click installers), but doubles artifacts per platform and brings WebKitGTK/Tauri build complexity into `src-byoc/`. | Not chosen. |
| **B. Single `factory-runner` binary + embedded `127.0.0.1` web UI + OS service** | One zero-GUI Rust binary per platform with static HTML/CSS/JS embedded via `include_str!`, served on `127.0.0.1` on demand, plus per-user OS background service registration (`service install`). | Literally one small binary per platform, fast Rust-only builds, zero Linux GUI shared-library dependencies, works identically on desktop and over SSH port forwarding. Opens in the user's browser instead of a dedicated window and has no OS tray icon. | **Chosen by the owner.** |
| **C. Headless CLI binary + pure-Rust native GUI (`egui`/`iced`)** | Separate pure-Rust rendered desktop window + headless CLI binary. | 100% Rust with no WebView, but introduces a new GUI framework unused elsewhere in the repo, still needs separate OS installer packaging, and still splits Linux headless vs GUI binaries. | Rejected. |

**Why Approach B fits:** the owner wants one cross-platform binary published from `src-byoc/` that works both headlessly on servers and via a simple GUI for non-technical users without multiplying desktop packaging pipelines.

## Design

### 1. Binary entry behavior and CLI surface

`factory-runner` exposes a unified CLI where every GUI action maps 1:1 to a CLI subcommand:

| Invocation | Behavior |
| --- | --- |
| `factory-runner` (no arguments) | *(Designer's call)* When a desktop browser environment is present (Windows/macOS interactive session, or Linux with `DISPLAY`/`WAYLAND_DISPLAY`) and stdout is not redirected by a non-interactive pipe, launches `ui` and opens the default browser. On headless hosts or piped invocations, prints concise CLI usage and exits `2`. |
| `factory-runnerw.exe` *(Windows only, owner's decision)* | Tiny `#![windows_subsystem = "windows"]` companion launcher in the Windows `.zip` that spawns sibling `factory-runner.exe` with `CREATE_NO_WINDOW` (forwarding arguments, or defaulting to `ui` when double-clicked with no arguments). Keeps `factory-runner.exe` as a normal console binary with clean stdout/stderr/piping while ensuring zero console flash for background tasks and double-click launches. |
| `factory-runner doctor [--build] [--json]` | Existing readiness check: data dir, settings, container engine, cgroup limits, host git, CPU/RAM/disk capacity, session image (building when `--build` is set), and network reachability. |
| `factory-runner config show [--json]` | Prints effective settings, explicit overrides in `settings.json`, and the file path. |
| `factory-runner config set [--capacity <N\|auto>] [--cpus-per-session <F\|auto>] [--memory-gib-per-session <N\|auto>] [--mount-paths <native\|wsl-mnt\|auto>]` | Validates through `Settings` rules, atomically writes `settings.json`, and notifies a running `factory-runner run` daemon to reload. |
| `factory-runner config reset` | Removes `settings.json` (reverting to defaults) and notifies a running daemon. |
| `factory-runner pair <ticket> [--name <runner-name>] [--json]` | Validates the ticket, ensures the runner Ed25519 key exists in the key store, dials the gateway over `factory-link`, presents the one-time secret, writes `pairing.json` on acceptance, and notifies a running daemon to connect. Defaults `--name` to the host's sanitized hostname. |
| `factory-runner unpair [--json]` | Notifies the running daemon (or dials briefly if paired and reachable) to cleanly close the link, removes `pairing.json`, deletes the runner key from the key store, and stops active sessions. Succeeds locally even if the factory is unreachable (so an owner can always reset a host). |
| `factory-runner status [--json]` | Reports runner version, data dir, public endpoint ID (when paired), key-store backend, pairing metadata, OS service status, and live daemon state (running/stopped, link state, path kind direct/relay, reported capacity, last error). |
| `factory-runner run` | Long-running foreground worker process (also the target invoked by the OS background service). Acquires `<data>/runner.lock`, starts the private local control endpoint, and maintains the `factory-link` connection and heartbeats when paired. |
| `factory-runner service install [--in-place]` | Installs the binary into the stable per-user bin path (unless `--in-place`), registers the per-user OS background service for start-on-login/wake, and starts it. |
| `factory-runner service uninstall` | Stops and removes the OS background service registration (keeps `<data>` and pairing state unless the owner explicitly runs `unpair`). |
| `factory-runner service start \| stop \| restart \| status [--json]` | Controls and inspects the OS background service. |
| `factory-runner ui [--port <u16>] [--no-open]` | Starts the embedded loopback web UI on `127.0.0.1` (`--port 0` ephemeral by default), prints the authenticated loopback URL to stdout when `--no-open` is passed (for SSH port forwarding), and opens the default browser otherwise. Runs until `Ctrl+C` or `POST /api/shutdown`; exiting `ui` never stops the background `run` service. |

### 2. Local data directory, key store, and daemon control

All runner state lives under the existing data directory resolved by `paths::data_dir()` (`FACTORY_RUNNER_HOME` if set, otherwise the OS per-user local data directory, `0700` on Unix):

| File | Contents | Security rule |
| --- | --- | --- |
| `settings.json` | Optional resource/mount overrides (`capacity`, `cpusPerSession`, `memoryGibPerSession`, `mountPaths`). | Atomic write (`settings.json.tmp` in the same dir → `sync_all` → rename). Never holds secrets. |
| `pairing.json` | Non-secret pairing metadata: `version`, `instanceName`, `runnerName`, `gateway: LinkAddr`, `pairedAt`, `state` (`"needs_copilot"` \| `"paired"`). | Atomic write. Never stores the pairing ticket secret or runner private key. |
| `runner.lock` | Exclusive advisory OS file lock held by `factory-runner run`. | Prevents two `run` daemons from sharing one data dir. |
| `control.json` | Written by `factory-runner run` on startup: `{ "pid": u32, "addr": "127.0.0.1:<port>", "token": "<64-hex>" }`. | Mode `0600` on Unix (created with `O_NOFOLLOW` / private permissions); on Windows, relies on the inherited user-profile ACL under `%LOCALAPPDATA%` (operators setting `FACTORY_RUNNER_HOME` on Windows must point it at a user-private directory). Removed on clean shutdown; stale files detected when connecting fails. |
| Runner Ed25519 key | 32-byte iroh secret key (`factory_link::generate_secret()`). | Stored in the OS key store; never serialized into logs, `pairing.json`, or UI responses. |

#### Runner key store policy

- **Windows x64:** Windows Credential Manager (via `keyring` native Windows store, scoped by canonical data-directory SHA-256 identity so multiple `FACTORY_RUNNER_HOME` dirs in tests never collide).
- **macOS arm64 *(owner's decision)*:** `<data>/runner.key` created with mode `0600` (and `O_NOFOLLOW`) inside the `0700` data directory while macOS builds ship unsigned. Replacing an unsigned binary changes its ad-hoc CDHash and breaks macOS Keychain item ACLs for background `LaunchAgent` processes (`errSecInteractionNotAllowed`); once Apple Developer ID signing is configured, signed macOS builds can migrate to macOS Keychain.
- **Linux x64:** Secret Service (via `keyring` `zbus-secret-service-keyring-store`) when a D-Bus Secret Service session is available. If Secret Service is unavailable (the normal case on headless Linux servers), falls back to `<data>/runner.key` created with mode `0600` (and `O_NOFOLLOW`) containing the 32-byte key.
- **No silent downgrade:** if a key already exists in one backend, loading reads that backend and surfaces a clear error if locked/unreadable rather than generating a second key silently. `status` and `ui` show which backend is active (`os-keyring` vs `file-0600`).
- Key bytes in memory use `Zeroizing<[u8; 32]>`.

#### Local control channel between `run`, CLI, and `ui`

When `factory-runner run` is active, it binds a loopback-only HTTP control server on `127.0.0.1:0` requiring `Authorization: Bearer <token>` (constant-time comparison against `<data>/control.json`) and valid loopback `Host`.

- `status` and `ui` read live state (connected / reconnecting / waiting for Copilot approval / offline / unpaired, direct vs relay path, last heartbeat, effective capacity, last connection error) from the daemon when reachable; when no daemon is running, they report `daemon: stopped` and still read `settings.json`, `pairing.json`, and `service status` directly.
- `config set`, `config reset`, `pair`, and `unpair` persist their changes first, then send `POST /control/reload` (or `POST /control/unpair`) to the daemon if running so the background worker applies changes immediately without manual restart.

### 3. Pairing ticket format and runner-link protocol (runner side)

The runner uses `factory-link` (`ALPN = b"software-factory/runner-link/1"`) and speaks newline-delimited JSON-RPC 2.0 over **one bidirectional QUIC stream per connection** (`LinkConnection::open`), with a 1 MiB maximum frame size (matching [threat-model.md](../../architecture/threat-model.md) B7.5). Both directions multiplex requests, responses, and notifications on that stream by JSON-RPC `id` *(designer's call)*.

- **Canonical host metadata *(designer's call)*:** `platform` is `"windows" | "macos" | "linux"` and `arch` is `"x64" | "arm64"`, matching `scripts/desktop-targets.json` and portal display expectations.

- **Ticket format *(designer's call)*:** `sf-pair-1.<base64url-nopad(utf8-json)>`, where the JSON payload is:
  ```json
  {
    "v": 1,
    "gateway": {
      "id": "<iroh-endpoint-id>",
      "direct": ["127.0.0.1:41234"],
      "relay": "https://relay.example.com"
    },
    "secret": "<single-use-secret>",
    "instanceName": "My Software Factory"
  }
  ```
  - `gateway` reuses `factory_link::LinkAddr` directly; `instanceName` is optional (defaults to short gateway ID).
  - Parser rejects unknown prefixes/versions, missing/empty `secret`, invalid `gateway.id`, empty `direct` with `relay: null`, or tickets exceeding 4 KiB before touching the network.
  - The ticket string and its `secret` field are wrapped in `Zeroizing<String>` and never logged or persisted.

- **Pairing exchange (`factory-runner pair`):**
  1. Refuse if already paired (instruct the owner to `unpair` first) so an accidental paste never silently replaces an active pairing.
  2. Parse and validate the ticket; choose `RelayChoice` from `ticket.gateway.relay` (`RelayChoice::Url(url)` if present, else `RelayChoice::None`).
  3. Generate a fresh 32-byte runner key in memory (persisted to the key store only after the gateway accepts, or deleted on failure — no orphan keys on failed pairing).
  4. Bind `LinkEndpoint` and dial `ticket.gateway` with a bounded connect/handshake timeout (15 s).
  5. Send JSON-RPC request `pair.claim` with `{ "secret", "runnerName", "platform", "arch", "version", "protocolVersions": [1] }`.
  6. On success (`{ "instanceName", "runnerId", "state": "needs_copilot" | "paired" }`), persist the key to the key store, write `pairing.json` atomically, close the pairing connection cleanly, and notify any running `run` daemon to reload and connect.
  7. On refusal (`LinkError::Refused`, expired/invalid secret error, or timeout), return a clear user-facing error without writing `pairing.json` or leaving a key behind.

- **Runner-initiated unpair (`factory-runner unpair`, *designer's call*):**
  - If paired, makes a best-effort attempt (via the running daemon if connected, or a short 5 s dial otherwise) to send JSON-RPC request `runner.unpair` (`{ "runnerId" }`) so the factory can immediately revoke the runner key and rotate its BYOC grant per [ADR 0009](../../adr/0009-byoc-credentials-are-issued-on-demand-and-rotated.md).
  - Whether or not the factory is reachable, removes `pairing.json`, deletes the runner key from the key store, and tells any running daemon to return to `unpaired` idle state (surfacing a note when the remote notification could not be delivered so the owner knows to click **Unpair** in Settings › Runners if needed).

- **Background worker loop (`factory-runner run`):**
  - If unpaired, idles cleanly with the local control endpoint active until paired.
  - When paired, binds `LinkEndpoint` with the stored runner key, dials `pairing.gateway` using `factory_link::backoff` (1 s → 30 s cap) on disconnect, and on each connection:
    1. Sends JSON-RPC request `hello` (`runnerId`, `runnerName`, `version`, `platform`, `arch`, `protocolVersions: [1]`, `capacity`).
    2. Awaits JSON-RPC response `welcome` (`{ "protocolVersion", "pairingState", "heartbeatIntervalSecs" }`). Updates `pairing.json` if `pairingState` changed (`needs_copilot` ↔ `paired`).
    3. Sends JSON-RPC request `heartbeat` every `heartbeatIntervalSecs` (default 30 s) with recomputed capacity (`capacity::probe` + current `Settings`) and current `LinkConnection::path()` (`"direct" | "relay"`). If the `heartbeat` response includes an updated `pairingState`, persists it to `pairing.json`.
    4. Handles factory-pushed notifications on the same stream:
       - `pairing.updated` (`{ "state": "needs_copilot" | "paired" }`): updates `pairing.json` live (so completing Copilot device-flow approval or grant expiry reflects immediately in `status` and `ui`).
       - `runner.unpaired`: immediately wipes `pairing.json` and the runner key, closes the link, and stops reconnecting.
    5. **Destructive-reset guardrail *(designer's call)*:** QUIC close code `NOT_ALLOWED` (`LinkError::Refused`) is reserved strictly for revoked/unpaired keys and triggers the same local wipe as `runner.unpaired`. Protocol-version mismatches (`UNSUPPORTED_PROTOCOL`) and transient factory/gateway errors MUST return JSON-RPC error responses — never `NOT_ALLOWED` — so the runner keeps its pairing intact and surfaces an actionable error (`update required` or backoff retry) instead of wiping local credentials.
  - Session lease handling plugs into this same stream dispatcher in the follow-on BYOC run slice; unknown methods return JSON-RPC `-32601 Method not found`.

### 4. OS background service and start-on-login (`factory-runner service`)

All three platforms install at **per-user scope** (no admin/sudo prompt):

| Platform | Default installed binary path | Background / login-start mechanism |
| --- | --- | --- |
| **Windows x64** | `%LOCALAPPDATA%\factory-runner\bin\factory-runner.exe` and `factory-runnerw.exe` | Per-user Scheduled Task (`SoftwareFactoryRunner`) created via Task Scheduler XML (`schtasks /Create /XML ...`): triggers on **Logon** (current user) and **SessionUnlock** (covers wake from sleep when resuming desktop), `Hidden = true`, `RestartOnFailure`, `ExecutionTimeLimit = PT0S`, `DisallowStartIfOnBatteries = false`, running `"%LOCALAPPDATA%\factory-runner\bin\factory-runnerw.exe" run` (silent `GUI`-subsystem wrapper invoking `factory-runner.exe run` with `CREATE_NO_WINDOW`). |
| **macOS arm64** | `~/Library/Application Support/factory-runner/bin/factory-runner` | Per-user LaunchAgent at `~/Library/LaunchAgents/dev.arolariu.softwarefactory.runner.plist` (`RunAtLoad = true`, `KeepAlive = { SuccessfulExit = false }`, `ProcessType = Background`, logs under `~/Library/Logs/factory-runner/`), managed via `launchctl bootstrap gui/<uid>` / `bootout` / `kickstart`. |
| **Linux x64** | `~/.local/bin/factory-runner` | Per-user systemd unit at `~/.config/systemd/user/factory-runner.service` (`ExecStart=<bin> run`, `Restart=on-failure`, `RestartSec=5`, `WantedBy=default.target`), managed via `systemctl --user daemon-reload`, `enable --now`, `disable --now`. *(Designer's call)* During `service install`, checks `loginctl show-user <user> -p Linger` when `loginctl` is present; if `Linger=no`, attempts `loginctl enable-linger <user>` once and, if polkit denies it, completes install with a clear warning explaining that on headless servers the service runs only while a session is active unless an admin runs `sudo loginctl enable-linger $USER` or supervises `factory-runner run` directly. When `systemd --user` is absent entirely (e.g. minimal containers), `service install` fails with an actionable message pointing to `factory-runner run`. |

- Installing from a temporary location (such as Downloads) copies the running executable (and on Windows, the sibling `factory-runnerw.exe` if present next to it) to the stable per-user path (atomically replacing any older copy after stopping the service) unless `--in-place` is passed.
- The service implementation is split behind a platform trait (`ServiceManager`) so unit tests verify manifest/XML/plist/unit generation and state transitions deterministically on every OS without mutating the test host's real Task Scheduler, LaunchAgents, or systemd.

### 5. Embedded loopback web UI (`factory-runner ui`)

A single-page static app (HTML + CSS + vanilla ES module JS, embedded in `factory-runner` via `include_str!`) served exclusively on `127.0.0.1`.

#### Visual layout (styled with [DESIGN.md](../../../DESIGN.md) tokens)

```text
Software Factory Runner · v0.1.0                         [● Service running · Not paired]
─────────────────────────────────────────────────────────────────────────────────────────
Connection
  Paste a pairing ticket from Software Factory (Settings › Runners):
  [ sf-pair-1:...                                      ]  Name [ my-workstation ]
  [ Connect runner ]
  (When paired: Paired with <instance> as "my-workstation" · Key <id> · [ Unpair ])

Background Service
  [✓] Run quietly in background and start on login        Status: Running   [ Restart ]

Host Readiness (Doctor)                                   [ Re-check ]  [ Build image ]
  ok   engine     Podman 5.x (API 1.47)
  ok   git        2.47.1
  ok   resources  8 cores, 32 GiB RAM, 120 GiB free → Capacity: 4 sessions
  warn image      Session image not built yet

Settings (settings.json)                                  [ Reset defaults ]   [ Save ]
  Capacity override    [ auto (4) ]       CPUs per session     [ 2.0 ]
  Memory per session   [ 3 ] GiB          Mount path style     [ auto ▾ ]
```

- When paired in `needs_copilot` state, the Connection card shows an amber banner (`question-amber` / `question-ink`): *"Connected to `<instance>` — finish approving Copilot for this runner in Software Factory (Settings › Runners)."*
- When the daemon is offline or reconnecting, the Connection card shows the link state and last connection error in plain language (never raw secrets or stack traces).
- `Build image` streams/waits with a busy indicator and re-renders the `doctor` checks on completion.
- `Settings` validates inline and displays exact field errors returned by `Settings`.

#### Security controls (aligned with [threat-model.md](../../architecture/threat-model.md))

1. **Loopback only:** binds strictly to `127.0.0.1:<port>` (default `0`, ephemeral).
2. **DNS rebinding guard (B1.5):** every request must carry a `Host` header exactly matching `127.0.0.1:<port>` or `localhost:<port>`; all others receive `403`.
3. **One-time launch authentication:** on start, generates a 256-bit random `launch_token`, a 256-bit `session_id`, and a 256-bit `csrf_token`. Opens `http://127.0.0.1:<port>/auth?token=<launch_token>`. `GET /auth` verifies `launch_token` in constant time, burns it (single-use; `--no-open` prints the same URL once; if the owner needs a fresh URL they restart `ui`), sets `Set-Cookie: sf_runner_ui=<session_id>; HttpOnly; SameSite=Strict; Path=/`, and responds `303 See Other` to `/` so the launch token is never retained in browser history or `Referer`.
4. **CSRF + Origin checks (B1.1):** every `/api/*` request requires the valid `sf_runner_ui` cookie; every mutating request (`POST`, `PUT`, `DELETE`) additionally requires an `Origin` header matching `http://127.0.0.1:<port>` (or `http://localhost:<port>`) and `X-CSRF-Token: <csrf_token>`. `GET /api/state` returns the `csrfToken` to the authenticated page.
5. **Browser hardening (B1.2, B1.4):** every response sets:
   - `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`
   - `X-Content-Type-Options: nosniff`
   - `Referrer-Policy: no-referrer`
   - `Cache-Control: no-store`
   - All dynamic text in the UI is rendered via `textContent` / DOM builders, never `innerHTML`.
6. **Secret hygiene:** `GET /api/state` never returns private keys, control tokens, or pairing secrets. `POST /api/pair` reads the ticket from a JSON request body (never query strings) and zeros it after use.

### 6. Cross-platform CI and release publishing

- **Packaging script:** `scripts/package-byoc-runner.sh` (Bash, runnable locally and in CI):
  - Accepts `<target> <output-dir>` (defaults to native target and `src-byoc/target/release-package`).
  - Verifies the host OS/arch matches `<target>`.
  - Runs `cargo build --release --locked --manifest-path src-byoc/Cargo.toml --bin factory-runner --target <target>` (and on Windows, also builds `--bin factory-runnerw`).
  - Stages a clean archive containing `factory-runner` (or `factory-runner.exe` + `factory-runnerw.exe` on Windows) and a concise `README.txt` with quick-start CLI, headless server, and UI instructions:
    - Windows x64: `factory-runner-<version>-x86_64-pc-windows-msvc.zip`
    - macOS arm64: `factory-runner-<version>-aarch64-apple-darwin.tar.gz`
    - Linux x64: `factory-runner-<version>-x86_64-unknown-linux-gnu.tar.gz`
  - Computes and writes the per-target `.sha256` file.
- **GitHub Actions workflow:** `.github/workflows/byoc-runner-ci.yml`:
  - **Triggers:** `pull_request`, `push` to `main`, `push` of `runner-v*` tags, and `workflow_dispatch`.
  - **Quality & test matrix (`ubuntu-22.04`, `windows-2025`, `macos-15`, Rust `1.95.0`):**
    - `cargo fmt --manifest-path src-byoc/Cargo.toml --all -- --check`
    - `cargo clippy --locked --manifest-path src-byoc/Cargo.toml --workspace --all-targets -- -D warnings`
    - `cargo test --locked --manifest-path src-byoc/Cargo.toml --workspace`
  - **Package & smoke matrix (`x86_64-unknown-linux-gnu`, `x86_64-pc-windows-msvc`, `aarch64-apple-darwin`):**
    - Runs `bash scripts/package-byoc-runner.sh <target> "$RUNNER_TEMP/byoc-package"`.
    - Extracts the produced archive into a clean temp dir with an isolated `FACTORY_RUNNER_HOME` and verifies:
      - `factory-runner --version` (and on Windows, confirms `factory-runnerw.exe` is present in the archive and forwards `--version` cleanly)
      - `factory-runner config show --json` and `config set`/`reset`
      - `factory-runner doctor --json` (valid JSON report, expected check names)
      - `factory-runner ui --no-open` starts on loopback, rejects a foreign `Host` header (`403`), exchanges the launch token, and serves `/api/state` and `/`.
      - On Linux, verifies `ldd factory-runner` has **no** GTK, WebKit, X11, or Wayland shared library dependencies (enforcing the headless anti-goal).
    - Uploads the archive and `.sha256` as workflow artifacts.
  - **Draft Release job (only on `runner-v<version>` tags):**
    - Verifies the tag version matches `src-byoc/runner/Cargo.toml`.
    - Downloads all three packaged artifacts, combines `SHA256SUMS.txt`, and creates a draft GitHub Release via `gh release create --draft` noting that Windows and macOS artifacts are unsigned development builds until code-signing credentials are configured.

### 7. Verification and acceptance criteria

The work is done when:

1. All unit and integration tests pass via `bash scripts/test-byoc.sh` on Windows x64, macOS arm64, and Linux x64 (`cargo fmt --check`, `cargo clippy -D warnings`, `cargo test --locked`).
2. **Pairing & link integration tests** (using an in-process mock `factory-link` gateway over real loopback QUIC) pass for:
   - valid pairing ticket → `needs_copilot` → `run` connects, sends `hello`, receives `welcome` (`paired`), sends `heartbeat` with capacity;
   - invalid/expired secret → gateway refuses, no `pairing.json` or key left on disk;
   - `runner.unpaired` from gateway → runner clears pairing state and key and stops reconnecting;
   - local `unpair` while gateway is offline → clears local state cleanly;
   - reconnect after gateway restart with backoff.
3. **Security tests** for `ui` and the local control server pass: foreign `Host` rejected (`403`), unauthenticated `/api/*` rejected (`401`), single-use launch token rejected on second use, missing/mismatched `Origin` or `X-CSRF-Token` rejected (`403`), canary secret scan proves neither the pairing secret nor the runner private key appears in `pairing.json`, `settings.json`, logs, or `/api/state`.
4. **Key store tests** cover OS keyring and Linux `0600` headless fallback (and no silent downgrade).
5. **Service manager tests** validate Windows Task Scheduler XML, macOS LaunchAgent plist, and Linux `systemd --user` unit generation, `--in-place` vs stable-path install, and clean error reporting when `systemd --user` is absent.
6. **CI packaging smoke tests** pass on all three targets, including the Linux `ldd` check confirming zero GUI shared-library dependencies.
7. **Docs updated:** proposed ADR amending ADR 0007, `docs/adr/README.md`, and `docs/architecture/diagrams/c3b-runner-components.md`.

## What's left to the builder

- Crate layout inside `src-byoc/` (for example whether key storage lives in a sibling workspace crate `src-byoc/key-store` to keep `unsafe` isolated if needed, or directly inside `runner` via `keyring`).
- Exact HTTP server crate for the loopback UI and control server (for example `hyper` + `http` + `http-body-util` matching `src-tauri/`, or `axum`), pinned to exact `=x.y.z` versions in `src-byoc/Cargo.toml`.
- Exact browser-launch helper implementation per platform (`cmd /c start` / `open` / `xdg-open` or a pinned small crate such as `open`).
- Exact polling interval for the UI to refresh `/api/state` (e.g. 3–5 s while visible, paused when tab is hidden) and exact DOM structure within [DESIGN.md](../../../DESIGN.md) tokens.
- Exact Windows Task Scheduler XML attributes, LaunchAgent log rotation, and `systemd --user` restart backoff values within the behavior defined above.
