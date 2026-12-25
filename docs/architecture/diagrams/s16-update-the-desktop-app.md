# S16 · Update the desktop app

How does the desktop app go from the banner to a new version without the page getting any native power?

```mermaid
sequenceDiagram
  actor Owner
  participant Portal
  participant Server
  participant App as Desktop app
  participant GitHub
  loop About 30 seconds after start, then daily, and on Check for updates
    Server->>GitHub: Read latest.json of the newest release
    GitHub-->>Server: Version and signed packages by system
    Server->>Server: Accept only a small, quick, HTTPS reply with a strict x.y.z version
  end
  Portal->>Server: Read the update
  Server-->>Portal: Newer version, release link and kind desktop
  Portal-->>Owner: Version is available, with Download and install, Later and What is new
  Owner->>Portal: Download and install
  Portal->>Server: Ask to start the update to that version
  Server->>Server: Check owner, origin, CSRF token and that the factory itself offers this version
  alt Version is not the one on offer
    Server-->>Portal: Refuse, so Check for updates again
  else Approved
    Server-->>App: Action to start the update, named in the header the app trusts
    App->>GitHub: Ask the updater endpoint and find that version
    App->>GitHub: Download the package in the background
    loop Every second while the banner is open
      Portal->>Server: Read how far the app is
      Server-->>Portal: Downloading with a percent, asking, installing or failed
    end
    App->>App: Check the signature against the key built into the app
    App->>App: Check that there is room and that the app's folder can be written
    break Download, signature or room fails
      App-->>Portal: Failed with a reason and the old version keeps running
      Portal-->>Owner: Reason, Try again and Download from the release page
    end
    opt Installing would interrupt a local session or unsaved text
      App->>Owner: Install the update and restart
      Owner-->>App: Install and restart, or Not now
    end
    App->>Server: Stop it, as Quit does
    App->>App: Note the version in the data folder, run the installer, then start the app again
    App->>App: Read and remove the note, and open the window even at sign-in
    App->>Server: Start the new version, which upgrades its data after a backup
  end
```

Nothing on disk changes until the signature has matched and the owner has agreed to anything
that the install would interrupt. Once the installer has started, the app can't undo it: if it
fails partway, the owner installs the release by hand over the app, and the data and the
vault key, which are outside the app's folder, are untouched. If the install fails before it
replaces anything, the old version starts again, and its banner says that the update couldn't be
installed, because the note names another version. The note is the only way to tell: the installer
on Windows starts the app with the old one's arguments. The page never calls the updater, and no
permission file names it.

A web checkout shows `bash scripts/update.sh vX.Y.Z` instead of the download, and a container
shows only the notice. How a release gets its signed packages and its `latest.json` is in
[Release a version](../../operations.md#release-a-version).

[Desktop messages](../README.md#desktop-messages) · [The check](../../../src/server/slices/updates/module.ts) ·
[The app's side](../../../src-tauri/app/src/update.rs) · [S11 · Stop and recovery](s11-stop-and-recovery.md) ·
[ADR 0042](../../adr/0042-releases-and-updates-from-github.md) ·
[ADR 0039](../../adr/0039-the-server-drives-the-desktop-app.md)
