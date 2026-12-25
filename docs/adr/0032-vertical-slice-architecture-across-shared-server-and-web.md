---
status: proposed
date: 2026-12-16
supersedes: []
superseded_by: []
amends: ["0002", "0003", "0021"]
amended_by: ["0036", "0040"]
---

# Organize shared, server and portal code as vertical slices around a thin acyclic core

Software Factory organizes `src/shared/`, `src/server/` and `src/web/` as symmetric
**vertical slices** around one thin, acyclic kernel per tier (`core/` on shared and
server; `shell/` on web). Each business slice owns its wire schemas, validation constants,
SQLite store queries, domain logic, Fastify routes and Svelte UI end-to-end. Cross-slice
collaboration flows through narrow typed ports wired once in `src/server/core/composition/`
and `src/web/shell/AppShell.svelte`, enforced automatically on every test run.

## Context

- Under the initial horizontal layout ([ADR 0002](0002-frontend-svelte-static-app-on-the-factory-origin.md),
  [ADR 0003](0003-backend-one-node-process-fastify-modular-monolith.md) and
  [ADR 0021](0021-each-module-owns-its-tables-and-migrations-are-timestamped.md)), one
  feature change routinely spanned `src/shared/api/schemas.ts`, `src/server/http/*`,
  `src/server/persistence/*` and scattered `src/web/` directories.
- Several horizontal files grew into multi-thousand-line monoliths (`schemas.ts`,
  `routes.ts`, `portal.ts`, `run-store.ts`, `IssuesPage.svelte`), raising
  context cost and merge friction for both the owner and coding agents.
- The single-process Fastify + SQLite + Svelte SPA deployment model in ADRs 0002, 0003
  and 0004 remains right for a one-owner factory; only internal source organization,
  module boundaries and file-size ceilings needed restructuring.

## Decision

### Tier layout and slice taxonomy

1. `src/shared/` MUST contain only `core/` and `slices/`.
2. `src/server/` MUST contain only `main.ts` (with its colocated `main*.test.ts`),
   `core/` and `slices/`.
3. `src/web/` MUST contain only `routes/`, `shell/`, `slices/`, `portal.css`, SvelteKit's
   entry files (`app.html`, `app.d.ts`, `hooks.ts`, `hooks.client.ts` with its test and
   `params.ts`) and top-level design-token tests (`theme.test.ts`, `type-floor.test.ts`).
4. `src/shared/slices/` and `src/server/slices/` MUST partition domain capabilities into
   aligned kebab-case slice directories (`settings`, `identity`, `repositories`,
   `repo-connectors`, `artifacts`, `issues`, `pull-requests`, `runs`, `insights`, `jobs`,
   `agents`, `skills`, `plugins` and `mcp-servers`), plus server-only slices when no browser wire contract exists.
5. `src/web/slices/` MUST align 1:1 with the server slices that own dedicated pages and
   MAY define read-only portal view slices (`overview` and `information`). Global
   session chrome and repository scope selection live in `src/web/shell/`.

### Dependency direction and encapsulation

6. `src/shared/core/**` MUST NOT import from `src/shared/slices/**`, and no shared code may
   import from `src/server/**` or `src/web/**`.
7. `src/server/core/**` MUST NOT import from `src/server/slices/**` or `src/shared/slices/**`,
   except the code that assembles the app: `src/server/core/composition/**` and
   `src/server/core/app.ts`. Only they and `src/server/main.ts` may wire slice modules and
   route registrars.
8. `src/web/shell/**` outside `AppShell.{svelte,test.ts}`, the E2E tests and their helper MUST NOT
   import from `src/web/slices/**` and MUST NOT import runtime values from
   `src/shared/slices/**`; type-only wire DTO imports (`import type`) from
   `src/shared/slices/**` are permitted for global shell chrome.
9. `src/web/**` and `src/server/**` MUST NOT import from each other, except in server
   tests, in E2E tests (`*.e2e.test.ts`) and in their `e2e.test-helper.ts`. Production
   code MUST NOT import tests or test helpers.
10. Every slice MUST have a `fence.json`, and a folder inside a slice MAY have its own.
    - `exports` names the files that other slices may use. Every other file is private.
    - `imports` names the slices of the same tier that this one uses.
    - Slices MUST NOT use each other in a circle, and an entry that nothing uses MUST go.
    - Only tests and other assembling code MAY use the code that assembles the app. It
      passes in what the rest needs.
    - On the server, a slice MUST offer only `module.ts` and `types.ts` to other slices.
      They work together through narrow ports, wired by `src/server/core/composition/`.
    - A file with `accessibleTo` is only for the code named there. For the code that
      assembles the app, that is `server/composition` (`src/server/main.ts`,
      `src/server/core/app.ts` and `src/server/core/composition/`) or `web/composition`
      (`src/web/routes/` and `AppShell.svelte`). It MAY also name a folder with its own
      fence. So `identity` opens three private files to the live proofs in
      `server/runs/proofs`, and to nobody else.
    - Shared slices are open to the server and the portal, colocated tests may use
      anything, and a folder with its own fence may use the slice around it.
11. Every table in `factory.sqlite` MUST have one owner: the server slice that lists it
    under `tables` in its `fence.json`.
    - Other code MUST NOT write the table. It asks the owner's module instead.
    - Other code MUST NOT read it either, apart from the readers that
      `architecture-rules.test.ts` still lists. That list MUST only get shorter.
    - `identity` owns `repositories`, `repo_connections`, `connection_access` and
      `delegated_grants`, because it writes a connection and its grant in one transaction.
    - Forward-only migrations stay registered in `src/server/core/persistence/migrations.ts`
      ([ADR 0021](0021-each-module-owns-its-tables-and-migrations-are-timestamped.md)).

### File naming, size ceilings and enforcement

12. Pass-through `index.ts` barrel files MUST NOT exist anywhere under `src/`; callers
    MUST import concrete modules directly.
13. Within each slice, files SHOULD use the canonical role names `constants.ts`,
    `types.ts`, `schemas.ts`, `store.ts` (or `store/`), `routes.ts`, `module.ts`,
    `api.ts`, `model.ts` and `<SliceName>Page.svelte` so agents locate responsibilities
    predictably.
14. Every non-test, non-SQL implementation file under `src/` (excluding the global design
    token stylesheet `src/web/portal.css`) MUST NOT exceed `1,000` lines. The enforcement
    tests list files and folders with a smaller limit. Unit tests MUST be colocated beside
    the modules they verify.
15. `src/server/core/architecture-rules.ts` and `src/server/core/architecture-rules.test.ts`
    MUST verify the top-level directory layout, dependency boundaries, fences, table owners,
    barrel ban and line-count ceilings on every `npm test` run. Every failure MUST say what to do next.

## Considered options

- **Keep horizontal `http/`, `persistence/` and `shared/api/` layers and only split large files.**
  Reduces line counts, but every feature still scatters across four distant directories
  and invites cross-domain coupling inside shared route and store folders. Rejected.
- **Separate npm workspace packages per slice.** Enforces boundaries via `package.json`,
  but adds TypeScript project-reference churn, build orchestration overhead and duplicate
  config for a single-process monolith. Rejected; a test in this repository enforces the
  same boundaries in seconds.
- **Vertical slices under `src/{shared,server,web}/slices/<slice>/` with a thin acyclic `core/` / `shell/`.**
  Co-locates each capability's schemas, SQL, domain rules, HTTP routes and UI while
  preserving one Node process, one SQLite database and one Vite bundle. Chosen.

For checking the fences, three tools got the same 33 imports that break into the portal's
`runs` slice (December 2026):

| Option | Found | Time | Trade-off |
|---|---:|---:|---|
| **Our own test, with the parsers already installed.** Chosen | 33 of 33 | 4 s | About 500 lines to look after, including the table check |
| [dependency-cruiser](https://github.com/sverweij/dependency-cruiser) | 30 of 33 | 13 s | A new dependency that misses type-only imports in Svelte files |
| [good-fences-rs](https://github.com/Adjective-Object/good-fences-rs-core) | 0 of 33 | 0.6 s | Skips Svelte files and imports that end in `.js`, without a warning |

Apart from `tables`, the files keep the good-fences format, so switching later stays possible.

## Consequences

- **Good:** Every feature has one predictable home across `shared`, `server` and `web`;
  horizontal catch-all folders cannot reappear; implementation files stay bounded for
  human review and agent context windows.
- **Cost:** Cross-slice features require explicit port interfaces in `types.ts` /
  `module.ts` wired through `src/server/core/composition/` rather than ad-hoc direct
  store or route imports. A new dependency between slices needs a line in a fence, which
  makes it visible in review.
- **Container inputs:** The image takes all of `src/`, so a new file needs no list entry.
  [A test](../../src/server/core/source-files.test.ts) allows only source files there,
  because nothing else would notice a stray file or a secret.

## Amendments

- 2026-12-18: Accepted [ADR 0036](0036-serve-a-static-sveltekit-portal-from-fastify.md)
  adds SvelteKit route composition and web entry files to points 3 and 8,
  retaining the existing shell and feature slices.
- 2026-12-22: The `tasks` slice and the `workbench` view slice are gone. Their pages
  (`/active-sessions` and `/connections/...`) and endpoints have no redirects. The queue helpers that the work pages share live in
  [`src/web/shell/queue/`](../../src/web/shell/queue/) and follow point 8. The Copilot usage
  reader is in [`src/server/core/copilot/`](../../src/server/core/copilot/). The development
  trials are gone.
- 2026-12-23: Each type has one definition and one home. This adds to points 13 and 15.

  | Kind | Home |
  |---|---|
  | Request or response | The shared slice's `schemas.ts`, derived from its schema and named `…Dto` |
  | Fixed set of values used in several files | One list with its derived type in the owning slice's `constants.ts`: the server or portal slice if only that side uses it, otherwise the shared slice, or `src/shared/core/constants.ts` or a file beside it if no slice owns it |
  | Server or portal type used by several files | The slice's `types.ts`, or `src/server/core/` if several server slices share it |
  | Database row | Private to the store that reads it |
  | What a module needs from another | The `types.ts` of the module that needs it |
  | Used by one file | That file, not exported |

  [`type-rules.ts`](../../src/server/core/type-rules.ts) checks five rules on every `npm test` run:
  no two files export a type with the same name (`duplicate-name`); no two exported types have the
  same fields unless both come from schemas (`duplicate-shape`); another file uses every exported
  type (`unused-export`); no type only renames an exported one (`renamed-type`); and server and
  shared code treats `JSON.parse` results as `unknown` (`unchecked-json`). An exception needs a
  reason. JSON reads older than the check are listed until they are fixed.
  [Contributing](../../CONTRIBUTING.md#where-types-live) explains the details and limits.
  Types that never cross a boundary need no runtime schema.
- 2026-12-24: `repo-connectors` is a slice in all three tiers (point 4). Its portal part has no page
  of its own; Settings uses it (point 5).
- 2026-12-25, when `docs/superpowers/` was retired: the first half of the type consolidation, the rules of 2026-12-23,
  is built. The second half is not. `type-rules.baseline.test.json` still lists 34 unchecked JSON reads in about 20 files,
  and `unchecked-json` is the only rule that has a baseline. The plan is to check each of them with `parseStored`,
  then delete the baseline, its tests in `type-rules.test.ts` and its paragraph in `CONTRIBUTING.md`. The vault's read
  would then be the one exception. [ADR 0040](0040-stored-json-is-checked-before-it-gets-a-type.md) proposes this and the
  rules for what happens to unreadable stored data. Until that is built, nobody adds an entry to the
  baseline, and a fixed read must be removed from it, because the test requires an exact match.
- 2026-12-25: Every function has at most 60 own lines and a complexity of at most 15. This adds to
  points 14 and 15. Own lines are all lines of a function, minus those of functions inside it that span
  several lines. Complexity is 1, plus 1 for each `if`, loop, `catch`, `case`, `?:`, `&&`, `||` and `??`;
  functions inside count on their own. [`function-rules.ts`](../../src/server/core/function-rules.ts)
  checks the TypeScript files and Svelte scripts under `src/` on every `npm test` run, without tests,
  test helpers and `.d.ts` files. The 350 functions above the limit when the check came are listed by
  file and name, without their numbers, until they are split. The list only gets shorter. The linter's
  `max-lines-per-function` was not used, because it counts the functions inside too and would also
  report 190 functions that are only long because they wrap others. The limit of 1,000 lines per file
  stays. [Contributing](../../CONTRIBUTING.md#keep-functions-small) explains the details and limits.

## References

- [Architecture rules](../../src/server/core/architecture-rules.ts) · [Enforcement tests](../../src/server/core/architecture-rules.test.ts) · [Type rules](../../src/server/core/type-rules.ts) · [Function rules](../../src/server/core/function-rules.ts)
- [Architecture overview](../architecture/README.md) · [Data model](../architecture/data-model.md) · [C3a server components](../architecture/diagrams/c3a-factory-server-components.md) · [X1 portal sitemap](../architecture/diagrams/x1-portal-sitemap.md)
- Amended records: [ADR 0002](0002-frontend-svelte-static-app-on-the-factory-origin.md), [ADR 0003](0003-backend-one-node-process-fastify-modular-monolith.md), [ADR 0021](0021-each-module-owns-its-tables-and-migrations-are-timestamped.md)
