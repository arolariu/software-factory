---
status: accepted
date: 2026-12-25
supersedes: []
superseded_by: []
amends: ["0022 point 16"]
amended_by: []
---

# The server drives the desktop app, and the page gets no native permissions

The server decides what the desktop app shows and does. It tells the app what's waiting
for the owner, and it checks each action the page asks for before the app performs it.
The portal page, which shows text written by agents and strangers, can't call anything
native. TypeScript and Rust exchange versioned messages with one definition. On the
desktop, the owner stays signed in until they sign out.

> **It's built, and works like this:**
>
> - The portal page has no native permissions. The window opens on the start screen, the
>   only page that can call the app.
> - The server tells the app what's waiting for the owner (`status`) and what has just ended
>   (`ended`). The tray, the badge, the window's title and notifications show that.
> - The app tells the page which system it runs on (`host`), which page to open (`open`),
>   what became of a file (`saved`, `saveFailed`), and that the server stopped or is back
>   (`server`). On macOS it also passes on what the owner chose in the menu (`command`).
>   Before quitting, it asks whether something is unsaved.
> - The server approves each action under `/api/desktop/`. They change the app's settings,
>   and show a run's folder, a saved file, the app's data or its logs. The folder picker for
>   Classic Git also opens only after the server has checked who's asking. Zoom, quitting and
>   the copy of the portal's saved view state skip the server.
> - The owner stays signed in until sign-out, also when the app or the computer restarts.
> - On macOS and Linux the app asks the owner's shell where their tools are.

## Context

- The desktop app starts a server on the owner's computer and shows the portal in its own
  window. The owner wants it to behave like an app and not like a browser tab, with
  notifications, a tray and a window that can close while work goes on.
- Those features have to work while the window is closed or the page is reloading. The
  server runs as long as the app does. It already has a private pipe to the app, which is
  used only while the server starts.
- The page shows issue text, agent output and file names, which
  [ADR 0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) treats as
  untrusted. If the page had native permissions, a script that got into it could reach the
  rest of the computer.
- A session lasts [8 hours](../../src/server/slices/identity/constants.ts) and its cookie
  isn't saved, so each restart of the app needs a new GitHub sign-in.
  [ADR 0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) proposes
  3 days idle or 14 days in all.
- On 23 December 2026 the owner approved the design, linked under References. In it the owner chose
  that the server tells the app what's happening, that a desktop session lasts until
  sign-out, and that messages have a version and can grow. The owner accepted this record
  on 25 December 2026, in [#192](https://github.com/arolariu/software-factory/pull/192).

## Decision

1. The server MUST decide what needs the owner. It MUST report that, and what's running, to
   the app over the private pipe, with the words to show and the page to open. The app
   decides only when and where to show it, and MUST do so without a page too. Strangers
   write titles, so the server MUST clean and shorten them and MUST NOT send any while the
   owner is signed out. Titles MUST NOT be logged.
2. The page MUST ask the server for each native action. The app MUST perform only the
   action that the server returns after checking the owner, the origin, the CSRF token and
   the input, and MUST give the page only the result. The page MUST name a run or a saved
   file by its ID, never by a path. Zoom, quit and the copy of the portal's local storage
   MAY go to the app directly, because they have to work before sign-in and can do no harm.
   Those requests MUST carry the window's proof cookie.
3. The portal MUST NOT be able to call a Tauri command. Permission files MUST NOT name a
   remote address, and a test MUST check each file. Only the start screen MAY call commands,
   because it comes with the app and shows no outside text. They are retry, show logs and
   quit, and they MUST NOT take arguments.
4. The page is not trusted, and the app MUST NOT rely on anything in it. Any script there
   can read and change `window.__factoryDesktop`, where the app's events arrive. That gives
   the script nothing new, because an event only asks the portal for something the page can
   do by itself. The page's answer about unsaved work MAY add a warning before quitting and
   MUST NOT prevent it. A link MUST open in the window only if it stays on the portal's
   address. Other `https` links go to the system's browser if they lead to a full domain
   name on the usual port. Everything else MUST be refused, such as a file or a device in
   the owner's network.
5. New messages between TypeScript and Rust MUST belong to one versioned contract. TypeBox
   schemas in [`src/shared/core/desktop.ts`](../../src/shared/core/desktop.ts) define it,
   one Rust crate mirrors it, and the tests of both MUST read the same samples. Senders MUST
   be strict. Receivers MUST ignore fields and skip types they don't know. A bad message
   MUST NOT stop the app, the server or the page. Version 1 MAY gain optional fields,
   message types and values in open lists. Any other change MUST start version 2.
6. On the desktop, a portal session MUST last until the owner signs out, also across
   restarts. There it replaces the limit in ADR 0022 point 16. Hosted factories keep that
   limit. Rebinding the owner or revoking the portal grant MUST still end a session. The
   saved cookie MUST NOT work outside the app: requests also need the proof cookie and the
   channel token, which are new at each start and never saved.
7. A notification or the tray MUST NOT approve, publish or merge anything. Choosing an item
   opens it, so the owner decides with the evidence on screen
   ([ADR 0026](0026-owner-initiated-in-portal-pull-request-merge.md)).
8. In a browser, the portal MUST look and work as if there were no desktop app.
   `/api/desktop/*` MUST exist only in the app, and only `src/web/shell/desktop.ts` in the
   portal MAY look for it.
9. On macOS and Linux the app MAY run the owner's shell. An app that wasn't started from a
   terminal isn't told where all of the owner's tools are, and local runs need them. The shell
   MUST get one fixed command and no secret of the app. The app MUST take nothing from it but
   a list of folders, which the server gets as its `PATH`. After 10 seconds at most, the app
   MUST end the shell and its process group. A program that leaves the group, as `ssh-agent`
   does, stays, as it does after closing a terminal.

## Considered options

- **The server tells the app.** Chosen by the owner. It works while the window is closed or
  the page is reloading, and the page can't call anything native.
- **The page calls Tauri.** The usual setup, with the least Rust. But notifications stop
  when the page does, the page gains native powers, and desktop code spreads through a
  portal that the container ships too.
- **Status from the server, buttons through Tauri commands.** It uses Tauri's permissions as
  they're meant, but there are two channels to secure, and each command repeats the server's
  sign-in checks.
- **A background service beside the app.** A heavier install, just to keep the server
  running. The tray does that too.
- **The portal in Tauri's own files.** Tauri returns whole responses for those, so live
  updates can't stream.

## Consequences

- **Good:** notifications and the tray don't depend on a page, and the checks for native
  actions stay in one place, the server.
- **Good:** a message that only one language knows fails the tests.
- **Cost:** a native feature needs a message, a sample and code in both languages, where one
  Tauri command would do. The server's start-up lines, the folder picker and the copy of
  local storage are older than the contract and keep their own formats.
- **Cost:** whoever can use the owner's account on the computer is signed in to the factory
  too. They could already open its files.
- **Cost:** on macOS and Linux, the owner's start-up files run once more when the app starts,
  and whatever they do takes that much longer.
- **Follow-ups:** tests can't see a tray or a notification. Before a release, somebody has to
  [try the app by hand](../operations.md#try-the-app-by-hand) on each system.

## Amendments

- 2026-12-25: The design this record grew out of leaves the repository. Its full text stays in git
  history (see References). The guides tell what the app does. This entry adds what neither the
  Decision nor the guides say. No rule of the Decision changes.
  - **Close hides the window.** The option was that closing quits, as the app first did. It lost:
    WebView2 never fires `beforeunload` when a window closes, so the page can't warn of unsaved drafts,
    and stopping the server aborts local sessions. Now the window hides and the page stays alive, so
    drafts survive. **Quit** asks first.
  - **Point 3 depends on a build setting.** Its test reads the permission files only. Tauri's
    `dynamic-acl` feature is on by default and lets permissions be added while the app runs, where that
    test can't see them. [The workspace](../../src-tauri/Cargo.toml) lists Tauri's features one by one,
    and `dynamic-acl` MUST stay out of the list.
  - **The bundle is a packaging step.** The desktop server ships as a few bundled files, because
    loading thousands of small ones took about 3 s of a 3.5 s start. Only
    [the packaging script](../../scripts/package-desktop-sidecar.sh) bundles. `npm start` and the
    container run the compiled files, so code that finds a file relative to itself, such as telemetry's
    version lookup or the built-in skills, can work in one and break in the other.
  - **The check on a package stays small.** The workflow starts each package once and waits for one
    line in its log. The installed-app tests and evidence scripts removed in December aren't rebuilt,
    because scripts had outgrown the app. That line caught a window that stayed empty on macOS, which
    nothing else would have noticed.
  - **Not built, and not settled by the owner: getting the app to people.** There is no code-signing
    certificate (macOS packages are signed ad hoc), no notarization, no auto-update and no releases, so
    an update is [a manual install](../operations.md#install-update-or-remove-the-app). Only the three
    targets of [the operations table](../operations.md#desktop) are built: no Intel Mac, and no Windows
    or Linux on arm64. Certificates cost money and take time to get. Phones are out, because the Node
    server can't run on one.
  - **Not built, though the owner saw each one.** A run in its own window: windows would share the six
    live connections that [ADR 0020](0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md)
    counts. A system-wide shortcut: it can clash with other apps, and some Linux desktops don't support
    one. Links that open the app: GitHub removes them from comments. Opening a workspace in an editor:
    it needs a setting for which one.
  - **Limits of the platforms.** Dropping a file on the page can't work on Linux yet, because WebKitGTK
    gives pages no dropped files ([WebKit bug 323277](https://bugs.webkit.org/show_bug.cgi?id=323277),
    still open when checked on 25 December 2026). Choosing the file with the button works. Full screen
    and the link to GitHub are only in the macOS menu, and on Windows find has only its key. That is
    less than the approved design asked for.
  - **Open: the counts differ.** The tray, the badge and the window's title count runs, job drafts and
    discussions. The portal's own "need you" button counts runs only, so it can show less. Making them
    agree would change the hosted portal too, so it's the owner's call.

## References

- [The design, as of 25 December 2026, in git history](https://github.com/arolariu/software-factory/blob/f3da50ef751043164c1b377038885d484baf1171/docs/superpowers/specs/2026-12-22-desktop-app-design.md) ·
  [How to add a message](../architecture/README.md#desktop-messages) ·
  [Samples](../../src/shared/core/desktop.samples.test.json) · [Glossary](../../GLOSSARY.md)
