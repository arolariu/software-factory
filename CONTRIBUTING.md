# Contributing to Software Factory

You can build the portal and run its normal tests **without** signing in,
installing a GitHub App or spending Copilot credits. A clear reproduction,
a corrected guide or a focused regression test is a useful contribution.

## Choose a change

[Search issues](https://github.com/arolariu/software-factory/issues) first.
For a [bug or proposal](https://github.com/arolariu/software-factory/issues/new/choose),
describe the owner's goal, the current result and what would count as a fix.
Use invented examples. Report vulnerabilities and exposures
[privately](SECURITY.md), not in an issue or PR.

Work from current `main` on a topic branch. Use a fork if you cannot push
here. Keep the change focused and follow the [code of conduct](CODE_OF_CONDUCT.md).

## Work locally

Use the Node.js and npm versions in [package.json](package.json), Git 2.38+
and Bash. On Windows, put Git Bash ahead of the WSL `bash.exe` shim.
Keep personal registry settings outside the checkout.

```bash
npm ci --ignore-scripts --strict-peer-deps
npm run check
npm test
```

For browser work, install Chromium once with `npm exec -- playwright install chromium`.
To run the portal, build first with `npm run build`, then use `npm start`.
It serves the compiled application, not a watcher. Rebuild after changes.
In Copilot, [`/launch-web-app`](.github/skills/launch-web-app/SKILL.md) and
[`/launch-desktop-app`](.github/skills/launch-desktop-app/SKILL.md) build and start the apps for you.
They ask before they stop an older copy, and they record telemetry at full detail.
[`/investigate-factory-telemetry`](.github/skills/investigate-factory-telemetry/SKILL.md) finds the cause of a problem in it.
[First-time setup](README.md#quick-start) is only needed to use the portal interactively.

## Find the right code

Follow the [source map](docs/architecture/README.md#building-blocks) and
[project invariants](AGENTS.md#invariants). A feature generally has the same
slice name under `src/shared/`, `src/server/` and `src/web/`. For example,
an issue change can touch [wire schemas](src/shared/slices/issues/),
[server behavior](src/server/slices/issues/) and the [composer](src/web/slices/issues/).

- Keep shared and server `core/` and the portal `shell/` independent of
  feature internals. Connect slices through narrow ports at the composition
  roots. The [architecture checks](src/server/core/architecture-rules.test.ts)
  enforce import boundaries, file budgets and the ban on `index.ts` barrels.
- Keep dependency and protocol versions exact. Keep `type-fest` although `src/`
  never imports it: Mermaid's published types need it but do not declare it, and
  `skipLibCheck` is off. Use Bash for automation and
  `--locked` for Cargo builds and tests. The
  [server build](tsconfig.build.json) follows imports from entry points;
  register new standalone CLIs there.
- Keep only source files in `src/`. The container image takes the whole folder, and
  [a test](src/server/core/source-files.test.ts) fails for anything else. Update the
  [container allowlist](.containerignore) when a build input outside `src/` changes.
- Use the owning slice for writes. For a schema change, edit the
  slice's schema file **and** add a migration, as the [database guide](docs/architecture/database.md#change-the-schema)
  explains. Never edit a merged migration. Prepare statements once, when the store is created.
  Before moving data across a boundary, use the [trust checklist](docs/architecture/threat-model.md#review-checklist-for-pull-requests-that-touch-a-boundary).
- For UI work, read the [product brief](PRODUCT.md) and [design system](DESIGN.md).
  Keep missing data distinct from zero, and reading distinct from acting.

## Fences between slices

Each slice has a `fence.json`. This is the one of the server's `skills`:

```json
{
  "tags": ["server/skills"],
  "exports": ["module", { "modules": "routes", "accessibleTo": "server/composition" }],
  "imports": ["server/settings"],
  "tables": ["skill_files", "skill_versions", "skills"]
}
```

- `exports` names the files that other slices may use, without `.ts`. So `page-loader.svelte`
  stands for `page-loader.svelte.ts`. A file with `accessibleTo` is only for the code named there:
  the code that assembles the app, or a folder with its own fence, such as `server/runs/proofs`.
- `imports` names the slices of the same tier that this one uses.
- `tables` names the database tables of this slice. No other code may change them, or read them
  unless `sharedReads` in [the test](src/server/core/architecture-rules.test.ts) still allows it.

[The check](src/server/core/architecture-rules.ts) runs with `npm test`. To run it alone, use
`npm test -- src/server/core/architecture-rules.test.ts`. A failure says what to change. A new
entry in `exports` or `imports` ties two slices together, so say why in the pull request. The
rules are points 6 to 11 of [ADR 0032](docs/adr/0032-vertical-slice-architecture-across-shared-server-and-web.md).

**What the check cannot see:**

- An import whose path is put together at run time, `import.meta.glob`, and `@import` in CSS.
- In SQL, a table after a comma, keywords in small letters, and a query put together from several strings.
  If a query fills in the whole name of its table, the check goes by the tables that the file names.
- What a test uses. Tests in a slice may use any other slice and any table.

## Where types live

Search for an existing type before adding one. Each type has one definition, in one place:

| Kind | Home | Example |
|---|---|---|
| Request or response | `src/shared/slices/<slice>/schemas.ts`, or a file beside it for a larger topic. Derived from its schema with `Static` | `RunDetailDto` |
| Fixed set of values used in several files | One `as const` list with its derived type, in the owning slice's `constants.ts`: under `src/server/slices/` or `src/web/slices/` if only the server or only the portal uses it, otherwise under `src/shared/slices/`. `src/shared/core/constants.ts`, or a file beside it such as `time-windows.ts`, if both use it and no slice owns it | `RUN_MERGE_METHODS`, `MergeMethod` |
| Server or portal type used by several files | `types.ts` of its slice; `src/server/core/` if several server slices share it | `JobBranchSyncRecord`, `FileEncoding` |
| Database row | Private to the store that reads it | `WorkItemRow` |
| What a module needs from another | The `types.ts` of the module that needs it | `IssueIdentityPort` |
| Used by one file | That file, not exported | `Row`, `Props` |

Use API types under their own name in the portal too. If a server type is identical
to a `…Dto`, use the `…Dto`. Clear, unique names that don't follow the examples can stay.

[The type check](src/server/core/type-rules.ts) runs with `npm test`. To run it alone, use
`npm test -- src/server/core/type-rules.test.ts`. Each failure names the rule, the type or
function, the files and a fix:

| Rule | Fails when | Fix |
|---|---|---|
| `duplicate-name` | Two files export a type with the same name | Keep one and import it, or rename the one that means something else |
| `duplicate-shape` | Two exported types have the same three or more data fields, and at least one is not derived from a schema | Keep one; prefer the one derived from a schema |
| `unused-export` | No other file uses an exported type. Uses in tests, Svelte files and `.d.ts` files count; an import or re-export alone does not | Remove `export`, or delete the type |
| `renamed-type` | A type only gives an exported type another name | Use the original name |
| `unchecked-json` | Server or shared code uses `JSON.parse` as anything but `unknown`, or takes `parse` out of `JSON` | Call `JSON.parse` directly, assign the result to `unknown` and check it before giving it a type |

**Exceptions.** If two types match by chance but mean different things, add an entry to
[type-rules.exceptions.ts](src/server/core/type-rules.exceptions.ts). Copy `rule` and `subject`
from the failure, list every file it names in `files` without line numbers, and give a `reason`.
An exception that no longer matches anything fails too: delete it.

**Known unchecked JSON.** [type-rules.baseline.test.json](src/server/core/type-rules.baseline.test.json)
lists the `JSON.parse` calls that were there before the check. Don't add new ones. When you fix
one, delete the entry the test names. If you rename its function or move its file, update the entry
and keep the list sorted. The [stored JSON work](docs/superpowers/specs/2026-12-22-type-consolidation-design.md)
will remove this file.

**What the check cannot see:**

- Types declared in Svelte or `.d.ts` files, or imported from a Svelte file.
- Private copies.
- Copies under another name that are generic, have fewer than three fields, contain a function,
  or are sets of values such as `'a' | 'b'`.
- Unused classes.
- An unused import in a test or Svelte file, if a variable there or a word in the markup has the same name.
- A cast in a later statement, other JSON sources such as `response.json()`, and JSON in the portal.
- A new `JSON.parse` that replaces a listed one in the same function.

The comment on `scanTypeViolations` lists the remaining gaps in how it reads tests and Svelte files.

## Keep functions small

A function has at most 60 lines of its own and a complexity of at most 15, so that it can be read,
explained and tested on its own. [The function check](src/server/core/function-rules.ts) measures every
function in the TypeScript files and Svelte scripts under `src/`, without tests, test helpers and `.d.ts`
files. It runs with `npm test`. To run it alone, use `npm test -- src/server/core/function-rules.test.ts`.

- **Own lines** are all lines of the function, minus those of functions inside it that span several
  lines. A function inside that fits on one line counts as the outer function's own.
- **Complexity** is 1, plus 1 for each `if`, loop, `catch`, `case`, `?:`, `&&`, `||` and `??`, in
  the body and in parameter defaults. Functions inside count on their own.

A failure names the function as `file#name`, the line where it starts, both numbers and what to do.
A function without a name gets the name of the nearest named function around it, or `module` at the
top level. The second one there ends in ` (2)`. To get within the limit, move parts into functions of
their own that each do one thing, for example one that reads from Git and one that decides.

**Known big functions.** [function-rules.baseline.test.json](src/server/core/function-rules.baseline.test.json)
lists the functions that were above the limit when the check came. Don't add new ones. When one gets
within the limit, delete the entry the test names. If you rename a listed function or move its file,
update the entry and keep the list sorted. The list has no numbers, so that a change to a listed
function does not conflict with every other branch that touches it. So the check does not notice when a
listed function grows: don't let it.

**What the check cannot see:**

- Functions in Svelte markup, such as `onclick={() => …}`.
- A listed function that grows, or a new function that takes the name and number of a listed one.

The linter's `max-lines-per-function` is not used: it counts the lines of the functions inside too, so
it would also report functions that are only long because they wrap others. Every file still has at
most 1,000 lines.

## Choose the checks

Start with the smallest check that exercises the change. Put behavior tests
beside the module in `<module>.test.ts`; use `*.e2e.test.ts` for browser flows.
Those import `test` from [their helper](src/web/shell/e2e.test-helper.ts), which fails
if the [page policy](src/server/core/http/security-headers.ts) blocks something on a page.

| Change | Command or guide |
|---|---|
| Guides, architecture or file moves | `npm test -- src/server/core/architecture-rules.test.ts` |
| Types, Svelte diagnostics and the linter | `npm run check`, or `npm run lint` for the linter alone |
| Added, moved or exported types, or `JSON.parse` | `npm test -- src/server/core/type-rules.test.ts` |
| Added or longer functions | `npm test -- src/server/core/function-rules.test.ts` |
| Server and shared code | `npm test` or `npm test -- src/server/slices/repositories/sync.test.ts` for one file |
| Portal components in Chromium | `npm exec -- vitest run --config vitest.ui.config.ts` |
| Coverage | `npm run coverage` for both suites, or `npm run coverage:server` and `npm run coverage:web` for one |
| End-to-end flows | `npm run build` then `npm run test:browser` |
| Rust code in `src-tauri/` | `cargo +1.95.0 fmt --manifest-path src-tauri/Cargo.toml --all`, then `clippy` and `test` with `--locked --manifest-path src-tauri/Cargo.toml --all-targets`, and `-- -D warnings` after that for `clippy`. Pull requests don't run them. Start the [Desktop workflow](.github/workflows/desktop-ci.yml) on your branch for the other systems |
| Desktop or container | [Native build and smoke checks](docs/operations.md#desktop) · [Image smoke checks](docs/operations.md#linux-container) |

The [server/shared](vitest.config.ts) and [portal](vitest.ui.config.ts) suites
each enforce **95%** for lines, statements, branches and functions. Do not hide
gaps with exclusions. [Playwright](playwright.config.ts) can reuse a server on
port 3000; use a disposable instance, never one with real grants. The separate
[live proofs](docs/live-proofs.md) can write to GitHub, run commands and consume
quota. They are not routine checks.

[The linter](.oxlintrc.json) finds likely mistakes in `src/`, such as a forgotten `await`. If a
line is right as it is, say why above it: `// oxlint-disable-next-line <rule> -- <reason>`. A
comment that no longer hides anything fails too. In Svelte files the linter skips every rule that
needs types, so it misses a forgotten `await` or a missing `switch` case.

For focused local feedback, use `npm test -- --changed HEAD` or
`npm exec -- vitest run --config vitest.ui.config.ts --changed HEAD`. Before
submitting, run both full suites: dependency selection can miss files read at
runtime. Server tests isolate each file and prebundle TypeBox. The
[timer setup](src/server/core/test-timers.test-helper.ts) replaces
promise-based delays with one event-loop turn. Use
`vi.unmock('node:timers/promises')` in suites that need real process deadlines.
Don't give a single test its own time limit: the shared limits are there to
catch a hang, not to measure speed. Files that mostly run Git and the type
check allow five minutes per test, and the Classic Git and brainstorming E2E
tests set 150 seconds. Portal tests load [Selawik](src/web/shell/test-fonts.test-helper.ts) in
place of Segoe UI, so ordinary text wraps the same on every machine. Monospace
text and symbols such as ≥ still use the machine's own fonts. In portal tests,
`page.viewport()` also [waits two frames](src/web/shell/test-resize.test-helper.ts),
so layouts that measure their own width have settled.

`npm test` uses [the test TypeScript project](tsconfig.test.json) and needs
neither a build nor generated SvelteKit types. Playwright starts a separate
loopback server with a temporary data directory and builds if the output is
missing. Rebuild after editing: existing output is reused. Set
`FACTORY_SMOKE_URL` only for a disposable instance. Live proofs are separate,
can spend credits and may write to GitHub; they are never required for routine
changes.

## Review before submitting

1. Add focused behavior tests beside the implementation in `<module>.test.ts`.
   Keep browser flows in `*.e2e.test.ts`. Do not hide coverage gaps with
   exclusions.
2. Use Bash for scripts and locked Cargo commands for Rust workspaces. Keep
   dependency pins exact. Follow the
   [database guide](docs/architecture/database.md#change-the-schema) for schema changes.
3. Update the affected guides and links. For behavior or structure changes,
   update the architecture overview, ADR register and relevant
   [Mermaid views](docs/architecture/diagrams/README.md). Preserve accepted
   decisions using [ADR 0000](docs/adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md);
   only the owner accepts an ADR. Use the [glossary](GLOSSARY.md) for new terms.
4. Review the diff, including generated or AI-assisted work, and run
   `git diff --check`. Do not include private data, prompts, transcripts,
   credentials, database files or unredacted screenshots. Use redacted
   before-and-after evidence for visible UI changes and follow the
   [code of conduct](CODE_OF_CONDUCT.md).

Use an imperative title and the [pull request template](.github/PULL_REQUEST_TEMPLATE.md).
Open the PR against `main`, name affected decisions, and include commands actually
run and their outcomes and anything unverified. Every PR runs the server tests,
the portal tests, and a build with the E2E tests. GitHub doesn't start them while
the PR has a merge conflict.

The [desktop workflow](.github/workflows/desktop-ci.yml) runs on pushes to `main`
and on demand. Opening a PR doesn't start it. Before you merge a desktop change,
push its branch and run `gh workflow run desktop-ci.yml --ref <branch>`. You need
write access. The workflow builds the Windows, macOS and Linux packages when
`checks` passes, even if `coverage` fails. That job also runs the server and portal
tests, so look at it before you use a package. The workflow starts each package too,
and waits until the portal works in its window. It does that for Linux and macOS on
newer systems as well. If no macOS runner is free, run that job again.
