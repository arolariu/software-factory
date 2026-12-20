# Contributing to Software Factory

Start with the [quick start](README.md#quick-start) and [source map](docs/architecture/README.md#building-blocks).
You do **not** need a GitHub App, a Copilot subscription or a live repository to
run the normal test suites.

## Choose a change

- [Search existing issues](https://github.com/arolariu/software-factory/issues)
  before opening one. Describe the owner workflow and the observed or desired
  result. For a security concern, [report privately](SECURITY.md).
- Keep each pull request focused. For a change to architecture, storage or a
  trust boundary, check the [decision register](docs/adr/README.md) first.
  Record an undecided choice as a proposed ADR, not as a shipped capability.
- Branch from current `main`. Use the [glossary](GLOSSARY.md) and follow the
  [project invariants](AGENTS.md#invariants). For interface work, read the
  [product brief](PRODUCT.md) and [design system](DESIGN.md).

## Work locally

Use the [pinned toolchain](package.json), Git 2.38+ and Bash. On Windows, put
Git Bash ahead of the WSL `bash.exe` shim. Keep registry configuration outside
the repository. Install from the lockfile with `npm ci --ignore-scripts --strict-peer-deps`.
For browser tests, run `npm exec -- playwright install chromium` once.

| Change | Checks |
|---|---|
| TypeScript or Svelte | `npm run check` |
| Server or shared code | `npm test` or, for one file, `npm test -- src/server/slices/repositories/sync.test.ts` |
| Portal | `npm exec -- vitest run --config vitest.ui.config.ts` |
| Both coverage suites | `npm run coverage` |
| End-to-end flow | `npm run build` then `npm run test:browser` |
| Desktop, container or runner | [Platform builds and checks](docs/operations.md) · [Development proofs](docs/live-proofs.md) |

For one edit, use `npm test -- --changed HEAD` or
`npm exec -- vitest run --config vitest.ui.config.ts --changed HEAD`.
For repeated edits, leave `npm exec -- vitest --watch` or
`npm exec -- vitest --watch --config vitest.ui.config.ts` running. Watch both
for shared contracts and wait for both results. A missing rerun is not a pass.
Run the full affected suites for SQL, scripts, configuration and other files
read at runtime. Neither watch nor changed tests replace `npm run coverage`.

The [coverage runner](scripts/run-coverage.mjs) runs server/shared and
Chromium concurrently with separate caches and reports. It budgets 30%
of available parallelism for server workers and 40% for browser workers.
If either fails, the runner stops the other process tree. Check the exit
status before using either report. To diagnose just one stage, use
`npm test -- --coverage --testTimeout=15000 --maxWorkers=30%` or
`npm exec -- vitest run --config vitest.ui.config.ts --coverage --testTimeout=15000 --maxWorkers=40%`.
Compare [repeat-edit timings](docs/superpowers/plans/2026-12-19-fast-tooling-wave-3.md#measured-results)
separately from full runs.

Server tests isolate each file and prebundle TypeBox.
The [timer setup](src/server/core/test-timers.test-helper.ts) replaces
promise-based delays with one event-loop turn. Use `vi.unmock('node:timers/promises')`
in suites that need real process deadlines.

`npm test` uses [the test TypeScript project](tsconfig.test.json) and needs
neither a build nor generated SvelteKit types. Playwright starts a separate loopback server
with a temporary data directory and builds if the output is missing. Rebuild
after editing: existing output is reused. Set `FACTORY_SMOKE_URL` only for a
disposable instance. [Live proofs](docs/live-proofs.md) are separate, can spend
credits and may write to GitHub. They are never required for routine changes.

## Review before submitting

1. Add focused behavior tests beside the implementation in `<module>.test.ts`.
   Server/shared and portal coverage each require **95%** of statements, branches,
   functions and lines. Keep browser flows in `*.e2e.test.ts`.
2. Use Bash for scripts and locked Cargo commands for the Rust workspaces. Keep
   dependency pins exact. Update the explicit [container allowlist](.containerignore)
   for every added, moved or removed build input, including tests. In SvelteKit
   route patterns, write a literal `[` as `[[]` and a literal `+` as `[+]`.
   For example, allow `runs/[runId=opaque]/+page.ts` with
   `!src/web/routes/runs/[[]runId=opaque]/[+]page.ts`.
   Follow the [migration procedure](docs/architecture/data-model.md#migrations) for schema changes.
3. Update the affected guides and links. For behavior or structure changes,
   update the architecture overview, ADR register and relevant
   [Mermaid views](docs/architecture/diagrams/README.md). Preserve accepted
   decisions using [ADR 0000](docs/adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md).
4. Review the diff and run `git diff --check`. Do not include private data,
   prompts, transcripts, credentials, database files or unredacted screenshots.
   Follow the [code of conduct](CODE_OF_CONDUCT.md).

Use an imperative title and the [pull request template](.github/PULL_REQUEST_TEMPLATE.md).
Include the commands you actually ran and their outcomes. The desktop and runner
workflows run on pushes to `main`; don't rely on them to validate a proposed change.
