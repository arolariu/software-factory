# One schema, strict types and upkeep: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the 56 migrations with one readable schema at v57, with strict types, safe
connection settings, automatic upkeep, checked statements and a tested guide.

**Architecture:** SQL files under `core/persistence/schema/`, one per owning slice, create new databases.
Migrations only bring a v56 or later database to the same result, and a test compares the two. A
recorder collects every prepared statement, so tests can check it against the schema.

**Tech stack:** Node 24.22.3, better-sqlite3 (SQLite 3.54.1), TypeScript, Vitest, Bash, Rust (desktop messages only).

**Spec:** [SQLite data layer](../specs/2026-12-24-sqlite-data-layer-design.md), PR 1 only. PRs 2 to 4 each get their own
plan once the one before is merged.

## Global constraints

- No new dependency. Plain SQL through prepared statements (ADR 0004).
- `OLDEST_UPGRADABLE_VERSION` is `56`. `SCHEMA_VERSION` ends at `57`.
- No change to API responses, artifact files or the vault, except that `ToolListing.source` disappears.
- SQL never reads the clock.
- Never log or print a stored value. Table names, column names and counts are fine.
- Never edit, migrate or start a server on `C:\Users\aolariu\source\repos\software-factory\data`. Rehearse on a copy (Task 9).
- Do not stop the server on port 3000.
- New types need one definition and no unused exports. The type-rules baseline may only shrink.
- Coverage stays at 95% on all four metrics for both suites. Server tests: `npx vitest run <file>`.
- Every commit ends with `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`.

## Review focus

1. **A database copied from a desktop install at v29** must be refused with a message a person can act on, and stay byte-identical. *(Task 2)*
2. **A second process is writing** (`register-local-repo`) when upkeep runs: the server keeps running and upkeep is retried. *(Task 4)*
3. **An interrupted first start** leaves an empty or half-made file: the next start creates the schema normally. *(Task 2)*
4. **A stored value of the wrong type** stops the upgrade, names the table, changes nothing and never prints the value. *(Task 3)*
5. **Two rows saved in the same millisecond** keep their order after the upgrade and `VACUUM`. *(Task 3)*

## Files

| File | Responsibility |
|---|---|
| `src/server/core/persistence/schema/<slice>.sql` (12 new) | Tables, indexes, triggers and views of one slice |
| `src/server/core/persistence/schema.ts` (new) | Create the schema, describe a database, compare |
| `src/server/core/persistence/migrations.ts` | Version numbers, upgrade rules, runner |
| `src/server/core/persistence/upkeep.ts` (new) | Statistics and free space |
| `src/server/core/persistence/fixtures/v56.sql` (new) | One frozen v56 database with synthetic rows |
| `src/server/core/persistence/statements.test-helper.ts` (new) | Record prepared statements and find `prepare` calls |
| `docs/architecture/database.md` (new) | The guide |

Slices and their schema files: `agents`, `artifacts`, `identity`, `issues`, `jobs`, `mcp-servers`, `plugins`,
`repo-connectors`, `repositories`, `runs`, `settings`, `skills`. Owners follow the table in
[data-model.md](../../architecture/data-model.md#application-tables). `repositories`, `repo_connections`
and `connection_access` belong to `identity`.

---

### Task 1: Freeze a v56 database

It has to exist before the migrations are deleted.

**Files:**
- Create: `src/server/core/persistence/fixtures/v56.sql`
- Modify: `src/server/core/persistence/test-db.test-helper.ts`
- Test: `src/server/core/persistence/v56-fixture.test.ts`

**Interfaces:**
- Produces: `openV56TestDb(path?: string): SQLite.Database`. In memory without a path, through
  `openDatabase` with one. `foreign_keys` is on and `user_version` is 56.

- [ ] **Step 1: Write the failing test**

```ts
it('is the schema the 56 migrations produce', () => {
  const migrated = openTestDbAtVersion(56);
  expect(objectsOf(openV56TestDb())).toEqual(objectsOf(migrated)); // name → sql from sqlite_schema
});
it('has a row in every table and no broken reference', () => {
  const db = openV56TestDb();
  for (const table of tablesOf(db)) expect(count(db, table), table).toBeGreaterThan(0);
  expect(db.pragma('foreign_key_check')).toEqual([]);
});
```

The first test is deleted in Task 2, with the migrations.

- [ ] **Step 2: Run it.** `npx vitest run src/server/core/persistence/v56-fixture.test.ts` fails: `openV56TestDb` is not defined.
- [ ] **Step 3: Generate the schema part** with a throwaway script (don't commit it): run the 56 migrations in memory and write
  each `sqlite_schema.sql`, tables first. End the file with `PRAGMA user_version = 56;`.
- [ ] **Step 4: Write the rows by hand**, all synthetic. Besides one row per table, include:
  - two rows each in `run_sessions`, `run_effects`, `run_local_turns` and `mcp_tool_listings` with the **same** time, where the
    later row has the alphabetically smaller key;
  - an accepted listing with `source = 'listed'` for one MCP server, and only an accepted `'runner'` listing for another. Insert
    the `'runner'` row before its triggers are created;
  - one owned, one mirrored and one finished run; one row in `identity_retired_credentials`.
- [ ] **Step 5: Run it again.** Both tests pass. Also run `npx vitest run src/server/core/source-files.test.ts`.
- [ ] **Step 6: Commit:** `test: freeze a v56 database`

---

### Task 2: Create databases from one schema

No schema change yet: the version stays 56.

**Files:**
- Create: `src/server/core/persistence/schema.ts`, the 12 files in `schema/`
- Rewrite: `src/server/core/persistence/migrations.ts`, `migrations.test.ts`
- Delete: every file in `migrations/`, `openTestDbAtVersion`, and in `constants.ts` the two `REQUIRED_SCHEMA_*` lists,
  `BACKFILL_SANITIZE_BATCH_SIZE` and `DEFAULT_ACTIVITY_EVENT_TITLE`
- Modify: `src/server/main.ts:79-118,226-260,395-412`, `src/server/slices/settings/desktop-sidecar.ts:20-35`,
  `src-tauri/supervisor/src/readiness.rs`, `src-tauri/app/src/main.rs:25-110`, both Rust `tests.rs`,
  `scripts/build-artifacts.mjs:66-73`, `src/server/core/tooling-scripts.test.ts:455-507`
- Modify tests that start from an old version: `main.test.ts`, `main-telemetry.test.ts`, `desktop-sidecar.test.ts`,
  `sync.test.ts`, `store.test.ts` (plugins), `module.test.ts`, `service.test.ts`

**Interfaces:**
- Produces, in `schema.ts`:

```ts
/** Creates every table, index, trigger and view of the current schema. */
export function createSchema(db: SQLite.Database): void;
/** Maps `type name` to the object's SQL without comments, spacing or quoted names. Ignores `sqlite_*`. */
export function describeSchema(db: SQLite.Database): ReadonlyMap<string, string>;
/** The description of a new database, computed once per process. */
export function expectedSchema(): ReadonlyMap<string, string>;
```

- Produces, in `migrations.ts`:

```ts
export const OLDEST_UPGRADABLE_VERSION = 56;
export const migrations: readonly Migration[] = [];            // { version, sql }, first version 57
export const SCHEMA_VERSION = OLDEST_UPGRADABLE_VERSION + migrations.length;
export class UpgradeTooOldError extends Error { readonly version: number }
/** Throws for a database this build can't open or upgrade. Changes nothing. */
export function assertUpgradable(db: SQLite.Database): void;
export function migrate(db: SQLite.Database, steps?: readonly Migration[]): void;
export function hasCurrentSchema(db: SQLite.Database): boolean;  // version matches and every expected object exists
```

- [ ] **Step 1: Write the failing tests** in `migrations.test.ts`, replacing the old file:

```ts
it('gives a new and an upgraded database the same schema', () => {
  const created = new SQLite(':memory:'); migrate(created);
  const upgraded = openV56TestDb(); migrate(upgraded);
  expect(describeSchema(upgraded)).toEqual(describeSchema(created));
  expect(upgraded.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
});
it.each([1, 29, 55])('refuses v%i without changing it', (version) => {
  const db = openV56TestDb(); db.pragma(`user_version = ${version}`);
  const before = db.serialize();
  expect(() => migrate(db)).toThrow(UpgradeTooOldError);
  expect(db.serialize().equals(before)).toBe(true);
});
it('refuses a database that has tables but no version', …);      // 'The database is missing required schema objects.'
it('refuses a newer database', …);                                // 'The database requires a newer image.'
it('creates nothing when creation fails halfway, and succeeds next time', …); // review focus 3
it('ignores comments, spacing and quoted names, but not text in quotes', …);  // describeSchema
it('rejects a gap between migration versions', …);
```

  In `main.test.ts`: a v29 file makes startup fail with `UPGRADE_TOO_OLD`, creates no `backups` folder and
  leaves the file's bytes unchanged. A v56 file with one pending test migration is backed up first.

- [ ] **Step 2: Run them.** They fail because `schema.ts` doesn't exist.
- [ ] **Step 3: Write the schema files** from the schema part of `v56.sql`, split by owner. Format every column on its own line. Start each
  file with one comment line that says what the slice stores. Don't change any definition.
- [ ] **Step 4: Implement `schema.ts` and `migrations.ts`.** Creation and setting `user_version` share one immediate
  transaction. `migrate` calls `assertUpgradable` first. Remove `isBlockedUpgrade` and the `after` hook.
- [ ] **Step 5: Connect startup.** `main.ts` calls `assertUpgradable` before the backup and maps `UpgradeTooOldError` to
  `UPGRADE_TOO_OLD`. Exact text on stderr:

  > This database is from an older version, so this build can't upgrade it. Start the build tagged schema-v56 once, then start this one. Nothing was changed.

  The desktop sidecar reports it as `error too-old`. The desktop app shows the same text, starting with
  "Software Factory can't upgrade this database."
- [ ] **Step 6: Move the old-version tests to `openV56TestDb`.** Keep each test whose behavior still exists, such as pending vault
  cleanup and backups. Delete those that only prove a deleted migration.
- [ ] **Step 7: Copy `schema/` in the build** next to `migrations/`. An empty `migrations/` is allowed; an empty `schema/` fails with `/no SQL schema/i`.
- [ ] **Step 8: Verify.** Run the changed server tests, `npm run check`, `npm run build`, and
  `cargo test --locked` in the Rust workspaces that changed. Then start `node dist/server/main.js` with an empty temporary
  `FACTORY_DATA_DIR` on a free port and stop it once it is ready. All pass.
- [ ] **Step 9: Commit:** `refactor(core)!: create databases from one schema`

---

### Task 3: Version 57

**Files:**
- Create: `src/server/core/persistence/migrations/20261224120000-core-one-schema.sql`
- Modify: the schema files, `migrations.ts`, `main.ts`
- Modify for order: `mcp-servers/store.ts:66`, `runs/store/{conflicts-takeover,pieces-reviews,telemetry-costs}-queries.ts`,
  `runs/store/run-effects.ts:70,73`, `core/composition/workers.ts:61`
- Modify for listings: `shared/slices/mcp-servers/schemas.ts:107-116`, `mcp-servers/store.ts`,
  `web/slices/mcp-servers/components/McpToolCatalogPanel.svelte`, `web/slices/mcp-servers/McpServerDetail.svelte:293`,
  `web/slices/plugins/PluginIde.svelte:487`, and their tests
- Test: `migrations.test.ts`, `src/server/core/persistence/schema-rules.test.ts` (new)

**Interfaces:**
- Consumes: `describeSchema`, `openV56TestDb`, `migrate`.
- Produces: `class UpgradeBlockedError extends Error { readonly version: number; readonly table: string | null }`, thrown by
  `migrate` when a step fails with an `SQLITE_CONSTRAINT*` code. Four tables with `seq INTEGER PRIMARY KEY`.
  View `current_connections`.

- [ ] **Step 1: Write the failing tests.** In `schema-rules.test.ts`, against a new database:

```ts
it('uses strict types in every table', …);            // pragma_table_list.strict = 1
it('checks every *_json column with json_valid', …);  // except run_doc_json and result_json, until PR 3
it('never repeats an index', …);                      // no index is a leading part of another with the same WHERE and uniqueness
```

  In `migrations.test.ts`:

```ts
it('keeps insertion order for equal times, also after VACUUM', …);
// for the four tables: keys ORDER BY seq equal the v56 keys ORDER BY rowid
it('keeps every row of the tables it rebuilds', …);
// counts and full rows equal, apart from seq, source and repo_snapshots
it('drops listings from the removed runner and asks for a new listing', …);
// rows with 'runner' are gone; the store reports listingNeeded or no tools, never accepted ones
it('stops at a value of the wrong type and names only the table', () => {
  const db = openV56TestDb();
  db.exec("INSERT INTO management_audit (actor,action,occurred_at) VALUES ('a','b','private text')");
  const before = describeSchema(db);
  const error = capture(() => migrate(db));
  expect(error).toBeInstanceOf(UpgradeBlockedError);
  expect(error).toMatchObject({ version: 57, table: 'management_audit' });
  expect(String(error)).not.toContain('private text');
  expect(db.pragma('user_version', { simple: true })).toBe(56);
  expect(describeSchema(db)).toEqual(before);
});
```

- [ ] **Step 2: Run them.** They fail.
- [ ] **Step 3: Change the schema files:**
  - Every table is `STRICT`.
  - `run_sessions`, `run_effects`, `mcp_tool_listings`: `seq INTEGER PRIMARY KEY`, then `id TEXT NOT NULL UNIQUE`.
    `run_local_turns`: the same with `session_row_id TEXT NOT NULL UNIQUE REFERENCES run_sessions(id) ON DELETE CASCADE`.
  - Remove `repo_snapshots`, `run_conflict_attempts_by_run`, `run_activity_events_prune`, `mcp_tool_listings.source` and its two triggers.
  - Add `current_connections` to `identity.sql`: the columns of `repo_connections`, by name, where `retired_at` and
    `removal_requested_at` are both null.
- [ ] **Step 4: Write the migration.** For each changed table: create `new_<table>`, copy with named columns `ORDER BY rowid`, drop the
  old one, rename, then create its indexes and triggers. Fill `seq` from `rowid`. Leave out `'runner'` listings. `foreign_keys`
  is already off while migrations run.
- [ ] **Step 5: Add `UpgradeBlockedError`.** Take the table from SQLite's message, without the `new_` prefix. Exact text on stderr, with the
  last sentence only when the table is known. The desktop app shows the same first two sentences:

  > Some stored data doesn't fit this version, so nothing was changed. Keep using the previous version. Table: management_audit.

- [ ] **Step 6: Change the queries:** `rowid` becomes `seq`. The query for a second user sorts by `id`. Use
  `current_connections` wherever a query tests both columns. Queries that test only `retired_at` stay.
- [ ] **Step 7: Retire `source`** from the API type, the store and the two portal panels, including the "Historical listing" and
  "Previously accepted listing" texts. Every remaining listing behaves as `'listed'` did.
- [ ] **Step 8: Verify.** Run the tests above and those of `mcp-servers`, `plugins`, `runs` and `core`, the portal tests of `mcp-servers` and
  `plugins`, and `npm run check`. All pass. `git grep -n rowid -- src/server` finds only the migration.
- [ ] **Step 9: Commit:** `feat(core)!: move to schema v57 with strict types`

---

### Task 4: Connection settings and upkeep

**Files:**
- Create: `src/server/core/persistence/upkeep.ts`, `upkeep.test.ts`
- Modify: `open.ts`, `open.test.ts`, `constants.ts`, `main.ts`, `runs/store/telemetry-costs-queries.ts:469`

**Interfaces:**
- Produces:

```ts
/** Turns on incremental vacuum if it is off, then refreshes the statistics. */
export function prepareDatabase(db: SQLite.Database): void;
/** Refreshes statistics that are out of date. */
export function optimizeDatabase(db: SQLite.Database): void;
/** Returns at most `RELEASED_BYTES_PER_PASS` of free space to the disk. */
export function releaseFreeSpace(db: SQLite.Database): void;
```

  Constants: `OPTIMIZE_INTERVAL_MS = 6 * 60 * 60 * 1000`, `RELEASED_BYTES_PER_PASS = 4 * 1024 * 1024`,
  `WAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024`. All three functions catch every error and report the safe
  code `DATABASE_UPKEEP_FAILED`.

- [ ] **Step 1: Write the failing tests**

```ts
it('opens the application database with safe settings', …);
// journal_mode wal, foreign_keys 1, synchronous 2, auto_vacuum 2, trusted_schema 0, temp_store 2, journal_size_limit 67108864
it('leaves the vault as it is', …);                   // auto_vacuum 0, trusted_schema 1
it('turns on incremental vacuum for an existing file and shrinks it', …);
it('releases at most 4 MB in one pass', …);           // freelist_count drops by ≤ 1024 pages of 4 KB, and by more than 1
it('reports a busy database and succeeds on the next call', …); // review focus 2: a second connection holds BEGIN IMMEDIATE
it('never throws on a closed database', …);
```

- [ ] **Step 2: Run them.** They fail.
- [ ] **Step 3: Implement.** In `openDatabase`, set `auto_vacuum` before `WAL`, or a new file ignores it. Lower
  `busy_timeout` to 250 ms during upkeep and restore it after, so a second writer can't freeze the server for five seconds.
- [ ] **Step 4: Connect it.** `main.ts` calls `prepareDatabase` after `migrate`, then `optimizeDatabase` every `OPTIMIZE_INTERVAL_MS` with an
  unreferenced timer, and once at shutdown before closing. `pruneOldActivityEvents` calls `releaseFreeSpace` on every
  pass, also when nothing was deleted.
- [ ] **Step 5: Verify.** Run the tests above, `main.test.ts` and the `runs` tests. All pass. Compare the duration of
  `main.test.ts` and `run-store.test.ts` with the commit before, and report it.
- [ ] **Step 6: Commit:** `feat(core): save safely and look after the database`

---

### Task 5: Prepare statements once: identity and settings

**Files:**
- Create: `src/server/core/persistence/statements.test-helper.ts`, `statements.test.ts`, `statements.pending.test.json`
- Modify: `identity/{module,store,linked-authorization,local-connections,grant-bindings}.ts`,
  `settings/{authorization,setup,settings}.ts`

**Interfaces:**
- Produces, in the helper:

```ts
export type RecordedStatement = { sql: string; file: string; line: number };
/** Wraps `db` so that every `prepare` is recorded with its call site. */
export function recordStatements(db: SQLite.Database): { db: SQLite.Database; statements: RecordedStatement[] };
/** Every `.prepare(` call in `src/server`, outside tests, fixtures, fakes and proofs. */
export function findPrepareCalls(): { file: string; line: number }[];
```

- `statements.pending.test.json` lists files that still prepare inside functions, with a count each. It may only shrink, and Task 6 deletes it.

- [ ] **Step 1: Write the failing test.** Create every store and module against one recorded database, with stub ports, and
  call no method. Then: each `findPrepareCalls()` entry was recorded during creation, belongs to a pending file with a
  matching count, or is on this fixed list of one-time code: `core/persistence/*`, `core/telemetry/sqlite.ts`,
  `identity/credentials.ts` (vault and startup cleanup), `settings/owner-rebind.ts`, `registerLocalRepository`,
  `assertManagementData`. If Vitest's line numbers aren't reliable, compare by file and number of call sites.
- [ ] **Step 2: Run it.** It fails and lists the call sites, about 170 in total.
- [ ] **Step 3: Convert the files above.** Move each fixed statement to the start of its `create*` function, as `runs/store` does. Where the
  SQL text varies, prepare each variant once. Name every column in `INSERT`. Don't change behavior. Record the other files
  in the pending list.
- [ ] **Step 4: Verify.** The test and all `identity`, `settings` and `core` tests pass.
- [ ] **Step 5: Commit:** `refactor(identity): prepare statements once`

---

### Task 6: Prepare statements once: everything else

**Files:**
- Modify: `issues/brainstorming/{store,round-store,publication-store}.ts`, `repositories/sync.ts`,
  `repo-connectors/profiles-store.ts`, `repo-connectors/local-git/{store,selection,connector,tracker}.ts`,
  `runs/store/{telemetry-costs-queries,conflicts-takeover-queries,defaults-queries}.ts`, `settings/{audit-store,owner}.ts`,
  `core/composition/workers.ts`, `core/telemetry/routes.ts`
- Delete: `statements.pending.test.json`

**Interfaces:**
- Consumes: the helper from Task 5.
- Changes: free functions that take `db` and prepare on each call become factories. For example
  `resolvePortalOwnerRequester(db)` becomes `createPortalOwnerResolver(db): () => Requester | null`, and
  `assertInstanceOwner(db, requester)` becomes `createOwnerAssertion(db): (requester: Requester) => void`. Follow the same
  pattern for `recordAudit` and `rescheduleVisualEvidenceHeldRuns`.

- [ ] **Step 1: Empty the pending list** and run `npx vitest run src/server/core/persistence/statements.test.ts`. It fails and lists the remaining call sites.
- [ ] **Step 2: Convert them,** with the rules of Task 5. Then delete the pending file and its handling.
- [ ] **Step 3: Verify.** Run all server tests of the changed slices and `npm run check`. All pass.
- [ ] **Step 4: Commit:** `refactor: prepare every statement once`

---

### Task 7: Check every statement against the schema

**Files:**
- Modify: `statements.test.ts`, `statements.test-helper.ts`; schema files and the v57 migration if an index has to change

**Interfaces:**
- Consumes: the statements recorded in Tasks 5 and 6.
- Produces: `checkStatements(db, statements, exceptions): string[]`, one message per problem. An exception is
  `{ sql: string; reason: string }` for a scan and `{ index: string; reason: string }` for an index.

- [ ] **Step 1: Write failing tests** with small made-up statements, one for each message:

```ts
expect(check('INSERT INTO users VALUES (?)')).toEqual(['users: name the columns of this INSERT.']);
expect(check('SELECT * FROM run_activity_events')).toEqual(['run_activity_events: this statement reads the whole table.']);
expect(check('SELECT nope FROM users')).toEqual(['no such column: nope']);
// an index that no statement uses, that isn't unique and supports no delete:
// 'run_x: no statement uses this index.'
```

- [ ] **Step 2: Implement with `EXPLAIN QUERY PLAN`.** Large tables: `run_activity_events`, `run_activity`, `repository_rows`, `job_runs`. A plan
  line `SCAN <large table>` is a problem unless it uses an index and the statement has a `WHERE` or `LIMIT`. An alias
  counts as its table. An index supports a delete when it starts with the columns of a foreign key whose parent table is
  deleted from.
- [ ] **Step 3: Run it on all recorded statements.** For each finding, fix the query, add or remove an index in the schema and
  migration, or add an exception with a reason. An index named in `INDEXED BY` must stay.
- [ ] **Step 4: Add missing indexes for deletes** by the same rule: a foreign key to a table the code deletes from needs one.
- [ ] **Step 5: Verify.** `npx vitest run src/server/core/persistence` passes. List every exception and index change in the report.
- [ ] **Step 6: Commit:** `test(core): check every statement against the schema`

---

### Task 8: The guide and the decision record

**Files:**
- Create: `docs/architecture/database.md`, `docs/adr/0038-one-schema-and-upgrades-from-v56.md`,
  `src/server/core/persistence/database-guide.test.ts`
- Modify: `docs/architecture/{README,data-model}.md`, diagrams `e1-data-model.md` and `m5-customization-versions.md`,
  `docs/operations.md:415-512`, `docs/adr/{README,0004-*,0021-*}.md`, `docs/README.md`, `CONTRIBUTING.md`, `AGENTS.md`, `GLOSSARY.md:131`, both specs
- Fix links to deleted files in: `docs/adr/0021-*`, `docs/adr/0032-*`, the 2026-12-17 and 2026-12-21 specs and plans

- [ ] **Step 1: Write the failing test.** It reads the guide and compares it with a new database: the table names, views, triggers and JSON columns
  each match exactly, in both directions. Each table row has an owner, a purpose and a retention rule.
- [ ] **Step 2: Write the guide** with the sections in the [spec](../specs/2026-12-24-sqlite-data-layer-design.md#documentation).
  Order: how it fits together, conventions, tables by owner, JSON columns and why, triggers and views, settings and
  upkeep, how to change the schema, how to rehearse an upgrade.
- [ ] **Step 3: Write ADR 0038** as `accepted`, dated the day of the commit, amending 0004 and 0021. Add an amendment line to both; don't edit
  their decision sections. It says: no checksum ledger, because the schema comparison covers its purpose.
- [ ] **Step 4: Update the rest.** `data-model.md` loses its table list and the history of versions 41 to 56, and keeps behavior. The operations guide
  explains `UPGRADE_TOO_OLD` and `UPGRADE_BLOCKED` and drops advice for upgrades from below v56. `AGENTS.md` and
  `CONTRIBUTING.md` say: change the schema file **and** add a migration.
- [ ] **Step 5: Verify.** The guide test passes. Break it on purpose (remove one table row) and see it fail. No Markdown link in the changed files is broken.
- [ ] **Step 6: Commit:** `docs: explain the database`

---

### Task 9: Rehearse, measure and open the pull request

**Files:** none are committed, except fixes.

- [ ] **Step 1: Merge `origin/main`.** If another migration arrived, add its table to the schema files and renumber this one.
- [ ] **Step 2: Rehearse.** Open `C:\Users\aolariu\source\repos\software-factory\data\factory.sqlite` with
  `{ readonly: true, fileMustExist: true }` and copy it with `backup()` to a new temporary folder. Never copy the vault. On the copy:
  - before and after the upgrade, build each run snapshot, run detail, job file and work-item file with the old and the new
    build, and compare digests. All are equal, and no `snapshot_version` changed;
  - `integrity_check` returns `ok` and `foreign_key_check` returns nothing;
  - report the row count of each table, file size, upgrade time, `VACUUM` time and the p50 and p95 of 200 reads of the run
    detail and the activity page, before and after. None may be more than 10% slower.

  Print only counts, digests and times. Close the database, delete the folder and confirm that it is gone.
- [ ] **Step 3: Measure saves.** Replay 2,000 activity events into a file database with `synchronous = FULL`. If the p95 of one
  save is over 5 ms on this machine, save events in batches, as the spec says.
- [ ] **Step 4: Run the full checks:** `npm run check`, `npm run coverage:server`, `npm run coverage:web`, `npm run build`,
  `npm run test:browser`, the container smoke test and the desktop smoke test. All pass. Break one rule of each new check
  on purpose and see it fail.
- [ ] **Step 5: Open the pull request** against `main` with the repository's template. At the top, name ADR 0038, the v56 floor and that the tag
  `schema-v56` must be created on the last commit of `main` before this merge. Ask the owner before pushing the tag.
- [ ] **Step 6: Review rounds,** as for the last two pull requests: own review, Copilot code review at maximum effort and an
  @copilot review. Fix, then repeat, up to five rounds or until nothing important is left.
