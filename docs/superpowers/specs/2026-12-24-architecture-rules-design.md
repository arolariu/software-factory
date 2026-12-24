# Architecture rules for every slice

**Status:** Approved by the owner on 24 December 2026. Everything but the linter is
built. It follows in the last pull request.

## What you get

- The boundaries between slices hold in shared code, the server and the portal.
  Today only the server's are checked.
- A pull request fails if it adds a cycle between slices, uses another slice's
  private file or reads another slice's table.
- Adding or moving a source file no longer means editing a list by hand.
- A linter catches forgotten promises and similar mistakes in TypeScript.

## Why

- A new cycle between shared slices arrived on 21 December, during the cleanup.
  Nothing flagged it.
- [`.containerignore`](../../../.containerignore) lists 1,145 source paths by
  hand. 93 of the 319 commits since 17 December changed it.
- The [architecture test](../../../src/server/core/architecture-rules.test.ts)
  has 343 checks that only say whether a file exists.
- 11 tables are read by code outside the slice that owns them.

This goes first because the later workstreams move hundreds of files.

## Owner decisions

- Use fences between slices.
- Keep the 1,000-line limit for files.
- Don't wait for open pull requests.

## Fences

Each slice folder gets a small `fence.json`. It names the files other slices may
use, the slices this one may use and the tables it owns. Everything else is
private. This is the server's `artifacts` slice, with its tables shortened:

```json
{
  "tags": ["server/artifacts"],
  "exports": ["module", { "modules": "routes", "accessibleTo": "server/composition" }],
  "imports": ["server/identity", "server/settings"],
  "tables": ["artifact_branches", "artifact_effects", …]
}
```

A check in the server tests reads the fences and every import, then fails when:

| Rule | Example of a failure |
|---|---|
| Every slice has a fence | A new slice folder without `fence.json` |
| Other slices use only public files | `jobs` imports `runs/model.ts` |
| A slice uses only the slices it lists | `skills` starts using `runs` |
| Slices never form a cycle | `runs` uses `overview`, which already uses `runs` |
| Fences stay current | A listed file or slice is no longer used |
| Only the code that assembles the app uses files meant for it | A slice imports another slice's `routes` |

Three details:

- **Shared code** is open to the server and the portal, because that's what it's
  for. Between shared slices, the fences apply.
- **On the server**, a slice can offer only its `module` and `types` to other
  slices, as today.
- **A folder inside a slice can have its own fence.** One needs it now:
  `runs/proofs/`, a standalone tool that uses three private sign-in files. Its own
  fence keeps them closed to the rest of `runs`. Such a folder may use any file of
  the slice around it.

Today's other rules stay. The portal never imports the server. `core` and `shell`
don't import slices, except that the portal's shell may use types from shared
ones. Files stay under 1,000 lines, and there are no `index.ts` barrels. Tests keep
the rules they have. One rule is new: shared code may not import the server or the
portal.

The code that assembles the app is `main.ts` and `core/composition/` on the
server, and `routes/` and `AppShell.svelte` in the portal.

There are 41 slices. Most expose three files or fewer to other slices. The
largest is the portal's `runs`, with 12.

Every message says what to do next:

```text
src/web/slices/jobs/JobsPage.svelte uses runs/model, which the runs slice keeps private.
Use one of its public files, or add "model" to src/web/slices/runs/fence.json.
```

## Seven moves that remove every cycle

I checked these against the imports of 24 December. Two more cycles arrived with
[#180](https://github.com/arolariu/software-factory/pull/180) that day, one in shared code and
one on the server. So the work modes stay in `runs`, the schema for withheld
repositories moves there, and the server's `repositories` says which two methods it
needs of the artifact records. With that, no slice cycle is left in any tier.

| Move | From | To |
|---|---|---|
| `TriageStepperBar.svelte` | Portal `overview` | Portal `runs` |
| The time windows, such as "Last 7 days" | Shared `insights` | Shared `core` |
| The limit of ten attachments | Shared `artifacts` | Shared `core` |
| The schema for withheld repositories | Shared `repositories` | Shared `runs` |
| What repositories need from the artifact records, written as a small interface | The metadata store's own type, in server `artifacts` | Server `repositories` |
| What runs need from Classic Git, written as a small interface | The connector's own type, in server `repo-connectors` | Server `runs`, which `repo-connectors` then implements |
| `desktop-sidecar.ts`, the desktop app's entry point | Server `settings` | Server `core/composition` |

**The last one carries the most risk.** Its path also appears in the packaging
script, the `Containerfile`, a TypeScript build file and the Rust supervisor.
Pull request checks don't build the desktop app, so I'll run its smoke test and
the Rust tests on Windows before the merge, then watch the Desktop workflow on
`main`.

## Tables

Only the slice that owns a table may use it. The `tables` list in its fence is our
own addition to the good-fences format. The check covers all server code, `core`
included. Only the migrations are exempt, because they shape every table.

These 11 tables are read elsewhere today: `artifact_branches`,
`delegated_grants`, `identities`, `management_flows`, `management_owner`,
`mcp_server_secrets`, `portal_sessions`, `repo_connections`, `repositories`,
`repository_rows` and `users`. The test lists each table with the code that reads
it. The list can only get shorter: a new reader fails, and so does an entry
that's no longer needed.

## Container inputs

`.containerignore` allows `src/` as one folder and keeps blocking `.env` files,
databases and `.npmrc`. It also blocks key and certificate files.

That alone would let in stray files, and nothing else would notice them. So a test
fails if `src/` holds anything but the kinds of file it has today: TypeScript,
Svelte, SQL, CSS, HTML and JSON data for tests. Other JSON files fail, because
credentials often come as JSON.

The image build runs that test before the slow checks, so a stray file stops it. The
[container smoke script](../../../scripts/container-smoke.sh) plants a stray file and a
secret. It expects the build to stop at the first and never receive the second.

I tried this with Podman. All 1,027 source files arrived, and the secrets I
planted stayed out. Allowing files by type doesn't work, because Podman skips any
folder that isn't allowed itself.

## The inventory goes, the limits stay

- 272 checks that a file exists and 71 that one doesn't are deleted.
- The size limits on single files stay. They cover 25 files here and a few more in
  two route tests, and move into one table.
- Five route tests run the old check on their own slice. They go, because one test
  now covers every slice. The table check in one of them becomes the rule above.
- Two helpers that only tests use get a test helper's name. Today they count as
  production code, also in the coverage gate.

## The linter

[`oxlint`](https://oxc.rs/docs/guide/usage/linter) with its type-aware checks:
two development dependencies, pinned exactly. It gets its own command,
`npm run lint`, and runs as part of `npm run check`, so every pull request runs
it.

- **On:** oxlint's rules for likely mistakes, plus forgotten or misused promises,
  missing `switch` cases and `any`.
- **Off:** three rules that gave almost only false alarms here.
- **In tests:** the promise rules only.

In a trial it took 9 seconds and found 44 things in production code and 40 in
tests. **None was a real bug.** Each gets a small fix or a one-line reason.
The linter is worth having for what it prevents, and because it can enforce the
limits for function length and complexity in a later workstream.

**It has one gap.** In Svelte files it doesn't check promises, only the simpler
rules. ESLint does, and I tried it too: it found 11 more places in Svelte files,
again without a real bug.

## Approaches

For the fences, I gave three tools the same 33 imports that break into the
portal's `runs` slice:

| Option | Found | Time | Trade-off |
|---|---:|---:|---|
| **Our own check, with the parsers already installed (chosen)** | 33 of 33 | 4 s | About 380 lines to look after, in place of 440 |
| [dependency-cruiser](https://github.com/sverweij/dependency-cruiser) | 30 of 33 | 13 s | One more dependency. Misses type-only imports in Svelte files |
| [good-fences-rs](https://github.com/Adjective-Object/good-fences-rs-core) | 0 of 33 | 0.6 s | Skips Svelte files and imports that end in `.js`, without a warning |

Apart from the tables, the fence files keep the good-fences format, so switching
later stays possible.

For the linter:

| Option | Packages | Time | Trade-off |
|---|---:|---:|---|
| **oxlint (chosen)** | 2, plus one program per platform | 9 s | Doesn't check promises in Svelte files |
| ESLint with its TypeScript and Svelte plugins | 125 | 2 min | Checks everything |

## How it's delivered

Three pull requests, in this order:

1. **Container inputs and the inventory.** The smallest, and it ends most of the
   conflicts between branches.
2. **The seven moves, fences and tables.**
3. **The linter.**

[ADR 0032](../../adr/0032-vertical-slice-architecture-across-shared-server-and-web.md)
is still proposed, so its rules are updated to match. Approving this design
doesn't accept it.

## How it's proven

- For each rule, I break it on purpose and check that the test fails with a
  useful message.
- The container smoke script runs by hand, since no check runs it. It covers a stray
  file and a planted secret.
- The desktop smoke test and the Rust tests run on Windows.
- Every existing check still passes.

## Not included

- Shortening the list of 11 tables. That belongs with splitting up the biggest
  slices.
- Limits for function length and complexity. They come with that workstream too.
- A formatter. It would rewrite about 1,000 files and fix nothing.

## Calls I made

Tell me if you'd decide differently:

- A test fails when a fence lists something unused, so fences can't go stale.
- Shared code stays open to the server and the portal. Listing every use would add
  74 entries to 26 fences.
- Each slice lists its own tables, rather than the check guessing from the SQL.
- `oxlint` over ESLint, accepting the gap in Svelte files.
