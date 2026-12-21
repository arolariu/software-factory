# SvelteKit for the static Software Factory portal

**Date:** 2026-12-18

**Status:** Implemented (PR #174); approved by the owner on 2026-12-18. [Archived implementation plan](https://github.com/arolariu/software-factory/blob/eec6606ef2e7887cc8785803c2f3680f5182f7f1/docs/superpowers/plans/2026-12-18-sveltekit-static-portal.md).

**Decision:** [Accepted ADR 0036](../../adr/0036-serve-a-static-sveltekit-portal-from-fastify.md)

## Intent

Keep one factory application server and make a page easier to add, read and refresh.
Today [AppShell](../../../src/web/shell/AppShell.svelte) selects pages, imports chunks,
manages history and coordinates account state. The shell and Overview can independently
ask for the same seven-day report. The [report read](../../../src/server/slices/runs/reads.ts)
loads every visible run and reads its pieces, revisions, sessions, costs and conflict
stage even when only the navigation badges are on screen. The reporting window limits
some calculations, not the set of run cards.

The owner chose a static SvelteKit portal, file-based routing **and** data loading across
the whole portal, one additional lightweight Fastify read, and normal window scrolling
with Kit's numeric restoration metadata. The goal is less hand-written coordination
and less work for navigation, not a different interface or a promised latency gain.
The implementation choices below are proposals, not additional owner decisions.

## Approaches

1. **Keep the custom SPA and optimize its requests.** Smallest change; would fix the
   cost of the badges but leave routing, chunk loading and page lifetimes to us.
2. **Static SvelteKit served by Fastify (selected).** SvelteKit builds on Svelte 5.
   Its router and universal loaders run in the browser. We keep the server, desktop
   packaging and same-origin session. We pay for migrating navigation and tests;
   the initial page still needs JavaScript and authenticated reads.
3. **Render pages in the Fastify process with a Kit Node handler.** Could include
   initial data in HTML for remote users. It would require a second request handling
   model, browser-only code changes and server rendering tests. A separate backend
   for the frontend would add another hop without a second client to serve.

Within option 2, moving only routes, or piloting a few page loads and leaving two
indefinite refresh conventions, was not selected. Keep verification incremental but
finish every route. Coordinating requests in the browser alone would still require
the complete report on Settings; the owner chose a narrow server read as well.

## One release, two build outputs

| Stage | Responsibilities |
| --- | --- |
| `npm run build` | Vite with SvelteKit and `adapter-static` writes `dist/web/index.html` and `dist/web/assets/`. TypeScript independently emits the server and shared code under `dist/`. Keep [artifact assembly](../../../scripts/build-artifacts.mjs) after both succeed. Neither build cleans the other's output. |
| Application startup | The existing [Node entry point](../../../src/server/main.ts) locks storage, migrates, boots Fastify, binds one listener and starts workers. No Vite or SvelteKit server starts. The [desktop sidecar](../../../src/server/slices/settings/desktop-sidecar.ts) starts the same server behind its existing native proxy. Existing native processes and agent runtimes are not new frontend servers. |
| Direct visit to `/runs/42` | Fastify serves the SPA entry for a page navigation. The browser loads the route and calls the same origin's `/api/runs/42`. Subsequent in-app navigation needs no document reload. Live activity still connects to Fastify. |

Use exact development pins `@sveltejs/kit` **3.5.2** and `@sveltejs/adapter-static`
**4.0.1**. Registry metadata fits the existing Svelte 5.58.0, Vite 8.3.8, plugin 7.3.1,
Node 24.22.3 and TypeScript 6 package. Verify with npm 12.2.3 and strict peers; do not
change the separate native compiler or relax checks to get an install. Kit 3 config
belongs in the Vite plugin, not `svelte.config.js`. Use the repository root as the
project root and `files.src: 'src/web'` to preserve the existing tier. This supported
but deprecated override avoids moving unrelated code into a new workspace.

- Root layout: `ssr = false`, no prerendering of owner data, pathname routing, client
  resolution. Use `appDir: 'assets'`, static output `dist/web` and a single `index.html`
  fallback. There is no competing prerendered home page. Do not copy an arbitrary
  public directory or publish the intermediate `.svelte-kit` server build.
- Keep [Fastify's navigation predicate](../../../src/server/core/http/navigation.ts).
  Only fingerprinted assets receive long immutable caching. Revalidate HTML and
  exclude `assets/version.json` from immutable caching. Set Kit's interval to zero;
  its focus checks can still occur. Preserve the factory build notification,
  retry affordance and unsaved-work protection on reload or chunk failure.
  `/api`, `/auth`, `/healthz`, `/assets` and their errors never become SPA pages.
- Run `svelte-kit sync` explicitly before diagnostics from a clean, scripts-disabled
  install. Use Kit's `$app/tsconfig` and `$app/types` for the web project only.
  Keep strict server/test/build projects isolated from browser globals. Keep the
  generated types and caches outside `src`, out of Git and out of the release.
- Keep the container input allowlist exact. Dynamic route names contain literal
  brackets, which are glob syntax. Encode them for the container matcher, compare
  decoded literal paths in the architecture test and verify an actual image build.
  Check all entry chunks, not a smoke test that assumes one script tag.

## Route ownership

`src/web/routes/` is the composition point. Its root `+layout.svelte` retains one
shell around the routed child. Route modules import slice pages and their read
functions; business behavior, models, editors and styles stay in `src/web/slices/`.
Keep [shell context](../../../src/web/shell/context.ts) for shared UI operations,
not a second route dispatcher. Move browser telemetry startup to `hooks.client.ts`
before the first reads. Remove the manual mount, page import switch, click interceptor
and independent history writer. Update the [architecture checks](../../../src/server/core/architecture-rules.test.ts)
to recognize the new entry files without weakening dependency or file-size rules.

| Route family | Initial reads and refresh ownership |
| --- | --- |
| Root layout | Build, owner, Copilot accounts, connections and shared counts. Keep the frame usable while optional reads fail. Load the global run summary only with connections. Keep runner availability independent of repository count. |
| `/overview`, `/runs` | The existing full report with the selected range and scope on Overview, and the unscoped 30-day report on Runs. Preserve selection, buffered updates and cross-scope attention. Fetch a plan only for the selected revision. |
| `/runs/[runId]` | Run detail first; live PR data is separate and revision-bound. Files and activity load when inspected. Key the view by run ID so drafts, file previews, timers and confirmations cannot cross runs. |
| `/issues`, `/pull-requests` | Checked connections and scoped snapshots, retaining stale, withheld, syncing, failed and truncated sources. Preserve issue edit reconciliation, automatic Sync eligibility and paging. Keep existing seven-day collision and ten-year PR linkage reads where needed; the badge response is not a replacement. |
| `/insights` | Summary for the selected range and repository. Retain the timeout, focused inspection pause, Apply refresh, filters, signed cursors and separate drill-down lifetime. |
| `/jobs` | Job list and repository status. Update running jobs without overwriting a pinned execution or an instruction/contract draft. Load catalogs separately from the job list. |
| `/settings` | Setup status and current device flow as applicable, including signed-out entry. Fetch owner-only settings, defaults, connections and runner information under existing preconditions. Do not restart a device flow or clear a dirty editor on refresh. |
| `/settings/agents`, `/settings/skills`, `/plugins`, `/settings/mcp-servers` | First list for the actual filter, then selected content, versions, edits and subsequent cursors under the slice's control. Preserve conflicts and version-specific drafts. |
| `/settings/runners` | Initial list, gateway and relay settings. Keep list refresh separate from the pairing countdown and Copilot approval flow. |
| `/active-sessions`, `/connections`, `/connections/[connectionId]`, `/connections/[connectionId]/[view]` | Active Sessions report or selected workbench repository, its issue/PR snapshot or active runs. Reuse matching reads, preserve `state`, status and run selection, and stop superseded Sync polling. |
| `/information`, unknown page | Local content only. Keep published `record`, `short` and fragment links, plus the signed-out not-found experience. No synthetic API call. |

Preserve all [existing URL cases](../../../src/web/shell/routing/routes.test.ts).
Use a pure universal `reroute` hook for aliases (`/`, `/statistics`, `/setup`,
`/settings/{factory,copilot,repository,jobs,plugins}`) without adding history entries.
Keep workbench `tasks` as an issues alias. Use Kit 3 parameter matchers in `params.ts`
and the shared opaque ID pattern; reject malformed encodings, encoded slashes and
unknown views before any run or connection read. Preserve trailing slashes, dotted
and encoded IDs, legacy `?repository=`, Settings tab aliases and run fragments.
Keep titles, rail metadata, canonical link helpers and low-cardinality telemetry
templates. They describe Kit's selected route; they do not match pages independently.

## Data and refresh lifecycle

1. **One owner per read.** Use client-only universal `+layout.ts` and `+page.ts`
   loaders with generated types. Each delegates to its slice's typed read module.
   Start independent safe reads in parallel, not behind a chain of unrelated layout
   calls. Return handled pending results so the page can show its existing loading
   state. A failed optional read must not block sign-in or erase the shell.
2. **Restored state before fetching.** Kit's load event is not component context.
   When the right query depends on an in-memory queue bookmark, editor or scope,
   return a typed read operation from the loader. Its route binding supplies the
   restored inputs and starts it once on activation, not a default read followed by
   a corrected one. Other pages start the read in `load` itself. Remove the old
   mount-time fetch in the same change. Do not mirror private inputs into URLs.
3. **One refresh path.** Declare named dependencies with `depends`, for example
   `factory:session`, `factory:issues` and `factory:run`. After confirmed commands,
   access changes or a manual refresh, invalidate only the relevant active reads,
   keeping history state. A timer reuses the same read, not a second fetch loop.
   Polling badges must never invalidate the entire layout or child page. Retain
   immediate, explicit refresh after a write even if an older poll is pending.
4. **Bound shared work.** Reuse the [HTTP client](../../../src/web/shell/http/client.ts)
   and [traced transport](../../../src/web/shell/telemetry/fetch.ts). Share identical
   concurrent bootstrap GETs by session/access generation and exact request including
   query. Do not share response bodies that can only be consumed once. A subscriber
   leaving must not abort another's read. Drop settled work; no persistent cache.
   Explicitly own abort signals and stale-response tickets; Kit invalidation alone
   does not cancel our transport. Late successes and failures cannot change another
   route, scope, session or newer refresh.
5. **Independent live work.** Preserve the online global 30-second check even in
   background tabs; runner badge every 30 seconds while visible, runner list every
   10 seconds while visible. Preserve the existing per-page timing and eligibility:
   Overview/Runs/Insights 30 seconds, run detail 8 seconds, conditional issue/PR
   recovery 4 seconds, running jobs 5 seconds. Respect current interaction pauses,
   visibility and no-overlap rules. Retain per-run Activity SSE with sequence
   resumption, deduplication and polling fallback; no global stream. Dispose readers,
   timers and subscriptions with their owner.
6. **Reads are not commands.** Preload route code only. No data preload on hover.
   No automatic replay of POSTs in a loader, invalidation or retry. Keep serialized
   setup/CSRF fetches, catalog POSTs, access checks, Sync recovery, pairing and
   device-flow completion in their existing authorized workflows, not speculative
   route loads. Preserve receipts, merge confirmation, reviewed-head checks and
   Fastify's session, Origin, CSRF and TypeBox validation.

## A small, authorized global read

Add `GET /api/run-pulse` in the runs slice. This path does not shadow a legal run ID
under `/api/runs/:id`. No parameters or request body. Use the same read guard,
closed TypeBox schemas, `no-store` response and problem handling as the report.
Leave `/api/runs` and all existing response contracts unchanged.

| Field | Contract |
| --- | --- |
| `uncheckedCount` | Number of connections with unchecked access; preserve the lower-bound indicator. |
| `summary` | `runsInFlight`, `needsYouRuns`, `needsYouHasDecision`, and `credits: { measured: number or null, unmeasuredSessions: number }`. Global, never narrowed by the selected repository. |
| `runs` | Only visible nonterminal runs, in existing order. Each has `runId`, `repoId`, `repoName`, `workItemKey`, `title`, `state` and `pending` (null or the first `{ id, kind, label, since }` in decision-first, oldest-first order). No plan, note, URL, review, session, transcript or activity payloads. |

Use the same requester and valid-access filter as the overview, including mirrored
runs and `stopping` semantics. Count a run with multiple pending items once. Reuse
[runPendingItems](../../../src/server/slices/runs/control-room.ts) and shared summary
rules; do not infer decisions from states in the browser. Use active-only selection
for item details. Never call the full overview and discard fields afterwards.

Weekly credits are **not** active-only. At one captured `now`, use the seven UTC
calendar buckets of the existing report. Select candidate runs through the session
time window index on `coalesce(observed_at, updated_at)` under the same access
checks. Include finished runs with relevant sessions. For each candidate use all
necessary sibling sessions and checkpoints, including older contributors, before
applying the cutoff. Share [durable usage](../../../src/server/slices/runs/usage.ts)
and the report's period-selection, rounding and unmeasured-count rules. Do not sum
raw checkpoint rows or equate unknown with zero. Use set-based reads for this
window; no per-historical-run detail lookups, new tables or migrations.

## Navigation and recovery

- Kit owns history. Through a single shell navigation adapter use normal links,
  `goto`, `beforeNavigate` and `afterNavigate`. Use shallow replacements for
  display-only state, not a repository change that needs a new read. Preserve
  real browser behavior for modified clicks, targets, downloads, external and
  reserved server links. Do not install another global click or `popstate` router.
- On a dirty navigation cancel synchronously, leave the original entry intact and
  ask once. On approval replay only that still-current destination (the original
  delta for Back/Forward) with a single-use authorization. Discard only on
  committed departure. Cancellation, failure or a superseded prompt must not
  truncate history or drop edits. Use native unload protection for hard exits.
- Retain repository scope, the opaque queue return key and normal Kit bookkeeping.
  The owner permits Kit to save numeric viewport offsets in `sessionStorage`.
  Keep actual queue filters, selections, drafts, search text, paths and evidence
  in memory only. No Kit snapshots of private state. Restore the original row
  and scroll after asynchronous data arrives; never steal focus after interaction.
- Confirmed logout or owner change retires all buffers. Losing access revokes
  affected drafts and shared queues immediately without discarding unrelated
  settings. A malformed or failed account read is not proof of logout. Save the
  current issue draft and cancel its AI request together on departure. Never
  restore a stale enhancement or a prior owner's data.
- Generations are local to this tab, as with today's access checks. Rotate them
  on a refresh that replaces a session or observes an access transition. Do not
  share pending reads across tabs. Fastify checks each request independently;
  the portal reacts to a change elsewhere when it observes it, not at the instant
  another tab signs out. No cross-tab messaging or new session identifiers.
- Keep existing [trust rules](../../architecture/threat-model.md) and sanitized
  telemetry. No raw navigation URLs, query strings, private data or errors in
  diagnostics. Keep only one navigation event per completed transition.

## Acceptance and limits

- Compare the new read with the seven-day overview on the same clock and synthetic
  records. Cover permissions, multiple pending items, mirrored/stopping runs, no
  connections, finished usage, reused sessions across the cutoff, zero and unknowns.
  With fixed active runs and recent sessions, adding 1,000 older finished runs
  must not change the payload or increase the number of SQL statements. Check
  the window query plan. This bounds lookups, not total SQLite execution time.
- In a connected Settings visit, initial load and the next eligible badge tick
  each issue one pulse and **zero** full run reports. Default Overview issues one
  full seven-day report per load, not one from the page and one from the shell.
  Verify counts under slow reads, navigation, sign-out and access changes. Record
  transferred JSON bytes, first-load JS, timings and build time before/after;
  separate measured results from estimates.
- Test real built routes through Fastify in Chromium, including direct visits,
  guarded traversal, hash-only navigation, keyboard focus, session expiry, offline
  recovery, draft isolation and hidden-tab storage. Keep colocated tests, both
  independent 95% coverage gates, container and native sidecar smoke checks.
- No redesign, SSR, BFF, second data library, service worker, feature flags, new
  credentials, storage engine changes or runtime behavior changes. Ship one
  compatible build, not two live routers. Roll back by redeploying the prior
  complete artifact; no data downgrade is needed for this proposal.
- Left to the builder: helper names, internal file splits, test fixtures and exact
  SQL formulation within these constraints. Update the implementation map, X1,
  S3 and other affected diagrams with the implementation, not as shipped today.

## References

[Archived portal design](https://github.com/arolariu/software-factory/blob/e228187ca63431185861c5408e6a2648e1c68736/docs/superpowers/specs/2026-12-15-portal-production-proof-design.md) ·
[Archived navigation and draft behavior](https://github.com/arolariu/software-factory/blob/eec6606ef2e7887cc8785803c2f3680f5182f7f1/docs/superpowers/specs/2026-12-17-svelte5-frontend-qol-design.md) ·
[Archived vertical slices design](https://github.com/arolariu/software-factory/blob/e228187ca63431185861c5408e6a2648e1c68736/docs/superpowers/specs/2026-12-16-vertical-slice-architecture-design.md) ·
[SvelteKit 3 changes](https://svelte.dev/docs/kit/migrating-to-sveltekit-3) ·
[Universal loads](https://svelte.dev/docs/kit/load) ·
[Navigation](https://svelte.dev/docs/kit/$app-navigation) ·
[Client history persistence](https://github.com/sveltejs/kit/blob/%40sveltejs%2Fkit%403.5.2/packages/kit/src/runtime/client/client.js#L685)
