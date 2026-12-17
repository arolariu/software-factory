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
- Keep dependency and protocol versions exact. Use Bash for automation and
  `--locked` for Cargo builds and tests. Update the [container allowlist](.containerignore)
  when adding, moving or removing build inputs, including tests. The
  [server build](tsconfig.build.json) follows imports from entry points;
  register new standalone CLIs there.
- Use the owning slice for writes. Never edit a merged migration. Follow
  [the migration procedure](docs/architecture/data-model.md#migrations).
  Before moving data across a boundary, use the [trust checklist](docs/architecture/threat-model.md#review-checklist-for-pull-requests-that-touch-a-boundary).
- For UI work, read the [product brief](PRODUCT.md) and [design system](DESIGN.md).
  Keep missing data distinct from zero, and reading distinct from acting.

## Choose the checks

Start with the smallest check that exercises the change. Put behavior tests
beside the module in `<module>.test.ts`; use `*.e2e.test.ts` for browser flows.

| Change | Command or guide |
|---|---|
| Guides, architecture or file moves | `npm test -- src/server/core/architecture-rules.test.ts` |
| Types and Svelte diagnostics | `npm run check` |
| Server and shared code | `npm test` or `npm test -- src/server/slices/repositories/sync.test.ts` for one file |
| Portal components in Chromium | `npm exec -- vitest run --config vitest.ui.config.ts` |
| Coverage | `npm run coverage` |
| End-to-end flows | `npm run build` then `npm run test:browser` |
| Runner and gateway | `bash scripts/test-byoc.sh` · [Prerequisites](docs/live-proofs.md#runner-checks) |
| Desktop or container | [Native build and smoke checks](docs/operations.md#desktop) · [Image smoke checks](docs/operations.md#linux-container) |

The [server/shared](vitest.config.ts) and [portal](vitest.ui.config.ts) suites
each enforce **95%** for lines, statements, branches and functions. Do not hide
gaps with exclusions. [Playwright](playwright.config.ts) can reuse a server on
port 3000; use a disposable instance, never one with real grants. The separate
[live proofs](docs/live-proofs.md) can write to GitHub, run commands and consume
quota. They are not routine checks.

## Review before submitting

1. Update the [relevant guides](docs/README.md) and check links. For behavior
   or structure changes, update the architecture overview, ADR register and
   affected [Mermaid diagrams](docs/architecture/diagrams/README.md). Use the
   [glossary](GLOSSARY.md) for new terms.
2. Preserve accepted decisions. Follow [ADR 0000](docs/adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md)
   for amendments and proposed decisions. Only the owner accepts an ADR.
3. Review the diff, including generated or AI-assisted work, and run
   `git diff --check`. Remove private content, codes, credentials and raw
   logs. Use redacted before-and-after evidence for visible UI changes.
4. Open a PR against `main` with an imperative title. Follow the
   [template](.github/PULL_REQUEST_TEMPLATE.md), naming the affected decisions,
   commands, outcomes and anything unverified. The [desktop](.github/workflows/desktop-ci.yml)
   and [runner](.github/workflows/byoc-runner-ci.yml) workflows run on pushes
   to `main`, not on your proposed branch.
