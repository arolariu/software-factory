# Type consolidation

**Date:** 2026-12-22
**Status:** Approved on 2026-12-22 as two PRs. PR 1 (types) is done. PR 2 (stored JSON) is now PR 4 of the [SQLite data layer](2026-12-24-sqlite-data-layer-design.md#pr-4-check-the-json-that-stays).

PR 1 gave each type one definition and one home, and added a check that keeps it that way.
[Contributing](../../../CONTRIBUTING.md#where-types-live) explains the result, and
[ADR 0032](../../adr/0032-vertical-slice-architecture-across-shared-server-and-web.md#amendments)
records the rules. This design now covers PR 2.

## Why

The server reads JSON from its database and gives it a type without checking it. After PR 1,
[the baseline](../../../src/server/core/type-rules.baseline.test.json) lists 68 unchecked reads in 24 files, most of them of stored data.

## Goals

1. JSON read by the server is checked before it is given a type.
2. `unchecked-json` applies without a baseline, like the other four rules.

## Non-goals

- No change to API responses, artifact files, database tables or anything the owner sees,
  apart from corrupt data (see below). Published schema bytes must stay identical.
- No runtime schemas for internal types that never cross a boundary.
- No new dependencies.
- No refactoring of functions, modules or file layout.
- No change to the credential vault. Its read moves from the baseline to the exceptions, and nobody
  decrypts live credentials to verify this work.

**This fails if** exceptions pile up until the check means nothing, or if stored data that works
today stops loading.

## Checking stored JSON

One helper, `parseStored(schema, text, source)`, replaces casts and typed assignments. `source`
is a fixed label such as `job_versions.contract_json`. It throws `StoredDataError` with that
label and never includes the stored value.

**What counts as bad.** Invalid JSON, a missing field or a wrong type. Length, pattern and count
limits do not: they belong to input, and an old row may predate them. Unknown fields are removed
from the result, because API responses reject them. This loses nothing: the server already
refuses to open a database written by a newer version, so an unknown field can only be obsolete.
API and artifact schemas are too strict to use directly. Each store derives a tolerant version
or defines a small schema of its own.

A shared schema built with `names()` accepts only the listed values, but its TypeScript type is
`string`. A store that needs the exact values in its type must get them another way.

**What happens to bad data.** Reading never changes or deletes the bad row.

| Where | Result |
|---|---|
| Work that makes decisions: running, reviewing, merging, publishing a snapshot | The whole run stops. Never continue with a missing plan, piece or review. |
| A run in the background | It moves to `needs_attention` with the new reason `STORED_DATA_UNREADABLE`, visible in the portal. No GitHub write. It leaves the queue, so other runs continue. |
| A job in the background | It is held and shown through the existing job problem display. Never record it as failed or interrupted, and never start it again. |
| Opening a run or job | A clear "stored data can't be read" problem naming the label. |
| Display-only lists: runs, jobs, activity events | The other items load. The bad one is left out and logged with its label and row ID. |

So stores need a strict read for decisions and a tolerant read for display lists.

Two places need particular care, both confirmed in the code:

- The run queue returns only the oldest due run, and the engine reads its plan before
  rescheduling it. A thrown error there would select the same run on every tick and block all
  the others.
- Job recovery treats a run with no pending completion as interrupted, and commits a failure to
  GitHub. An unreadable completion must count as present.

Compile each schema once. The activity log can load hundreds of rows, so measure its read time
before and after.

This applies to `src/server` and `src/shared`. The portal keeps trusting responses from its
own server, which already validates them, and keeps validation code out of the browser
([ADR 0002](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md)).

**Main risk:** an old but usable row may fail a new schema. Before each store changes, run its
schemas over a copy of the owner's `factory.sqlite`. Every existing row must pass. If one does
not, fix the stored-data schema, not the row.

## The automatic check

`unchecked-json` already blocks new unchecked reads. For PR 2:

- Remove an entry from the baseline with each read that is fixed. The test requires an exact match.
- The baseline also lists JSON that is not in the database, such as `build.json` in
  `main.ts#readAssets` and page cursors in `repositories/cursors.ts#decode`. Those reads need a check too.
- The rule does not see a cast in a later statement. `const v: unknown = JSON.parse(x)` followed by
  `v as T` passes, so review for it.
- At the end, delete the baseline, its tests in `type-rules.test.ts`, its line in `.containerignore`
  and its paragraph in `CONTRIBUTING.md`. The repository test then expects no violations.

## Delivery

One PR, because it deliberately changes what happens when stored data is bad, including in the
run engine:

1. `parseStored`, the new run reason and the job hold.
2. One commit per store.
3. Remove the baseline.

## Done when

- `unchecked-json` passes, with the vault as its only expected exception.
- Every JSON value in a copy of the owner's `factory.sqlite` passes its stored-data schema.
- Tests put a corrupt value in a plan, piece, review, pending job completion and activity event,
  and check each result in the table above. One of them proves that a second run still advances.
- `npm run check`, both 95% coverage gates, `npm run build` and browser tests pass.

## Left to the builder

- Order of the stores.
- Exact wording of the problem shown for unreadable stored data.
