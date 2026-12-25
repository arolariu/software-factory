# Update mechanism

**Status:** Approved by the owner on 2026-12-25, and built. [ADR 0040](../../adr/0040-releases-and-updates-from-github.md)
records the decision and is still proposed. Where this design and the code differ, the code and
the [operations guide](../../operations.md#updates-and-releases) describe what ships.

An installation that runs an old version learns that a new one exists. On the desktop app
and on a web checkout, the owner can update from the product. A container only shows the
notice. GitHub Releases on this repository are where updates come from.

## Why

In the owner's words, the product is "starting to mature", and current users need "to be
notified and have available the option to update their instance". The owner's definition
of success is one sentence: when a new version is available, the app says so, the owner
clicks **Download & install** in the banner, and it works out of the box with no issue or
weird behavior.

Today there is nothing to update from or to:

- The repository has no tags, no GitHub Releases and no release workflow. Version `0.1.0`
  is written in [package.json](../../../package.json),
  [tauri.conf.json](../../../src-tauri/app/tauri.conf.json) and the Rust crates.
- The [desktop design](2026-12-22-desktop-app-design.md) left "signing, notarization,
  auto-update, releases" for later. Desktop packages are only CI artifacts, and updating is a
  manual procedure in [the operations guide](../../operations.md#install-update-or-remove-the-app).
- The server has `/api/build` and the portal has a "New build available" banner
  ([ShellBanners.svelte](../../../src/web/shell/layout/ShellBanners.svelte)). It notices a
  server that restarted with another commit. It can't know that a newer release exists.
- The container isn't published anywhere. Owners build it from a checkout.

## Goals

- Every installation can tell that a newer release exists, and which one.
- The desktop app installs it from the banner, with one click.
- A web checkout updates with one command that can't leave it half-updated.
- A release is built, signed, proven and published by one workflow. A half-finished
  release never offers an update.
- It adds no table, no new setting and no feature flag.

## Not in this project

- **Silent or forced updates.** Nothing installs without a click.
- **Publishing a container image.** The container banner links to the release and the
  [upgrade guide](../../operations.md#upgrade-or-roll-back).
- **A button on a web checkout.** Replacing files under a running server can break it. A
  button needs a launcher that stops, updates and restarts the server. That is a later
  project if the command proves too much.
- **Signing and notarizing the app for Windows and macOS.** The packages still name no
  publisher. This is the "next project" that the desktop design named. The updater has its own
  key, described below.
- **Beta channels, pre-releases, delta updates, downgrades from the portal**, and more
  targets than today's three (Linux x64, Windows x64, Apple Silicon).
- **A tray item or system notification** for an update. The banner is the notice. A
  notification can follow, and per [ADR 0039](../../adr/0039-the-server-drives-the-desktop-app.md)
  point 7 it would only open the portal.
- **Reaching installations that exist today.** They have no update check, so no banner will
  appear on them. Each owner installs the first release with the check by hand, once.

## It has failed if

The owner's definition comes first: **the update doesn't work, works partially, or has bugs.**
In particular:

- an update is offered that can't be installed, when the app could have known;
- a failed download or signature check, or a refused install, leaves the old version unusable,
  or the new one half in place;
- data or sign-in is lost across an update;
- a release becomes visible before all its packages and the update file are there;
- the banner returns after **Later** for the same version, or never goes away after updating;
- the portal page gains any native power ([ADR 0039](../../adr/0039-the-server-drives-the-desktop-app.md)),
  or the server sends anything about the owner to GitHub.

## Approaches

All three share the release pipeline, the check and the banner. They differ in what
"update" does.

1. **Tell and guide.** The banner links to the release and shows the steps. Nothing
   installs itself. No keys, no new Rust and no new trust boundary. But it is the manual
   procedure we have today, so it doesn't meet the owner's definition.
2. **Native updater on desktop, a command on web. Chosen by the owner.** The desktop app uses
   Tauri's updater plugin with the update file on the release. The web checkout gets
   `scripts/update.sh`. The cost is a signing key that can't be lost, a Rust plugin, a macOS
   archive next to the DMG, and an ADR.
3. **The server updates itself everywhere.** Releases carry a prebuilt server bundle, and the
   server downloads, stages and swaps it. One mechanism for both, but we'd write an updater
   with rollback and a launcher for web, and a changed desktop shell would still need
   approach 2. Largest and riskiest.

The owner also chose, between a command and a button on a web checkout, the command.

## How it behaves

### What the owner sees

```text
Version 0.4.0 is available. You have 0.3.1.
  Desktop:    [ What's new ]  [ Download & install ]  [ Later ]
  Web:        [ What's new ]  [ Show command ]        [ Later ]
  Container:  [ What's new ]                          [ Later ]
```

It is a second banner beside "New build available", which keeps its meaning. **Later** hides
it until a newer version than that one appears, also after a reload or a restart. The portal
saves the version under a `factory.`-prefixed key in local storage, which the desktop app
already carries across restarts. **What's new** opens the release page in the system's
browser. The banner shows only when the running version is lower than the latest release, so
a development build ahead of the release stays quiet.

The owner can ask for a check right away, and then sees either the banner or "Up to date
(0.4.0, checked just now)". A button that can't work isn't shown. The banner gives the
reason and the **What's new** link instead, for example "This AppImage's folder isn't
writable" or "This is a development build".

### Knowing what's new

The server reads the release's update file, `latest.json`, from
`https://github.com/arolariu/software-factory/releases/latest/download/latest.json`. It is
the file that the desktop updater reads, so the banner and the installer agree. It's a
static download, not the GitHub API, so it has no rate limit worth planning for. GitHub's
"latest" skips drafts and pre-releases.

- The server checks shortly after it starts and then about every day, and on request. At
  most one network call per minute. It keeps the answer in memory, so there is no table.
- An unreachable GitHub, a bad file or a slow reply shows nothing. The log records a reason
  code, never the text.
- The file is untrusted. The address is fixed in code, and the updater's endpoint in
  `tauri.conf.json` must equal it, which a test checks. The server caps the size and the
  time, accepts only a strict `x.y.z` version, and builds the release link itself from that
  version. It ignores the file's `notes`: the banner shows the version and the link, and the
  notes are read on the release page, where the owner can edit them before publishing.
- `/api/build` gains the running `version`, which is always known, unlike the commit. Tests
  that pin its exact body, such as the [container smoke script](../../../scripts/container-smoke.sh),
  change with it. A new owner-only read says whether an update is available, what to show,
  and how this installation can take it.

### Desktop

Per ADR 0039 the page asks and the server approves, and the app acts. The page can't
reach the updater, and no page gets an `updater:*` permission.

1. The owner chooses **Download & install**. The page asks the server, which checks the
   owner, the origin and that the version is the one it offered, then approves.
2. The app asks the updater for the update. It must find the version the banner showed, or
   it stops with a reason.
3. The app downloads in the background. The page shows progress. The updater checks the
   signature against the key built into the app. Nothing on disk has changed yet.
4. When the download is verified, the app asks **only if something would be interrupted**,
   as **Quit** does now: a local session running, or unsaved drafts. On macOS the question
   adds that the system will ask for the keychain password, and that **Always Allow** stops it.
5. The app stops the server cleanly, as **Quit** does, installs and relaunches. On
   Windows the updater ends the app itself, so the relaunch must survive that.
6. The start screen says it is upgrading if the data needs it. The owner is still signed
   in, and the version in **Settings → Desktop** is the new one.

Before the install in step 5, anything that fails leaves the old version running, and the
banner says what happened with **Try again** and a link to download by hand. A second click
while an update is in progress does nothing. The messages that carry this between server,
app and page are new message types in the existing version-1 contract, with samples that
both languages test ([ADR 0039](../../adr/0039-the-server-drives-the-desktop-app.md) point 5).

Before it quits, in step 4, the app also checks that the disk has room for the package and
that the place it is installed in can be written. If not, it refuses with that reason. That
covers the likely causes of a failed install, and the installer does the rest.

**A known limit, chosen by the owner:** once the installer runs, the app can't undo it. If the
installer fails partway, for instance an antivirus holds a file, the app may not start. The
owner's data and vault key are outside the app's folder and aren't touched. Installing the
release by hand over the broken app fixes it, and the release page has the download. The
design doesn't promise an automatic restore.

Another known limit: the packages are signed without a publisher, so on macOS the system
still asks for the keychain password after an update, as it does after a manual install. The
confirmation says so beforehand. Removing the question is the signing project.

A development build (`npm run desktop:dev`) has no update endpoint and says so.

### Web checkout

The banner's **Show command** reveals `bash scripts/update.sh v0.4.0`, with a copy button,
and the steps: stop the server, run the script, start the server. The script:

- refuses a checkout with local changes, a tag that doesn't exist on `origin`, and a
  checkout whose commits the tag doesn't contain. Updating means moving forward only: the
  tag's version must be higher than the current one, and the current commit must be an
  ancestor of the tag. If the checkout is already at the tag, it says so and does nothing;
- on a branch it fast-forwards the branch to the tag, so a later `git pull` still works. On a
  detached checkout it detaches at the tag;
- leaves the checkout either entirely on the new version or entirely on the old one, even if
  the install or the build fails halfway;
- ends by telling the owner to start the server, and that the data upgrades by itself at the
  next start, with a backup first.

The data upgrade, its backup and the rollback are the existing
[upgrade guide](../../operations.md#upgrade-or-roll-back). Installations that share an
artifact branch still need to update together. Release notes say so for any release that
changes the branch format.

### Container

The same banner without an action, and **What's new** leads to the release. The server
knows it is a container from its `--container` flag.

## How a release is made

The owner pushes a `v*` tag. A workflow does the rest:

1. **Check the version.** The tag, `package.json`, `tauri.conf.json` and the Rust crates
   must agree. One script sets all of them, so they can't drift. A test fails when they do.
2. **Build and sign** the three packages with the updater key. Linux and Windows reuse the
   AppImage and the installer. macOS also makes the `.app.tar.gz` that the updater needs,
   beside the DMG.
3. **Prove an update** on each system, as below.
4. **Stop at a draft.** The workflow makes a draft release with the packages, checksums,
   signatures, generated notes and `latest.json`, uploaded last, and stops. A draft is
   invisible to every installation. The update file is checked first: the updater rejects the
   whole file if any listed system's entry is invalid, so all three must be there and valid.
5. **The owner publishes.** The owner edits the notes, tries the signed packages by hand and
   publishes the draft. Publishing is the owner's decision, not the workflow's. The notes say
   so when a release changes the artifact branch format.

After publishing, the owner updates from the previous release by hand on each system. If that
fails, the owner sets the release back to a draft, and nobody is offered it any more.
Installations that already updated stay updated.

The first two releases rehearse the real path. The owner installs the first by hand, and on
each system updates to the second from the banner, before telling anyone else. Version
numbers are the owner's.

The key that signs updates exists only as secrets of a GitHub environment named `release`,
which needs the owner's approval to run. Pull requests and branches can't reach it. Actions
stay pinned by commit, as in the other workflows.

## Trust

An update is code that runs as the owner. The design adds one boundary, from GitHub to the
owner's computer, and needs its own ADR before it merges.

- **Desktop.** The updater refuses an artifact whose signature doesn't match the public key
  in the app. Someone who gets a repository or release account can publish a file, but can't
  sign it without the key. The key and its password are only in the `release` environment. A
  copy is kept offline by the owner. If it is lost, installed apps can never update, and
  each must be reinstalled by hand.
- **Web.** Nothing new: the owner fetches a tag from `origin` over TLS, and `npm ci` installs
  from the lock file, as the quick start does.
- **Server.** It sends a plain request and nothing about the owner, the instance or its work.
- The app, not the page, owns the updater. A test reads every permission file and fails
  if one names the updater, as it already does for remote addresses.

## Proof

The goal is that the owner's sentence is true on all three systems, so it is tested rather
than hoped:

- **The gate.** For each system the release workflow builds the same commit twice: once
  stamped with a lower version, as the installed app, and once as the release. The old one
  is a test build that reads a local `latest.json` over loopback. The real packages and
  signatures are what it installs. The check passes when the new version starts, the data
  and sign-in survive, and a corrupted package is refused with the old version intact. If a
  release workflow can't drive an update on some system, the plan says so. For that system the
  two rehearsal releases are the proof, and the owner decides whether that is enough.
- **The hand check.** [Try the app by hand](../../operations.md#try-the-app-by-hand) gains
  "update from the previous release" on each system, done after publishing, including the
  macOS keychain question.
- **The update file.** A test validates `latest.json` against the Tauri format and the
  server's parser, and fails if a system is missing.
- **The check and the banner.** Server tests for a bad file, a large reply, a timeout, an
  older and an equal version. Portal tests for each installation kind and for **Later**,
  including after a reload. Rust tests in `tests.rs` for the new messages and refusals.
- **The script.** Tests that run it against a throwaway repository, including a failure in the
  middle, and check the checkout is whole afterwards.
- Coverage stays at the repository's 95% gates.

## Constraints from the repository

- One owner. The update controls need the owner, and there are no new flags or settings.
- A new slice, `updates`, under `src/{shared,server,web}/slices/` with its `fence.json`,
  owns the server's check and the banner's data. No tables, so no migration. Check
  [`.containerignore`](../../../.containerignore) for new files under `src/`.
- ADR 0039 governs the desktop path. ADR 0023 governs the text. New exact pins for
  `tauri-plugin-updater` follow [ADR 0024](../../adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md);
  the plugin needs Rust 1.94 or later, and the repository pins 1.95.0.
- Repository automation is Bash: `scripts/update.sh`, the version script and the proof scripts.
- Update the architecture overview, the ADR index, the diagrams and the glossary, and rewrite
  "Install, update or remove the app" in the operations guide.

## The owner's one-time tasks

Before the first release, the owner generates the updater key pair, puts the public key in
the app's configuration, creates the `release` environment with a required reviewer and the
private key and its password as its secrets, and stores a copy of the key offline.

## Left to the builder

Names of endpoints and messages, exact timings and caps, how the gate drives each system,
the internals of `update.sh`, where **Check now** lives, whether the version comparison
needs a library or a few lines, the Windows install mode (`passive` is the default), and
how the app relaunches after the installer ends it. Each system's behavior is the builder's
to confirm, not to assume.

## Calls made by the designer, not the owner

These are open to change: stable releases only; checks at start and daily; no on/off
setting; the check reading `latest.json` and not the GitHub API; the banner showing a link
and not the notes; the confirmation only when something would be interrupted; **Later**
kept in local storage under a `factory.` key; the workflow stopping at a draft that the
owner publishes; the first two releases as a rehearsal; the gate building the same commit
twice; the rules of `update.sh` (forward only, fast-forward a branch, detach otherwise);
the disk and write checks before quitting; no tray item or notification in version 1.
