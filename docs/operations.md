# Operating Software Factory

Run one factory process per data directory. The browser can be closed, but the
server must be running to advance runs and scheduled jobs. If it wasn't when a job
was due, or the computer slept, the job still runs up to ten minutes later. After
that it waits for its next time. Never share a live SQLite directory between installations.

## Upgrade job calendars

Croner applies to **existing and new jobs**. Before upgrading, review and pause
affected jobs. With both day fields restricted, either now matches: `0 9 1 * 1`
runs on the first and every Monday (63 dates in 2026, previously one). To
require both, save `0 9 1 * +MON` after upgrading. A fixed time in a spring
gap moves to the first valid minute on that local date. If the gap ends at
midnight, the occurrence is skipped. Fixed times run only once in a repeated hour.
Intervals skip missing minutes and can run twice at different UTC offsets.
Numeric steps such as `15/20` keep their old meaning without rewriting files.

Stop every old scheduler sharing the artifact branch, upgrade them together
and refresh portal tabs. Do not mix versions. The first tick can start paid
work for the latest eligible minute in the preceding ten minutes, no earlier
than job creation. Check the preview and offsets before resuming. No dates
in the 366-day preview can be normal for sparse schedules.

Before rolling back, stop all schedulers and verify the older build can read
every definition and immutable version and run snapshot. If it cannot, fix
forward. Never rewrite historical files to make a downgrade work.

## Local server

Follow the [quick start](../README.md#quick-start). `npm start` runs the compiled
server on IPv4 loopback, not a development watcher. Keep the same settings in the
second terminal when issuing a setup code.

| [Startup setting](../src/server/main.ts) | Use |
|---|---|
| `PORT` | TCP port, default `3000`. The default local origin uses this port. |
| `FACTORY_DATA_DIR` | Local default: `data/` next to `dist/`. An explicit directory must already exist and be writable. Keep it private (mode `0700`); the server checks this only in a container. |
| `FACTORY_PUBLIC_ORIGIN` | Exact browser origin, with no path or trailing slash. Use canonical HTTPS behind ingress. The server answers only for this host name. |
| `FACTORY_GITHUB_CLIENT_ID` | Optional **public** client ID for a device-flow GitHub App. The [default app](https://github.com/apps/arolariu-software-factory) is built in. `FACTORY_GITHUB_PORTAL_CLIENT_ID` is a compatibility fallback. |

The [managed server](../src/server/core/composition/management-runtime.ts) registers GitHub.com.
`FACTORY_IDENTITY_CONFIG_FILE` has no effect. If it is set, startup logs one
`LEGACY_IDENTITY_IGNORED` warning without the value; remove the variable. Setup
cannot claim a database that has users but no owner.

A page visit to `localhost` is sent to `127.0.0.1`. Any other host name gets
`421 HOST_NOT_ALLOWED`, except for the health check.

Check `GET /healthz` for readiness and `GET /api/build` for build metadata.
For example, `curl -fsS http://127.0.0.1:3000/healthz` should return an `ok`
status. The server sends the HTML shell only for page navigations.

## Linux container

The [Containerfile](../Containerfile) builds the portal and server.
The build needs no model files. The final image checks the parser runtime
and tests the installed CPU encoder with a weight-free graph as the non-root
user with networking disabled.
The image build runs the full server and shared suite with two test workers
to limit startup contention. This does not change runtime concurrency.
The final image runs as the non-root `node` user. Provide:

- A private `/data` mount on host-local ext4, XFS, Btrfs or ZFS. Prepare it for
  UID/GID `1000:1000` **inside** the container, mode `0700`. A shared network
  volume, an unmounted path or a memory-backed mount is not supported.
- A canonical `FACTORY_PUBLIC_ORIGIN` such as `https://factory.example.org`.
  Forward that origin through trusted HTTPS ingress to the private HTTP listener.
  Preserve the `Host` header and allow streaming responses for run activity. nginx
  replaces the header by default, so set `proxy_set_header Host $host;`. If a proxy
  changes it, every request but the health check gets `421 HOST_NOT_ALLOWED`.
  To test the proxy, open `/api/build` through it. Pass the page on unchanged, or
  the browser refuses its start script and stays blank.
- An npm configuration file outside the checkout for the **build only**. Pass
  its path as the `npm_config` build secret, not as an image argument.

Example with Podman, an already prepared volume named `factory-data` and a
reverse proxy on the same host. Set `npm_config_path` and substitute your origin.

```bash
podman build --format docker -f Containerfile --secret "id=npm_config,src=$npm_config_path" \
  --build-arg BUILD_REVISION="$(git rev-parse HEAD)" -t software-factory .
podman run -d --name software-factory -p 127.0.0.1:3000:3000 \
  -v factory-data:/data -e FACTORY_PUBLIC_ORIGIN=https://factory.example.org software-factory
```

Podman ignores the image's health check without `--format docker`, and `/api/build` reports no
revision without the build argument.

Once healthy, run `podman exec -it software-factory node dist/server/main.js setup-code`
from a trusted terminal. Visit `/setup` at the configured **HTTPS** origin and
complete the [owner sign-in](../README.md#quick-start).

To test a build on a disposable engine, use `bash scripts/container-smoke.sh podman "$npm_config_path"`.
`both` in place of `podman` also tests an already running Rancher Desktop Moby
engine via `rdctl`. Append `--browser` for the Podman browser check. The
[smoke script](../scripts/container-smoke.sh) checks the portal entry and
preloaded modules, startup, replacement, storage and backup on test volumes,
not your live data. Its [fixture](../src/server/core/composition/portal.image.test.ts)
claims a synthetic owner and checks that the connection survives replacement
and restore. It also checks an interrupted 20-agent discussion: it must stay
paused with its saved proposal and must not resume or publish on startup. The check
needs no GitHub sign-in or provider credentials.

## Desktop

The Tauri shell supervises the Node server and a native proxy. First launch
uses the desktop setup channel instead of a terminal code. Use the application
window, not a browser pointed at the sidecar port.

The app needs [Git](https://git-scm.com) 2.38 or later on your computer.
On Windows x64, [repository indexing](#index-a-repository) also requires
the Microsoft Visual C++ v14 Redistributable (x64).

Only one copy of the app runs. Starting it again brings its window forward. The
app remembers the window's size and place. In a Wayland session on Linux, your
desktop chooses the place.

Closing the window keeps the app and its server running, so runs go on and text you
haven't saved stays. Open it again from the tray, from the Dock or by starting the app.
**Quit** in the tray ends the app and its server. It asks first if a session is running on
this computer or if you have unsaved text. On a Linux desktop without tray icons, closing
minimizes the window instead. If the app can't start and you close its window, it
quits.

You stay signed in until you sign out, also after you quit the app or restart the
computer. So whoever can use your account on this computer can open the app and approve,
publish and merge in your name. Lock the computer when you leave it, or sign out. The
window saves a cookie for this ([where](#where-the-app-keeps-its-data)). It's no use by
itself: each request also needs two secrets that are new at each start of the app and
never saved. Signing out ends the session, so the saved cookie and any copy of it stop
working. If you don't open the app for 400 days, you have to sign in again.

The window opens at once and shows that the app is starting. After an update it can say
**Updating your data** first. With a large database that takes a few minutes. If you quit
the app meanwhile, it begins again the next time. If the app can't start, for example
because the keychain is locked, the window says why. Fix that and choose **Try again**. You
don't need to restart the app, unless the window asks for it.

The tray icon lists what needs you. Choose an item to open it. On Windows and Linux a dot
on the icon means that something waits, amber for a decision and gray for anything else, and
the number of items is in its tooltip. On macOS the number is beside the icon. The window's
title shows the same number, and so does the app's icon in the Dock or in the taskbar of
Windows, which says `9+` from ten on. GNOME shows tray icons only with its
[AppIndicator extension](https://extensions.gnome.org/extension/615/appindicator-support/).
The app works without one too.

A notification tells you when something new needs you, or when a run or job fails. A click
on it opens the item. Nothing comes while you're looking at the app's window. If several
things need you at once, you get one notification. When you open the app yourself, what was
already waiting doesn't announce itself, because you see it. When it started at sign-in, you
get one summary of it. The first time, macOS only asks whether you
allow them. It shows the ones after that. One that comes right after you close the window goes
to macOS's notification center only, until you use another app.

**Settings** has a **Desktop** tab in the app. There you choose which notifications come. The
one for a run or job that finishes is off at first. You can also let the app start when you
sign in to your computer. It then waits in the tray without opening its window. On macOS, move
the app to your Applications folder first. If you turn that off in the startup settings of
Windows or of your Linux desktop, or remove the app there, it goes by that from its next start.
macOS doesn't tell the app, so there the tab still says that it's on. While a
session runs on this computer, the app keeps it awake, unless you turn that off. The screen
can still turn off, and closing the lid still sends it to sleep. On battery, many laptops with
Windows stay awake only [five minutes longer](https://learn.microsoft.com/windows/win32/api/winbase/nf-winbase-powersetrequest#remarks)
than usual. The tab shows the app's version too, and opens the data folder and the logs.

The page of a factory-managed run has a **Show workspace in Explorer** button in the app,
which opens the folder where the run's agents work. On macOS it says Finder, and on Linux
Files. If there's no folder to show, the button says why.

What you export in the app goes to your folder for downloads. The app never replaces a file
there. It adds a number to the new one's name. The portal then says where the file is and
has a button to show it.

If the server stops by itself, the app starts it again after 1, 5 and then 15
seconds. The page stays open and says that the factory is restarting. The fourth
time within five minutes, the app asks whether to try again, show the logs or quit.
Closing that question tries again, so text you haven't saved stays on the page. If you
aren't looking at the window, a notification says that the app has stopped working, and the
question comes once you do.

Runs on this computer use the tools you have, such as `npm` and `dotnet`. On macOS and Linux,
an app that you don't start from a terminal isn't told where all of them are. So it runs your
shell once, with your shell's start-up files, and takes the `PATH` from there. If the shell needs
more than 10 seconds, the app does without, and says so in its log. The server's next start asks
again. A run has an empty home folder, so it can't use a tool that needs its files in yours.
One of those is the `cargo` that `rustup` installs.

Behind a proxy, set `HTTPS_PROXY` and `NODE_USE_ENV_PROXY=1` for your session, and
`NODE_USE_SYSTEM_CA=1` too if the proxy replaces certificates with its own. The server uses
them when it talks to GitHub. Runs on this computer, whatever else uses Copilot there, and
**List tools** don't yet. They fail if the proxy is the only way out.

A link to another website opens in your browser, if it's `https` and leads to a full domain
name on the usual port. The app ignores any other link, such as one to a device in your network.

The top bar has **Back**, **Forward** and **Reload** in the app. If you have drafts,
**Reload** shows them first. The command palette has the same commands and the ones below,
except find on Windows, and the list of keyboard shortcuts has their keys. The app remembers the zoom.

| Action | Windows and Linux | macOS |
|---|---|---|
| Back, forward | Alt Left, Alt Right, side buttons of the mouse | ⌘[, ⌘], side buttons of the mouse |
| Reload | Ctrl R, F5 | ⌘R |
| Zoom in, zoom out, actual size | Ctrl +, Ctrl −, Ctrl 0, Ctrl with the wheel | ⌘+, ⌘−, ⌘0 |
| Find on this page | Ctrl F | ⌘F |
| Quit | The tray or the command palette | ⌘Q |

The logs are in `telemetry` in the data folder: `desktop.log` from the app and
[`otel.ndjson`](telemetry.md) from its server. The app's log says how long the window
and the server took to appear, whether the portal works in the window, when and why the
server stopped and, up to a limit, when a run or job ended. It never holds titles, or paths
and addresses from your work. The app
keeps three older files, and starts a new one at 2 MB. If it can't write a log, it runs
without one.

| Native host | Target for the package and smoke scripts | Package | Vault key |
|---|---|---|---|
| Linux x64 | `x86_64-unknown-linux-gnu` | AppImage | Secret Service |
| Windows x64 | `x86_64-pc-windows-msvc` | Per-user NSIS | DPAPI |
| Apple Silicon | `aarch64-apple-darwin` | DMG | Keychain |

Use the [native CI prerequisites](../.github/workflows/desktop-ci.yml) and
[install the JS dependencies](../CONTRIBUTING.md#work-locally). Run
`npm run desktop:dev` to develop, `npm run desktop:smoke -- <target>` to exercise
the staged product and `npm run desktop:package` to build the current host's
package under `src-tauri/target/desktop-package`. To specify the target and a new
output directory, use `npm run desktop:package -- <target> <output>`.
Staging the Node sidecar alone (`bash scripts/package-desktop-sidecar.sh --stage`)
does not require Rust. Staging and packaging require `curl`.
The native smoke tests, development shell and package
build still require the pinned Rust toolchain.
Desktop CI and the release workflow [unpack the finished distribution](../scripts/unpack-desktop-package.sh)
and check its own Node, parser runtime, inference worker and CPU libraries.
What the [packager](../scripts/package-desktop-sidecar.sh) makes names no publisher, so
treat it as a test build.

The app ships its server as [a bundle](../scripts/bundle-desktop-server.mjs) of a
few files, because loading thousands of small ones made it slow to start.
`npm start` and the container run the compiled files. What the bundle loads as it
runs, such as SQLite, the Copilot SDK and OpenTelemetry, stays in `node_modules`.
Packaging fails if the server can't load with only what the app ships.
In `licenses`, `THIRD-PARTY.txt` holds those of all other production packages,
because their code may be in the server's bundle or in the portal. `RUST.txt` has those
of the crates in the app, and `libvips` those of the libraries that come with sharp. In
the server's log, errors point to lines of `desktop-sidecar.js`. It isn't minified, so you can
read the code there.

A development build (`npm run desktop:dev`) has [its own identifier](../src-tauri/app/tauri.dev.conf.json),
so it keeps its own data folder and vault key. It can run beside the installed
app and never opens that app's data. Its data folder starts empty, so set it up
like a new installation. Nothing else you build does this: packages and binaries
from a plain `cargo run` use the installed app's data.

### Install, update or remove the app

A package names no publisher, so your system warns about one that you downloaded:

- **Windows.** If SmartScreen stops the installer, choose **More info**, then **Run anyway**.
  With Smart App Control turned on, Windows doesn't run it.
- **macOS.** Move the app from the disk image to **Applications** and open it. macOS says that it
  couldn't check the app. Choose **Done**, then **Open Anyway** in **System Settings → Privacy &
  Security**.
- **Linux.** Make the AppImage executable. The app needs GNOME Keyring or KWallet for its key. If
  you have no keyring yet, your desktop asks for a password for a new one.

Before you **update** by hand, choose **Quit** in the tray or in the command palette. The first versions
don't have it, and end when you close their window. While the older version runs, a newer
AppImage only brings the older one's window forward, and the Windows installer offers to end the
app without asking about unsaved text. Then install the newer version over the older one, or
replace the AppImage. The first start of the newer version
[upgrades your data](#upgrade-or-roll-back). macOS also asks for the password of your keychain,
because it can't tell that this is the same app. Choose **Always Allow**, or it asks at each start.

From the first release that has [an update check](#update-the-app), the app can do this for you.
Download that release by hand once, as above. After that, the banner installs later releases.

To **remove** the app, turn off starting at sign-in in **Settings → Desktop** and quit. Then
uninstall it on Windows, which asks whether to delete your data too, or delete the app or the
AppImage. On macOS and Linux your [data](#where-the-app-keeps-its-data) stays, and so does the
key: `dev.arolariu.softwarefactory.desktop-vault` in the keychain or keyring. Delete both if you
don't need them any more. Without the key, nobody can read the credentials in the data folder.

### Where the app keeps its data

| Native host | Data folder of the installed app | Cookie that keeps you signed in |
|---|---|---|
| Linux | `~/.local/share/dev.arolariu.softwarefactory` | `cookies` in the data folder, which only your account can open |
| Windows | `%LOCALAPPDATA%\dev.arolariu.softwarefactory` | In `EBWebView` in the data folder, encrypted for your Windows account |
| macOS | `~/Library/Application Support/dev.arolariu.softwarefactory` | `~/Library/HTTPStorages/dev.arolariu.softwarefactory.binarycookies` |

### Try the app by hand

Tests can't see a tray or a notification, and can't restart a computer. Before a release, go
through this list on each system, with an installed package and test data.

- **Start.** The window opens within half a second, without a white flash. The portal follows
  within two seconds. `desktop.log` has both times. Start the app again: its window comes
  forward, also when it's minimized or another one covers it. Move the window and restart: it's
  in the same place, except on Wayland. Restart twice more: it still has the same size.
  Maximize it, close it and open it from the tray, then quit and start: it's maximized each time.
  Leave it on a second screen, unplug that and start: you can still reach it.
- **A downloaded package.** Get the package with a browser and [install](#install-update-or-remove-the-app)
  it on a computer that never had it. Do the same with a newer version over an older one that has data.
- **An update from the previous release.** After you [publish a release](#release-a-version), install
  the previous one with data in it. Choose **Download & install** in the banner, with a local session
  running and again with none: the question names what it would interrupt, or doesn't come. The app
  starts again as the new version, in **Settings → Desktop**, with your data and your sign-in. On macOS
  the question also says that the system asks for the keychain password. Do it again with the network
  off: the banner says why, the old version still runs, and **Download from the release page** leads
  to the package. Use **Later**, reload and restart: the banner stays away until a newer release.
- **A start that fails.** Take away write access to the data folder. The start screen says
  what's wrong, and **Try again** works once that's fixed.
- **A server that stops.** End its `node` process. The page says at once that the factory is
  restarting, until it's back, and text in a composer stays. Do it four times within five
  minutes, and try all three buttons of the question.
- **A page that crashes.** Maximize the window, then end the process that shows the page: on
  Windows the app's `msedgewebview2.exe` with `--type=renderer` in its command line, on Linux
  `WebKitWebProcess`, on macOS `com.apple.WebKit.WebContent`. The portal comes back by itself. On
  Windows, end all of the app's `msedgewebview2.exe` too: a new window comes, as large as before.
- **Sleep.** Put the computer to sleep during a session and wake it an hour later. The page
  shows the present state, and nothing asks whether to try again.
- **What's waiting.** Let a run wait for you while another window is in front. The
  notification, the tray, the badge and the title show the same number, and each opens the
  right page. Click a notification late, in the system's list. Sign out: the tray shows no
  title any more.
- **Closing and quitting.** Close the window with text in a composer. Open it from the tray, from
  the Dock and by starting the app: the text is there. Quit during a local session, with a
  draft, and with neither. No `node` process stays behind. Shut down during a session: the
  run can be retried. After the server has stopped four times, choose **Quit** with a draft
  open and then **Keep running**: the question about the server comes back. Choose **Quit** in
  the tray while another app covers the window: the window comes forward with the question.
- **Closing and quitting on macOS.** Close the window in full screen: no black screen stays
  behind. Choose **Quit** in the Dock's menu with a draft open: the app asks first. Sign out
  of the computer: the app doesn't get in the way.
- **Settings.** Change everything in **Desktop** and restart. With starting at sign-in on, sign
  in to the computer: only the tray appears. Turn it off in the settings of Windows, GNOME or
  KDE and start the app: it's off in **Desktop** too.
- **Tools on macOS and Linux.** Start the app from Finder or from the file manager, not from a
  terminal. A run on this computer finds your `npm`, also one from `nvm`.
- **Files.** Show a workspace, the data folder and the logs. Export a report from **Insights**
  twice, and show the second file. On Windows, save an image from the page's menu to another
  folder. Drop a file on **Plugins**, and one beside the drop zone: that one does nothing. On Linux
  the web view gives pages no dropped files, so choose the file with the button there.
  Choose a folder for **Classic Git**.
- **Signing in.** Sign in, quit, restart the computer and open the app: you're signed in. Sign
  out and restart: you aren't.
- **Moving around.** Try every key in the table above, the side buttons of the mouse and a
  touchpad. Zoom, and restart. On macOS, choose every item of the menu.
- **Linux.** Use GNOME with and without its AppIndicator extension, and KDE, both in a Wayland
  session, and one of them with an NVIDIA card. Start a long session and leave the computer alone
  for 20 minutes: the screen may turn off, but the session goes on. On a system that's newer than
  Ubuntu 22.04,
  open a link and the data folder: the AppImage must not give its own libraries to those programs.

## Updates and releases

### Update the app

An installation that runs an old version tells the owner. About 30 seconds after the server
starts, then about once a day, it reads the newest release's `latest.json` from
[GitHub](https://github.com/arolariu/software-factory/releases). It sends no data about you, your
installation or your work. It keeps the answer in memory. A reply that can't be reached, is too
big, too slow or isn't what it expects shows nothing and logs `UPDATE_CHECK_FAILED` with a
reason code. There is no setting that turns the check off. Drafts and pre-releases are never
offered, and a build that is ahead of the release stays quiet.

When the running version is lower than the newest release, the portal shows a banner:
**Version 0.4.0 is available. You have 0.3.1.** **What's new** opens the release page. **Later**
hides the banner until a newer version than that one appears, also after a reload or a restart.
The portal saves the version in `factory.updateDismissed` in local storage. **Check for updates**
in the command palette asks GitHub now, at most once a minute. If it finds a release, the banner
comes back even after **Later**. An open page asks the server again every hour.

- **Desktop app.** **Download & install** downloads the update in the background and shows its
  progress. The app checks the signature against the key built into it, before anything on disk
  changes. Then it asks **Install the update and restart?** only if installing would interrupt a
  local session or unsaved text, and installs without a question if not. Choose **Install and
  restart** or **Not now**. The app stops its server like **Quit** does, installs, and starts again.
  The start screen says **Updating your data** if the data needs it, as after a manual update, and
  you're still signed in. On macOS the question adds that the system asks for the keychain password
  after the update. Choose **Always Allow**.
  - If something fails before the installer starts, the old version keeps running. The banner says
    why, with **Try again** and **Download from the release page**: the download failed, the
    signature didn't match, there is no room next to the app, or the offer changed. If the installer
    can't start, the server is already stopped, so the app starts again as the old version and the
    banner there says that the update couldn't be installed.
  - Some copies can't update themselves, and the banner offers no button: a development build
    (`npm run desktop:dev`), or an AppImage in a folder that you can't write to. The banner says so,
    and **What's new** has the package.
  - **A known limit:** once the installer has started, the app can't undo it. If it fails partway,
    install the release by hand over the app. Your data and the vault key are outside the app's
    folder, and the installer doesn't touch them.
- **Web checkout.** **Show command** reveals the steps. Stop the server.
  Run the update command with the new tag, for example:

  ```bash
  bash scripts/update.sh v0.4.0
  ```

  The update uses Git and npm but does not download or copy model weights.
  Before updating from a version that bundled Granite, you can keep a
  separate copy of `dist/server/models/granite` for [offline seeding](#provision-language-packs-offline).
  The new release checks the full inventory before accepting it.

  Restart the server after the update. The
  [script](../scripts/update.sh) refuses local changes, a tag that isn't on `origin` and a tag
  that isn't ahead of the checkout. It fast-forwards a branch to the tag, so `git pull` still works,
  and detaches at the tag on a detached checkout. It installs and builds the release in a folder
  next to the checkout, prunes development dependencies offline, and only
  when that works swaps `node_modules` and `dist` and moves the
  branch. If anything fails, it puts the old ones back and says which step failed. If the
  checkout already is at the tag, it says so and changes nothing. It never touches `data/`. The server
  [upgrades its data](#upgrade-or-roll-back) at the next start, after a backup. Installations that
  share an artifact branch must update together, and the release notes say so for a release that
  changes the branch format.
- **Container.** The banner shows the notice and **What's new**, and no action. Build the new
  version from its tag and replace the container as in [Upgrade or roll back](#upgrade-or-roll-back).

Installations from before the first release with this check have no banner. Install that release
by hand once.

### Release a version

A release is made by [one workflow](../.github/workflows/release.yml), which stops at a draft.
Nothing publishes it but you. In Copilot, [`/publish-factory-version`](../.github/skills/publish-factory-version/SKILL.md)
goes through these steps with you, and asks before each one that can't be undone.

**Once, before the first release.** Only you do these, in the repository's settings on GitHub.

1. **The updater key.** The public key is in
   [`tauri.conf.json`](../src-tauri/app/tauri.conf.json). Its private key and password sign each
   package, and nothing else can. Keep one copy offline, in a password manager or on a disk, never
   in the repository. If you lose it, installed apps can never update, and each owner must install
   a release by hand. [ADR 0042](adr/0042-releases-and-updates-from-github.md) has the reasons.
2. **The `release` environment.** In **Settings → Environments**, create `release`. Add yourself
   as its only required reviewer, and leave **Prevent self-review** off, because you are the only one
   who can approve your own release. Restrict its deployments to tags that match `v*`.
3. **Its two secrets.** In `release`, add `TAURI_SIGNING_PRIVATE_KEY` (the content of the private
   key file) and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. Don't add them as repository secrets: a pull
   request's workflow could then reach them.
4. **A tag rule.** In **Settings → Rules → Rulesets**, choose **New ruleset → New tag ruleset**. Set
   it **Active**, target tags that match `v*`, turn on **Restrict creations**, **Restrict updates**
   and **Restrict deletions**, and add **Repository admin** as the only bypass. Then only you can
   create, move or delete a release tag.

**For each release.**

1. On an up-to-date `main`, run `bash scripts/set-version.sh 0.4.0`. It sets the version in
   `package.json`, `package-lock.json`, `tauri.conf.json`, the four Rust crates and `Cargo.lock`,
   and a test fails if they ever differ. Merge that change.
2. Tag the merge and push the tag: `git tag v0.4.0` and `git push origin v0.4.0`. A tag is three
   numbers after the `v`, with no suffix.
3. In **Actions**, the **Release** workflow starts. It checks that the tag names the version
   in `package.json`, and builds the three packages. **Review deployments** asks you to approve
   the `release` environment once, before it signs.
4. **Each system then proves the update.** It installs an old build of the same commit, updates it
   to the real package and checks that the app starts as the new version with the same
   instance. It also refuses a package with one byte changed and checks that the installed app is
   as it was. Nothing is released if any of the three fails.
5. The workflow makes a **draft** release. It has the packages, their signatures, `SHA256SUMS`,
   generated notes, and `latest.json` last. Installations can't see a draft. Edit the notes, say
   in them if the artifact branch format changed, and try the signed packages.
6. Publish the draft, as the latest release and not as a pre-release. Installations find it within
   a day, or at **Check for updates**.
7. **Update from the previous release** on each system, as in
   [Try the app by hand](#try-the-app-by-hand). If that fails, set the release back to a draft with
   `gh release edit v0.4.0 --draft=true --title "Withdrawn: Software Factory 0.4.0"`, so that the
   draft isn't taken for one that waits to be published. Installations stop offering it at their
   next check, within a day, or after a restart if no other release is published. Those that
   already updated stay updated. Fix the cause and release the next version, with a new tag.

**The first two releases rehearse the real path.** Install the first one by hand, then update to
the second from the banner on each system, before you tell anyone else. The workflow, the real
signing and the proof's main steps can only run on GitHub's computers, so the first tag is their
first real run. It can't publish.

## Repository Sync

Open **Factory → Repositories** (`/repositories`, or **G** then **E**) to manage
connections. Choose **Connect repository** to add a project. The form opens
automatically for the first repository. For GitHub.com,
install the GitHub App on each selected repository and accept permission changes on the installation.
Issue and pull request reads need read access; issue publication and editing need
Issues write. Contents read allows documentation-assisted drafting in private
repositories. [Starting a run](architecture/runtime-capability-matrix.md#admission-and-defaults)
requires additional permissions. Disconnecting locally does not revoke the app on GitHub.

The **Repository** picker selects one connection without changing the work
scope in the top bar. Open **Connection** to check unverified access,
reconnect or disconnect. Confirm the repository before disconnecting: this
retires its local drafts. **Settings → Connections** still manages the owner,
GitHub App repository authorization and Copilot accounts. If GitHub access is
disabled, enable it there. Classic Git does not need GitHub authorization.

Only one GitHub device approval can be pending in a browser session. Follow
the pending approval link to resume or cancel it. Check the repository or
Copilot account named above the code before approving. Copilot approval
stays in **Settings → Connections**. Connecting an existing GitHub repository
by URL resumes in **Connect repository** and selects that connection again.
If another session reconnects or disconnects it, cancel the old approval and
start again. A run's reconnect request links to the affected connection, or
offers both when either account could need attention. Classic Git runs can
still need Copilot authorization.

**Sync** queues a read. The server publishes a source snapshot only after a
complete fetch, with a 20-page provider limit. Each source has its own 15-minute
freshness window. An unavailable read can schedule background recovery; additional
reads share the pending Sync for that connection generation.

| [Recovery setting](../src/server/slices/repositories/sync.ts) | Default | Meaning |
|---|---|---|
| `FACTORY_REPOSITORY_AUTO_SYNC` | `1` | `0` or `false` turns off the server's automatic recovery. Manual Sync remains available, and the Issues page still retries a failed read. |
| `FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS` | `60000` | Positive integer milliseconds between automatic attempts for the connection. |

Connecting a writable GitHub repository **also** creates its
[artifact branch](architecture/data-model.md#artifact-branch). So does **Sync** while
the connection has no record of that branch. Automatic recovery never creates it.
Use **Artifact branch** for status, pending metadata updates, initialization
and rechecks. Review unexpected changes in **Jobs** before acknowledging drift.

### Local GitHub copy

Connecting or reconnecting a GitHub.com repository starts a background
download of the default branch with its **full history**, plus
`software-factory-information` if present. Existing connections fetch on
first use. In **Repositories → Local copy** check the local
copy, refresh it or retry a failed download. A missing information branch
is normal before the first index. Downloading one does not adopt or publish
it. A download failure does not disable issue sync or ordinary drafting.

Use Git 2.38 or newer. Check network access, repository contents permissions
and free space. The connector checks for 1 GiB free and limits cached packs
to 2 GiB per repository and 8 GiB overall, evicting other copies first.
These limits include temporary publication packs. The connector checks space
before and after transfers and samples it every 250 ms during writes. Allow
extra space for transfers and run workspaces. Refresh checks Git connectivity
and rebuilds a damaged copy if objects are missing. Indexing verifies the
contents of each blob against its Git ID. After a cache failure, refresh
checks object contents too and rebuilds a damaged copy. The factory only removes
copies it marked as its own. Protect the data directory:
the clone includes tracked files and history outside the indexing policy.
After a restart, **Not verified** means the copy has not been checked yet.
**Download repository** refreshes a retained copy or creates a missing one.
Disconnect to retire the local copy. Classic Git uses its existing repository.

## Index a repository

In **Repositories**, pick the connection and open **Information** for its
**Repository index**. The separate Factory **Information** page describes runtimes.
You can use Fast drafting without an index, downloads or a local model.

### Choose Information settings

**Factory defaults** at the top of Repositories applies even before you connect
a repository. Edit the defaults, then choose **Review impact**. Check which
repositories need a new index and which will use the changes on their next
search. **Save Factory defaults** applies only that preview. Editing a value
requires another preview. If an inherited change conflicts with an override,
adjust the override first. **Reset to release defaults** prepares a change
for review; it does not save.

On a repository's **Information** tab, change a value to override it, or
select **Override** beside **Factory default** to pin the current value. **Use default**
removes just that override. **Reset all to Factory defaults** restores
inheritance for this connection. Choose **Save settings** to apply the edits.
If a save conflicts with another settings change, your edits stay visible.
Check them before **Reload settings** replaces them. Adding another repository,
verifying access or retrying an unavailable lookup keeps the draft. Losing access
or replacing the connection closes its old editor. The picker, section tabs and
browser history ask before discarding unsaved edits. Changing repositories does
not change the work scope.

- **Languages and documents** controls eligibility, never permission. Automatic
  detection considers every supported format. You can explicitly choose
  automatic detection even when the factory uses a narrower list. Disabling
  a format clears its folder approvals. Enabling it again does not restore them.
- **Embedding model** shows model sizes, not installation status. Disabled
  models failed tests for unsupported queries and are held back from selection
  and download. Only Granite 97M Multilingual R2 passed in this release.
  Check **Pack storage** for installed files. Changing the effective model or formats requires
  reviewing folders and rebuilding before using the new index.
- **Retrieval** and **Ranking** affect subsequent searches without re-indexing.
  Saving only these settings discards obsolete reviews without checking Git history.
  Keep at least one direct channel on. Its weight must be positive; disabled
  channels need zero weight. Switching a channel sets its weight too. Each
  weight can inherit separately. Model-specific minimum scores still apply;
  the corroboration score cannot exceed the semantic threshold. **Fixed limits**
  shows the recipe and safety bounds you cannot change.

The estimate assumes all enabled formats and excludes already installed
bytes where known. It can overestimate when files are shared. Opening the
tab, changing settings and saving never fetch packs, approve folders or
publish a Git ref. Review folders for the exact costs.

### Review folders and publish

Choose **Review folders and formats**. GitHub uses the committed default
branch. Classic Git uses the connected target branch, not uncommitted files.
Review lists the tree and reads committed ignore rules, not document contents.
Detected counts are shown before the format filter. Only enabled formats
appear in the folder choices.
It shows file counts and sizes for each folder and format, 100 groups per page.
**Repository root** means files at the top level. Folder names start with
`./`, even if the folder is named `Repository root`.

Check the groups to include. **Select this page** selects only those groups.
You can clear a page or uncheck individual groups. This factory remembers your
confirmed choices for this connection, repository, source branch and policy.
They include future eligible files of the same format directly in that folder,
never subfolders or another format. New groups start unchecked. Reconnecting
or upgrading from a version without saved choices requires a fresh selection.
Visit every page you want to keep: confirmation replaces the saved selection
with the checked groups on visited pages. **Cancel review** discards unsaved
changes. If either revision, the saved selection or the connection changes,
or the review expires, recheck and review again.

With nothing selected, there is no publication. For GitHub and Classic Git,
review checks the required language and model files locally. Opening Repositories, selecting
groups and retrying a review never download them. Check the pack versions,
delivery hosts, license status, bytes to reuse and download, and extra disk
space. Allow another 64 MiB free. A first install can take a few minutes.
To publish, choose **Download and index** and confirm before the factory
fetches missing files. With everything installed, choose **Index repository**
or **Re-index repository**. Check the source, destination and counts before
confirming. For an existing, untrusted index choose **Download, verify and
adopt** or **Verify and adopt**; neither publishes anything. Verification
requires the exact original groups, including ones with only skipped files.

Review expires after five minutes. If the selection, revisions, access or
local files change, recheck and review again. **Cancel indexing** can stop
a pending transfer even when GitHub is unavailable. It checks the signed-in
owner and active operation locally. Verified files stay available. **Retry review** checks
again without repeating the operation. If a download fails, check outbound
HTTPS to the hosts below or [provision offline](#provision-language-packs-offline).
For a busy store, wait for active transfers. For a full store, check the
1,088 MiB payload limit (including up to 64 MiB of language files) and free space.
For verification or storage failures,
stop the factory and check access to `packs/` in its data directory. Restore
a known-good copy or move the damaged store aside and provision again.
Do not edit files in place. Confirmed folder choices persist even on failure.

If none of the selected files yields usable evidence, the index is empty.
The first publication creates an independent `software-factory-information`
branch. Everyone who can read the repository can read the terms, vectors, links and
declarations in that branch **and its Git history**. Do not publish
if those readers should not have that information.

**Re-index repository** checks the latest commit, reuses eligible unchanged
records, removes deleted and newly excluded records and refreshes
links. A change in selection can change the published records even at the
same revision. A current index at the same revision with the same selection,
graph version and recipe needs no downloads, encoding or new commit. The next
approved refresh upgrades older version 5 graphs to graph 6, which keeps a
Markdown reference link only when its definition is in the same passage.
After a restart,
the first changed index re-encodes all approved files so a restored database
cannot mix vectors from different CPUs. Later refreshes can reuse unchanged
files from the locally verified head. A moved tip
makes the index stale immediately. There is no timer. Opening Repositories, Sync
and ordinary issue drafting never publish an index. To stop using it,
stop indexing; no branch deletion or schema downgrade is needed. This release
does not change Create New Issue.

Server-side [search](architecture/README.md#candidate-discovery-and-resolution)
ranks evidence from an approved, compatible version 5 index without rebuilding
it. This is not a portal search or a new drafting mode. An empty index
(`EMPTY`), no candidates (`NO_MATCH`) and candidates too weak to return
(`BELOW_THRESHOLD`) are distinct from an unavailable model or unverified
index. A literal declaration match identifies a name, not its behavior.
Related context alone carries a partial-evidence warning. Results are bounded
and can miss relevant evidence; no result proves a name is absent.
Let an active build finish, recheck access and both branch tips,
and review the selection before refreshing a
stale index. A new folder needs explicit approval and re-indexing.
Query exclusions do not change your approved folders. Markdown
copies are excluded together when their verified passage digests match.
Trailing whitespace is ignored, but word order matters.
The in-memory search cache holds up to four snapshots within 80 MiB,
including exclusion masks for up to 16 simultaneous readers.
If one snapshot alone exceeds that budget, review fewer groups and
confirm a smaller index. A busy cache can be retried after other reads finish.

The [format catalog](../src/server/slices/repository-information/catalog.ts)
recognizes Markdown (`.md`), TypeScript (`.ts`), TSX (`.tsx`), C# (`.cs`),
JavaScript (`.js`, `.jsx`, `.mjs`, `.cjs`), Python (`.py`), Go (`.go`),
Rust (`.rs`) and Java (`.java`) in any eligible folder.
Only regular files qualify. Committed `.gitignore` rules match case-sensitively
on every host. A nearer rule can override an earlier one, but cannot restore
files below a still-excluded directory. Hidden paths, generated and vendor
exclusions and sensitive names remain excluded regardless of negations.
Unsupported and excluded entries contribute to the
skipped count, not to the choices. Text and secret checks run after selection.
A skipped file is not evidence. The parser does not execute
the project. Code requires [verified language packs](adr/0046-verify-release-pinned-index-packs.md)
in this factory's store. Markdown needs no language pack download.
Even Markdown publication requires the [offline encoder](architecture/README.md#offline-embedding).
The default is Granite 97M Multilingual R2. Review the model, version, costs
and possible download hosts before confirming. The branch cannot select
another model. There is no automatic download during extraction or inference.
Markdown sections are split into exact byte ranges of at most 4,096 UTF-8
bytes and 512 model tokens including special tokens. A split section counts
once, with a vector for each passage. Declaration vectors use only sanitized
signatures. An unavailable model stops publication; it never triggers a
download or a structural-only publication.

**Encoding evidence locally** includes opening the model. Cancelling while
the CPU is busy can take until the current batch finishes. The factory discards
its result and leaves the previous branch head alone.

If the offline model is unavailable on a **Windows x64 factory host**, first
install or repair the current [Microsoft Visual C++ v14 Redistributable (x64)](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist)
from Microsoft, then quit and restart the factory. The CPU encoder needs
these system libraries even without a GPU. The factory neither bundles nor
installs them. You don't need them for ordinary issue drafting.
If the model is still unavailable, or on another platform, check the
pack store and repair or reinstall the application and CPU libraries.
Then review the folders and formats again and confirm a fresh operation.
Rechecking status alone does not retry a write. Ordinary issue drafting
does not open this encoder.
If you reopen Repositories → Information, the factory can show a cancellation,
a pack or model failure, or an indexing limit with its measured values for
five minutes for the same connection, revisions and approval. A new attempt
clears the notice.
The factory keeps up to eight such notices in memory; restarting clears them.
If the source or index head moves before a failed command finishes checking
the repository, the command reports the change instead of showing details
from the old revision. Review the new revisions before trying again.
If the model fails during adoption, the command reports the failure.
Recheck the index to review and verify the existing branch again.

Allow about 124 MB for the default model plus the native runtime and working
memory. Files shared across repositories use one copy in the data directory.
See [measured costs and limitations](architecture/README.md#offline-embedding).
When rolling back, restore the matching application, libraries and pack store
together. Do not point an old installation at a newer index to rewrite
it. Leave its Git history intact and use a compatible version to refresh it.

The index reports explicit links and supported relative imports separately
from declarations. It does not resolve calls. **Resolved** means one verified
destination, **missing** means no known destination and **ambiguous** means
more than one match, such as two overloads with the same name. Only resolved
links select a target. Malformed code files count as skipped.
See [what each parser recognizes](architecture/README.md#structural-index-capabilities).

Review skips source files larger than 512 KiB (524,288 bytes) without
reading them. For otherwise eligible files above that limit, it shows
the count, largest size and limit, not the filenames. You can still select
the remaining groups.

Indexing allows up to 100,000
tree entries and 256 ignore files (1 MiB total). Choose at most 5,000
groups covering at most 5,000 files (64 MiB total). Classic Git and cached GitHub count entries as Git lists
them. The source listing can occupy up to 320,000,000 bytes, including
paths and Git metadata.
During extraction the factory allows up to 262,144 references across the
whole build, including links to selected files later skipped. Cancelling a check or
exceeding its limits stops indexing without publishing partial results.
The index can hold 4,096 shards, each with up to 4,096 records, 4,096
references and at most 4 MiB. A record holds up to 512 distinct lexical terms.
The complete version 5 index, including its schema, manifest and vectors, must
fit in 64 MiB of UTF-8 JSON. The factory checks the sizes of an existing
index before reading its blobs. If these limits are exceeded, Repositories shows
the measured count, byte size or declaration token count and the limit,
without naming a source file. Signatures over 512 tokens are not truncated.
Nothing is published. Reduce eligible content before retrying.

GitHub.com uses a single guarded Git push for a new index and for updates
exceeding 1,000 paths or 10 MiB of added content. These commits are unsigned.
Smaller updates use GitHub's conditional GraphQL commit. Check access,
signing requirements and branch rules;
on Classic Git, switch away from the information branch in every worktree.
After a definite publication failure, retry within five minutes to reuse
the latest in-memory staging result for the same connection, revisions and selection.
Disconnecting, losing write permission or changing the approved selection
invalidates that retry. Losing write permission alone does not remove read
access to an already verified snapshot. A failed GitHub information-branch
download can leave the source copy ready: refresh the local copy, then
recheck the index. A changed head instead requires a new review.
Review a renamed default branch before re-indexing: it requires a full rebuild.
Both connectors read pinned blobs in batches. Classic Git uses the local
object store and an isolated index, never the checkout or an upstream.

- **Cancel indexing** stops staging. Publication cannot be undone by cancellation.
  Confirmation has already saved your choices locally. If narrowing fails or
  is cancelled, the old index stays **Out of date**. Review the saved groups
  and choose **Re-index repository** to rebuild. Rechecking alone never publishes.
- **Recheck index** reads the refs and reconciles interrupted work. It can
  confirm a dispatched commit within the latest 32 commits of linear history
  by checking its parent, operation marker, author and full tree. A lost reply
  is not permission to repeat a write. An unresolved result blocks another
  command; inspect the branch history before taking recovery action. After
  reconnecting, recheck can settle the previous connection's receipt, but
  the new connection still needs to verify and adopt that head.
- **Verify and adopt** checks an existing version 4 or 5 snapshot against its pinned
  source without writing to Git. This also works with read-only access after
  an upgrade or a change that invalidated local approval. Review the displayed
  author, timestamp and head, then choose exactly the groups used to publish
  the index, even groups whose files were all skipped. A narrower selection
  cannot verify it. The branch cannot supply permission. Verification needs
  the original revision and the same eligible files with unchanged paths and
  contents in those groups at the reviewed revision.
  Version 4 verification needs no model. The adopted index stays **Out of date**
  until you approve a separate re-index to add vectors. Version 5 verification
  requires the matching selected recipe and a compatible installation that
  reproduces every vector byte. A trusted previous recipe, including the
  former bundled Granite, requires an explicit re-index to change recipes.
  Even a one-bit difference blocks adoption. Check the branch for unexpected
  changes, then verify on the original installation or one with a compatible
  Factory version, model and CPU runtime. Different CPUs can produce different
  results with the same model.
  If it is stale, re-index after adoption. Unsupported formats, mismatched
  contents and unexpected branches are not overwritten.
- A locally verified index appears **Out of date** after a change to ICU
  word segmentation or an upgrade from case-insensitive ignore matching.
  Review your groups again after the ignore policy changes; previous approvals
  do not carry over. The same rebuild applies to locally verified version 1–3 indexes.
  Choose **Re-index repository** to rebuild from committed files. An unfamiliar
  index in these cases cannot be adopted. Rebuild it on the original installation
  first. For a newer format, update the factory instead of downgrading the branch.
- If the verified branch disappears, restore the verified head and recheck.
  Removing content from the latest index does not erase prior commits.

### Manage pack storage

Open **Repositories → Factory defaults → Pack storage**. **Refresh storage**
checks files on the factory host without contacting a distribution server.
The total counts shared files once. The inventory shows installed, partial,
damaged and missing packs, including packs in use. Affected repositories can
include connections with automatic format detection, even before indexing.

**Review download** shows the versions, licenses, exact missing and reusable
files, sources and disk needs. **Download missing files** confirms only this
installation. While it runs, check file progress or choose **Cancel download**.
Stay on this page to keep those controls. Leaving or signing out can leave a
download running without a way to cancel it. If you leave, check the inventory
again before starting another download.
Verified files stay available. No model selection, approval or indexing changes.

Use **Review removal** for an idle pack. Check affected repositories and
shared files before **Remove installed files**. Other packs can become
incomplete. There is no automatic eviction. After interruption, some files may
already have been removed. Check the refreshed inventory before trying again.
Each review expires after five minutes. **Retry pack review** obtains a new
plan, not another transfer or deletion. Confirm again only after checking it.

### Provision language packs offline

The same command provisions a model, separately from language files. Use
one [catalog ID](../src/server/slices/repository-information/model-catalog.ts):
`granite` (default), `granite311`, `bekko8` or `bekko25`. Obtain only the
five pinned files from the exact revision at `huggingface.co`, preserving
the `onnx/` subdirectory. Downloads may redirect to `huggingface.co`,
`cas-bridge.xethub.hf.co`, `cdn-lfs.hf.co` or `cdn-lfs-us-1.hf.co`.
For Granite, use `node_modules/@huggingface/tokenizers/LICENSE` with one
leading LF added as `LICENSE.txt`. For Bekko, use `scripts/licenses/MIT.txt`
with LF endings and `<year> <copyright holders>` replaced by `hotchpotch`.
The old prepared `granite` directory with its original `assets.json` is
also accepted. Stop the factory and use absolute paths, for example:

```sh
node scripts/seed-language-packs.mjs /srv/factory/data /media/offline/granite granite
```

Seeding verifies and installs files. It does not switch the selected model.

The parser runtime ships with the factory. Code grammars come from the MIT
package `@vscode/tree-sitter-wasm` 0.3.1 on `cdn.jsdelivr.net`. Capture rules
come from this repository at a pinned commit on `raw.githubusercontent.com`.
`UNLICENSED` means Factory declares no distribution license for the rules;
the grammar package's MIT grant does not cover them. The hosts can see the
factory's address and requested files, not repository content or credentials.

1. Use a trusted checkout of **the same release** with its development
   dependencies available. `node scripts/verify-language-packs.mjs --offline`
   lists the pinned names, hashes and sources without network access.
   From `node_modules/@vscode/tree-sitter-wasm/wasm/` and `catalog/languages/`,
   copy only the required files into one flat directory. For `typescript`,
   use `tree-sitter-typescript.wasm` and `typescript.json`. `tsx` shares that
   JSON and needs `tree-sitter-tsx.wasm`. Other IDs are `javascript`, `csharp`,
   `python`, `go`, `rust` and `java`. Use the names in the review, not links.
2. Stop the factory. On the host, as the account owning the data, run the
   [seed command](../scripts/seed-language-packs.mjs) from the matching
   checkout. Supply absolute paths to the existing instance data directory
   (not `packs/`) and the flat source directory, followed by the selected IDs:

   ```sh
   node scripts/seed-language-packs.mjs /srv/factory/data /media/offline/languages typescript
   ```

3. The command takes the instance lock and checks the exact file set, sizes
   and digests before installing. It never contacts the hosts. Restart and
   review the groups. Verified files need no download. Seeding does not
   approve any folders, adopt an index or publish.

## Brainstorm a work item

Expand **Issues** with the chevron in the navigation rail, select
**Brainstorming** (`/issues/brainstorming`) and choose **New brainstorm**.
Selecting the **Issues** label still opens the issue queue.
To start with text from **Issues**, open **New work item** and select
**Brainstorm with AI** beside **Create work item**. That handoff is in memory:
if you reload before starting, return to Issues to bring the text over again.
After a successful start, Back returns to the parked composer. If you
navigate away before confirmation, check the library first. In the same
tab, **Retry start** reuses the original request and settings. It can
start paid turns only if the request was not already accepted. **Cancel**
keeps this option. To use a different draft, choose **Start over** and
confirm **Abandon request**. This forgets the retry, not your draft. It
does not stop a session the factory already started.
For a one-shot suggestion, keep using **Generate with AI** or **Enhance with AI**.
Brainstorming supports GitHub.com and Classic Git. No coding run is required.

1. Check the repository and choose 2 to 20 agents (default 2), a Copilot
   model and its reasoning effort. The initial suggestion compares enabled
   models with both prices available, assuming four input tokens per output
   token. At equal rates it prefers a lower supported effort (`none`, then
   `minimal`, then `low`). Without a comparable price it shows the first
   enabled model at its default effort and tells you why. You can change
   either choice. Refreshing availability does not replace your selection.
   This comparison is not a quote or a speed guarantee.
   If you include a second model family,
   agents alternate models, starting with the first. Five agents split
   three to two. The repository, account and team stay fixed for the session.
2. Select **Start brainstorming**. Copilot sees the idea, existing draft and
   available repository context. If recent issues, documentation or labels
   could not be verified, the board names those sources. Check those details
   before approval. Each agent proposes an approach, then judges the idea
   in a fresh session with the other agents' proposals, not its own. A
   rotating writer uses all proposals and verdicts to save a recap and a
   work item together. At 20 agents that's **41 turns per round**, up to
   **44** with corrections (123 normally, 132 maximum for three rounds).
   Totals include measured calls even when the reply was rejected.
   An interrupted or unmeasured call leaves the measured total marked
   **partial**. No readings means usage is unknown.
   At most three agents work at a time
   across the factory, separately from coding runs. Larger groups take
   longer. If another discussion is running or workers are restarting,
   retry shortly. The factory blocks new model calls on this session until
   its previous workers have stopped, even if other workers are free.
3. Follow **Message board** for proposals, idea verdicts and objections. In Event
   horizon, select an agent to find its latest post, or **View objection**
   (**Objections (N)** if there are several) to inspect a blocker. Only that
   agent's later verdict in a completed
   round replaces the objection. Use Up and Down on a sender to browse.
   Reading history stops automatic scrolling, not live motion. **Back to
   latest** resumes following. Bursts may share an animation; every post
   stays in the log. The last arrivals can finish animating after agents
   stop. With reduced motion, choose **Play animation** to
   opt in for this visit. **Pause animation** does not stop calls or save
   credits. The log also works without canvas.
4. Open a **Round recap** or the **Recaps** tab to inspect each agent's
   contribution, the goal, blockers and earlier drafts. **Work item** shows
   the last saved version and a comparison. A draft with objections is
   provisional. Post guidance to invalidate earlier verdicts. If the response
   is lost, retry the unchanged message in the same view. A started round
   still counts. The agents stop at agreement or after three automatic
   rounds. **Pause agents** stops sooner. Leaving the page does not stop work.
5. Return via **Issues > Brainstorming**, the **Brainstorms** button on the
   Issues page or a direct link (`/issues/brainstorming/:brainstormId`).
   Filter by repository and status. Live updates keep sessions in place
   while the pointer or keyboard focus is in the list. A `?` means the
   count is unavailable, not zero. **Rename**
   changes the session name, not the issue title. **Archive** preserves the
   discussion here, not in the repository's Archived issues. **Resume**
   reopens it paused. Reading, renaming and resuming spend no model turns.
   A disconnected repository's boards do not transfer to a new connection.
   If creation was unresolved, check the original destination before doing
   anything else. Do not resubmit under a new connection.
6. Agents agree on the **idea**, not the writer's exact wording. When the
   corresponding draft is saved, **Refine** for one more round or review
   **Work item** and choose **Approve and create**. Older sessions with a
   unanimous draft review keep that decision. Approval creates
   one issue on GitHub or one Classic Git tracker record. It never starts
   a coding run. Publication clears only the unchanged draft that started
   the discussion, even if you reopened it from **Brainstorms**. A confirmed
   issue read keeps the new issue in the open queue across visits in this
   tab until Sync includes it. If GitHub
   refuses the issue, review the work item and labels before approving
   again. If the outcome is unknown, use **Recheck**, not a
   second manual creation. If Classic Git proves the write never happened,
   approve again or archive. Otherwise check reported field differences on
   the linked issue, including later body edits or unexpected GitHub labels.
   Published discussions lose their text after 30 days; the receipt remains.

### Recover a paused brainstorm

- **Invalid format:** the factory asks just that agent to correct the format
  once, up to three extra turns across the round. If this fails, review the
  incomplete agents and the estimate. Confirm one retry for the group.
  A retried answer can receive one correction within the remaining round budget.
  Successful replies are kept. Resolve account or quota problems first.
  Sensitive replies and replies over 100,000 characters never trigger
  automatic corrections. A reply that only exceeds a field limit counts as
  an invalid format. If an agent reply was withheld, review the discussion and choose **Continue
  one round** to proceed. You do not need to edit the withheld reply.
- **Writing timed out:** agreement alone does not save a version. If v1 is
  still current and five idea verdicts are saved, **Retry drafting** checks
  context. With no changes, **Confirm retry** normally costs one writer
  turn, not eleven. A retry finishes just this round. A restart pauses
  interrupted work; neither a timeout nor a restart resends a request.
  Only the writer's model and reasoning effort need to be available for
  a writer-only retry.
- **Connection to Copilot failed:** other agents can finish the current
  step. Check the connection, then review the estimate for the remaining
  work. There is no automatic resend.
- **Changed or unknown context:** review the revised turn estimate. Even if
  a source was unavailable both times, it cannot be verified. Sync recent
  issues and check repository access. **Confirm review** keeps proposals
  and collects fresh verdicts before writing. If the context changes while
  agents are starting, the factory pauses before spending a turn. Check the
  new estimate and confirm again.
  A round saved before checkpoints has no recorded context. "Agree on v2"
  in one of its proposals is not a vote. **Review saved proposals** with
  five proposals needs five verdicts and one writer turn. If some are
  missing, **Review remaining steps** also asks those agents to propose.
- **New direction:** post guidance, then **Continue one round**. This is
  new work, not a retry. These actions never retry issue creation.

Brainstorming accepts text only: an idea up to 4,000 characters, title up to
256, description up to 20,000 and at most ten labels. Proposals and verdicts
have 40 seconds each; writing has 90. A round has three minutes
for up to three agents, plus 90 seconds for each additional group of up to
three (12 minutes maximum). The discussion budget is 32,000 characters.
Each agent beyond three adds 1,000 characters for owner guidance, current
contributions and unresolved objections only (49,000 maximum). Optional
history never uses this reserve. If required posts still don't fit, the
discussion pauses instead of dropping instructions. Archive it and start
with a shorter brief.
Finish pending uploads and keep screenshot drafts in the regular composer.
Do not submit secrets.
Protect the [local board and backups](architecture/data-model.md#work-item-brainstorming).

## Standalone pull requests

In **Pull requests**, choose **New pull request**, the repository and a source
branch. The target is the connected Classic Git target or GitHub.com default.
Run branches and the tracker are not standalone sources. Creating a PR does
not start Copilot. GitHub needs permission to write pull requests and, for
merging, contents. Branch protections still apply.

Expand a row and choose **Review changes** to read the committed diff, edit
the title and description, mark a draft ready, or close and reopen the PR.
For a run's PR, use its run review instead. A close keeps the record.

**Merge pull request** shows the exact commits. Only **Confirm merge** sends the
command. Classic Git makes a two-parent commit and keeps the source branch.
Switch all worktrees off the target first. A local diff over 1 MiB or with
binary or non-UTF-8 changes cannot be merged from the portal. A deleted
source can still be closed, even if Git has pruned the commit. GitHub merges require a
verified disabled **Automatically delete head branches** setting. The factory
does not change this setting. GitHub rechecks the source SHA at
merge, but its target can move after the last read. Refresh if either tip
changes. If the reply is lost, choose **Recheck request**. After reloading
the same tab, open the same GitHub review or composer and select the same
repository and source branch. Rechecking reads provider evidence without
repeating the write. Other branches remain available during recovery.
Classic Git retries reuse the ID for identical fields and revision in that
tab. Inspect the provider if the result cannot be proven.

## Classic Git

Use Classic Git for a trusted repository on the **factory host**. You still sign
in to the portal and link Copilot for inference, but no repository grant, Git
server or remote is required. Use Git 2.38 or later, SHA-1 objects and a committed branch.
Choose the main checkout's root or the bare repository itself, not a subfolder,
linked worktree, shallow or partial clone, network share or factory data directory.

- **Desktop:** choose the repository folder through the native dialog.
- **Server:** in an interactive terminal, change to the repository root. Run
  `node /absolute/path/to/dist/server/main.js register-local-repo` with the
  same absolute `FACTORY_DATA_DIR` as the running server.
- **Container:** mount the repository separately from `/data`, writable by
  the factory user. For a mount at `/project`, run
  `podman exec -it -w /project software-factory node /app/dist/server/main.js register-local-repo --container`.

Registration makes a selection available to the owner for ten minutes. It
doesn't connect the repository. In **Repositories → Connect repository → Classic Git**,
choose **Refresh list** after registration. Select the project, check the
target branch and confirm creation or adoption
of the separate `software-factory-artifacts-<owner-alias>` branch. Anyone
receiving that branch can read the tracker, including comments, decisions
and review history. Don't put secrets in it. Disconnecting keeps the refs.

Only **factory-managed** runs are supported. The factory clones committed
history into its private workspace; it doesn't import uncommitted files or
push to your upstream. The clone protects Git state, **not** the host from
commands run by the project. The run branch includes the plan, ADR and
review documents. No hosted checks means no CI evidence, not a passing build.

Use **New label** when creating or editing a local issue to add a label that
doesn't exist yet. The issue shows the most recent comments first. A run
uses the issue revision saved at start. Editing or closing the issue later
does not change the planner's instructions or stop that run.

To merge in the portal, review both tips and switch **every** worktree away
from the target first. `git worktree list` shows which branches are checked
out. Even a clean checkout blocks the update. Alternatively, merge the
reviewed run branch yourself with a normal merge or fast-forward, then
refresh the run. The exact reviewed commit must be in the target's history.
A squash, cherry-pick, rebase or branch deletion is not proof. Closing the
issue is a separate action.

### Move or recover a Classic Git repository

1. Stop the previous factory before handing off a repository. Check for pending
   metadata updates first. A new installation can recover only what reached Git.
   Copy the artifact branch, the target branch and all unmerged run branches
   (`factory/issue-<number>-<run-id-prefix>`). A folder of checked-out files
   is not enough. A normal clone may leave branches as remote-tracking refs;
   the connector needs **local branches** on the destination.
2. Register or choose the new root. On the original factory, use **Reconnect**
   for the existing connection. It checks the repository identity and last
   recorded tracker head. If the tracker is missing or has unexpected commits,
   preserve the repository and restore the last verified history from backup.
   Do not initialize a replacement tracker.
3. On a fresh factory, sign in as the same GitHub owner, select the original
   target and review the unsigned tracker before **Adopt tracker and connect**.
   This restores history, not authority to execute it. A copied repository
   cannot tell whether another copy is still active.
4. Open an interrupted run and choose **Recover or retire run**. Review the
   checkpoint, branch tips and guidance. Confirm that the previous factory
   is no longer running it. **Recover run** requires Copilot access and pauses
   for your next action; it does not reopen the old session. **Retire attempt**
   stops this attempt without a model call or branch deletion. If the evidence
   is incomplete, restore the missing refs or objects before trying again.

## Run settings and evidence

Choose a default Copilot account in **Settings → Connections**. In **Agentic Runs**,
set the default work mode and choose the Planner, Implementer, Reviewer and Merger
models independently. GitHub chooses its non-planning models. Merger resolves
conflicts; it does not decide whether to merge. **Configure run** overrides
defaults for a single issue.

In **Managed Runtimes**, **Team runs** allows **All runtimes** (the default),
**Factory-managed only** or **Off**. Choose **Save team runs** to apply a change.
It can hold active work; it does not move a run to another runtime. See the
[runtime comparison](architecture/runtime-capability-matrix.md).

### If a run does not start

- **Refused:** fix the prerequisite, then **Retry loading options**, or **Reload
  options** to check again without reopening the issue. Choose a runtime again, even
  in **Custom agentic run**. If a model was withdrawn, choose an available one. If the
  issue changed, sync and check that it is open.
- **Access expired or changed:** use **Check repository access**. After a reconnect,
  use **Refresh connections**, reopen the issue and review the launch. If a refresh
  failed, wait for a successful access check before starting from the retained queue.
- **Team runs are off:** use **Open settings**, then sync issues after changing the
  policy. This does not start work on an issue that was published without a run offer.
- **No answer:** the start may have been accepted. Collapsing the row does not cancel
  it. Reopen the issue to see a late confirmation or **Retry start**. If you chose the run
  while publishing the issue, use **Retry starting run** in the notice above the list. Both
  keep the original request and settings. Use them rather than creating a second issue or
  choosing another runtime.
- **Access was lost before the answer:** Issues forgets the request, but the server may
  have accepted it. Choose **Check access** or reconnect, then **Sync** and look for the
  run before starting again. The server refuses a second start while a run is active on
  the issue.
- **A Classic Git checkpoint failed after the run was saved:** if the artifact branch is
  checked out, switch every worktree off that branch, then retry the original request.

None of this publishes an issue again. If you published it, it stays published. If the queue
hides it, use **Show work item** in the notice; the action says when it will also clear
filters. If a new issue appeared in Sync and you started it from its row, a late publication
response will not start the original choice.

### Stop runs

**Stop runs** on the Runs page lists the repository, issue and attempt for each selected
run, including those a filter hides. **Keep visible only** narrows the selection without
stopping anything. The portal sends one stop at a time, rechecks the remaining runs, and
reports each request as accepted, refused, unconfirmed or not sent. An accepted stop does
not prove that a remote agent has stopped, and it does not close the pull request.

If two runs are active on one issue, the portal shows both attempts. **Stop local run** stops
the one that this installation owns. **Stop remote run** claims a mirrored one and stops it.
For a Classic Git mirror, open that attempt and choose **Recover or retire run** instead.

### Review files and checks

Open **Files** on a run to inspect the current pull request head. The explorer offers up to
100 changed paths. Source and provider patch are each limited to 256 KiB; a
patch can be partial. Use **Open PR** on GitHub for the complete review. If the
base branch, base commit or head changes, the preview and merge confirmation close. Use
**Check GitHub status** or **Refresh run**, review the new revision and confirm again.
Skipped and neutral checks do not count as passes.

Visual evidence is off by default. When required for frontend work on either runtime,
describe the previous state and the intended result in a `## Before and after`
section. Issue drafts can use `BEFORE_SCREENSHOT_URL` and `AFTER_SCREENSHOT_URL`
placeholders with capture instructions. The pull request needs real, accessible images
labeled **Before** and **After**. For a new screen, show the actual prior or empty state.
Remove private content before uploading.

### Read costs

In **Insights**, compare **Selected** credits with the reporting **Range**
and the **Whole run**. These overlap, so do not add them up. A run can contribute to
several model ribbons but counts once in each stage it reached. **Exclude Unknown** hides
allocations without a known model; it does not turn missing usage into zero.

### Find your way and keep drafts

**Keyboard shortcuts** at the foot of the navigation rail opens the reference
and the On, Require Alt and Off controls. This works before sign-in, too.
When signed in, look under **On this page** for shortcuts specific to the
current view. **Require Alt** applies to both keys in a **Go to a page** sequence.
**Off** hides single-key commands but keeps the command palette and shortcuts
inside focused lists and editors. In the palette, start with `run:` for runs and Needs
You, `repo:` for repositories or `>` for actions.

Back returns to the scoped queue. Unsaved editor buffers are local to this
signed-in tab, not a backup. When a job contract, agent, plugin or skill
changes elsewhere, compare the newer values with your draft before saving
over them. **Jobs** reopens unsaved instructions and their note on the
original version. Review the latest version in **History** before saving a
new one. Save before reloading the browser or signing out.

### Recover an unconfirmed job

If **Jobs** cannot confirm creation, the schedule may already be active,
even after a rate limit. Use **Sync** in the same signed-in tab. Choose
**View saved job** if it appears. An empty list is not enough to retry.
When the server confirms that the original request can be retried, **Retry
original request** resends the original schedule and instructions, not
later edits. If the branch changed or verification failed, check write
access and the artifact branch, then sync again. If the request can no
longer be retried, review the saved jobs before choosing **Start a separate
job**. That choice does not submit or cancel anything.

After a full reload, use **Sync** even if the list is empty. It checks
outstanding writes without creating a job. If it can verify that nothing
was written, other schedules can proceed. A reload loses the original form,
and a server restart can close a reserved request. Check the saved jobs
before creating another schedule.

If **Job writes are blocked** appears alongside **View saved job**, the
name alone does not confirm the write. Compare the saved definition with
the artifact branch and sync again. Opening the job does not resolve the
conflict or authorize another write.

## Customizations

Manage **Agents**, **Plugins**, **Skills** and **MCP servers** from the portal.
Saving changed content creates a version. The factory's [bundled role packages](../agents/)
are separate from owner customizations. Neither runtime loads saved owner content.
Listing a server's tools does not authorize any session to invoke them.

- For a plugin-owned server, edit the definition in **Plugins**, not **MCP servers**.
  Both views let you inspect a proposed HTTPS listing against the accepted
  definitions. **Changes only** filters the view, not what you accept.
  Use **List tools** on a public HTTPS server to obtain a new proposal.
- Import a skill as `SKILL.md` or a directory. Edit companion text in **Bundle
  files** and save the bundle as one version. **Inspection** checks sizes,
  metadata, paths, encoding and local links without executing anything. The
  server validates on save. Skill headers use YAML 1.2 with text scalars and
  flat metadata. Remove duplicate keys, directives, tags, anchors, aliases and
  merges, including in unused fields. If a version says **needs repair**, inspect
  its original files. Correct the latest owner version and save a new version
  before duplicating. A built-in needs a corrected release. Check that an older
  build can read newly saved YAML before rolling back.
- For MCP, import `mcpServers`
  (Copilot) or `servers` (VS Code). Review which literal environment and header
  values will become secrets before saving.
- Use `${NAME}` references for secrets in environment values, header values and
  arguments, not in commands or URLs. Values are write-only. After a server
  target changes, confirm or replace its secrets for that target.
- **List tools** contacts public HTTPS servers. The [listing client](../src/server/slices/mcp-servers/listing.ts)
  limits listings to 15 seconds or the shorter server timeout, 10 pages, 500 tools
  and 1 MiB per reply. Accept changes before using the listing. Declare tools for
  local, private or unsupported streaming servers instead.

## Recovery and backups

### Upgrade or roll back

1. Stop the factory. On the desktop, choose **Quit** in the tray or in the command palette.
   The first versions don't have it, and end when you close their window. Back up
   `factory.sqlite` and `credentials.sqlite` together, including any WAL files. Escrow the
   matching vault key separately. See [files and backups](architecture/data-model.md#files-and-backups)
   for desktop keys and other data to retain.
2. Upgrade the installations that share an artifact branch together.
3. For a [hosted factory](#linux-container), check that the proxy keeps the `Host`
   header. Older versions didn't need it.
4. Start the new version. If the schema is older, startup first copies both
   databases to `backups/pre-migration-v<N>-to-v<new>-<timestamp>/`. The vault
   key is not in that folder. Startup then upgrades old data without asking.
   This is safe to repeat. The desktop app waits for it, however long it takes.

| Old data | After the upgrade to schema v59 |
|---|---|
| Plans and review verdicts in the first format | Rewritten in the current one. Approvals, feedback, commits and dates stay the same. Values that were never recorded are neutral, and missing check results stay empty. |
| Runs held only because their plan was in the first format | GitHub-managed runs resume. No other run changes state. |
| Tool listings from the removed runner | Deleted, together with the older listings they replaced. If they were the accepted ones, use **List tools** and accept them again. |
| Lists and small records, such as the checks of a piece, the drafts of a job run or the agents in a discussion | Moved to tables and columns of their own. The portal and published files stay the same. |
| Times of scheduled jobs | Stored as numbers. Job files keep their readable times. |
| Unused space in the database file | Returned to the disk. The first start can take a few seconds longer. It needs free disk space of about twice the file's size, and about as much memory as the file is large. A file with more than 256 MB of data is left as it is. |
| Artifact branches with an older manifest or run schema | Upgraded by one metadata commit once the factory next checks the idle branch, usually within a few minutes. |

A plan in the current format that lacks fields, usually because it was
shortened to fit a very large run snapshot, can be viewed but not run. After a
takeover, its run waits with **The approved plan can't be read**. Stop that run
and start a new one to replan.

**An installation on an older version** reports branch drift once another one
has upgraded the branch, and stops writing to it. Upgrade that installation,
then choose **Recheck** in **Repositories → Artifact branch**. Do not acknowledge the
drift from the older version: its next write could put the old format back.

**`DATABASE_TOO_NEW`** means that a newer version has used the database. Nothing was changed.
Start that version, or roll back as described below.

**`UPGRADE_TOO_OLD`** means that the database is older than v56. Nothing was changed.
Start a build of commit `a87f8565f`, the last one with v56, once. Stop it, then start this version. If there
is nothing to keep, move the data directory away and set up the factory again.

**`UPGRADE_BLOCKED`** means that some stored data breaks a rule of the new version, such as a number where a name belongs. The
upgrade changed nothing, and the message names the table if it is known. Keep using the
previous version and report the table. Do not force a version change.

**To roll back to the previous version:**

1. Stop the factory. The first versions of the desktop app have no **Desktop** tab in
   **Settings**. Before you go back to one of them, turn off starting at sign-in there, or it
   opens its window each time you sign in.
2. Move the current `factory.sqlite` and `credentials.sqlite`, with their `-wal`
   and `-shm` files, to a safe place outside the data directory. Do not delete them.
3. Copy both databases from the newest `backups/pre-migration-v<N>-to-v<new>-<timestamp>/`
   folder whose `N` is the schema number of the version you are going back to. If
   you do not know that number, take the `N` of the first folder created since
   that version last ran. Every blocked start adds a folder. If the folder has no `credentials.sqlite`, there
   was no vault at that time: copy only `factory.sqlite`, and do not put the
   current vault back.
4. Keep the matching vault key where it is.
5. Start the previous version.

Work done since that backup is not in it. It is only in the files you moved.
Changes on GitHub remain. An upgraded artifact branch stays upgraded, so the
previous version reports drift.

### Recover from a problem

- **If Sync reports an ownership conflict**, check the disputed run and its
  sessions on the artifact branch. Restore a valid snapshot for the original
  runtime with verified owner provenance, then sync again. A restart, an
  unrelated signed commit or acknowledging drift cannot release this
  [ownership hold](architecture/diagrams/s13-artifact-sync.md). Job writes
  also wait for verification. The first check after upgrade can reread
  existing runs even when the branch has not changed.
- **If startup reports `VAULT_ERROR` or `CREDENTIAL_CLEANUP_FAILED`**, check
  access to both databases. If telemetry is enabled, check the matching
  [diagnostic event](architecture/diagrams/t2-telemetry-flow.md) for a storage
  error code before restoring a backup. Saved credentials and [pending cleanup](architecture/data-model.md#retired-credentials)
  both require an initialized vault and its original key. If either is missing,
  unreadable or invalid, or a live entry is missing, stop the factory.
  Restore both databases from the same backup with the matching key. Do not
  create an empty vault, even if you still have the key. Restart the new
  build to retry any pending cleanup. A retired entry missing from the vault
  needs a matching deletion receipt. If neither exists, restore the complete
  pre-upgrade backup rather than clearing the queue.
- **After an interrupted write**, inspect the linked issue, pull request or
  artifact branch. Use the recovery action offered by the run. A timeout does
  not mean the write failed. Stopping a run does not remove its pull request.
- **To move GitHub work between installations**, verify the mirrored run, choose
  **Take over on this device**, review the snapshot and confirm with **Take over run**.
  Do not copy a running database. Review the
  [takeover sequence](architecture/diagrams/s14-run-takeover.md). For a local
  repository, follow [Classic Git recovery](#move-or-recover-a-classic-git-repository).
- **To change GitHub Apps**, stop and back up the instance first. Use the same
  release, data directory and origin. Keep `FACTORY_GITHUB_CLIENT_ID` set to the
  current public ID, set `FACTORY_GITHUB_REBIND_CLIENT_ID` to the replacement
  and run `node dist/server/main.js rebind-github-app` interactively. Approve as
  the existing owner. After success restart with the new ID, unset the rebind
  variable, sign in and reconnect repositories. This [rebind](../src/server/slices/settings/owner-rebind.ts)
  does not transfer ownership or change app installations.

For further diagnosis see [telemetry](telemetry.md) and [support](../SUPPORT.md).
