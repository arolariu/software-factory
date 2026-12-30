# Contributing to Software Factory

You can build the portal and run its tests **without** signing in, installing a GitHub App or
spending Copilot credits. A clear bug report, a corrected guide or a focused test is a useful
contribution.

## Choose a change

[Search the issues](https://github.com/arolariu/software-factory/issues) first. For a
[bug or an idea](https://github.com/arolariu/software-factory/issues/new/choose), say what the owner
wants to do, what happens now and what would count as a fix. Use invented examples. Report
vulnerabilities and leaked data [privately](SECURITY.md).

Work from the current `main` on a topic branch, or from a fork if you cannot push here. Keep the
change focused and follow the [code of conduct](CODE_OF_CONDUCT.md).

## Work locally

Use the Node.js and npm versions in [package.json](package.json), Git 2.38 or later and Bash. On
Windows, put Git Bash ahead of the WSL `bash.exe`. Keep personal registry settings outside the
checkout. Install `curl` and [.NET SDK 10.0.405](tools/csharp/global.json) on the
build machine for the self-contained repository indexer.
On Windows x64, the embedding tests and offline build check also require the
[Microsoft Visual C++ v14 Redistributable (x64)](docs/operations.md#index-a-repository).
Developer tools may have installed it already; the desktop package does not include it.

```bash
npm ci --ignore-scripts --strict-peer-deps
npm run build:csharp
npm run model:prepare -- --fetch
npm run check
npm test
```

`npm run build:csharp` stages and smoke-tests the native compiler on Windows x64,
Linux x64 or macOS ARM64. Run it again after a change under `tools/csharp/`.
The [builder](scripts/build-csharp.mjs) checks the [locked hashes](tools/csharp/packages.json)
on every build. The first run fetches Microsoft packages from the public
`dotnet-public` feed and the Roslyn license at the packaged commit. With those
files in `.csharp/downloads/`, the build works offline. It uses an isolated
local feed, not the user's NuGet sources or global package cache. `npm run build`
includes this step; the container instead stages the helper in its pinned SDK
layer before running `build:app`. Keep the compiler identity, assembly digests,
runtime and smoke fixture in sync on an upgrade.

Source builds and [embedding tests](src/server/slices/repository-information/embeddings.test.ts)
need one [pinned model](src/server/slices/repository-information/model-assets.ts).
`--fetch` explicitly authorizes the [provisioner](scripts/prepare-model.mjs) to
read public IBM revision metadata and five files (about 124 MB) from Hugging Face
over HTTPS. It sends no credentials. For offline setup instead, run
`npm run model:prepare -- --from PATH` with a previously prepared
`.models/granite` directory. For the five original files, pass their directory
and a second argument naming a JSON record with `model`, `revision` and `license`.
The provisioner checks the pins and Apache-2.0 text before publishing the directory.
Run `npm run model:prepare` without arguments to verify it offline. If verification
fails, move the damaged directory aside before provisioning again. Never commit it.
`npm run build` verifies the local inputs without fetching the model. For a
[first web upgrade](docs/operations.md#update-the-app), set `SF_BUILD_MODEL_DIR`
to an absolute path to a prepared `granite` directory for that build only.
The build verifies it and imports it when the cache is absent. Plain
`npm run model:prepare` and the running server ignore this variable. The
[staging step](scripts/stage-model.mjs) checks both copies, puts the seven
verified files in `dist/server/models/granite` and writes attribution and
the ONNX Runtime license to `dist/server/models/NOTICE.txt`. Keep these together.
Type checks, discovery and ordinary issue drafting need no model. Tests
and the runtime never download it.

The [offline check](scripts/smoke-embedding.mjs) imports the compiled adapter
without loading native dependencies, then opens the model,
runs a passage and query through its own worker, then closes the session.
It rejects dependencies outside the product and network attempts in either
thread. The container repeats it without network access in the production
image. Desktop CI and release builds pass `--fetch-model` to the packager
to provision clean checkouts, then check both staged and unpacked resources
with the shipped Node executable. Local desktop builds use the prepared files.
When updating the pins, verify the upstream license, asset inventory, CPU
recipe, quality controls and native checks on all three targets.
Refresh the [native inventory](src/server/slices/repository-information/native-runtime.ts)
from `onnxruntime-node/bin/napi-v6` in the locked, script-free npm install.
Record byte counts and SHA-256 for each CPU file, including the additional
Linux and Windows ARM64 targets. For macOS, recheck the Mach-O offsets and
payload hashes against the original files and run the re-signing test on
Apple silicon. Never accept a replacement library from the system search path.

For browser work, install Chromium once with `npm exec -- playwright install chromium`.
To use the portal, run `npm run build` and then `npm start`. It serves the compiled application and
does not watch for changes, so build again after an edit. In Copilot,
[`/launch-web-app`](.github/skills/launch-web-app/SKILL.md) and
[`/launch-desktop-app`](.github/skills/launch-desktop-app/SKILL.md) build and start the apps for you.
They ask before they stop an older copy, and they record telemetry at full detail.
[`/investigate-factory-telemetry`](.github/skills/investigate-factory-telemetry/SKILL.md) finds the cause of a problem in it.
[`/publish-factory-version`](.github/skills/publish-factory-version/SKILL.md) takes a version from `set-version.sh` to a published
release, and asks the owner before each step that can't be undone.
[First-time setup](README.md#quick-start) is needed only to sign in.

## Find the right code

Start with the [source map](docs/architecture/README.md#building-blocks) and the
[project rules](AGENTS.md#invariants). A feature usually has the same slice name in all three tiers. An
issue change, for example, can touch its [wire schemas](src/shared/slices/issues/),
[server code](src/server/slices/issues/) and [pages](src/web/slices/issues/).

- **Boundaries.** Keep `core/` and the portal's `shell/` independent of features. Connect slices through
  narrow ports where the app is assembled. The [architecture checks](src/server/core/architecture-rules.test.ts)
  enforce imports, file sizes and the ban on `index.ts` barrels.
- **Storage.** Use the owning slice for writes, and prepare statements once, when the store is created. For
  a schema change, edit the slice's schema file **and** add a migration, as the
  [database guide](docs/architecture/database.md#change-the-schema) explains. Never edit a merged migration.
- **Trust.** Before moving data across a boundary, use the
  [review checklist](docs/architecture/threat-model.md#review-checklist-for-pull-requests-that-touch-a-boundary).
- **Portal.** Read the [product brief](PRODUCT.md) and [design system](DESIGN.md). Show missing data as
  missing, not as zero, and keep reading separate from acting.
- **Agent packages.** The files in [agents/](agents/) are product code: factory-managed runs load them,
  and tests pin some of their wording.
- **Versions.** Keep dependency and protocol versions exact. Keep `type-fest` although `src/` never
  imports it: Mermaid's published types need it but do not declare it, and `skipLibCheck` is off.
- **Scripts.** Write automation in Bash or Node, as in `scripts/`, and use `--locked` for Cargo tests.
  The [server build](tsconfig.build.json) follows imports from its entry points, so add a new
  command-line tool there.
- **Files.** Keep only source files in `src/`: the container image takes the whole folder, and
  [a test](src/server/core/source-files.test.ts) fails for anything else. Update the
  [container allowlist](.containerignore) when a build input outside `src/` changes.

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

[The check](src/server/core/architecture-rules.ts) runs with `npm test`, or
[on its own](#choose-the-checks). A failure says what to change. A new
entry in `exports` or `imports` ties two slices together, so say why in the pull request. The
rules are points 6 to 11 of [ADR 0032](docs/adr/0032-vertical-slice-architecture-across-shared-server-and-web.md).

**What the check cannot see:**

- An import whose path is put together at run time, `import.meta.glob`, and `@import` in CSS.
- In SQL, a table after a comma, keywords in small letters, and a query put together from several strings.
  If a query fills in the whole name of its table, the check goes by the tables that the file names.
- Which slices a test inside a slice uses, and which tables any test uses. It does see a portal test that
  uses server code, and a test in `core/` or `shell/` that uses a slice. E2E tests and tests of the code
  that assembles the app are exempt.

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

[The type check](src/server/core/type-rules.ts) runs with `npm test`, or
[on its own](#choose-the-checks). Each failure names the rule, the type or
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
and keep the list sorted. The proposed [stored JSON check](docs/adr/0040-stored-json-is-checked-before-it-gets-a-type.md)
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
  the body and in parameter defaults. Functions inside count on their own. Assignments such as `??=`,
  `||=` and `&&=` don't count.

A failure names the function as `file#name`, the line where it starts, both numbers and what to do.
A function without a name gets the name of the nearest named function around it, or `module` at the
top level. The second one there ends in ` (2)`. The numbers follow the order of the file, so a new
function takes the number of the one it comes before, and the test may name a listed one instead.
That is why each message lists every function above the limit with the same name in the file, with
its line and numbers: check each and split the new one. To get within the limit, move parts into
functions of their own that each do one thing, for example one that reads from Git and one that
decides.

**Known big functions.** [function-rules.baseline.test.json](src/server/core/function-rules.baseline.test.json)
lists the functions that were above the limit when the check came. Don't add new ones. When one gets
within the limit, delete the entry the test names. If you rename a listed function or move its file,
update the entry and keep the list sorted. The list has no numbers, so that a change to a listed
function does not conflict with every other branch that touches it. So the check does not notice when a
listed function grows: don't let it.

**What the check cannot see:**

- Functions in Svelte markup, such as `onclick={() => …}`.
- A listed function that grows, or a new function that takes the place of a listed one with the same
  name, as long as no more functions with that name are above the limit than before.

The linter's `max-lines-per-function` is not used: it counts the lines of the functions inside too, so
it would also report functions that are only long because they wrap others. Every file still has at
most 1,000 lines.

## Choose the checks

Start with the smallest check that covers the change. Put behavior tests beside the module in
`<module>.test.ts`, and browser flows in `*.e2e.test.ts`. Those import `test` from
[their helper](src/web/shell/e2e.test-helper.ts), which fails if the
[page policy](src/server/core/http/security-headers.ts) blocks something on a page.

| Change | Command or guide |
|---|---|
| Guides, architecture or file moves | `npm test -- src/server/core/architecture-rules.test.ts` |
| Types, Svelte diagnostics and the linter | `npm run check`, or `npm run lint` for the linter alone |
| Added, moved or exported types, or `JSON.parse` | `npm test -- src/server/core/type-rules.test.ts` |
| Added or longer functions | `npm test -- src/server/core/function-rules.test.ts` |
| Server and shared code | `npm test`, or `npm test -- src/server/slices/repositories/sync.test.ts` for one file |
| Portal components in Chromium | `npm exec -- vitest run --config vitest.ui.config.ts` |
| Coverage | `npm run coverage` for both suites, or `npm run coverage:server` and `npm run coverage:web` for one |
| End-to-end flows | `npm run build`, then `npm run test:browser` |
| Rust code in `src-tauri/` | `cargo +1.95.0 fmt --manifest-path src-tauri/Cargo.toml --all`, then `clippy` and `test` with `--locked --manifest-path src-tauri/Cargo.toml --all-targets`, and `-- -D warnings` after that for `clippy`. Also test the app crate with `-p factory-desktop-app --features update-proof`, because the release's update proof builds with it. Pull requests don't run them. Start the [Desktop workflow](.github/workflows/desktop-ci.yml) on your branch for the other systems |
| Desktop or container | [Native build and smoke checks](docs/operations.md#desktop) · [Image smoke checks](docs/operations.md#linux-container) |

For quick feedback, add `-- --changed HEAD` to `npm test`, or `--changed HEAD` to the portal command. Run
both full suites before you submit, because that selection can miss files read at run time.

- **Coverage.** The [server and shared](vitest.config.ts) and [portal](vitest.ui.config.ts) suites
  each enforce **95%** for lines, statements, branches and functions. Do not hide gaps with exclusions.
- **Linter.** [The linter](.oxlintrc.json) finds likely mistakes in `src/`, such as a forgotten `await`. If a
  line is right as it is, say why above it: `// oxlint-disable-next-line <rule> -- <reason>`. A comment
  that no longer hides anything fails too. In Svelte files the linter skips every rule that needs types,
  so it misses a forgotten `await` or a missing `switch` case.
- **Server tests.** `npm test` uses [its own TypeScript project](tsconfig.test.json) and needs neither an app build
  nor generated SvelteKit types. The C# binding and connector tests need the staged
  compiler above. The [timer setup](src/server/core/test-timers.test-helper.ts) replaces
  promise-based delays with one event-loop turn. Use `vi.unmock('node:timers/promises')` in suites that
  need real deadlines.
- **Time limits.** Don't give a single test its own limit: the shared limits catch a hang, they don't
  measure speed. Files that mostly run Git and the type check allow five minutes per test, and the
  Classic Git and brainstorming E2E tests set 150 seconds.
- **Portal tests.** They load [Selawik](src/web/shell/test-fonts.test-helper.ts) in place of Segoe UI, so
  ordinary text wraps the same on every machine. Monospace text and symbols such as ≥ still use the
  machine's own fonts. `page.viewport()` also [waits two frames](src/web/shell/test-resize.test-helper.ts), so
  layouts that measure their own width have settled.
- **E2E tests.** [Playwright](playwright.config.ts) starts its own server on a free port with a temporary data
  directory, and builds only if the output is missing. Build again after an edit. Set `FACTORY_SMOKE_URL`
  only for an instance you can throw away.
- **Live proofs.** The [live proofs](docs/live-proofs.md) can write to GitHub, run commands and spend
  credits. They are never part of the routine checks.

## Open a pull request

1. **Update what you changed.** That includes guides, links and the [glossary](GLOSSARY.md). For behavior or
   structure changes, also update the architecture overview, the [ADR register](docs/adr/README.md) and the
   [diagrams](docs/architecture/diagrams/README.md).
2. **Respect decisions.** Only the owner accepts an ADR. [ADR 0000](docs/adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md)
   explains how to propose, amend or replace one.
3. **Review the diff,** including AI-assisted work, and run `git diff --check`. Leave out private data,
   prompts, transcripts, credentials, database files and unredacted screenshots. For a visible change,
   show the before and after. The images in the [README](README.md) use invented data; retake them if the
   pages they show change much.
4. **Open it against `main`** with an imperative title and the
   [template](.github/PULL_REQUEST_TEMPLATE.md). Name the decisions it touches, the commands you ran with
   their results, and anything you did not verify.

Every pull request runs the server tests, the portal tests, and a build with the E2E tests. GitHub does not
start them while the pull request has a merge conflict.

The [desktop workflow](.github/workflows/desktop-ci.yml) runs on pushes to `main` and on demand. Opening a
pull request does not start it. Before you merge a desktop change, push its branch and run
`gh workflow run desktop-ci.yml --ref <branch>`. You need write access. The workflow builds the Windows,
macOS and Linux packages when `checks` passes, even if `coverage` fails. That job also runs the server and
portal tests, so look at it before you use a package. The workflow starts each package too, and waits until
the portal works in its window. It does that for Linux and macOS on newer systems as well. If no macOS
runner is free, run that job again.
