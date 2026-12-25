# SQLite data layer

**Date:** 2026-12-24
**Status:** Approved by the owner on 2026-12-24. PRs 1 to 3 are built; see the [database guide](../../architecture/database.md).

One readable schema replaces 56 piled-up migrations. SQLite enforces the rules it can enforce.
Lists stored as JSON become tables. A tested guide explains all of it.

## Why

The owner asked for a data layer that is "as robust, performant and efficient as possible",
uses SQLite's own features and is properly documented. Today:

- The schema exists only as the result of 56 migrations: 3,127 lines, with 131 `CREATE TABLE`
  and 51 `DROP TABLE` statements for 83 tables. Nobody can read the current shape in one place.
- 30 of the 83 tables don't enforce column types.
- 37 columns hold JSON. The server reads most of it without checking it.
- Several rules live in code that every new query has to remember.

**What to expect.** This makes the database safer, smaller and easier to change. It doesn't make
the app feel faster: the audit found 13 queries over 50 ms in 20 hours, most of them at startup.
The numbers below come from a copy of the owner's database.

| | Today | After |
|---|---:|---:|
| Creating a new database | 402 ms | about 13 ms |
| File size | 45 MB, about half of it empty | about 22 MB |
| One saved change | 0.03–0.06 ms | 0.5–0.7 ms, but it survives a power cut |

## Goals

1. The current schema is readable in one place, and a new database is created from it.
2. SQLite rejects a wrong type, a broken reference, an edited immutable version and a
   confirmed write that goes back to unconfirmed.
3. Data the server filters on, or updates in part, is in columns, stored or generated. JSON remains
   only for whole documents.
4. Every query is checked against the schema, and none reads a whole large table by accident.
5. The database looks after its own statistics and free space.
6. A guide explains every table. A test fails when the guide and the schema disagree.

## Non-goals

- No ORM, query builder or new dependency. [ADR 0004](../../adr/0004-storage-embedded-sqlite-and-a-separate-vault.md)
  keeps plain SQL through prepared statements.
- No change to API responses, to the files on artifact branches or to what the owner sees,
  except for unreadable stored data ([PR 4](#pr-4-check-the-json-that-stays)) and old tool listings
  ([PR 1](#pr-1-one-schema-strict-types-and-upkeep)).
- No change to the vault, `credentials.sqlite`. It has its own lifecycle.
- No search feature. See [later](#later-search).
- No rotation of the automatic backups.

**This fails if** any stored run, plan, review or job is lost or changes meaning, if an upgrade
makes the factory publish every run again, or if SQLite features are added that nothing uses.

## Constraints

- One server process writes, through synchronous better-sqlite3. A slow statement blocks everything
  else. Two operator commands, `setup-code` and `register-local-repo`, can also write briefly while
  it runs, so upkeep must expect a busy database and try again later.
- Each table has one owning slice ([ADR 0021](../../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md)).
  The architecture rules list each slice's
  tables in its `fence.json`. This design adds no second ownership check.
- External writes are reserved, performed and then confirmed. A reservation must be on disk before
  the request leaves.
- Tests control the clock, so SQL must not read the time itself.
- Published snapshot schemas, artifact bytes and `run_local_history` bytes stay identical.

## Approaches

| Option | Trade-off |
|---|---|
| A. Fix only what the audit found | Quick and low risk. The migration pile and most of the JSON stay. |
| **B. Design the whole target, then deliver it in steps (chosen by the owner)** | Each step is safe on its own and moves toward one design. More pull requests. |
| C. Replace everything in one release | The shortest path to the end state. One very large change to the only copy of the owner's history. |

## The target

### One schema

`src/server/core/persistence/schema/` holds one SQL file per owning slice, with its tables,
indexes, triggers and views. These files are the current truth.

- **A new database** is created from them in one transaction, and its `user_version` is set to the
  current version. It never runs a migration.
- **An existing database** runs the migrations after its version, as today: timestamped files,
  registered in order, all in one transaction, never edited after merge.
- **A test compares both.** A v56 database, upgraded, must have the same objects with the same SQL
  as a new one, ignoring whitespace, comments and quoted names. So a change needs both the schema
  file and a migration, and forgetting either fails.
- **Startup** checks that every table, index, trigger and view of the schema exists. This
  replaces the hand-kept `REQUIRED_SCHEMA_TABLES` and `REQUIRED_SCHEMA_INDEXES`.

Migrations 1 to 56 are deleted. The oldest version that can upgrade is **v56**.

| Database found at startup | Result |
|---|---|
| None, or an empty file | Created from the schema |
| v56 or later | Backed up as a pair, then upgraded, as today |
| v1 to v55 | Refused with `UPGRADE_TOO_OLD` before any backup or change. The message says to start a build of commit `a87f8565f` once, then this one. |
| Version 0, but with tables | Refused, as today |
| Newer than the build | Refused, as today |

Commit `a87f8565f` is the last one on `main` before PR 1.

### Conventions

| Topic | Rule |
|---|---|
| Types | Every table is `STRICT`. |
| Time | `INTEGER` milliseconds since 1970, in a column ending in `_at`. The code supplies the value. |
| Yes or no | `INTEGER NOT NULL CHECK (x IN (0, 1))` |
| Fixed choices | `TEXT` with a `CHECK` list |
| JSON | The column ends in `_json` and has a `json_valid` check. The guide says why it is JSON. |
| Order | An explicit column. Never SQLite's hidden `rowid`. |
| Small child tables | A composite primary key and `WITHOUT ROWID` |
| References | A foreign key within the owning slice. An index on it if rows of the parent can be deleted and no existing index starts with it. |
| Inserts | Always name the columns. |

**Why the order rule matters.** Tool listings, run sessions, run effects and local turns are sorted by
`rowid` today. SQLite [does not promise](https://www.sqlite.org/lang_vacuum.html) that `VACUUM` keeps
it unless a column claims it. Those four tables get `seq INTEGER PRIMARY KEY`, filled from the
current `rowid`, and their text key (`session_row_id` for local turns, `id` for the others) becomes
`NOT NULL UNIQUE`. This costs no space. The query that sorts
`users` only checks for a second user, so it sorts by `id`.

### Which SQLite features, and where

| Feature | Where it is used |
|---|---|
| **Constraints** | Every table, as above |
| **Partial and covering indexes** | One for each real query. Eight that no statement needs go, and two that deletes need are added. |
| **Generated columns** | `runs.terminal`: whether a run has finished, defined once instead of in every query and index. Read from the JSON: `schema_version` on plans and verdicts, whether a verdict has criteria checks, and `tool_name` on activity events. |
| **Triggers** | Three rules, below |
| **Views** | `current_connections`: connections that are neither retired nor being removed. The rule was repeated in six queries. A view needs at least two callers. |
| **Upserts and `RETURNING`** | Already used. They stay the normal way to claim and update rows. |
| **Built-in JSON functions** | Generated columns, and passing a list of IDs to a query |

The three trigger rules:

1. **Immutable versions.** Agent, skill, plugin and MCP server versions and their files can't be
   edited. This exists, and it extends to the new child tables.
2. **A confirmed write is final.** Once an external write is `confirmed`, its state can't change. This
   covers `run_effects`, `artifact_effects`, `job_draft_publish_effects`,
   `job_github_launch_effects`, `repository_issue_updates`, `issue_brainstorm_publications` and
   `local_git_operations`.
3. **Published run data marks the run.** A change to run data that appears in a snapshot raises
   `runs.snapshot_version` if this installation owns the run. Today about 20 places in the code
   have to remember this. Forgetting one leaves other installations with stale data until the
   next change or restart. As today, a new `observed_at` or `updated_at` alone doesn't count:
   otherwise every poll of an agent would mark the run. Queueing the publish stays in the code.

**Considered and left out:**

- **Triggers that set `updated_at`.** They would use SQLite's clock, which tests can't control.
- **Triggers that decide what a run does next.** Decisions stay in the engine, where they can be read and tested.
- **Custom functions in the schema.** Ordinary SQLite tools could no longer write to the file.
  `trusted_schema` is turned off, which also blocks this by accident.
- **SQLite's binary JSON.** Slightly smaller, but unreadable in a database browser, and the
  server parses the text anyway.
- **Merging `run_activity` into `run_activity_events`.** About 2,800 rows, written together. The first is
  the short timeline and is published in snapshots. The second is the full log and is pruned.
- **Merging the two installation IDs.** Job files on artifact branches contain one of them.

### Connection settings

These apply to `factory.sqlite` only. The vault opens through the same function and keeps its settings.

| Setting | Value | Reason |
|---|---|---|
| `journal_mode` | `WAL` | As today |
| `foreign_keys` | `ON` | As today |
| `synchronous` | `FULL` | **Fixes a gap.** The database now runs with `NORMAL`: a power cut can lose the last saved changes, including the record that a GitHub write was about to start. |
| `auto_vacuum` | `INCREMENTAL` | Freed space can be returned in small steps. On a new file, set it before `WAL`, or it has no effect. |
| `trusted_schema` | `OFF` | The schema can't call unsafe functions |
| `temp_store` | `MEMORY` | Temporary results never reach the disk |
| `journal_size_limit` | 64 MB | The write-ahead log shrinks again after a burst |

`synchronous` costs about half a millisecond for each transaction here, and more on a slow disk.
Activity events are the most frequent writes. Measure them during a factory-managed turn. If they
block the server noticeably, save them in batches. Don't lower the setting.

### Upkeep

A small module in `core/persistence` owns this:

- **At startup**, after any upgrade: refresh the query statistics (`PRAGMA optimize = 0x10002`,
  74 ms on the first run).
- **Every six hours and at shutdown:** `PRAGMA optimize`.
- **After pruning activity events:** return at most 4 MB of free space at a time.
- **Once, when `auto_vacuum` is not `INCREMENTAL` yet:** set it and run `VACUUM` before the
  server reports ready (about half a second for 45 MB). It needs free disk space of about
  twice the file's size, and about as much memory as the file is large. A file with more than
  256 MB of data is skipped, because the desktop app waits only 60 seconds for a start
  without an upgrade.

A failure is logged with a safe code and never stops the server. The next start tries again.

### Statements

- A store prepares each fixed statement once, when the store is created. About 170 of roughly
  540 are prepared inside functions today. This isn't for speed: it lets a test see them all.
- Only names from a fixed list in the code may be put into SQL text. Values are always bound.

A test collects every statement and fails when:

- a statement isn't valid against the schema, or an `INSERT` doesn't name its columns;
- its query plan reads all of a large table (`run_activity_events`, `run_activity`,
  `repository_rows`, `job_runs`), unless it is on a short list with a reason;
- an index is used by no statement, enforces no uniqueness and supports no delete.

## Where each JSON column goes

Of the 37 columns, 21 disappear and 16 stay.

### Becoming columns or tables

| Today | Becomes | PR |
|---|---|:-:|
| `repo_snapshots.payload_json` | Nothing. No code reads or writes this table, so it is dropped. | 1 |
| `run_pieces.acceptance_checks` | `run_piece_checks` | 2 |
| `run_pieces.depends_on` | `run_piece_dependencies` | 2 |
| `run_pieces.closed_prs` | `run_piece_closed_pulls` | 2 |
| `run_local_turns.status_history_json` | `run_local_turn_statuses` | 2 |
| `run_local_turns.agent_skills_json`, `agent_scripts_json` | `run_local_turn_assets`, with a kind | 2 |
| `job_records.skills_json`, `mcp_servers_json` | Nothing. Their only legal value is `[]`. The YAML files keep the empty lists. | 3 |
| `job_versions.contract_json` | Columns, as in `job_records` | 3 |
| `job_runs.external_ref_json` | Six columns | 3 |
| `job_runs.input_snapshot_json` | Four columns, all set or all empty | 3 |
| `job_runs.output_json` | `report_markdown` and `report_truncated` | 3 |
| `job_runs.drafts_json` | `job_run_drafts` and `job_run_draft_labels`. Finding unfinished drafts no longer searches JSON text. | 3 |
| `agent_versions.skills_json`, `tools_json` | `agent_version_skills`, `agent_version_tools` | 3 |
| `plugin_versions.parts_json` | Six count columns | 3 |
| `repository_sync.sources` | `repository_sync_sources` | 3 |
| `work_item_metadata.draft_meta_json` | Two yes-or-no columns, both set or both empty | 3 |
| `work_item_metadata.attachments_json` | `work_item_attachments` | 3 |
| `issue_brainstorms.roster` | `issue_brainstorm_peers` | 3 |

Every list keeps its order in an `ordinal` column, which is part of the primary key. For job runs, a
reference with no values reads back as no reference.

**Nothing readable is rejected.** A snapshot from another installation can name a missing piece or
repeat a closed pull request, and the server accepts that today. So the new tables don't forbid
either: a dependency's target has no foreign key. Plan validation still catches a missing piece in new plans.
If a stored list has the wrong shape, such as a number where a name belongs, the upgrade stops,
changes nothing and names the table. The previous version keeps working.

### Staying as checked JSON

| Column | Why |
|---|---|
| `run_plan_revisions.plan_json`, `run_review_rounds.verdict_json` | Versioned documents that are also published. Splitting them would create a second version of the format. |
| `run_activity_events.payload_json` | 65 kinds of event, each with its own fields. `tool_name` becomes a generated column. |
| `repository_rows.payload_json` | A cached copy of a provider response, replaced as a whole |
| `job_pending_completions.run_doc_json` | A document waiting to be published |
| `mcp_server_versions.settings_json`, `declared_tools_json` | Two different shapes by transport, compared as a whole |
| `mcp_tool_listings.tools_json` | Contains the server's own JSON Schemas |
| `issue_brainstorms.seed_json`, `issue_brainstorm_versions.candidate_json` | Private drafts, read as a whole. The one part of the seed that is updated alone, the missing context, is in `issue_brainstorm_missing_context`. |
| `issue_brainstorm_publications.result_json`, `repository_issue_updates.result_json`, `local_git_operations.result_json` | Receipts, returned as they were saved |
| `oauth_intents.intent_json`, `identity_linked_flows.intent_json`, `management_flows.intent_json` | Short-lived sign-in state. In `management_flows`, the four fields used in queries or bindings are columns: `host`, `binding`, `purpose` and `requester_id`. |

PR 3 renamed `payload`, `seed`, `candidate` and `result` to end in `_json`, and added the missing
`json_valid` checks to `run_doc_json` and `result_json`.

`run_local_history.bytes` stays a blob, because its exact bytes are part of a digest.

## Delivery

Four pull requests, in order. Each one raises the schema version, except the last, and leaves a
working product.

### PR 1: one schema, strict types and upkeep

**v57.**

- Add the schema files, the comparison test and `UPGRADE_TOO_OLD`. Delete migrations 1 to 56 with
  their upgrade tests, seeds and backfill code.
- Keep one committed v56 database, as SQL with synthetic rows in every table, for upgrade tests.
  Generate it with the old migrations before deleting them.
- Rebuild the 29 loosely typed tables that remain as `STRICT`. Add `seq` to the four ordered tables.
- Drop `repo_snapshots` and the two redundant indexes.
- **Retire old tool listings:** drop `mcp_tool_listings.source`, its two triggers and any
  listing from the removed runner. The API's `historical` value goes too. If such a listing was
  the accepted one, the owner has to list and accept the tools again. The owner's
  database has none.
- Add the connection settings, upkeep, the statement test and `current_connections`.
- Write the guide and the new ADR.

### PR 2: runs

**v58.**

- Move the six run columns to tables. Add the generated columns, and triggers 2 and 3 for runs.
- Remove the effect kinds that v56 retired from the `run_effects` check.
- The upgrade creates the triggers after it copies the data, so no run gets a new snapshot version.
- All pending steps of an upgrade run in one transaction. A blocked upgrade therefore changes
  nothing, also when an earlier step had succeeded, and `UPGRADE_BLOCKED` keeps its meaning.
- Trigger 3 also covers `run_effects`. Snapshots contain these writes, but changing one didn't
  raise the version before: each caller had to notice it.

### PR 3: everything else

**v59.**

- Move the remaining columns in the table above.
- Change the nine text times in `job_records`, `job_versions` and `job_runs` to milliseconds. The
  upgrade stops without changes if a value can't be read as a time. Job files keep ISO text. A
  time with another precision, which the factory never writes, becomes milliseconds the next
  time that file is saved.
- Add trigger 2 to the other write ledgers, and trigger 1 to the new agent tables.

Four details that this design had left open:

- A job file with a time that no clock can read, such as the leap second `23:59:60Z`, is an invalid
  file. The format accepted it before, but neither JavaScript nor SQLite can read it.
- `publishClaimedBy: null` in a draft reads back as absent. The factory never writes it.
- A peer without `usageIncomplete`, from an old discussion, reads back as `false`. The portal treats
  both the same.
- An empty list of Sync results reads back as none. The factory never writes one.

### PR 4: check the JSON that stays

No schema change. This is the second half of the
[type consolidation](2026-12-22-type-consolidation-design.md#checking-stored-json), and its rules
apply as approved: `parseStored`, the `STORED_DATA_UNREADABLE` reason, held jobs and lists that
skip a bad row. It is smaller now, because PRs 2 and 3 remove many of the reads. At the end,
[the baseline](../../../src/server/core/type-rules.baseline.test.json) is gone.

### Later: search

Full-text search over a run's whole activity gets its own design and pull request after these four, as the
owner decided. Nothing has to be prepared beyond this work: `run_activity_events.seq` is already
the stable number that SQLite's search index needs.

## Upgrade safety

For each of PRs 1 to 3:

1. **Rehearse on a copy** of the owner's `factory.sqlite`, made with the backup API and opened
   read-only at the source. Print counts only. Never copy the vault. Delete the copy afterwards.
2. **Prove that nothing changed meaning.** Before and after, build every run snapshot, run detail,
   job file and work-item file from the database and compare them. They must be identical.
   `snapshot_version` must not change either.
3. **Check the result** with `foreign_key_check` and `integrity_check`.
4. **Measure** the run page, the activity page and startup before and after. None may be
   noticeably slower.

A failed upgrade rolls back and leaves the previous version. To go back after a successful one,
[restore the pair of backups](../../operations.md#upgrade-or-roll-back) that startup made.

Pull requests that add a migration, such as #171 and #136, must rebase: they add their table to a schema
file and renumber their migration.

## Documentation

- **`docs/architecture/database.md`**, new: the conventions, every table with its owner,
  purpose and retention, every view, trigger and JSON column with its reason, connection settings and
  upkeep. It also explains step by step how to add a column, change a table, add an index and
  rehearse an upgrade. A test compares its lists with the schema.
- **`data-model.md`** keeps how the data behaves: runs, brainstorms, artifact branches and backups. Its
  table list and the history of old migrations go.
- **ADR 0038**, new: one current schema, upgrades from v56, and these conventions. It amends ADR 0004
  (settings, migrations) and ADR 0021 (no checksum ledger: comparing schemas covers its purpose).
- The core tables diagram (E1), the operations guide, `CONTRIBUTING.md`, `AGENTS.md` and the glossary
  follow in the same pull request as each change.

## Done when

- A new database and an upgraded v56 database have the same schema.
- Tests cover: each row of the startup table, each trigger rule, the order of the four `seq` tables after
  `VACUUM`, and an upkeep failure that doesn't stop the server.
- For trigger 3, a test changes each piece of stored data that a snapshot contains and sees the
  version rise. It changes only `observed_at` or `updated_at`, or data a snapshot doesn't
  contain, and sees it stay.
- The statement test and the guide test pass, and each fails when its rule is broken on purpose.
- `npm run check`, both coverage gates, the build, browser, container and desktop smoke tests pass.

## Calls made for the owner

Please check these:

1. **Databases older than v56 can't upgrade directly.** They go through a build of commit `a87f8565f` first.
2. **`synchronous = FULL`:** slower saves for certainty about external writes.
3. **16 JSON columns stay**, for the reasons listed.
4. **Old tool listings from the removed runner are deleted.** An owner may have to accept tools again.
5. **Runs mark themselves for publishing through triggers**, not through calls in the code.
6. **Backups are still never deleted automatically.** Each of the three upgrades adds a pair.
7. **A stored list with the wrong shape stops the upgrade**, rather than being dropped or repaired.

## Left to the builder

- How the statement test collects statements, as long as it covers all of them, apart from
  schema, pragma, one-time setup and vault statements.
- The order of work inside a pull request, and exact names not given here.
- Which columns each trigger watches, as long as the tests above pass. If the runs table itself
  changes, the code keeps raising the version in the same statement.
- Exact wording of messages.
