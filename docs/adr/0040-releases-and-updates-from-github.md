---
status: proposed
date: 2026-12-25
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Releases and updates come from GitHub, and the desktop app installs only what its own key signed

A version of Software Factory is a GitHub release of this repository. A workflow builds,
signs and proves it, and stops at a draft that only the owner publishes. Every installation
asks GitHub whether a newer release exists and shows a banner. The desktop app installs the
update after one click, but only a package that the updater key signed. A web checkout shows
one command, and a container shows only the notice. Nothing installs without the owner.

> **It's built, and works like this:**
>
> - A `v*` tag starts the [release workflow](../../.github/workflows/release.yml). It stops
>   at a draft release. `latest.json` is uploaded last.
> - The server reads that file about once a day and on request, and keeps the answer in
>   memory. The portal shows [the banner](../operations.md#update-the-app).
> - The desktop app downloads, checks the signature and installs. A web checkout runs
>   [`scripts/update.sh`](../../scripts/update.sh).
> - Installations that exist today have no check. Each owner installs the first release with
>   one by hand.

## Context

- Until now the repository had no tags, no releases and no release workflow. Packages were
  CI artifacts, and updating was a manual procedure. The
  [desktop design](../superpowers/specs/2026-12-22-desktop-app-design.md) left signing and
  updating for later.
- On 25 December 2026 the owner asked for an update system: owners of older installations are
  told and can update, on the desktop and on the web, with a notice only for the container. The
  owner chose the Tauri updater on the desktop and a command on the web, over a page that
  only explains, and over a server that updates itself. The
  [design](../superpowers/specs/2026-12-25-update-mechanism-design.md) has the reasons.
- An update is code that runs as the owner. It adds one trust boundary, from GitHub to the
  owner's computer, that [ADR 0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
  doesn't cover.
- The portal shows text from strangers, so [ADR 0039](0039-the-server-drives-the-desktop-app.md)
  keeps native powers out of its page. Its messages can grow in version 1.
- [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) rules out new feature
  flags, so the check has no setting.
- The updater checks a signature against a public key that is built into the app. The packages
  are still not signed for Windows or macOS, so they name no publisher.

## Decision

1. A release MUST be a GitHub release of this repository for a tag `vX.Y.Z`, with three numbers
   and no suffix. The tag, `package.json`, `tauri.conf.json` and the Rust crates MUST name the
   same version, which [`scripts/set-version.sh`](../../scripts/set-version.sh) sets and a test
   checks. Only stable releases are offered. A pre-release or a draft MUST NOT be found by an
   installation.
2. A release MUST be made by one workflow, and the workflow MUST stop at a draft. It MUST NOT
   publish. The draft MUST hold the packages, the signatures, the checksums and `latest.json`,
   which MUST be uploaded last and only when all three systems are in it. The owner
   edits the notes, tries the packages and publishes. If a published release fails the owner's
   own update from the previous one, the owner sets it back to a draft.
3. The updater key MUST exist only as secrets of the GitHub environment `release`, which MUST
   wait for the owner's approval, and the owner's offline copy. No pull request, branch or
   other job MAY reach it. Only the job that packages MAY have it, and the packager MUST NOT
   pass it to the build, only to the step that signs. Tags named `v*` MUST be protected, so
   that only the owner can make a release. Actions MUST be pinned by commit.
4. The desktop app MUST install a package only if its signature matches the public key built
   into it. The updater MUST also require that the signature records the version it signs
   (`requireSignedVersion`). `latest.json` isn't signed, so without that, whoever can serve
   a crafted one could pair a high version with the address and signature of an older release,
   which is genuine and still validly signed, and downgrade the app. The release workflow
   MUST refuse a signature that doesn't record the release's version, because every installed
   app would refuse that release. A new key can only reach installed apps in a release that
   the old key signed. If the key is lost, installed apps can never update, and each MUST be
   reinstalled by hand.
5. The server MUST ask only for `latest.json` at the release address in the code, over HTTPS,
   and MUST send nothing about the owner, the installation or its work. It MUST treat the
   file as untrusted: a size limit, a time limit, a strict `x.y.z` version, and a release link
   that it builds itself. It MUST ignore the file's notes. It MUST keep the answer in memory,
   check at most once a minute, and MUST NOT delay or prevent its start for a failed check. The
   updater's endpoint in `tauri.conf.json` MUST equal that address, which a test checks.
6. On the desktop, the page MUST NOT reach the updater, and no permission file MAY name it. The
   page asks the server, which MUST approve only the version it offers itself. The app MUST
   download in the background, check the signature before anything on disk changes, and ask the
   owner only if installing would interrupt a local session or unsaved text. Before it stops the
   server, it MUST check that there is room and that its folder can be written. Anything that
   fails before the installer starts MUST leave the old version running, with the reason and a
   way to download by hand.
7. Once the installer has started, the app MUST NOT promise to undo it. If it fails partway,
   the owner installs the release by hand over the app. Data and the vault key are outside the
   app's folder, and the installer MUST NOT touch them.
8. A web checkout MUST be updated only by a command. The script MUST refuse local changes, a
   tag that isn't on `origin`, a tag that isn't ahead of the checkout, and MUST leave the
   checkout entirely on the new version or entirely on the old one. A container MUST show only
   the notice.
9. Before a draft is made, the workflow MUST prove on each system that the old version
   updates to the new one with its real package and signature, and starts again with the same
   instance identity (the `factory_instance` row). It MUST also prove that a package with one
   byte changed is refused and leaves the installed program and that row as they were. The
   proof doesn't check the owner's sign-in; the owner's hand check does. The build that does
   this trusts `http://127.0.0.1` for its update file. That build MUST NOT be signed or
   published: the packager MUST refuse both together, and the proof MUST run only in the
   workflow.
10. An update MUST NOT add a table, a setting or a feature flag. Its messages between the
    server, the app and the page MUST be types of the existing desktop contract, version 1.

## Considered options

- **Tell and guide.** The banner links to the release and shows the steps. No key and no new
  boundary. It is today's manual procedure, so it doesn't give the owner what they asked for.
- **Native updater on the desktop, a command on the web.** Chosen by the owner. It needs a key
  that can't be lost.
- **The server updates itself everywhere.** One mechanism, but we'd write an updater with
  rollback and a launcher for the web, and a changed desktop shell would still need the
  first. The largest and riskiest.
- **A button on a web checkout.** Replacing files under a running server can break it. It
  needs a launcher that stops, updates and restarts it. Later, if the command proves too much.
- **No signature, a checksum from the same release.** Whoever can change a release can change
  the checksum too. It would protect nothing against the one threat that matters here.
- **A workflow that publishes.** It would offer a release that nobody has tried. The owner
  rehearses the real path first, and can still set a release back to a draft.

## Consequences

- **Good:** the owner is told about a release, and the desktop app updates in one click. A
  release that isn't whole can't be offered, because `latest.json` comes last and a draft is
  invisible.
- **Good:** a stolen release account can publish a file but not sign it. The page gains no native
  power, and the server sends nothing about the owner.
- **Cost:** a key that can't be replaced. If it is lost, or if it is leaked and an attacker
  can also publish releases, every installed app must be reinstalled by hand, and each owner
  hears of it elsewhere.
- **Cost:** the packages still name no publisher, so Windows warns about the installer and
  macOS asks for the keychain password after each update. The confirmation says so beforehand.
  Removing that is a separate project.
- **Cost:** a failed install can't be undone by the app. The release page has the package.
- **Cost:** the proof can't run on a computer of the owner, and the workflow, the real signing
  and the Linux and macOS code were never run before the first tag. That tag is the first
  real run, and it stops at a draft. The first two releases are a rehearsal.
- **Cost:** the web command and the container notice depend on the owner reading the banner.
  Installations that share an artifact branch must update together, and a release that changes
  the branch format says so in its notes.
- **Follow-ups:** a notification or a tray item for an update, which per ADR 0039 point 7 could
  only open the portal; a published container image; signing for Windows and macOS; more targets
  than Linux x64, Windows x64 and Apple Silicon.

## Diagrams

[S16 · Update the desktop app](../architecture/diagrams/s16-update-the-desktop-app.md).

## References

- [Design](../superpowers/specs/2026-12-25-update-mechanism-design.md) ·
  [Plan](../superpowers/plans/2026-12-25-update-mechanism.md) ·
  [How to release a version](../operations.md#release-a-version) ·
  [Threat model](../architecture/threat-model.md) B13.1 to B13.4 ·
  [Glossary](../../GLOSSARY.md)
- Tauri's [updater guide](https://v2.tauri.app/plugin/updater/), checked on 25 December 2026:
  a lost key means no more updates for installed apps, the file is validated whole, and the
  public key can be set at run time. `requireSignedVersion` is documented in the source of the
  pinned `tauri-plugin-updater` 2.14.1 (`src/config.rs`), not in the guide.
