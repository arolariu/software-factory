# Software Factory architecture

One owner uses a static SvelteKit portal to manage GitHub.com and Classic Git repositories and supervise Copilot work.
One Fastify process serves the portal and API, owns the local databases, and advances work
even when the browser is closed. It does not need a public webhook receiver, message broker
or separate database server.

This is a map of the **implementation**. The [decision records](../adr/README.md) explain
the intended architecture. A proposal, a diagram of a future interaction, or a type in a
shared schema does not by itself make a capability available.

[System context](diagrams/c1-system-context.md) · [Processes](diagrams/c2-containers.md) ·
[Runtime comparison](runtime-capability-matrix.md) · [Run engine](run-engine.md) · [Data model](data-model.md) ·
[Trust boundaries](threat-model.md) · [Diagram index](diagrams/README.md) · [Glossary](../../GLOSSARY.md)

## From the browser to the server

**Routes.** SvelteKit resolves [file-based routes](../../src/web/routes/) in the browser.
A [reroute hook](../../src/web/hooks.ts) maps short addresses such as `/setup` to their page
without redirecting, and [parameter matchers](../../src/web/params.ts) check run and
brainstorm IDs before a page loads. Any other address shows **Page not found**. The
[portal map](diagrams/x1-portal-sitemap.md) lists every address and explains Back, leave
guards and focus.

**Reads.** The [root layout](../../src/web/routes/+layout.svelte) keeps one
[AppShell](../../src/web/shell/AppShell.svelte) around the current page. Its
[loader](../../src/web/routes/+layout.ts) starts the build, owner, account and connection
reads in parallel. A page loader starts a slice read, or gives the view a typed operation to
call with its restored scope and filters. [Read bindings](../../src/web/shell/http/route-read.svelte.ts)
invalidate only the relevant `factory:` dependency and cancel superseded reads. Identical
in-flight reads of the account, connections, linked Copilot accounts and library lists
[share one download](../../src/web/shell/http/shared-get.ts) within a tab. Hover can preload
code, never data or commands.

**What the browser keeps.** The [shell](../../src/web/shell/context.ts) holds unsaved edits
and queue selections in memory. A [history entry](../../src/web/shell/routing/navigation.svelte.ts)
holds the scope and an opaque return key, never filters, file contents or drafts.
`sessionStorage` holds the chosen repository ID, Kit's scroll offsets and an opaque issue request ID
per connection generation until success or discard. It stores no draft content. `localStorage` holds
[display preferences](../../src/web/shell/ui/preferences.svelte.ts). Signing out or changing
owner clears all drafts. Losing access to a repository, or a new connection generation, clears
what belongs to that connection. An **unchecked** repository counts as lost access. A failed
account read clears nothing.

**Requests.** The [portal HTTP client](../../src/web/shell/http/client.ts) handles traced JSON
reads, and CSRF-protected writes for agents, skills, plugins and MCP servers. Other slices, such as
issues, runs, Jobs and Settings, have their own write helpers. A change and its CSRF read share one
trace and one cancellation signal.

The Skills editor, server and embedded plugin skills use one [text-only YAML reader](../../src/shared/slices/skills/frontmatter.ts).
Intact versions with incompatible headers remain [inspectable but cannot be duplicated](diagrams/m5-customization-versions.md).

On the server, [composition routes](../../src/server/core/composition/portal-routes.ts) and each
slice's `routes.ts` bind the request and response schemas in
[src/shared/slices](../../src/shared/slices/) to module operations. Authentication,
authorization and provider calls happen there. The browser never needs a GitHub token.

**Portal files.** [Vite and the static adapter](../../vite.config.ts) write `dist/web/index.html`
and `dist/web/assets/`. [Fastify](../../src/server/core/app.ts) revalidates HTML and
`assets/version.json`; only fingerprinted files under `assets/immutable/` are cached as immutable.
The [navigation fallback](../../src/server/core/http/navigation.ts) never captures `/api`,
`/auth`, `/assets` or `/healthz` errors. `/healthz` checks schema readiness and drain state, and
`/api/build` identifies the build and the version it runs, so an open tab can offer **Reload when ready** after an update.

**Update banner.** The [update banner](../../src/web/slices/updates/UpdateBanner.svelte) is a second notice
beside the build one, for a newer release ([ADR 0042](../adr/0042-releases-and-updates-from-github.md)).
It reads `GET /api/updates` when the shell loads, once more after 45 seconds if the server hasn't made
its first check yet, and then every hour. **Check for updates** in the command palette posts
`/api/updates/check`. **Later** saves the version in `factory.updateDismissed`, so the banner returns only
for a newer one. What its button does depends on the installation: in the desktop app **Download &
install** asks the server and follows the app's progress, on a web checkout **Show command** reveals
`bash scripts/update.sh vX.Y.Z`, and a container has only the link. The page knows only what the server
tells it, and never reads GitHub.

**Server build.** The [TypeScript build](../../tsconfig.build.json) starts from the server,
the desktop sidecar and the development CLIs. [Build artifacts](../../scripts/build-artifacts.mjs)
add the database schema and migrations, the bundled agent packages and build metadata.
The build also stages the parser runtime and [verified encoder](#offline-embedding). The desktop app
ships the compiled sidecar as [a bundle](../../scripts/bundle-desktop-server.mjs) of a few files.
Ship the server and portal output together.

**Startup and shutdown.** [Server startup](../../src/server/main.ts) locks the data directory,
backs up an older database before upgrading it, and checks the schema. If
[credential references remain or cleanup is pending](data-model.md#retired-credentials), it must also open
and verify the existing vault. Workers start after the listener binds. Shutdown drains requests
and workers before it closes the stores and releases the lock.

Page behavior is described where people look for it: the [portal surfaces](../../.impeccable/surfaces/portal.md)
for designers and the [operations guide](../operations.md) for the owner.

## How work moves

### Claim, connect and sync

The [management runtime](../../src/server/core/composition/management-runtime.ts) registers GitHub.com
with one device-flow GitHub App. The owner claims the instance with an operator code and
GitHub approval. Sign-in, repository access and Copilot linking have
[separate grants](diagrams/s1-sign-in-claim-and-grants.md). Signing in lasts 8 hours, and in the
desktop app [until sign-out](data-model.md#identity-and-connections). On the desktop, the
[supervisor](diagrams/d1-deployment.md) supplies the setup channel and the vault key.

To connect a GitHub.com repository, the owner enters its URL and approves a device code.
[Identity](../../src/server/slices/identity/github-hosts.ts) checks the URL, and
[grant bindings](../../src/server/slices/identity/grant-bindings.ts) pin each repository and Copilot
grant to its app registration and account. [Connecting](diagrams/s2-connect-a-repository-and-sync.md)
queues a read-only [Sync](../../src/server/slices/repositories/sync.ts). On a writable repository it
also starts a **write** in the background: it creates the owner's artifact branch.
If GitHub denies a token refresh, Identity notifies the portal for every connection
sharing the grant after the revocation commits. The portal retires their cached evidence.

Each portal tab shares four slots across Issues and Pull Requests snapshot reads.
One repository holds a slot through its page chain, including cursor recovery.
The server separately limits attachment image validation to two at a time per process.

Sync publishes a source's snapshot only after that source's whole fetch succeeds; issues and pull
requests succeed or fail separately. The queue admits one pending or running Sync per connection
generation, and an unavailable source can schedule its own recovery. Each source has its own
15-minute window, so fresh pull requests do not make an old issue list readable. **Check remaining repositories** [checks them one at a time](../../src/web/shell/routing/access.ts),
and only a returned result confirms access.

[Classic Git](../operations.md#classic-git) uses a
[host selection](../../src/server/slices/repo-connectors/local-git/selection.ts), not a URL. The desktop
picker or an operator command registers an exact repository root for ten minutes. The
[connector](../../src/server/slices/repo-connectors/local-git/connector.ts) then creates or adopts an
orphan tracker branch and binds the repository's UUID and filesystem identity to the connection
generation, without a repository grant. Sync can record a proven manual merge before it refreshes the
local issue and pull request lists.

For [standalone pull requests](../operations.md#standalone-pull-requests), the
[Pull Requests slice](../../src/server/slices/pull-requests/module.ts) reads live details
on demand. GitHub.com owns hosted records. The [Classic Git adapter](../../src/server/slices/repo-connectors/local-git/standalone.ts)
uses version 2 tracker records, not version 1 run checkpoints. Review reads committed
objects, never the checkout. The queue still uses snapshots. The tab keeps
opaque outstanding request IDs in `sessionStorage`, scoped by connection,
generation and PR number or source digest for GitHub, and by command digest for Classic
Git. It stores neither descriptions nor diffs.

Disconnecting asks for confirmation and rechecks the owner and connection first. The API takes a
connection ID, not a generation, so it cannot detect a reconnect that the portal has not seen yet.
Removing an MCP secret has the same limit: the request carries no revision.

Groundwork for enterprise hosts exists on the server, but no route or page uses it: a
[URL inspector](../../src/shared/slices/repo-connectors/url-parser.ts),
[profile schemas](../../src/shared/slices/repo-connectors/schemas.ts),
[profile storage](../../src/server/slices/repo-connectors/profiles-store.ts) and
[linked-device operations](../../src/server/slices/identity/linked-authorization.ts). See
[ADR 0033](../adr/0033-enterprise-repository-connectors.md) for what is still missing.

### Draft and publish

The [composer](../../src/web/slices/issues/components/IssueComposerPanel.svelte) can generate or
enhance an issue before the owner publishes it. For a whole draft or a brainstorm, the server
selects bounded excerpts from `docs/`, `adr/` and `adrs/` through
[GitHub REST](../../src/server/slices/repositories/documentation/github-documentation.ts) or from
the [committed local target](../../src/server/slices/repo-connectors/local-git/source.ts), and
fences them as untrusted input. No checkout is needed. The
[drafting session](../../src/server/slices/issues/drafting/drafter.ts) has no tools; it still calls
Copilot over the network.

The draft's text is not saved until the owner publishes it or starts a brainstorm. The
[draft store](../../src/web/slices/issues/composer-drafts.svelte.ts) keeps editable fields and
confirmed upload receipts in memory per connection. Uploading a screenshot writes to the artifact
branch **before** the issue exists. Pasted and dropped files wait in a
[local review](../../src/web/slices/issues/components/ScreenshotReview.svelte) first; files chosen with
**Attach screenshot** upload at once. The
[issue editor](../../src/web/slices/issues/IssueEditDialog.svelte) can apply a reviewed draft or a
single-field suggestion, but never saves on its own. [S4](diagrams/s4-draft-and-publish-a-work-item.md)
shows the sequence, including suggestion review, save conflicts and request-ID reuse.

The composer reuses the same request ID for an unchanged draft. Classic Git records the issue
on the artifact branch. GitHub receives an opaque HTML comment tied to an Issues receipt.
After a lost reply, resubmitting the same draft checks for a single issue by the expected author
with that marker; an incomplete search cannot confirm it. A recovered GitHub creation never
starts a run. Closing or reopening requires confirmation and the displayed revision. GitHub
checks the revision immediately before PATCH, not atomically with it.

Creating an issue and starting a run are separate operations. A failed start does not undo the issue,
and no start path publishes it again.

**Brainstorm with AI** is a separate, text-only path for new GitHub.com and Classic Git work items.
The [library](../../src/web/slices/issues/BrainstormingPage.svelte) is at `/issues/brainstorming`; a
[workspace](../../src/web/slices/issues/BrainstormPage.svelte) opens by ID below it. The
[routes](../../src/server/slices/issues/brainstorming/routes.ts) check the owner, grant and connection
generation before they return a name, count or discussion. The
[service](../../src/server/slices/issues/brainstorming/service.ts) runs each
[discussion](../../src/server/slices/issues/brainstorming/discussion.ts) in tool-free sessions and saves
[checkpoints](../../src/server/slices/issues/brainstorming/round-store.ts) as steps finish. After each
commit the browser gets a notice, then reads the private board; if that read fails, it polls from the
last applied sequence. Leaving detaches the view, not the server job. Only owner approval invokes the
[publisher](../../src/server/slices/issues/brainstorming/publisher.ts). See the
[owner guide](../operations.md#brainstorm-a-work-item) for steps and limits,
[M3](diagrams/m3-brainstorm-states.md) for states and recovery, and
[proposed ADR 0035](../adr/0035-work-item-brainstorms-use-a-private-message-board.md).

### Plan, implement, review and merge

The portal [reads the launch options](../../src/web/slices/runs/api.ts) before it starts an existing
issue. Issues [keeps an unconfirmed start](../../src/web/slices/issues/run-starts.svelte.ts) outside the
expanded row, so the owner can retry the exact request while access stays checked. A refusal or an expired
access check needs a fresh runtime choice. The
[runtime matrix](runtime-capability-matrix.md#admission-and-defaults) defines refusals and retries.

1. [Admission](../../src/server/slices/runs/capabilities.ts) rechecks the open issue, connection,
   permissions, Copilot account, selected runtime and Team runs policy. GitHub.com supports
   `github_managed` and `factory_managed`; Classic Git supports only `factory_managed`. The
   [run store](../../src/server/slices/runs/store/store.ts) records the selection and the run starts in
   `planning`. Identical overlapping [start requests](../../src/server/slices/runs/commands/start.ts)
   share one admission result.
2. Both runtimes use one draft pull request. The planner writes `plan.md` and `adr.md` under
   `docs/plans/issue-<number>/` in the **target repository**. The owner approves a revision, asks for
   changes or rejects it. [Validators](../../src/server/slices/runs/instructions/) check the plan and
   the review documents.
3. The [engine](../../src/server/slices/runs/engine/engine.ts) advances due runs through the
   [GitHub-managed](../../src/server/slices/runs/runtimes/github-managed/) or
   [factory-managed](../../src/server/slices/runs/runtimes/factory-managed/) phases. Both use the same
   [piece order and approved plan](../../src/server/slices/runs/piece-context.ts) and
   [review policy](../../src/server/slices/runs/review-policy.ts), one piece at a time on the same branch.
   Checks, visual evidence and conflicts can hold a run for the owner.
4. `ready_for_review` is a run state, not proof that the pull request can merge. The portal reads the
   [live status](../../src/web/slices/runs/reviewed-pull.svelte.ts) separately. The owner merges on the
   platform, or in the portal by confirming the reviewed head and method
   ([ADR 0026](../adr/0026-owner-initiated-in-portal-pull-request-merge.md)). The server checks the
   expected head again. A Classic Git [portal merge](../../src/server/slices/repo-connectors/local-git/merge.ts)
   also checks the reviewed base, the ownership epoch and that no worktree has the target or artifact branch
   checked out.

The [run states](diagrams/m1-run-states.md), [documents, commands and recovery](run-engine.md)
and each runtime's sequence ([S5](diagrams/s5-github-managed-run.md), [S6](diagrams/s6-factory-managed-run.md))
have their own pages. Owner decisions are rechecked before they are sent ([S10](diagrams/s10-needs-you.md)).

[Request receipts](../../src/server/slices/runs/store/defaults-queries.ts) deduplicate owner commands, and
[available actions](../../src/server/slices/runs/states.ts) depend on the run's state, blockers and ownership. The
[effect ledger](../../src/server/slices/runs/store/run-effects.ts) reserves a write before it is sent. A
restart moves an interrupted write to `uncertain`, and the engine looks for evidence instead of assuming
that it failed ([M6](diagrams/m6-effect-ledger-entry.md)). Stopping a run does not promise that a remote
agent stopped or that its pull request was closed ([S11](diagrams/s11-stop-and-recovery.md)).

### Observe and recover

The [shell](../../src/web/shell/shell-pulse.svelte.ts) reads `GET /api/run-pulse` when it opens and every
30 seconds while online, even in a background tab, if a repository is connected. The
[pulse](../../src/server/slices/runs/pulse.ts) returns checked bindings, unchecked repository IDs and
visible active runs, plus seven UTC days of credits. It feeds the badges and **While you were away**. It is not
the `GET /api/runs` report behind Overview, Runs and the work queues.

**Activity** reads `GET /api/runs/:id/activity` and follows `GET /api/runs/:id/activity/stream` with
server-sent events. The [client](../../src/web/slices/runs/activity-client.ts) resumes by sequence. This is a
normalized history on both runtimes, not a raw SDK transcript and not the [telemetry stream](../telemetry.md)
([S3](diagrams/s3-poll-event-log-live-update.md)). **Freeze view** pins the
[loaded window](../../src/web/slices/runs/activity-window.svelte.ts), and an export contains only its matching
events. There is no factory-wide `/api/events` route.

**Files** calls `GET /api/runs/:id/pull/file` with the reviewed head, an opaque snapshot of the base, and a
signed file identifier. The [pull reads](../../src/server/slices/runs/pull-reads.ts) recheck access and revision
around the [GitHub](../../src/server/slices/runs/github/github-port.ts) or
[local](../../src/server/slices/repo-connectors/local-git/source.ts) read. An unchanged revision returns
`NOT_FOUND` for a missing path; a changed one returns `SNAPSHOT_CHANGED`. A failed pull request or run read
withdraws the merge confirmation, and so does a file read that finds a changed revision. Any other failed
file read only offers **Retry**. See the
[evidence boundary](threat-model.md#boundaries).

The server evicts the least recently used entries from three pull caches
(64 each), repository verification (256), documentation (32) and activity
session counters (512 by default). Hits do not extend the 15-second live
pull or 15-minute verification deadline. Documentation still checks the
revision and activity finalization removes the run's session counters.

**Checks and cost.** [Check counts](../../src/server/slices/runs/checks.ts) count only successes as passed;
skipped and neutral checks stay in the total and do not block. Piece counts saved by older builds can
include both as passes. [Cost checkpoints](../../src/server/slices/runs/costs.ts)
preserve measured usage, and a [startup pass](../../src/server/slices/runs/hydrate-costs.ts) can fill gaps without
delaying readiness. [Insights](../../src/server/slices/insights/reads.ts) turns this history into summaries and
paged drill-downs. Its [attribution](../../src/server/slices/insights/attribution.ts) applies time, provider,
model and stage to the same usage, so a drill-down returns the selected, range and whole-run credits separately.
Missing usage is never zero.

### Share state across the owner's installations

Each installation keeps its own SQLite files. They share an
[artifact branch](data-model.md#artifact-branch) in Git, never a data directory.
[Metadata sync](../../src/server/slices/artifacts/metadata-sync/service.ts) coalesces writes, checks remote
changes and hydrates run snapshots ([S13](diagrams/s13-artifact-sync.md)). A mirrored run is read-only.
**Take over on this device** verifies ownership and advances the ownership epoch with a conditional write
([S14](diagrams/s14-run-takeover.md)). The [command](../../src/server/slices/runs/commands/merge-and-takeover.ts) logs
`RUN_TAKEOVER_REFUSED` with the run and what changed when the run it reads before publishing is no longer what the
owner previewed. It then refreshes the mirror and answers `RUN_STATE_CHANGED`, or the error of the refresh, such as
`LOCAL_GIT_DRIFT`. It also answers `RUN_STATE_CHANGED`, without that log, when the run changes between that read and the
conditional write, or when an unfinished earlier takeover by this device rules this one out. Other errors of GitHub or
Classic Git reach the caller unchanged and are not logged as a refusal.
The previous installation checks ownership before further writes. On
GitHub, an unavailable branch or provider does not hold those writes; recorded drift or an unverified change does.
A disputed run puts an [ownership hold](diagrams/s13-artifact-sync.md) on branch writes that neither a restart nor
an unrelated signed commit releases.

Settings links to Jobs for [drift review](diagrams/s13-artifact-sync.md).
Line comparisons stop above 2,000 lines per side or 256 grouped edits.
An unavailable or incomplete comparison requires review of the exact revisions
on GitHub before the portal enables acknowledgement.

Classic Git keeps full issues and discussion in Git. Its
[checkpoints](../../src/server/slices/runs/local-checkpoint.ts) reference immutable plan, decision and verdict
records, and [recovery](../../src/server/slices/runs/local-recovery.ts) verifies commits and prior writes before the
owner claims or retires an attempt. A refusal answers `TAKEOVER_UNAVAILABLE` and logs `RUN_RECOVERY_REFUSED` with the
run and the first check that failed. Separate copies cannot coordinate writers, so stop the earlier installation first.

### Schedule a job

The [calendar](../../src/shared/slices/jobs/cron.ts) uses Croner without a timer for both previews
and due UTC minutes. The editor and header share one 366-day preview in the job's IANA timezone.
The calendar applies to existing jobs too. [Coordinate the upgrade](../operations.md#upgrade-job-calendars)
across every installation using that artifact branch.

[Jobs](../../src/server/slices/jobs/) are recurring or manual Copilot work, not issue runs. The scheduler checks the
job's runtime and output policy, then claims each slot on the artifact branch, so several installations do not all run
the same occurrence ([S15](diagrams/s15-job-claims.md)). If the definition changes before the claim lands, the slot
stays unclaimed and the new schedule applies from the next tick. A nonempty `skills` or `mcpServers` selection is
invalid; it never moves the job to another runtime.

- A **factory-managed** job saves a report or issue drafts on that branch. **Publish to GitHub** is a separate owner
  action for each draft.
- A **[GitHub-managed](../../src/server/slices/jobs/runtimes/github-managed.ts)** job opens a tracking issue with the
  instructions and assigns it to Copilot, which opens a draft pull request. It does not wait for **Publish to GitHub**.

Creating a job writes its definition to Git and activates the schedule. If the reply is lost, the schedule may
already be active, so the portal keeps the request and **Sync** checks it
([owner steps](../operations.md#recover-an-unconfirmed-job), [protocol](data-model.md#sync-and-ownership)).
**Run now** starts the latest saved definition, never unsaved edits, and keeps its request ID until the outcome is
known ([manual runs](diagrams/s15-job-claims.md#manual-runs)). The editor explains unsupported combinations, and the
job header shows the last skipped slot.

## Building blocks

Code across `src/shared/`, `src/server/` and `src/web/` is organized into vertical slices
around a thin acyclic kernel ([ADR 0032](../adr/0032-vertical-slice-architecture-across-shared-server-and-web.md),
enforced by [architecture-rules.ts](../../src/server/core/architecture-rules.ts)).
Each slice's `fence.json` lists the files that others may use, the slices it uses itself and the
tables it owns. Each type has one definition and one home, enforced by
[type-rules.ts](../../src/server/core/type-rules.ts); see
[where types live](../../CONTRIBUTING.md#where-types-live).
Each function has at most 60 own lines and a complexity of at most 15, enforced by
[function-rules.ts](../../src/server/core/function-rules.ts); see
[keep functions small](../../CONTRIBUTING.md#keep-functions-small).

| Code | Responsibility |
|---|---|
| [web/routes](../../src/web/routes/), [web/shell](../../src/web/shell/) and [web/slices](../../src/web/slices/) | SvelteKit page composition and loaders, shared navigation and session state, and feature views and actions respectively ([ADR 0036](../adr/0036-serve-a-static-sveltekit-portal-from-fastify.md)) |
| [server/core/composition](../../src/server/core/composition/) | Managed runtime, portal slice wiring, HTTP route registration, background worker lifecycle, the desktop entry point and [what the desktop app is told](#desktop-messages) |
| [server/core/http](../../src/server/core/http/) | Every route names its [access level](../../src/server/core/http/access.ts) (`public`, `session` or `owner`), or the server doesn't start. It checks the level before it reads the body, and again before a change. One [route builder](../../src/server/core/http/route-builder.ts) validates the input and the reply. The server answers only for its own [host name](../../src/server/core/http/host.ts), and a [page policy](../../src/server/core/http/security-headers.ts) limits what the portal may load |
| [settings](../../src/server/slices/settings/) | Setup, owner binding, instance settings, device authorization and instance identity |
| [identity](../../src/server/slices/identity/) | Sessions, grants, credential vault and Copilot catalog |
| [repo-connectors](../../src/server/slices/repo-connectors/) | Hosted profile metadata, Classic Git host selection, local bindings, tracker and conditional Git writes |
| [repositories](../../src/server/slices/repositories/), [issues](../../src/server/slices/issues/), [pull-requests](../../src/server/slices/pull-requests/) and [artifacts](../../src/server/slices/artifacts/) | Provider reads, Sync, issue drafting, editing and brainstorming, documentation selection, attachments and artifact-branch metadata sync |
| [runs](../../src/server/slices/runs/) and [insights](../../src/server/slices/insights/) | Engine, [runtime phases](../../src/server/slices/runs/runtimes/), unified activity, costs, Insights projections, prompt construction and document validation |
| [jobs](../../src/server/slices/jobs/) | Job definitions, scheduler, slot claims and the two job runtimes |
| [agents](../../src/server/slices/agents/), [skills](../../src/server/slices/skills/), [plugins](../../src/server/slices/plugins/) and [mcp-servers](../../src/server/slices/mcp-servers/) | Versioned libraries and guarded tool listing, not execution permissions |
| [updates](../../src/server/slices/updates/) | The check for a newer release: reads `latest.json` about once a day, keeps the answer in memory and tells the owner whether to update and how. It has no table. The portal's [banner](../../src/web/slices/updates/) and [contract](../../src/shared/slices/updates/) belong to it. [Releases and updates](../operations.md#updates-and-releases) describes the [workflow](../../.github/workflows/release.yml) and the scripts that make a release ([ADR 0042](../adr/0042-releases-and-updates-from-github.md)) |
| [server/core/persistence](../../src/server/core/persistence/) | Database schema, migrations, upkeep and instance lock ([database guide](database.md)) |
| [server/core/telemetry](../../src/server/core/telemetry/) and [web/shell/telemetry](../../src/web/shell/telemetry/) | OpenTelemetry, sanitization, NDJSON output and optional OTLP export |

[Server bootstrap](../../src/server/core/bootstrap.ts) checks `OTEL_SDK_DISABLED`
before loading the Node SDK, exporters and HTTP instrumentations. When enabled,
registration still finishes before Fastify loads ([T2](diagrams/t2-telemetry-flow.md)).
The [client entry hook](../../src/web/hooks.client.ts) initializes browser telemetry
before the first layout and route reads. Navigation events use route templates, not raw URLs.

### Repository information

The [Repositories page](../../src/web/slices/repositories/RepositoriesPage.svelte)
opens [Information settings](../../src/web/slices/repository-information/InformationSettings.svelte)
for one verified connection or the factory. The editor keeps unsaved changes
in memory. Internal picker and tab changes guard them separately from a route
leave. The portal reads the catalog and local inventory for estimates, not a
download plan. It rechecks the binding and saved revisions before discovery
and after confirmation. The server remains authoritative about the scope
and files at dispatch. See the [owner flow](../operations.md#choose-information-settings)
and [pack management](../operations.md#manage-pack-storage).

Owner-only `GET /api/repository-information/defaults` and
`GET /api/connections/:id/repository-information/configuration` expose the
[versioned settings](../../src/shared/slices/repository-information/configuration.ts)
and release bounds. Preview a factory replacement with `POST /api/repository-information/defaults/preview`.
It checks every effective policy and lists affected connection IDs and rebuilds.
Defaults and pack reviews use stored repository identities, including those awaiting
reauthorization, so narrowing still retires their disabled folder approvals.
Reading or saving an override requires current access to that connection only.
`PUT` requires the preview digest and expected revision; the connection `PUT` instead
replaces a sparse override with the binding token and both expected revisions. Both
require CSRF and a request ID. Reload after a conflict. Repeating the same confirmed
request returns current settings without applying it again.

Automatic detection counts eligible files by format before applying the optional
format filter. Only enabled groups get review positions. Settings never lower the
source, passage, tokenizer or safety limits. A direct channel is mandatory, its
weight must be positive exactly when enabled, and corroboration cannot exceed the
threshold. The existing retrieval and ranking validators enforce the release bounds
and model floors. Only Granite 97M Multilingual R2 passed the end-to-end gate;
the three other recipes remain visible as held, not owner-selectable alternatives.
Changes retire affected reviews and staged work. See the separate
[processing and query revisions](data-model.md#repository-information-branch).

Owner-only `GET /api/repository-information/packs` checks the local store. It
reports actual bytes, limits, missing, partial, invalid or installed packs,
busy assets and affected connection IDs. Shared files count once in the store
total. `POST` to `/plan` under that path reviews one release pack for download
or removal, including shared assets and affected repositories. A held recipe
can be removed, not downloaded. The review expires after five minutes, belongs
to one session and is superseded by its next inspection. `POST /operations`
under the same path requires the review digest, CSRF and a new request ID.
It waits for completion. While active, poll `GET /operations/:id` or cancel
a download with `POST /operations/:id/cancel`. A failed or interrupted command
requires a new review and ID; recheck local storage first. Removal never evicts
a live lease or races a writer. It checks the session, expiry, settings and store
revision before each deletion. Interruption can leave a partially installed pack.
Neither action grants source consent, changes
the selected recipe or writes a Git ref.

The [repository information slice](../../src/server/slices/repository-information/module.ts)
owns [manual publication](../operations.md#index-a-repository), status and recovery.
Its owner-only discovery route groups eligible committed entries by exact
directory and format in UTF-8 byte order. Each page and command checks the
connection and both revisions. The server keeps at most eight reviews and
100,000 eligible entries in memory for up to five minutes. Each review has
its own fingerprint, expiry and paging progress. A separate digest binds
the owner, connection and generation, repository, source ref and commit,
information head, policy, ignore files and ordered inventory. Commands
identify groups by sorted, unique positions already shown in that review.
No paths or wildcard approvals come from the browser. The review also pins
the local [scope revision](data-model.md#repository-information). Confirmation
records the exact choices with the receipt before staging. Only those groups
start checked on a later review of the same binding, ref and policy.

`POST /api/connections/:id/repository-information/plan` takes the discovery
fingerprint, action and selected positions. It checks model and language files locally. Each
review keeps one current pack plan, bound to the session, selection, action and encoder recipe.
Starting another inspection of that review supersedes an earlier confirmation
even while it checks local files. An observed change in access, repository
identity, author or either revision retires affected reviews immediately,
even if a later read times out. GitHub's repository response can confirm a
change in push permission or default branch before the identity or commit
lookup finishes. An unreported permission blocks writes but does not prove
revocation. A timeout alone does not retire a review.
Restoring the earlier value does not restore consent.
The browser sends the plan's `digest` as `planDigest` on the operation, never
a file, URL or version. A missing digest cannot authorize a transfer. Changed
requirements need a new decision. The server rechecks authority and both tips
before each request, including a model redirect, and after installation. A verified file can
serve another repository, but its download approval cannot.

The [build](../../scripts/build-artifacts.mjs) copies just the generic parser
JavaScript, WASM, package metadata and license to `dist/node_modules`. The
grammar package is a development input only. The production npm install omits
it, and the web updater prunes build dependencies before swapping directories.
Desktop packaging copies the same isolated runtime. The
[runtime check](../../scripts/verify-parser-runtime.mjs) rejects extra grammars;
`--fixture` exercises real structural captures using pinned inputs from the
development tree, not from the shipped runtime.

The slice extracts selected Markdown and declarations and enriches that
evidence with local vectors in a single version 5 snapshot. It checks the
resulting shards and verifies both revisions before publication.
Each GitHub observation checks the repository ID and push permission and
uses the exact, untrimmed default branch from that same response. The Git ref
endpoint confirms the ref name and commit object ID without returning commit patches.
Selection precedes blob batching, record reuse and link resolution. During
extraction, the server yields between files after 16 ms of work so progress
and cancellation requests can run even when all reads resolve from memory.
One remark parse supplies headings, links and positions for masking Markdown
destinations, reference definitions, HTML and autolinks before extracting
terms, measuring model tokens or encoding passages. Only plain image labels
that match the original bytes enter passages. Literal comparisons such as
`x < y` also count toward heading anchors. The parser rejects HTML and
autolinks before flattening image labels for headings.
YAML and TOML front matter are not evidence. Adding eligible paths can require
re-reading unchanged documents and modules: omitted links have no stored target.
The factory recomputes the profile and graph from approved facts on every build.
When a prior build skipped files, a moved tip can require listing the old
pinned tree and applying its committed ignore rules to the same selection.
If an omitted input changed, a previously missing link may now resolve.
Otherwise the factory reuses those omissions, including the malformed count,
without re-reading their contents. When selected links were pruned, versions
4 and 5 keep only their counts in approved inventory order, not omitted
paths or target hashes. Reuse charges these counts alongside retained links
against the same extraction limits as a fresh build. Changed sources replace
their counts. Record reuse requires matching processing versions, pack identities and encoder recipe.
Adoption checks the manifest’s selection digest against the confirmed groups
before reading source content. At an older source commit, the factory applies
the same group digests to that tree’s eligible files, not the current page
positions. It requires the same paths, blobs and sizes in both directions,
including files that yielded no shard. Only then does it rebuild from the
original source and compare processing versions, counts and shard digests.
This verification needs no Git write access. For version 4 the verifier
reproduces the original image-label handling and byte-only splits without
loading an encoder. Only a subsequent approved refresh writes version 5.
After a definite refusal,
a fresh review can reuse staging only for the same inventory, scope revision,
selection and author. Losing access, even during status inspection or discovery,
discards the refused stage. A new scope immediately makes the previous snapshot
ineligible for reuse, even if publication fails.
Neither the issue composer nor its drafting sessions depend on this index.

#### Candidate discovery and resolution

The server-only [reader](../../src/server/slices/repository-information/reader.ts)
offers `candidates`, `search` and `resolve`, not a raw corpus or HTTP endpoint.
None publishes or refreshes an index. They check the
owner, connection generation, repository, live source and information refs,
private approval revision, publication receipt, pending work and processing
versions. They recheck before returning, including after inference or a blob
read. Confirmed drift, loss of read access or narrower approval retires the
affected snapshot, including queued loads, active readers and query handles.
Readers, status polls and indexing commands retire the snapshot as soon as
they confirm a change, even if the next check stalls or fails. A changed
GitHub default branch retires it before the principal and ref probes.
A malformed shard found during status inspection also retires warm evidence.
A transient Git failure, timeout or caller cancellation alone does not invalidate other reads.
Restoring the same binding does not revive old queries. Losing write access
alone does not revoke trusted reads.
Classic Git uses the approved root and committed target, never working files.

Up to four verified snapshots share an 80 MiB in-memory budget for retained
records, decoded vectors, SQLite pages, graph, query permissions and exclusion
masks. At most 16 concurrent readers share the cache. Each mask reserves one
byte per record, with copies sharing a slot. This is an accounting limit,
not process RSS. Cold loads check the published tree;
adopted snapshots also require a local rebuild and comparison. One hydration
runs at a time with up to eight waiting readers. Warm discovery still verifies
access and both tips but reads no source blobs.

The [retriever](../../src/server/slices/repository-information/retrieval.ts)
keeps independent ranks and scores for exact declaration names, lexical
FTS5/BM25 matches, multilingual vector similarity and verified links. The
server can pass a `RetrievalPolicy` to `candidates`. It is copied and
validated before the first read. The default enables all four channels.
At least one direct channel must be enabled. The per-channel limit is 1–64
observations (default 64, at most 256 total), not a final result count.
Only eligible direct hits seed one hop, with 1–8 distinct seeds and 1–8
targets per seed (both default 8). Only an explicit link between verified
records qualifies. The entire link must fit in the origin passage; a file
link never identifies a declaration. Until an approved graph 6 refresh,
graph 5 can prove a Markdown link's definition only in a whole-file passage.

Changing the policy reuses the same verified corpus. Disabling semantic
search skips query inference and opens no model on a warm read. A cold
adopted version 5 snapshot still requires an exact local rebuild, including
its vectors. Indexing, verification and search share one bounded encoder
runtime. A failed channel fails the query rather than returning partial
observations. If the query encoder is unavailable, the reader still checks
the live binding. A full encoder queue alone does not retire the snapshot,
other readers or existing grants. This includes grants issued while a cold
read of an adopted snapshot rechecks the binding after an encoder failure.

Query exclusions remove evidence IDs, entire source IDs and equivalent
copies before channel limits and traversal. Approved corpus statistics stay
fixed. Markdown copies share a grouping key derived from the verified
[section digest](data-model.md#repository-information). Trailing whitespace,
file names and encoding batches do not separate copies. Different word order,
headings or internal line endings do. Direct observations keep their own
evidence IDs and scores. A group supplies at most one graph seed, and a seed
with no eligible targets does not count against the limit. Equal sanitized
signatures alone do not group distinct overloads.

`candidates` returns the independent observations without a final order.
`search` runs discovery once, with one query encoding for a nonblank query
on a nonempty index. It [ranks](../../src/server/slices/repository-information/ranking.ts)
under the same read lease and rechecks access, scope and both tips before
release, even for an empty result or a model or ranking failure. An empty
index (`EMPTY`), no candidates (`NO_MATCH`, including a blank query or all
records excluded) and candidates with no admitted hits (`BELOW_THRESHOLD`)
are not read failures. None of these results or a failure grants resolution.

`search` accepts the same optional `RetrievalPolicy` as `candidates`, followed
by an optional `RankingPolicy`. The reader copies and checks explicit settings
before the first read. With no explicit retrieval policy it checks ranking weights
against the verified connection's saved channels before retrieval. It matches the
ranking model to the verified encoder recipe. An explicit retrieval policy alone
uses that recipe's default ranking for those channels; omitting both uses saved settings.
Production accepts only complete release catalog descriptors. A supplied
pack must agree with the descriptor and catalog ID, including at the final
recheck. Test and offline evaluation encoders bind separate profiles to
their full descriptors in server code; query settings cannot register one
or override a release binding. An unknown or mismatched recipe fails the
search. Neither policy changes the index or authorizes additional reads.

Query policy 4 [admits](../../src/server/slices/repository-information/admission.ts)
**direct** support only for a literal declaration lookup. A related name,
strong semantic similarity or sufficient lexical evidence can supply
**related** context, not proof of behavior. A link alone never qualifies.
Original name matches take priority over expansions. Each enabled direct
channel contributes `weight / (constant + best rank)` once per evidence ID.
Fusion compares the exact sums of these fractions. Lexical admission uses
the indexer's original ICU words, not generated aliases. A quoted folded
name or qualified suffix can supply related evidence only.
Weights range from 0.01 to 100 (default 1); disabled channels require 0.
The integer constant ranges from 1 to 1,000 (default 60). Best verified
link rank and stable ID break ties. The reader skips duplicate keys and
same-file overlapping spans after admission. The ranking limit is 1–20
(default 8); a query may request fewer. `rejected` counts failed admissions,
not suppressed copies, overlaps or hits beyond the limit.

The two similarity floors are for semantic evidence alone and for
corroboration of specific original lexical matches, respectively:
Granite 97M 0.79/0.74, Granite 311M 0.84/0.79, Bekko A8M 0.38/0.25 and
Bekko A25M 0.39/0.27. Settings may raise either floor up to 1, with the
corroboration floor no higher than the standalone one. Both channels must
rank a corroborated match in the top two by default (configurable from
1 to 8). A strong full lexical match can qualify without semantic retrieval.
There is no minimum number of results.

With related hits alone, `PARTIAL_EVIDENCE` warns that the results may not
answer the question. Gaps mark offsets of simple quoted names missing from
the returned declaration signatures, not from the repository. A passage
suppresses this check because discovery has no passage text. An empty gap
list does not imply completeness. Channel limits, tokenization, similarity thresholds
and ambiguous names can all cause misses or irrelevant matches. Issue
drafting still uses the separate [documentation reader](#draft-and-publish).

A query handle identifies only its returned candidates or, for `search`,
the selected hits and their admitted origins. A search never grants its
rejected or truncated candidates. Only the latest eight grants per snapshot
are valid, for at most five minutes. Resolution must repeat the original exclusions and may add more
(256 IDs total). The server verifies required ID digests, then reconstructs
the union of blocked copies from that same immutable snapshot. A graph-only
hit needs at least one still-permitted original seed; an independent direct
observation survives loss of a link. Resolution reads one pinned blob through
the authorized source reader and checks eligibility and object identity.
It rechecks the digest of a selected Markdown span and returns its exact
UTF-8 byte range. For a declaration it returns just the sanitized signature.
Neither the handle nor an evidence ID grants access by itself.

The offline ranking evaluation (`evals/README.md`, Ranking v1) separates
discovery, pre-admission order and exact resolved evidence. It compares
each model against frozen original readers, independently of fixed
candidate replays. Historical regressions are not calibration inputs.

#### Offline embedding

The [local encoder](../../src/server/slices/repository-information/embeddings.ts)
supplies the passage token budget and encodes masked Markdown spans and
sanitized declaration signatures. No code bodies or graph facts go into
the encoder. Changing one file invalidates its entire batch, not the vectors
for other unchanged files in the same approved selection. Version 5 adoption
recomputes all vectors from approved source and requires identical bytes.
Version 5 uses graph 6 to keep Markdown reference definitions within the
link's own passage. Graph 5 is reproduced exactly for adoption, but is not
reused when rebuilding graph facts. A verified graph 6 refresh at the same pin and
scope rechecks access and both revisions without opening the encoder or
writing to Git. No search or ranking API is exposed to the portal.

One lazy CPU session takes a single query or up to 64 passages from one
file. Both use unprefixed text and at most 512 tokens including special tokens.
The server selects a [release recipe](../../src/server/slices/repository-information/model-catalog.ts)
for the connection, never from the information branch. A lease holds that recipe
and its verified files until work drains. After acquiring the lease, indexing
and verification recheck the folder review before reading source contents.
A change of recipe disposes the old worker before loading the next. A locally trusted
head on a known older recipe can be rebuilt only by explicit re-indexing;
an untrusted version 5 must match the selected recipe for verification.
The server uses one tokenizer for synchronous counting and for padding inputs.
Markdown splits prefer word boundaries and recheck the actual token count.
Version 5 chooses splits without trailing section whitespace so copies keep
the same passage digests. The final citation retains original whitespace up
to the 4,096-byte UTF-8 boundary. The encoder receives that whitespace only
if it fits the token budget.
An oversized signature fails with its measured token count and limit, never a
truncated signature. A dedicated
[inference worker](../../src/server/slices/repository-information/inference-worker.ts)
runs the blocking native calls so HTTP requests and deadlines can run meanwhile.
The server sends one batch of at most 16 at a time because dynamic quantization
depends on batch neighbors. Up to eight opens can wait for the encoder and up
to eight inference calls can wait on a lease. Cancellation or the staging
deadline frees a waiting slot immediately, without starting the cancelled work.
An active batch finishes, but the server discards its result and sends no
further batches for that call. Closing drains the queue before disposing of
the encoder. If the worker exits, the next open starts a fresh session.

The encoder returns 384 finite, L2-normalized float32 values. The Granite
97M default uses the first token. Granite 311M uses the first 384 of that
token's 768 coordinates before normalization. Bekko A8M and A25M use the
mean of unmasked tokens. The full recipe and file pins identify the vector
space, not just its dimensions. See `evals/README.md` in the source tree
for the independent nine-direction comparison with the English control.

Builds ship the generic tokenizer and CPU runtime, not weights or vocabulary.
The [store](../../src/server/slices/repository-information/packs.ts) verifies
each file on installation and every open. The graph bytes are transferred
directly to the worker, not reopened by path.
The container and desktop [keep only the host's CPU runtime](../../scripts/prune-inference.mjs)
and omit the browser distribution and Windows DirectML, DXCompiler and DXIL
libraries. Before signing or compression, the installed ONNX Runtime binaries
total 46,218,000 bytes for Linux x64, 29,053,080 for Windows x64 and 89,446,696
for macOS ARM64. The [native pins](../../src/server/slices/repository-information/native-runtime.ts)
cover the binding and companion libraries, not just the JavaScript version.
Packaging and cold opens verify the files; the encoder worker also checks
which libraries the operating system loaded. The desktop bundle places the
adapter and worker beside the sidecar. [Build checks](../../scripts/smoke-embedding.mjs)
run local inference on a weight-free graph separately from server startup.

**Why IBM Granite Embedding 97M Multilingual R2?** In the original evaluation on two frozen synthetic
sets of 81 queries each, nine for every English, French and Chinese query/target
pair, the first-party quint8 graph recovered all targets in the first eight
places. The English BGE-small control recovered 41 of 81 in each set. We ranked
21 sections and 13 sanitized declarations by cosine, using one input per call.
Classic Git and scripted GitHub gave identical ranks; repeats are not extra samples.

| Set | Granite first / top three / top eight | Granite MRR@8 | English control MRR@8 |
|---|---|---|---|
| Replay | 74 / 80 / 81 | .9510 | .2887 |
| Fresh | 72 / 81 / 81 | .9403 | .2848 |

On the fresh set, cross-language MRR rose from .1621 to .9383 and adding
declarations reduced section MRR by .0093. The five files total 123,564,497
bytes. Windows x64 measurements including repeats peaked at 557,816 KiB RSS
and 2,467 ms for a cold process to verify and load. These are not portability,
mixed-batch or arbitrary repository quality guarantees. The
[permanent controls](../../src/server/slices/repository-information/evaluation.test-helper.ts)
cover all six cross-language directions without shared query terms.

#### Structural index capabilities

The [release catalog](../../src/server/slices/repository-information/catalog.ts)
maps a suffix to a stable format ID and a Markdown or Tree-sitter adapter.
Before reading selected blobs, the [adapter](../../src/server/slices/repository-information/declarations.ts)
leases each required grammar and capture document from the verified pack
store. It checks the grammar ABI and turns closed JSON mappings into fixed
queries. Extraction runs offline, without builds, project plugins, repository
code execution or inferred calls. Markdown syntax needs no grammar pack.
Records identify declarations by their original identifier byte span, not a body.
File-scoped names use validated identifier components, not intervening text.
If a scope is unrecognized, its declarations cannot become unqualified targets.
Grouped parameters keep each name with its shared, screened annotation.
Parameter annotations are kept only when every named node belongs to the
grammar's supported type syntax. A literal, expression, comment or unknown
node drops the annotation from both the signature and its lexical terms.
The table gives representative supported forms, not exhaustive language coverage.

| Format | Records | Outgoing references beyond containment or definition |
|---|---|---|
| Markdown | GFM headings, duplicate GitHub slugs, preamble and section passages | Inline links and uses of reference definitions to exact relative files and fragments |
| TypeScript, TSX | Named classes, interfaces, methods, function signatures, type aliases and variables | Exact relative imports and re-exports |
| JavaScript | Named classes, methods, functions and variables | Same static relative paths as TypeScript |
| C# | Namespaces, classes, structs, records, interfaces, methods, constructors and properties | None |
| Python | Classes and functions, including methods | None |
| Go | Named types, functions and methods with simple receivers | None |
| Rust | Named types, modules, traits, functions and methods in simple `impl` blocks | None |
| Java | Classes, records, interfaces, constructors and methods | None |

The [graph](../../src/server/slices/repository-information/graph.ts) keeps one edge per
explicit relationship. Each Markdown passage has its own containment edge, so
links from continuations remain reachable. A section slug points only to its first
passage. A file link or import points to that file alone, never all
its declarations. A Markdown fragment may identify a section slug or one exact,
case-sensitive qualified declaration title in the named file. Duplicate declarations
stay ambiguous. Missing or ambiguous fragments have no target. Omitted files
have no links or inbound counts.

Version 4 stores exact [processing identities and section digests](data-model.md#repository-information).
Versions 1–3 are recognized only for an explicit rebuild of a locally
verified parent. They cannot supply evidence, trigger a download or authorize
an adoption. See [ADR 0046](../adr/0046-verify-release-pinned-index-packs.md).

## Deployment

| Entry point | Process and storage |
|---|---|
| `npm start` | Compiled Node server on loopback. Development only. Defaults to `data/` beside `dist/`. |
| [Containerfile](../../Containerfile) | Non-root Linux image behind HTTPS ingress. Private `/data` mount, HTTP port 3000 by default. |
| [Desktop](../../src-tauri/) | Tauri shell and native proxy. The window opens at once, on a start screen that comes with the app. The supervisor starts a Node sidecar on an ephemeral loopback port and supplies the channel token and native vault key. Before an upgrade of the data, the sidecar says so, and the supervisor waits until it's done. Once the sidecar is ready, the window goes to the portal, and the sidecar [tells the app](#desktop-messages) what's waiting for the owner. If the sidecar stops, the supervisor starts another. If the process that shows the page ends, the window loads the page again. When the owner agrees, the app [installs an update](#desktop-messages) from the release, after checking its signature. |

### Desktop messages

The server tells the desktop app what's waiting for the owner, and the app sends events to
the portal. The portal can ask for the app's help, but only through the server. Zoom,
quitting and the copy of its saved view state are the exceptions.
[ADR 0039](../adr/0039-the-server-drives-the-desktop-app.md) has the rules.

**From the server to the app.** The server's standard output is a pipe that only the app
reads. The app never answers there. It stops the server by closing the server's input.

1. While the server starts, it writes plain lines: `upgrading` if it has to bring the data up
   to date first, `key` to ask for a new vault key if there's none, and then `ready <port>` or
   `error <code>`. The app waits up to 60 seconds for each line, but as long as it takes for
   the one after `upgrading`.
2. After `ready`, every line is one message in JSON. A `status` has what's waiting and what's
   running. An `ended` is about one run or job that has just ended. The first `status`
   follows `ready` at once, whatever happens, to show that the server speaks the app's
   version. If the server can't gather one, it says that nobody is signed in.
3. [`desktop-feed.ts`](../../src/server/core/composition/desktop-feed.ts) gathers both from
   the database every five seconds, in the portal's words. It makes no network calls. Its
   reads aren't in the [telemetry](../telemetry.md), because they would fill it. The owner
   counts as signed in only while a portal session is live, because the grant behind the owner
   outlives a sign-out. An item is left out only when its repository's access is denied, not
   when access hasn't been rechecked yet.
4. [`desktop-status.ts`](../../src/server/core/composition/desktop-status.ts) writes a
   status when it changed, and once a minute if it didn't. While the app is behind, the last
   100 endings wait for it. Once it has caught up, it gets those and the newest status. After
   a sign-out it gets no titles, not even ones that were waiting. While the server can't tell
   whether the owner is signed in, those keep waiting.
5. In the app, [`output.rs`](../../src-tauri/supervisor/src/output.rs) reads the lines after
   `ready`. If the first of them isn't a `status` of version 1, the start fails, because that
   server doesn't belong to this app. Any later line that the app can't read is skipped, and
   its log says why without quoting it.
6. [`server.rs`](../../src-tauri/app/src/server.rs) hands on the messages in order, and only
   those of the server that runs now. While the app is busy, only the newest status and the
   last 100 endings wait. The tray, the badge, the window's title and notifications show them.

Nothing else may write to that output. The server's log goes to a file. The app must keep
reading: on Windows a full pipe stops the whole server until there's room again. So the
thread that reads never waits for the rest of the app. If the pipe breaks after `ready`, the
server logs `DESKTOP_PIPE_BROKEN` and sends nothing more, but runs on until its input closes.

**From the app to the portal.**

1. [`send`](../../src-tauri/app/src/window.rs) hands an event to the page.
   [`PageEvents`](../../src-tauri/app/src/page.rs) keeps it until the portal has loaded.
   Other pages can't take events, such as the start screen, or the one that stands in for the
   portal while the server starts again.
2. The app's start-up script puts `window.__factoryDesktop` in the page. Its first event,
   `host`, names the system. Later ones wait there until the portal listens. Anything in the
   page can change this object, so the app never relies on it.
3. [`desktop.ts`](../../src/web/shell/desktop.ts) checks each event, and the shell acts on
   it. No other file in the portal looks for the app. Pages use `useShell().desktop`, whose
   `platform` is null in a browser.

When the server stops, and when it's back, the page gets `server`. The shell then checks how the
server is, and shows or removes its notice. By itself, it checks only every 30 seconds.

A portal link that asks for a new tab arrives as `open`, so it opens in the app's window
after the usual check for unsaved work. That window has no second tab for signing in again.
If a session ends with unsent text on the page, the shell asks before it leaves. GitHub
links open in the browser, and files are refused.

When the page saves a file, [`saved.rs`](../../src-tauri/app/src/saved.rs) gives it a safe
name that isn't in use. Afterwards the page gets `saved` with the file's ID, name and folder,
or `saveFailed`. With the ID it can ask to see the file in its folder.

**From the portal to the app, through the server.**

1. The page can't call the app, so [`desktop.ts`](../../src/web/shell/desktop.ts) asks the
   server, under `/api/desktop/`.
   [`desktop-routes.ts`](../../src/server/slices/settings/desktop-routes.ts) checks who's
   asking and what for, like every other route. The page names a run by its ID, and the
   server looks up the folder. A hosted factory doesn't have these routes.
2. The server answers with an action, marked by the header `x-factory-desktop-action`. The
   app's [proxy](../../src-tauri/app/src/proxy.rs) keeps such an answer to itself. It takes
   one only from these routes.
3. [`actions.rs`](../../src-tauri/app/src/actions.rs) does what the action says: it reads or
   changes the app's settings, shows a folder in the file manager, or reads or starts an update.
   It never opens a file, because that would run it. The page gets a `settings`, `update` or
   `done` message, or an error that looks like the server's own
   ([B12.4](threat-model.md#threats-per-boundary)).

**Updates** are two of these actions, `update.read` and `update.start`. The server
([`desktop-routes.ts`](../../src/server/slices/settings/desktop-routes.ts)) approves a start only
for the version that [the check](../../src/server/slices/updates/module.ts) offers.
[`update.rs`](../../src-tauri/app/src/update.rs) keeps where the app is: `idle`, `downloading`
with a percent, `asking`, `installing` or `failed` with a reason. A second start while one is under way does
nothing. The app uses Tauri's updater only from Rust, in
[`update/plugin.rs`](../../src-tauri/app/src/update/plugin.rs), so no permission file names it
([B13.3](threat-model.md#threats-per-boundary)). While the update is under way, the banner asks
again every second. When the app has stopped the server to install, it keeps the last answer
until the server is back. Before the installer runs, the app notes the version in its data folder,
and the next app to start reads that note and removes it: the installer on Windows passes on the old
app's arguments, so only the note can say what happened. That app opens its window even at sign-in.
If it is still the old version, its banner says that the update couldn't be installed.
[S16](diagrams/s16-update-the-desktop-app.md) shows the whole path.

**From the portal to its window.** Zoom and quitting have to work before sign-in and while the
server is down. So the page sends `zoom` or `quit` to `/__factory_desktop_window`, and the
proxy answers without the server. Like every request, it needs the window's proof cookie.
[`DesktopControls.svelte`](../../src/web/shell/layout/DesktopControls.svelte) has the buttons
and keys for these and for back, forward, reload and find. On macOS the keys belong to the
[app's menu](../../src-tauri/app/src/menu.rs), which sends the page a `command`.

The portal keeps view state in `localStorage`, which belongs to an address, and the proxy's port
can change. So a script of the app sends a copy of the portal's `factory.*` entries to
`/__factory_desktop_storage`, and [`storage.rs`](../../src-tauri/app/src/storage.rs) puts them back
at the next start.

The [start screen](../../src-tauri/app/start-screen/) doesn't use these messages. It's the
only page that can call Tauri commands: [`retry`, `show_logs` and
`quit`](../../src-tauri/app/src/start_screen.rs). Tauri refuses the portal
([B12.1](threat-model.md#threats-per-boundary)).

**To add a message,** start with [the schemas](../../src/shared/core/desktop.ts), which
define what TypeScript and Rust send each other. The tests of both languages read
[the same samples](../../src/shared/core/desktop.samples.test.json) and fail until both know the
message.

1. Add its schema to `DESKTOP_MESSAGES`, in the channel it travels on.
2. Add samples to that channel. `current` needs every field and every listed value, and one
   message without each optional field. `refused` holds what a reader must not accept.
3. Add it to the channel's enum in [the Rust crate](../../src-tauri/protocol/src/lib.rs),
   and its name to `TYPES`. If it can hold a title, a name, an address or a path, write its
   `Debug` by hand like [the others](../../src-tauri/protocol/src/debug.rs), because debug
   output ends up in logs.
4. Send it with `desktopMessage` or the Rust enum, which can't build anything else. Read it
   with the crate's `read`, or in the portal with `readDesktopEvent`. Readers ignore fields
   and skip types they don't know.

**Version 1 can grow** by message types, optional fields, and values in the lists marked
open. **Start version 2** to rename, remove or retype a field, to make one required, or to
change what one means. Then change the number in both languages together. It belongs to the
contract, not to a release. The app and its server ship together, so they don't negotiate.

## Where the design goes further

- The Team runs policy and the automatic Sync settings exist even though
  [ADR 0011](../adr/0011-one-owner-per-factory-and-every-capability-on.md) directs new
  work away from switches.
- The single owner grant, saved ordinary drafts and a factory-wide event stream are proposals,
  not operational dependencies. The [documentation map](../README.md#decisions-and-open-work)
  lists the open designs.
