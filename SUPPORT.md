# Getting help

For a possible vulnerability or exposure of private data, follow the
[security policy](SECURITY.md) instead of opening an issue.

| Symptom | First check |
|---|---|
| The portal will not open | Build before starting. Request `/healthz` for readiness; a plain `curl /` is not a browser navigation. Check the [deployment settings](docs/operations.md). |
| The setup code fails | Run `setup-code` in a terminal after starting the server, using the same data directory and origin. Codes expire after ten minutes. Desktop uses native setup. |
| A repository is unavailable | Check the app installation, reconnect if authorization expired and use **Sync**. [How Sync works](docs/operations.md#repository-sync) |
| Copilot works but **Start run** is unavailable | Check the open issue, Team runs policy, linked account and [permissions for your mode](docs/architecture/runtime-capability-matrix.md#admission-and-defaults). Catalog access alone is not run access. |
| A write needs recovery | Inspect the linked pull request or artifact branch before using **Recheck**. Don't repeat a write blindly. [Recovery and backups](docs/operations.md#recovery-and-backups) |
| A paired runner is online but cannot start a run | Check **Team runs** is `all`, the runner's own Copilot authorization, the container engine and the [default role loadouts](docs/architecture/runtime-capability-matrix.md#what-a-loadout-preview-means). |

Still stuck? [Search existing issues](https://github.com/arolariu/software-factory/issues)
or [open an issue](https://github.com/arolariu/software-factory/issues/new/choose).
Include the build revision from `/api/build`, deployment type, relevant run mode,
steps with synthetic data and the exact **non-sensitive** error code. For a
question, describe what you tried and where you got stuck.

Do not attach a data directory, full logs, device codes, credentials, real issue
text or private repository links. Crop and redact screenshots before uploading.
