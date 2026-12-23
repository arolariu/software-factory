# Type consolidation

**Date:** 2026-12-22
**Status:** Approved on 2026-12-22 as two PRs. [Plan for PR 1](../plans/2026-12-22-type-consolidation.md).
**Base:** `main` after PR #177 and spring cleaning wave 2 (#178). Two PRs: types first, stored JSON second.

## Why

The TypeScript types were written by many separate agent sessions, each solving its own
problem. The owner wants the codebase to mature: one clear definition of each concept, and
something that stops later sessions from adding a second one.

Counts for non-test code, taken before either PR merged. Count again before starting.

| Finding | Count |
|---|---|
| Exported types in `.ts` files | 1,451 |
| Not used by another production file | 313 (42 of them are used by tests) |
| Exported names with more than one definition | 25 |
| Hand-written copies of an API type | 7 |
| Groups of server or web data types with the same structure | 16 |
| `JSON.parse` results used as a specific type or as `any` without a check | about 85 |

Compiler settings are already strict and there are no `@ts-ignore` comments. The problems are
duplication, naming, visibility and unchecked stored data.

## Goals

1. Each concept has one definition, one name and one home.
2. Types used by one file are private to it.
3. JSON read by the server is checked before it is given a type.
4. `npm test` fails when a change breaks these rules, and says how to fix it.
5. `AGENTS.md` and ADR 0032 state the rules, so sessions follow them from the start.

## Non-goals

- No change to API responses, artifact files, database tables or anything the owner sees,
  apart from corrupt data (see below). Published schema bytes must stay identical.
- No runtime schemas for internal types that never cross a boundary (about 530).
- No new dependencies, lint framework, branded IDs or enums.
- No refactoring of functions, modules or file layout beyond moving types.
- No cleanup of types inside tests, except where a rename requires it.
- No mass rename. A clear, unique name stays, even without the suffix below.
- No change to the credential vault. Its reads stay a listed exception, and nobody decrypts live
  credentials to verify this work.

**This fails if** it only moves duplicates around, if exceptions pile up until the check means
nothing, or if stored data that works today stops loading.

## Approaches

| Approach | Trade-off |
|---|---|
| **A. One definition per concept, plus an automatic check (chosen by the owner)** | Broad PR, mostly renames and moves. Fixes the cause as well as the mess. |
| B. Generate every type from a schema | Strongest guarantee, but rewrites about 530 types that never cross a boundary. |
| C. Add the check with a baseline and clean up gradually | Smallest PR, but the mess stays and agents keep copying it. |

## Where types live

| Kind | Home | Name |
|---|---|---|
| Request or response | `src/shared/slices/<slice>/schemas.ts`, derived with `Static` | `ThingDto` |
| Fixed set of values used in more than one file, such as merge methods or model roles | One `as const` list with its derived type, in the owning shared slice's `constants.ts`; `src/shared/core/constants.ts` if several slices own it | `MERGE_METHODS`, `MergeMethod` |
| Server concept used by several files | `src/server/slices/<slice>/types.ts` | `Thing` |
| Database row | Private to the store that reads it | `ThingRow` |
| What a module needs from another | The consumer's `types.ts` | `ThingPort` |
| Anything used by one file | That file, not exported | Any clear name; `Row` and `Props` are fine |

- These names apply to new types and to duplicates being merged. The check enforces uniqueness,
  not suffixes. Existing shared names such as `SkillRow` stay.
- The portal uses `ThingDto` names directly. `type RunDetail = RunDetailDto` goes away.
- A server concept may differ from its DTO. If the two are identical, use the DTO.
- Schemas and types use the shared list of values instead of repeating it.
- Two types that match by chance but mean different things may stay separate, as a listed
  exception with a reason.

Known merges:

- The three model-role types and the three merge-method types
- `ArtifactRepositoryAccess`/`RepositoryAccess`, and the two `WorkspaceSnapshot` types
- The job, activity and control-room names defined in both `server` and `web`
- `Origin`, `Author`, `Provenance`, `Encoding` and the Copilot generation types shared by
  agents, skills, MCP servers and plugins

## Checking stored JSON (second PR)

One helper, `parseStored(schema, text, source)`, replaces casts and typed assignments. `source`
is a fixed label such as `job_versions.contract_json`. It throws `StoredDataError` with that
label and never includes the stored value.

**What counts as bad.** Invalid JSON, a missing field or a wrong type. Length, pattern and count
limits do not: they belong to input, and an old row may predate them. Unknown fields are removed
from the result, because API responses reject them. This loses nothing: the server already
refuses to open a database written by a newer version, so an unknown field can only be obsolete.
API and artifact schemas are too strict to use directly. Each store derives a tolerant version
or defines a small schema of its own.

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

`src/server/core/type-rules.ts` and its test sit beside `architecture-rules.ts` and use the
installed TypeScript compiler. A plain text search is not enough: about a third of the
unchecked JSON reads have no cast to search for.

| Rule | Fails when |
|---|---|
| `duplicate-name` | Two files export a type with the same name. |
| `duplicate-shape` | Two exported object types with at least three fields accept each other's values, and at least one is hand-written. |
| `unused-export` | No other file, including tests and Svelte files, uses an exported type. |
| `renamed-type` | A type only renames another exported type. |
| `unchecked-json` | Server or shared code uses `JSON.parse` as anything but `unknown`. |

- Each failure names both locations and the fix.
- Exceptions are listed in one file with a reason. An exception that is no longer needed
  also fails.
- The check covers production code and should add no more than 20 seconds to `npm test`.
- Each rule has a failing and a passing sample.

## Delivery

Two PRs, because they carry different risks. The first can be proven not to change behavior. The
second deliberately changes what happens when stored data is bad, including in the run engine.

**PR 1: types**

1. The check, with today's failures as a temporary baseline.
2. Shared value lists and types used by several slices.
3. One commit per slice for names, homes and exports.
4. Remove the baseline for the first four rules. Update ADR 0032's amendments, `AGENTS.md`,
   `CONTRIBUTING.md` and references to the old `src/shared/api` path.

`unchecked-json` keeps its baseline until PR 2, so new unchecked reads are blocked from the start.

**PR 2: stored JSON**

1. `parseStored`, the new run reason and the job hold.
2. One commit per store.
3. Remove the remaining baseline.

PR 1 touches most slices, so the owner should merge the open PRs they want first. #170, #171
and #172 each change about 100 files.

## Done when

**PR 1**

- The first four rules pass without a baseline, and every exception has a reason.
- For type-only commits, the compiled server JavaScript is the same before and after, with
  comments removed.
- Published artifact schemas are byte-for-byte unchanged.

**PR 2**

- `unchecked-json` passes, with the vault as its only expected exception.
- Every JSON value in a copy of the owner's `factory.sqlite` passes its stored-data schema.
- Tests put a corrupt value in a plan, piece, review, pending job completion and activity event,
  and check each result in the table above. One of them proves that a second run still advances.

**Both:** `npm run check`, both 95% coverage gates, `npm run build` and browser tests pass.

## Left to the builder

- Order of slices, and which duplicate's name survives when neither is clearly better.
- Internal structure of the check, and how it finds type use inside Svelte files.
- Exact wording of the problem shown for unreadable stored data.
