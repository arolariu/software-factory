# The rest of the JSON columns: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move the remaining lists and small records out of JSON, store job times as numbers, and let the database keep every confirmed write final.

**Architecture:** One migration, v59, grows task by task and covers jobs, agents, plugins, brainstorms, Sync, work items and sign-ins. Each store keeps its functions and results, so no caller, API or published file changes. What stays JSON ends in `_json` and is checked.

**Tech stack:** SQLite through better-sqlite3, TypeScript, Vitest.

**Spec:** [SQLite data layer](../specs/2026-12-24-sqlite-data-layer-design.md), sections "Where each JSON column goes" and "PR 3: everything else"

## Global constraints

- Node 24.22.3. No new dependency.
- Never edit a merged migration or `fixtures/v56.sql`.
- The schema files and the migration must lead to the same schema. New columns go after the last one and before the table's own constraints.
- Every table is `STRICT`. Child tables have a composite primary key and `WITHOUT ROWID`. Lists keep their order in `ordinal`, which starts at 1.
- Every value copied from JSON is checked for its JSON type, as in the v58 migration: a wrong type or a list that is no array stops the upgrade and names the table.
- Nothing readable is rejected. No range check on times, and no list of allowed names for Sync sources.
- Job files and API responses keep ISO text and stay the same, except that a time with another precision becomes milliseconds.
- One query per list and set of rows, not one per row. Updates don't read lists they don't change.
- Each new table goes into its slice's `fence.json` and into the database guide in the same commit.
- Never write to the owner's live data folder. Print only counts, digests and times.

## Decisions that the design leaves open

1. **A job time that no clock can read is an invalid file.** The file format accepts a leap second such as `23:59:60Z`, which JavaScript and SQLite can't read. Such a file now gives `JOB_INVALID_YAML`, like any other invalid one. A stored one stops the upgrade.
2. **An empty claim on a draft reads back as no claim.** The format allows `publishClaimedBy: null` as well as leaving it out. The factory only leaves it out.
3. **A peer without `usageIncomplete` reads back as `false`.** Old discussions lack it, and the portal treats both the same.
4. **Sources of a Sync without any entry read back as none.** The code never saves an empty list.

## Review focus

1. **A job file with a leap second arrives through Sync:** Sync reports `JOB_INVALID_YAML`, and the other jobs stay as they are. Task 1.
2. **A discussion is erased 30 days after publication:** its missing context goes too. Task 3.
3. **A sign-in is in progress during the upgrade:** the owner can finish it. Task 4.
4. **A failed write is tried again** (a brainstorm publication, a job draft or a local Git write): the new triggers don't stop it. Task 5.
5. **A job run whose reference has no values:** it reads back as no reference, and its file is written the same way. Task 1.

---

### Task 1: Jobs

**Files:**
- Create: `src/server/core/persistence/migrations/20261225000000-core-remaining-lists.sql`, `src/server/slices/jobs/store/job-drafts.ts`
- Modify: `schema/jobs.sql`, `migrations.ts` (version 59), `src/server/slices/jobs/store/jobs-queries.ts`, `src/server/slices/jobs/fence.json`, `src/shared/slices/jobs/yaml-schema.ts`
- Modify: `src/server/core/persistence/schema-rules.test.ts`, `src/server/core/type-rules.baseline.test.json`, `docs/architecture/database.md`
- Test: `migrations.test.ts`, `src/server/slices/jobs/store/store.test.ts`, `src/server/slices/jobs/sync.test.ts`, `src/shared/slices/jobs/yaml-schema.test.ts`

**Interfaces:**
- Produces:

  | Table | Change |
  |---|---|
  | `job_records` | `skills_json` and `mcp_servers_json` go. `created_at`, `updated_at`, `deleted_at` and `last_schedule_error_at` become milliseconds. |
  | `job_versions` | `contract_json` becomes `cron`, `timezone`, `target_branch`, `model`, `reasoning_effort`, `runtime` and `output_policy`, with the checks of `job_records`. `saved_at` becomes milliseconds. |
  | `job_runs` | `external_ref_json` becomes `ref_issue_number`, `ref_issue_url`, `ref_task_id`, `ref_task_url`, `ref_pull_number` and `ref_pull_url`. `input_snapshot_json` becomes `input_target_branch`, `input_instructions_digest`, `input_context_summary` and `input_context_digest`, all set or all empty. `output_json` becomes `report_markdown` and `report_truncated`, both or neither. Four times become milliseconds: `scheduled_slot`, `lease_expires_at`, `started_at` and `finished_at`. |
  | `job_run_drafts` | New. Key `connection_id`, `job_id`, `run_key`, `ordinal`; then `draft_id`, `kind`, `title`, `summary`, `body`, `status`, `published_at`, `published_url`, `published_number`, `claimed_by`, `claim_expires_at` |
  | `job_run_draft_labels` | New. Key `connection_id`, `job_id`, `run_key`, `draft_ordinal`, `ordinal`; then `label` |
  | `job_pending_completions` | `run_doc_json` gets its `json_valid` check |

  Both new tables follow their parent with `ON DELETE CASCADE`.
- Produces: `createJobDrafts(db)` with `ofRuns(rows: readonly RunKey[]): (row: RunKey) => JobRunDraft[]` and `save(connectionId: string, doc: JobRunYamlDocument): void`, where `RunKey` is `{ connection_id: string; job_id: string; run_key: string }`.
- `JobStore` keeps its functions and types. Times are ISO text outside the store.

- [ ] **Step 1: Write the upgrade tests** in `describe('v59')`:
  - `moves job times, contracts, references and drafts`: from the fixture, `updated_at` of the job is `Date.parse('2026-12-20T06:00:00.123Z')`. The first run has the slot, the four input values, `# Report`, one draft and its labels `performance` then `imports`. The second has reference issue 10 and no input.
  - `reads a reference without values as none`: a run with six empty values has no reference afterwards.
  - `stops at a job value it can't read`, with `it.each`: a job time `2026-12-31T23:59:60Z`, a run time `nonsense`, a contract without `cron`, drafts `[{}]`, drafts `{}`, a label `5`, and an input without `contextDigest`. Each expects an `UpgradeBlockedError` with `version: 59` and the table that would hold the value.
  - Generalize `keeps every row and value it moves`: one map per table of columns that move, are renamed or change their unit.
- [ ] **Step 2: Write the store and file tests:**
  - `returns every job document as it was saved`: a job, a version and a run with all fields set, and a run with all optional fields empty, are equal after `upsert…` and `listCachedDocuments`. A time without milliseconds comes back with `.000Z`.
  - `finds a run with an open draft beyond the latest runs`: replaces the search in JSON text, for `pending` and `publishing`, and not for text in a draft's body that looks like a status.
  - `replaces drafts and labels with the document`: saving fewer drafts leaves none behind.
  - `yaml-schema.test.ts`, `rejects a time that no clock can read`, for each time field of the three documents.
  - `sync.test.ts`, `reports a file with a leap second and keeps the other jobs`.
- [ ] **Step 3: Run them.** Expected: they fail with missing tables or columns, and the leap second is accepted.
- [ ] **Step 4: Write the schema and the migration.** Rebuild `job_records`, `job_versions`, `job_runs` and `job_pending_completions`. Convert all times in one place, the temporary table `job_times`:
  - Only text in the form of the file format is a time. SQLite would also read `now` or a plain number.
  - Cut the decimals to three before `unixepoch(…, 'subsec')` reads the text. SQLite rounds further decimals, and `Date.parse` cuts them off.
  - A text without an entry stops the upgrade, also in a column that may be empty.
- [ ] **Step 5: Change the store and the file check.** The check compares each time with `Number.isNaN(Date.parse(value))`. Replace the two `LIKE` conditions with `EXISTS` on `job_run_drafts`.
- [ ] **Step 6: Empty the `uncheckedJson` list** in `schema-rules.test.ts`, except `repository_issue_updates.result_json`, which Task 3 handles.
- [ ] **Step 7: Run** `npx vitest run src/server/core src/server/slices/jobs src/shared` and `npm run check`. Expected: pass.
- [ ] **Step 8: Commit** `refactor(jobs)!: store job details in columns and tables`.

### Task 2: Agents and plugins

**Files:**
- Modify: `schema/agents.sql`, `schema/plugins.sql`, the v59 migration, `agents/fence.json`, `agents/store.ts`, `plugins/store.ts`, the baseline, the database guide
- Test: `migrations.test.ts`, `agents/store.test.ts`, `plugins/store.test.ts`

**Interfaces:**
- Produces: `agent_version_skills` and `agent_version_tools` with key `agent_id`, `version`, `ordinal`, then `name`. They follow `agent_versions` with `ON DELETE CASCADE`, and the triggers `agent_version_skills_immutable` and `agent_version_tools_immutable` refuse updates like the existing ones.
- Produces: `plugin_versions.agent_count`, `skill_count`, `mcp_server_count`, `doc_count`, `script_count` and `unsupported_count`, each `INTEGER NOT NULL CHECK (x >= 0)`, instead of `parts_json`.

- [ ] **Step 1: Write the tests:**
  - `moves the skills and tools of an agent, and the counts of a plugin`: `repo-conventions`; `view` then `grep`; counts 0, 1, 1, 2, 0, 0.
  - `stops at a list or count of the wrong type`: skills `[5]`, tools `{}`, and parts without `docs`.
  - `refuses to edit the skills and tools of a version`.
  - `agents/store.test.ts`, `lists many agents with three queries`: with 30 agents of several versions, `list()` returns the same as `detail()` for each, and the number of statements doesn't depend on the number of agents.
- [ ] **Step 2: Run them.** Expected: they fail with missing tables.
- [ ] **Step 3: Implement.** Drop the two agent columns with `ALTER TABLE`. Rebuild `plugin_versions`, and create its trigger again. The agent list reads the skills and tools of the latest versions on the page by a JSON list of agent IDs and versions.
- [ ] **Step 4: Run** `npx vitest run src/server/core src/server/slices/agents src/server/slices/plugins`. Expected: pass.
- [ ] **Step 5: Commit** `refactor(agents)!: store skills, tools and part counts in tables`.

### Task 3: Brainstorms and issue edits

**Files:**
- Modify: `schema/issues.sql`, the v59 migration, `issues/fence.json`, `brainstorming/store.ts`, `round-store.ts`, `publication-store.ts`, `old-round.test-helper.ts`, `issues/updates-store.ts`, `schema-rules.test.ts`, the baseline, the database guide
- Test: `migrations.test.ts`, `brainstorming/store.test.ts`

**Interfaces:**
- Produces: `issue_brainstorm_peers` with key `board_id`, `peer`, then `model`, `reasoning_effort` (may be empty), `credits` (`REAL`, may be empty) and `usage_incomplete`.
- Produces: `issue_brainstorm_missing_context` with key `board_id`, `ordinal`, then `source`.
- Renames: `issue_brainstorms.seed` to `seed_json`, `issue_brainstorm_versions.candidate` to `candidate_json`, `issue_brainstorm_publications.result` to `result_json`. `repository_issue_updates.result_json` gets a `json_valid` check.
- `BoardRow` has `agents: number` instead of `roster: string`. `seed_json` no longer contains `missingContext`.

- [ ] **Step 1: Write the tests:**
  - `moves peers and missing context out of a discussion`: the fixture's two peers, with `usage_incomplete` 0 and 1, and `recent_issues`. `missingContext` is gone from `seed_json`, and the rest is unchanged.
  - `stops at a discussion it can't read`: a peer without `model`, `peer: "1"`, and `missingContext: [5]`.
  - `erases missing context with the private idea`: after `prunePublished`, no row is left for that board.
  - `raises the sequence only when the missing context changes`: the same list twice gives one notice, and an empty list removes it.
  - `counts credits for one peer`: `usage` changes one row of `issue_brainstorm_peers`.
- [ ] **Step 2: Run them.** Expected: they fail with missing tables.
- [ ] **Step 3: Implement.** Use `ALTER TABLE … RENAME COLUMN` for the renames, and rebuild `repository_issue_updates`. The library counts peers with a subquery. `recoverInterrupted` sets `usage_incomplete` for the open peers in one statement.
- [ ] **Step 4: Remove the `uncheckedJson` list**, because every JSON column is checked now.
- [ ] **Step 5: Run** `npx vitest run src/server/core src/server/slices/issues`. Expected: pass.
- [ ] **Step 6: Commit** `refactor(issues)!: store the peers of a discussion in a table`.

### Task 4: Sync, work items and sign-ins

**Files:**
- Modify: `schema/repositories.sql`, `schema/artifacts.sql`, `schema/settings.sql`, `schema/repo-connectors.sql`, the v59 migration, the `fence.json` of repositories and artifacts, `repositories/sync.ts`, `artifacts/metadata-store.ts`, `artifacts/metadata-sync/service.ts`, `settings/authorization.ts`, `settings/owner-rebind.ts`, `repo-connectors/local-git/store.ts`, the baseline, the database guide
- Test: `migrations.test.ts`, `sync.test.ts`, `metadata-sync.test.ts`, `authorization.test.ts`, `owner-rebind.test.ts`

**Interfaces:**
- Produces: `repository_sync_sources` with key `sync_id`, `ordinal`, then `name` and `state`. It replaces `repository_sync.sources`.
- Produces: `work_item_metadata.draft_enhanced_with_copilot` and `draft_visual_evidence_included`, both set or both empty, and `work_item_attachments` with key `connection_id`, `work_item_key`, `ordinal`, then `repository_path`, `commit_sha`, `mime_type` and `display_name`.
- Produces: `management_flows.host`, `binding`, `purpose`, `requester_id` (may be empty) and `intent_json` instead of `context`.
- Renames: `repository_rows.payload` to `payload_json`, `local_git_operations.result` to `result_json`.

- [ ] **Step 1: Write the tests:**
  - `moves Sync results, work item details and sign-ins`: the fixture's two sources in order; `1` and `0` for the draft; `shot.png`; and host, binding, purpose, requester and intent of `flow-1`.
  - `stops at a Sync, work item or sign-in it can't read`: sources `[{"name":5,"state":"updated"}]`, a draft without `visualEvidenceIncluded`, an attachment without `commitSha`, and a sign-in without `binding`.
  - `authorization.test.ts`, `finishes a sign-in that was started before the upgrade`: a pending flow in a v56 database completes after `migrate`.
  - `metadata-sync.test.ts`, `keeps attachments that an update doesn't mention, and replaces those it does`.
  - `sync.test.ts`, `forgets the results of a Sync that starts again`.
- [ ] **Step 2: Run them.** Expected: they fail with missing tables or columns.
- [ ] **Step 3: Implement.** Rebuild `management_flows` with its two indexes. Add the draft columns with `ALTER TABLE … ADD COLUMN`; the second one carries the check for both. `management_flows.requester_id` replaces the two uses of `json_extract` in `authorization.ts`, and `host` those in `owner-rebind.ts`.
- [ ] **Step 4: Check that no JSON query is left:** `rg "json_extract|json_set|json_array_length" src/server --glob "*.ts" --glob "!*.test.ts"` finds only the list of authorized bindings in the brainstorm library.
- [ ] **Step 5: Run** `npx vitest run src/server`. Expected: pass.
- [ ] **Step 6: Commit** `refactor!: move the last lists out of JSON`.

### Task 5: Confirmed writes stay confirmed

**Files:**
- Modify: the schema files of artifacts, issues, jobs and repo-connectors, the v59 migration, the database guide
- Create: `src/server/core/persistence/ledgers.test.ts`

**Interfaces:**
- Produces: triggers `artifact_effects_confirmed_final`, `job_draft_publish_effects_confirmed_final`, `job_github_launch_effects_confirmed_final`, `repository_issue_updates_confirmed_final`, `issue_brainstorm_publications_confirmed_final` and `local_git_operations_confirmed_final`, in the form of `run_effects_confirmed_final`.

- [ ] **Step 1: Write `ledgers.test.ts`** on the migrated fixture, which has a confirmed row in every ledger:
  - `keeps a confirmed write confirmed`, for all seven: an update to every other state its `CHECK` list allows throws `a confirmed write is final`. An update that keeps `confirmed` works.
  - `guards every table that records external writes`: each table with a `state` column whose check allows `confirmed` has such a trigger. A ledger added later therefore can't be forgotten.
- [ ] **Step 2: Write the retry tests** in the slices, unless they exist: a failed brainstorm publication, job draft and local Git write can be prepared again.
- [ ] **Step 3: Run them.** Expected: the first two fail for six tables. The retry tests pass and guard step 4.
- [ ] **Step 4: Add the triggers** at the end of the migration.
- [ ] **Step 5: Run** `npx vitest run src/server/core src/server/slices/artifacts src/server/slices/issues src/server/slices/jobs src/server/slices/repo-connectors`. Expected: pass.
- [ ] **Step 6: Commit** `feat(core): keep every confirmed write final`.

### Task 6: Documentation

**Files:**
- Modify: `docs/architecture/database.md`, `docs/architecture/data-model.md`, `docs/architecture/diagrams/e1-data-model.md`, `docs/operations.md`, the design, `GLOSSARY.md` if a term changes
- Delete: `docs/superpowers/plans/2026-12-24-sqlite-runs.md`, because that work is merged

- [ ] **Step 1: Update the guide:** times have no exception any more, JSON columns end in `_json` without exception, and the list of JSON columns has the 16 that stay.
- [ ] **Step 2: Update the rest.** Search all documents for the names of removed columns. The operations guide says v59 and what happens to job times. The design records the four decisions above.
- [ ] **Step 3: Run** `npx vitest run src/server/core/architecture-rules.test.ts src/server/core/persistence/database-guide.test.ts`. Expected: pass.
- [ ] **Step 4: Commit** `docs: describe the tables that replaced JSON`.

### Task 7: Rehearse, check and open the pull request

- [ ] **Step 1: Rehearse on a copy** of the owner's `factory.sqlite`, made with the backup API from a read-only connection, before the final review. Compare builds of `main` and this branch, from v56 and from v58. Digests must be equal for every job document as YAML, job page, agent, Sync result, work item file, discussion and run snapshot. Print only counts, digests and times. Delete the copy and confirm that it is gone.
- [ ] **Step 2: Measure** the job list, the agent list and saving a job run. A read may not be noticeably slower, and a write may not pass 5 ms at the 95th percentile.
- [ ] **Step 3: Run the full checks:** `npm run check`, `npm run coverage:server`, `npm run coverage:web`, `npm run build`, `npm run test:browser`, the container and desktop smoke tests, and `cargo test --locked` in both crates. All pass.
- [ ] **Step 4: One independent review** of the whole branch. Fix what matters, each with a failing test first.
- [ ] **Step 5: Merge `main`, then open the pull request** with the repository's template. At the top, name the v59 upgrade.
- [ ] **Step 6: Review rounds,** as for the last pull requests. Up to five, or until nothing important is left.
