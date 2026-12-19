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

For a local edit, use `npm test -- --changed HEAD` or
`npm exec -- vitest run --config vitest.ui.config.ts --changed HEAD` to run
affected tests. Run both full suites before submitting: dependency selection
can miss files read at runtime. Server tests isolate each file and prebundle
TypeBox. The [timer setup](src/server/core/test-timers.test-helper.ts) replaces
promise-based delays with one event-loop turn. Use `vi.unmock('node:timers/promises')`
in suites that need real process deadlines.

`npm test` works without a build. Playwright starts a separate loopback server
with a temporary data directory and builds if the output is missing. Rebuild
after editing: existing output is reused. Set `FACTORY_SMOKE_URL` only for a
disposable instance. [Live proofs](docs/live-proofs.md) are separate, can spend
credits and may write to GitHub. They are never required for routine changes.

## Change a run instruction

Edit the [POML sources](prompts/runs/), not their generated Markdown or
TypeScript. For example, change [the verdict rule](prompts/runs/shared/verdict.poml)
once to update the reviewer package, BYOC skill variants and all three
review passes. The [build mapping](scripts/run-prompt-map.mjs) lists which
sections each assignment uses, plus agent and skill metadata.

Lead with what the pass may change and when it must stop. Keep the wire
format in the validators, not a worked answer in the assignment. When a
role changes, check the [phase contract](src/server/slices/runs/instructions/phase-contract.ts)
and the [delivery cases](src/server/slices/runs/instructions/pass-sections.test.ts)
together. A shorter prompt must still carry the required facts and respect
the actual tools and publication rules of each runtime.

1. Write a complete `<poml>` document. Use `role`, `task`, `output-format`,
   `p` or `list` with `item` children. Use `#lt;`, `#gt;` and `#amp;` for
   special characters. Attributes, expressions, includes, file access and
   media are disabled. Keep live data and validation limits in TypeScript.
   Rendered roles allow 64 characters, input preambles and GitHub retry
   guidance 500, and other directives 2,000. Optional sections count too.
2. Run `npm run prompts:check` to identify stale outputs and affected passes.
   Run `npm run prompts:generate`, inspect the changes and rerun the check.
   Both `npm run check` and `npm run build` reject drift without fixing it.
   If renderer initialization fails, check the pinned `pomljs` installation
   before editing any section.
3. Run `npm test -- run-prompts.test.ts pass-sections.test.ts instructions.test.ts`.
   Include the [container allowlist](.containerignore) for new inputs. Commit
   or revert the sources, mapping and generated files together. Do not save
   live prompts as fixtures.

See [ADR 0035](docs/adr/0035-author-run-instructions-in-poml.md),
[offline size comparison](docs/live-proofs.md#offline-instruction-sizes) and the
[separately authorized behavior comparison](docs/live-proofs.md#compare-run-instructions).

## Review before submitting

1. Add focused behavior tests beside the implementation in `<module>.test.ts`.
   Server/shared and portal coverage each require **95%** of statements, branches,
   functions and lines. Keep browser flows in `*.e2e.test.ts`.
2. Use Bash for scripts and locked Cargo commands for the Rust workspaces. Keep
   dependency pins exact. Update the explicit [container allowlist](.containerignore)
   for every added, moved or removed build input, including tests. Follow the
   [migration procedure](docs/architecture/data-model.md#migrations) for schema changes.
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
