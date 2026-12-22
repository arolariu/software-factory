# Spring Cleaning Wave 2: Retire Legacy Surfaces, Dead Run Internals, and Orphaned Storage

**Date:** 2026-12-21
**Status:** Approved on 2026-12-22, including removal of every old format and automatic upgrades. [Implementation plan](../plans/2026-12-22-spring-cleaning-wave-2.md).
**Base:** `main` at `ebc1d4ad`, after PR #177 merged (schema `v55`, ADR 0037). Facts below were checked at `3112bb43` and compared with the merged result. Artifact schemas still match the ones #177 introduced in `v54`.

## Corrections made while planning

Earlier drafts relied on text searches that missed the following. The rest of this document reflects them.

- **v1 plans are in use.** 37 of 49 stored plan revisions on the owner's instance are v1, including four approved plans behind parked runs (issues #42, #57, #88 and #96, all open).
- **`tasks` contains live code.** Brainstorming, jobs and factory-managed sessions use `readCopilotUsage`; runs use `verifiedCloudSessionUrl`; Runs and Insights share `WithheldRepositorySchema`; the team-run proofs use `CloudEvent`. Move these before deleting the slice.
- **`run_local_session_events` has one reader.** `countRunFindings` counts legacy findings for the per-run cap. The owner's instance has none, and all four runs with legacy events also have unified activity.
- **Cached issue rows contain `taskId`.** The wire schema rejects unknown fields, so removing the field requires cleaning 327 stored rows in the same migration.
- **`add_dependency` is a fifth effect kind nothing reserves.** Retire it with the other four.
- **`GET /api/connections/:id/runs` loses its last consumer** when `ActiveRuns` goes. Remove the endpoint too; starting a run with `POST` on the same path stays.
- **PR #177 pins one canonical v53 schema digest** in `compilePublishedSchema`, not a raw byte digest.

## Automatic upgrades

**Owner decision, 2026-12-22:** remove all legacy support, and upgrade old data automatically when it is found. This section wins where older text below disagrees.

Old data is converted once, at the edge. Everything past that point reads only the current format.

| Old data | Trigger | Result |
|---|---|---|
| v1 plans (37 on the owner's instance) | Portal startup; hydration of a run from another device | Rewritten as strict v2. The approval, feedback, commit and dates do not change, and parked runs can continue. |
| Pre-v2 review verdicts (203) | Same | Piece, round and commit come from the stored row. `criteriaChecks` is empty: a pass or fail result is never invented. |
| Artifact branch with a v1 manifest or a v53/v54 run schema | Branch verification | The newest known record is queued again. That ordinary metadata write upgrades the manifest and schemas. |
| Brainstorm round saved before checkpoints (1) | Migration v56 | Gets a checkpoint, so normal recovery applies. |
| `legacy_portal_claims` (0) | Migration v56 | Each claim becomes the portal identity it would have created at sign-in. The table is dropped. |
| Cached `taskId`, old tasks, console events and settled multi-PR effects | Migration v56 | Cleaned or dropped. Startup already backs up both databases first. |
| `FACTORY_IDENTITY_CONFIG_FILE` | Startup | Ignored with one `LEGACY_IDENTITY_IGNORED` warning. Management mode starts normally. |

v1 plans did not record some v2 fields. The conversion uses neutral values that add no new restriction: `targetPaths` is `**`, verification repeats the first six acceptance checks, and the risk entry says none were recorded. All 37 real plans passed the strict v2 schema in a dry run.

**One case still stops the upgrade:** a retired multi-PR effect with an unknown outcome. It may have changed GitHub, and no remaining code could check it.

**Kept on purpose, because removing them would lose data or publish private text:**

- `legacy_free_text_redacted` keeps guidance written before cross-device sync (33 runs) out of the repository's artifact branch.
- `LEGACY_WORKER_METADATA_PATH` recognizes files in immutable Git history. Without it, valid branches would be reported as changed by someone else.
- Votes on old brainstorm drafts stay labelled as votes on the draft. Relabelling them would misstate what the agents agreed to.
- `schemaVersion: 1` in jobs, work items and snapshots is the current version. `visualstudio.com` URLs and `plugin.json` archives are current external formats.

## Intent and Why

PR #157 retired stale plans, refreshed contributor and portal guides, narrowed `dist/` outputs, and deduplicated shared runtime and store helpers. PR #177 then retired the BYOC runtime (`src-byoc/`, gateway, pairing, runners, and BYOC dispatch) under ADR 0037 and migration `v54`, leaving Software Factory with two execution runtimes (`github_managed` and `factory_managed`).

Underneath those cleanups, the repository still carries several complete pre-Control-Room and pre-v41 legacy surfaces that are no longer part of the product:

- **The single-task and dev-trial slice (`tasks/`, ~6,800 LOC)** plus `/active-sessions`, `/api/tasks*`, `/api/active-sessions`, `/api/unlinked-sessions`, `/api/statistics`, and dev-trial shell scripts. In hosted mode, the single-task launcher is permanently off (team runs replaced single-task dispatch), and the live database has `0` rows in `tasks`.
- **The legacy `/connections/:id/:view` Workbench UI** (`WorkbenchPage.svelte`, `ActiveRuns.svelte`, `RunView.svelte`). None of those routes appear in the navigation rail; they duplicate `/issues`, `/pull-requests`, `/runs`, and `/runs/:runId`.
- **Pre-v41 local console events (`run_local_session_events`).** ADR 0030 rule 21 replaced `/api/runs/:id/console*` with unified `run_activity_events`. No HTTP route reads the old table; production writes it only when the activity sink is absent, which happens only in tests.
- **Unreserved legacy run effect kinds** (`create_session`, `resume_session`, `create_issue`, `link_sub_issue`, `add_dependency`). Only tests reserve them, and the owner's database has no such rows.
- **`legacyPlanV1` plan adaptation.** New plans are v2 only. Stored v1 plans are upgraded (see above).
- **Small leftovers:** unused `type-fest` in `package.json`, compatibility re-export aliases (`copilotReviewWaitMs`, `reconcileDelayMs`, `visualEvidencePrefix`), and the redundant `scripts/build-artifacts.sh` wrapper.

Retiring these surfaces aggressively shrinks the maintenance surface, removes misleading dead endpoints/routes/tables, eliminates cross-slice coupling into `workbench/` and `tasks/`, and makes the shipped architecture match the documentation 1:1.

## Goals

1. **Remove the legacy `tasks` slice and dev-trial scaffolding completely:**
   - Move the four shared pieces listed in the corrections to their consumers, then delete `src/server/slices/tasks/`, `src/shared/slices/tasks/`, `src/web/slices/tasks/`, and `src/web/routes/active-sessions/`.
   - Remove `scripts/check-copilot-cloud.sh` and `scripts/start-copilot-portal-trial.sh`.
   - Remove all `/api/tasks*`, `/api/active-sessions`, `/api/unlinked-sessions`, and `/api/statistics` routes and handlers, plus `tasks` wiring from `src/server/core/composition/` (`portal.ts`, `portal-routes.ts`, `workers.ts`, `management-runtime.ts`, `types.ts`) and `src/server/main.ts`.
   - Remove `runs/reads.ts` `activeSessions()` and `statistics()` projections and `runs/module.ts` forwarding that existed solely for `/api/active-sessions` and `/api/statistics`.
   - Remove the dead `SELECT draft_pr_key AS key FROM tasks ...` lookup in `src/server/slices/repositories/sync.ts` (`save()`) and its matching test cases.
   - Remove dead trial-stripping paths from `Containerfile`, `scripts/package-desktop-sidecar.sh`, `tsconfig.build.json`, and `.containerignore`.
2. **Remove the legacy `/connections/*` Workbench UI while preserving shared queue primitives:**
   - Delete `src/web/routes/connections/` (all `+page.svelte` / `+page.ts` routes), `src/web/slices/workbench/WorkbenchPage.svelte`, `WorkbenchPage.test.ts`, `src/web/slices/workbench/api.ts`, `src/web/slices/runs/components/ActiveRuns.svelte` (and test), and `src/web/slices/runs/components/RunView.svelte` (and test).
   - Remove `'workbench'` and `'active-sessions'` from `PageId`, `WorkbenchView`, `viewTitles`, `routeOf`, `/statistics` from `portalPath`, and the `workbench` matcher from `src/web/params.ts`.
   - Relocate the actively shared queue helpers (`scope-sync.ts`, `queue-filters.svelte.ts`, `queue-inspection.svelte.ts`, and their sync constants from `src/web/slices/workbench/constants.ts`) into `src/web/shell/queue/` (updating all slice imports and retiring `src/web/slices/workbench/` completely).
3. **Purge deprecated run internals, narrow the artifact run schema, and remove shims/unused deps:**
   - Remove `run_local_session_events` write/read/prune code and types across all remaining production files (`supervisor.ts`, `event-bridge.ts`, `client-pool.ts`, `sessions/constants.ts`, `telemetry-costs-queries.ts`, `row-mappers.ts`, `store.ts`, `factory-managed/context.ts`, `persistence/constants.ts`, `runs/constants.ts`), making unified `activityIngest` (`run_activity_events`) the sole local session activity sink.
   - Remove never-reserved legacy run effect kinds (`create_session`, `resume_session`, `create_issue`, `link_sub_issue`, `add_dependency`) from runtime execution (`EFFECT_KINDS`, `effects-runner.ts`, `runs/constants.ts`, `engine/constants.ts`, `engine/reconcile.ts`) **and** narrow `effectKindSchema` in `src/shared/slices/artifacts/branch-metadata.ts`.
   - Extend `compilePublishedSchema` in `src/server/slices/artifacts/github/manifest-ops.ts` to recognize the canonical digests of both the `v53` and `v54` `runs/schema.json` when reading existing artifact branches (compiling against the current narrowed schema without authorizing a wider contract, and upgrading `runs/schema.json` in place on the next ordinary metadata write).
   - Remove `legacyPlanV1` handling outside the upgrade module (`isAdaptableApprovedPlan`, and v1 fallback branches in `plan-v2.ts`, `piece-context.ts`, and `engine/completion.ts`), leaving `plan-v2` as the single plan schema.
   - Remove compatibility re-export aliases (`copilotReviewWaitMs`, `reconcileDelayMs`, `visualEvidencePrefix`) and update callers to import canonical constants directly (`COPILOT_REVIEW_WAIT_MS`, `RECONCILE_DELAY_MS`, `VISUAL_EVIDENCE_PREFIX`).
   - Remove unused `type-fest` from `package.json` and `package-lock.json`.
   - Remove `scripts/build-artifacts.sh` (and its `.containerignore` line); `package.json` already invokes `node scripts/build-artifacts.mjs` directly.
4. **Drop orphaned SQLite tables via one forward-only migration (`v56`):**
   - Append `src/server/core/persistence/migrations/20261222210000-core-retire-legacy-tasks-and-console-events.sql` and register `version: 56` in `migrations.ts`, `.containerignore`, and persistence upgrade tests.
   - Drop tables in FK-safe order (plain `DROP TABLE`; every v55 database has them):
     1. `task_start_options`
     2. `task_starts`
     3. `task_observations`
     4. `task_controls`
     5. `task_sdk_usage`
     6. `tasks`
     7. `run_local_session_events`
   - In the same migration, remove `taskId` from cached issue rows and saved issue-update results, and apply the v56 upgrades listed above.
5. **Update architecture rules, documentation, and diagrams:**
   - Update `src/server/core/architecture-rules.ts` and `architecture-rules.test.ts` (remove `tasks` and `workbench` slice assertions; assert the retired directories do not exist).
   - Update `docs/architecture/README.md`, `docs/architecture/data-model.md`, `docs/architecture/diagrams/` (`c3a`, `e1`, `x1`, `s3`, etc.), `docs/adr/README.md`, `docs/live-proofs.md`, `docs/operations.md`, and any stale references to `tasks`, `/active-sessions`, `/connections/*`, `run_local_session_events`, or `scripts/build-artifacts.sh` across `docs/` and `.impeccable/`.
   - Preserve all 37 ADR numbers and every accepted ADR **Decision** section per ADR 0000 (amend/annotate where appropriate rather than deleting or rewriting accepted decisions).

## Non-Goals

- **No changes to active product slices** (`overview`, `runs` active phases/runtimes, `issues`, `brainstorming`, `pull-requests`, `insights`, `information`, `jobs`, `agents`, `plugins`, `skills`, `mcp-servers`, `repo-connectors`, `repositories`, `artifacts`, `settings`, `identity`).
- **Keep `src/server/slices/identity/copilot-access.ts` and `scripts/check-copilot-access.sh`:** `src/server/slices/runs/proofs/prove-team-runs.ts` imports from `copilot-access.ts`, and `check-copilot-access.sh` is an active live-proof/diagnostic script.
- **Keep the curated `docs/superpowers/specs/` references and unfinished plans** (`2026-12-12-coverage-to-99.md`, `2026-12-17-repo-connectors-ghe-azure-devops.md`), updating only links or paragraphs within them that still point at retired `tasks/` or `workbench/` files.
- **No editing of merged migrations (`v01`–`v55`).** All schema cleanup happens exclusively in forward migration `v56`.
- **No changes to `src-tauri/` features** beyond keeping `scripts/package-desktop-sidecar.sh` free of deleted trial file references.

## Anti-Goals

- **Silent runtime or coverage regression:** Breaking the separate 95% lines/statements/functions/branches gates for server/shared or UI, or leaving broken relative links in `architecture-rules.test.ts`.
- **Orphaned container or desktop sidecar build paths:** Failing `Containerfile` `rm dist/server/...` or `scripts/package-desktop-sidecar.sh` by forgetting to remove references to deleted trial JS files.
- **Partial retirement:** Leaving half-wired `/api/tasks*` routes, dead schema types (`TaskDetailDto`, `StatisticsDto`, `ActiveSessionSummary`), or dead UI tabs behind after dropping their tables.
- **Breaking existing live databases or artifact branches on upgrade:** Migration `v56` must upgrade cleanly from `v55` (including databases containing historical `run_local_session_events` rows), and existing `v53`/`v54` artifact branches must remain readable without manual intervention or spurious `ARTIFACT_BRANCH_DRIFTED` blocks.

## Constraints

- **Forward-only SQLite migrations (ADR 0004, ADR 0021):** Append `v56` in `migrations.ts` array order (after PR #177's `v55`), add `!src/server/core/persistence/migrations/20261222210000-core-retire-legacy-tasks-and-console-events.sql` to `.containerignore`, and update `migrations.test.ts` and `open.test.ts`.
- **ADR governance (ADR 0000):** Preserve all ADR numbers (`0000`–`0037`) and accepted Decision text; record clarifying notes in `## Amendments` and `docs/adr/README.md` (noting ADR 0030 rule 20/21 table drop and ADR 0018/0012 effect cleanup).
- **Exact dependency pins (ADR 0024):** Removing `type-fest` updates `package.json` and `package-lock.json` only — no unrelated package upgrades.
- **Vertical slice boundaries (ADR 0032):** Moving shared queue helpers (`scope-sync.ts`, `queue-filters.svelte.ts`, `queue-inspection.svelte.ts`) into `src/web/shell/queue/` must obey `architecture-rules.ts` (shell may import `shared/`, never `server/` or `web/slices/`).
- **Container allowlist:** Update `.containerignore` for every deleted, moved, and added file so `architecture-rules.test.ts` and `Containerfile` stay in sync.
- **Quality gates:** `npm run check`, `npm test`, `npx vitest run --config vitest.ui.config.ts`, `npm run coverage` (≥95% across both suites), and `npm run build` must all pass.

## Approaches Considered

| Approach | Summary | Trade-offs |
|---|---|---|
| **A — Single aggressive Wave 2 PR *(Chosen)*** | Retire `tasks/` + dev trials, legacy Workbench UI (`/connections/*`, `ActiveRuns`, `RunView`), pre-v41 console events, unreserved run effects (runtime + narrowed artifact schema with `v53`/`v54` read-compat), `legacyPlanV1`, compat aliases, `type-fest`, `build-artifacts.sh`, and drop all 7 dead tables in one `v56` migration + doc sync. | Largest single PR (~10k–13k LOC net removed) and broad test updates (`portal.test.ts`, `AppShell.test.ts`), but completes Wave 2 in one clean, atomic sweep on top of PR #177 with no intermediate half-retired state. |
| **B — Two stacked PRs (2A Surfaces/Schema, 2B Run Internals/Deps/Docs)** | Split UI/slice retirement and table drops into Wave 2A, then clean run internals, `type-fest`, aliases, and docs in Wave 2B. | Smaller per-PR diffs and isolated rollback boundaries, at the cost of two review/merge cycles and temporary duplication across PRs. |
| **C — Code/UI retirement only (dormant tables + URL redirects)** | Remove dead code and UI but keep all 7 SQLite tables and keep thin `/connections/*` + `/active-sessions` redirects. | Zero migration and bookmark-safe URLs, but leaves dead schema and legacy route shims around indefinitely — contrary to the goal of eliminating retired surfaces cleanly. |

**Owner decisions:**
- Selected **Approach A** stacked on top of **PR #177** (`v54` / ADR 0037).
- **PR `origin: 'factory'` tagging in `repositories/sync.ts`:** Drop the dead `tasks` query (preserving today's runtime behavior since `tasks` is empty; do not add a new cross-slice `runs` lookup in Wave 2).
- **Artifact-branch `runs/schema.json`:** Narrow `effectKindSchema` in `src/shared/slices/artifacts/branch-metadata.ts` and extend PR #177's check in `compilePublishedSchema` to accept both `v53` and `v54` schemas for reads until the next ordinary metadata write upgrades `runs/schema.json`.

## Decided Behavior & Boundary Details

1. **Retired URLs return the standard portal `not-found` page (no redirect shims):**
   - `/active-sessions`, `/connections`, `/connections/:id`, `/connections/:id/:view`, and `/statistics` are removed rather than redirected, matching the owner's goal that retired surfaces should no longer exist in the codebase. *(Builder call: keep `/` → `/overview`, `/setup` → `/settings`, and `/settings/{jobs,plugins,factory,copilot,repository}` convenience aliases in `portalPath` since those are active-product aliases, not retired surfaces.)*
2. **Retired HTTP endpoints return standard Fastify `404 NOT_FOUND`:**
   - `/api/tasks*`, `/api/connections/:id/tasks*`, `/api/connections/:id/task-options`, `/api/active-sessions`, `/api/unlinked-sessions`, and `/api/statistics` are completely unregistered.
   - `GET /api/connections/:id/issues/:key` no longer decorates responses with legacy `tasks` launch/session fields (`decorateIssueDetailRow` and any task-only DTO fields on `IssueDetailDto` are removed if exclusively populated by `tasks`).
   - `src/server/slices/repositories/sync.ts` drops the `SELECT draft_pr_key AS key FROM tasks ...` lookup completely.
3. **Run effects schema & `branch-metadata.ts` compatibility:**
   - Remove `create_session`, `resume_session`, `create_issue`, `link_sub_issue` and `add_dependency` from runtime code (`EFFECT_KINDS`, `effects-runner.ts`, `runs/constants.ts`, `engine/constants.ts`, `engine/reconcile.ts`) and from `effectKindSchema` in `src/shared/slices/artifacts/branch-metadata.ts`.
   - Accept the canonical `v53` and `v54` `runs/schema.json` digests in `compilePublishedSchema` (and add a `v54-run-schema.test.json` regression test alongside PR #177's `v53-run-schema.test.json`).
   - Leave historical SQL `CHECK (kind IN (...))` constraints inside merged migrations (`v01`–`v55`) untouched; no `run_effects` table rebuild is needed.
4. **Migration `v56` drops the 7 dead tables cleanly:**
   - `DROP TABLE` for `task_start_options`, `task_starts`, `task_observations`, `task_controls`, `task_sdk_usage`, `tasks`, and `run_local_session_events`.
   - `pruneOldActivityEvents()` in `run-store` / `telemetry-costs-queries.ts` prunes only `run_activity_events` (`level IN (4, 5)`).
5. **Shared queue helpers move to `src/web/shell/queue/`:**
   - Move `scope-sync.ts`, `queue-filters.svelte.ts`, `queue-inspection.svelte.ts`, and the 3 sync constants (`MAX_SNAPSHOT_PAGES`, `SCOPE_SYNC_MAX_WAIT_MS`, `SCOPE_SYNC_POLL_INTERVAL_MS`) into `src/web/shell/queue/`.
   - Delete `src/web/slices/workbench/` completely.
6. **Clean removal of `type-fest` and `scripts/build-artifacts.sh`:**
   - Remove `type-fest` from `package.json` and update `package-lock.json` cleanly.
   - Delete `scripts/build-artifacts.sh` and remove its `.containerignore` entry.

## Left to the Builder

- Exact file split inside `src/web/shell/queue/` (e.g., whether the 3 sync constants live in `src/web/shell/queue/constants.ts` or inline in `scope-sync.ts`, respecting `architecture-rules.ts` file-line and `constants.ts` rules).
- Exact test rewrites in `src/server/core/composition/portal.test.ts`, `portal-routes.test.ts`, `src/web/shell/AppShell.test.ts`, `AppShell.e2e.test.ts`, and `src/server/slices/runs/` tests so coverage remains ≥95% across all four metrics after deleting legacy tests.
- Checking `src/web/shell/ui/status-families.ts` for any task-only status helpers (`taskStatus`) that become unreferenced once `ActiveSessionsPage.svelte` is removed, and pruning them with their tests.
- Updating affected Mermaid diagrams and `docs/architecture/` files and verifying `npm run check`, `npm test`, Chromium UI tests, `npm run coverage`, and `npm run build`.
