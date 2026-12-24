# Runs in tables: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Store the lists of a run in tables, and let the database itself protect confirmed writes and mark changed runs for publishing.

**Architecture:** One migration, v58, moves six JSON columns to five child tables, adds four generated columns and adds triggers. The run store reads and writes the tables behind its current functions, so no caller, API or published file changes. The code that raised `snapshot_version` by hand goes.

**Tech stack:** SQLite through better-sqlite3, TypeScript, Vitest.

**Spec:** [SQLite data layer](../specs/2026-12-24-sqlite-data-layer-design.md), section "PR 2: runs"

## Global constraints

- Node 24.22.3. No new dependency.
- Never edit `migrations/20261224120000-core-one-schema.sql` or `fixtures/v56.sql`: both are merged.
- The schema file and the migration must lead to the same schema. New columns go after the last one and before the table's own constraints.
- Every table is `STRICT`. Child tables have a composite primary key and `WITHOUT ROWID`. Lists keep their order in `ordinal`, which starts at 1.
- Nothing readable is rejected: a dependency's target has no foreign key, and a closed pull request may appear twice.
- Published snapshots and API responses stay byte for byte the same. The upgrade must not change any `snapshot_version`.
- No secrets, prompts or stored text in errors, logs or test output.
- Never write to the owner's live data folder.

## Changes to the design

1. **An upgrade is one transaction.** The design says that the first step stays when the second is blocked, and that three texts must then change. With all pending steps in one transaction, a blocked upgrade really changes nothing. The texts stay as they are, and the previous version keeps working.
2. **Triggers also cover `run_effects`.** Writes to GitHub are part of a snapshot, but changing one doesn't raise the version today. The callers detect that and raise it themselves (`versionBumped`). That workaround goes.

## Review focus

1. **Upgrading from v56 when only v58 is blocked:** the database stays at v56 and the v56 build still opens it. Task 1.
2. **A snapshot from another installation that names a missing piece or repeats a closed pull request:** it loads and reads back the same. Task 2.
3. **The heartbeat of a local turn:** it changes neither its history nor its skills. Task 2.
4. **A finished takeover:** the run counts as published and isn't published again at once. Task 4.
5. **Polling an agent that has nothing new:** the run isn't published again. Task 4.

---

### Task 1: One transaction for the whole upgrade

**Files:**
- Modify: `src/server/core/persistence/migrations.ts`
- Test: `src/server/core/persistence/migrations.test.ts`

**Interfaces:**
- Produces: `migrate(db, steps?)` with the same signature. It applies all pending steps or none.

- [ ] **Step 1: Replace the test** `keeps earlier steps when a later one fails, and rolls that one back` with `changes nothing when a later step fails`. It uses the same two steps on `openV56TestDb()` and asserts:

  ```ts
  const before = db.serialize();
  expect(() => migrate(db, steps)).toThrow('no such table');
  expect(db.serialize().equals(before)).toBe(true);
  expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  ```

  Add a case in which step 58 breaks a constraint. It expects an `UpgradeBlockedError` with `version: 58` and version 56 afterwards.
- [ ] **Step 2: Run it.** `npx vitest run src/server/core/persistence/migrations.test.ts`. Expected: both fail with version 57.
- [ ] **Step 3: Put the loop over the pending steps inside one immediate transaction.** Check foreign keys and set `user_version` after each step, as now. Correct the comments that say "each step is atomic".
- [ ] **Step 4: Run it again.** Expected: pass.
- [ ] **Step 5: Commit** `feat(core): upgrade the database in one transaction`.

### Task 2: Lists in tables

**Files:**
- Create: `src/server/core/persistence/migrations/20261224210000-runs-lists-and-rules.sql`
- Modify: `src/server/core/persistence/schema/runs.sql`, `src/server/core/persistence/migrations.ts` (version 58), `src/server/slices/runs/fence.json`
- Modify: `src/server/slices/runs/store/row-mappers.ts`, `pieces-reviews-queries.ts`, `conflicts-takeover-queries.ts`, `telemetry-costs-queries.ts`
- Modify: `src/server/core/type-rules.baseline.test.json` (fewer unchecked reads), `docs/architecture/database.md` (its test must pass in every commit)
- Test: `src/server/core/persistence/migrations.test.ts`, `src/server/slices/runs/store/run-store.test.ts`

**Interfaces:**
- Produces these tables:

  | Table | Columns, key first |
  |---|---|
  | `run_piece_checks` | `run_id`, `piece_id`, `ordinal`; `text` |
  | `run_piece_dependencies` | `run_id`, `piece_id`, `ordinal`; `depends_on_piece_id` |
  | `run_piece_closed_pulls` | `run_id`, `piece_id`, `ordinal`; `number`, `url` |
  | `run_local_turn_statuses` | `session_row_id`, `ordinal`; `status`, `changed_at`, `note` (may be empty) |
  | `run_local_turn_assets` | `session_row_id`, `kind` (`skill` or `script`), `ordinal`; `name` |

  The first three refer to `run_pieces(run_id, piece_id)`, the others to `run_local_turns(session_row_id)`, all with `ON DELETE CASCADE`. `status` has no `CHECK` list, because its type in the code is any text.
- Produces: `toPiece(row, { acceptanceChecks, dependsOn })` and `toLocalTurn(row, { statusHistory, agentSkills, agentScripts })`; `agentNames(items, basenameOnly?): string[]` replaces `serializeAgentList` and keeps its limits.
- The functions of the run store keep their names, parameters and results.

- [ ] **Step 1: Write the upgrade tests** in a new `describe('v58')`:
  - `moves every list to its table, in order`: from the fixture, `run_piece_checks` holds `['stream-rows', 1, 'Memory stays flat']`, `['stream-rows', 2, 'Empty files work']` and `['page-results', 1, 'A page has at most 100 rows']`. The dependency, the closed pull request 5, the two statuses of `session-c` (the second with the note `Plan written.`), its skill and its script are there too.
  - `stops at a list of the wrong shape and names its table`, with `it.each`. Each sets one column of the fixture and expects an `UpgradeBlockedError` with `version: 58` and that table: checks `[5]`, `"text"` and `{}`; dependencies `[null]`; closed pull requests `[{"number":"5","url":"u"}]` and `[7]`; history `[{"status":"queued"}]` and `[{"status":"queued","at":1,"note":5}]`; skills `[["a"]]`.
  - Change `keeps every row and value it moves` to leave out the six columns, which the first test covers.
- [ ] **Step 2: Write the store tests:**
  - `reads back lists in order, with a missing piece and a repeated pull request`: hydrate a run whose piece depends on `gone` and lists closed pull request 5 twice. `pieces()` and `closedPrs()` return exactly that, and hydrating a newer snapshot with shorter lists leaves no old entries.
  - `records a closed pull request once`: two calls to `appendClosedPr` with the same number leave one row, and a second number comes after the first.
  - `keeps the history and skills of a turn when only its heartbeat changes`: after `updateLocalTurn(id, { heartbeatAt: 5 })` the lists are equal, and `total_changes()` rose by exactly 1.
  - `keeps the last 32 status changes`: 40 entries in, the last 32 out, in order.
- [ ] **Step 3: Run both files.** Expected: they fail because the tables don't exist.
- [ ] **Step 4: Write the schema and the migration.** The migration creates each table, copies with `json_each`, then drops the column with `ALTER TABLE … DROP COLUMN`. SQLite turns the number 5 into the text `'5'` in a `TEXT` column, so copy only values of the right JSON type and leave anything else empty for `NOT NULL` to reject:

  ```sql
  INSERT INTO run_piece_checks (run_id, piece_id, ordinal, text)
    SELECT p.run_id, p.piece_id, e.key + 1, CASE e.type WHEN 'text' THEN e.value END
    FROM run_pieces p, json_each(p.acceptance_checks) e WHERE json_type(p.acceptance_checks) = 'array'
    UNION ALL
    SELECT run_id, piece_id, 1, NULL FROM run_pieces WHERE json_type(acceptance_checks) <> 'array';
  ```

  Every other list follows this pattern. A wrong optional `note` has no `NOT NULL` to stop it, so leave `status` empty in that case.
- [ ] **Step 5: Change the store.** Each piece and each turn reads its lists with prepared statements by key. `updateLocalTurn` replaces a list only if the patch contains it. `appendClosedPr` inserts `coalesce(max(ordinal), 0) + 1` unless the number is there, and then sets the piece's `updated_at`, as now.
- [ ] **Step 6: Run** `npx vitest run src/server/core src/server/slices/runs` and `npm run check`. Expected: pass.
- [ ] **Step 7: Commit** `refactor(runs)!: store lists in tables`.

### Task 3: Generated columns and retired write kinds

**Files:**
- Modify: `schema/runs.sql`, the v58 migration, `src/server/slices/runs/store/constants.ts`, `lifecycle-queries.ts`, `telemetry-costs-queries.ts`
- Test: `src/server/core/persistence/migrations.test.ts`

**Interfaces:**
- Produces these `VIRTUAL` columns:

  | Column | Definition |
  |---|---|
  | `runs.terminal` | `INTEGER NOT NULL`, `state IN ('completed', 'rejected', 'stopped', 'failed')` |
  | `run_plan_revisions.schema_version`, `run_review_rounds.schema_version` | `INTEGER`, `plan_json ->> '$.schemaVersion'` and `verdict_json ->> '$.schemaVersion'` |
  | `run_review_rounds.has_criteria_checks` | `INTEGER NOT NULL`, `verdict_json ->> '$.criteriaChecks' IS NOT NULL` |
  | `run_activity_events.tool_name` | `TEXT`, `payload_json ->> '$.toolName'` |

- `NONTERMINAL_RUN_SQL` becomes `'terminal=0'`.

- [ ] **Step 1: Write the tests** in `describe('v58')`:
  - `knows which runs have finished`: for every value of `RUN_STATES`, `terminal` equals `Number(isTerminal(state))`.
  - `reads the version of plans and verdicts`: 2 for the fixture's plan, empty for a plan without a version, and `has_criteria_checks` is 1, 0 and 0 for a verdict with checks, one without and no verdict.
  - `refuses write kinds that no longer exist`: inserting a `create_session` effect fails, and every value of `EFFECT_KINDS` succeeds.
- [ ] **Step 2: Run them.** Expected: they fail with `no such column`, and the insert of `create_session` succeeds.
- [ ] **Step 3: Extend the schema and the migration.**
  - Add the columns with `ALTER TABLE … ADD COLUMN`.
  - Recreate `one_active_run_per_issue`, `runs_due` and `runs_pending_activity_finalization` with `terminal` in place of the lists of states. The first keeps `state <> 'stopping'`.
  - Rebuild `run_effects` with the ten kinds of `EFFECT_KINDS`, keeping `seq`.
- [ ] **Step 4: Use the columns** in every statement of the run store that lists the finished states or calls `json_extract` on a plan, a verdict or a payload. Afterwards `rg "json_extract|'completed'" src/server/slices/runs/store --glob "!*.test.ts"` finds no such statement.
- [ ] **Step 5: Run** `npx vitest run src/server/core src/server/slices/runs`. The statement test proves that the three indexes are still used. Expected: pass.
- [ ] **Step 6: Commit** `refactor(runs): derive run facts in the database`.

### Task 4: Rules that the database enforces

**Files:**
- Modify: `schema/runs.sql`, the v58 migration
- Modify: `store/store.ts`, `row-mappers.ts`, `pieces-reviews-queries.ts`, `conflicts-takeover-queries.ts`, `telemetry-costs-queries.ts`, `lifecycle-queries.ts`, `legacy-upgrade.ts`, `module.ts`
- Modify: `engine/types.ts`, `engine/reconcile.ts`, `engine/completion.ts`, `commands/commands.ts`, `commands/start.ts`, `commands/decisions-and-actions.ts`
- Modify: `docs/architecture/database.md`, `src/server/core/persistence/database-guide.test.ts`
- Create: `src/server/slices/runs/store/snapshot-triggers.test.ts`
- Test: `store/run-effects.test.ts`, `store/run-store.test.ts`, `module.test.ts`, `engine/engine.test.ts`, `legacy-upgrade.test.ts`

**Interfaces:**
- Produces: trigger `run_effects_confirmed_final`. It rejects an update that takes a confirmed effect to another state, with the message `a confirmed write is final`.
- Produces: triggers `snapshot_<table>_insert`, `_update` and `_delete` for the twelve tables that a snapshot contains apart from `runs`: `run_plan_revisions`, `run_pieces`, `run_piece_checks`, `run_piece_dependencies`, `run_piece_closed_pulls`, `run_sessions`, `run_review_rounds`, `run_cost_checkpoints`, `run_conflict_stages`, `run_conflict_attempts`, `run_effects` and `run_activity`. Each has this form:

  ```sql
  CREATE TRIGGER snapshot_run_piece_checks_update AFTER UPDATE ON run_piece_checks
    WHEN (OLD.piece_id, OLD.ordinal, OLD.text) IS NOT (NEW.piece_id, NEW.ordinal, NEW.text)
    BEGIN UPDATE runs SET snapshot_version = snapshot_version + 1 WHERE id = NEW.run_id AND sync_mode = 'owned'; END;
  ```

  The comparison lists every column except `run_id`, generated ones, `updated_at`, `observed_at`, `seq`, `run_activity.id` and `run_effects.connection_generation`.
- Removes: `touchOwnedSnapshotVersion`, `bumpSnapshotVersion` and `versionBumped`.
- Statements that change `runs` itself keep raising the version themselves.

- [ ] **Step 1: Write `snapshot-triggers.test.ts`.** It uses the migrated fixture with every run set to `owned`, foreign keys off and `ignore_check_constraints` on.
  - `raises the version for every published column`: for each of the twelve tables and each stored column, change one row and compare the version before and after. The columns that leave it unchanged must be exactly the exceptions listed above. A column added later therefore fails the test until someone decides.
  - `raises the version for every new and deleted row`.
  - `leaves a mirrored run alone`: the same changes with `sync_mode = 'mirrored'`.
  - `leaves the version alone for data that a snapshot doesn't contain`: `run_activity_events`, `run_local_turns`, `run_workspaces`, `run_requests` and `run_defaults`.
- [ ] **Step 2: Write the other tests:**
  - `run-effects.test.ts`, `never takes a confirmed write back`: an `UPDATE` to `failed` throws `a confirmed write is final`, and one that keeps `confirmed` works.
  - `migrations.test.ts`, `gives no run a new snapshot version`: the versions of all runs are equal before and after `migrate`.
  - `run-store.test.ts`, `starts clean after a takeover`: `claimTakeover` on a factory-managed run with an active session, an uncertain write and guidance to clear leaves `snapshotVersion` and `syncedSnapshotVersion` at the claimed version.
  - `module.test.ts`, `publishes only what changed`: a run whose version equals its synced version is not queued. After `effects.reserve` it is.
- [ ] **Step 3: Run them.** Expected: the trigger tests fail because no trigger exists. The takeover test passes now and guards step 5.
- [ ] **Step 4: Add the triggers** to the schema and to the end of the migration, after all copies.
- [ ] **Step 5: Remove the code they replace.**
  - Delete the touch calls and the comparisons that only served them. `updatePiece` keeps the one that decides whether to record a check result.
  - `claimTakeover` updates sessions, blockers, effects, guidance and activity first and claims the run last, so that the triggers still see a mirrored run.
  - `upgradeRun` no longer raises the version, because rewriting a plan or verdict does.
  - `publishRunChange` queues the run if it is new or `snapshotVersion > syncedSnapshotVersion`. It still announces a changed state to the work item.
- [ ] **Step 6: Update tests that expect an exact version** after several changes. Assert that it rose, unless the number is the point of the test. Don't loosen a test that expects *no* change.
- [ ] **Step 7: Describe the triggers in the guide.** Extend `database-guide.test.ts` so that one row may cover the 36 `snapshot_*` triggers together if it names all twelve tables. Leave out one table and see it fail, then complete the row.
- [ ] **Step 8: Run** `npx vitest run src/server` and `npm run check`. Expected: pass.
- [ ] **Step 9: Commit** `feat(runs): let the database mark changed runs and protect confirmed writes`.

### Task 5: Documentation

**Files:**
- Modify: `docs/architecture/database.md`, `docs/architecture/data-model.md`, `docs/architecture/diagrams/` (E1, and any diagram that shows the version being raised), `docs/operations.md`, `docs/superpowers/specs/2026-12-24-sqlite-data-layer-design.md`, `docs/adr/0038-one-schema-and-upgrades-from-v56.md` (References only)
- Delete: `docs/superpowers/plans/2026-12-24-sqlite-one-schema.md`, because that work is merged

- [ ] **Step 1: Complete the guide.** Tasks 2 and 4 already changed its lists. Add the generated columns with their purpose. In the step-by-step part, say that an upgrade is one transaction, that a column on a published run table must be added to its update trigger, and that a copy from JSON must reject values that SQLite would convert.
- [ ] **Step 2: Update the rest.** The operations guide says v58 and what happens to a list of the wrong shape. The design records the two changes named at the top of this plan.
- [ ] **Step 3: Run** `npx vitest run src/server/core/architecture-rules.test.ts src/server/core/persistence/database-guide.test.ts`. Expected: pass.
- [ ] **Step 4: Commit** `docs: describe run tables and triggers`.

### Task 6: Rehearse, check and open the pull request

- [ ] **Step 1: Rehearse on a copy** of the owner's `factory.sqlite`, made with the backup API from a read-only connection. Before the upgrade, read with a build of `main`. Compare digests of every run snapshot, run page and local turn, and every `snapshot_version`. All must be equal. Print only counts, digests and times. Delete the copy and confirm that it is gone.
- [ ] **Step 2: Measure** on that copy, before and after: opening a run, one page of activity, and `updateSession`, `updatePiece` and one effect from reserve to confirm. A read may not be more than 10% slower. A write may not pass 5 ms at the 95th percentile.
- [ ] **Step 3: Run the full checks:** `npm run check`, `npm run coverage:server`, `npm run coverage:web`, `npm run build`, `npm run test:browser`, and the container and desktop smoke tests. All pass.
- [ ] **Step 4: One independent review** of the whole branch. Fix what matters, each with a failing test first.
- [ ] **Step 5: Merge `main`, then open the pull request** with the repository's template. At the top, name the v58 upgrade and that an older build can't open the database afterwards.
- [ ] **Step 6: Review rounds,** as for the last pull requests: own review, Copilot code review at maximum effort and an @copilot review. Up to five rounds, or until nothing important is left.
