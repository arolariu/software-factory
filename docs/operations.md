# Operating Software Factory

Run one factory process per data directory. The browser can be closed, but the
server must be running to advance runs and scheduled jobs. Never share a live
SQLite directory between installations.

## Before upgrading scheduled jobs to Croner

**Review active schedules before starting the new build.** Existing and new
jobs automatically use the new calendar on the first eligible tick. A job
can start additional paid work immediately, including within the ten-minute
catch-up window. Pause affected jobs before the upgrade if necessary.

1. Stop **all** older instances sharing an artifact branch. Upgrade them
   together. Do not restart an old scheduler alongside an upgraded one.
2. Reload open portals. Check both the next times and the preceding ten
   minutes in the job's timezone before resuming. The preview only shows
   future times. Resuming can immediately claim a recent slot that it does
   not show. No job file, instruction version or claim is rewritten. Paused
   and deleted jobs stay inactive.
3. A restricted day of month and weekday now mean **either**:
   `0 9 1 * 1` runs every first and every Monday at 09:00, once on a
   Monday the first. To require both again, save `0 9 1 * +MON`.
   To avoid even one extra run, pause first and edit after the upgrade.
4. A fixed time in a spring gap moves to the first valid time that day;
   during a repeated hour it runs only the first time. An interval skips
   missing times and can run in both copies of a repeated hour. A step
   such as `*/90` remains an interval even if only one value fits. Claims use
   distinct UTC minutes. The scheduler still takes only the latest eligible
   minute since creation within the catch-up window.

**Downgrade:** stop upgraded instances first. Verify the old readers can
read every job, immutable instruction version and saved skill or plugin.
New cron syntax or YAML forms can make a downgrade unsafe. In that case
fix forward; never discard claims, rewrite history or repeat completed work.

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
The image build runs the full server and shared suite with two test workers
to limit startup contention. This does not change runtime concurrency.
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
[smoke script](../scripts/container-smoke.sh) checks the portal entry and
preloaded modules, startup, replacement, storage and backup on test volumes,
not your live data. It also checks that a synthetic interrupted brainstorm
is paused after replacement and remains paused after restore.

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

**Settings** manages repository authorization and connections. For GitHub.com,
install the GitHub App on each selected repository and accept permission changes on the installation.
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

Connecting a writable GitHub repository can **also** initialize its
[artifact branch](architecture/data-model.md#artifact-branch). This is separate
from read-only Sync. For unexpected commits, open **Jobs → Review drift** and
load all changed files. If a file says **Diff unavailable**, follow the GitHub
link and inspect that file at the indicated revisions. Confirm the review in
the dialog before choosing **Acknowledge drift**. If the link is unavailable,
recheck the branch and reopen the review.

## Brainstorm a work item

In **Issues** open **New work item** and select **Brainstorm with AI** beside
**Create work item**. Start with a rough idea or your current text. For a
quick one-shot suggestion, use **Generate with AI** or **Enhance with AI**
instead. Brainstorming supports GitHub.com and Classic Git repositories.
Issue runs and runner pairing are not prerequisites.

1. Check the repository and choose 2 to 20 agents (default 2), a Copilot
   model and its reasoning effort. The initial suggestion compares enabled
   models with both prices available, assuming four input tokens per output
   token. At equal rates it prefers a lower supported effort (`none`, then
   `minimal`, then `low`). Without a comparable price it shows the first
   enabled model at its default effort and tells you why. You can change
   either choice. Refreshing availability does not replace your selection.
   This comparison is not a quote or a speed guarantee.
   If you include a second model family,
   agents alternate models, starting with the first. Five agents split
   three to two. Every agent proposes and reviews, including the one
   writing this round's draft.
2. Select **Start brainstorming**. Copilot sees the idea, existing draft and
   available repository context. If GitHub documentation or labels could
   not be read, the board names what was missing. Check those details
   before approval. Each round can use two turns per agent
   plus one revision. At 20 agents that's up to 41 turns per round or
   **123 turns** across three automatic rounds. Review the maximum before
   starting. Totals include measured calls even when the reply was rejected.
   An interrupted or unmeasured call leaves the measured total marked
   **partial**. No readings means usage is unknown.
   Each agent gets its own session. At most three agents work at a time
   across the factory, separately from coding runs. Larger groups take
   longer. If another discussion is running or workers are restarting,
   retry shortly.
3. Follow **Message board** for proposals, votes and objections. In Event
   horizon, select an agent to find its latest post or **View objection**
   to inspect a blocker. Only a newer vote by that agent replaces its
   objection. Select a sender in the log and use Up and Down to browse.
   Inspecting history holds the picture still. **Back to latest** resumes
   following new messages without replaying older ones. Expand
   the usage total for individual models, efforts, costs and votes. **Pause
   animation** only stops motion; it does not cancel calls or save credits.
   The full log works with reduced motion or without canvas.
   Post a message to steer everyone and invalidate earlier votes.
   If the response is lost, retry the unchanged
   message in the same dialog to avoid posting it twice. **Work item**
   shows the candidate and changes. Closing the dialog does not stop work.
   At consensus or after three automatic rounds, the agents stop. Use
   **Pause** to stop sooner. After a pause, continue one round at a time.
4. Open **Issues > Brainstorms** to return. **Archive** preserves the
   unpublished discussion here, not in the repository's Archived issues.
   **Resume** reopens it paused. A factory restart pauses interrupted work.
   A disconnected repository's boards do not transfer to a new connection.
   If creation was unresolved, check the original destination before doing
   anything else. Do not resubmit under a new connection.
5. After unanimous agreement, **Refine** with another message, **Archive**,
   or review **Work item** and choose **Approve and create**. This creates
   one issue on GitHub or one Classic Git tracker record. It never starts
   a coding run. Publication clears only the unchanged draft that started
   the discussion, even if you reopened it from **Brainstorms**. If GitHub
   refuses the issue, review the work item and labels before approving
   again. If the outcome is unknown, use **Recheck**, not a
   second manual creation. If Classic Git proves the write never happened,
   approve again or archive. Otherwise check reported field differences on
   the linked issue, including later body edits or unexpected GitHub labels.
   Published discussions lose their text after 30 days; the receipt remains.

Brainstorming accepts text only: an idea up to 4,000 characters, title up to
256, description up to 20,000 and at most ten labels. A round has three minutes
for up to three agents, plus 90 seconds for each additional group of up to
three (12 minutes maximum). The discussion budget is 32,000 characters.
Each agent beyond three adds 1,000 characters for owner guidance, current
contributions and unresolved objections only (49,000 maximum). Optional
history never uses this reserve. If required posts still don't fit, the
discussion pauses instead of dropping instructions. Archive it and start
with a shorter brief.
Finish pending uploads and keep screenshot drafts in the regular composer.
Do not submit secrets.
Protect the [local board and backups](architecture/data-model.md#work-item-brainstorming).

## Classic Git

Use Classic Git for a trusted repository on the **factory host**. You still sign
in to the portal and link Copilot for inference, but no repository grant, Git
server or remote is required. Use Git 2.38 or later, SHA-1 objects and a committed branch.
Choose the main checkout's root or the bare repository itself, not a subfolder,
linked worktree, shallow or partial clone, network share or factory data directory.

- **Desktop:** choose the repository folder through the native dialog.
- **Server:** in an interactive terminal, change to the repository root. Run
  `node /absolute/path/to/dist/server/main.js register-local-repo` with the
  same absolute `FACTORY_DATA_DIR` as the running server.
- **Container:** mount the repository separately from `/data`, writable by
  the factory user. For a mount at `/project`, run
  `podman exec -it -w /project software-factory node /app/dist/server/main.js register-local-repo --container`.

Registration makes a selection available to the owner for ten minutes. It
doesn't connect the repository. In **Settings → Connections → Classic Git**,
choose **Refresh list** after registration. Select the project, check the
target branch and confirm creation or adoption
of the separate `software-factory-artifacts-<owner-alias>` branch. Anyone
receiving that branch can read the tracker, including comments, decisions
and review history. Don't put secrets in it. Disconnecting keeps the refs.

Only **factory-managed** runs are supported. The factory clones committed
history into its private workspace; it doesn't import uncommitted files or
push to your upstream. The clone protects Git state, **not** the host from
commands run by the project. The run branch includes the plan, ADR and
review documents. No hosted checks means no CI evidence, not a passing build.

Use **New label** when creating or editing a local issue to add a label that
doesn't exist yet. The issue shows the most recent comments first. A run
uses the issue revision saved at start. Editing or closing the issue later
does not change the planner's instructions or stop that run.

To merge in the portal, review both tips and switch **every** worktree away
from the target first. `git worktree list` shows which branches are checked
out. Even a clean checkout blocks the update. Alternatively, merge the
reviewed run branch yourself with a normal merge or fast-forward, then
refresh the run. The exact reviewed commit must be in the target's history.
A squash, cherry-pick, rebase or branch deletion is not proof. Closing the
issue is a separate action.

### Move or recover a Classic Git repository

1. Stop the previous factory before handing off a repository. Check for pending
   metadata updates first. A new installation can recover only what reached Git.
   Copy the artifact branch, the target branch and all unmerged run branches
   (`factory/issue-<number>-<run-id-prefix>`). A folder of checked-out files
   is not enough. A normal clone may leave branches as remote-tracking refs;
   the connector needs **local branches** on the destination.
2. Register or choose the new root. On the original factory, use **Reconnect**
   for the existing connection. It checks the repository identity and last
   recorded tracker head. If the tracker is missing or has unexpected commits,
   preserve the repository and restore the last verified history from backup.
   Do not initialize a replacement tracker.
3. On a fresh factory, sign in as the same GitHub owner, select the original
   target and review the unsigned tracker before **Adopt tracker and connect**.
   This restores history, not authority to execute it. A copied repository
   cannot tell whether another copy is still active.
4. Open an interrupted run and choose **Recover or retire run**. Review the
   checkpoint, branch tips and guidance. Confirm that the previous factory
   is no longer running it. **Recover run** requires Copilot access and pauses
   for your next action; it does not reopen the old session. **Retire attempt**
   stops this attempt without a model call or branch deletion. If the evidence
   is incomplete, restore the missing refs or objects before trying again.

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
When signed in, look under **On this page** for shortcuts specific to the
current view. **Require Alt** applies to both keys in a **Go to a page** sequence.
**Off** hides single-key commands but keeps the command palette and shortcuts
inside focused lists and editors.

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
  server validates on save. Use text fields and flat metadata, inline or
  indented. Remove aliases, anchors, tags and merge keys even from extra fields.
  If a version **needs repair**, inspect the raw files and save a correction
  to the latest owner version. For an embedded skill, update its plugin.
  Alternatively, remove it from the affected role in **Default loadouts**.
  Existing selections can stay while editing another role but block new BYOC
  runs. Historical files and running sessions are not changed.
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
- **To move GitHub work between installations**, verify the mirrored run and use
  **Take over**. Do not copy a running database. Review the
  [takeover sequence](architecture/diagrams/s14-run-takeover.md). For a local
  repository, follow [Classic Git recovery](#move-or-recover-a-classic-git-repository).
- **To change GitHub Apps**, stop and back up the instance first. Use the same
  release, data directory and origin. Keep `FACTORY_GITHUB_CLIENT_ID` set to the
  current public ID, set `FACTORY_GITHUB_REBIND_CLIENT_ID` to the replacement
  and run `node dist/server/main.js rebind-github-app` interactively. Approve as
  the existing owner. After success restart with the new ID, unset the rebind
  variable, sign in and reconnect repositories. This [rebind](../src/server/slices/settings/owner-rebind.ts)
  does not transfer ownership or change app installations.

For further diagnosis see [telemetry](telemetry.md) and [support](../SUPPORT.md).
