# Software Factory: whole-system diagrams

These diagrams show the whole factory as it stands on `main`, plus what the proof of concept (PoC) adds. Every element carries its status:

| Status | Meaning | How it's drawn |
| --- | --- | --- |
| **Built** | Exists on `main`. | Solid border. |
| **Planned** | Designed for the PoC, not built yet. | Dashed border; the title ends in "[planned]". |
| **Deferred** | Outside the PoC. | Gray, with a dashed border; the title ends in "[deferred]". |

The decisions behind the diagrams are recorded in ADRs [0001](../../adr/0001-github-runs-github-managed-or-factory-managed.md) to [0005](../../adr/0005-how-the-parts-connect.md). How a run coordinates agents is drawn in more depth in [GitHub team runs](../github-team-runs/README.md), and this set links to it rather than redrawing it.

The editable source is [`software-factory-c4.excalidraw`](software-factory-c4.excalidraw), which the Excalidraw extension for VS Code opens directly. Each PNG renders one frame of that file, so update the PNGs whenever you change the source.

## 1. System context

The requester, the operator and the team; Software Factory; GitHub and GitHub Copilot; and Azure DevOps, which is deferred.

![System context](01-system-context.png)

## 2. Containers

- **The portal** in the browser.
- **One factory server process,** with its two SQLite files and the vault key.
- **The Copilot SDK runtime,** which the server starts as a child process.
- **The GitHub services** the factory calls as the requester.

![Containers](02-containers.png)

## 3. Factory server components

From top to bottom:

1. the HTTP edge;
2. the modules: identity, management, repositories, the run engine, tasks, and read models;
3. the operation loop and effect ledger;
4. the adapters, the observer and the activity stream;
5. the stores.

![Factory server components](03-server-components.png)

The HTTP routes themselves are listed in the [internal API design](../../superpowers/specs/2026-11-26-internal-api-design.md#route-inventory) and the [GitHub team runs design](../../superpowers/specs/2026-11-28-github-team-runs-design.md#http-contract-additions).

## 4. Portal components

- **The app shell.**
- **The views:** Home, the repository workbench, Configure run, the run page, Active Sessions, Statistics, and settings.
- **The shared clients.**
- **The rule:** the server decides state and attention, and the portal presents them.

![Portal components](04-portal-components.png)

## 5. Deployment: hosted container

- **Inside the container:** one image behind trusted HTTPS ingress, with the server process and its SDK runtime children.
- **Mounts:** the private `/data` directory and a bounded `/tmp`.
- **Operator tasks:** the setup code and backups.

![Deployment: hosted container](05-deployment-hosted.png)

## 6. Deployment: cross-platform desktop and local development

- **The desktop edition:**
  - the Tauri window and native proxy;
  - a native supervisor for Linux, Windows, or macOS;
  - the Node sidecar on loopback;
  - a vault key in Secret Service, DPAPI, or Keychain.
- **Local development:** `npm start` and the developer trials.

![Deployment: cross-platform desktop and local development](06-deployment-desktop-and-local.png)

## 7. Data: SQLite stores

- **`factory.sqlite`:** table groups from migrations `001` to `010`, plus the planned run tables.
- **`credentials.sqlite`:** the vault.
- **The rules** that keep both consistent and private.

![Data: SQLite stores](07-data-sqlite.png)

## 8. Claim, connect and Sync

The first run of an instance:

1. the setup code;
2. the owner claim;
3. sign-in;
4. connecting a repository;
5. linking Copilot;
6. the first Sync.

![Claim, connect and Sync](08-claim-connect-sync.png)

## 9. A run end to end

A summary of one run, from **Start run** to a human merge, in either work mode. Frames 05 and 06 of [GitHub team runs](../github-team-runs/README.md) have the detailed swimlanes.

![A run end to end](09-run-end-to-end.png)

## 10. Live updates and recovery

- **Live updates:** persist first, then push over Server-Sent Events, with replay after a reconnect.
- **Restart:** how a restart reconciles in-flight effects and resumes active runs.

![Live updates and recovery](10-live-updates-and-recovery.png)

## 11. Trust boundaries and secrets

What each zone may hold, what crosses each boundary, and what the factory never does. Frame 09 of [GitHub team runs](../github-team-runs/README.md) lists the permissions each work mode needs.

![Trust boundaries and secrets](11-trust-boundaries-and-secrets.png)

## 12. Scope: built, planned, deferred

What `main` already does, what the PoC adds, what waits, and when the PoC counts as ready.

![Scope: built, planned, deferred](12-scope-built-planned-deferred.png)
