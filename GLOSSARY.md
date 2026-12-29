# Software Factory glossary

Use these words in the portal, documentation and pull requests. Keep the exact spelling
of API fields, stored values and UI labels when referring to them. Terms marked
**proposed** describe design work, not controls available in the portal.

## People and access

| Term | Meaning |
|---|---|
| **Factory**, **instance** | One installation of Software Factory with its own data directory. |
| **Owner** | The one GitHub identity that claimed the instance. Code and records also say *requester* or *instance owner*. |
| **Operator** | The person administering the host, issuing a setup code or restoring a backup. Not a second portal role. |
| **Team** | The people who collaborate in the repository, not a collection of agents or users of one factory. |
| **Portal** | The Svelte application the owner uses in a browser or desktop window. |
| **Desktop app** | Software Factory installed as an app on Windows, macOS or Linux. It runs the server on the owner's computer and shows the **portal** in its own window ([ADR 0039](docs/adr/0039-the-server-drives-the-desktop-app.md)). |
| **Start screen** | What the **desktop app**'s window shows while the server starts. If the app can't start, it says why and lets the owner try again, look in the logs or quit. Not part of the **portal**. |
| **Proof cookie** | A random cookie that the **desktop app** puts into its own window, new at each start and never saved. Without it, the app answers no request, so no other program on the computer can use the **portal** through it. |
| **Device name**, **instance ID** | The label and ID that tell installations of the same owner apart. |
| **Portal session** | A browser's session with the portal, kept in the `factory_session` cookie. It starts before sign-in. Not a Copilot session or a GitHub grant. |
| **Access level** | Who may call a route of the server: anyone (`public`), a browser that has opened the portal (`session`) or the signed-in **owner** (`owner`). |
| **Page policy** | The portal's content security policy: what a page may load and who may embed it. |
| **Linked authorization** | Authorizing another repository or Copilot principal without changing the portal owner. Server code only; the portal has no control for it yet. |
| **Grant** | Delegated access for a purpose. The same GitHub App supports separate sign-in, repository and Copilot grants. |
| **Owner grant** | **Proposed:** one grant for sign-in, repositories and Copilot ([ADR 0022](docs/adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md)). |
| **Organization grant** | **Proposed:** delegated Entra access to an Azure DevOps organization. |
| **Needs renewal** | **Proposed:** the state of a grant that the platform refused to refresh. The owner sees one **Needs you** item for it. |
| **Vault** | The separate SQLite store for encrypted credentials and secrets. Its key lives outside the databases. |
| **Precondition** | Something an action needs, such as access to a repository. A reason code explains a failed check. |

## Repositories and work items

| Term | Meaning |
|---|---|
| **Platform** | A repository host. Managed setup connects GitHub.com. There is also Azure DevOps provider code. |
| **Connector** | Platform-specific integration. A shared read/write connector port is the design in [ADR 0015](docs/adr/0015-one-connector-per-platform-and-azure-devops-writes.md). |
| **Connector profile** | Public connector kind, allowed hostname and App/client registration metadata. It is not a principal or a grant. Server code only; the portal has no control for it yet. |
| **Grant binding** | The immutable registration and authenticated principal associated with a purpose-specific grant. |
| **Authorization binding** | A grant binding pinned to a repository connection generation and connector profile. Server code only; the portal has no control for it yet. |
| **Authority fingerprint** | **Proposed:** a digest of issuer, registration, principal and native repository ID. Each device recomputes it to check a shared snapshot ([ADR 0033](docs/adr/0033-enterprise-repository-connectors.md)). |
| **Native work-item reference** | **Proposed:** an Azure DevOps item identified by its organization and ID. It is not a GitHub issue number ([ADR 0015](docs/adr/0015-one-connector-per-platform-and-azure-devops-writes.md)). |
| **Bounded discovery** | **Proposed:** a read of work items that says whether its result is complete or partial. A missing item is not proof that it is gone. |
| **Connection** | The binding between an instance, a repository and authorized access. Its generation distinguishes reconnects. |
| **Classic Git** | A Git repository on the **factory** host. Its **artifact branch** holds the issue tracker and run history without a hosting service. |
| **Local pull request** | A numbered review record on the **Classic Git** tracker branch. Its source is a run branch or a branch chosen by the owner. |
| **Standalone pull request** | A pull request between branches of one repository, managed without a run. Closing it preserves the record and the source branch. |
| **Tracker adoption** | The **owner** accepts an existing **Classic Git** tracker as data for this installation. Adoption does not authorize a **mirrored run** to resume. |
| **Sync** | Refreshing local snapshots of repository data. An unavailable source, a source still syncing and an empty current result are different. |
| **Local GitHub copy** | The factory's disposable copy of a connected GitHub.com repository's default branch history and optional information branch. It is neither an owner's checkout nor a **run workspace**. |
| **Work item** | A unit of work on a platform, such as a GitHub issue. |
| **Draft** | Editable work-item content before publication. Generating text is not publishing. A draft pull request is a separate GitHub object. |
| **Brainstorm** | A private discussion between the **owner** and Copilot peers to shape one new **work item**. It is not a **run**. |
| **Brainstorm peer** | One numbered agent that proposes an approach and gives an independent **idea verdict**. |
| **Idea verdict** | A peer's agreement or concrete objection to the owner's direction, not approval of the eventual wording. |
| **Round recap** | The shared summary of the goal, changes and open questions, with each peer's proposal and verdict and the resulting **draft**. |
| **Message board** | The posts shared by the **owner** and peers in one **brainstorm**, separate from repository comments. |
| **Event horizon** | The visual part of the **message board** that links each shared post to its author. |
| **Consensus** | Every peer agrees on the idea in the same round under the latest **owner** guidance. Earlier brainstorms recorded agreement on a specific draft instead. Only the owner can approve the text for publication. |
| **Archived brainstorm** | A saved, inactive **brainstorm** that the owner can reopen. It is not an archived issue. |
| **Publish** | An explicit action to create a work item on the platform, including from a staged job result. |
| **Visual evidence** | Labeled before and after images showing a frontend change. A capture placeholder in a draft is not completion evidence. |
| **Artifact branch** | The owner-scoped orphan branch `software-factory-artifacts-<owner-alias>` in a connected repository. It shares that repository's visibility. |
| **Information branch** | `software-factory-information`, a repository-visible index of documentation and declarations at a particular source revision and processing version. It is separate from the **artifact branch**. |
| **Artifact store** | The factory operations for the branch manifest, attachments, metadata and jobs. The manifest reserves `workers` but the factory does not publish there. |
| **Branch drift** | A difference from the expected artifact-branch history that the factory cannot accept automatically. |
| **Ownership hold** | A pause on writes to an **artifact branch** while the factory cannot verify who owns a **run**. An unrelated change to the branch does not resolve the dispute. |
| **Owner-verified fast-forward** | Advancing to a descendant branch head after verifying its provenance, without rewriting history. |
| **Scheduled job** | A recurring or on-demand Copilot workflow attached to a repository. It is distinct from an issue run. |
| **Job contract** | The job's schedule, target branch, model, runtime and output policy. |
| **Slot claim** | A conditional Git write reserving one scheduled occurrence across installations. |

## Runs

| Term | Meaning |
|---|---|
| **Run** | One attempt to resolve a work item on one runtime. |
| **Planning source** | The default branch and commit observed before planning. For a **factory-managed** GitHub run it records the actual checkout; for a **GitHub-managed** run it does not establish where the cloud agent started. |
| **Plan** | The proposed approach, pieces, dependencies and acceptance checks. Both runtimes plan before implementation. |
| **Plan revision**, **plan commit** | A version of the plan presented for an owner decision, and the PR head that identifies it. |
| **Plan files** | `docs/plans/issue-<number>/plan.md` and `adr.md` in the target repository. These are run artifacts, not numbered architecture decisions of Software Factory. |
| **Piece** | One unit of an approved plan. Multiple pieces can share a branch and PR. |
| **Phase** | The kind of work being done, such as planning, implementing or reviewing. The run's state says whether it can proceed. |
| **Session** | A Copilot agent conversation for a specific role or purpose. A run can use many sessions. |
| **Pass**, **turn** | One instruction and the work performed in response. A local turn is supervised by the factory; a GitHub pass can start with an assignment or PR mention. |
| **Planner** | Proposes the plan without implementing it. |
| **Implementer** | Changes the repository for a piece or fixes findings. |
| **Reviewer** | Evaluates a change and reports a verdict. A review document is not a product-code change. |
| **Review round**, **fix pass** | A review of a change and, if needed, the work to address findings. |
| **Merger**, **resolver** | The model setting and the session role used to resolve conflicts. Neither authorizes the final merge. |
| **Conflict attempt** | One automatic or owner-guided pass at resolving conflicts on the run's PR. A retry is not a new run. |
| **Needs you** | The portal's pending decisions and actions, such as approving a plan, retrying a piece or confirming a merge. |
| **Waiting item** | One thing the **desktop app** counts and shows as waiting for the owner. It's a **run** that needs you, a **scheduled job** with drafts to publish, or a **brainstorm** that is ready, has an unconfirmed publication or stopped by itself. |
| **Run pulse** | The portal-wide summary of active **runs**, **Needs you** items and credit usage over the last seven days. Unlike **Activity** or a historical report, it does not list past events or completed runs. |
| **Stage totals** | A snapshot of **runs** in flight in the selected repositories, grouped by current stage. **Held** means the run has no current production stage. These are not cumulative milestones. |
| **Reviewed head** | The specific pull request revision the **owner** is inspecting. New commits make the previous review insufficient for a merge. |
| **Viewed this revision** | The **owner**'s local mark for a changed file at one base and **reviewed head**. It is not approval to merge. |
| **Blocker**, **resume state** | What prevents work from continuing and where it can return after the hold clears. |
| **Retry**, **recheck** | A retry repeats planning, a piece, review, conflicts or visual evidence. A recheck reads the current evidence and lets the run go on, which can start new agent work. |
| **Request ID**, **receipt** | The identifier for a command and the recorded outcome used to answer a repeat. |
| **Advance** | One internal step in which the engine observes and progresses a due run. |
| **Effect ledger** | The record of external writes by kind and subject. An uncertain outcome must be reconciled rather than blindly retried. |
| **Activity** | The run's recorded lifecycle and session events. The Activity tab can replay and stream these by sequence. Not the process telemetry log. |
| **Cost checkpoint** | A durable measurement of usage for a run stage or session. Missing measurements do not mean zero cost. |
| **Run checkpoint** | A published point in a **Classic Git** run that links its progress, decisions and reviews to the commits needed for recovery. |
| **Selected contribution** | The part of a **run**'s usage that matches all active Insights filters together. **Range** covers the reporting window; **Whole run** covers all recorded history for that run. |
| **Mirrored run** | A run hydrated from the artifact branch and owned elsewhere. It is not advanced locally. |
| **Run takeover**, **ownership epoch** | Explicitly claiming a mirrored run and incrementing the ownership counter so the previous instance can step down. |

## Runtimes

See the [runtime comparison](docs/architecture/runtime-capability-matrix.md) for availability,
permissions, limits and model selection.

| Term | Meaning |
|---|---|
| **Runtime** | Where and how agents do a run's work. The wire field is still `workMode`. No automatic fallback after start. |
| **GitHub-managed** | GitHub's Copilot cloud agent on GitHub-hosted compute, coordinated through GitHub APIs and PR mentions. |
| **Factory-managed** | Multi-phase local Copilot SDK sessions on the factory host. The factory manages the workspace, Git writes and PR. |
| **Team runs** | The setting that says which runtimes issue runs may use: all, factory-managed only or none. |
| **Runtime contract**, **runtime adapter** | The shared expectations for capabilities, availability, lifecycle and events, and the integration for one runtime. See [ADR 0037](docs/adr/0037-two-execution-runtimes.md). |
| **Capability**, **availability** | What an integration can do, and whether it can do so now for this repository and owner. |
| **Copilot SDK**, **Copilot runtime** | The library a host uses to manage Copilot sessions, and the process it drives. |
| **Local session** | An agent at work on the factory's own computer: the current turn of a **factory-managed** run, a factory-managed job or a **brainstorm** in progress. It stops when the server stops. Model calls still go to GitHub's Copilot service. |
| **Run workspace** | The checkout in `workspaces/<run-id>/` for a factory-managed run. Shell tools run on the host. |
| **Drafting session** | Tool-less session on the factory's computer for text generation. It isn't a **local session**. *Offline* in older designs means no agent repository access, not no network. |
| **Agent task** | GitHub's API resource for cloud agent work. Not a factory run. |
| **Copilot code review** | GitHub's native PR review service, distinct from a mention asking an agent to review a piece. |

## Customizations

| Term | Meaning |
|---|---|
| **Customization** | An agent, skill, plugin or MCP definition in the owner's library. Saving one does not add it to a run. |
| **Skill** | A `SKILL.md` instruction package, optionally with supporting files. |
| **Plugin** | A versioned bundle of agent configuration and resources, separate from the factory's bundled role packages. |
| **Bundled role package** | One of the four agent packages in [`agents/`](agents/) that a factory-managed turn uses. Not an owner's plugin. |
| **Built-in** | Content supplied by the release rather than edited by the owner. |
| **MCP server** | A Model Context Protocol tool provider. Its definition can include declared tools and secret references. |
| **Tool listing** | The tools a public HTTPS **MCP server** describes for owner review. Accepting a listing does not grant access to those tools. |

## Releases and updates

| Term | Meaning |
|---|---|
| **Release** | A version of the product, published as a GitHub release of this repository for a tag `vX.Y.Z`. It holds a package for each desktop system, the signatures, checksums and the **update file** ([ADR 0042](docs/adr/0042-releases-and-updates-from-github.md)). |
| **Release draft** | The release that the workflow makes and stops at. No installation can see it. The owner edits its notes, tries its packages and publishes it. |
| **Update file** | `latest.json` of the newest release. It lists the version and each system's signed package. The server reads it to tell the owner, and the **desktop app**'s updater reads it to install. It's untrusted: a package counts only if its signature matches the **updater key**. |
| **Update banner** | The notice in the **portal** that a newer **release** exists. **Later** puts it off until a newer version appears. Its action depends on the installation: **Download & install** on the desktop, a command on a web checkout, nothing in a container. |
| **Updater key** | The key pair that signs the desktop packages. The public key is built into every app. The private key and its password exist only as secrets of the `release` environment and in the owner's offline copy. Without the private key, installed apps can't update. |
| **`release` environment** | The GitHub environment that holds the **updater key** and waits for the owner's approval before a job may use it. |
| **Update proof** | A step of the release workflow, on each desktop system: an old build updates to the real package, and refuses a damaged one. It runs only there, never as a routine check. |

## Data, trust and documentation

| Term | Meaning |
|---|---|
| **Vertical slice** | One business capability organized end-to-end across shared contracts, server store/domain/routes and portal UI, rather than split across horizontal technical layers ([ADR 0032](docs/adr/0032-vertical-slice-architecture-across-shared-server-and-web.md)). |
| **Fence** (of a slice) | Its `fence.json`. It names the files that other slices may use, the slices it uses itself and the tables it owns. The [architecture checks](src/server/core/architecture-rules.test.ts) enforce it ([ADR 0032](docs/adr/0032-vertical-slice-architecture-across-shared-server-and-web.md)). |
| **Owner module** | The slice responsible for a table, as listed in its fence. Other slices use its narrow module operations. |
| **Own lines**, **complexity** (of a function) | All its lines, minus those of functions inside it that span several lines; and 1 plus each `if`, loop, `catch`, `case`, `?:`, `&&`, `||` and `??` outside the functions inside it. At most 60 and 15, checked by the [function check](src/server/core/function-rules.ts) ([ADR 0032](docs/adr/0032-vertical-slice-architecture-across-shared-server-and-web.md)). |
| **Schema file** | The definition of one slice's tables, indexes, triggers and views. New databases are created from these files ([database guide](docs/architecture/database.md)). |
| **Migration** | A forward-only SQL step that upgrades an existing database, registered by contiguous version in [migrations.ts](src/server/core/persistence/migrations.ts). |
| **Backup pair** | Consistent copies of the application and credential databases. Escrow the vault key separately. |
| **Pin** | An exact dependency version, revision or digest. |
| **Telemetry sink** | The shared destination for sanitized OpenTelemetry records from the browser and server. |
| **Trust boundary** | A point where data moves between differently trusted components. See the [threat model](docs/architecture/threat-model.md). |
| **Fence** (around input), **neutralizer** | Mark untrusted input as data for an agent; limit the effects of text written back to a platform. |
| **ADR** | A numbered [architecture decision record](docs/adr/README.md). Only the owner accepts one. |
| **Spec**, **implementation plan** | Not kept in the repository. A decision is an **ADR**, and a design the **owner** has not decided is a proposed one. A retired design is read in git history. |
| **Proof** | An explicit exercise of a capability, possibly against live services. It is not an ordinary offline test. |
| **Change notice** | **Proposed:** a factory-wide record that something changed. It carries only IDs, keys, codes and counts ([ADR 0020](docs/adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md)). |
| **Event hub** | **Proposed:** the in-memory fan-out that wakes every open stream after a change is saved. |
| **Poll cursor** | **Proposed:** the stored ETag and watermark of one connection and resource. |
| **Rate budget** | **Proposed:** the allowance of requests that polling shares per host and account. |
| **Stored data unreadable** | **Proposed:** a saved value that the server can't read as the type it expects. It stops only the work that needs it, and the row is never changed ([ADR 0040](docs/adr/0040-stored-json-is-checked-before-it-gets-a-type.md)). |

## Retired words

In prose use **runtime** instead of *work mode*, **owner** instead of *requester*,
**run** instead of *task* for issue work and **Copilot cloud agent** instead of
*Copilot coding agent*. Keep existing
identifiers and labels such as `workMode`, `requesterId` and **Team runs** when
describing the actual interface.
