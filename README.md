# <img src="src-tauri/app/icons/icon.svg" width="40" height="40" alt=""> Software Factory

**Turn a GitHub issue into a pull request you have reviewed.** Copilot does the work.
You approve the plan before Copilot starts on the code, and you decide whether to merge.

Software Factory is a portal you host yourself, for one owner. Each run keeps its plan,
changes and reviews together on one branch and one pull request.

[Quick start](#quick-start) · [Deploy](docs/operations.md) · [Documentation](docs/README.md) ·
[Get help](SUPPORT.md) · [Contribute](CONTRIBUTING.md) · [Security](SECURITY.md)

![A run waiting for approval. The plan's summary has buttons to approve it, request changes or reject it. Below it are the scope, latest activity and measured usage.](docs/images/plan-approval.png)

## How a run works

1. **Choose an issue.** See the issues of all your repositories in one queue. Write a new one,
   let Copilot draft it, or [brainstorm a vague idea](docs/operations.md#brainstorm-a-work-item)
   with 2–20 agents first. Creating an issue does not start a run unless you ask for both.
2. **Approve the plan.** Copilot splits the work into small pieces with checks and puts the plan on
   a draft pull request. Approve it, ask for changes or reject it.
3. **Follow the work.** Copilot implements and reviews one piece at a time. **Overview** shows which
   runs need you. Open a run for its checks, files, activity and measured cost.
4. **Decide.** Review the final commit and merge it on GitHub or in the portal. Software Factory
   never merges on its own.

![Overview. The next decision is on the left; other requests and runs in progress are on the right. Below are stage totals, pull request outcomes, weekly usage and the model mix.](docs/images/overview.png)

## Where Copilot works

You choose a runtime for each run, and it stays the same until the run ends.

| | GitHub-managed | Factory-managed |
|---|---|---|
| **Runs on** | GitHub's Copilot cloud agent | The computer that hosts your factory |
| **Works with** | GitHub.com repositories where Copilot can be assigned | GitHub.com and [Classic Git](docs/operations.md#classic-git) repositories |
| **You choose the model for** | Planning | Planning, implementation, review and conflicts |
| **Keep in mind** | GitHub controls the environment | Agents run shell commands as the factory's user, **without a sandbox**. Use repositories you trust |

Both need Copilot access, because local runs also send model requests to Copilot. Keep the factory
running so that work can advance; you can close the browser.
[Compare requirements and limits](docs/architecture/runtime-capability-matrix.md).

## More than single issues

- **[Classic Git](docs/operations.md#classic-git)** works on a repository on the factory's own disk, with
  no Git server. Issues, local pull requests and history live on a separate branch of that repository.
- **[Jobs](docs/architecture/README.md#schedule-a-job)** run Copilot on a schedule to write reports,
  prepare issues or open draft pull requests.
- **[Insights](docs/operations.md#read-costs)** shows what each stage, model and run cost.
- **[Takeover](docs/architecture/diagrams/s14-run-takeover.md)** moves a run to another computer of yours.
- **[Libraries](docs/operations.md#customizations)** keep versioned agents, skills, plugins and MCP
  servers. Runs do not load them.

## Quick start

There are no releases yet, so build from source. These steps start a **local** factory. To host one, use
the [Linux container](docs/operations.md#linux-container). To run it in its own window, build the
[desktop app](docs/operations.md#desktop).

You need Bash (Git Bash on Windows) and the exact Node.js and npm versions in
[package.json](package.json). Node.js comes with a different npm, so install the right one with
`npm install --global npm@<version>`. Factory-managed runs also need Git 2.38 or later.
Building from source also needs `curl` and the [.NET SDK pin](tools/csharp/global.json)
for the offline C# indexer. Windows x64, Linux x64 and macOS ARM64 builds bundle
their own runtime. You don't need .NET to use an installed app.
On Windows x64, builds and repository indexing also need the
[Microsoft Visual C++ v14 Redistributable (x64)](docs/operations.md#index-a-repository)
on the factory host. The factory does not install it.
The model preparation step downloads about 124 MB of pinned IBM Granite files
for [manual repository indexing](docs/operations.md#index-a-repository).
For an [offline build](CONTRIBUTING.md#work-locally), use `--from` instead
of `--fetch`. The running factory never downloads this model.

```bash
git clone https://github.com/arolariu/software-factory.git
cd software-factory
npm ci --ignore-scripts --strict-peer-deps
npm run model:prepare -- --fetch
npm run build
npm start
```

The server listens on `127.0.0.1:3000` and keeps its data in `data/`. That folder is private. Leave the
server running, and get a setup code in a **second terminal** in the same folder:

```bash
node dist/server/main.js setup-code
```

1. Open [the setup page](http://127.0.0.1:3000/setup). Enter the code within ten minutes and choose
   **Pair this browser**.
2. Choose **Sign in with GitHub** and approve the separate code that GitHub asks for.
3. Return to the portal and choose **Check approval**. This account is now the factory's only owner.

### Connect a repository

> [!IMPORTANT]
> Connecting a repository you can write to creates a branch named
> `software-factory-artifacts-<owner-alias>`. Everyone who can read the repository can read
> [what it holds](docs/architecture/data-model.md#artifact-branch), such as run instructions, feedback,
> job output and screenshots you upload **before** you publish an issue.

Go to **Settings → Connections**:

- **GitHub.com:** install the [GitHub App](https://github.com/apps/arolariu-software-factory) on the
  repository. Enter its URL and choose **Connect repository**. Then approve the new code on GitHub and
  choose **Check approval**.
- **Classic Git:** choose a folder in the desktop app, or
  [register the repository on the server](docs/operations.md#classic-git).

### Link Copilot

1. In **Settings → Connections**, choose **Link GitHub Copilot**. Approve the code on GitHub and choose
   **Check approval**. This approval is separate from sign-in and repository access.
2. Choose **Use `<account>` as default**. Without a default account, **Start run** stays disabled.

**Check Copilot catalog** lists your models and quota without starting a run. It does not prove that a
repository can start one.

### Start a run

Open **Issues** and expand an open issue. **Start run** begins planning at once, with the runtime and
planning model shown next to it. To change them first, open **Configure run** (the gear button). If
something is unavailable, the portal says why, and [Support](SUPPORT.md) explains the fix.

## Update

When a newer [release](https://github.com/arolariu/software-factory/releases) exists, the
portal shows a banner. The desktop app installs it with **Download & install**. A checkout
shows one command, `bash scripts/update.sh vX.Y.Z`, to run with the server stopped. A container
shows only the notice. See [Update the app](docs/operations.md#update-the-app). Installations
from before the first release with this check have no banner, so install that release by hand
once. Releases are made as described in [Release a version](docs/operations.md#release-a-version).
