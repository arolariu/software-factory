# Spring Cleaning Wave 2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove every retired surface and old data format, and upgrade old data automatically when it is found, without changing how current runs, issues, jobs or brainstorms behave.

**Architecture:** Move the few shared pieces out first, then delete consumers before the things they consume: UI, server slice, run internals, storage. Old data is converted once, by migration v56, at startup or when it arrives from an artifact branch; all other code reads only current formats. Every commit builds and passes its own tests.

**Tech Stack:** Node 24, TypeScript 7, Fastify, SQLite (`better-sqlite3`), Svelte 5, SvelteKit, TypeBox, Vitest, Playwright.

**Spec:** [Spring cleaning wave 2 design](../specs/2026-12-21-spring-cleaning-wave-2-design.md). Read its corrections and "Automatic upgrades" sections first; the latter wins where they disagree.

## Global Constraints

- PR #177 merged as `ebc1d4ad` on 2026-12-22 and added its own v55 migration (`artifact_ownership_holds`). Paths and line references below were checked at the earlier `3112bb43`, so use them as a guide and search for the symbol.
- Since that merge, an invalid snapshot of a run this instance owns puts its artifact branch on an ownership hold. Convert old snapshots before validating them, and never bypass a hold.
- One PR. Migration `v56` only; never edit `v01`–`v55`.
- Server/shared and UI coverage each stay at or above **95%** for lines, statements, functions and branches. PR #177 reports 95.20% server and **95.02% UI branches**, so deleting well-tested code can fail the gate. Add behavior tests to surviving code; do not add exclusions or ignore directives.
- Retired URLs and endpoints get no redirects. They behave exactly like an address that never existed.
- An upgrade never invents review results, changes an approval or its dates, restarts a parked run, or publishes text marked `legacy_free_text_redacted`.
- Upgrades run without a prompt and are safe to repeat. Log counts and IDs only, never plan, verdict or board text.
- Keep `legacy_free_text_redacted`, `LEGACY_WORKER_METADATA_PATH`, draft-vote labels, `copilot-access.ts`, `check-copilot-access.sh`, `prove-team-runs`, and every ADR number and accepted Decision section.
- No dependency upgrades. Remove `type-fest` only.
- **Adding, deleting or moving a file includes its references** in `.containerignore`, `architecture-rules.test.ts` and Markdown links. `npm test -- architecture-rules.test.ts` checks all three; run it before every commit.
- `$ui` below means `npm exec -- vitest run --config vitest.ui.config.ts`.
- End commit messages with `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`.

## Review Focus

1. **Issue rows cached before the upgrade** still contain `taskId`. `/issues` must load without waiting for a sync. (Task 7)
2. **An old bookmark or saved Workbench location** (`/connections/c1/runs?run=x`, the `factory.last-workbench` key) must show "Page not found" with working navigation, not a blank page. (Task 3)
3. **An artifact branch last written by v54** must stay readable and must not be marked as drifted. (Task 6)
4. **An upgrade interrupted halfway**, or a second start, must not convert anything twice or lose an approval. (Task 9)
5. **A factory-managed run that already reported findings** must keep its count and its 20-finding cap. (Task 5)

---

### Task 1: Start from merged main and move shared code out of `tasks`

**Files:**
- Create: `src/server/core/copilot/usage.ts`, `src/server/core/copilot/usage.test.ts`
- Modify: `src/server/slices/runs/session-url.ts`, `src/shared/slices/repositories/schemas.ts`, `src/server/slices/runs/proofs/proof-steps.ts`
- Modify imports: `issues/brainstorming/peer.ts`, `jobs/runtimes/factory-managed.ts`, `runs/runtimes/factory-managed/sessions/client-pool.ts`, `runs/proofs/prove-team-runs.ts` and both proof tests, `src/shared/slices/{insights,runs}/schemas.ts`, and the files inside `tasks/` that use these symbols

**Interfaces:**
- Produces: `readCopilotUsage(raw: unknown): { nanoAiu: number | null; premiumRequests: number | null } | null` in `core/copilot/usage.ts`
- Produces: `WithheldRepositorySchema`, `WithheldRepositoryDto` in `src/shared/slices/repositories/schemas.ts`
- Produces: `export type CloudEvent` in `proof-steps.ts`; `verifiedCloudSessionUrl` in `session-url.ts`

- [ ] **Step 1:** Confirm the branch contains `ebc1d4ad`. Run `npm ci --ignore-scripts --strict-peer-deps`.
- [ ] **Step 2:** Record a baseline: `npm run check`, `npm run coverage`. Save the eight percentages for the PR. Stop and report if `main` is already failing.
- [ ] **Step 3:** Write `usage.test.ts`:

```ts
it('reads complete AI credits and premium requests, and nothing else', () => {
  expect(readCopilotUsage({ aiCreditsStatus: 'complete', totalNanoAiu: 5, totalPremiumRequestCost: 1.5 }))
    .toEqual({ nanoAiu: 5, premiumRequests: 1.5 });
  expect(readCopilotUsage({ aiCreditsStatus: 'partial', totalNanoAiu: 5 })).toBeNull();
  expect(readCopilotUsage({ aiCreditsStatus: 'complete', totalNanoAiu: -1, totalPremiumRequestCost: 2 }))
    .toEqual({ nanoAiu: null, premiumRequests: 2 });
  expect(readCopilotUsage(null)).toBeNull();
});
```

- [ ] **Step 4:** Run `npm test -- core/copilot/usage.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 5:** Move the four symbols unchanged. `WithheldRepositorySchema` keeps `provider` as `names('github', 'azure_devops')`. Update every importer; leave no re-export in `tasks/module.ts`.
- [ ] **Step 6:** Run `npm run check` and `npm test -- core/copilot slices/runs slices/jobs slices/issues slices/tasks src/shared architecture-rules.test.ts`. Expected: PASS. `git grep -nE "slices/tasks|\.\./tasks/" -- src/server/slices src/shared ':!*/slices/tasks/*'` now lists only `runs/reads.ts` and `runs/reads.test.ts`.
- [ ] **Step 7:** Commit: `refactor: move shared Copilot and repository types out of tasks`

### Task 2: Move queue helpers into the shell

**Files:**
- Move: `src/web/slices/workbench/{scope-sync,queue-filters.svelte,queue-inspection.svelte}.ts` to `src/web/shell/queue/`
- Create: `src/web/shell/queue/constants.ts` with `MAX_SNAPSHOT_PAGES = 10`, `SCOPE_SYNC_POLL_INTERVAL_MS = 250`, `SCOPE_SYNC_MAX_WAIT_MS = 20_000`
- Modify: the 23 files under `src/web/slices/` that import them, and `architecture-rules.test.ts`

**Interfaces:**
- Produces: the same exports, from `shell/queue/`. Names and signatures do not change.

- [ ] **Step 1:** In `architecture-rules.test.ts`, change the `workbench/scope-sync.ts` assertion to `src/web/shell/queue/scope-sync.ts`. Run it. Expected: FAIL.
- [ ] **Step 2:** `git mv` the three files and update imports. The shell may import only types from `shared/slices/`.
- [ ] **Step 3:** Run `npm run check`, `npm test -- architecture-rules.test.ts` and `$ui src/web/slices/issues src/web/slices/pull-requests src/web/slices/workbench`. Expected: PASS.
- [ ] **Step 4:** Commit: `refactor(web): move shared queue helpers into the shell`

### Task 3: Remove the Workbench and Active Sessions pages

**Files:**
- Delete: `src/web/routes/{connections,active-sessions}/`, `src/web/slices/{workbench,tasks}/`, `src/web/slices/runs/components/{ActiveRuns,RunView}.svelte` and their tests, `src/web/shell/ui/ReportFrame.svelte`
- Modify: `src/web/shell/routing/{routes,scope}.ts`, `src/web/shell/AppShell.svelte`, `src/web/shell/constants.ts`, `src/web/shell/feedback/{ReloadReview,ShortcutsDialog}.svelte`, `src/web/params.ts`, `src/web/slices/runs/{api,constants,labels}.ts`, `src/web/shell/ui/{status-families,units}.ts`, `src/server/core/http/constants.ts`
- Test: `routes.test.ts`, `scope.test.ts`, `navigation.test.ts`, `commands.test.ts`, `route-loads.test.ts`, `AppShell.test.ts`, `AppShell.e2e.test.ts`, `src/server/core/http/navigation.test.ts`, `RunDetailPage.test.ts`

**Interfaces:**
- Produces: `Route = { page; rail; title; scoped; runId; brainstormId? }` (no `connectionId` or `view`); `RailTargets = { scope: string | null }`

- [ ] **Step 1:** Add to `routes.test.ts`:

```ts
it.each(['/active-sessions', '/statistics', '/connections', '/connections/c1', '/connections/c1/runs', '/connections/c1/tasks'])(
  'treats retired %s as an unknown page', (path) => {
    const url = new URL(path, 'https://factory.example');
    expect(routeOf(url).page).toBe('not-found');
    expect(routeTemplateOf(url)).toBe('/not-found');
  });
```

  In `AppShell.e2e.test.ts`, add `/active-sessions` and `/connections/c1/runs?run=x` to the existing `/missing` case, set `sessionStorage['factory.last-workbench'] = '/connections/c1/issues'` first, and assert the "Page not found" heading and that the **Issues** rail link opens `/issues`. Do not use a connection ID containing a dot here: the server treats unknown dotted paths as missing files and returns JSON.
- [ ] **Step 2:** Run `$ui src/web/shell/routing/routes.test.ts`. Expected: FAIL on all six paths.
- [ ] **Step 3:** Delete the pages. In `routes.ts` remove `WorkbenchView`, `viewTitles`, `views`, `workbenchHref`, `lastConnectionOf`, the `/statistics` alias, both page IDs and their `routeTemplateOf` cases. In `AppShell.svelte` remove the `view`/`target` branch of `applyScope`, the `workbench` clause of `retireLostConnections` and `lastConnectionId`. In `scope.ts` remove the `?repository=` fallback. Remove the `workbench` matcher from `params.ts` and `connections…|active-sessions|statistics` from `PORTAL_PATH_PATTERN`.
- [ ] **Step 4:** Remove what only those pages used: `LAST_WORKBENCH_STORAGE_KEY`, `RUN_VIEW_POLL_MS`, `readRuns`, `usageText`, `taskStatus`, `formatUsage`. Confirm each with `git grep -w <name> -- src`. Keep `resolveRead`, `agentStatus`, `teamRunsSettingsHref` and `MAX_PIECE_REVIEW_ROUNDS`; they have other users.
- [ ] **Step 5:** Before deleting each test, check whether it covers a surviving component through the old page (`RunLaunch` retry receipts, `ConflictRecovery`, `RunDetailPage.test.ts:3629`). Move those assertions to that component's own test. In `architecture-rules.test.ts`, replace the assertions that need the old files with ones that `src/web/slices/workbench` and `src/web/slices/tasks` do not exist.
- [ ] **Step 6:** Run `npm run check`, `npm test -- navigation.test.ts architecture-rules.test.ts`, `$ui`, `npm run build` and `npm run test:browser -- AppShell.e2e.test.ts`. Expected: PASS.
- [ ] **Step 7:** Run `$ui --coverage --testTimeout=15000`. If a metric is below 95%, cover the largest uncovered behaviors in surviving files listed by the report, then rerun.
- [ ] **Step 8:** Commit: `feat(web)!: remove the Workbench and Active Sessions pages`

### Task 4: Remove the `tasks` server slice and trials

**Files:**
- Delete: `src/server/slices/tasks/`, `src/shared/slices/tasks/`, `scripts/{check-copilot-cloud,start-copilot-portal-trial}.sh`
- Modify: `src/server/core/composition/{portal,portal-routes,types,workers,management-runtime}.ts`, `src/server/main.ts`, `src/server/slices/issues/module.ts`, `src/server/slices/repositories/sync.ts`, `src/server/slices/runs/{module,reads,routes,constants}.ts`, `src/shared/slices/runs/schemas.ts`, `architecture-rules.ts`, `Containerfile`, `scripts/package-desktop-sidecar.sh`, `tsconfig.build.json`
- Test: `portal.test.ts`, `portal-routes.test.ts`, `app.test.ts`, `sync.test.ts`, `runs/{reads,module,routes}.test.ts`

**Interfaces:**
- Produces: `GatedEffect` with only `remove` and `close`; `PortalSlicePorts` without `tasks`; `createConfiguredPortal`, `openManagementRuntime` and `startServer` without `launch`, `trialTarget` and `cloudTrial`

- [ ] **Step 1:** Add to `portal-routes.test.ts`, using its existing `cookie` fixture:

```ts
it.each(['/api/active-sessions', '/api/statistics', '/api/unlinked-sessions', '/api/tasks/t',
  '/api/connections/c/tasks', '/api/connections/c/task-options'])('does not serve retired %s', async (url) => {
  expect((await app.inject({ url, headers: { cookie } })).statusCode).toBe(404);
});
```

- [ ] **Step 2:** Run `npm test -- portal-routes.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Delete the slice and wiring. Remove `decorateIssueDetailRow`; issue detail still passes through `decorateIssueRow`, which supplies the run link. In `sync.ts` insert `JSON.stringify(row)` without the `tasks` query. Classic Git rows keep their own `origin`.
- [ ] **Step 4:** Remove `activeSessions` and `statistics` from `runs/reads.ts` and `runs/module.ts`, and the consumerless `GET /api/connections/:id/runs` with `list`, `RunsResponse`, `RunsDto`, `RunQuery` and `RunQueryDto`. Keep the `POST` on that path and the `activeSessions` **count** in `RunsOverviewDto`.
- [ ] **Step 5:** Remove both trial files from the `rm` lists in `Containerfile` and `package-desktop-sidecar.sh`, the trials glob from `tsconfig.build.json` and the `trials/` exception from `architecture-rules.ts`. Replace its fixture at `architecture-rules.test.ts:211` with a `proofs/` path, and assert that `src/server/slices/tasks` and `src/shared/slices/tasks` do not exist.
- [ ] **Step 6:** In `portal.test.ts`, delete tests whose subject is task dispatch, cloud status or the trial. In mixed tests, remove only the task assertions. Do not delete a test because its setup inserted a task.
- [ ] **Step 7:** Run `npm run check`, `npm test`, `npm run build`. Expected: PASS, and `dist/server/slices/tasks` does not exist.
- [ ] **Step 8:** Commit: `feat!: remove single-session tasks and development trials`

### Task 5: Record local session activity in one place

**Files:**
- Modify: `src/server/slices/runs/runtimes/factory-managed/sessions/{types,constants,event-bridge,client-pool,turn-runner,supervisor}.ts`, `runtimes/factory-managed/{context,factory-tools}.ts`, `store/{telemetry-costs-queries,row-mappers,store,constants}.ts`, `runs/{types,constants}.ts`, `engine/completion.ts`
- Test: `sessions/local-sessions.test.ts`, `store/run-store.test.ts`, and the single uses in `conflicts.test.ts`, `pieces.test.ts`, `planning.test.ts`, `snapshot-codec.test.ts`

**Interfaces:**
- Produces: `activityIngest: ActivityIngestPort` **required** by `createLocalSessionSupervisor`
- Produces: `type SupervisorEventKind = 'status' | 'prompt' | 'permission' | 'retry' | 'usage' | 'error'` in `sessions/types.ts`, replacing `LocalSessionEventKind`
- Produces: `ACTIVITY_EVENT_RETENTION_MS = 30 * 86_400_000`, replacing `LOCAL_SESSION_EVENT_RETENTION_MS` and its alias

- [ ] **Step 1:** In `run-store.test.ts`, add `counts findings from unified activity`: insert two `supervisor.status` events with `payload.toolName` `'report_finding'` and one with `'report_progress'`, then expect `store.countRunFindings(runId)` to be `2`. Keep the existing 20-finding cap test in `local-sessions.test.ts`.
- [ ] **Step 2:** In `local-sessions.test.ts`, add one helper that builds the store, bus and `createActivityIngest`. Pass it to every supervisor. Rewrite assertions on `store.localSessionEvents(...)` to `store.activityEvents(...)` with the matching `sdkType`. Delete only tests of the old 500-row cap and `truncated` marker.
- [ ] **Step 3:** Run `npm run check`. Expected: PASS, proving no test still needs the fallback before you remove it.
- [ ] **Step 4:** Make the sink required, then delete every `else`/`!activityIngest` branch that writes `appendLocalSessionEvent`, the store's statements, methods, row types and `BOUNDED_LIFECYCLE_EVENT_KINDS`. `PhaseContext.activityIngest` stays optional; `context.ts` skips the event when it is absent. `countRunFindings` queries `run_activity_events` only. Pruning deletes only unified events with `level >= 4`.
- [ ] **Step 5:** Run `npm run check` and `npm test -- slices/runs`. Expected: PASS. `git grep -nE "[lL]ocalSessionEvent|run_local_session_events" -- src ':!*.sql'` lists only `persistence/constants.ts` and migration tests.
- [ ] **Step 6:** Commit: `refactor(runs): record local sessions only in unified activity`

### Task 6: Retire multi-PR effects and narrow the run snapshot schema

**Files:**
- Create: `src/server/slices/artifacts/v54-run-schema.test.json`
- Modify: `src/shared/slices/artifacts/branch-metadata.ts`, `src/server/slices/artifacts/github/manifest-ops.ts`, `src/server/slices/runs/{constants,effects-runner,types,fake-ports}.ts`, `runs/engine/{constants,reconcile}.ts`, `runs/github/github-port.ts`
- Test: `artifact-github.test.ts`, `effects-runner.test.ts`, `run-effects.test.ts`, `engine.test.ts`, `commands.test.ts`, `runs/module.test.ts`, `run-store.test.ts`, `local-checkpoint.test.ts`, `portal.test.ts:802`

**Interfaces:**
- Produces: `EFFECT_KINDS` = `post_comment`, `assign_copilot`, `unassign_copilot`, `approve_workflow_run`, `request_copilot_review`, `mark_ready`, `merge_pull`, `push_branch`, `create_pull`, `update_pull_body`

- [ ] **Step 1:** **Before editing the schema**, write the `runs` bytes from `getBranchMetadataSchemaArtifacts()` on merged `main` to `v54-run-schema.test.json`.
- [ ] **Step 2:** Run both existing v53 compatibility tests in `artifact-github.test.ts` for `v53` and `v54` with `it.each`. For v54, use a snapshot with a `create_issue` effect as the rejected document and an extra effect kind as the altered schema that must become `drifted`.
- [ ] **Step 3:** Remove the five kinds from `effectKindSchema`. Run `npm test -- artifact-github.test.ts`. Expected: v54 FAILS, v53 passes.
- [ ] **Step 4:** Replace `V53_CANONICAL_RUN_SCHEMA_SHA256` with `PREVIOUS_RUN_SCHEMA_SHA256`, a `ReadonlySet<string>` holding the v53 value and the canonical digest of the new fixture. Rerun. Expected: PASS.
- [ ] **Step 5:** Port tests that use `create_issue` only as a sample effect to `post_comment` with a `comment:` subject. Delete tests whose subject is session creation, sub-issues or dependencies.
- [ ] **Step 6:** Remove the five kinds from `EFFECT_KINDS`, both label maps, `lookup` and the `resume_session` case in failure handling. Remove `issue|sub|dep` from `pieceSubject`, plus `PLANNER_SESSION_EFFECTS`, `PLANNER_WAIT_MS`, the `lapsed` branch, `runner.abandon` (its only caller) and `findIssueByMarker`. Keep the ledger's `effects.abandon`, and keep `isRunPlannerHeld`: any unconfirmed run-wide write can still hold planning. Keep `subIssueIds` and `blockedByIds`: the proofs call them.
- [ ] **Step 7:** Run `npm run check` and `npm test -- slices/runs slices/artifacts src/shared core/composition`. Expected: PASS.
- [ ] **Step 8:** Add the automatic branch upgrade. `VerifiedManifest` checks also report `outdated: boolean`, true for a v1 manifest or a run schema in `PREVIOUS_RUN_SCHEMA_SHA256`. When verification finds an outdated `ready` branch, and it has no ownership hold, call the new `MetadataSyncService.enqueueFormatUpgrade(connectionId: string, userId: string): boolean`. It queues the newest owned run, or otherwise the newest work item, through the existing outbox and returns `false` if there is neither.
- [ ] **Step 9:** Test it in `metadata-sync.test.ts`: v1 manifest, v53 schema and v54 schema each produce one commit containing the current manifest and schemas even when the record itself is unchanged; a second verification queues nothing; drifted branches and empty connections queue nothing. Run `npm test -- slices/artifacts`. Expected: PASS.
- [ ] **Step 10:** Commit: `refactor(runs)!: retire multi-PR effects and upgrade old artifact branches`

### Task 7: Drop the old tables in migration v56

**Files:**
- Create: `src/server/core/persistence/migrations/20261222210000-core-retire-legacy-tasks-and-console-events.sql`
- Modify: `migrations.ts`, `src/server/core/persistence/constants.ts`, `.containerignore`, `src/shared/slices/issues/schemas.ts`, `src/server/slices/repositories/{github,azure-devops}.ts`, `src/server/slices/repo-connectors/local-git/work-items.ts`, `src/server/slices/issues/mutations.ts`
- Test: `migrations.test.ts`, `open.test.ts`, `src/server/slices/repositories/sync.test.ts`, issue fixtures that set `taskId`

**Interfaces:**
- Consumes: Tasks 4–6 (no code uses the tables or kinds)
- Produces: schema version `56`; `IssueRowSchema` without `taskId`

- [ ] **Step 1:** Extend the existing upgrade fixture, migrated to v55, in `migrations.test.ts` and add these cases:
  - `v56 drops retired tables and cleans cached issues`: seed a `run_local_session_events` row, a `work_items` payload `{"key":"7","taskId":null}` and a confirmed `repository_issue_updates.result_json` `{"issue":{"key":"7","taskId":null}}`. After migration, expect version 56, `hasCurrentSchema(db)` true, no foreign-key errors, none of the seven tables, `{"key":"7"}`, `{"issue":{"key":"7"}}`, and the seeded run, session and activity unchanged.
  - `v56 drops old tasks and settled multi-PR effects`: seed a `tasks` row and a `confirmed` and `failed` effect of each retired kind. Expect the upgrade to succeed and those effects to be gone, with a live `post_comment` effect unchanged.
  - `it.each` over each retired kind in state `reserved`, `in_flight` and `uncertain`: expect `migrate` to throw `/Upgrade blocked: .*previous version/`, version to stay 55 and every row to remain.
- [ ] **Step 2:** In `sync.test.ts`, migrate a v55 database with a complete cached issue row including `taskId`, read it through `repositories.issues(...)` and check the result against `IssuesSnapshotResponse`. Run both files. Expected: FAIL.
- [ ] **Step 3:** Write the migration in this order: guard, cleanup, drops.

```sql
CREATE TEMP TABLE retired_effect_checks (
  ok INTEGER CONSTRAINT "Upgrade blocked: reconcile multi-PR writes with the previous version" CHECK (ok)
);
INSERT INTO retired_effect_checks SELECT NOT EXISTS (SELECT 1 FROM run_effects
  WHERE kind IN ('create_session', 'resume_session', 'create_issue', 'link_sub_issue', 'add_dependency')
    AND state IN ('reserved', 'in_flight', 'uncertain'));
DROP TABLE retired_effect_checks;
DELETE FROM run_effects
  WHERE kind IN ('create_session', 'resume_session', 'create_issue', 'link_sub_issue', 'add_dependency');

UPDATE repository_rows SET payload = json_remove(payload, '$.taskId') WHERE source = 'work_items';
UPDATE repository_issue_updates SET result_json = json_remove(result_json, '$.issue.taskId') WHERE result_json IS NOT NULL;
```

  Then `DROP TABLE` `task_start_options`, `task_starts`, `task_observations`, `task_controls`, `task_sdk_usage`, `tasks`, `run_local_session_events`. Leave the `run_effects` CHECK alone.
- [ ] **Step 4:** Register version 56, remove the tables and their indexes from `REQUIRED_SCHEMA_TABLES` and `REQUIRED_SCHEMA_INDEXES`, and remove `taskId` from the issue schema, all three providers and `mutations.ts`. Keep `launch`, because Issues displays its reason. Leave `externalRef.taskId` in Jobs alone; it is a live GitHub task ID.
- [ ] **Step 5:** Run `npm run check` and `npm test`. Expected: PASS.
- [ ] **Step 6:** Rehearse on real data. Run `npm run build`, copy `data/factory.sqlite` to a temporary directory with `better-sqlite3`'s `backup()`, and call `migrate` from `dist/server/core/persistence/migrations.js` on the **copy**. Expected: version 56, run and plan-revision counts unchanged, and every `work_items` payload passing `Value.Check(IssueRowSchema, …)` from `dist/shared/slices/issues/schemas.js`. Delete the copy. Never migrate the live file here.
- [ ] **Step 7:** Commit: `feat(persistence)!: drop retired task and console-event tables`

### Task 8: Upgrade old brainstorms and sign-in data

**Files:**
- Modify: the v56 migration, `persistence/constants.ts`, `issues/brainstorming/round-store.ts`, `src/web/slices/issues/components/BrainstormBoard.svelte`, `identity/store.ts`, `src/server/core/composition/{portal,types,constants,workers}.ts`, `src/server/main.ts`
- Create: `src/server/core/composition/portal.test-helper.ts`
- Test: `migrations.test.ts`, `brainstorming/store.test.ts`, `Brainstorm.test.ts`, `identity/store.test.ts`, `main.test.ts`, `owner-rebind.test.ts`, `portal.test.ts`

**Interfaces:**
- Produces: schema without `legacy_portal_claims`; `startServer` options without `identity`

- [ ] **Step 1:** Add migration tests:
  - A `paused` and a `discussing` board, each with `round > 0` and no checkpoint for that round, get one. Stage is `verdict` when every agent proposed after `guidance_sequence`, otherwise `propose`; existing proposals become `submitted` steps. Boards that already have a checkpoint, a draft for that round, or another state do not change.
  - A claim becomes a `portal:<issuer>` identity with the same user and subject. An existing portal identity is not duplicated or moved to another user.
- [ ] **Step 2:** In `brainstorming/store.test.ts`, migrate a v55 board paused by `DRAFT_TIMEOUT` with all proposals saved. Expect recovery action `review_saved` at stage `verdict`, and that confirming it keeps the proposals. Run these tests. Expected: FAIL.
- [ ] **Step 3:** Add the SQL to v56 before the drops. Use an empty `context_digest`, which never matches a real one, so recovery always asks the agents to review the context again. Drop `legacy_portal_claims` last.
- [ ] **Step 4:** Remove `legacy()` from `round-store.ts`, `incompleteLegacy` from the board, and the claim branches from `identity/store.ts` and `resolvePortalOwnerRequester`. Keep `oldVotes` for the historical draft label.
- [ ] **Step 5:** Move `openIdentityPortal` and `IdentityFiles` into the test helper; only tests use them. Remove `options.identity` and its three failure codes from `main.ts`. When `FACTORY_IDENTITY_CONFIG_FILE` is set, log `LEGACY_IDENTITY_IGNORED` once without the path and continue. Keep the refusal to let setup claim a populated, unowned database.
- [ ] **Step 6:** In `main.test.ts` and `owner-rebind.test.ts`, replace the old failure tests: with the variable set, startup reaches management mode, warns once, never reads the file and does not log its path. An unowned database with users still fails.
- [ ] **Step 7:** Run `npm run check`, `npm test`, and `$ui src/web/slices/issues`. Expected: PASS. Repeat the Task 7 rehearsal on a fresh copy. The one paused board must have a `verdict` checkpoint and five submitted proposals.
- [ ] **Step 8:** Commit: `feat!: upgrade old brainstorms and sign-in data automatically`

### Task 9: Upgrade v1 plans and old verdicts

**Files:**
- Create: `src/server/slices/runs/legacy-upgrade.ts`, `src/server/slices/runs/legacy-upgrade.test.ts`
- Modify: `runs/types.ts`, `runs/module.ts`, `runs/snapshot-hydrator.ts`, `runs/piece-context.ts`, `runs/instructions/plan-v2.ts`, `runs/engine/completion.ts`, `runs/store/{pieces-reviews-queries,lifecycle-queries,store}.ts`
- Test: `snapshot-hydrator.test.ts`, `reads.test.ts`, `engine.test.ts`, the piece tests for both runtimes

**Interfaces:**
- Produces: `upgradePlan(plan: unknown, issueNumber: number): PlanV2 | null`; `null` means neither v1 nor v2
- Produces: `upgradeVerdict(verdict: Verdict | LegacyVerdict, at: { pieceId: string; round: number; headSha: string }): Verdict`
- Produces: `upgradeStoredRuns(store: RunStore, now: () => number): { plans: number; verdicts: number; resumed: number }`
- Produces: `Plan` = `PlanV2`; `Verdict.schemaVersion`, `pieceId`, `round`, `headSha` and `criteriaChecks` required

- [ ] **Step 1:** Write `legacy-upgrade.test.ts`:

```ts
it('turns an approved v1 plan into a strict v2 plan without adding restrictions', () => {
  const plan = upgradePlan(v1Plan, 42)!;
  expect(Value.Check(planDocumentV2Schema, plan)).toBe(true);
  expect(plan).toMatchObject({
    schemaVersion: 2, issueNumber: 42, summary: v1Plan.summary, constraints: [],
    nonGoals: ['Anything outside the approved pieces.'],
    risks: [{ risk: 'The original plan did not record risks.', mitigation: 'Check each piece against its acceptance checks.' }],
  });
  expect(plan.pieces[0]).toMatchObject({ ...v1Plan.pieces[0], targetPaths: ['**'],
    verification: v1Plan.pieces[0]!.acceptanceChecks.slice(0, 6) });
  expect(upgradePlan(plan, 42)).toEqual(plan);
  expect(upgradePlan({ summary: 'broken' }, 42)).toBeNull();
});

it('does not invent review results', () => {
  expect(upgradeVerdict({ verdict: 'approve', findings: [] }, { pieceId: 'one', round: 2, headSha }))
    .toEqual({ schemaVersion: 2, pieceId: 'one', round: 2, headSha, verdict: 'approve', criteriaChecks: [], findings: [] });
});
```

  Also test: `goal` is the first 1,000 characters of the summary; `visualEvidenceRequired` comes from `classifyFrontendWorkItem` on the piece title and scope, as today.
- [ ] **Step 2:** Add store tests: `upgradeStoredRuns` keeps decision, feedback, commit and dates; raises `snapshotVersion` once per owned run and never for a mirrored run; leaves every run state alone except `PLAN_INCOMPATIBLE` GitHub-managed runs whose stored pieces all exist in the upgraded plan, which resume as they do now; returns all zeros on a second call; and leaves an unreadable plan as it is. If one run throws, the others still upgrade and that run is unchanged.
- [ ] **Step 3:** Run `npm test -- legacy-upgrade.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 4:** Implement the module, one transaction per run. Call `upgradeStoredRuns` synchronously in `createRuns` before it returns, so no request or worker sees old rows. The existing startup backfill then publishes the changed snapshots, still omitting text marked `legacy_free_text_redacted`.
- [ ] **Step 5:** Use `upgradePlan` and `upgradeVerdict` in `snapshot-hydrator.ts` before building the bundle; reject a snapshot whose plan returns `null` as `invalid`, which keeps the ownership hold for a run this instance owns. Test that a v1 snapshot of an owned run hydrates without causing a hold. Keep `schemaVersion` **optional** in the published branch schema: older files remain in Git history, and requiring it would mark valid branches as drifted.
- [ ] **Step 6:** Move `legacyPlanV1Schema` into the new module. Remove `isAdaptableApprovedPlan`, the v1 branch of `pieceInstructionContext`, `incompatiblePlanRuns` and its startup loop. Keep `PLAN_INCOMPATIBLE` for unreadable plans, but change its text to "This run's approved plan can't be read. Stop this run and start a new run to replan." in both places.
- [ ] **Step 7:** Test the user-visible result: a parked v1 run continues to its next piece after an upgrade; a completed v1 run's detail and verdicts still load, with no pass/fail checks shown for old verdicts.
- [ ] **Step 8:** Run `npm run check` and `npm test -- slices/runs`. Expected: PASS. On a migrated database copy, `upgradeStoredRuns` returns `{ plans: 37, verdicts: 203, resumed: 0 }`, then all zeros. Issues #42, #57, #88 and #96 keep their attention codes. Counts can change if the owner starts more runs.
- [ ] **Step 9:** Commit: `feat(runs)!: upgrade v1 plans and old verdicts automatically`

### Task 10: Remove aliases and leftovers

**Files:** the files holding the 38 "Backward-compatible alias" exports and their importers, `src/shared/slices/repositories/schemas.ts` (`OperationView`), `src/web/slices/runs/model.ts`, `package.json`, `package-lock.json`, `scripts/build-artifacts.sh`

- [ ] **Step 1:** List them with `git grep -nE -A1 "[Bb]ackward-compatible (camelCase )?alias|Alias preserving legacy" -- src`. Replace every use with the canonical name in the adjacent `{@link}`, then delete the alias. Do the same for `copilotReviewWaitMs`, `reconcileDelayMs` and `visualEvidencePrefix` (canonical names in `runs/constants.ts`). Do not rename anything else.
- [ ] **Step 2:** Remove the `?tab=` fallback from `runDestination` and `runHashDestination`; tabs use the URL fragment. Change its tests to expect Overview.
- [ ] **Step 3:** Run `npm uninstall type-fest --ignore-scripts --registry=https://registry.npmjs.org/`. The lockfile diff must contain only `type-fest`; restore it and edit by hand if anything else moved. Delete `scripts/build-artifacts.sh`.
- [ ] **Step 4:** Run `npm ci --ignore-scripts --strict-peer-deps`, `npm run check`, `npm test`, `$ui` and `npm run build`. Expected: PASS, and the Step 1 search finds nothing.
- [ ] **Step 5:** Commit: `chore: remove compatibility aliases, type-fest and the build wrapper`

### Task 11: Update the documentation

**Files:**
- `docs/architecture/README.md` (lines 21–22, 37, 122, 355–358, 626), `docs/architecture/data-model.md` (31, 35, 68–69, 229), `docs/architecture/runtime-capability-matrix.md` (67)
- Diagrams: `x1` (65–74), `s4` (157), `e1`, `c3a`
- `docs/live-proofs.md` ("Single-session trials" and the wrapper paragraph), `docs/operations.md` (343, upgrade notes), `SUPPORT.md` (24), `GLOSSARY.md` (63)
- `.impeccable/design-full.md` (290), `.impeccable/surfaces/portal.md` (64–71)
- `## Amendments` in ADRs 0004, 0018, 0030 and 0032, plus the owners of any upgraded format; `docs/adr/README.md`; `docs/README.md`

- [ ] **Step 1:** Describe only what remains. Say "Issues" where text said "Issues or Workbench". Do not replace the ordinary word "workbench" in design descriptions, or the "Jobs workbench".
- [ ] **Step 2:** Add dated ADR amendments: 0030 and 0004 record that v56 drops `run_local_session_events`; 0018 records that the five effect kinds are retired; 0032 records that the `tasks` and `workbench` slices are gone and queue helpers live in the shell. Record the automatic upgrades and their exceptions in the ADR that owns each format; find it through the ADR index. Leave Decision text untouched.
- [ ] **Step 3:** In `operations.md`, document v56: startup backs up both databases under `backups/` and upgrades old data automatically; `UPGRADE_BLOCKED` means a multi-PR write has an unknown outcome; rollback means restoring both files from that backup. Replace the `FACTORY_IDENTITY_CONFIG_FILE` warning at line 21.
- [ ] **Step 4:** Run `git grep -nEi "active-sessions|/connections/:id/(tasks|runs|issues)|ActiveSessionsPage|WorkbenchPage|run_local_session_events|build-artifacts\.sh|copilot-portal-trial|check-copilot-cloud|slices/tasks" -- '*.md' .impeccable`. Every hit must be an ADR, a dated design's historical text, or a real `/api/connections/:id/...` endpoint.
- [ ] **Step 5:** Move lasting details into the guides, then delete this plan and its design, following `docs/README.md`.
- [ ] **Step 6:** Run `npm test -- architecture-rules.test.ts`. Commit: `docs: describe the portal without retired surfaces`

### Task 12: Verify the branch and open the PR

- [ ] **Step 1:** Run `npm run check`, `npm run coverage`, `npm run build`, `npm run test:browser`. All must pass. On Windows, rerun only Git-heavy timeouts with `--maxWorkers=2 --testTimeout=120000` and report them.
- [ ] **Step 2:** Run `bash scripts/container-smoke.sh podman "$npm_config_path"` and `npm run desktop:smoke -- x86_64-pc-windows-msvc`. Both packaging lists changed, and unit tests do not prove them. If a tool is unavailable, say so in the PR.
- [ ] **Step 3:** Push and open a PR with the repository template: what was removed, baseline and final coverage, what is upgraded automatically, what still blocks an upgrade, and the backup location. Do not merge without the owner.
- [ ] **Step 4:** After the merge, and only when the owner asks to update port 3000: stop the server, start the new build, confirm the new `backups/pre-migration-v…-to-v56-…` directory holds both databases, then check `/issues`, `/pull-requests`, `/runs`, a completed factory-managed run's Activity tab, one of the parked v1 runs, the paused brainstorm and `/active-sessions` in the signed-in portal.

## Found but not included

- **`prove-team-runs` is partly unusable.** Several of its proofs stop with "Cloud sessions are no longer supported", and it is the only remaining user of the sub-issue and dependency calls. The approved design keeps it, so repairing or removing it needs a separate decision.
- **`filing` and other multi-PR states** remain in the run vocabulary. Removing them would change stored rows and the snapshot schema again.
