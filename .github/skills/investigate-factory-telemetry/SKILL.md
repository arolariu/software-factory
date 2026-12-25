---
name: investigate-factory-telemetry
description: Use when a development copy of Software Factory froze, crashed, was slow, failed without a message, got a run stuck or did anything else unexpected, and a developer of this repository wants the cause, or asks about its telemetry, traces, metrics, logs or diagnostics.
---

# Investigate Factory telemetry

Finds the cause of a problem in what the app recorded. The record that names the cause is often not in the request that suffered: one blocked database call stops the whole server.

Read only. Never change, move or delete anything in a data folder, and don't stop or restart a copy before the developer agreed. Never open `credentials.sqlite` or `management-vault.key`, and never print prompts, transcripts, titles or payloads. Codes, names, times and IDs are enough. If the developer asks for such content, point them to the run's **Activity** tab, where they set the level to Debug to see tool calls.

Run everything from the root of the checkout, in Bash. On Windows that is Git Bash (`C:\Program Files\Git\bin\bash.exe`), not the `bash.exe` of WSL.

## 1. Find the right data

```bash
date; date -u                              # the developer's time and the records' time, which is UTC
bash scripts/dev-instance.sh status web    # a running copy, with its checkout and data folder
bash scripts/dev-instance.sh data web      # the usual data folder of this checkout, or of desktop
```

Use the data folder of the running copy if that is the one with the problem. Otherwise run `data` in the checkout that had it, because each has its own web data. All desktop development copies share one folder. If the developer names a folder, use that, and skip `status` and `data`: they describe this checkout only.

Compare the time of the problem with the first line of `overview`. If the recording doesn't cover it, say so. `state` and `run` can still answer, because the database keeps more than the telemetry. If they don't, go to step 4.

## 2. Overview, then the moment

```bash
tool=.github/skills/investigate-factory-telemetry/telemetry.mjs
node $tool overview <data> [from] [to]     # failures, stalls, restarts, lost records, slowest work
node $tool around <data> <time> [seconds]  # everything near a moment, 5 seconds unless you say
node $tool trace <data> <id>               # one request or job as a tree
node $tool state <data>                    # problem codes in the database, and the latest runs
node $tool run <data> <run id>             # one run: its writes to GitHub and its session events
```

Also read `<data>/telemetry/desktop.log` for the desktop app: its window, tray and server process write there. For a server that didn't start, read the output of its start command.

| What you see | What it means |
|---|---|
| `Server stalled` | The one thread that serves everything was busy or blocked, or the computer slept. Find the trace that lasted through the gap. |
| A slow request in the browser, a fast one on the server | It waited before the server took it. Look at what ran just before, in other traces. |
| `SQLITE_BUSY`, or `DB_SLOW_QUERY` with no more work than usual | Something else held the database. Each wait blocks everything for up to about 5 seconds, and several in a row look like one long freeze. The recording doesn't name the holder. Ask what had the file open. While it happens, `lsof factory.sqlite` or Resource Monitor on Windows shows it. |
| Restarts | A crash or a stop. Look at the last records before it, and at the first `server.startup` after it. |
| `Records lost` above 0 | The queue was full. A missing record proves nothing for that time. |
| The run is wrong, but the telemetry is clean | Use `state` and `run`. The model's own work is recorded there, not in the telemetry. |
| No `browser` records | The page wasn't open or signed in, or was blocked. You know only the server's side. |

`HTTP_CLIENT_PROBLEM` is a request that the server refused, and is often normal.

## 3. Find the cause in the code

Error frames such as `dist/server/slices/…/sync.js:120` belong to the same path in `src/`, with other line numbers. Desktop frames name `desktop-sidecar.js`; search for the event or error code instead. Make sure that you read the commit that ran: `/api/build` names it on a running web copy, and otherwise `git reflog --date=iso` shows what was checked out then. If a code isn't in the source, another version wrote it.

Then try to prove yourself wrong: name one other explanation and the record that rules it out. Keep apart what a record shows, what you conclude, and what nothing shows.

## 4. If the recording isn't enough

Reproduce it, on an empty folder outside the checkout (`FACTORY_DATA_DIR`) and another port (`PORT`), never on the developer's data. `bash scripts/dev-instance.sh start web` builds this checkout and records all traces, and metrics each second. `npm start` records metrics each 10 seconds and keeps only the last 20 MB. If the code emits nothing where you need it, add a log event or a span there, reproduce, and remove it or propose to keep it.

## 5. Report

1. The cause in one sentence, and how sure you are.
2. The timeline in the developer's time, with trace IDs.
3. Why they saw what they saw.
4. What you ruled out, and what remains unknown.
5. The fix you propose, or the next check. Change code only if they asked for a fix.
