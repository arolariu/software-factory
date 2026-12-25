---
name: launch-web-app
description: Use when a developer of this repository wants to launch, start, run, restart or redeploy the Software Factory web app or portal live on this computer, for example on port 3000, or asks for a new build in the browser.
---

# Launch the web app

Builds this checkout and serves it at `http://127.0.0.1:3000`, or at another `PORT`. Never stop a running copy before the developer has agreed to it in this conversation. A copy can be busy with a run.

Run everything from the root of the checkout, in Bash. On Windows that is Git Bash (`C:\Program Files\Git\bin\bash.exe`), not the `bash.exe` of WSL.

## 1. Look

```bash
git log -1 --oneline; git status --short
bash scripts/dev-instance.sh status web
bash scripts/dev-instance.sh data web
```

The `data` command needs `node_modules`. If that folder is missing, run `npm ci --ignore-scripts --strict-peer-deps` before it, but not while a copy or a build from this checkout runs.

If the script reports an error, stop and say so. It is no proof that nothing runs.

## 2. Ask

Ask one question that covers everything below that applies. If nothing applies, go on.

| What you saw | What to ask |
|---|---|
| `Running: pid …` | Whether to stop that copy and deploy the new build. Give its pid, start, port, checkout and data folder. Name the branch and commit that would replace it. |
| `Its data folder: …` differs from `Data folder: …` | Which of the two the new build should use. Propose the running copy's. Before you ask, run `data web` with `FACTORY_DATA_DIR` set to it, so that you can ask about an upgrade too. If it is `unknown`, ask which folder that copy uses, run `data web` on the answer, and stop nothing until you know it. |
| `Upgrade: …` | Whether to upgrade this data, start with an empty folder instead, or not start. Older builds can't open the data afterwards, so an unmerged branch locks `main` out of it. Startup keeps a copy in `backups/`. |
| `Busy: …` | Nothing: another build is replacing the files of this checkout. Say so, and wait until the line is gone. Then repeat step 1. |
| `Port … belongs to another program` | Which port to use instead. Set it as `PORT`, and repeat step 1 to see that it is free. Leave that program alone. |
| `Can't open: …` | Which checkout to launch, or whether to start with an empty folder. This one can't open the data. Leave the old copy running until that is settled. An empty folder still needs the old copy of this checkout stopped, so ask for that too. |

Do only what the answer covers. A yes to stopping is no yes to upgrading. If they decline everything, change nothing and end here.

Never build while a copy from this checkout keeps running, not even for another port: the build replaces the files that it serves. Offer a new worktree instead (`git worktree add --detach <folder> <commit>`), and start there from step 1. Its data is empty, and two servers can't share one data folder.

For an empty folder, create one outside the checkout and set `FACTORY_DATA_DIR` to it. Set that and `PORT` again in each new shell.

## 3. Stop, then build and start

```bash
bash scripts/dev-instance.sh stop web <pid>   # only a copy that the developer agreed to stop
bash scripts/dev-instance.sh start web        # builds, then serves and does not return: run it detached
```

- The last command builds this checkout and then is the server itself. Run it with your tool's option for a detached process, so that it outlives this session.
- Install packages with `npm ci --ignore-scripts --strict-peer-deps` if the build lacks a package.
- If it says that a process may run a web server from this checkout, and `status web` doesn't list that process, don't stop it. Name it to the developer, who can end it.
- If the build fails, the command ends and says so. Report it. Do not start an older build in its place.

## 4. Confirm

```bash
curl -fsS --retry 180 --retry-delay 1 --retry-all-errors "http://127.0.0.1:${PORT:-3000}/healthz"
curl -fsS "http://127.0.0.1:${PORT:-3000}/api/build"
```

The first waits up to three minutes for the build and the start, and then says `ok`. If the start command ended, don't wait for it. The second names the commit from step 1. Then tell the developer the address, the branch and commit, the data folder, and whether setup is needed. For the setup code, they run `node dist/server/main.js setup-code` in their own terminal, with the same `FACTORY_DATA_DIR`. Mention uncommitted changes, because the commit doesn't show them.

If it doesn't answer, read the output of the start command. It names the problem, such as `INSTANCE_LOCKED` when another server uses the same data.

## Good to know

- **Data:** each checkout has its own `data/`. The main checkout holds the real factory. A worktree starts empty.
- **Telemetry:** the start command records every trace and log, and metrics each second, in the folder after `Telemetry:` from step 1. It keeps up to 2 GB in `history/` there. Its own output shows only what goes wrong at startup. Use the `investigate-factory-telemetry` skill to read the recording.
