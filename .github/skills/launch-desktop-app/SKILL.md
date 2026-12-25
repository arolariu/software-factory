---
name: launch-desktop-app
description: Use when a developer of this repository wants to launch, start, run, restart or redeploy the Software Factory desktop app, the Tauri window or tray app, as a development build on this computer.
---

# Launch the desktop app

Builds this checkout and opens it as **Software Factory Dev**. Never stop a running copy before the developer has agreed to it in this conversation. A copy can hold unsaved text or be busy with a run.

Run everything from the root of the checkout, in Bash. On Windows that is Git Bash (`C:\Program Files\Git\bin\bash.exe`), not the `bash.exe` of WSL.

## 1. Look

```bash
git log -1 --oneline; git status --short
bash scripts/dev-instance.sh status desktop
bash scripts/dev-instance.sh status web
bash scripts/dev-instance.sh data desktop
```

The `data` command needs `node_modules`. If that folder is missing, run `npm ci --ignore-scripts --strict-peer-deps` before it, but not while a copy or a build from this checkout runs.

If the script reports an error, stop and say so. It is no proof that nothing runs.

The web app matters too: this build deletes `dist/`, and a web server from the same checkout then serves broken pages.

## 2. Ask

Ask one question that covers everything below that applies. If nothing applies, go on.

| What you saw | What to ask |
|---|---|
| A desktop copy runs, from any checkout | How to end it. Only one development copy can run. Offer: they choose **Quit** in its tray, which protects unsaved text, or you stop it, which loses that text. Give its pid, start and checkout, and the branch and commit that would replace it. |
| A web server runs from this checkout | Whether to stop it, and whether to start it again afterwards with the `launch-web-app` skill. Note its port and data folder for that. |
| `Busy: …` | Nothing: another start is still building. Say so, and wait for its app. Don't start a second one. When the line is gone, repeat step 1: if no copy runs, that build failed. |
| `Upgrade: …` | Whether to upgrade the development data. Older builds can't open it afterwards. |
| `Can't open: …` | Which checkout to launch. This one can't open the data. Leave the old copy running until that is settled. |

Do only what the answer covers. If they decline, change nothing and end here. A web server from another checkout can stay. If one from this checkout has to keep running, offer to launch the app from a new worktree (`git worktree add --detach <folder> <commit>`), and start there from step 1.

An installed Software Factory is not in the list and has its own data. Never stop it.

## 3. Stop, build, start

```bash
bash scripts/dev-instance.sh stop desktop <pid>   # only copies that the developer agreed to stop
bash scripts/dev-instance.sh stop web <pid>
bash scripts/dev-instance.sh start desktop        # does not return: run it detached
```

- The last command builds the app, opens it and stays until it closes. Run it with your tool's option for a detached process, so that the app outlives this session.
- If it says that a process may run a web server from this checkout, and `status web` doesn't list that process, don't stop it. Name it to the developer, who can end it.
- The first build takes about five minutes, later ones less. Say so, and wait for `Running:` in `status desktop`.
- It needs `rustup` with the toolchain that `scripts/package-desktop-sidecar.sh` names. Don't use a plain `cargo run`: that opens the installed app's data.
- `ERR_INVALID_AUTH` comes from the developer's own `~/.npmrc`. Leave that file alone. Set `NPM_CONFIG_USERCONFIG` to a temporary file that holds only the `registry=` line, and say that you did.

## 4. Confirm

Read `desktop.log` in the folder after `Telemetry:` from step 1. Copy the path: the installed app has a folder of nearly the same name. The portal needs a moment after `Running:` appears, so read the log every few seconds until its newest start says one of these, for up to a minute:

- `The portal works.` The launch succeeded.
- `the portal doesn't work`, or an error. The launch failed. The lines before it and the output of the start command name the problem.

If the start command ends, or neither line comes in a minute, the launch failed too.

Then tell the developer that the window is open, the branch and commit, the data folder, and whether setup is needed. Mention uncommitted changes, because the commit doesn't show them.

The start command records every trace and log, and metrics each second, in that same folder. It keeps up to 2 GB in `history/` there. Use the `investigate-factory-telemetry` skill to read the recording.
