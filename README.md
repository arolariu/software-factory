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

Open `http://127.0.0.1:3000`. Software Factory always runs in live mode with the public `arolariu-software-factory` GitHub App Client ID (`Iv23liltv4OpmsNxSuQU`) baked in (overrideable via `FACTORY_GITHUB_CLIENT_ID`). Locally, `npm start` listens on loopback (`http://127.0.0.1:3000`) and creates the ignored `data` directory beside `dist` on first run. Set `FACTORY_DATA_DIR` to use a different existing private, writable directory, or set `PORT` to change the port. Container deployments (`--container`) retain `/data` and require a canonical HTTPS `FACTORY_PUBLIC_ORIGIN`. `/healthz` checks schema readiness; `/api/build` returns artifact metadata.

For GitHub.com AI work-item drafting, repository guidance may live under root `docs/`, `adr/`, or `adrs/`;
`docs/adr/` is also recognized for ADRs. Factory makes bounded, best-effort reads from the default branch.
For private repositories, the repository connection's GitHub App needs Contents read permission to read
documentation; missing, inaccessible or slow documentation falls back to the idea-only prompt. While Generate or Enhance is
pending, the composer shows estimated stages and placeholders without changing the saved fields. The stages
are not live server progress; errors or cancellation leave the draft intact.

### Configure delegated identity

#### Interactive hosted setup (preview)

Set `FACTORY_MANAGEMENT_MODE=1` and `FACTORY_PUBLIC_ORIGIN` to the instance's canonical HTTPS origin behind trusted ingress. Start with a fresh private `/data` directory and leave `FACTORY_IDENTITY_CONFIG_FILE` unset. Factory generates and retains its vault key in `/data/management-vault.key`. Protect that file separately from the stopped database backup pair; an existing vault cannot be opened without its matching key.

Set `FACTORY_GITHUB_CLIENT_ID` to the public Client ID of one GitHub App with device flow enabled. Factory uses this app for sign-in and explicit repository connection, but keeps their sessions and grants separate. Install the app on selected repositories with Issues and Pull requests read permissions. From a trusted interactive host terminal, run `podman exec -it <container> node dist/server/main.js setup-code`. Enter the resulting ten-minute code at `/setup`, then complete GitHub approval in the external browser. No pre-created account, OAuth client secret, or access token is needed.

For documentation grounding on a private GitHub.com repository, also grant the app Contents read permission
on that repository and accept the updated installation permissions. Without it, drafting remains available
but falls back to idea-only.

Existing hosted previews can keep `FACTORY_GITHUB_PORTAL_CLIENT_ID` as a fallback. Keep the same sign-in Client ID to preserve the owner binding. `FACTORY_GITHUB_REPOSITORY_CLIENT_ID` is no longer used; reconnect repositories that were authorized with a different app.

To replace a claimed instance's public GitHub App, stop Factory and take a consistent database backup first. From a trusted interactive terminal, use the same release and data directory with `FACTORY_MANAGEMENT_MODE=1`, the existing `FACTORY_PUBLIC_ORIGIN` and `FACTORY_GITHUB_CLIENT_ID`, and set `FACTORY_GITHUB_REBIND_CLIENT_ID` to the new public ID. Run `node dist/server/main.js rebind-github-app` and approve in GitHub as the existing owner. Only an exact GitHub account match can switch the binding. After success, restart with the new `FACTORY_GITHUB_CLIENT_ID`, remove `FACTORY_GITHUB_REBIND_CLIENT_ID`, sign in again, and reconnect repositories. This procedure does not transfer ownership or change either GitHub App's installation.

Setup is owner-only. The preview UI can toggle new repository authorization and connect, reconnect, or disconnect a repository locally. Disconnect does not revoke upstream authorization. Browser-managed app replacement, public desktop signing, and provider staging verification are not part of this preview. Legacy configured deployments use the mode below; populated legacy data cannot be claimed in preview mode.

#### Legacy file-configured mode

Leave `FACTORY_IDENTITY_CONFIG_FILE` unset for the sign-in-disabled foundation. To enable the identity API, use a canonical HTTPS public origin and mount a private JSON configuration and a separate raw 32-byte encryption key. Set `FACTORY_IDENTITY_CONFIG_FILE` to the JSON file's mounted path and `FACTORY_CREDENTIAL_KEY_FILE` to the key path (defaults to `/run/secrets/identity-key`). Do not put either file in the build context or commit it.

Stop the application before backing up `factory.sqlite` and `credentials.sqlite` as one consistent pair. Credential rotation crosses both databases, so two independent online snapshots can produce a grant that points to a missing vault entry. Restore both files from the same stopped backup before starting the application, and escrow the matching key separately.

The configuration has `publicOrigin`, a `github` array, and an optional `azureDevOps` object. Each GitHub entry has `hostname` (`github.com` or one explicit `<tenant>.ghe.com`), `label`, and `registrations` (`portal` required, `repository` and `copilot` optional). Each registration has `id`, `clientId`, `secret`, and an optional `scope` for GitHub. Use distinct applications per purpose; the repository GitHub App must be installed with Issues and Pull requests read permissions. Azure DevOps takes a single-tenant Entra `tenantId` and a delegated `registration`. Register `<publicOrigin>/auth/github/callback` and, when enabled, `<publicOrigin>/auth/azure-devops/callback` as exact callbacks. Verify entitlement and provider/org consent in staging before enabling real accounts. The signed-out browser shell does not initiate sign-in yet.

For documentation grounding on a private GitHub.com repository, the repository GitHub App also needs
Contents read permission accepted on the installation; otherwise drafting falls back to idea-only.

### Skill and MCP server stores

Factory keeps the skills and MCP servers that agents will work with. The instance owner manages them under **Settings › Skills** (`/settings/skills`) and **Settings › MCP servers** (`/settings/mcp-servers`); other signed-in users get `403 ACCESS_DENIED`. **Default loadouts** sits in Settings beside them: the skills and tools each role (planner, implementer and reviewer) starts with in a BYOC (bring your own compute) run. Each requester's defaults are their own and always keep the role's required `software-factory` tools. **Preview resolved loadouts** shows what a run starting now would receive from your saved defaults, or what blocks it. The stores exist only in management mode with a GitHub App Client ID; legacy file-configured mode has none.

Upload a skill as a single `SKILL.md` or a folder, or write one in Settings. Import MCP servers from the `mcpServers` JSON of the Copilot CLI and SDK or the `servers` JSON of VS Code, or write them in Settings. Every save that changes a skill or a server adds a version, and versions never change. Saving unchanged content adds none, and a save based on an older version is refused. The `factory-planner`, `factory-implementer`, `factory-reviewer` and `factory-merger` skills and the `software-factory` server ship with each release. They're read-only, and a built-in skill can be duplicated into an editable one.

Skills from the factory reach BYOC sessions only. `factory-merger` is selectable in an implementer loadout and suitable for a future BYOC resolver; BYOC runs and resolver loadout delivery are not yet implemented. It is not a new loadout role and does not authorize an automatic merge. The owner controls the final merge.

Secrets are written as `${NAME}` references in environment values, header values and arguments, never in a command or a URL. Their values are write-only: Settings shows only whether each secret is set, the target it's confirmed for and when it changed. The values are kept in the credential vault, so the stopped, paired backup of `factory.sqlite` and `credentials.sqlite` covers them; a secret missing from a restored vault shows as unset. An import turns each literal `env` and `headers` value into a secret named after its key, unless you keep it as plain text. Each secret is confirmed for the server's current address (its target): a remote server's origin, or a local server's command and arguments. After the target changes, each secret must be confirmed or replaced before it's sent anywhere.

**List tools** asks an `http` server for its tools. It's the only outbound call Factory makes for the stores, and Factory never starts a local MCP server or a skill's script.

- Listing covers public HTTPS servers only. Private, loopback, link-local, multicast and reserved addresses are refused with `PRIVATE_ADDRESS`, checked on the address Factory connects to, and redirects aren't followed.
- A listing has 15 seconds, or the server's timeout if that's shorter. It reads at most 1 MiB per response, 10 pages and 500 tools.
- New or changed tools must be accepted before loadouts can use them.
- Local, `sse` and private servers declare their tools instead.

Known limitations:

- The listing client doesn't resume event streams (MCP 2025-11-25's reconnect with `GET` and `Last-Event-ID`), and it fails with a timeout when a server keeps the stream open after replying. A server that sends an event id and closes the connection, expecting a reconnect, fails with `MALFORMED_RESPONSE`. Declare such a server's tools instead.
- A server that once had a listing accepted, then moved to an address Factory can't list, keeps asking for a new listing, which it can't get, so none of its tools resolve, declared ones included. A private address is the common case. Untick the server's tools in **Default loadouts**, delete the server, then create or import it again with its tools declared. That keeps its name; an archived server keeps the name taken. An import declares tools only from a `tools` list other than `["*"]`; otherwise, declare them in the editor.

Nothing consumes the stores yet. Only BYOC runs will use them, and BYOC needs the runner, which isn't built. GitHub-managed and factory-managed runs never receive store content.

### Repository reads and Sync

`POST /api/connections/{id}/sync` queues read-only work and returns a `Location` receipt. Sync publishes a snapshot only after its entire source succeeds; a partial fetch never replaces existing rows. Reads page indexed SQLite rows and do not contact providers. Each source needs its own successful Sync within the 15-minute access window; reading Git data does not extend cached Azure Boards access. Restart retries interrupted read-only work only while its connection generation still matches.

Automatic recovery is enabled by default (`FACTORY_REPOSITORY_AUTO_SYNC=1`) for repositories that report an unavailable source. The original read returns `unavailable` immediately; Factory detaches one recovery through the same durable Sync queue and worker, so the request does not wait for provider calls. Later reads report `syncing` while that operation is queued or running, then report `current` after a successful Sync. Queue and provider failures are logged with identifiers and stable reason codes and do not crash the process or change the original unavailable response.

The existing queued/running database invariant keeps recovery single-flight for each connection generation. `FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS` sets the per-connection interval between automatic attempts and defaults to `60000`; it must be a positive integer. Set `FACTORY_REPOSITORY_AUTO_SYNC=0` or `false` before startup to disable only automatic recovery. Factory rejects invalid values at startup. Manual **Sync** remains available and uses the same queue unchanged. The architecture decision is the [issue #39 automatic-recovery ADR](docs/plans/issue-39/adr.md).

Upstream scans are bounded to 20 pages per source. If a source exceeds the bound, it stays unavailable or retains its last complete authorized snapshot rather than publishing truncated data. Azure Boards work items are project scoped. GitHub CI uses the listed head revision; Azure DevOps CI and Copilot session discovery are reported as unavailable in this milestone. Provider behavior has been tested with offline fixtures, not a live tenant. Azure DevOps needs delegated Boards and Git read access.

## Check Copilot access

On a development host with dev dependencies installed, run `npm run build`, then run `bash scripts/check-copilot-access.sh` in an interactive terminal with `FACTORY_GITHUB_CLIENT_ID` set to the public Client ID of your device-flow-enabled GitHub App. Approve the new device code with the account you want to verify. The check uses only that freshly authorized token and calls the SDK's authentication and model discovery methods in a temporary runtime directory. It does not use existing CLI credentials, store the token, start a task, or send a prompt.

The result reports SDK authentication, model count, and models disabled by policy, not a personal plan name. A failed check or an empty model list does not prove an account has no Copilot subscription. [Organization seat details](https://docs.github.com/en/rest/copilot/copilot-user-management) are admin-only and not queried by Factory. The diagnostic entry point is not available in the production image.

On a hosted GitHub.com instance, `FACTORY_COPILOT_ACCESS=1` enables the opt-in Copilot section in Settings. Provide a writable temporary directory for the server user (normally `/tmp`); the SDK runs in an isolated temporary directory using the explicit Copilot grant, with no CLI-login or repository-grant fallback. Link Copilot through a separate device approval using the same GitHub App, then check the account's model catalog and quota. Account quota is reported as requests, not as an AI-credit balance. Missing quota, an unlimited allowance and a zero allowance are different states. The check never creates a session, sends a prompt or starts a cloud task.

Model prices appear in the SDK-reported unit per token batch only if the catalog and its pricing-unit response agree on the model. Prices are rates, not charges. Active Sessions can display the latest verified sample for a mapped task, in AI credits (one AI credit is a billion nano-AI units) with premium request cost reported separately. The task usage store has no live sampler yet; incomplete SDK credit totals do not appear as zero or get added to aggregate credits.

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

## Team runs

A frontend work item (the `frontend`, `ui`, `ux`, or `accessibility` label, or a UI/UX behavior change) needs a `## Before and after` section. For a new issue, use labeled image placeholders with descriptive capture instructions:

```markdown
## Before and after
![Before: settings without the new control](BEFORE_SCREENSHOT_URL)
Capture the existing screen, including the absent control.
![After: settings with the new control](AFTER_SCREENSHOT_URL)
Capture the implemented screen in the same viewport.
```

For new UI, the before image shows the previous or empty state, not an invented implementation. Replace the placeholders with real attached images in the pull request; additional labeled images are welcome. Backend-only work needs no section. See the [drafting design](docs/superpowers/specs/2026-11-29-factory-managed-runtime-and-drafting-design.md) and [proposed visual-evidence decision](docs/plans/issue-77/adr.md).

A GitHub-managed team run delivers one open GitHub issue as **one pull request**, driven through GitHub's REST and GraphQL APIs:

1. **Plan:** Factory assigns Copilot to the issue with the planner model you choose. Copilot opens a draft pull request with the plan documents under `docs/plans/issue-<N>/` (`plan.md`, `adr.md`, and later `reviews/piece-<id>-round-<r>.md`).
2. **Approve:** you approve, request changes to, or reject the plan in Software Factory. Requesting changes mentions `@copilot` in the same pull request to revise the plan documents.
3. **Implement and review:** once approved, Factory posts an audit comment (without mentioning Copilot) and drives Copilot through the plan's pieces one at a time in dependency order using `@copilot` mentions to implement, review, and fix findings or failing checks.
4. **Ready for review:** once every piece is ready, Factory marks the pull request ready for review; merging it completes the run.

Factory-managed runs keep their runtime code, but are currently unavailable because GitHub doesn't let Software Factory start Copilot cloud sessions yet. See [GitHub-native team runs](docs/superpowers/specs/2026-11-29-github-native-runs-design.md) and [GitHub team runs](docs/superpowers/specs/2026-11-28-github-team-runs-design.md). Runs are available in the normal hosted and desktop startup, not in the developer trials.

### Turn team runs off or limit them

Team runs default to **GitHub-managed and factory-managed** for connected GitHub.com repositories (which offers GitHub-managed runs while cloud sessions are unavailable). In Settings, the Factory owner can set **Team runs** to **Off** or **Factory-managed only (no runs until GitHub allows cloud sessions)**. Turning team runs off, or turning off GitHub-managed work, holds each affected active run in Needs attention. A held run resumes where it was once runs are offered again, and **Stop run** stays available.

### Choose models

In Settings, under Copilot access, **Run defaults** sets your default work mode and models; **Configure run**, the gear next to **Start run**, overrides them for one run. The **merger** is the conflict-stage default; an absent or unavailable saved merger falls back to the run's pinned implementer (Auto for GitHub-managed runs). Historical runs without a merger use their pinned implementer.

For GitHub-managed runs, only the **planner model** is sent to GitHub (on Copilot's initial issue assignment). Follow-up `@copilot` mentions do not accept a model and run on GitHub's **Auto** model. The resolver session initially records the pinned merger for attribution, not provider selection; a model reported by GitHub replaces that attribution. Model usage distinguishes configured from provider-reported models; historical attribution without provenance is unknown. Conflict resolution prepares the pull request; the final merge remains an explicit owner action.

### GitHub App permissions

Add these repository permissions to the GitHub App, then accept them on each installation:

- Contents: read and write;
- Issues: read and write;
- Pull requests: read and write;
- Actions: read and write, to approve the workflow runs that GitHub holds on Copilot's pushes;
- Checks: read;
- Commit statuses: read;
- Agent tasks: read;
- Metadata: read.

### Run the proofs

Team runs rely on GitHub and Copilot behavior that only a live repository can confirm. Run the ten proofs described in [Proving team runs](#proving-team-runs) to confirm it on a disposable repository.

### Known limits

- GitHub has no API to stop a cloud session, so a stopping run waits for its sessions to end. Proof 8 records whether the SDK's `abort()` stops one.
- Starting a new session on an existing pull request waits for Proof 9. Until then, a piece whose session can't take a follow-up stays blocked and links its pull request.
- Only Proof 5 checks the model that GitHub-managed work runs on.
- A run only advances while the Factory runs. Its sessions keep working on GitHub meanwhile.
- Copilot entitlement is only known when a session starts, so an account without it fails at its first planner session.
- A renamed repository fails its runs.
- There is no flow to remove a connection yet, and disconnecting holds its runs in Needs auth.
- Polling costs GitHub API quota: an active run polls every 30 seconds, and a run that waits on you, on reviews or on merges polls every minute. Conditional requests (ETags) are a follow-up.
- Only the Podman container smoke has run for this change; the Rancher Desktop Moby path hasn't.

## Proving team runs

Team runs rely on GitHub and Copilot behavior that only a live repository can confirm. On a development host, run `npm run build`, then run the ten proofs from the design against one disposable repository. You need:

- a disposable personal GitHub.com repository that you own and can push to, with a CI workflow on its default branch. The proofs create issues, sub-issues, comments and pull requests in it, and approve the workflow runs that GitHub holds on Copilot's pushes;
- Copilot cloud agent enabled for your account and that repository, including assigning issues to Copilot;
- the GitHub App installed on the repository with these permissions: Issues, Pull requests, Actions and Contents (read and write); Checks, Commit statuses, Agent tasks and Metadata (read).

With the App's public Client ID in `FACTORY_GITHUB_CLIENT_ID`, run:

```bash
bash scripts/prove-team-runs.sh --repo https://github.com/OWNER/REPOSITORY --repo-id REPOSITORY_ID \
  --user-id GITHUB_USER_ID --proofs all --receipt team-run-proofs.json
```

`--proofs` takes `all` or a list such as `1,2,3`, and the proofs always run in order. Proofs 3, 4 and 9 continue Proof 2's pull request, Proof 6 reads the usage of the sessions from Proofs 1 to 5 and needs Proof 5 and at least one of Proofs 1 to 3, and Proof 10 uses the pull request from Proof 5 (or else Proof 2), so run those in the same invocation. `--model` and `--reviewer-model` choose the implementer and reviewer models. Without them, the implementer is the first model the Copilot catalog enables, and the reviewer comes from another model family when one is enabled.

The terminal asks you to type `run proofs on OWNER/REPOSITORY`, then to approve a fresh device code. That one token serves both GitHub and Copilot, because they are the same user. Nothing runs unless GitHub grants a GitHub App user token, the approved account is `--user-id`, and the repository is `--repo-id`, belongs to that account and lets it push.

| Proof | Passes when |
| --- | --- |
| 1 | A planner session ends with a valid plan, and its agent task, found under the session's ID, lists no pull request or branch. |
| 2 | A factory-managed implementer's task lists a draft pull request that closes its sub-issue. If the session only pushes a branch, the proof fails and says so. |
| 3 | A reviewer session on the pull request's branch returns a valid verdict, leaves the head unchanged, and its task lists no pull request or branch. |
| 4 | Resuming the implementer with findings moves the head of the same pull request. |
| 5 | Sub-issues and a dependency are created, Copilot is assigned with a model and instructions, its task links to a pull request that closes the sub-issue, and an `@copilot` comment moves that pull request's head. When the agent tasks API reports the models of the task's sessions, the requested model must be among them; the receipt says whether they were reported, and whether the comment was taken up in the same task (`sameTask`). |
| 6 | In both work modes, the agent tasks API reports usage for the sessions of Proofs 1 to 5, in the same credit units as the SDK's samples. At least one session must report usage from both sources, so the units are compared. |
| 7 | Three implementer sessions are in progress at once within 10 minutes. |
| 8 | Aborting a running session through the SDK brings its task to a terminal state within 5 minutes. |
| 9 | A new session started on the pull request's head branch commits to it, and its task lists no other pull request. |
| 10 | A held workflow run is approved and leaves the held state, and the checks read awaiting approval before the approval, then pending (even before the approved runs create their check runs), then the runs' outcome. The receipt records which signal held the run; a run that only waits as a deployment, which Factory never approves, fails the proof. |

Every proof that waits for a turn also checks how polling behaves: each read resumes the session from a fresh SDK runtime, so the session's events must gain no `session.resume` events, and a later read must show the same final reply. The receipt also records the turn's shape: split assistant messages, missing interaction IDs and out-of-order events. Proof 10 never approves a run on a pull request that changes `.github/workflows/` or whose file list is incomplete.

Each proof waits for up to 30 minutes. A full run starts about ten billable cloud sessions, and they can go on working, and open pull requests, after their proof ends. The receipt file is a JSON array, rewritten after each proof. Each receipt holds the proof's number, title, `passed`, `observedAt` and `problem`, and evidence made only of IDs, URLs, states, counts, SHAs and credit amounts, never tokens or prompt text. The command exits 0 when every selected proof passed; 1 when any proof failed, or the token, account, repository or model was refused; and 2 for a usage error, a declined confirmation or an unwritable receipt. A failed proof disables only what depends on it. The proof entry point is left out of the production image and the staged Windows runtime.

## Test coverage

Colocate `<module>.test.ts` with its production module. Run `npm exec -- playwright install chromium` once, then `npm run coverage`. The separate server and UI reports enforce 95% lines, statements, branches, and functions. The container smoke checks the built application, not the Bash helpers themselves.

`npm run check` uses the shared strict TypeScript settings for the server, Svelte, tests, and tooling, including declaration-file checks. The compiler is pinned to the newest stable release supported by `svelte-check`; see the [dependency baseline](docs/superpowers/specs/2026-11-26-npm-dependencies.md#exact-pins).

## Build and test the desktop application

Desktop is the same Node/Fastify/Svelte Factory application inside a thin Tauri 2 shell. The supported target packages are:

| Host | Target | Package | Vault key |
|---|---|---|---|
| Linux x64 | `x86_64-unknown-linux-gnu` | AppImage | Login Secret Service |
| Windows x64 | `x86_64-pc-windows-msvc` | Per-user NSIS | DPAPI |
| Apple Silicon | `aarch64-apple-darwin` | DMG | User Keychain |

Run the application from a native development host:

```bash
npm run desktop:dev
```

Build the native host's package in `src-tauri/target/desktop-package` with:

```bash
npm run desktop:package
```

CI and cross-target packaging pass an explicit target and output:

```bash
npm run desktop:package -- <target> /path/to/new-output
```

The packager fetches the exact-pinned Node archive, builds the shared `dist`, installs production dependencies, keeps only the target's native modules, and writes the package plus a SHA-256 file. It accepts the current worktree, so local wrapper changes can be built and exercised without first creating a commit.

The native supervisor owns one bundled Node child per data directory and passes the vault key and per-launch channel token through anonymous pipes. On Windows, a Job Object terminates the process tree automatically on exit; on Unix, the child starts in its own process group with `umask(0o077)` (and Linux `PR_SET_PDEATHSIG`), and stops cleanly on stdin EOF or process-group termination. The Node sidecar binds an ephemeral IPv4 loopback port; the Tauri window reaches it through a native proxy on a stable default loopback port (falling back to an ephemeral port if occupied), while ordinary browsers and direct sidecar requests are rejected. Startup dialogs distinguish another instance, data access, secure-store access, owner configuration and incomplete installation without exposing local paths. On first launch, only the channel-authenticated WebView receives a bounded setup claim, so the owner can complete GitHub sign-in without a terminal pairing code; the regular host flow still requires `setup-code`.

Exercise the staged product and real packaged Node/SQLite path with:

```bash
npm run desktop:smoke -- <target>
```

The smoke command verifies private-channel startup, SQLite loading, restart, single-instance rejection and forced process-tree cleanup without adding test hooks to the production app. [`.github/workflows/desktop-ci.yml`](.github/workflows/desktop-ci.yml) runs those checks and builds one package on each native target runner.

Desktop packages are currently unsigned CI/development artifacts. Signing, notarization, release promotion, upgrade tests and auto-update are intentionally deferred.

## Verify the Linux image

Supply an npm config scoped to the approved registry outside this repository. The smoke script builds the `Containerfile` with Podman and tests non-root startup, the OS trust store and OpenSSL that the Copilot runtime needs, replacement, and online SQLite backup/restore. `both` additionally loads the exact image into an already-running Rancher Desktop **Moby** engine through `rdctl`, without switching engines or invoking a Docker CLI. The Windows path uses the running Podman machine and the shared Windows drive. Do not point either test at a production engine.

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

## Telemetry and observability

Software Factory emits vendor-neutral OpenTelemetry traces, metrics, and logs across both the Svelte portal (`src/web/telemetry/*`) and the Fastify server (`src/server/telemetry/*`) with W3C Trace Context (`traceparent`) correlation and zero external infrastructure required ([ADR 0031](docs/adr/0031-vendor-neutral-opentelemetry-with-unified-console-sink.md), [telemetry flow diagram](docs/architecture/diagrams/telemetry-flow.mmd)). Shared OTel JS v3 exact pins (`@opentelemetry/api@1.10.0`, `@opentelemetry/sdk-trace@3.1.2`, `@opentelemetry/resources@3.1.2`) add zero new npm dependencies and `15.77 kB` gzipped to the Vite web bundle.

Every server and browser record passes through `src/server/telemetry/sanitize.ts` before export: tokens, cookies, authorization headers, vault secrets, prompts, transcripts, SQL parameters, URL query strings, and raw exception messages are dropped or redacted to `'[REDACTED]'`. Errors are normalized into `{ type, code, frames }` with up to 6 repo-relative stack frames (`src/...`, `dist/...`, `assets/...`, or `node:...`).

### NDJSON record format

Every line written to `stdout`, `<dataDir>/telemetry/otel.ndjson`, and `GET /api/telemetry/stream` is a single-line JSON `TelemetryRecord` (`src/shared/api/telemetry-schemas.ts`) with a common envelope:

| Field | Type | Description |
|---|---|---|
| `seq` | integer | Monotonic process-local sequence number (also the SSE `id:`) |
| `ts` | ISO-8601 UTC | Record timestamp |
| `signal` | `'trace' \| 'metric' \| 'log'` | OpenTelemetry signal type |
| `source` | `'server' \| 'browser'` | Originating side |
| `service` | string | Service name (`software-factory` or `software-factory-web` by default) |
| `traceId` / `spanId` / `parentSpanId` | 32-hex / 16-hex (optional) | W3C Trace Context identifiers |

Signal-specific fields:

- **`trace`**: `name`, `kind` (`server` \| `client` \| `internal` \| `producer` \| `consumer`), `status` (`ok` \| `error` \| `unset`), `durationMs`, `attrs`, optional `events` (`[{ ts, name, attrs }]`), optional `error` (`{ type, code, frames? }`).
- **`metric`**: `name`, `kind` (`counter` \| `up_down_counter` \| `gauge` \| `histogram`), optional `unit`, `attrs` (correlation IDs stripped for bounded cardinality), plus `value` (counters/gauges) or `count`/`sum`/`min`/`max` (histograms).
- **`log`**: `level` (`debug` \| `info` \| `warn` \| `error`), `event` (structured event code), `attrs`, optional `error` (`{ type, code, frames? }`).

Example correlated lines:

```json
{"seq":41,"ts":"2026-12-14T03:00:01.120Z","signal":"trace","source":"browser","service":"software-factory-web","traceId":"4bf92f3577b34da6a3ce929d0e0e4736","spanId":"00f067aa0ba902b7","name":"ui.action.run.launch","kind":"internal","status":"ok","durationMs":142,"attrs":{"ui.action":"ui.action.run.launch","ui.route":"/runs"}}
{"seq":42,"ts":"2026-12-14T03:00:01.122Z","signal":"trace","source":"browser","service":"software-factory-web","traceId":"4bf92f3577b34da6a3ce929d0e0e4736","spanId":"a1b2c3d4e5f60708","parentSpanId":"00f067aa0ba902b7","name":"ui.http.request","kind":"client","status":"ok","durationMs":44,"attrs":{"http.request.method":"POST","http.route":"/api/connections/:id/runs","http.response.status_code":201,"http.response.status_class":"2xx"}}
{"seq":43,"ts":"2026-12-14T03:00:01.124Z","signal":"trace","source":"server","service":"software-factory","traceId":"4bf92f3577b34da6a3ce929d0e0e4736","spanId":"b7ad6b7169203331","parentSpanId":"a1b2c3d4e5f60708","name":"POST /api/connections/:id/runs","kind":"server","status":"ok","durationMs":38,"attrs":{"http.request.method":"POST","http.route":"/api/connections/:id/runs","http.response.status_code":201,"run.id":"run_01"}}
```

### Attaching as a developer or AI coding agent

1. **`stdout` NDJSON (live server terminal):** Running `npm start` or the container HTTP server writes every sanitized NDJSON record to `stdout`. `stdout` is attached exclusively by `runCli()` when starting the HTTP server—never in `desktop-sidecar.ts` (preserving Tauri's `ready <port>` frame), `setup-code`, `rebind-github-app`, or Vitest.
2. **Rolling file `<dataDir>/telemetry/otel.ndjson` (zero-auth local & post-crash inspection):** `startServer()` attaches the rolling file sink automatically (including desktop sidecar runs; directory mode `0o700`, file mode `0o600`, max `10 MB` per file, 1 rotated backup `otel.1.ndjson` for a `20 MB` cap, `1,000`-line backpressure drop queue). Inspect directly with `rg`, `tail`, or `jq`:

   ```bash
   # Follow all browser + server records live
   tail -f ./data/telemetry/otel.ndjson

   # Reconstruct one full browser -> Fastify -> SQLite/git trace
   rg '4bf92f3577b34da6a3ce929d0e0e4736' ./data/telemetry/otel.ndjson

   # Filter only errors and warnings
   rg '"status":"error"|"level":"error"|"level":"warn"' ./data/telemetry/otel.ndjson
   ```

3. **Owner-authenticated HTTP/SSE tap (`/api/telemetry/recent` and `/api/telemetry/stream`):** Backed by a `2,000`-record in-memory ring buffer. Both endpoints require an authenticated owner session cookie (`Cache-Control: no-store`) and accept identical query filters: `signal` (`trace` \| `metric` \| `log`), `source` (`server` \| `browser`), `traceId` (32-hex), `level` (`debug` \| `info` \| `warn` \| `error`), `namePrefix`, `afterSeq`, and `limit` (1–500). `GET /api/telemetry/stream` streams `event: telemetry` frames with `id: <seq>`, 15s `: keepalive` comments, and `Last-Event-ID` resume:

   ```bash
   # Snapshot the last 100 trace records
   curl -sS -b cookies.txt 'http://127.0.0.1:3000/api/telemetry/recent?signal=trace&limit=100'

   # Stream live server + browser logs for one trace, resuming from seq 42
   curl -sSN -b cookies.txt -H 'Last-Event-ID: 42' \
     'http://127.0.0.1:3000/api/telemetry/stream?traceId=4bf92f3577b34da6a3ce929d0e0e4736'
   ```

The portal discovers runtime settings from `GET /api/telemetry/config` (public, non-secret) and submits batches to `POST /api/telemetry/ingest` (same-origin + `X-CSRF-Token` + owner session or unclaimed setup pre-session; max 50 records / 64 KB / 600 records/min). All `/api/telemetry/*` routes and `/healthz` are self-excluded from tracing to prevent feedback loops.

### Supported `OTEL_*` environment variables

| Variable | Default | Description |
|---|---|---|
| `OTEL_SDK_DISABLED` | `false` | Set to `true` or `1` to disable all server SDK providers, local sink outputs, and browser telemetry (`GET /api/telemetry/config` returns `enabled: false`). |
| `OTEL_SERVICE_NAME` | `software-factory` | Backend `service.name`; browser uses `<serviceName>-web`. |
| `OTEL_RESOURCE_ATTRIBUTES` | _(unset)_ | Comma-separated `key=value` pairs; `deployment.environment` or `deployment.environment.name` sets the deployment environment (falls back to `NODE_ENV`, then `development`). |
| `OTEL_TRACES_SAMPLER` | `parentbased_always_on` | Trace sampler: `always_on`, `always_off`, `traceidratio`, `parentbased_always_on`, `parentbased_always_off`, or `parentbased_traceidratio`. |
| `OTEL_TRACES_SAMPLER_ARG` | _(unset; `0.1` for ratio samplers)_ | Sampling ratio in `[0, 1]` when using `traceidratio` or `parentbased_traceidratio`. |
| `OTEL_TRACES_EXPORTER` | `otlp` | `otlp` (local NDJSON sink + OTLP fan-out when endpoint set), `console` (local NDJSON sink only), or `none` (disable traces). |
| `OTEL_METRICS_EXPORTER` | `otlp` | `otlp` (local NDJSON sink + OTLP fan-out when endpoint set), `console` (local NDJSON sink only), or `none` (disable metrics). |
| `OTEL_LOGS_EXPORTER` | `otlp` | `otlp` (local NDJSON sink + OTLP fan-out when endpoint set), `console` (local NDJSON sink only), or `none` (disable logs). |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | _(unset)_ | Base OTLP collector endpoint for all signals (HTTP appends `/v1/traces`, `/v1/metrics`, `/v1/logs`). |
| `OTEL_EXPORTER_OTLP_{TRACES,METRICS,LOGS}_ENDPOINT` | _(unset)_ | Per-signal full OTLP endpoint override. |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | `http/protobuf` | OTLP transport for all signals: `http/protobuf`, `http/json`, or `grpc`. |
| `OTEL_EXPORTER_OTLP_{TRACES,METRICS,LOGS}_PROTOCOL` | _(inherits above)_ | Per-signal OTLP transport override (`http/protobuf`, `http/json`, or `grpc`). |
| `OTEL_METRIC_EXPORT_INTERVAL` | `10000` | Metric export interval in milliseconds (minimum `1000`). |

### Disabling telemetry

```bash
OTEL_SDK_DISABLED=true npm start
```

### Local OTLP collector recipe (optional)

No observability backend is checked into or bundled with Software Factory. To fan out sanitized server and browser signals (preserving full browser-to-server W3C trace linkage) to an ephemeral local OTLP collector alongside the local NDJSON sink:

```bash
# 1. Start a temporary local OTLP receiver (for example, Grafana's all-in-one LGTM image)
podman run --rm -p 127.0.0.1:4318:4318 -p 127.0.0.1:3001:3000 \
  docker.io/grafana/otel-lgtm:latest

# 2. Start Software Factory pointed at the local OTLP HTTP/protobuf receiver
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318 \
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf \
  npm start
```

Open `http://127.0.0.1:3001` to inspect correlated `software-factory` and `software-factory-web` traces, metrics, and logs; `stdout`, `<dataDir>/telemetry/otel.ndjson`, and `/api/telemetry/{stream,recent}` continue working simultaneously.
