# Static SvelteKit Portal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the hand-written page router and duplicate initial reads across the portal with SvelteKit, and stop building historical run cards for the navigation bar.

**Architecture:** Vite and SvelteKit build the Svelte client; TypeScript compiles Fastify independently. Both outputs ship together. One Fastify application listener serves the static portal, existing authenticated operations and streams, and a new read-only `GET /api/run-pulse`; no Kit server or proxy runs in production.

**Tech Stack:** Node 24.22.3, npm 12.2.3, TypeScript 6.0.2 plus the existing native compiler, Svelte 5.58.0, Vite 8.3.8, `@sveltejs/vite-plugin-svelte` 7.3.1, `@sveltejs/kit` 3.5.2, `@sveltejs/adapter-static` 4.0.1, Fastify 5, TypeBox, better-sqlite3, Vitest in Node and Chromium, Playwright.

**Spec:** [Approved design](../specs/2026-12-18-sveltekit-static-portal-design.md) and [accepted ADR 0035](../../adr/0035-serve-a-static-sveltekit-portal-from-fastify.md). The owner selected native execution and accepted the decision on 2026-12-18.

## Global Constraints

- Read [AGENTS.md](../../../AGENTS.md), [the architecture](../../architecture/README.md) and [ADR index](../../adr/README.md). Obtain the owner's decision on 0035 before changing the accepted routing policy. Do not edit accepted decision text.
- Keep `/api`, `/auth`, `/healthz`, `/assets`, cookies, CSRF, desktop proxy, workers, vault, SQLite schema and every existing wire contract. No SSR, BFF, service worker, second router, additional data library or feature flag.
- No speculative data or commands. Keep active reads tab-local, invalidate narrowly, abort retired work and reject stale completions. A failed read is not an empty list, confirmed logout or zero credits.
- Preserve existing URLs, design, accessibility, update cadence, guard behavior, telemetry sanitation, draft isolation and merge confirmation. Only Kit's numeric viewport offsets and ordinary router bookkeeping are newly permitted in tab storage.
- Strict types, no barrels, <= 1,000 lines per implementation file and existing tighter architecture limits. Update `.containerignore` in the **same task** as each new, moved or removed input, tests included. Never include generated files.
- Use Git Bash for repository commands. Each commit stages only its listed files and necessary allowlist entries. Check `git diff --cached --check`; append `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>` to each commit. No live provider proofs.
- Keep the two independent 95% lines, statements, functions and branches gates. Do not exclude route wrappers, lower thresholds or replace browser coverage with snapshots.

## Review Focus

1. A finished run has usage inside the week and a matching source outside it: count only attributable credits, never invent a zero or an extra decision (Task 1).
2. A dirty editor intercepts multi-entry Back while another transition arrives: preserve both sides of history and discard at most once (Tasks 3-4).
3. An old response, including 401, arrives after sign-in or access changes: it must not update or retire the new workspace (Task 5).
4. A run changes while its file, activity or PR request is pending: no prior preview, stream or merge confirmation survives (Task 6).
5. Returning to a filtered queue during a delayed refresh restores the correct item without fetching the default filter or serializing private state (Tasks 7-8, 13).

---

## File map and execution order

Paths below use `B = src/server/slices/runs`, `W = src/web`, `H = src/web/shell`,
`S = src/web/slices`, `R = src/web/routes`. Braces enumerate files, not a request
to edit every file under a directory. For each route below, Task 4 creates
`R/<route>/+page.svelte`; the numbered data task adds its sibling `+page.ts` and
passes its typed `data` into the listed existing slice. Keep page-specific code
out of the route files. All route tests live beside the relevant page or in
`R/route-loads.test.ts` (loader contracts) and `H/AppShell.e2e.test.ts` (real navigation).

| Route directory | Target under `S/` | Data task |
| --- | --- | --- |
| `overview` | `overview/OverviewPage.svelte` | 7 |
| `runs`, `runs/[runId=opaque]` | `runs/{RunsPage,RunDetailPage}.svelte` | 6 |
| `issues`, `pull-requests` | `issues/IssuesPage.svelte`, `pull-requests/PullRequestsPage.svelte` | 8 |
| `insights` | `insights/InsightsPage.svelte` | 7 |
| `active-sessions` | `tasks/ActiveSessionsPage.svelte` | 9 |
| `connections`, `connections/[connectionId=opaque]`, `connections/[connectionId=opaque]/[view=workbench]` | `workbench/WorkbenchPage.svelte` | 9 |
| `settings`, `settings/runners` | `settings/SettingsPage.svelte`, `runners/RunnersPage.svelte` | 10 |
| `jobs` | `jobs/JobsPage.svelte` | 11 |
| `settings/agents`, `settings/skills`, `plugins`, `settings/mcp-servers` | `agents/AgentsPage.svelte`, `skills/SkillsPage.svelte`, `plugins/PluginsPage.svelte`, `mcp-servers/McpServersPage.svelte` | 12 |
| `information`, `[...missing=portal]` | `information/InformationPage.svelte`, `H/layout/PlaceholderPage.svelte` | 4, local only |

Tasks 1-2 deliver the new read independently of Kit. Tasks 3-4 replace the router
in a single cutover, retaining current page reads until their individual migrations.
Task 5 establishes session ownership; Task 6 proves the shared route binding. Tasks
7-12 then migrate by feature. Update the route contract tests as each feature lands.
Task 13 verifies the packaged whole. No commit should run both old and new readers
for the same resource. If a cutover fails, retain the previous complete build.

Use these shell functions from the repository root. Each red run below must fail
for the named behavior or the new interface not existing, not missing tooling.
Repeat that command after implementing; all selected cases must pass.

```bash
server() { npm test -- "$@"; }
ui() { npm exec -- vitest run --config vitest.ui.config.ts "$@"; }
browser() { npm run build && npm run test:browser -- "$@"; }
```

Before the first change, verify `node --version` and `npm --version` against
[package.json](../../../package.json). Use the existing toolchain, not the host's
default npm if it differs. Record a baseline from the current portal using the
Task 13 procedure before switching the pulse or build. Use only disposable data.

### Task 1: Project navigation and weekly usage without building the report

**Files:** Modify `src/shared/slices/runs/schemas.ts`, `B/{control-room,reads}.ts`,
`B/store/telemetry-costs-queries.ts`; create `B/pulse.ts`. Test `B/control-room.test.ts`.

**Interfaces:** Consume `runPendingItems`, `durableUsage`, `visibleRuns(requester, true)`
and the existing session/cost row mappers. Produce `RunPulseResponse`,
`RunPulseDto = Static<typeof RunPulseResponse>` and `reads.pulse(requester: Requester): RunPulseDto`.

- [ ] **1. Red:** Extend `fixture` to take an optional `verbose` callback for `openMigratedTestDb`, returning `db` too. Increment a counter only, never log SQL. In the existing three-run fixture add `const p = reads.pulse(alice)` and these assertions:

```ts
expect(Value.Check(RunPulseResponse, p)).toBe(true);
expect(p.uncheckedCount).toBe(1);
expect(p.summary).toEqual({
  runsInFlight: 2, needsYouRuns: 2, needsYouHasDecision: true,
  credits: { measured: 8.8, unmeasuredSessions: 1 },
});
expect(p.runs.map(r => r.runId)).toEqual([workingId, awaitingId]);
expect(p.runs.find(r => r.runId === awaitingId)?.pending?.id).toBe('plan');
```

- [ ] **2. Red:** Add `pulse matches the report across the UTC cutoff` to the existing reused-session case: `expect(reads.pulse(alice).summary.credits).toEqual({ measured: null, unmeasuredSessions: 1 })`. Cover a measured zero, two decisions on one run, denied/unverified connections, mirrored runs and `stopping` with `pending: null`. In `pulse ignores old history`, time only the read with a fixed clock, add 1,000 completed runs with sessions 10 days old via `newRun`, `newSession` and `store.transition` in one transaction, restore the clock, then `expect(after).toEqual(before)` for `{payload, statementCount}`.
- [ ] **3. Run:** `server src/server/slices/runs/control-room.test.ts` fails because `pulse` is absent.
- [ ] **4. Define** the closed TypeBox response and `RunSchemas.runPulse`. Reuse existing primitives. Each row has exactly `runId, repoId, repoName, workItemKey, title, state, pending`; pending is null or `{id, kind, label, since}`. In `control-room.ts` share `periodCredits(start: number, now: number)` returning `{ add(row: ReturnType<typeof durableUsage>[number]): void; result(): ControlRoomSummary['credits'] }` with the overview. Extract `periodStart(range: TimeRange, now: number): number` from the existing bucket calculation. Keep the report's daily and model logic intact.
- [ ] **5. Query** in `B/store/telemetry-costs-queries.ts`: `usageCandidates(requesterId: string, start: number, end: number): {runId: string; connectionId: string}[]` seeks `run_sessions_insights_window` on `coalesce(observed_at,updated_at)` inclusive, joins owner runs, deduplicates and orders by run creation descending then ID. `usageMaterials(runIds: readonly string[]): Iterable<Pick<RunMaterial,'sessions'|'costs'>>` uses two set reads with bound `json_each(?)` IDs, including older siblings. Group in candidate order; preserve session `created_at,rowid` and existing checkpoint ordering. Reuse `toSession` and `toCostCheckpoint`. Test `EXPLAIN QUERY PLAN` contains an indexed window search, not a session table scan.
- [ ] **6. Project** `buildRunPulse(deps: RunReadsDeps, requester: Requester, active: readonly RunRecord[], now: number): RunPulseDto` in `B/pulse.ts`. Use valid grants for both active and candidate reads, checking each distinct candidate connection before hydration. Use existing connection names, fallback and unchecked counts. Read revisions, pieces and sessions only for active decisions; pick the first sorted pending item. Aggregate usage per qualifying run with Task 1's helpers. Call from `createRunReads` with one clock value. Do not invoke `overview`.
- [ ] **7. Verify:** `server src/server/slices/runs/control-room.test.ts src/server/slices/insights/attribution.test.ts` passes, including previously indexed Insights queries. Record the two statement counts and serialized byte lengths.
- [ ] **8. Commit:** `feat(runs): project active decisions and weekly credits for navigation`.

### Task 2: Serve the pulse and retire the shell's full-report request

**Files:** Modify `B/{constants,module,routes}.ts`, `H/{shell-pulse.svelte.ts,AppShell.svelte,layout/ShellActivity.svelte}`.
Test `B/{routes,module}.test.ts`, `H/{shell-pulse,AppShell}.test.ts`, `H/AppShell.e2e.test.ts`.

**Interfaces:** Consume `RunPulseDto` and `reads.pulse` (Task 1). Produce `RunRoutesPort.pulse?: (requester: Requester) => MaybePromise<RunPulseDto>`, `GET /api/run-pulse` and `recordPulse(data: RunPulseDto | null): void`. Keep `ShellPulse` consumers unchanged.

- [ ] **1. Red:** In `routes.test.ts` use `buildTestApp(makePort({pulse}))` and `app.inject`. Assert `expect(res.statusCode).toBe(200)` and `expect(res.headers['cache-control']).toBe('no-store')` with a session; no cookie gives 401, `?repoId=r1` gives 400, absent operation gives 409 and an invalid response gives 500. `GET /api/runs/pulse` still resolves as run detail.
- [ ] **2. Red:** Adapt the existing hidden-tab test on connected Settings. For initial load and one 30-second tick assert `expect(reads(wire, '/api/run-pulse')).toBe(2)` and `expect(reads(wire, '/api/runs?range=7d')).toBe(0)`. Assert one item per actionable run, decision-first/oldest-first ordering, `#pending-` links, partial counts and the current weekly credit label. Test zero connections and stale 401.
- [ ] **3. Run:** `server src/server/slices/runs/routes.test.ts` and `ui shell-pulse.test.ts AppShell.test.ts` expose the missing route and old request.
- [ ] **4. Wire** `RUN_PULSE_ROUTE_PATH` through the existing registrar, read guard, empty query and `sendJson`. Add one `pulse: reads.pulse` binding to `module.ts` (keep it below 500 lines). Check the real module port using its existing fixture.
- [ ] **5. Switch** `loadSummary(session: AbortSignal)` to the pulse. Remove the terminal predicate from `createShellPulse` and its callers. Map `pending` into existing quick links, queue and repository counts; narrow `ShellActivity` to `RunPulseDto['summary']`. Keep account quota separate. Update `reviewedQueue` and shell fixtures; retain full report mocks for actual report consumers.
- [ ] **6. Verify:** Repeat Step 3, `server src/server/slices/runs/module.test.ts`, and `browser --grep 'returns from a reviewed file|returns to the chosen Overview'` pass.
- [ ] **7. Commit:** `feat(web): use the run pulse for global attention`.

### Task 3: Make navigation and queue restoration independent of the history writer

**Files:** Modify `H/{context.ts,AppShell.svelte,routing/navigation.svelte.ts}` and
`S/{information/InformationPage,settings/SettingsPage,runs/RunDetailPage,tasks/ActiveSessionsPage,workbench/WorkbenchPage}.svelte`.
Test `H/{routing/navigation,AppShell}.test.ts` and the corresponding five page tests.

**Interfaces:** Add `PortalEntry = { scope?: string | null; queue?: string }`,
`readonly entry: PortalEntry`, `readonly url: URL` and `replaceView(href: string): void` to `ShellPorts`.
Retain `navigate`, `guardLeave` and `confirmLeave`; retire `locationChanged` after migration.

- [ ] **1. Red:** Add `queue selection is restored through its opaque key` using `shellContext` with an entry unrelated to `history.state`: `expect(saved?.query).toBe('needle')` and `expect(JSON.stringify(entry)).not.toContain('needle')`. Add `a superseded leave answer cannot discard the next editor` using the existing deferred confirmation: `expect(onDiscard).not.toHaveBeenCalled()` after the old answer resolves.
- [ ] **2. Run:** `ui navigation.test.ts AppShell.test.ts InformationPage.test.ts WorkbenchPage.test.ts` exposes direct history access or stale confirmation.
- [ ] **3. Centralize** navigation in the current adapter. Give each queue entry an opaque key **before** a row is followed; `defineQueue` saves the position to `drafts.queues`, not raw history. Separate guard registration, confirm and commit of discard callbacks; a stale answer is invalid once the source entry or owning editor changes.
- [ ] **4. Replace** slice history writes with `replaceView` for tabs, status and Information, and normal portal navigation for workbench links. React to the current address for Back/Forward. Remove per-page `popstate` routers; preserve same-view hashes, focused links, modified clicks and scroll retry after delayed rows. Keep isolated test adapters explicit.
- [ ] **5. Verify:** Repeat Step 2 and `ui RunDetailPage.test.ts ActiveSessionsPage.test.ts SettingsPage.test.ts` pass. The current SPA still serves all pages.
- [ ] **6. Commit:** `refactor(web): centralize portal history and leave decisions`.

### Task 4: Cut over the static build and all routes together

**Files:** Modify `package{,-lock}.json`, `.gitignore`, `vite.config.ts`, `vitest.ui.config.ts`,
`tsconfig{,.web,.build,.test}.json`, `scripts/container-smoke.sh`, `src/server/core/app.ts`,
`H/{AppShell.svelte,context.ts,routing/routes.ts,routing/navigation.svelte.ts,telemetry/bootstrap/instrumentation.ts}`.
Create `tsconfig.server.json`, `W/{app.html,app.d.ts,hooks.ts,hooks.client.ts,params.ts}`,
`R/{+layout.ts,+layout.svelte,+error.svelte}` and the page files in the map. Remove
`W/{index.html,main.ts}`. Replace `W/main.test.ts` with `W/hooks.client.test.ts`.
Test `src/server/core/{app,architecture-rules,tooling-scripts}.test.ts`, `H/{AppShell,AppShell.e2e,routing/navigation,routing/routes,routing/scope,layout/Rail,telemetry/telemetry}.test.ts`.

**Interfaces:** Consume Task 3's shell interface. Produce `describeRoute(id: string | null, params: Readonly<Record<string,string | undefined>>): Route`, `App.PageState` matching `PortalEntry`, `AppShell` with `children: Snippet`, and the static artifact contract. Expose `connectionsCount: number | null`, `copilotCount: number | null` and `signOut(): Promise<void>` on the shell context for the routed children. Keep `railHref`, `settingsSection` and normalized telemetry names.

- [ ] **1. Red:** Test a synthetic `assets/version.json` with `expect(cacheControl).not.toContain('immutable')`, hashed JS with `expect(cacheControl).toContain('immutable')`, and reserved/missing paths with `expect(response.statusCode).toBe(404)`. Require the new template, route root, hooks and generated-type exclusions in the architecture fixture.
- [ ] **2. Red:** Transfer the full URL table from `routes.test.ts` to a built-router test. Include `/setup#crew`, `/statistics`, `/connections/r.1/tasks`, `/connections/github%3A123/issues`, `/runs/run%2Fbad`, malformed escapes and unknown routes. Assert heading, active rail, canonical scope, title, no detail fetch for invalid IDs and `expect(await page.evaluate(() => performance.getEntriesByType('navigation').length)).toBe(1)` across internal links.
- [ ] **3. Run:** `server src/server/core/app.test.ts src/server/core/architecture-rules.test.ts` fails on metadata caching and root inputs. Run the URL cases as a pre-cutover compatibility baseline.
- [ ] **4. Configure** `npm install --save-dev --save-exact --ignore-scripts --strict-peer-deps @sveltejs/kit@3.5.2 @sveltejs/adapter-static@4.0.1`. Use the Kit 3 Vite plugin once, project root at the repository, `files.src: 'src/web'`, `appDir: 'assets'`, `version.pollInterval: 0`, `adapter({pages:'dist/web',assets:'dist/web',fallback:'index.html'})`. Remove the standalone web output cleanup. Keep other build lanes intact. Ignore `/.svelte-kit/`.
- [ ] **5. Isolate types:** Move the current Node `tsconfig.json` to `tsconfig.server.json`, point build/test at it and make the server diagnostic select it. Move the web config to `tsconfig.json` with `extends: ["$app/tsconfig", "./tsconfig.base.json"]`, including `$app/types` alongside current types. Run `svelte-kit sync` before the parallel check and pass the new web config to `run-svelte-check.mjs`. Keep non-web tests independent of Kit. Use the same Kit plugin for UI tests resolving `$app` modules.
- [ ] **6. Create** `app.html` with `%sveltekit.head%`, `%sveltekit.body%` inside `#app`, `data-sveltekit-preload-data="false"` and code-only hover preload. Export `ssr = false`, `prerender = false` and `trailingSlash = 'ignore'` from the root layout module. In `hooks.client.ts`, `init(): void` starts existing telemetry once; sanitize Kit errors. Replace manual mounting and use the existing shell around `{@render children()}`.
- [ ] **7. Route** with Kit 3 `defineParams`: `opaque` returns the validated segment or `undefined`, `workbench` accepts `issues`, `tasks`, `pull-requests`, `runs`, and `portal` excludes reserved first segments. Map aliases from the spec in `hooks.ts` using `reroute` without a redirect. Keep malformed links on a safe not-found path. Key detail by ID. Pass shell counts and sign-out through context to Overview and Settings. Provide retry and guarded reload for chunk errors.
- [ ] **8. Replace** the manual dispatcher, regex page matching and global interception with Kit's selected ID, params and `page.shallow?.url ?? page.url`. Copy readonly URLs before canonicalization. Use `goto` with `replace`, and `shallow: true` only for display state. Use `beforeNavigate` to cancel dirty departures synchronously; let Kit restore the entry. After confirmation, replay the original `delta` once for traversal or the original destination for a link. Guard hard exits natively. In `afterNavigate`, commit discard, record one sanitized navigation and restore focus/scroll. Retain an allowlisted telemetry formatter for early document events, never a raw URL.
- [ ] **9. Verify guards:** Move traversal assertions that require the real router to Playwright. Cancel a multi-step Back, then approve: `expect(historyLengthAfter).toBe(historyLengthBefore)` and `expect(discardCount).toBe(1)` in the guard test. On hide and reload, permit numeric scroll bookkeeping but `expect(serialized).not.toMatch(/needle|private-draft|selected-file/)`. Keep all existing behavioral checks; use a test-only shell harness for isolated mounts, not a shipping legacy router.
- [ ] **10. Package:** Serve only fingerprinted files below `/assets/immutable/` with immutable caching, revalidate version metadata and HTML. Match the synthetic `app.test.ts` fixture to that directory. Update the smoke script to request each distinct entry JS path. Update exact web root checks; encode literal `[` as `[[]` in dynamic route allowlist entries and decode that literal in the equality check. Verify negative controls for unlisted neighbors. No broad route glob.
- [ ] **11. Verify:** `npm ci --ignore-scripts --strict-peer-deps`, `npm run check`, Step 3, `ui AppShell.test.ts navigation.test.ts routes.test.ts scope.test.ts Rail.test.ts telemetry.test.ts hooks.client.test.ts` and `browser AppShell.e2e.test.ts` pass. Check `dist/web/index.html`, route chunks, version metadata and `dist/server/main.js` coexist. Only Fastify serves the built portal.
- [ ] **12. Commit:** `feat(web): serve the file-routed SvelteKit portal from Fastify`.

### Task 5: Give shared reads and the authenticated layout one lifetime

**Files:** Create `H/http/{pending.ts,shared-get.ts,shared-get.test.ts}` and `H/session.ts`;
modify `H/{telemetry/fetch.ts,http/client.ts,AppShell.svelte,shell-pulse.svelte.ts}` and
`R/{+layout.ts,+layout.svelte}`. Test `H/{AppShell,shell-pulse,http/client,telemetry/telemetry}.test.ts`.

**Interfaces:** `Read<T> = (signal: AbortSignal) => Promise<T>`,
`Outcome<T> = {ok:true; value:T} | {ok:false; error:unknown}`,
`Pending<T> = {result: Promise<Outcome<T>>; cancel(): void}`.
Produce `beginRead<T>(read: Read<T>): Pending<T>`, `startSessionReads(): SessionReads`
with independent `Pending` values for `MeDto | null`, `ConnectionsDto`, `CopilotAccountsDto`
and `BuildDto`. The layout returns `{session: SessionReads}`.

- [ ] **1. Red:** Add `one subscriber can leave a shared read`: two calls with different signals, abort the first, `expect(transport).toHaveBeenCalledTimes(1)` and `expect(signal.aborted).toBe(false)` for the transport. Abort the last and expect true. Resolve two live consumers and read both JSON bodies. Different query strings, generations and subsequent requests must not share.
- [ ] **2. Red:** Add `old 401 cannot clear the next owner` and `failed account refresh keeps valid drafts` using deferred responses. After retirement `expect(oldDraft.hasAny()).toBe(false)`; a current 503 must instead leave drafts intact. Confirm a rejected optional catalog does not block the Settings sign-in view.
- [ ] **3. Run:** `ui shared-get.test.ts AppShell.test.ts` fails on missing coordination.
- [ ] **4. Implement** `shareGet(path: string, signal: AbortSignal, read: Read<Response>): Promise<Response>` and `retireReads(): void`. Share only equal, same-origin, plain GETs for owner, connections, accounts, runners and first-page store lists. Key by exact path/query and local generation, clone each consumer's response, remove abort listeners and settle/delete by entry identity. Never coalesce CSRF, setup, POST, stream or custom-header requests here. Keep existing traced transport and catalog POST coordination.
- [ ] **5. Implement** `beginRead` with an owned controller and immediately handled outcomes. On logout, session replacement or access retirement abort old work, advance the local generation and ignore late results. Keep cancellation distinct from errors. Only observed changes in this tab are coordinated. Preserve unrelated settings and retire only affected connection drafts on access loss.
- [ ] **6. Load** `factory:session` in `R/+layout.ts`, consuming `startSessionReads` once. Replace the shell's startup `loadSession()` fetches with these results. Keep badge, build/health, access-check and quota lifetimes independent of page navigation. Start the 10-minute access check once per authenticated lifetime and stop it on sign-out. `refreshSession` invalidates `factory:session` with state preserved, not every active query.
- [ ] **7. Verify:** `ui shared-get.test.ts AppShell.test.ts client.test.ts telemetry.test.ts shell-pulse.test.ts` passes, including zero-connected-repository runner polling and stalled/aborted setup serialization.
- [ ] **8. Commit:** `refactor(web): coordinate layout reads within the active session`.

### Task 6: Bind route reads once and migrate Runs and run detail

**Files:** Create `H/http/{route-read.svelte.ts,route-read.test.ts}`, `R/route-loads.test.ts`
and the Task 6 loaders in the map. Modify their pages, `S/runs/{page-loader.svelte.ts,detail-actions.ts}` and `H/context.ts`.
Test `S/runs/{RunsPage,RunDetailPage,activity-client,components/RunActivityTab}.test.ts`.

**Interfaces:** Consume Task 5 `Read`, `Pending`, `Outcome`. Produce
``bindRouteRead<T>(key: `factory:${string}`, source: () => Pending<T> | Read<T>, apply: (outcome: Outcome<T>) => void | Promise<void>): RouteBinding``
with `readonly pending: boolean`, `readonly signal: AbortSignal` (page lifetime) and
`refresh(): Promise<void>`. Route modules export `load` typed with generated `PageLoad`;
each declares `depends(key)` and returns `{read}`. Pass the live `data.read` prop
through the route, not a destructured one-time snapshot.

- [ ] **1. Red:** `manual refresh beats a pending poll`: start a poll, confirm a command, resolve the new read before the old one, `expect(applied).toEqual(['new'])`. `expect(oldSignal.aborted).toBe(true)` and `expect(binding.signal.aborted).toBe(false)` until leaving the page. Assert refresh resolves only after applying the result.
- [ ] **2. Red:** Navigate from A to B while A's PR, preview and stream are delayed. Assert `expect(streamA.close).toHaveBeenCalledTimes(1)`, `expect(readsForB).toBe(1)`, no old preview or confirmation, and zero merge POSTs. A newer head on the same run also invalidates the open confirmation.
- [ ] **3. Run:** `ui route-read.test.ts RunsPage.test.ts RunDetailPage.test.ts` fails on the missing binding or stale completion.
- [ ] **4. Implement** the binding in a synchronous Svelte lifetime. Consume an eager ticket or start the deferred `Read` once for each new source. Cancel superseded tickets and ignore stale outcomes. `refresh` calls `invalidate(key, true)` then awaits the new binding's application; it must not start a second transport. Skip overlapping timer ticks, never a post-command refresh. Abort the page signal only on disposal. Do not assume Kit gives client loaders an abort signal. In `R/route-loads.test.ts` exercise each real loader with controlled inputs and mount the corresponding route with its result, including failure and retry.
- [ ] **5. Adapt** `createPageLoader` to use the binding while retaining its freshness, 401, deferred, polling, `load(clearData?)`, `markSignedOut()` and `signal` contract. Keep the old entry path only for consumers still to migrate in Tasks 7-8. Inject explicit test reads into isolated mounts; no production fallback to a second initial fetch.
- [ ] **6. Load** `factory:runs` with `beginRead(signal => readRunsOverview('30d', signal))`, and `factory:run` with `beginRead(signal => readRun(params.runId, signal))`. Apply detail before fetching live PR. Keep 30-second buffered list refresh, 8-second visible nonterminal detail refresh, tab-scoped Activity replay/fallback and existing head-bound writes. Update the pulse separately after confirmed actions.
- [ ] **7. Verify:** Repeat Step 3 plus `ui route-loads.test.ts RunActivityTab.test.ts activity-client.test.ts` and `browser --grep 'returns from a reviewed file'`. Require one initial request and no stale stream.
- [ ] **8. Commit:** `feat(web): load runs and run detail through SvelteKit`.

### Task 7: Restore Overview and Insights inputs before reading

**Files:** Task 7 mapped routes and pages; modify `S/runs/control-room-client.ts`; add `S/insights/api.ts`.
Test `S/{overview/OverviewPage,insights/InsightsPage}.test.ts`, `R/route-loads.test.ts`, `H/AppShell.e2e.test.ts`.

**Interfaces:** `readOverview(range: TimeRange, scope: string | null): Read<RunsOverview>` in `S/runs/control-room-client.ts` uses `readRunsOverview`. `readInsights(range: TimeRange, scope: string | null): Read<InsightsSummary>` in the new API module owns the existing timeout. Both use Task 6's deferred binding.

- [ ] **1. Red:** Return from a run to Overview with saved `30d`, stage `Build`, scope `r1`. For requests since Back, `expect(urls).toEqual(['/api/runs?range=30d&repoId=r1'])`. Return to a filtered Insights drawer, let a late poll resolve and `expect(drawerOpen).toBe(true)` until Apply refresh. Preserve the active filter and restart its cursor once.
- [ ] **2. Run:** `ui route-loads.test.ts OverviewPage.test.ts InsightsPage.test.ts` fails on the missing route reads.
- [ ] **3. Implement** `factory:overview` and `factory:insights` loaders returning fresh typed factories for the restored inputs. Bind after scope/queue restoration, not first to the defaults. Keep 30-second timing, request timeout, interaction deferral, selection buffering and the existing plan revision and drill-down guards.
- [ ] **4. Verify:** Repeat Step 2 and `browser --grep 'chosen Overview range|selected Insights contributions|high zoom'` pass.
- [ ] **5. Commit:** `feat(web): load reports from restored scope and filters`.

### Task 8: Load scoped issue and pull-request queues once

**Files:** Task 8 mapped routes and pages; `S/{issues/api.ts,workbench/scope-sync.ts,runs/page-loader.svelte.ts}`;
create `S/pull-requests/api.ts`. Test `S/issues/{IssuesQueue,IssuesSyncAndLaunch,IssuesComposer}.test.ts`,
`S/pull-requests/PullRequestsQueue.test.ts`, `R/route-loads.test.ts`, `H/AppShell.e2e.test.ts`.

**Interfaces:** Use `fetchScopedIssuesSnapshot(scope, view, signal)` and export
`fetchScopedPullsSnapshot(scope: string | null, view: 'active' | 'closed', signal: AbortSignal): Promise<LoadResult<PullsData>>`
with the current `PullsData` and `ScopedPull` moved to the new API module. Return typed factories consuming restored filters as in Task 7.

- [ ] **1. Red:** Add `closed queue restores without an open request`. Delay rows after Back, select another input before completion, `expect(requestedStates).toEqual(['closed'])` and `expect(document.activeElement).toBe(chosenInput)`. Repeat without intervention and assert the old row regains focus. For an in-flight enhancement `expect(aiSignal.aborted).toBe(true)` on leave and only the original draft reappears.
- [ ] **2. Run:** `ui route-loads.test.ts IssuesQueue.test.ts PullRequestsQueue.test.ts IssuesComposer.test.ts` exposes missing lifecycle ownership.
- [ ] **3. Implement** `factory:issues` and `factory:pulls` with `loadScopedSnapshots` and checked connections only. Apply edit reconciliation only to the current snapshot generation. Invalidate cursors on filter changes. Retain all per-source status, automatic recovery, the conditional 4-second tick, and separate related-run reads (`7d` only when needed for issues, `10y` for pulls).
- [ ] **4. Remove** the final legacy mount-fetch branch in `createPageLoader`. Keep drafts, AI cancellation, comment state and distinct issue-publication/run-start receipts. No loader initiates a write.
- [ ] **5. Verify:** Repeat Step 2, `ui IssuesSyncAndLaunch.test.ts` and `browser --grep 'filtered .* disclosure|publishes the composer|Classic Git'` pass.
- [ ] **6. Commit:** `feat(web): restore scoped work queues through route reads`.

### Task 9: Keep alternate entry points first-class

**Files:** Task 9 mapped routes and pages; `S/{tasks/report-read.svelte.ts,runs/components/ActiveRuns.svelte}`;
create `S/workbench/api.ts`. Test `S/{tasks/ActiveSessionsPage,workbench/WorkbenchPage,runs/components/ActiveRuns}.test.ts`, `R/route-loads.test.ts`.

**Interfaces:** `readSessionReport(signal: AbortSignal): Promise<ActiveSessionSummary>` in `report-read.svelte.ts`; `readWorkbench(id: string | null, view: WorkbenchView, closed: boolean, scope: string | null, signal: AbortSignal): Promise<WorkbenchData>` where `WorkbenchData` includes connections, selected ID and the issue/PR snapshot or first `RunsDto` page.

- [ ] **1. Red:** For `/connections/r.1/runs?run=run-1`, `expect(firstActivePageRequests).toBe(1)` and assert the focused row expands. Navigating before a pending Sync poll settles must leave the new repository unchanged. In Active Sessions, changing only `status` must not reload the report; losing access closes details.
- [ ] **2. Run:** `ui route-loads.test.ts WorkbenchPage.test.ts ActiveRuns.test.ts ActiveSessionsPage.test.ts` exposes the duplicate capability/list read.
- [ ] **3. Implement** `factory:workbench` and `factory:active-sessions`. Share the first active page between the capability probe and `ActiveRuns`, preserving retry and cursor behavior. Keep conditional Sync, inline `RunView` polling, launch attempts, cloud status and explicit outcome recording outside the initial reads.
- [ ] **4. Verify:** Repeat Step 2 and `browser --grep 'direct link|alternate entry points'` pass.
- [ ] **5. Commit:** `feat(web): migrate workbench and active session reads`.

### Task 10: Separate Settings and Runners reads from authorization

**Files:** Task 10 mapped routes and pages; `S/settings/{api,types}.ts`, `S/runners/api.ts`, `H/AppShell.e2e.test.ts`.
Test `S/{settings/SettingsPage,runners/RunnersPage,loadouts/DefaultLoadouts}.test.ts`, `H/AppShell.test.ts`, `R/route-loads.test.ts`.

**Interfaces:** `readSettings(session: SessionReads, signal: AbortSignal): Promise<SettingsSnapshot>` composed from setup, optional existing flow, owner and the authorized settings fields. `readRunners(signal)` already returns `Promise<RunnersResponseDto>`.

- [ ] **1. Red:** `hover does not pair or start a flow`: hover before opening Settings, `expect(flowStarts).toBe(0)` and `expect(setupReads).toBe(0)`. On direct signed-out `/setup` expect one setup read and a usable pairing panel. During a delayed runner refresh edit relay settings; `expect(input.value).toBe(unsaved)` and `expect(approvalPosts).toBe(0)` without a pending approval.
- [ ] **2. Run:** `ui route-loads.test.ts SettingsPage.test.ts RunnersPage.test.ts DefaultLoadouts.test.ts` fails for missing route integration.
- [ ] **3. Implement** `factory:settings` and `factory:runners`. Get `session` from `await parent()` in the Settings loader; reuse owner/connections/accounts on initial entry and invalidate the session after identity changes. Read setup through the serialized client and fetch the current flow only when sign-in is available. Keep the conditional defaults, device flow, pairing and catalog POSTs, provisioning polls and sign-out confirmation in their existing lifetimes.
- [ ] **4. Preserve** runner list polling every 10 seconds while visible and rail polling every 30 seconds even with zero repositories. A background list response cannot reset an editor or complete a flow twice. Ensure all timers stop on disposal.
- [ ] **5. Verify:** Repeat Step 2, `ui AppShell.test.ts` and `browser --grep 'hover does not pair|pairing|Classic Git'` pass.
- [ ] **6. Commit:** `feat(web): separate settings and runner reads from authorization`.

### Task 11: Refresh Jobs without replacing the editor

**Files:** Task 11 mapped route and page; test `S/jobs/{JobsPage,JobsPage.e2e}.test.ts` and `R/route-loads.test.ts`.

**Interfaces:** `factory:jobs` returns `Pending<JobsListResponse>` using `listJobs(signal)`. Apply `items` and `repositories` through the existing `applySnapshot` function.

- [ ] **1. Red:** During a 5-second running-job tick with a historical version open, `expect(selectedRunNumber).toBe(pinnedRun)` and assert the edited instructions and change note survive. A second tick during the first read must not issue another GET. `expect(catalogPosts).toBe(initialCatalogPosts)` after polling.
- [ ] **2. Run:** `ui route-loads.test.ts JobsPage.test.ts` fails on uncoordinated reads.
- [ ] **3. Implement** the route ticket and Task 6 binding. Run `loadFactoryCatalogs` separately once per relevant session. Poll only when a job is running. Supersede a pending poll on a confirmed save, sync or branch action. Retain connection-scoped draft keys, drift review and explicit publication.
- [ ] **4. Verify:** Repeat Step 2 and `browser JobsPage.e2e.test.ts` pass.
- [ ] **5. Commit:** `feat(web): preserve job edits across route refreshes`.

### Task 12: Migrate the four customization registers

**Files:** Task 12 mapped routes and pages; `S/{agents,skills,mcp-servers}/api.ts`,
`S/skills/skills-page.test-helper.ts`. Test `S/{agents/AgentsPage,skills/SkillsCatalogAndCreate,skills/SkillsVersionsAndBundle,plugins/PluginsPage,mcp-servers/McpServersPage}.test.ts`, `R/route-loads.test.ts`.

**Interfaces:** `listAgents(cursor: string | undefined, signal: AbortSignal): Promise<AgentPage>`,
`listSkills(archived: boolean, cursor: string | undefined, signal: AbortSignal): Promise<SkillPage>`,
`listMcpServers(archived: boolean, cursor: string | undefined, signal: AbortSignal): Promise<McpServerPage>`.
Reuse `listPlugins({archived, cursor}, signal)` omitting absent keys and preserve tracing context on manual operations.

- [ ] **1. Red:** For each register, assert `expect(firstPageReads).toBe(1)` on entry. Issue a cursor request, change archive mode where available, finish the old request last and assert only the current rows remain. Reopen dirty plugin files after a version change and assert the saved draft and conflict remain visible.
- [ ] **2. Run:** `ui route-loads.test.ts AgentsPage.test.ts SkillsCatalogAndCreate.test.ts SkillsVersionsAndBundle.test.ts PluginsPage.test.ts McpServersPage.test.ts` exposes the missing route ownership.
- [ ] **3. Implement** `factory:agents`, `factory:skills`, `factory:plugins`, `factory:mcp-servers` using the existing store clients. Make first-page query strings identical to equivalent badge reads only when the filters match. Reuse the selected agent brief and plugin version readers; preserve selection on refresh, errors, unsaved guards and explicit secret changes. Never preload tool listing, generation or import.
- [ ] **4. Verify:** Repeat Step 2 and `browser --grep 'generates and edits a skill'` pass. No page has both an initial Kit read and an initial mount fetch.
- [ ] **5. Commit:** `feat(web): load customization registers through their routes`.

### Task 13: Prove the combined release and update the implementation map

**Files:** `H/AppShell.e2e.test.ts`, `R/route-loads.test.ts`, `PRODUCT.md`, `docs/architecture/README.md`,
`docs/architecture/diagrams/{c2-containers,x1-portal-sitemap,s3-poll-event-log-live-update,t2-telemetry-flow}.md`
and `docs/adr/README.md`.

**Interfaces:** Use the existing `reviewedQueue(page)` synthetic browser fixture, the real Fastify distribution and Task 1's fixed-clock test. No product instrumentation or new benchmarking dependency.

- [ ] **1. Baseline before Task 1, repeat here:** On a fresh Chromium context for each run measure `/settings`, `/overview` and `/runs/run-42` with identical synthetic data. Capture the initial and next eligible 30-second request counts, response bytes, loaded JS bytes, time to the expected heading and build wall time. Run three times on the same machine and report medians and cold/warm conditions. Compare actual serialized pulse/report bytes separately from mocked browser totals. Never save bodies, cookies or authenticated traces.
- [ ] **2. Red:** Add `portal read budgets survive navigation and a hidden tab`. On stable connected Settings, after the first read and one tick respectively assert `expect([pulseCount, fullReportCount]).toEqual([1,0])` then `[2,0]`. Default Overview must issue one full seven-day read per eligible refresh, including after a delayed response. Navigate to a run and back; a failed shell read must not present a false zero. Verify the old baseline violates the budgets.
- [ ] **3. Verify** `npm run check`, `npm run coverage` and `browser` pass. Require both 95% gates, the real application startup, signed-out deep links, refresh/retry, scope restoration, approval and file guard cases, jobs and Classic Git. Record failures rather than accepting stale build artifacts.
- [ ] **4. Verify packaging** with `bash scripts/container-smoke.sh podman "$REGISTRY_NPMRC" --browser` on a prepared host and `npm run desktop:smoke -- x86_64-pc-windows-msvc` on Windows (use the [matching target](../../../scripts/desktop-targets.json) elsewhere). Require resolvable dynamic chunks, working reloads, one factory application listener and no Kit server. Record any unavailable platform check explicitly.
- [ ] **5. Document** the actual route tree, layout/loader ownership, session-storage exception, browser bootstrap, pulse vs. Activity transport and unchanged server deployment. Update the ADR index implementation note without promoting a proposal. Run `server src/server/core/architecture-rules.test.ts` and `git diff --check`; both must pass.
- [ ] **6. Commit:** `test(web): verify portal read budgets and document static delivery`. Hand over measured results, exceptions and the previous compatible release for rollback.
