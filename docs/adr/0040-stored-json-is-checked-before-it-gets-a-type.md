---
status: proposed
date: 2026-12-25
supersedes: []
superseded_by: []
amends: ["0032"]
amended_by: []
---

# Check stored JSON before it gets a type, and stop only the work that needs a bad row

The server checks every piece of JSON it reads from its database, a file or a cursor against a schema before it
gives the result a type. A row that fails the check is never changed or deleted. It stops the work that needs it
and nothing else, and the portal says which stored value could not be read.

The owner approved this design on 22 and 24 December 2026 as the last part of the type consolidation
([ADR 0032](0032-vertical-slice-architecture-across-shared-server-and-web.md#amendments)) and of the SQLite data layer
([ADR 0038](0038-one-schema-and-upgrades-from-v56.md#amendments)). It is **proposed** until the owner accepts it, and
nothing in it is built yet.

## Context

- After the type consolidation, [the baseline](../../src/server/core/type-rules.baseline.test.json) lists 34 reads of
  JSON that are given a type without a check, in about 20 files. It listed 68 in 24 files when this was designed,
  because moving lists out of JSON columns (ADR 0038, v58 and v59) fixed many of them. Most of the rest are stored data.
- `unchecked-json` blocks new unchecked reads, but it is the only rule of [the type rules](../../CONTRIBUTING.md#where-types-live)
  that still needs a baseline. A baseline that never empties stops meaning anything.
- The baseline also lists JSON that is not in the database: `build.json` in `main.ts#readAssets` and the page cursors in
  `repositories/cursors.ts#decode`.
- The server already refuses to open a database written by a newer version, so a field this version does not know
  can only be obsolete.
- Two places in the code make a naive "throw on bad data" unsafe, and both were confirmed in the code:
  - The run queue returns only the oldest due run, and the engine reads its plan before it reschedules it. An error
    there would select the same run on every tick and block all others.
  - Job recovery treats a run with no pending completion as interrupted and commits a failure to GitHub. An unreadable
    completion must count as present.
- API and artifact schemas are too strict to read old rows with: they enforce length, pattern and count limits that
  an old row may predate.

## Decision

1. Server and shared code MUST check JSON it reads before giving it a type. One helper,
   `parseStored(schema, text, source)`, replaces casts and typed assignments. `source` is a fixed label such as
   `run_plan_revisions.plan_json`. The helper throws `StoredDataError` with that label and MUST NOT include the stored
   value. This applies to `src/server` and `src/shared`. The portal keeps trusting its own server, which already
   validates what it sends.
2. Bad data means invalid JSON, a missing field or a wrong type. Length, pattern and count limits MUST NOT count,
   because an old row may predate them. Unknown fields MUST be dropped from the result, because API responses reject
   them. Each store derives a tolerant schema from its API or artifact schema, or defines a small one. A schema
   is compiled once.
3. Reading MUST NOT change or delete a bad row.
4. What a bad row does depends on what reads it:

   | Reader | Result |
   |---|---|
   | Work that makes decisions: running, reviewing, merging, publishing a snapshot | The whole run stops. It MUST NOT continue with a missing plan, piece or review. |
   | A run in the background | It moves to `needs_attention` with the new reason `STORED_DATA_UNREADABLE`, visible in the portal, with no GitHub write. It leaves the queue, so other runs continue. |
   | A job in the background | It is held and shown through the existing job problem display. It MUST NOT be recorded as failed or interrupted, and MUST NOT start again. |
   | Opening a run or a job | A clear problem that stored data can't be read, naming the label. |
   | A display-only list: runs, jobs, activity events | The other items load. The bad one is left out and logged with its label and row ID. |

   So a store has a strict read for decisions and a tolerant read for lists.
5. The run queue MUST NOT select the same unreadable run on every tick. Job recovery MUST count an unreadable pending
   completion as present, so it is never turned into a failure on GitHub.
6. Before a store changes, its schemas MUST be run over a copy of the owner's `factory.sqlite`. Every existing row
   MUST pass. If one does not, the schema is fixed, not the row. Nobody decrypts live credentials to verify this work, and
   the report contains counts and digests, never content.
7. The read time of the activity log, which can load hundreds of rows, MUST be measured before and after.
8. The baseline goes at the end, with its tests in `type-rules.test.ts` and its paragraph in `CONTRIBUTING.md`.
   `unchecked-json` then applies without a baseline, like the other four rules. The vault's read moves to the exceptions
   with a reason. Until then, nobody adds an entry to the baseline, and a fixed read is removed from it.
9. Reads of JSON outside the database, such as `build.json` and page cursors, MUST be checked too. The rule does not
   see `const v: unknown = JSON.parse(x)` followed by `v as T`, so review MUST look for it.
10. The work is one pull request, because it deliberately changes what happens when stored data is bad, also in the
    run engine: first `parseStored`, the new run reason and the job hold; then one commit per store; then the removal
    of the baseline. Nothing else changes: no API response, artifact file, published schema byte, database table or
    dependency, and no refactoring of functions, modules or files.

## Considered options

- **Keep the baseline.** Rejected: it only ever grows back, and the rule fails open for what it lists.
- **Use the API or artifact schemas directly.** Rejected: they are strict about limits that old rows may predate, so a row
  that works today would stop loading.
- **Throw on a bad row everywhere.** Rejected: the run queue would pick the same run forever, and a single bad activity
  event would hide a whole list.
- **Repair or delete a bad row.** Rejected: the row is the owner's history, and a wrong guess loses it.
- **Check in the portal as well.** Rejected: the portal trusts responses from its own server, which already validates
  them, and a second check adds nothing.
- **A runtime schema for every internal type.** Rejected: a type that never crosses a boundary needs none.
- **Check each stored value, with an unreadable value stopping only what needs it.** Chosen.

## Consequences

- **Good:** a corrupt row becomes a visible, named problem instead of a wrong decision or a silent crash, other runs
  and jobs continue, and the type rules have no baseline left.
- **Cost:** stores need two reads, strict and tolerant. A run gets a new reason, and a job gets a hold, which changes
  what the owner sees.
- **Cost:** an old but usable row may fail a new schema. This is the main risk, and rule 6 is its control.
- **Fails if** exceptions pile up until the check means nothing, or if stored data that works today stops loading.
- **Done when:** `unchecked-json` passes with the vault as its only expected exception; every JSON value in a copy of
  the owner's `factory.sqlite` passes its schema; tests put a corrupt value in a plan, piece, review, pending job
  completion and activity event and check each result in rule 4, one of them proving that a second run still advances;
  and `npm run check`, both 95% coverage gates, `npm run build` and the browser tests pass.
- **Follow-ups:** update the glossary, [CONTRIBUTING](../../CONTRIBUTING.md#where-types-live), the
  [database guide](../architecture/database.md) and ADR 0032 when this is built. Full-text search over the activity of a
  run is a separate design that follows ([ADR 0038](0038-one-schema-and-upgrades-from-v56.md#amendments)).
- **Left to the builder:** the order of the stores, and the exact wording of the problem shown for unreadable data.

## Amendments

- 2026-12-25: created from the type consolidation design and the fourth pull request of the SQLite data layer design,
  when `docs/superpowers/` was retired. Their texts are in the References.

## References

- [Type consolidation design](https://github.com/arolariu/software-factory/blob/f3da50ef751043164c1b377038885d484baf1171/docs/superpowers/specs/2026-12-22-type-consolidation-design.md), as of 25 December 2026
- [SQLite data layer design, PR 4](https://github.com/arolariu/software-factory/blob/f3da50ef751043164c1b377038885d484baf1171/docs/superpowers/specs/2026-12-24-sqlite-data-layer-design.md), as of 25 December 2026
- [ADR 0032](0032-vertical-slice-architecture-across-shared-server-and-web.md) · [ADR 0038](0038-one-schema-and-upgrades-from-v56.md) · [Type rules](../../src/server/core/type-rules.ts)
