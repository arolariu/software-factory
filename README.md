# Software Factory

A light, desktop-first portal for repository triage and Copilot task tracking. The Svelte workbench and its [Fastify API](docs/superpowers/specs/2026-11-26-internal-api-design.md) run in one Linux container. After signing in and connecting a repository, open the home page, choose the repository, and select **Sync** to load issues and pull requests. Task execution and repository writes remain disabled.

The design records are:

- the [architecture diagrams](docs/architecture/README.md);
- the [architecture decision records](docs/adr/);
- the [UI/UX vision](docs/ux/ui-ux-vision.md);
- the [glossary](GLOSSARY.md).

## Run locally

Use Node **24.22.3**, npm **12.2.3**, and the approved npm registry configured outside the repository. The build needs Bash (Git Bash on Windows); if running these commands from PowerShell, make sure Git Bash is available ahead of the Windows WSL `bash.exe` shim on `PATH`. Use `--ignore-scripts` to avoid native install hooks; the pinned SQLite package bundles its native binary.

```text
npm ci --ignore-scripts --strict-peer-deps
npm run check
npm test
npm run build
npm start
```

Open `http://127.0.0.1:3000`. With no identity configuration, `npm start` listens on loopback and creates the ignored `data` directory beside `dist` on first run. Set `FACTORY_DATA_DIR` to use a different existing private, writable directory, or set `PORT` to change the port. Container and configured identity deployments retain their `/data` default. `/healthz` checks schema readiness; `/api/build` returns artifact metadata.

### Configure delegated identity

#### Interactive hosted setup (preview)

Set `FACTORY_MANAGEMENT_MODE=1` and `FACTORY_PUBLIC_ORIGIN` to the instance's canonical HTTPS origin behind trusted ingress. Start with a fresh private `/data` directory and leave `FACTORY_IDENTITY_CONFIG_FILE` unset. Factory generates and retains its vault key in `/data/management-vault.key`. Protect that file separately from the stopped database backup pair; an existing vault cannot be opened without its matching key.

Set `FACTORY_GITHUB_CLIENT_ID` to the public Client ID of one GitHub App with device flow enabled. Factory uses this app for sign-in and explicit repository connection, but keeps their sessions and grants separate. Install the app on selected repositories with Issues and Pull requests read permissions. From a trusted interactive host terminal, run `podman exec -it <container> node dist/server/main.js setup-code`. Enter the resulting ten-minute code at `/setup`, then complete GitHub approval in the external browser. No pre-created account, OAuth client secret, or access token is needed.

Existing hosted previews can keep `FACTORY_GITHUB_PORTAL_CLIENT_ID` as a fallback. Keep the same sign-in Client ID to preserve the owner binding. `FACTORY_GITHUB_REPOSITORY_CLIENT_ID` is no longer used; reconnect repositories that were authorized with a different app.

To replace a claimed instance's public GitHub App, stop Factory and take a consistent database backup first. From a trusted interactive terminal, use the same release and data directory with `FACTORY_MANAGEMENT_MODE=1`, the existing `FACTORY_PUBLIC_ORIGIN` and `FACTORY_GITHUB_CLIENT_ID`, and set `FACTORY_GITHUB_REBIND_CLIENT_ID` to the new public ID. Run `node dist/server/main.js rebind-github-app` and approve in GitHub as the existing owner. Only an exact GitHub account match can switch the binding. After success, restart with the new `FACTORY_GITHUB_CLIENT_ID`, remove `FACTORY_GITHUB_REBIND_CLIENT_ID`, sign in again, and reconnect repositories. This procedure does not transfer ownership or change either GitHub App's installation.

Setup is owner-only. The preview UI can toggle new repository authorization and connect, reconnect, or disconnect a repository locally. Disconnect does not revoke upstream authorization. Browser-managed app replacement, the Windows installer and signing, and provider staging verification are not part of this preview. Legacy configured deployments use the mode below; populated legacy data cannot be claimed in preview mode.

#### Legacy file-configured mode

Leave `FACTORY_IDENTITY_CONFIG_FILE` unset for the sign-in-disabled foundation. To enable the identity API, use a canonical HTTPS public origin and mount a private JSON configuration and a separate raw 32-byte encryption key. Set `FACTORY_IDENTITY_CONFIG_FILE` to the JSON file's mounted path and `FACTORY_CREDENTIAL_KEY_FILE` to the key path (defaults to `/run/secrets/identity-key`). Do not put either file in the build context or commit it.

Stop the application before backing up `factory.sqlite` and `credentials.sqlite` as one consistent pair. Credential rotation crosses both databases, so two independent online snapshots can produce a grant that points to a missing vault entry. Restore both files from the same stopped backup before starting the application, and escrow the matching key separately.

The configuration has `publicOrigin`, a `github` array, and an optional `azureDevOps` object. Each GitHub entry has `hostname` (`github.com` or one explicit `<tenant>.ghe.com`), `label`, and `registrations` (`portal` required, `repository` and `copilot` optional). Each registration has `id`, `clientId`, `secret`, and an optional `scope` for GitHub. Use distinct applications per purpose; the repository GitHub App must be installed with Issues and Pull requests read permissions. Azure DevOps takes a single-tenant Entra `tenantId` and a delegated `registration`. Register `<publicOrigin>/auth/github/callback` and, when enabled, `<publicOrigin>/auth/azure-devops/callback` as exact callbacks. Verify entitlement and provider/org consent in staging before enabling real accounts. The signed-out browser shell does not initiate sign-in yet.

### Repository reads and Sync

`POST /api/connections/{id}/sync` queues read-only work and returns a `Location` receipt. Sync publishes a snapshot only after its entire source succeeds; a partial fetch never replaces existing rows. Reads page indexed SQLite rows and do not contact providers. Each source needs its own successful Sync within the 15-minute access window; reading Git data does not extend cached Azure Boards access. Restart retries interrupted read-only work only while its connection generation still matches.

Upstream scans are bounded to 20 pages per source. If a source exceeds the bound, it stays unavailable or retains its last complete authorized snapshot rather than publishing truncated data. Azure Boards work items are project scoped. GitHub CI uses the listed head revision; Azure DevOps CI and Copilot session discovery are reported as unavailable in this milestone. Provider behavior has been tested with offline fixtures, not a live tenant. Azure DevOps needs delegated Boards and Git read access.

## Check Copilot access

On a development host with dev dependencies installed, run `npm run build`, then run `bash scripts/check-copilot-access.sh` in an interactive terminal with `FACTORY_GITHUB_CLIENT_ID` set to the public Client ID of your device-flow-enabled GitHub App. Approve the new device code with the account you want to verify. The check uses only that freshly authorized token and calls the SDK's authentication and model discovery methods in a temporary runtime directory. It does not use existing CLI credentials, store the token, start a task, or send a prompt.

The result reports SDK authentication, model count, and models disabled by policy, not a personal plan name. A failed check or an empty model list does not prove an account has no Copilot subscription. [Organization seat details](https://docs.github.com/en/rest/copilot/copilot-user-management) are admin-only and not queried by Factory. The diagnostic entry point is not available in the production image.

On a hosted GitHub.com instance, `FACTORY_COPILOT_ACCESS=1` enables the opt-in Copilot section in Settings. Provide a writable temporary directory for the server user (normally `/tmp`); the SDK runs in an isolated temporary directory using the explicit Copilot grant, with no CLI-login or repository-grant fallback. Link Copilot through a separate device approval using the same GitHub App, then check the account's model catalog and quota. Account quota is reported as requests, not as an AI-credit balance. Missing quota, an unlimited allowance and a zero allowance are different states. The check never creates a session, sends a prompt or starts a cloud task.

Model prices appear in the SDK-reported unit per token batch only if the catalog and its pricing-unit response agree on the model. Prices are rates, not charges. Active Sessions can display the latest verified sample for a mapped task (nano-AI units and premium request cost reported separately). The task usage store has no live sampler yet; incomplete SDK credit totals do not appear as zero or get added to aggregate credits.

The supervised task worker can reserve and dispatch an exact requester/account/repository binding through an injected runtime. Where launch and account options are available, an open issue offers **Start task**. Retries reuse the original request, and the portal reports acceptance as queued rather than running. Its GitHub Cloud handshake requires worker readiness and a matching consumed-turn event; the SDK returning a message ID is not a delivery confirmation. Neither hosted nor desktop startup registers the cloud launcher. Enablement requires verified cloud entitlement, repository association, and correlated events on an approved disposable GitHub repository. No permission request is automatically approved.

### Verify one cloud dispatch

On a development host only, build Factory and choose an explicitly approved disposable **personal** GitHub.com repository containing a non-sensitive README. The GitHub App must be installed on that repository with the same Issues and Pull requests read permissions used by Factory. With the App's public Client ID in `FACTORY_GITHUB_CLIENT_ID`, run:

```bash
bash scripts/check-copilot-cloud.sh https://github.com/OWNER/REPOSITORY REPOSITORY_ID GITHUB_USER_ID
```

Use the canonical repository spelling and the immutable numeric GitHub IDs. The terminal asks you to confirm the repository and then approve a fresh device code. The trial verifies the repository ID, its owner, the App installation, and the SDK login before requesting one billable cloud session with a fixed README-summary prompt. It does not ask the agent to make or publish changes and does not auto-approve permission requests. On ambiguous delivery, inspect the printed session ID in GitHub before retrying.

A successful receipt proves the readiness and consumed-turn handshake for that run. If the SDK reports the matching GitHub Copilot URL, the receipt includes it so you can inspect the run. If the matching main-agent turn ends within the observation window, the trial also checks that session's usage RPC. `usage: null` means no verified sample was obtained, not zero usage or failed delivery. An observed sample reports nano-AI units and premium request cost separately. This trial does not prove remote stop, publication, or production enablement.

### Verify the portal on the same disposable repository

After confirming the CLI delivery trial, use the development build to start a fresh portal:

```bash
bash scripts/start-copilot-portal-trial.sh REPOSITORY_ID GITHUB_USER_ID
```

The command uses the public `FACTORY_GITHUB_CLIENT_ID`, asks for confirmation again, and prints an ephemeral loopback backend and setup code. Configure a separate local TLS reverse proxy for `https://factory-trial.localhost:3444` that listens only on `127.0.0.1`, preserves `Host`, and forwards to the printed backend. Use a certificate trusted by your browser. For example, with a trusted local Caddy CA:

```caddyfile
https://factory-trial.localhost:3444 {
    bind 127.0.0.1
    tls internal
    reverse_proxy 127.0.0.1:BACKEND_PORT
}
```

Pair at `/setup`, sign in, connect the approved repository, link Copilot, and select it as the default in Settings. Sync the repository and use **Start task** on an open disposable issue, or **Configure model** to select an enabled model and one of its published reasoning efforts. The adapter rechecks those options before dispatch. Unsupported or stale selections never fall back silently. Model settings persist with the queued request; custom instructions and branch overrides remain unavailable. The adapter checks both stored grants and the immutable repository ID, and only requests an issue review. Each start can consume Copilot quota.

Active Sessions shows **Open in GitHub Copilot** only when the runtime link is verified. **Check GitHub status** uses the [preview REST API](https://docs.github.com/en/rest/agent-tasks/agent-tasks#get-a-task-by-repo) and requires the App's **Agent tasks: Read** repository permission. When GitHub reports usage for the exact linked session, Factory shows that amount in AI credits or premium requests without adding it to the SDK sample. Missing or mismatched data is not zero, and this read never changes the Factory task state.

**Record outcome** appears only after GitHub reports a terminal task and a matching terminal session with a completion timestamp. It rechecks GitHub before recording the result locally, then refreshes Active Sessions. The action does not stop or archive anything on GitHub, and unverified evidence leaves the Factory task unchanged.

Ctrl+C drains Factory and removes its temporary database; it does not stop upstream sessions. This command never reads the existing preview database, and normal hosted and desktop startup leave the launcher disabled.

The portal's Active Sessions and Statistics screens distinguish an unavailable backend from a verified empty result. They do not discover sessions, launch work, or estimate unmeasured usage.

## Test coverage

Colocate `<module>.test.ts` with its production module. Run `npm exec -- playwright install chromium` once, then `npm run coverage`. The separate server and UI reports enforce 95% lines, statements, branches, and functions. The container smoke checks the built application, not the Bash helpers themselves.

`npm run check` uses the shared strict TypeScript settings for the server, Svelte, tests, and tooling, including declaration-file checks. The compiler is pinned to the newest stable release supported by `svelte-check`; see the [dependency baseline](docs/superpowers/specs/2026-11-26-npm-dependencies.md#exact-pins).

## Stage the Windows runtime

On Windows x64, use Git Bash and download `node-v24.22.3-win-x64.zip` from the [official Node release directory](https://nodejs.org/dist/v24.22.3/). Point `NPM_CONFIG_USERCONFIG` at the approved npm registry configuration outside the checkout, then run:

```bash
bash scripts/package-windows-sidecar.sh /path/to/node-v24.22.3-win-x64.zip /path/to/new-stage
```

The script checks the ZIP against the pinned SHA-256, builds committed `HEAD` with pinned npm, and stages only the executable, its license, compiled Factory files and production dependencies. It runs the packaged Node and SQLite against a fresh database before exposing the output. This is a staging directory, not an installer or a supervised desktop application.

The native vault-key component uses Windows user-scope DPAPI and refuses to replace a missing or invalid key for an existing vault. The native supervisor owns one child per data directory. It passes the key and per-launch channel token through anonymous pipes and stops the child when the supervisor exits. The child binds an ephemeral IPv4 loopback port and rejects direct browser requests. The Tauri window and its native proxy are not wired up yet.

On Windows, run `cargo test --locked --manifest-path src-tauri/vault-key/Cargo.toml` to test key protection. Set `FACTORY_TEST_WINDOWS_STAGE` to the staging directory created above, then run `cargo test --locked --manifest-path src-tauri/supervisor/Cargo.toml -- --include-ignored` to test start, stop, restart, and supervisor crash with the packaged Node executable.

## Verify the Linux image

Supply an npm config scoped to the approved registry outside this repository. The smoke script builds the `Containerfile` with Podman and tests non-root startup, replacement, and online SQLite backup/restore. `both` additionally loads the exact image into an already-running Rancher Desktop **Moby** engine through `rdctl`, without switching engines or invoking a Docker CLI. The Windows path uses the running Podman machine and the shared Windows drive. Do not point either test at a production engine.

```bash
bash scripts/container-smoke.sh podman "$npm_config_path"
bash scripts/container-smoke.sh both "$npm_config_path" --browser
```

`--browser` uses the pinned Chromium to check the Podman-hosted app at 1080 × 720. For deployment, provision host-local `/data` owned by UID/GID `1000:1000` with mode `0700`. The container accepts ext4, XFS, Btrfs, and ZFS mounts; network shares, memory-backed mounts, and unrecognized filesystems are rejected before SQLite opens. Update `.containerignore` when adding build inputs. See the [container specification](docs/superpowers/specs/2026-11-26-docker-image-design.md) for ingress and recovery requirements.

## BYOC runner (development)

`src-byoc/` is the Rust workspace of the [BYOC runner](docs/superpowers/specs/2026-11-29-byoc-runner-design.md). It holds the `factory-runner` building blocks and binary, the `factory-link` transport for the runner link, and the `byoc-proofs` proof program. Building and testing it needs:

- Rust 1.95 or later;
- a Docker-compatible engine;
- git 2.31 or later;
- on Linux, the OpenSSL 3 development files.

Run the format check, Clippy and the tests with Bash (Git Bash on Windows):

```bash
bash scripts/test-byoc.sh
```

The tests that need a container engine are ignored by default. To run them too, on `DOCKER_HOST` or else on the first engine that answers:

```bash
FACTORY_TEST_ENGINE=1 bash scripts/test-byoc.sh -- --include-ignored
```

The runner keeps its data in the per-user local data directory, or in `FACTORY_RUNNER_HOME`, which must be an absolute path. A `settings.json` file there can set `capacity` (1 to 256 sessions; without it, the capacity follows the cores, memory and free disk), `cpusPerSession` (0.5 to 64, 2 by default), `memoryGibPerSession` (1 to 256, 3 by default) and `mountPaths` (`native`, or `wsl-mnt` to mount `C:\x` as `/mnt/c/x`; by default `wsl-mnt` for Podman on Windows, and `native` for every other engine).

`factory-runner doctor` checks whether this computer can host sessions, and prints one `ok`, `warn` or `fail` line for each check: the data directory and `settings.json`; the container engine, and whether it can enforce the sessions' CPU, memory and process limits; git 2.31 or later; the cores, memory and free disk; the session image; and HTTPS to `ghcr.io` and `api.github.com`. Then it shows the capacity that the runner would report. `--build` builds the session image when it's missing, after pulling the Copilot base image (about 540 MB), and `--json` prints the report as JSON. The exit code is 0 when no check failed (a missing image is only a warning), 1 when any failed, and 2 on a usage error.

```bash
cargo run --locked --manifest-path src-byoc/Cargo.toml -p factory-runner -- doctor
```

### Proving the BYOC runner

`byoc-proofs` proves the design's [platform assumptions](docs/superpowers/specs/2026-11-29-byoc-runner-design.md#proofs-before-building-the-rest) with real engines, a real Copilot runtime and a disposable repository, and records a receipt for each proof. It's for development only. It needs:

- `FACTORY_GITHUB_CLIENT_ID`, the client ID (`Iv…`) of a GitHub App with the device flow and expiring user authorization tokens enabled, the Copilot Requests permission, and Contents: write on a disposable repository;
- on Windows, Podman and Rancher Desktop; on a Mac, Podman or Rancher Desktop; and a Linux computer or WSL distribution with Docker Engine or Podman;
- for Proof 5, a second network, such as a phone hotspot, and for its self-hosted relay scenario, `iroh-relay --dev` from `cargo install iroh-relay --version 1.5.0 --locked`, reachable from both computers on TCP 3340.

Run it from an interactive terminal. The script runs from the repository's root, so relative paths are relative to the root:

```bash
bash scripts/prove-byoc.sh run --proofs all --repo https://github.com/OWNER/DISPOSABLE \
  --receipt src-byoc/proofs/receipts/YYYY-MM-DD-windows-podman.json
bash scripts/prove-byoc.sh run --proofs 6 --engine npipe:////./pipe/docker_engine \
  --receipt src-byoc/proofs/receipts/YYYY-MM-DD-windows-rancher-desktop.json
```

- `--proofs` takes `all`, or numbers such as `1,4,9`, which run in that order.
- `--engine` takes an engine's endpoint, and the proofs use that engine alone. Without it, they use the first engine that answers: `DOCKER_HOST`, `CONTAINER_HOST`, then the platform's defaults. They use the runner's data directory and its `settings.json`.
- `--model` sets the sessions' model, and `--parallel` the numbers of sessions that Proof 7 runs at once (`3,6,9` by default).
- Proof 8 needs `--repo`. Before anything runs, you type `run proofs on OWNER/NAME` to let it push a branch there and delete it again.
- Every proof but 5 and 6 needs a Copilot grant, so before the first proof, the program shows a verification URL and a code: approve it with the account to test. Proof 10 asks for a second approval.

Proof 5 runs between two computers, or on one for its `same-computer` scenario, which `run` also runs by itself, in one process on loopback. Its other scenarios are `lan`, `internet`, `relay-n0` and `relay-self-hosted`. The `relay-*` scenarios take `--relay-only`, `relay-n0` uses n0's relays (the default `--relay`), and `relay-self-hosted` takes `--relay` with the relay's URL; a relay that contradicts the scenario is a usage error. The `same-computer` scenario binds to `127.0.0.1` alone. The listener writes its address beside its receipt, in `<receipt>.addr.json`, for the dialer's `--to`; it holds the listener's IP addresses, so don't commit it:

```bash
bash scripts/prove-byoc.sh link-listen --scenario lan --key-file "$HOME/byoc-listener.key" \
  --receipt src-byoc/proofs/receipts/YYYY-MM-DD-lan-listen.json
bash scripts/prove-byoc.sh link-dial --scenario lan --firewall-prompt no \
  --to src-byoc/proofs/receipts/YYYY-MM-DD-lan-listen.json.addr.json \
  --receipt src-byoc/proofs/receipts/YYYY-MM-DD-lan-dial.json
```

The dialer measures the link, then asks you to restart the listener: stop it with Ctrl+C, and run the same `link-listen` command again with the same `--key-file`, which keeps its ID. The restarted listener has a new port, so if it runs on another computer than the dialer, copy its new address file over the dialer's `--to`. The dialer reconnects within 5 minutes, to the same ID only, then tells the listener that it has finished, and both write their receipts.

The receipt file is a JSON array, rewritten after each proof. Each receipt has the proof's number and title, whether it passed, when it was observed, the platform, the evidence and the problem. A receipt never holds a token: one that holds a secret that the run has seen, or a string shaped like a GitHub token, is recorded as failed, without its evidence. Nor does it name the computer or its user: it says `<this computer>` for the computer's host name where it stands alone, in any case, and `~` for the home directory where it stands as a path (including Windows, WSL, MSYS and Docker Desktop forms). Still, search the receipts before committing them: `grep -REn 'gh[opusr]_[A-Za-z0-9]{20,}|github_pat_' src-byoc/proofs/receipts` should print nothing. The exit code is 0 when every selected proof passed, 1 when any failed, and 2 on a usage error.

Each prompt uses Copilot premium requests at the model's rate. Roughly:

| Proof | Takes about | Copilot use |
| --- | --- | --- |
| 1. The Rust SDK in a container | 5 minutes, plus the image's first pull | 1 session, 1 prompt |
| 2. Token refresh | 60 to 80 minutes: it waits up to 75 minutes for the runtime to refresh its token | 2 sessions, 3 prompts |
| 3. Hooks fail closed | 10 minutes | 2 sessions, 2 prompts |
| 4. Resuming in a new container | 5 minutes | 1 session, 1 prompt |
| 5. iroh paths | 10 minutes for each scenario | None |
| 6. Engines | 15 minutes, most of it bind-mount I/O | None |
| 7. One account in parallel | Up to 10 minutes for each number of sessions | 1 prompt for each session: 18 with `3,6,9` |
| 8. Safe git | 5 minutes | None: git makes the commit in the container |
| 9. Pinned MCP tools | 5 minutes | 1 session, 1 prompt |
| 10. A runner's Copilot grant | 10 minutes, and a second approval | 2 sessions, 2 prompts |
