# Software Factory architecture

One owner uses a static SvelteKit portal to manage GitHub.com and Classic Git repositories and supervise Copilot work.
One Fastify process serves the portal and API, owns the local databases, and advances work
even when the browser is closed. It does not need a public webhook receiver, message broker
or separate database server.

This is a map of the **implementation**. The [decision records](../adr/README.md) explain
the intended architecture. A proposal, a diagram of a future interaction, or a type in a
shared schema does not by itself make a capability available.

[System context](diagrams/c1-system-context.md) · [Processes](diagrams/c2-containers.md) ·
[Runtime comparison](runtime-capability-matrix.md) · [Data model](data-model.md) ·
[Trust boundaries](threat-model.md) · [Diagram index](diagrams/README.md) · [Glossary](../../GLOSSARY.md)

## From the browser to the server

- SvelteKit resolves [file-based routes](../../src/web/routes/) in the browser.
  A [reroute hook](../../src/web/hooks.ts) maps short addresses such as `/setup`
  to their page without redirecting. [Parameter matchers](../../src/web/params.ts)
  check run and brainstorm IDs before loading a page. Any other address shows
  **Page not found**.
- The [root layout](../../src/web/routes/+layout.svelte) keeps one
  [AppShell](../../src/web/shell/AppShell.svelte) around the current page.
  Its [loader](../../src/web/routes/+layout.ts) starts build, owner, account and
  connection reads in parallel. Page loaders start a slice read or provide a typed
  operation that the mounted view calls with its restored scope and filters.
  [Read bindings](../../src/web/shell/http/route-read.svelte.ts) invalidate only
  the relevant `factory:` dependency and cancel superseded reads. Matching
  [in-flight GETs](../../src/web/shell/http/shared-get.ts) share transport in the
  same tab until the response body has arrived. Leaving one view does not cancel
  another subscriber's read. Leaving the last subscriber or retiring the session
  cancels the download. Hover can preload code, not data or commands.
- [Settings](../../src/web/slices/settings/api.ts) can reuse the initial layout
  reads once. Later visits read fresh account and connection data. A failed
  lookup offers a retry without hiding a usable sign-in or unrelated controls.
  Jobs distinguishes an unavailable list from
  an authorized empty list; retrying the read does not run Sync.
- The [scope picker](../../src/web/shell/layout/ScopePicker.svelte) shows runs
  needing the owner and runs in flight separately. An unchecked repository or an
  unavailable count is not a zero. **Only repositories needing me** intersects
  the name filter without selecting a scope. On a narrowed page, [Elsewhere](../../src/web/shell/ui/CrossScopeNotice.svelte)
  lists waiting runs from the [shared summary](../../src/web/shell/shell-pulse.svelte.ts)
  that the page can still verify. It flags incomplete lists and leaves the
  queue and its totals alone. **Show all repositories** widens the scope.
- Under **All repositories**, [Check remaining repositories](../../src/web/shell/ui/Coverage.svelte)
  takes the unchecked connections shown at the time of the click, skips busy
  ones and [checks](../../src/web/shell/routing/access.ts) one at a time. The shell
  keeps progress across queue remounts, not across sessions. It rechecks the
  live binding after fetching CSRF. Only returned access can confirm a check.
  The shell collapses duplicate connection rows and tracks binding and access
  revisions only in the current and in-flight snapshots. A delayed unchecked row
  cannot undo a later confirmation, even if access expired and was checked again
  during the request. A denial still takes effect. An unconfirmed repository
  keeps its individual recovery action. A check never reconnects a repository.
- The [command palette](../../src/web/shell/feedback/CommandPalette.svelte)
  searches the shell's [commands](../../src/web/shell/routing/commands.ts) in memory.
  Start with `run:` for active runs including Needs You, `repo:` for repository
  scopes or `>` for actions. Refreshes keep the selected command by ID. If it
  disappears, Enter does nothing until the owner chooses again or edits the search.
- The [shortcut reference](../../src/web/shell/feedback/ShortcutsDialog.svelte)
  lists commands for the current queue, editor or Files tab first. The dialog
  uses the current shortcut policy and the shell's [destination map](../../src/web/shell/ui/keys.ts).
  The same map supplies a temporary guide after **G**, without taking focus.
  Help, navigation and the mode selector remain available before sign-in.
- The [shell](../../src/web/shell/context.ts) keeps recoverable edits and queue
  selections in memory. Kit owns history; the [navigation adapter](../../src/web/shell/routing/navigation.svelte.ts)
  records scope and an opaque return key, not
  filters, file contents or drafts. Cancelling Back or Forward returns to the
  original entry without changing the stack. Back re-reads the queue and restores
  the page and expanded **Elsewhere** list to their separate scroll positions.
  The original link regains focus if it still exists and the owner hasn't moved
  focus. A confirmed owner change or sign-out
  retires all buffers; a failed or malformed account read does not.
  Losing repository access or observing a new connection generation retires
  that connection's drafts, private views and shared queue snapshots without
  remounting unrelated settings editors. An **unchecked** result counts as
  lost access. It also drops an unconfirmed run start, and a later check
  does not bring that start back.
  See the [portal map](diagrams/x1-portal-sitemap.md).
- [Shell banners](../../src/web/shell/layout/ShellBanners.svelte) put recovery
  for an unconfirmed write first, then connection health, then build updates.
  Unchanged polls leave the notices in place. **Reload when ready** checks active
  leave guards and both live and parked drafts. If the first account read
  fails, the shell still guards live edits without exposing parked work.
  [Review drafts](../../src/web/shell/feedback/ReloadReview.svelte)
  lists work areas, not draft contents or queue bookmarks. **Stay** keeps the
  update notice. Only the accepted reload skips a second browser prompt;
  normal navigation and closing the tab still protect unsaved work.
- The [update banner](../../src/web/slices/updates/UpdateBanner.svelte) is a second notice beside
  the build one, for a newer release ([ADR 0040](../adr/0040-releases-and-updates-from-github.md)).
  It reads `GET /api/updates` when the shell loads, and again every hour, and **Check for
  updates** in the command palette posts `/api/updates/check`. **Later** saves the version in
  `factory.updateDismissed`, so the banner returns only for a newer one. What its button does
  depends on the installation: in the desktop app **Download & install** asks the server and
  follows the app's progress, on a web checkout **Show command** reveals
  `bash scripts/update.sh vX.Y.Z`, and a container has only the link. The page doesn't know
  more than what the server tells it; it never reads GitHub.
- The shell owns [confirmation and notifications](../../src/web/shell/feedback/),
  [tooltips, copy controls and view recovery](../../src/web/shell/ui/).
  Confirmations describe the short consequence separately from longer details.
  Help closes when its anchor leaves the scroll area. Native scrollbars and
  system-color borders distinguish selection, focus and unsaved files in contrast
  themes. A splitter saves only the final size of a completed drag.
  [Notification countdowns](../../src/web/shell/feedback/ToastHost.svelte)
  pause while the tab is hidden or any modal is open, even for new arrivals.
  Hover and keyboard focus pause just that notification. Its action runs at most once.
  **More notifications** reveals overflow beyond three. Concealed actions and
  errors keep their remaining time.
  Copy failures inside a modal are announced in that dialog, not behind it.
  A screenshot viewer handles arrow keys only in its own dialog.
  [Compare](../../src/web/shell/ui/ImageComparison.svelte) uses distinct images
  from the same allowed gallery and maps scroll progress between them. The
  document outline tracks the current heading separately from the jump origin.
  [Display preferences](../../src/web/shell/ui/preferences.svelte.ts) persist locally.
  Kit can keep numeric viewport offsets and router bookkeeping in `sessionStorage`.
  Search terms, draft text, queue filters and selected file paths stay in memory.
  Run links can name a tab by fragment. Information links use a published
  `record` identifier and optional `short=1`, not the text used to find it.
- While online with a connected repository, the shell keeps its
  30-second [run pulse](../../src/server/slices/runs/pulse.ts) active in a background tab for decision badges.
  **While you were away** compares stages and pending requests at departure
  and return for runs observed under the same connection. It does not infer
  completion from absence or fetch extra history.
- [Overview](../../src/web/slices/overview/OverviewPage.svelte) separates current
  requests and runs from period metrics, qualifying totals by repository coverage.
  Its decision stepper counts requests but visits each run once. The
  [Runs queue](../../src/web/slices/runs/RunsPage.svelte) can sort by oldest pending
  request. Copied views exclude searches and selections. A bulk stop reports each
  request as accepted, refused, unconfirmed or not sent, never as proof that a run
  stopped. A refresh reads state without retrying the command.
- Issues and pull requests [hold row order](../../src/web/shell/queue/queue-inspection.svelte.ts)
  during inspection, not on a scope or access change. Filter Undo belongs to
  that view. Missing rows in partial results are not evidence of removal.
  [Discussion pages](../../src/web/slices/issues/discussion.svelte.ts) and PR run
  associations retry independently. A Classic Git conflict requires review and
  a new explicit post. **Retry failed syncs** targets only checked, idle repositories
  with confirmed failures in the latest manual batch, including a failed source in
  a partial sync. It checks both connection and repository IDs, never retrying an
  uncertain request.
- **Remove** in MCP servers and **Clear** in Plugins use the same
  [secret removal confirmation](../../src/web/slices/mcp-servers/secret-removal.ts).
  It names the reference, server, remote origin or local transport, and known
  setting keys, never their values. It warns when some or all matching keys
  cannot be shown. Both paths recheck the selected server and
  secret metadata after consent and after fetching CSRF. The DELETE takes no
  revision, so it cannot guard against a change the portal has not observed.
- Agent, skill, plugin and MCP searches cover loaded pages. **Show more** keeps
  the query. Information search shows the first matching passage without putting
  the query in the topic address. Definition editors preview invisible characters
  before removal. [Skill uploads](../../src/web/slices/skills/SkillsPage.svelte)
  compare against the exact owner version before replacement. A skill draft keeps
  its saved files as the comparison baseline even while viewing history. Plugin file Undo
  belongs to one draft and cannot overwrite a reused path.
- [Settings](../../src/web/slices/settings/SettingsPage.svelte) compares runtime and
  phase defaults. The MCP server register shows counts only after a successful
  read and directs edits of plugin-owned definitions to **Plugins**. Both
  inspectors show [pending tool changes](diagrams/m5-customization-versions.md).
  Filtering only changes the view. Acceptance still covers the complete listing ID.
  [Agent suggestions](../../src/web/slices/agents/NameCompletion.svelte) use the first
  skill page on demand. Entering a name grants no access.
  Classic Git registration expires at the server's deadline.
- [Vite and the static adapter](../../vite.config.ts) write `dist/web/index.html`
  and `dist/web/assets/`. TypeScript builds the server separately. Ship both
  outputs together; neither a Kit server nor a backend-for-frontend starts.
  [Fastify](../../src/server/core/app.ts) revalidates HTML and `assets/version.json`;
  only fingerprinted files under `assets/immutable/` receive immutable caching.
  The [navigation fallback](../../src/server/core/http/navigation.ts) never
  captures `/api`, `/auth`, `/assets` or `/healthz` errors.
  `/healthz` checks schema readiness and drain state;
  `/api/build` identifies the artifact and the version it runs. The portal compares revisions against
  the first known build for the loaded document, even after a session refresh.
- The [TypeScript build](../../tsconfig.build.json) starts from the server,
  desktop sidecar and development CLIs. Test fixtures and the architecture
  scanner stay out of the compiled application. Rebuilds clear the server and
  shared output before compiling. [Build artifacts](../../scripts/build-artifacts.mjs)
  include the database schema and migrations, bundled agent packages and build metadata.
  The desktop app ships the compiled sidecar as [a bundle](../../scripts/bundle-desktop-server.mjs)
  of a few files.
- [Composition routes](../../src/server/core/composition/portal-routes.ts) and per-slice
  `routes.ts` registrars bind request and response schemas from
  [src/shared/slices](../../src/shared/slices/) to slice module operations. The browser does not need a
  GitHub token. Authentication, authorization and provider calls happen on the server.
- The [portal HTTP client](../../src/web/shell/http/client.ts) handles traced
  reads and writes for agents, skills, plugins and MCP servers.
  A mutation and its CSRF read share the action's trace and cancellation signal.
  The slices own their endpoints, validation and error messages.
- [Server startup](../../src/server/main.ts) locks the data directory, backs up an existing
  older database before migrating it and checks the schema. If [credential
  references remain or cleanup is pending](data-model.md#migrations), the portal
  must open and verify the existing vault before serving. A missing retired
  entry needs a deletion receipt in that vault, not just a matching key.
  Startup keeps recovery messages separate from [sanitized diagnostics](diagrams/t2-telemetry-flow.md)
  for the underlying storage failure. Workers start after the listener binds.
  Shutdown drains requests and workers before closing the stores and releasing the lock.

## How work moves

### Claim, connect and sync

The [management runtime](../../src/server/core/composition/management-runtime.ts) registers GitHub.com
with one device-flow GitHub App. The owner claims the instance with an operator code and
GitHub approval. Sign-in, repository access and Copilot linking have **separate grants**.
Signing in lasts 8 hours, and in the desktop app [until sign-out](data-model.md#application-tables).
The [desktop supervisor](diagrams/d1-deployment.md) supplies the native setup
and vault-key channel. When an existing application database has neither a
vault nor a native key, the sidecar checks for credential references under
the instance lock before requesting a new key. The CLI reads no identity
configuration file.

The shared [repository URL inspector](../../src/shared/slices/repo-connectors/url-parser.ts)
recognizes GitHub.com, single-label GHE cloud hosts and complete Azure DevOps Services
repository URLs, including supported legacy aliases. It validates raw input before
normalization and returns possible connector kinds, never a selected authorization profile.
The [profile input schema](../../src/shared/slices/repo-connectors/schemas.ts) accepts only
public registration metadata. [Profile storage](../../src/server/slices/repo-connectors/profiles-store.ts)
keeps generation-checked profile versions and immutable connection authorization.
[Identity grant bindings](../../src/server/slices/identity/grant-bindings.ts) pin the
registration and principal, with automatic backfill limited to proven public-device
GitHub.com grants. Legacy Azure grants lack validated Entra object mapping and do not
become connector bindings. Identity's [linked-device operations](../../src/server/slices/identity/linked-authorization.ts)
authorize a selected GitHub profile without changing the portal owner, pin device
requests and refresh to its host/App, and verify the immutable principal. Durable
intents fence cancellation, expiry, logout and profile changes; device codes and
tokens stay in the vault. Composition supplies current public profile descriptors.
These operations are not yet exposed through connector routes or the portal;
Entra authorization and required live proofs remain outstanding. Managed bootstrap
still registers GitHub.com only. See
[ADR 0033](../adr/0033-enterprise-repository-connectors.md).

Connecting a GitHub repository can start both a read-only [Sync](../../src/server/slices/repositories/sync.ts)
and a **write**: initialization of the owner-scoped artifact branch on a writable repository.
Sync publishes a source snapshot only after the fetch succeeds. An unavailable source can
schedule recovery through the same queue without delaying the read. The queue admits one
pending or running Sync per connection generation. A fresh pull-request snapshot does
not renew access to a different source.

[Classic Git](../operations.md#classic-git) uses a [host selection](../../src/server/slices/repo-connectors/local-git/selection.ts),
not the URL inspector. The desktop picker or operator registers an exact repository
root for ten minutes. The owner confirms the target and artifact refs. The
[connector](../../src/server/slices/repo-connectors/local-git/connector.ts) creates
or adopts an orphan tracker, binds the repository UUID and filesystem identity
to the connection generation, and schedules Sync without a repository grant.
Sync can record a proven manual merge before refreshing the local issue and PR lists.

[Settings](../../src/web/slices/settings/SettingsPage.svelte) asks the owner to
confirm a [repository disconnect](diagrams/s2-connect-a-repository-and-sync.md).
It rechecks the owner and connection before revoking access. A changed binding
requires another review. This guards against observed changes, not an unseen
concurrent reconnect: the API takes a connection ID, not a generation.

### Draft and publish

The [Issues composer](../../src/web/slices/issues/IssuesPage.svelte) suggests up to three
similar titles among loaded open issues in the checked target. Typing does not
send a search query or block publication. The composer can generate or enhance an
issue before the owner publishes it. **Minimize draft** cancels pending suggestions
and keeps the editor available. The [draft store](../../src/web/slices/issues/composer-drafts.svelte.ts)
parks editable fields and confirmed upload receipts per connection, never pending
upload bytes. A Classic Git retry reuses the creation request ID when the submitted
fields match, even after undoing edits or navigating away. **Discard draft** asks before removing
nonempty work and requests screenshot cleanup only for the confirmed draft.

The server selects bounded excerpts from `docs/`,
`adr/` and `adrs/` via [GitHub REST](../../src/server/slices/repositories/documentation/github-documentation.ts)
or from the [committed local target](../../src/server/slices/repo-connectors/local-git/source.ts).
It fences these as untrusted input. No checkout is needed.

The [drafting session](../../src/server/slices/issues/drafting/drafter.ts) has no repository
tools; it still calls Copilot over the network. The portal checks the result before
replacing fields. The [composer comparison](diagrams/s4-draft-and-publish-a-work-item.md)
shows the applied suggestion separately from later manual edits.
The [issue editor](../../src/web/slices/issues/IssueEditDialog.svelte) can apply
a reviewed draft or a single-field suggestion. Undo restores only the fields
that suggestion changed. It asks before discarding later edits to those fields
and never saves the issue. The editor can cancel a pending generation locally.
Only the first 20,000 UTF-16 units, ending at a character boundary, are available
for description context. [Draft review](../../src/web/slices/issues/components/DraftReview.svelte)
preserves the omitted suffix unless the owner explicitly replaces it; HTML is
never spliced. A change to a description with omitted text requires a fresh
suggestion or keeping the manual description. A definitive save conflict can be compared against a new host
revision without writing. A format change requires review even if the text matches.
An uncertain save still requires the original request.
Creating an issue and starting a run are separate operations: a start failure does not
undo the issue. Retrying an unconfirmed start reuses the resolved inputs, not
new defaults. Custom instructions belong only to the current issue draft.
A Classic Git comment survives an access check on another repository; sending
waits for a verified binding. Uploading screenshots can write artifacts **before** issue publication.
Pasted and dropped files stay in a [local review](../../src/web/slices/issues/components/ScreenshotReview.svelte)
until confirmed. The file picker remains a direct upload. A confirmed receipt can be
reinserted without uploading again. Only images referenced by the description are submitted.

**Brainstorm with AI** is a separate, text-only path for new GitHub.com
and Classic Git work items. The [Issues route](../../src/web/routes/issues/+page.ts)
loads the queue, not the private board. The [composer session](../../src/web/slices/issues/composer-session.svelte.ts)
hands the seed to inline setup in the [library](../../src/web/slices/issues/BrainstormingPage.svelte)
at `/issues/brainstorming` through owner-scoped memory. The [workspace](../../src/web/slices/issues/BrainstormPage.svelte)
at `/issues/brainstorming/:brainstormId` opens by ID. Both routes expand
**Issues** in the rail and select its **Brainstorming** child. Toggling the
chevron alone does not navigate. Both [reads](../../src/server/slices/issues/brainstorming/routes.ts)
check the owner, grant and connection generation before returning a name,
count or discussion. Leaving detaches the stream, not the server job.
Returning does not restart the discussion or replay approval.
The session library signs each original time and ID boundary against the
authorized connections and filters. It restarts at page one if that scope
changes. Live updates defer reordering while the list has focus or the
pointer is over it. Archive and Resume results apply only to the originating
view. An unconfirmed Start keeps its request ID, inputs and draft origin
in connection-bound memory. Opening the matching workspace reconciles its
Start receipt without another command. The owner can explicitly forget a
pending start without cancelling any accepted work. A successful issue detail
read keeps the created row in the checked Issues queue for that binding
until the repository snapshot contains it.
The board distinguishes unavailable or stale recent issues and failed
documentation or label reads from empty results. It flags gaps in measured usage.
The portal compares complete catalog prices for its initial model suggestion;
the owner can override it. The server validates the requested choices again.
The [Issues service](../../src/server/slices/issues/brainstorming/service.ts)
leases up to three isolated SDK processes for 2 to 20 peers.
Each process serves one board and dispatches one turn at a time. Redirection
preserves roster slots and drains cancelled opens and resets before reuse.
The [discussion](../../src/server/slices/issues/brainstorming/discussion.ts)
runs independent proposals, then fresh tool-free verdict sessions. Each
reviewer sees the ordered proposals except its own and no current verdicts.
The rotating writer sees both sets. Its recap and version commit together.
Only required posts
can use the [extra context for larger groups](../operations.md#brainstorm-a-work-item).
The [checkpoints](../../src/server/slices/issues/brainstorming/round-store.ts)
protect completed work during an owner-confirmed retry. One peer's network
failure does not cancel the others in its stage. Recovery validates only
the remaining models and efforts, including the writer, and checks the
context again after session setup. Changed or unverifiable context requires
a fresh review. A malformed response gets at
most one correction, three per round. Timeouts, sensitive text and oversized
replies do not automatically retry.
The browser reads the private board after post-commit notices. If the
stream fills, the server waits for it to drain and rechecks access before
sending the latest cursor. A single cursor can cover many posts. If the
read fails, the portal polls from the last applied sequence, not the last event ID.
[Event horizon](../../src/web/slices/issues/components/BrainstormHorizon.svelte)
visualizes committed posts with a bounded animation queue independent of the
log. The last live batch drains even if it arrives with the final state,
unless motion is disabled. Inspecting history stops following, not motion. Neither inspection nor
pausing the animation sends a command. Peers judge the idea, not the final
wording; guidance invalidates their verdicts. Retries of unconfirmed
guidance reuse the original command and sequence. Pause and Archive can stop an
active round even if a peer posted since the last read. An unconfirmed
stop holds both its pool slot and the session's model-work lock until the
SDK confirms shutdown, even if confirmation arrives after the deadline. Cleanup
does not invalidate consensus. Only owner approval invokes the
[publisher](../../src/server/slices/issues/brainstorming/publisher.ts).
See [states and recovery](diagrams/m3-draft-states.md) and
[proposed ADR 0035](../adr/0035-work-item-brainstorms-use-a-private-message-board.md).

### Plan, implement, review and merge

The portal [previews launch inputs](../../src/web/slices/runs/api.ts) before starting
an existing issue. A failed options read can be retried without a write.
If a start fails its availability check, the portal explains why and withdraws
the stale offer. The owner can recheck expired repository access or
[reload options](runtime-capability-matrix.md#admission-and-defaults) without
starting work. After a refusal or an expired access check, the owner must
choose a runtime again, including in **Custom agentic run**.
This also applies [after publishing an issue](diagrams/s4-draft-and-publish-a-work-item.md):
an unavailable offer or refused start leaves **New work item** available.
If a filter hides the issue or its row is collapsed, the checked repository
gets a notice with the reason and an action to reveal the issue. The portal
clears filters only on request. Issues [keeps the command](../../src/web/slices/issues/run-starts.svelte.ts)
outside the expanded row. It checks the owner and connection after fetching
CSRF, links a late receipt and retains an unconfirmed request for exact retry
while access stays checked. Only a current page containing the issue can replace
a receipt that existed when the read began. An older **Sync** or **Load more**
response cannot erase a later confirmation. Even a row retained across a
partial poll shows that confirmation. A pending issue edit preserves the
saved fields, not an old run offer.
If Sync exposes an issue before its publication reply arrives, a later row
start takes precedence even after a filter change or a cancelled CSRF read.
The delayed reply cannot revive the original choice. A failed access refresh
leaves the row available for inspection, not for starting or retrying a run.
A reconnect retires the old request. If Issues sees the new connection before
the portal does, **Refresh connections** updates the portal without starting work.
A withdrawn model or changed issue is a refusal, not an uncertain write.
None of these paths repeats publication.
[Run inputs](../../src/web/slices/runs/run-inputs.svelte.ts) bind plan feedback to
its revision and conflict instructions to an attempt. While access or scope is
unverified, retained run data is for inspection only. Plan decisions, retries,
skips and stops recheck the current target, ownership and availability after
fetching CSRF. An unconfirmed conflict
retry retains its request ID and payload. The portal checks that the same
attempt still owns the request after fetching CSRF. An owner can inspect downstream pieces
without confirming a skip. The [file viewer](../../src/web/slices/runs/components/RunFiles.svelte)
searches loaded evidence, rendering 500 lines at a time. A jump from a finding
requires the same pull, head and exact listed path with signed preview inputs.
Operational warnings use neutral labels, reserving amber for decisions.

1. [Admission](../../src/server/slices/runs/capabilities.ts) rechecks the open issue,
   connection, permissions, Copilot account and selected runtime, including
   a fresh host Git check for factory-managed starts. It rechecks Team runs
   policy after the final provider reads and before recording a new run. GitHub.com
   supports `github_managed` and `factory_managed`. Classic Git offers only
   `factory_managed`. The [run store](../../src/server/slices/runs/store/store.ts)
   records the selection and starts the run in `planning`. Identical overlapping
   [start requests](../../src/server/slices/runs/commands/start.ts) share the
   admission result. A different request cannot take the pending ID.
2. Both runtimes use one draft pull request. The planner writes
   `plan.md` and `adr.md` under `docs/plans/issue-<number>/` in the **target repository**.
   The owner approves a revision, asks for changes or rejects it. [Instruction validators](../../src/server/slices/runs/instructions/)
   check the plan and per-piece review documents.
3. The [engine](../../src/server/slices/runs/engine/engine.ts) advances due runs through the
   [GitHub-managed](../../src/server/slices/runs/runtimes/github-managed/) or
   [factory-managed](../../src/server/slices/runs/runtimes/factory-managed/) phases.
   Reviews can lead to bounded fixes. Checks, visual evidence and conflict
   resolution can hold a run for owner action. Both runtimes use the same
   [piece order and approved plan](../../src/server/slices/runs/piece-context.ts)
   and [review policy](../../src/server/slices/runs/review-policy.ts);
   implementation and review proceed one piece at a time on the same branch.
4. `ready_for_review` is a run state. A `merge_ready` item is a request for the
   owner's decision, not proof that the PR can merge. Run detail shows the
   [live PR status](../../src/web/slices/runs/reviewed-pull.svelte.ts) and checks
   separately. If the live read fails, a recorded **Merged** or **Closed** outcome
   remains visible without granting merge permission. A known head alone does not mean **Ready to merge**.
   The owner may merge on GitHub or choose **Merge pull request** in the portal and
   confirm the reviewed head and method. Before dispatch the portal rechecks
   consent, access and the last observed comparison, including the base. A failed
   run read withdraws the merge action. The server checks the expected head and
   marks a draft ready when necessary
   ([ADR 0026](../adr/0026-owner-initiated-in-portal-pull-request-merge.md)).
   For a [local pull request](../../src/server/slices/repo-connectors/local-git/pulls.ts),
   the factory publishes from a private clone, never to a configured upstream.
   A [portal merge](../../src/server/slices/repo-connectors/local-git/merge.ts)
   checks the reviewed base, final head, ownership epoch and worktree occupancy.
   A manual merge requires the exact reviewed commit in the target's ancestry.

[Run actions](../../src/server/slices/runs/states.ts) depend on live state, blockers and
ownership. Request receipts deduplicate owner commands. The [effect ledger](../../src/server/slices/runs/store/run-effects.ts)
reserves a write before dispatch. A restart moves interrupted writes to `uncertain`;
the engine looks for evidence instead of assuming failure and repeating the write.
[Stopping a run](diagrams/s11-stop-and-recovery.md) does not promise that a remote
cloud agent stopped or that its PR was deleted.

After a scope change, access change or failed read, the portal requires a
[successful refresh](../../src/web/slices/runs/page-loader.svelte.ts) before
offering bulk or duplicate-run stops. Retained rows alone are not enough.
**Issues** needs both its issue list and its separate run overview for the current scope and access.

On **Runs**, **Stop runs** lists the repository, issue and attempt for each
[eligible selection](../../src/web/slices/runs/stop-review.ts), including those
hidden by filters. **Keep visible only** narrows the selection without sending a stop.
After confirmation the portal [requests stops one at a time](diagrams/s11-stop-and-recovery.md).
It rechecks the remaining attempts, ownership, scope and access against the latest
overview before and after each CSRF read, even when the displayed queue is paused.
An observed change requires another review; it cannot undo a request already sent.

For duplicate active runs, **Issues** and **run detail** use the same
[confirmation](../../src/web/slices/runs/stop-review.ts). It identifies the attempt
to stop and the one left alone, with device names when known. The portal rechecks
both IDs, observed ownership and access after confirmation and after fetching CSRF.
An owned attempt uses **Stop local run**. A mirrored attempt uses the
[remote stop](diagrams/s11-stop-and-recovery.md) with `intent: 'stop'` and the
previewed epoch, never a local stop or an implicit resume. Both attempts can be mirrors.

### Observe and recover

The Runs stage map shows current positions, not proof of completed checks. The
[run workspace](../../src/web/slices/runs/RunDetailPage.svelte) separates Overview,
Pieces, Plan, Files, Sessions, Activity and Cost. The detailed plan comparison
includes piece dependencies. Polling the same revisions preserves the owner's
expanded or collapsed view and keyboard focus. Only [plan feedback](diagrams/s10-needs-you.md)
is tied to the plan revision; retries keep their own drafts.
Live and newly recorded
[check counts](../../src/server/slices/runs/checks.ts) count only successes as passed.
Skipped and neutral checks are non-blocking and remain in the total. Older
piece counts can include both as passes; the stored totals lack the individual
conclusions needed to recalculate them.

**Files** calls `GET /api/runs/:id/pull/file` with the reviewed head, an opaque
snapshot of the base branch and commit, and a signed file identifier.
The [run module](../../src/server/slices/runs/module.ts) rechecks access and revision
around the [GitHub read](../../src/server/slices/runs/github/github-port.ts) or
[local object read](../../src/server/slices/repo-connectors/local-git/source.ts), even if
the selected path disappears from the listing. An unchanged revision returns
`NOT_FOUND` for a missing path. A changed revision returns `SNAPSHOT_CHANGED`
and invalidates the cached live PR. A failed read withdraws the preview and
merge confirmation. Local file marks survive a transient outage only for
files still verified at the same base and head. A revision change or confirmed
loss of access clears them. Source and Diff align only on an exact new-side line number.
No mark authorizes a merge. See the
[evidence boundary](threat-model.md#boundaries).

The [shell](../../src/web/shell/shell-pulse.svelte.ts) reads `GET /api/run-pulse`
with connected repositories and every 30 seconds while online, even in a background tab.
The [pulse](../../src/server/slices/runs/pulse.ts) projects checked bindings,
unchecked repository IDs and visible active runs. Each run includes its stage,
decision count and pending IDs for comparisons, but only the first pending item
has a label, kind and timestamp. Its seven UTC days of credits include
finished sessions and unmeasured usage. An indexed window selects candidates
before attribution. This is not the historical `GET /api/runs` report used by
Overview, Runs and the work queues. A badge tick does not reload the current page.

The Activity tab (`RunActivityTab`) separately reads
`GET /api/runs/:id/activity` and subscribes to `GET /api/runs/:id/activity/stream`
using server-sent events on both runtimes. The
[activity client](../../src/web/slices/runs/activity-client.ts) can resume by sequence.
[Activity](diagrams/s3-poll-event-log-live-update.md) is a normalized history, not
a raw SDK transcript or the [telemetry stream](../telemetry.md). There is no
factory-wide `/api/events` route.

**Freeze view** pins the [bounded activity window](../../src/web/slices/runs/activity-window.svelte.ts)
and counts matching arrivals without retaining them. Resume reads a fresh tail.
Local search can show adjacent loaded events and a parent without changing the
matches or adding context-only rows to the timestamped JSONL export. Incoming
events update the open context until the search changes or the inspected
event leaves the loaded window.

[Cost checkpoints](../../src/server/slices/runs/costs.ts) preserve measured usage. A bounded
[startup pass](../../src/server/slices/runs/hydrate-costs.ts) can fill gaps without blocking
readiness. [Insights](../../src/server/slices/insights/reads.ts) projects this history into
summaries and paged drill-downs. [Attribution](../../src/server/slices/insights/attribution.ts)
intersects time, provider, model and stage on the same usage allocation. A
drill-down returns the selected contribution, range usage and whole-run usage
separately. Provider flows sum credits, not overlapping counts of runs or
sessions. For **Exclude Unknown**, the summary groups known allocations
by stage within each run before counting runs or calculating averages.
The evidence grid totals only loaded rows. Missing usage is not zero. Run Cost
counts a session with both reported and missing credit checkpoints once, as
partly measured.
The [portal](../../src/web/slices/insights/InsightsPage.svelte) defers background
refresh during inspection. **Apply refresh** retains the filters and reloads
the first page. CSV and JSON downloads contain either the summary attribution
tables or the loaded run rows; a nonfinal page is marked `loaded_rows_only`.
Each sparkline has one keyboard entry point. Cost bands open the paged run list;
dots are a sample. Selected, range and whole-run credits overlap. Tiny measured
amounts and incomplete lower bounds remain distinct from zero.
[Compare](../../src/web/slices/insights/components/RunComparison.svelte) holds two
loaded rows in the same result, including across page appends. Changing the
query or replacing the snapshot clears the comparison. Differences require
complete readings with the same session count.

### Share state across the owner's installations

Each installation keeps its own SQLite files. The [artifact store](../../src/server/slices/artifacts/github/service.ts)
uses a separate Git branch, not a shared data directory. [Metadata sync](../../src/server/slices/artifacts/metadata-sync/service.ts)
coalesces writes, checks remote changes and hydrates run snapshots. A mirrored run is
read-only. **Take over** verifies ownership and advances the ownership epoch with a
conditional write; the prior instance checks ownership before further writes.
A disputed run puts an [ownership hold](diagrams/s13-artifact-sync.md) on
branch writes, including job creation. Neither a restart nor an unrelated
signed commit releases it. The factory rechecks every disputed snapshot
at the verified head. The outbox also checks ownership when Jobs Sync has
advanced the branch ahead of the local run data.
See [artifact data and recovery](data-model.md#artifact-branch).

Classic Git keeps full issues and discussion in Git. Its [checkpoints](../../src/server/slices/runs/local-checkpoint.ts)
reference immutable plan, decision and verdict records. [Recovery](../../src/server/slices/runs/local-recovery.ts)
verifies commits and prior writes before an explicit claim or retirement. Separate
copies cannot coordinate writers. Stop the earlier instance first.

### Schedule a job

[Jobs](../../src/server/slices/jobs/) are recurring or manual Copilot work, not issue runs.
The scheduler checks the job's runtime and output policy, then claims scheduled slots
on the artifact branch so multiple installations do not all run the same occurrence.
If the definition changes before the claim lands, the scheduler leaves the
slot unclaimed and evaluates the new schedule on the next tick.
The [job format](../../src/shared/slices/jobs/yaml-schema.ts) retains empty `skills`
and `mcpServers` arrays. A nonempty selection is invalid, not permission to
change the definition or execute on another runtime.
Factory-managed jobs save reports or issue drafts on that branch. Publishing a
staged issue is a separate owner action. A [GitHub-managed job](../../src/server/slices/jobs/runtimes/github-managed.ts)
instead opens a tracking issue with the job instructions and assigns it to Copilot
to request a draft PR. It does not wait for a separate **Publish** action.
In **New job**, a recipe fills the editable form without creating a job. The
owner can review the schedule, runtime and output before **Create job** writes
the definition and activates the schedule. Replacing edited recipe fields
requires confirmation. If a reviewed repository is no longer ready, the
portal keeps the draft and requires a new selection. It [checks the target
again before dispatch](diagrams/s15-job-claims.md) and locks the form while
creation is pending. Both creation paths wait for the model lookup. Only
enabled models are offered for new jobs. If none are available, the form
shows **Runtime default** and explains why. If inspection discovers expired
access, the form directs the owner to reconnect. Loading a new catalog never
changes a saved model. **Stale Issue Hygiene** reports only on timestamped
open issues in the supplied repository snapshot.

If a creation response is lost or verification fails after the Git write,
the schedule may already be active. The
[portal](../../src/web/slices/jobs/job-confirmations.ts) keeps the submitted
name, settings, instructions and request ID in memory for that owner and
repository across navigation. A poll or **Sync** can offer **View saved job**.
Opening a same-name job does not dismiss a warning about a blocked write.
An empty job list does not authorize a retry. **Sync** asks the server to
[check the original request](data-model.md#sync-and-ownership). After a full
reload the server can still reconcile a blocked write, but cannot recover
the form. **Retry original request** reuses the submitted inputs, not later
edits. It sends the checked branch head in `If-Match`. A newer head requires
another Sync, even if the change was unrelated. Starting a separate job
requires confirmation and does not submit it.

The [schedule preview](../../src/web/slices/jobs/components/CronSchedulePresets.svelte)
formats the same three occurrences in job and browser time, including each
instant's offset. An identical zone appears once.

In the [job workspace](../../src/web/slices/jobs/JobsPage.svelte), **Last Run** follows
the newest execution. **Last job runs** can pin an older result while the job
continues to update. **Compare with latest** holds both observed executions.
A newer execution offers **Update comparison** without moving the pin.
Output search and copy include both the execution summary
and its report. Search and auto-follow belong to one connection, job and
execution. Publishing and discarding target that execution, not whichever
one happened to finish most recently. Discard requires confirmation and rechecks
the repository, job, execution and pending draft before dispatch. The editor
explains unsupported combinations and the history identifies skipped slots.
Reopening a job restores the newest
instruction version with unsaved edits or a change note. The editor identifies
that version as historical if another version has since been saved. The editor
compares edits with the selected version and restores it on **Discard edits**.
Saving from a historical version creates a new version.

**Run now** uses the latest saved job. If the contract, instructions or change note
has unsaved edits, or the owner is inspecting an older version, the portal
[reviews the last observed definition](../../src/web/slices/jobs/job-confirmations.ts):
repository, branch, instruction version, runtime and output, including any tracking
issue. **Run saved job** leaves the edits in place. The portal rechecks the
selection, access, saved revision and availability after confirmation and after
fetching CSRF. The trigger takes a request ID, not a version lock. If the outcome
is unknown, leaving Jobs and returning does not allow another launch. The portal
keeps the original request ID for that job and connection in session memory.
**Sync** never triggers a run. It cannot release an in-flight request or
substitute another execution for an acknowledged run key. If the response
was lost, check **Last job runs** after a successful Sync. **Run now** then
offers **Retry original request** with the same ID, not a fresh launch.
This can start the saved job if the scheduler has no record of accepting it.
See [manual and scheduled job claims](diagrams/s15-job-claims.md).

## Building blocks

Code across `src/shared/`, `src/server/` and `src/web/` is organized into vertical slices
around a thin acyclic kernel ([ADR 0032](../adr/0032-vertical-slice-architecture-across-shared-server-and-web.md),
enforced by [architecture-rules.ts](../../src/server/core/architecture-rules.ts)).
Each slice's `fence.json` lists the files that others may use, the slices it uses itself and the
tables it owns.
Each type has one definition and one home, enforced by
[type-rules.ts](../../src/server/core/type-rules.ts); see
[where types live](../../CONTRIBUTING.md#where-types-live).

| Code | Responsibility |
|---|---|
| [web/routes](../../src/web/routes/), [web/shell](../../src/web/shell/) and [web/slices](../../src/web/slices/) | SvelteKit page composition and loaders, shared navigation and session state, and feature views and actions respectively ([ADR 0036](../adr/0036-serve-a-static-sveltekit-portal-from-fastify.md)) |
| [server/core/composition](../../src/server/core/composition/) | Managed runtime, portal slice wiring, HTTP route registration, background worker lifecycle, the desktop entry point and [what the desktop app is told](#desktop-messages) |
| [server/core/http](../../src/server/core/http/) | Every route names its [access level](../../src/server/core/http/access.ts) (`public`, `session` or `owner`), or the server doesn't start. It checks the level before it reads the body, and again before a change. One [route builder](../../src/server/core/http/route-builder.ts) validates the input and the reply. The server answers only for its own [host name](../../src/server/core/http/host.ts), and a [page policy](../../src/server/core/http/security-headers.ts) limits what the portal may load |
| [settings](../../src/server/slices/settings/) | Setup, owner binding, instance settings, device authorization and instance identity |
| [updates](../../src/server/slices/updates/) | The check for a newer release: reads `latest.json` about once a day, keeps the answer in memory and tells the owner whether to update and how. It has no table. The portal's [banner](../../src/web/slices/updates/) and [contract](../../src/shared/slices/updates/) belong to it. [Releases and updates](../operations.md#updates-and-releases) describes the [workflow](../../.github/workflows/release.yml) and the scripts that make a release ([ADR 0040](../adr/0040-releases-and-updates-from-github.md)) |
| [identity](../../src/server/slices/identity/) | Sessions, grants, credential vault and Copilot catalog |
| [repo-connectors](../../src/server/slices/repo-connectors/) | Hosted profile metadata, Classic Git host selection, local bindings, tracker and conditional Git writes |
| [repositories](../../src/server/slices/repositories/), [issues](../../src/server/slices/issues/), [pull-requests](../../src/server/slices/pull-requests/) and [artifacts](../../src/server/slices/artifacts/) | Provider reads, Sync, issue drafting/editing, documentation selection, attachments and artifact-branch metadata sync |
| [runs](../../src/server/slices/runs/) and [insights](../../src/server/slices/insights/) | Engine, [runtime phases](../../src/server/slices/runs/runtimes/), unified activity, costs, Insights projections, prompt construction and document validation |
| [agents](../../src/server/slices/agents/), [skills](../../src/server/slices/skills/), [plugins](../../src/server/slices/plugins/) and [mcp-servers](../../src/server/slices/mcp-servers/) | Versioned libraries and guarded tool listing, not execution permissions |
| [server/core/persistence](../../src/server/core/persistence/) | Database schema, migrations, upkeep and instance lock ([database guide](database.md)) |
| [server/core/telemetry](../../src/server/core/telemetry/) and [web/shell/telemetry](../../src/web/shell/telemetry/) | OpenTelemetry, sanitization, NDJSON output and optional OTLP export |

[Server bootstrap](../../src/server/core/bootstrap.ts) checks `OTEL_SDK_DISABLED`
before loading the Node SDK, exporters and HTTP instrumentations. When enabled,
registration still finishes before Fastify loads ([T2](diagrams/t2-telemetry-flow.md)).
The [client entry hook](../../src/web/hooks.client.ts) initializes browser telemetry
before the first layout and route reads. Navigation events use route templates, not raw URLs.
The [branch metadata validators](../../src/shared/slices/artifacts/branch-metadata.ts)
reuse compiled schemas for exact matches without sharing mutable schema bytes
between callers. [Sync](diagrams/s13-artifact-sync.md) recognizes the v53
and v54 run schemas across JSON formatting changes without accepting retired run
values, and upgrades idle branches that still use them.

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
   reads aren't in the [telemetry](../telemetry.md), because they would fill it.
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
until the server is back.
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

- [ADR 0030](../adr/0030-factory-managed-local-sdk-orchestrator.md) describes the
  multi-phase local implementation, including shell tools and bundled role packages.
- The stored Team runs policy and automatic Sync settings exist even though
  [ADR 0011](../adr/0011-one-owner-per-factory-and-every-capability-on.md) directs new
  work away from switches. The single owner grant, persistence for all ordinary drafts,
  and unified factory-wide event hub are proposals, not operational dependencies.
