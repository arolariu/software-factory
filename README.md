# <img src="src-tauri/app/icons/icon.svg" width="40" height="40" alt=""> Software Factory

**Turn an issue into a reviewed pull request with GitHub Copilot.** Software
Factory is a self-hosted portal for one owner. You choose where Copilot works,
approve the plan before implementation and decide whether to merge. Each run
keeps its plan, changes and reviews together on one branch and one pull request
in the repository.

[Quick start](#quick-start) · [Deploy](docs/operations.md) · [Documentation](docs/README.md) ·
[Get help](SUPPORT.md) · [Contribute](CONTRIBUTING.md) · [Security](SECURITY.md)

## From issue to pull request

1. **Choose the work.** Triage issues and pull requests across connected
   repositories. Start from an open issue, write one yourself, ask Copilot for
   a quick draft informed by repository documentation, or use
   [Brainstorm with AI](docs/operations.md#brainstorm-a-work-item) to steer
   2–20 peers toward agreement on the idea, with up to three working at a time.
   Reopen sessions under **Issues > Brainstorming** and review the wording
   yourself. Publishing an issue and starting a run are separate actions.
2. **Choose a runtime and review the plan.** **Configure run** shows available
   options and models. **Start run** asks Copilot to plan, not implement.
   Inspect the proposed pieces, dependencies and acceptance checks on the draft
   pull request. Approve that revision, request changes or reject it.
3. **Follow the run.** **Overview** collects decisions across repositories.
   Open a run to inspect its plan, pieces, checks, sessions and activity.
   **Files** shows read-only evidence at the PR head. In **Insights**, select a
   flow or time interval to compare its contribution with measured cost.
4. **Decide whether to merge.** Review the final head and merge on GitHub, use
   Git locally or explicitly confirm the reviewed head in the portal. A
   completed review never triggers an automatic merge.

GitHub.com issues support both modes below. [Classic Git](docs/operations.md#classic-git)
connects a trusted repository on the factory host without a Git server or
repository grant. It uses **factory-managed only**, with a private clone per
run. Issues, local pull requests and run history live on a separate branch in
that repository.

| Run mode | Where the work happens | Choose it when |
|---|---|---|
| **GitHub-managed** | GitHub's Copilot cloud agent | The repository must allow Copilot assignment. GitHub controls the agent environment. |
| **Factory-managed** | Local SDK sessions on the factory host | File and shell tools run as the factory user. **Not a sandbox**: use trusted repositories only. |

The runtime stays fixed for the run. [Compare requirements and limits](docs/architecture/runtime-capability-matrix.md)
before granting access. Running the agent locally still sends model requests
to Copilot. Keep the factory running to advance work; the browser can close.
For recurring work, [Jobs](docs/architecture/README.md#schedule-a-job) can save
reports, stage issues for publication or open a tracking issue and assign Copilot
to prepare a draft pull request.

## Quick start

For **local development**, use Bash (Git Bash on Windows) and the
[pinned toolchain](package.json): Node.js **24.22.3** and npm **12.2.3**.
Factory-managed runs need Git **2.38+**. For a [Linux container](docs/operations.md#linux-container)
or the [desktop app](docs/operations.md#desktop), use the deployment instructions instead.

```bash
git clone https://github.com/arolariu/software-factory.git
cd software-factory
npm ci --ignore-scripts --strict-peer-deps
npm run build
npm start
```

The server listens on `127.0.0.1:3000` and creates `data/` in the checkout.
Keep that directory private. For first setup, leave the server running and
open a **second interactive terminal** in the same checkout:

```bash
node dist/server/main.js setup-code
```

Open [the setup page](http://127.0.0.1:3000/setup). Enter the single-use code
within ten minutes and choose **Pair this browser**. Select **Sign in with GitHub**,
approve the separate device code on GitHub, then return and select **Check approval**.
The account that claims the instance is its only owner.

> [!IMPORTANT]
> Connecting a writable repository can create a
> `software-factory-artifacts-<owner-alias>` branch. Its [contents and history](docs/architecture/data-model.md#artifact-branch)
> are visible to repository readers, including the public on public repositories.
> This can include run instructions, feedback, job outputs and screenshots
> uploaded **before** you publish an issue.

In **Settings → Connections**, choose how to connect:

- **GitHub.com:** install the [GitHub App](https://github.com/apps/arolariu-software-factory)
  on the repository, enable repository authorization if necessary, enter its URL
  and choose **Connect repository**.
- **Classic Git:** choose a folder on the desktop, or [register the repository
  root on the server](docs/operations.md#classic-git). Review the target and
  artifact branches before confirming. Copilot inference still needs authorization.

For a hosted installation or the desktop application, follow the
[operations guide](docs/operations.md) instead of exposing the development server.

## Update

When a newer [release](https://github.com/arolariu/software-factory/releases) exists, the
portal shows a banner. The desktop app installs it with **Download & install**. A checkout
shows one command, `bash scripts/update.sh vX.Y.Z`, to run with the server stopped. A container
shows only the notice. See [Update the app](docs/operations.md#update-the-app). Installations
from before the first release with this check have no banner, so install that release by hand
once. Releases are made as described in [Release a version](docs/operations.md#release-a-version).

## Check Copilot access

In **Settings → Connections**, select **Link GitHub Copilot** and approve the
device code. Select **Check Copilot catalog** for the account to see models
and available quota without launching a run. This approval is separate from
sign-in and repository access. A successful catalog check does not guarantee
that a particular repository or runtime is eligible. A development build also
offers a [standalone SDK check](docs/live-proofs.md#check-copilot-access).

Open **Issues** and expand an open issue to start. If a choice is unavailable,
see [troubleshooting](SUPPORT.md). To explore the implementation without
connecting an account, start with the [architecture map](docs/architecture/README.md)
and [local checks](CONTRIBUTING.md#work-locally).
