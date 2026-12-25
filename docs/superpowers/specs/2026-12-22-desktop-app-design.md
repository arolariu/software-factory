# Standalone desktop app

**Status:** Approved by the owner, 2026-12-23, and built. The owner asked for one
addition, the [message contract](#the-message-contract). Planning then added two
messages to it, `command` and `drafts`. Building it added `server` and the folder in `saved`. The
[finished plan](https://github.com/arolariu/software-factory/blob/4f70d07098bade1a1ca8c89773c8f3453885771c/docs/superpowers/plans/2026-12-23-desktop-app.md)
is in the history.

Someone installs Software Factory and never opens a browser. The app supplies
what the browser used to, plus what only a desktop app can: notifications, a
tray, the system's file explorer, a single running copy and a proper life
cycle. The Svelte portal and the Fastify server stay as they are inside it.

## Why

In the owner's words, the user "just wants to run our app as a standalone app,
not as a browser tab". The Tauri host should provide "notifications, file
explorer, singleton semantics, proper lifecycle, proper controls and so on",
using Tauri "as much as possible" for quality-of-life features.

Today the app is a bare window around the portal. In several ways it's worse
than a browser tab:

| Today | Where it comes from |
|---|---|
| Closing the window stops the server. Local sessions are aborted and unsaved drafts are lost, with no prompt. | [Run loop](../../../src-tauri/app/src/main.rs), [session supervisor](../../../src/server/slices/runs/runtimes/factory-managed/sessions/supervisor.ts); WebView2 never fires `beforeunload` when a window closes |
| Nothing appears until the server is ready: 3.4 to 3.7 s, or 7.2 s the first time. | Measured on one Windows machine with an 18 December build. About 3 s is spent loading 1,909 separate modules. |
| Files dropped on the page never reach it. | Tauri replaces the web view's drop target unless told not to |
| Zoom shortcuts do nothing, and the count in the page title never reaches the window. | [`open_window`](../../../src-tauri/app/src/main.rs) uses the defaults |
| Portal links meant for a new tab do nothing, including **Open sign-in in a new tab**. | The new-window handler refuses every portal address |
| Opening the app twice shows an error. | The data directory is locked by the first copy |
| Every restart needs a new GitHub sign-in, and so does every 8 hours. | The [session cookie](../../../src/server/core/http/guards.ts) has no expiry, so it isn't saved; sessions last a [fixed 8 hours](../../../src/server/slices/identity/constants.ts) |
| If the server stops unexpectedly, the whole app exits. | [Supervisor](../../../src-tauri/supervisor/src/lib.rs) exit handler |
| On Linux the app very likely closes itself right after starting. | Linux stops the server when the [thread that started it](../../../src-tauri/supervisor/src/platform/unix.rs) ends, and [start-up](../../../src-tauri/app/src/main.rs) uses a short-lived thread |
| CI has packaged nothing since 15 December. | The [desktop workflow](../../../.github/workflows/desktop-ci.yml) stops at `npm run coverage` before packaging, on all 12 pushes since |

The start times were measured, and a small test confirmed how Linux treats the
server when its starting thread ends. The rest comes from reading our code and the
Tauri 2.12.6 and wry 0.57.4 sources, so reproduce each one before fixing it.

## What the owner decided

- The app is standalone, and the host provides the features quoted above.
- Closing the window keeps the app running in the tray.
- On the desktop you stay signed in until you sign out. Hosted factories keep
  their own limit.
- The operating system draws the title bar.
- The server tells the app what's happening (approach 1 below).
- Messages between TypeScript and Rust are versioned, concretely defined and built
  to grow.
- The desktop workflow gets a manual trigger, run on the branch before each step
  merges. Pull requests still don't start it. This relaxes #130, which left only
  pushes to `main`.
- Someone will try the app by hand on Windows, macOS and Linux.

The owner also saw the rest of the behavior in this document, in text and
mockups, and asked for no changes. That covers the tray menu, notifications,
file actions, the **Desktop** settings tab, one window, and what's left out.

## Goals

- The app keeps working while its window is closed, and says when it needs you.
- It appears at once and recovers by itself when the server stops.
- It behaves like other apps on Windows, macOS and Linux.
- It uses Tauri's own plugins wherever one fits.

## Not in this project

- **Getting it to people:** signing, notarization, auto-update, releases, more
  processor types and package formats. That is the next project. It needs
  certificates, which cost money and take time to get.
- **Phones.** The Node server can't run on one.
- **Left out for now, and shown to the owner:** a run in its own window (windows
  share six live connections to the server), a system-wide shortcut (it can clash
  with other apps and doesn't work on some Linux desktops), links that open the
  app (GitHub removes them from comments), and opening a workspace in an editor
  (it needs a setting for which one).

## It has failed if

- the portal page can do anything native that the server didn't approve;
- you can't tell the app is still running, or can't quit it;
- it notifies you about routine progress, or about something you're looking at;
- the tray, the badge and the window title show different counts;
- quitting loses an unsaved draft without asking;
- the hosted portal behaves differently, or desktop code spreads through it;
- test and release scripts outgrow the app again, as they had by December.

## Approaches

1. **The server tells the app (chosen by the owner).** The server already has a
   private pipe to the app. Today it's used only during start-up and then ignored.
   It will also report what's waiting, running or failed. Rust turns that into
   notifications, the tray and the badge. Buttons in the page go through the
   server, which checks who's asking, and then the app acts. The folder picker
   already works this way. It works while the window is hidden or reloading, and
   the page, which shows text written by agents and strangers, still can't call
   anything native. The cost is a small message format to maintain in Rust and
   TypeScript.
2. **The page calls Tauri.** The usual Tauri setup, with the least Rust. But
   notifications stop when the page isn't running normally, the page gains native
   powers, and the portal carries desktop-only code that also ships in the
   container.
3. **A mix.** Events as in 1, with a few Tauri commands for buttons. It uses
   Tauri's permission system as designed, but there are two channels to secure and
   each command has to repeat the server's sign-in checks.

Ruled out earlier: a separate background service (a heavier install, when the
tray already keeps the server running), and serving the portal from Tauri's own
files (its protocol returns whole responses, so it can't stream live updates).

## How it behaves

### Starting

The window opens at once with a start screen, then shows the portal. If the data
needs an upgrade first, the screen says so, and the app waits for that. If the
server can't start, the same screen says why, using the
[existing messages](../../../src-tauri/app/src/main.rs), and offers **Try again**,
**Show logs** and **Quit**. A plain system dialog remains only for the case where
the web view itself can't open.

**Start when I sign in to my computer** is off until you turn it on. It starts
the app in the tray without a window. The app registers itself again on each
start while this is on, because its location can change (an AppImage can move).
If the owner turns it off in the settings of Windows or of a Linux desktop, it's off
here too from the app's next start. macOS doesn't tell the app, so there the tab still
says that it's on.

### Opening it again

A second launch brings the first copy's window forward and exits. The data
directory lock stays as the safeguard against other processes, such as
`npm start` on the same folder.

### Closing and quitting

Closing hides the window and keeps the page alive, so drafts survive. The first
time, a notification says the app is still running. macOS doesn't need that
notification: there the app stays in the Dock, and clicking it reopens the window.
On a Linux desktop with no tray, closing minimizes the window instead of hiding it.

**Quit** is in the tray, the macOS menu and the command palette. It asks only
when it would interrupt something:

```text
Quit Software Factory?
One local session is running. Quitting stops it partway,
and you may have to retry that step.
                              [ Keep running ]   [ Quit ]
```

A **local session** is work on this computer that stops with the app: a
factory-managed run's current turn, a factory-managed job, or a discussion in
progress. If the portal holds unsaved drafts, the same dialog says so. Shutting
down the computer never asks; the app stops the server cleanly.

### If the server stops

The app restarts it after 1, 5 and then 15 seconds. The window stays open, and
the portal shows its existing "restarting or unavailable" notice until the server
is back. The app tells it when to look. After three failures within five minutes the app stops trying and shows a
dialog over the page with **Try again**, **Show logs** and **Quit**. The page
stays put, so unsaved text isn't lost. If you reload in the meantime, a small page says
the app is starting again and brings the portal back by itself. If the owner isn't looking at the
window, a notification says the app has stopped working, and the question comes once they are. If the
process that shows the page ends, the window loads the page again.

### The window

- The system draws the title bar. Size and position are remembered.
- **Back**, **Forward** and **Reload** sit at the left of the portal's top bar, in
  the desktop app only. Reload uses the portal's existing check for unsaved work.
- There is one window. GitHub links open in the browser. Portal links that ask for
  a new tab open in the same window, and their labels don't promise a new tab.
- Dropping files on the page works again on Windows and macOS. On Linux it can't yet:
  WebKitGTK gives pages no dropped files ([WebKit bug 323277](https://bugs.webkit.org/show_bug.cgi?id=323277)).
  Choosing the file with the button works there.
- On macOS the menu bar has the app, Edit, View, Go, Window and Help menus. On
  Windows and Linux the command palette has their pages and the commands below. That's
  less than the approved design asked for: full screen and the link to GitHub are only on
  macOS, where every app's menu has the like. On Windows, find has only its key. That
  opens WebView2's own find box, which a page can't.

| Action | Windows and Linux | macOS |
|---|---|---|
| Back, forward | Alt Left, Alt Right, mouse side buttons | ⌘[, ⌘] |
| Reload | Ctrl R, F5 | ⌘R |
| Zoom in, out, actual size | Ctrl +, Ctrl −, Ctrl 0, Ctrl wheel | ⌘+, ⌘−, ⌘0 |
| Find on this page | Ctrl F | ⌘F |
| Quit | Tray or command palette | ⌘Q |

Zoom runs from 50% to 200% and is remembered. WebView2 has its own find box; macOS
and Linux need a small one in the portal.

### Tray, badge and title

```text
Needs you
  Plan approval: Fix login timeout
  Ready to merge: Add CSV export
1 run in progress
---------------------------------
Open Software Factory
Settings
Quit
```

- The tray lists up to five waiting items, one line each. Choosing one opens it.
  The rest are in a submenu, such as **4 more**.
- Waiting items are runs that need you, jobs with drafts to publish, and
  discussions that are ready, have an unconfirmed publication, or stopped by
  themselves. A discussion stops by itself when it hits a problem or finishes a
  round without agreement. One you paused yourself doesn't count. The stored rounds
  and problem code tell these apart, so this needs no migration.
- The taskbar or Dock badge and the window title show the number of waiting items:
  `(2) Runs · Software Factory`. The app writes the title's count itself and drops
  the portal's own prefix, so the numbers always match. The badge on Windows has room
  for one digit, so it says `9+` from ten on.
- On Windows a hidden window has no taskbar button, so no badge. The tray icon
  therefore gets a dot whenever something waits. The count is in its tooltip on
  Windows and Linux, and beside it on macOS.
- On Windows the app draws the badge: amber when a decision is waiting and neutral
  when only actions are, as in the [product rules](../../../PRODUCT.md), with digits
  at 4.5:1 contrast. macOS chooses the badge color itself. On Linux a badge takes an entry
  in the list of apps, and an AppImage has none, so the title and the tray have to do.
- Signed out, the tray says "Sign in to see what's waiting". While the server
  restarts, it says "Restarting".

### Notifications

| When | Title | Opens |
|---|---|---|
| A run needs you | Its label in the portal, such as "Plan approval" or "Question" | The run, at that request |
| A job has drafts to publish | "1 draft to publish" | Jobs, with that job selected |
| A discussion is ready or has stopped | "Discussion ready" or "Discussion paused" | The discussion |
| A run or job fails | "Run failed" or "Job failed" | That run or job |
| A run or job finishes (off at first) | "Run merged" or "Job finished" | That run or job |
| Several within one update | "3 things need you" | Overview if a run is among them, otherwise Jobs or Brainstorming |

- The second line is the item's title and repository.
- Nothing is sent while the window is in front.
- Runs and jobs that end together are announced one by one.
- There is no **Approve** button. Approving happens with the evidence on screen.
- The first update after a start is silent, because those items aren't new. The
  exception is a start at login: if things are waiting, you get one summary.

### Files

- **Show workspace in Explorer** on a factory-managed run. It says Finder on macOS
  and Files on Linux. When the workspace is gone or on another computer, the button
  is disabled and says why.
- A saved file is announced in the portal ("insights.csv saved to Downloads") with
  **Show in Explorer**. An existing file is never overwritten.
- The folder picker for Classic Git belongs to the app's window, so it can't open
  behind it.

### Settings

A **Desktop** tab appears in Settings only in the desktop app. These are the only
new settings:

| Setting | At first |
|---|---|
| Notify me when something needs me | On |
| Notify me when a run or job fails | On |
| Notify me when a run or job finishes | Off: a run finishes when you merge it, so you already know |
| Start when I sign in to my computer | Off |
| Keep the computer awake while a local session runs | On. The screen can still turn off, and closing the lid still sleeps. |

The tab also shows the version, and the data folder and logs, each with
**Show in Explorer**.

### Signing in

On the desktop a session lasts until you sign out. It survives restarts. Browsers
cap saved cookies at 400 days, so the app renews the cookie whenever it's used.
Signing out, rebinding the owner or revoking the portal grant ends it as today.

## How it works

```mermaid
flowchart LR
  subgraph App["Desktop app (Rust, Tauri)"]
    Shell["Window, tray, badge, notifications"]
    Proxy["Local proxy"]
    Sup["Supervisor"]
  end
  Page["Portal page"] -->|"All requests"| Proxy
  Proxy -->|"Checked by the server"| Server["Fastify server"]
  Server -->|"Approved action"| Proxy
  Proxy --> Shell
  Sup -->|"Starts, stops, restarts"| Server
  Server -->|"Status lines on the private pipe"| Sup
  Sup --> Shell
  Shell -->|"Open this page, file saved"| Page
```

### Start order

1. Check for another copy.
2. Read the desktop settings and bind the proxy's port. The proxy doesn't need the
   server yet. Until it has one, it answers `503`, and a page load gets
   the small page that reloads itself.
3. Create the tray, and the window with the start screen. Skip the window when
   started at login.
4. Open the log, then start the server in the background. On Linux a server stops when the thread that
   started it ends, so the supervisor gives each one a thread that outlives it.
5. Connect the proxy to it and open the portal in the window.

The proxy keeps its port, and therefore the page's address, when the server
restarts. Only the server's port and channel token change behind it.

### The message contract

TypeScript and Rust exchange messages in six places. One versioned contract covers
all of them:

| Where | From | To | Messages |
|---|---|---|---|
| The server's output pipe | Server (TypeScript) | App (Rust) | `status`, `ended` |
| Approved actions | Server (TypeScript) | App (Rust) | `settings.read`, `settings.write`, `reveal` |
| Window requests | Page (TypeScript) | App (Rust) | `zoom`, `quit` |
| Results | App (Rust) | Page (TypeScript) | `settings`, `zoomed`, `done` |
| Page events | App (Rust) | Page (TypeScript) | `host`, `open`, `saved`, `saveFailed`, `server`, `command` |
| Answers | Page (TypeScript) | App (Rust) | `drafts` |

Every message has the same outer shape, so the outside and the contents can grow
separately:

```json
{"v":1,"type":"open","data":{"href":"/runs/3f#pending-plan"}}
```

**How it grows**

- Version 1 can gain optional fields, message types, and values in lists that are
  marked open below. Nothing else.
- Version 2 is needed to rename, remove or retype a field, to make one required, or
  to change what one means.
- The version belongs to the contract. It isn't the app's release number.
- The app and its server ship together, so they speak one version and never
  negotiate. The server sends a `status` straight after `ready`. If that first
  message is missing or has another version, the start fails with the existing
  "installation is incomplete" message.

**When something unexpected arrives**

| What arrives | What the receiver does |
|---|---|
| An unknown field | Ignores it |
| An unknown message type | Skips the message and logs the type once |
| An unknown `kind` | Shows the item with the text and link it carries |
| An unknown `outcome` | Treats it as `finished`, with the text and link it carries |
| A malformed or oversized message | Skips it, logs that it did, and keeps reading |

A bad message never stops the app, the server or the page.

**How both languages stay in step**

- TypeBox schemas in `src/shared/core` are the definition, because the server and
  the portal both load them. Rust mirrors them in one small crate that the
  supervisor and the app share.
- One samples file sits beside the schemas, and both test suites read it. It holds
  current messages, messages from an imagined later version 1, and messages to
  refuse. It lives under `src`, because the container build runs the TypeScript
  tests without `src-tauri`.
- The TypeScript tests check that every current sample fits its schema exactly, that
  every field and value in the schemas appears in a sample, and that every optional
  field is also missing from one.
- The Rust tests read every current sample into its type and write it back
  unchanged. A field that Rust doesn't know would be lost, and the test would fail.
- Both sides accept the later samples and refuse the bad ones.

So a field added in one language fails the tests until the samples and the other
language have it too. Senders are strict: the server checks a message against its
schema before it goes out, and Rust builds one from types that can't hold another shape.
Rust doesn't check lengths, because the page reads tolerantly. Receivers are tolerant,
as in the table above.

The settings file on disk has its own version, because it outlives app updates. The
app keeps fields it doesn't know when it saves. If it can't use the file, it uses the
defaults, except that the system knows whether the app starts at login. The next change
in the app's settings writes a new file and keeps the old one beside it.

### Status messages

The server's output pipe already carries its start-up lines: `key`, `error <code>`
and `ready <port>`. `upgrading` is new, because an upgrade can take longer than the
app waits for a start. After `ready`, the server writes one message per line. The app
never replies on it. Stopping still works by closing the server's input.

```json
{"v":1,"type":"status","data":{"signedIn":true,"waiting":[{"id":"run:3f:plan","kind":"run","decision":true,"label":"Plan approval","title":"Fix login timeout","place":"acme/web-portal #214","href":"/runs/3f#pending-plan","listHref":"/overview"}],"waitingTotal":1,"inProgress":1,"localSessions":1}}
{"v":1,"type":"ended","data":{"id":"run:9c","kind":"run","outcome":"failed","label":"Run failed","title":"Add CSV export","place":"acme/web-portal #198","href":"/runs/9c"}}
```

| `status` field | Type | Meaning |
|---|---|---|
| `signedIn` | True or false | The owner has a live session |
| `waiting` | Up to 20 items | Decisions first, then oldest first |
| `waitingTotal` | Whole number | Every waiting item, including any past the 20 |
| `inProgress` | Whole number | Runs under way that aren't waiting for you |
| `localSessions` | Whole number | Local sessions running now |

| Item field | Type | Meaning |
|---|---|---|
| `id` | Text, up to 320 | Stays the same while the same request waits, so the app can tell what's new |
| `kind` | `run`, `job` or `discussion`; open | What sort of thing it is |
| `decision` | True or false | A decision rather than an action. Sets the badge color. |
| `label` | Text, up to 80 | What it needs, in the portal's words |
| `title` | Text, up to 120 | Its title |
| `place` | Text, up to 200 | Its repository and number |
| `href` | Portal path, up to 1,024 | The page it opens |
| `listHref` | Portal path, up to 256 | The page that lists items like it |

`ended` has the same fields as an item, without `decision` and `listHref`. It adds
`outcome`, an open list with `failed` and `finished`.

The server writes all the words. The app only decides when and where to show them,
so a new kind of item works without changing the app.

- The server recomputes `status` from its own database every 5 seconds and writes
  it when it changed. It makes no network calls for this. Use a light read: the
  [run pulse](../../../src/server/slices/runs/pulse.ts) also totals a week of usage.
- It repeats the current status every minute, so one skipped line can't leave the
  tray out of date. If the app falls behind, the server keeps only the newest status
  instead of queueing old ones.
- A line can be up to 256 KiB. The largest status allowed today is about 42 KB in plain
  English and 191 KB at most. A test measures it, so it fails if a new text field makes it
  too large.
- Use each run's first [pending item](../../../src/server/slices/runs/control-room.ts),
  so labels and links match the portal.
- Include an item unless access to its repository is denied, which is the run
  page's rule. Don't drop items because access hasn't been rechecked lately, or
  notifications would come and go. Leave out a discussion whose repository was
  reconnected after it started, because the portal can no longer open it.
- `ended` is written once, when a run or job ends while the server is running.
- Signed out, `waiting` is empty, and `waitingTotal` and `inProgress` are 0.
  `localSessions` stays accurate, because quitting and staying awake depend on it.
- **Signed in** means the owner has a live session. The
  [existing owner lookup](../../../src/server/core/composition/workers.ts) checks
  only the GitHub grant, which outlives signing out, so check the session as well.

This crosses the runs, jobs and issues slices, so the code that gathers it belongs
in [composition](../../../src/server/core/composition/), with a small read in each
slice.

### Actions from the page

Actions use `/api/desktop/*`, which exists only in the desktop app:

1. The page calls the route like any other.
2. The server checks the owner, the origin, the CSRF token and the input. It
   answers with the exact action, marked with the `x-factory-desktop-action` header.
3. The proxy never passes that answer to the page. It performs the action and
   replies with the result. Any other answer goes through unchanged.

| Route | Message to the app | Data |
|---|---|---|
| `GET /api/desktop/settings` | `settings.read` | None |
| `PUT /api/desktop/settings` | `settings.write` | Only the settings that change |
| `POST /api/desktop/reveal` | `reveal` | `target`: `workspace` with its `path`, `saved` with its `id`, `data` or `logs` |

Both settings routes return `settings`: every setting, the app's version and the data
folder. `reveal` returns `done`. If an action fails, the page gets the server's
[usual error format](../../../src/server/core/http/problems.ts), so the portal
handles it like any other failed request.

The server resolves a workspace from the run's ID with the
[existing path guard](../../../src/server/slices/runs/runtimes/factory-managed/context.ts).
The page never sends a path. A saved file is named by an ID the app gave the page.

Zoom and quit have to work before sign-in, and neither can do harm. The proxy
handles those itself, as it does [portal storage](../../../src-tauri/app/src/storage.rs),
for requests that carry the window's proof cookie. `zoom` has a `step` of `in`, `out`
or `reset`, and returns `zoomed` with the new `percent`. `quit` has no data and
returns `done`.

### Messages to the page

| Event | Data | When |
|---|---|---|
| `host` | `platform`: `windows`, `macos` or `linux` | Before the portal loads, from the app's existing start-up script |
| `open` | `href` | A tray item or notification was chosen, or a link asked for a new tab |
| `saved` | `id`, `name` and `folder` | A file finished saving |
| `saveFailed` | `name` | A file couldn't be saved |
| `server` | None | The server stopped, or it's back |
| `command` | `name`: `back`, `forward`, `reload` or `find` | The macOS menu was used. Its shortcuts never reach the page. |

The app sends these as browser events. Any that arrive before the portal is
listening wait for it, except a `command`, which is about the page that's there. Opening
a page uses the portal's own navigation, so its checks for unsaved work apply.

Before quitting, the app asks the page whether it holds unsaved work. The page answers
with `drafts`, whose `unsaved` is true or false. If no answer comes within a second,
the app says that changes may be unsaved, so a page that hangs can't stop you quitting.

All of this lives behind one module in [the portal shell](../../../src/web/shell/).
In a browser it reports that there is no desktop app, and nothing else in the
portal needs to know.

Jobs needs a new link that selects a job. Today its page has no address for one.
### Tauri

Move from 2.12.6 to 2.13.1, with exact pins and the latest 2.x releases at build
time. Version 3 is still in alpha. Turn the default features back on, except the
one that changes permissions while running. They're off today, including X11
support on Linux.

| Need | Use |
|---|---|
| One running copy | `tauri-plugin-single-instance` |
| Size and position | `tauri-plugin-window-state`. On Linux the app keeps the size itself, because the plugin's would grow at each start on Wayland |
| Notifications | `tauri-plugin-notification` |
| Start at login | `tauri-plugin-autostart` |
| Folder picker and dialogs | `tauri-plugin-dialog`, replacing direct use of `rfd` |
| Show in Explorer, browser links | `tauri-plugin-opener` |
| Log file | `tauri-plugin-log` |
| Tray, badge, menus, zoom | Tauri itself |
| Staying awake | The `keepawake` crate; Tauri has no plugin for this. On Linux the app asks the desktop first, because GNOME and KDE don't go by the list that `keepawake` uses |

The start screen is the only page allowed to call Tauri commands. It has three,
retry, show logs and quit, and none takes an argument. It ships with the app and
shows no outside text.

Development builds need their own app identifier. Today `npm run desktop:dev` uses
the installed app's data folder, so it can migrate the owner's real database. With
a single running copy, it would also just bring the installed app forward.

### Faster start

Ship the server as a few bundled files instead of 15,000. In a rough test, the
bundle loaded in about 1.4 s instead of 3.3 s. It stopped near the end on a missing
file, so this is a direction and not a promise.

- Do it in the [packaging script](../../../scripts/package-desktop-sidecar.sh)
  only. The container and `npm start` don't change.
- Keep the native packages outside the bundle: `better-sqlite3`, `koffi`, `sharp`
  and the Copilot SDK.
- Code that finds files relative to itself will break. The test hit two cases:
  [telemetry's version lookup](../../../src/server/core/telemetry/config.ts) and the
  [built-in skills](../../../src/server/slices/skills/builtins.ts).
  [Migrations](../../../src/server/core/persistence/migrations.ts) do the same.
- Telemetry must record the same traces as before. If bundling breaks that, leave
  the telemetry packages outside too.
- Leave out packages that only the portal's build uses, such as `mermaid`.

**Targets,** on the machine that takes 3.5 s today: the start screen within half a
second, and the server ready within 2 seconds.

## Security and privacy

- No Tauri permission names an outside address. Tauri refuses commands from the
  portal's address unless one does. A test reads every permission file and fails if
  that changes.
- The app performs only what the server returned.
- Titles are written by strangers. The server removes control characters, line
  breaks and text-direction marks, and cuts them to 120 characters. The app escapes
  them for menus (`&`) and for Linux notifications, which accept markup.
- A link from a status message must be a path on the portal's own address.
- Titles never go in the log. Signed out, no titles leave the server.
- A saved sign-in cookie is useless outside the app. Requests also need the proof
  cookie and channel token, which are new on every start and never saved.

## Testing

- **Both languages:** the shared samples for the message contract, including the
  later and the bad ones, and the largest allowed status.
- **Rust:** what triggers a notification, restart timing, the tray list and title,
  settings with a damaged, older or newer file, connecting and disconnecting the
  proxy, and that an approved action never reaches the page.
- **Server:** status for signed in, signed out, denied access, job drafts and
  discussions; writing only on change; the desktop routes and their absence when
  hosted; both session lifetimes.
- **Portal:** every desktop control with and without the desktop app present.
- **Packaged server:** starts from the bundle, prints `ready`, then a status line.
  On Linux it keeps running after start-up has finished, and stops if the app is
  killed.
- **By hand, on Windows, macOS and Linux:** tray, notifications, close and reopen,
  second launch, start at login, sleep, shutdown during a session, file drop,
  downloads, zoom and find. Keep the checklist in
  [operations](../../operations.md#desktop).

Don't rebuild the installed-app test and evidence scripts that were removed in
December. The workflow only starts each finished package once and waits for one line in
its log. On macOS the window stayed empty, and nothing else could have noticed that. The
owner approved this check on 25 December 2026. Keep the separate 95% coverage gates.

**Prove these two early, because the design leans on them:**

1. On Windows, clicking a notification later, from the notification centre, opens
   the item while the app is running. Tauri's plugin reports clicks only while the
   notification is on screen. If a small Windows-specific addition can't fix that,
   keep the plugin's behavior and say so in the documentation.
2. The bundled server starts, and telemetry still works.

## Order of work

Each step leaves the app working and can be its own pull request. Run the desktop
workflow on the branch before merging each one.

1. Fix the Linux start. Add the workflow's manual trigger and get it passing, and
   let packaging run when only coverage fails, without weakening the coverage
   gates. #175 changes the same coverage command, so land it first if it will land.
2. Tauri 2.13.1, a separate development identifier, one running copy, remembered
   window, file drop, portal links and the title. Portal links are the first use of
   the message contract, so its schemas, crate, samples and tests start here.
3. Start screen, early proxy, restarts and the log.
4. The bundled server.
5. Status messages, tray, badge, notifications and the job link.
6. Close to tray, quit, stay awake and start at login.
7. The Desktop tab, showing files and announcing downloads.
8. Staying signed in.
9. Back, forward, reload, zoom, find, palette commands and the macOS menu.

## Decisions and documents to update

- A new decision record for the owner to accept: the app's native features are
  driven by the server, the page has no native permissions, and desktop sessions
  last until sign-out. It amends the proposed session limit in
  [ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md).
- [Architecture](../../architecture/README.md#deployment), its
  [deployment](../../architecture/diagrams/d1-deployment.md) and
  [trust](../../architecture/diagrams/t1-trust-boundaries-and-data-flows.md)
  diagrams, the [threat model](../../architecture/threat-model.md) and the
  [data model](../../architecture/data-model.md): the status pipe, desktop actions,
  saved sessions, the settings file and the log. The architecture guide explains how
  to add a message or start a new version.
- [Operations](../../operations.md#desktop), the
  [contributor guide](../../../CONTRIBUTING.md), the
  [product brief](../../../PRODUCT.md) and the [glossary](../../../GLOSSARY.md).

## Calls to check

The owner didn't choose these. Each is a proposal, with its reason where it isn't
obvious above.

- The tray, badge and title count runs, job drafts and discussions. The portal's own
  "need you" button still counts runs only, so it can show a lower number. Changing
  it would change the hosted portal too.
- A discussion you paused yourself isn't counted. Otherwise the count would never
  reach zero while one is parked.
- On Windows, a dot on the tray icon stands in for the badge while the window is
  closed. The mockup didn't show this.
- After three failed restarts, the message appears over the page instead of
  replacing it, so unsaved text survives.
- Quit also asks about unsaved drafts, not just local sessions.
- On a Linux desktop with no tray, closing minimizes the window.
- The first update after a start doesn't notify, except for one summary when the app
  started at login.
- Development builds use their own data folder.

## Left to the builder

Module and file names, exact wording that follows the portal's style, icon
artwork, how the find box works, log size and rotation, how to detect a Linux tray,
and how to split the steps above further.
