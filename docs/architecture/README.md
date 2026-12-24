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
`sessionStorage` holds the chosen repository ID and Kit's scroll offsets; `localStorage` holds
[display preferences](../../src/web/shell/ui/preferences.svelte.ts). Signing out or changing
owner clears all drafts. Losing access to a repository, or a new connection generation, clears
what belongs to that connection. An **unchecked** repository counts as lost access. A failed
account read clears nothing.

**Requests.** The [portal HTTP client](../../src/web/shell/http/client.ts) handles traced JSON
reads, and CSRF-protected writes for agents, skills, plugins and MCP servers. Other slices, such as
issues, runs, Jobs and Settings, have their own write helpers. A change and its CSRF read share one
trace and one cancellation signal.
On the server, [composition routes](../../src/server/core/composition/portal-routes.ts) and each
slice's `routes.ts` bind the request and response schemas in
[src/shared/slices](../../src/shared/slices/) to module operations. Authentication,
authorization and provider calls happen there. The browser never needs a GitHub token.

**Portal files.** [Vite and the static adapter](../../vite.config.ts) write `dist/web/index.html`
and `dist/web/assets/`. [Fastify](../../src/server/core/app.ts) revalidates HTML and
`assets/version.json`; only fingerprinted files under `assets/immutable/` are cached as immutable.
The [navigation fallback](../../src/server/core/http/navigation.ts) never captures `/api`,
`/auth`, `/assets` or `/healthz` errors. `/healthz` checks schema readiness and drain state, and
`/api/build` identifies the build, so an open tab can offer **Reload when ready** after an update.

**Server build.** The [TypeScript build](../../tsconfig.build.json) starts from the server,
the desktop sidecar and the development CLIs. [Build artifacts](../../scripts/build-artifacts.mjs)
add the SQL migrations, the bundled agent packages and build metadata. Ship the server and portal
output together.

**Startup and shutdown.** [Server startup](../../src/server/main.ts) locks the data directory,
backs up an older database before upgrading it, and checks the schema. If
[credential references remain or cleanup is pending](data-model.md#migrations), it must also open
and verify the existing vault. Workers start after the listener binds. Shutdown drains requests
and workers before it closes the stores and releases the lock.

Page behavior is described where people look for it: the [portal surfaces](../../.impeccable/surfaces/portal.md)
for designers and the [operations guide](../operations.md) for the owner.

## How work moves

### Claim, connect and sync

The [management runtime](../../src/server/core/composition/management-runtime.ts) registers GitHub.com
with one device-flow GitHub App. The owner claims the instance with an operator code and
GitHub approval. Sign-in, repository access and Copilot linking have
[separate grants](diagrams/s1-sign-in-claim-and-grants.md). On the desktop, the
[supervisor](diagrams/d1-deployment.md) supplies the setup channel and the vault key.

To connect a GitHub.com repository, the owner enters its URL and approves a device code.
[Identity](../../src/server/slices/identity/github-hosts.ts) checks the URL, and
[grant bindings](../../src/server/slices/identity/grant-bindings.ts) pin each repository and Copilot
grant to its app registration and account. [Connecting](diagrams/s2-connect-a-repository-and-sync.md)
queues a read-only [Sync](../../src/server/slices/repositories/sync.ts). On a writable repository it
also starts a **write** in the background: it creates the owner's artifact branch.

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
([S14](diagrams/s14-run-takeover.md)). The previous installation checks ownership before further writes. On
GitHub, an unavailable branch or provider does not hold those writes; recorded drift or an unverified change does.
A disputed run puts an [ownership hold](diagrams/s13-artifact-sync.md) on branch writes that neither a restart nor
an unrelated signed commit releases.

Classic Git keeps full issues and discussion in Git. Its
[checkpoints](../../src/server/slices/runs/local-checkpoint.ts) reference immutable plan, decision and verdict
records, and [recovery](../../src/server/slices/runs/local-recovery.ts) verifies commits and prior writes before the
owner claims or retires an attempt. Separate copies cannot coordinate writers, so stop the earlier installation first.

### Schedule a job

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

| Code | Responsibility |
|---|---|
| [web/routes](../../src/web/routes/), [web/shell](../../src/web/shell/) and [web/slices](../../src/web/slices/) | SvelteKit page composition and loaders, shared navigation and session state, and feature views and actions respectively ([ADR 0036](../adr/0036-serve-a-static-sveltekit-portal-from-fastify.md)) |
| [server/core/composition](../../src/server/core/composition/) | Managed runtime, portal slice wiring, HTTP route registration, background worker lifecycle and the desktop entry point |
| [server/core/http](../../src/server/core/http/) | One [route builder](../../src/server/core/http/route-builder.ts) checks a route's access level (`public`, `session` or `owner`) before it reads the body, and again before a change. It also validates the input and the reply. The server doesn't start if a route has no level |
| [settings](../../src/server/slices/settings/) | Setup, owner binding, instance settings, device authorization and instance identity |
| [identity](../../src/server/slices/identity/) | Sessions, grants, credential vault and Copilot catalog |
| [repo-connectors](../../src/server/slices/repo-connectors/) | Hosted profile metadata, Classic Git host selection, local bindings, tracker and conditional Git writes |
| [repositories](../../src/server/slices/repositories/), [issues](../../src/server/slices/issues/), [pull-requests](../../src/server/slices/pull-requests/) and [artifacts](../../src/server/slices/artifacts/) | Provider reads, Sync, issue drafting, editing and brainstorming, documentation selection, attachments and artifact-branch metadata sync |
| [runs](../../src/server/slices/runs/) and [insights](../../src/server/slices/insights/) | Engine, [runtime phases](../../src/server/slices/runs/runtimes/), unified activity, costs, Insights projections, prompt construction and document validation |
| [jobs](../../src/server/slices/jobs/) | Job definitions, scheduler, slot claims and the two job runtimes |
| [agents](../../src/server/slices/agents/), [skills](../../src/server/slices/skills/), [plugins](../../src/server/slices/plugins/) and [mcp-servers](../../src/server/slices/mcp-servers/) | Versioned libraries and guarded tool listing, not execution permissions |
| [server/core/persistence](../../src/server/core/persistence/) | Application migrations (`v56`), instance lock and SQLite database lifecycle ([migration guide](data-model.md#migrations)) |
| [server/core/telemetry](../../src/server/core/telemetry/) and [web/shell/telemetry](../../src/web/shell/telemetry/) | OpenTelemetry, sanitization, NDJSON output and optional OTLP export |

[Server bootstrap](../../src/server/core/bootstrap.ts) checks `OTEL_SDK_DISABLED`
before loading the Node SDK, exporters and HTTP instrumentations. When enabled,
registration still finishes before Fastify loads ([T2](diagrams/t2-telemetry-flow.md)).
The [client entry hook](../../src/web/hooks.client.ts) initializes browser telemetry
before the first layout and route reads. Navigation events use route templates, not raw URLs.

## Deployment

| Entry point | Process and storage |
|---|---|
| `npm start` | Compiled Node server on loopback. Development only. Defaults to `data/` beside `dist/`. |
| [Containerfile](../../Containerfile) | Non-root Linux image behind HTTPS ingress. Private `/data` mount, HTTP port 3000 by default. |
| [Desktop](../../src-tauri/) | Tauri shell and native proxy. The supervisor starts a Node sidecar on an ephemeral loopback port and supplies the channel token and native vault key. |

## Where the design goes further

- The Team runs policy and the automatic Sync settings exist even though
  [ADR 0011](../adr/0011-one-owner-per-factory-and-every-capability-on.md) directs new
  work away from switches.
- The single owner grant, saved ordinary drafts, a factory-wide event stream and the migration
  ledger are proposals, not operational dependencies. The [documentation map](../README.md#decisions-and-open-work)
  lists the open designs.
