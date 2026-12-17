# Operating Software Factory

Run one factory process per data directory. The browser can be closed, but the
server must be running to advance runs and scheduled jobs. Never share a live
SQLite directory between installations.

## Local server

Follow the [quick start](../README.md#quick-start). `npm start` runs the compiled
server on IPv4 loopback, not a development watcher. Keep the same settings in the
second terminal when issuing a setup code.

| [Startup setting](../src/server/main.ts) | Use |
|---|---|
| `PORT` | TCP port, default `3000`. The default local origin uses this port. |
| `FACTORY_DATA_DIR` | Local default: `data/` next to `dist/`. An explicit directory must already exist, be private and be writable. |
| `FACTORY_PUBLIC_ORIGIN` | Exact browser origin, with no path or trailing slash. Use canonical HTTPS behind ingress. |
| `FACTORY_GITHUB_CLIENT_ID` | Optional **public** client ID for a device-flow GitHub App. The [default app](https://github.com/apps/arolariu-software-factory) is built in. `FACTORY_GITHUB_PORTAL_CLIENT_ID` is a compatibility fallback. |

The [managed server](../src/server/core/composition/management-runtime.ts) registers GitHub.com.
Do not set `FACTORY_IDENTITY_CONFIG_FILE`: the CLI rejects legacy file-based
identity. A fresh setup cannot claim a populated legacy database.

Check `GET /healthz` for readiness and `GET /api/build` for build metadata.
For example, `curl -fsS http://127.0.0.1:3000/healthz` should return an `ok`
status. The server sends the HTML shell only for page navigations.

## Linux container

The [Containerfile](../Containerfile) builds the portal, server and Rust gateway.
The final image runs as the non-root `node` user. Provide:

- A private `/data` mount on host-local ext4, XFS, Btrfs or ZFS. Prepare it for
  UID/GID `1000:1000` **inside** the container, mode `0700`. A shared network
  volume, an unmounted path or a memory-backed mount is not supported.
- A canonical `FACTORY_PUBLIC_ORIGIN` such as `https://factory.example.org`.
  Forward that origin through trusted HTTPS ingress to the private HTTP listener.
  Preserve the host and allow streaming responses for run activity.
- An npm configuration file outside the checkout for the **build only**. Pass
  its path as the `npm_config` build secret, not as an image argument.

Example with Podman, an already prepared volume named `factory-data` and a
reverse proxy on the same host. Set `npm_config_path` and substitute your origin.

```bash
podman build -f Containerfile --secret "id=npm_config,src=$npm_config_path" -t software-factory .
podman run -d --name software-factory -p 127.0.0.1:3000:3000 \
  -v factory-data:/data -e FACTORY_PUBLIC_ORIGIN=https://factory.example.org software-factory
```

Once healthy, run `podman exec -it software-factory node dist/server/main.js setup-code`
from a trusted terminal. Visit `/setup` at the configured **HTTPS** origin and
complete the [owner sign-in](../README.md#quick-start).

To test a build on a disposable engine, use `bash scripts/container-smoke.sh podman "$npm_config_path"`.
`both` in place of `podman` also tests an already running Rancher Desktop Moby
engine via `rdctl`. Append `--browser` for the Podman browser check. The
[smoke script](../scripts/container-smoke.sh) exercises startup, replacement,
storage and backup using test volumes, not your live data.

## Desktop

The Tauri shell supervises the Node server and a native proxy. First launch
uses the desktop setup channel instead of a terminal code. Use the application
window, not a browser pointed at the sidecar port.

| Native host | Target for the package and smoke scripts | Package | Vault key |
|---|---|---|---|
| Linux x64 | `x86_64-unknown-linux-gnu` | AppImage | Secret Service |
| Windows x64 | `x86_64-pc-windows-msvc` | Per-user NSIS | DPAPI |
| Apple Silicon | `aarch64-apple-darwin` | DMG | Keychain |

Use the [native CI prerequisites](../.github/workflows/desktop-ci.yml) and
[install the JS dependencies](../CONTRIBUTING.md#work-locally). Run
`npm run desktop:dev` to develop, `npm run desktop:smoke -- <target>` to exercise
the staged product and `npm run desktop:package` to build the current host's
package under `src-tauri/target/desktop-package`. To specify the target and a new
output directory, use `npm run desktop:package -- <target> <output>`.
Treat the [packager's](../scripts/package-desktop-sidecar.sh) unsigned development
artifacts as test builds.

## Repository Sync

**Settings** manages repository authorization and connections. Install the GitHub
App on each selected repository and accept permission changes on the installation.
Issue and pull request reads need read access; issue publication and editing need
Issues write. Contents read allows documentation-assisted drafting in private
repositories. [Starting a run](architecture/runtime-capability-matrix.md#admission-and-defaults)
requires additional permissions. Disconnecting locally does not revoke the app on GitHub.

**Sync** queues a read. The server publishes a source snapshot only after a
complete fetch, with a 20-page provider limit. Each source has its own 15-minute
freshness window. An unavailable read can schedule background recovery; additional
reads share the pending Sync for that connection generation.

| [Recovery setting](../src/server/slices/repositories/sync.ts) | Default | Meaning |
|---|---|---|
| `FACTORY_REPOSITORY_AUTO_SYNC` | `1` | `0` or `false` disables automatic recovery only. Manual Sync remains available. |
| `FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS` | `60000` | Positive integer milliseconds between automatic attempts for the connection. |

Connecting a writable repository can **also** initialize its
[artifact branch](architecture/data-model.md#artifact-branch). This is separate
from read-only Sync. Inspect unexpected branch changes before acknowledging drift.

## Run settings and evidence

Choose a default Copilot account in **Settings → Connections**. In **Agentic Runs**,
set the default work mode and choose the Planner, Implementer, Reviewer and Merger
models independently. GitHub chooses its non-planning models. Merger resolves
conflicts; it does not decide whether to merge. **Configure run** overrides
defaults for a single issue (including the bound runner for BYOC). In **Managed Runtimes**,
**Team runs** can allow all modes (`all`, default: GitHub-managed, factory-managed and BYOC),
`factory_managed` only, or `off`. Changing the policy can hold active work; it
does not move a run to another runtime. See the [runtime comparison](architecture/runtime-capability-matrix.md).

Open **Files** on a run to inspect the current PR head. The explorer offers up to
100 changed paths. Source and provider patch are each limited to 256 KiB; a
patch can be partial. Use **Open PR** on GitHub for the complete review. If the
base branch, base commit or head changes, the preview and merge confirmation close. Use **Check GitHub
status** or **Refresh run**, review the new revision and confirm again.
Skipped and neutral checks do not count as passes.

In **Insights**, compare **Selected** credits with the reporting **Range**
and the **Whole run**. A run can contribute to several model ribbons but
counts once in each stage it reached. **Exclude Unknown** hides allocations
without a known model; it does not turn missing usage into zero.

**Keyboard shortcuts** at the foot of the navigation rail opens the reference
and the On, Require Alt and Off controls. This works before sign-in, too.
Back returns to the scoped queue. Unsaved editor buffers are local to this
signed-in tab, not a backup. When a job contract, agent, plugin or skill
changes elsewhere, compare the newer values with your draft before saving
over them. **Jobs** reopens unsaved instructions and their note on the
original version. Review the latest version in **History** before saving a
new one. Save before reloading the browser or signing out.

Visual evidence is off by default and deferred for BYOC runs (`visualEvidenceEnabled`
forced `false`). When required for frontend work on GitHub-managed or factory-managed
runs, describe the previous state and the intended result in a `## Before and after`
section. Issue drafts can use `BEFORE_SCREENSHOT_URL` and `AFTER_SCREENSHOT_URL`
placeholders with capture instructions. The pull request needs real, accessible images
labeled **Before** and **After**. For a new screen, show the actual prior or empty state.
Remove private content before uploading.

## Customizations

Manage **Agents**, **Plugins**, **Skills** and **MCP servers** from the portal.
Saving changed content creates a version. The factory's [bundled role packages](../agents/)
are separate from owner customizations. When a **BYOC** run starts, the factory pins
the role loadouts (`run_loadouts`, `run_loadout_items`, `run_loadout_blobs`), delivers
skills and plugins read-only under `/loadout/plugin` (hooks and LSPs stripped), and
executes pinned remote HTTPS MCP tools through the [Factory MCP Gateway](../src/server/slices/mcp-gateway/)
without sending vault secrets to the runner. Local stdio MCP servers fail BYOC loadout
previews with `LOCAL_MCP_UNSUPPORTED` and return `SANDBOX_UNAVAILABLE` at gateway runtime
until the ADR 0023 OS-sandbox proof passes. GitHub-managed and factory-managed runs
never receive owner customizations.

- Import a skill as `SKILL.md` or a directory. Edit companion text in **Bundle
  files** and save the bundle as one version. **Inspection** checks sizes,
  metadata, paths, encoding and local links without executing anything. The
  server validates on save.
- For MCP, import `mcpServers`
  (Copilot) or `servers` (VS Code). Review which literal environment and header
  values will become secrets before saving.
- Use `${NAME}` references for secrets in environment values, header values and
  arguments, not in commands or URLs. Values are write-only. After a server
  target changes, confirm or replace its secrets for that target.
- **List tools** contacts public HTTPS servers. The [listing client](../src/server/slices/mcp-servers/listing.ts)
  limits listings to 15 seconds or the shorter server timeout, 10 pages, 500 tools
  and 1 MiB per reply. Accept changes before using the listing. Declare tools for
  local, private or unsupported streaming servers instead.

## Pair a runner

Pairing connects your own compute to the factory over `iroh 1.5.0` QUIC for status,
Copilot authorization, runner metadata and **BYOC issue runs** (when Team runs is `all`
and the runner reports a working container engine). **Runners** and
**Settings → Managed Runtimes → BYOC** share the relay and account session limit. If a
gateway check fails, retry it from the same page to keep your edits. **Revert relay
changes** restores the last settings read successfully. BYOC scheduled jobs remain
unavailable.

1. The container and desktop builds bundle `factory-gateway`. For a development
   checkout, run `bash scripts/test-byoc.sh` before starting the factory, or set
   `FACTORY_GATEWAY_BIN` to a trusted gateway executable. See the
   [runner prerequisites](live-proofs.md#runner-checks).
2. On the runner host, use `factory-runner doctor` to inspect prerequisites.
   In **Runners**, review **Gateway & Relay** and choose **Add runner**.
3. Use `factory-runner pair --ticket-stdin` on that host and provide the
   single-use ticket privately within ten minutes. Keep it out of shell history,
   process arguments and logs. Start the foreground link with `factory-runner run`.
4. Check `factory-runner status` in another terminal and inspect the paired
   runner in the portal. Copilot authorization for that runner is a separate step.
   `factory-runner unpair` removes local pairing and notifies a reachable factory.

The [gateway supervisor](../src/server/slices/runners/gateway-supervisor.ts) uses private
stdio with Node. The gateway reaches runners over iroh. For a direct address,
`FACTORY_GATEWAY_PORT` selects the UDP port and `FACTORY_GATEWAY_ADVERTISE_ADDR`
accepts comma-separated `IP:port` or `[IPv6]:port` addresses. A published HTTP
port does not publish UDP. See the [pairing diagram](architecture/diagrams/s7-pair-a-runner.md).

## Recovery and backups

- **Before an upgrade or migration**, stop the factory. Back up `factory.sqlite`
  and `credentials.sqlite` together, including any WAL files. Escrow the matching
  vault key separately. Restore the pair from the same point in time with a
  compatible build. See [files and backups](architecture/data-model.md#files-and-backups)
  for automatic backups, desktop keys and other data to retain.
- **After an interrupted write**, inspect the linked issue, pull request or
  artifact branch. Use the recovery action offered by the run. A timeout does
  not mean the write failed. Stopping a run does not remove its pull request.
- **To move work between installations**, verify the mirrored run and use
  **Take over**. Do not copy a running database. Review the
  [takeover sequence](architecture/diagrams/s14-run-takeover.md).
- **To change GitHub Apps**, stop and back up the instance first. Use the same
  release, data directory and origin. Keep `FACTORY_GITHUB_CLIENT_ID` set to the
  current public ID, set `FACTORY_GITHUB_REBIND_CLIENT_ID` to the replacement
  and run `node dist/server/main.js rebind-github-app` interactively. Approve as
  the existing owner. After success restart with the new ID, unset the rebind
  variable, sign in and reconnect repositories. This [rebind](../src/server/slices/settings/owner-rebind.ts)
  does not transfer ownership or change app installations.

For further diagnosis see [telemetry](telemetry.md) and [support](../SUPPORT.md).
