# Getting help

For a possible vulnerability, leaked credential or exposure of private data,
[report it privately](SECURITY.md). For other problems, start with the symptom
below. Use [local setup](README.md#quick-start) for a checkout and
[operations](docs/operations.md) for hosted or desktop installations.

## Setup and access

| Symptom | First check |
|---|---|
| The local portal will not open | Build before starting. Try `curl -fsS http://127.0.0.1:3000/healthz`. Expect `{"status":"ok"}`. Open `/setup` in a browser; plain `curl /` does not request an HTML navigation. |
| Setup rejects the code | Start the current build first. Run `node dist/server/main.js setup-code` in an interactive terminal with the same data directory and origin. Use it within ten minutes on an unclaimed instance. Desktop uses native setup. |
| GitHub approval seems stuck | The host pairing code goes into the portal. The GitHub device code goes into GitHub. Return to the portal and choose **Check approval**. Use the account that claimed the instance. |
| A repository is missing or stale | Check the GitHub App installation, repository authorization and connection in **Settings → Connections**. Reconnect if necessary, then **Sync**. [How Sync works](docs/operations.md#repository-sync) |
| No models or quota appear | Link GitHub Copilot separately and check the [catalog](README.md#check-copilot-access). A missing measurement is not a zero balance. |

## Runs and jobs

**Start run is missing.** Expand an open GitHub.com issue and check for an
existing run. If you see “Task launch is unavailable for this issue,” check
**Team runs** in **Settings → Managed Runtimes → GitHub**. Choose
**Factory-managed only** or **All runtimes** and select **Save team runs**.
The separate **Start task** button is for the [development trial](docs/live-proofs.md#single-session-trials).

**Start run is disabled.** Open **Configure run** to see the reason for
each runtime. Verify the default Copilot account and [installation permissions](docs/architecture/runtime-capability-matrix.md#admission-and-defaults).
GitHub-managed and BYOC require **All runtimes**. Factory-managed runs need
Git 2.38+ on the factory host. A catalog check alone does not grant repository access.

**A runner is paired but cannot take work.** Check its own Copilot grant,
`factory-runner status` and `factory-runner doctor` on the runner host.
Resolve [role loadout problems](docs/architecture/runtime-capability-matrix.md#what-a-loadout-preview-means),
including local stdio MCP tools. A busy runner can queue a pass. BYOC executes
issue runs, not [scheduled jobs](docs/architecture/README.md#schedule-a-job).
After `RUNNER_LOST`, **Recheck** can [bind another eligible runner](docs/architecture/diagrams/m4-runner-and-lease-states.md)
if the original machine is still unavailable.

**A write or merge was interrupted.** Inspect the linked issue, PR or artifact
branch before using **Recheck**. A timeout is not proof that a write failed.
If the reviewed head changed, inspect the new revision before confirming
again. [Recovery and backups](docs/operations.md#recovery-and-backups)

## Share a reproducible report

[Search existing issues](https://github.com/arolariu/software-factory/issues)
or [open a report](https://github.com/arolariu/software-factory/issues/new/choose).
Include the commit or build revision from `/api/build` if available, deployment,
runtime, OS, browser, minimal steps, expected and observed results, and any
non-sensitive error code. For a question, say what you tried and where it stopped.

Use invented repository names and data. Crop and redact screenshots **before**
uploading. Do not attach full logs, a data directory, credentials, approval
codes, prompts, transcripts or private links.
