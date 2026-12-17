# <img src="src-tauri/app/icons/icon.svg" width="40" height="40" alt=""> Software Factory

**Take a GitHub issue from plan to reviewed pull request with GitHub Copilot.**
Software Factory is a self-hosted portal for one owner. You choose where the
code runs, approve the plan before implementation and decide whether to merge.
Each run keeps its plan, changes and reviews on one branch and one pull request.

[Quick start](#quick-start) · [Deploy](docs/operations.md) · [Documentation](docs/README.md) ·
[Get help](SUPPORT.md) · [Contribute](CONTRIBUTING.md) · [Security](SECURITY.md)

## From issue to pull request

1. **Pick an open issue.** Triage work across connected GitHub.com repositories.
   Start from an existing issue or ask Copilot for a draft informed by repository
   docs. You can publish an issue without starting a run.
2. **Choose a runtime.** Open **Configure run** to see available options and
   models. **Start run** asks Copilot to plan, not to implement.
3. **Review the plan.** Inspect the proposed pieces, dependencies and acceptance
   checks on the draft PR. Approve that revision, request changes or reject it.
4. **Inspect the result.** Follow implementation and review in **Runs**.
   Read findings and checks, inspect changes in **Files** and open the PR on
   GitHub. Merge there or explicitly confirm the reviewed head in the portal.
   **There is no automatic merge.**

**Overview** collects decisions across repositories. **Insights** shows measured
usage by stage, model and run. For recurring work, [Jobs](docs/architecture/README.md#schedule-a-job)
can save reports, stage issues for publication or open a tracking issue and
assign Copilot to prepare a draft PR.

## Choose where Copilot runs

| Runtime | Where code executes | What to know |
|---|---|---|
| **GitHub-managed** | GitHub's Copilot cloud agent | The repository must allow Copilot assignment. GitHub controls the agent environment. |
| **Factory-managed** | Local SDK sessions on the factory host | File and shell tools run as the factory user. **Not a sandbox**: use trusted repositories only. |
| **Bring your own compute (BYOC)** | A container per pass on a [paired runner](docs/operations.md#pair-a-runner) | Use your own compute, pinned skills and plugins, and remote HTTPS MCP tools. The runner needs its own Copilot authorization and a working container engine. |

The runtime stays fixed for the run. [Compare requirements and limits](docs/architecture/runtime-capability-matrix.md)
before granting access. Running the agent locally still sends model requests
to Copilot. Keep the factory running to advance work; the browser can close.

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

Install the [GitHub App](https://github.com/apps/arolariu-software-factory) on
the repositories you want to use. In **Settings → Connections**, enable
repository authorization if needed, enter a GitHub.com repository URL, select
**Connect repository** and approve access.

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
