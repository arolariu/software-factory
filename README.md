# <img src="src-tauri/app/icons/icon.svg" width="40" height="40" alt=""> Software Factory

**Turn an issue into a reviewed pull request with GitHub Copilot.** Software
Factory is a self-hosted portal for one owner. You choose where Copilot works,
approve the plan and decide whether to merge. The branch, plan, reviews and code
stay together in the repository.

[Quick start](#quick-start) · [Operations](docs/operations.md) · [Documentation](docs/README.md) ·
[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

## From issue to pull request

1. **Choose the work.** Triage issues and pull requests across connected repositories.
   Write an issue yourself, ask Copilot for a quick draft, or use
   [Brainstorm with AI](docs/operations.md#brainstorm-a-work-item) to steer
   2 to 20 peers toward agreement on the idea, with up to three working at a time.
   Reopen sessions under **Issues > Brainstorming** and review the wording yourself.
   Publishing an issue and starting a run are separate actions.
2. **Review the plan.** Start a run on an open issue. Read the plan on the draft
   pull request, request changes, reject it or approve implementation.
3. **Follow the run.** **Overview** collects decisions across repositories. Open a
   run to inspect its plan, pieces, checks, sessions and activity. **Files** shows
   read-only evidence at the PR head. In **Insights**, select a flow or time
   interval to compare its contribution with the run's measured cost.
4. **Decide whether to merge.** Review the final head and merge on GitHub, use Git locally or confirm
   the merge in the portal. A completed review never triggers an automatic merge.

GitHub.com issues support all three modes below. [Classic Git](docs/operations.md#classic-git)
connects a trusted repository on the factory host without a Git server or repository
grant. It uses **factory-managed only**, with a private clone per run. Issues, local
pull requests and run history live on a separate branch in that repository.

| Run mode | Where the work happens | Choose it when |
|---|---|---|
| GitHub-managed | GitHub's Copilot cloud agent | Copilot can be assigned to issues in the repository (requires Team runs `all`). |
| Factory-managed | Copilot SDK sessions in a Git workspace on the factory host | You trust the repository to run shell commands on that host (Team runs `factory_managed` or `all`). This is **not a sandbox**. |
| Bring-Your-Own-Compute (BYOC) | Paired Rust `factory-runner` over `iroh 1.5.0` QUIC running hardened session containers on your own compute | You want container isolation per session or pinned owner skills, plugins and remote HTTPS MCP tools (requires Team runs `all`, an online paired runner with an active Copilot grant and a working container engine). |

[Compare permissions, preconditions and limits](docs/architecture/runtime-capability-matrix.md)
or [pair a BYOC runner](docs/operations.md#pair-a-runner). BYOC v1 ships single-PR
runtime parity with parallel runs across issues; multi-PR per-piece swarm, local stdio
MCP sandboxing and BYOC scheduled jobs remain deferred.

For recurring work, [Jobs](docs/architecture/README.md#schedule-a-job) can produce
reports, stage issues for you to publish or request a draft PR. The draft PR option
opens a GitHub tracking issue automatically. Keep the factory running even when the
browser is closed.

## Quick start

For local development, use **Node 24.22.3**, **npm 12.2.3** and Bash (Git Bash on
Windows). Factory-managed runs also need **Git 2.38+**. From a checkout:

```bash
npm ci --ignore-scripts --strict-peer-deps
npm run build
npm start
```

The server listens on `127.0.0.1:3000` and creates a private `data/` directory.
For first setup, leave it running and use a **second interactive terminal** in
the same checkout:

```bash
node dist/server/main.js setup-code
```

Open [the setup page](http://127.0.0.1:3000/setup), enter the code within ten
minutes and choose **Pair this browser**. Sign in with GitHub and approve the
device code in GitHub. The account that claims the factory becomes its owner.

> [!IMPORTANT]
> Connecting a writable repository can create a `software-factory-artifacts-<owner-alias>`
> branch. Screenshots can be uploaded **before** you publish an issue. The
> [branch and its history](docs/architecture/data-model.md#artifact-branch) are
> visible to repository readers, including the public on a public repository.

In **Settings → Connections**, choose how to connect:

- **GitHub.com:** install the [GitHub App](https://github.com/apps/arolariu-software-factory)
  on the repository, enable repository authorization if necessary, enter its URL
  and choose **Connect repository**.
- **Classic Git:** choose a folder on the desktop, or [register the repository
  root on the server](docs/operations.md#classic-git). Review the target and
  artifact branches before confirming. Copilot inference still needs authorization.

For a hosted installation or the desktop application, follow the
[operations guide](docs/operations.md) instead of exposing the development server.

## Check Copilot access

In **Settings → Connections**, select **Link GitHub Copilot**, approve the device code and
choose **Check Copilot catalog** for the account. This checks models and available
quota without starting a run. A missing quota is not a zero balance.

For an independent check from a development build, set `FACTORY_GITHUB_CLIENT_ID`
to the public client ID of your device-flow GitHub App and run this in an
interactive terminal:

```bash
bash scripts/check-copilot-access.sh
```

The check uses a fresh device approval. It reports SDK authentication and model
counts, not a subscription name. It sends no prompt. See [troubleshooting](SUPPORT.md)
if access works but a run is unavailable.

## Explore the project

The [architecture guide](docs/architecture/README.md) maps the Svelte portal,
Fastify server, SQLite stores, Rust runner and desktop shell to their source.
The [decision register](docs/adr/README.md) separates accepted decisions from
proposals. For help, see [Support](SUPPORT.md); for a sensitive report, use the
[private contact instructions](SECURITY.md).
