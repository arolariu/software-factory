---
status: proposed
date: 2026-12-23
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Every pull request runs the tests, coverage gates and a build

Every pull request runs three checks side by side: the server tests with coverage, the portal tests with coverage, and a type check with a build and the E2E tests. The checks never package, release or publish. The Desktop workflow still tests and packages each push to `main`.

## Context

- [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) keeps `main` shippable through pull request review and CI, and left the CI part to this record.
- On 12 December 2026 the owner limited CI to pushes to `main` to save compute ([#130](https://github.com/arolariu/software-factory/pull/130)). By 22 December, `main` had failed 12 builds in a row. Most of those failures came from tests that fail only on a four-core Linux machine, so a red build no longer said whether the product worked.
- The E2E tests had never run in CI.
- GitHub's standard runners cost nothing for a public repository.
- A branch can contain code an agent wrote, and nobody has reviewed it yet ([ADR 0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)).

## Decision

Tags: _[settled]_ decided by the owner on 22 and 23 December 2026 · _[proposed]_ new here, open for the owner's decision.

1. Every pull request MUST run three checks: server and shared tests with coverage; portal tests with coverage; and a type check, build and E2E tests. _[settled]_
2. Pull request checks MUST NOT package, release or publish anything. _[settled]_
3. They MUST run on `pull_request` with read-only access and no secrets, because a branch can contain code an agent wrote. They MUST NOT use `pull_request_target`. _[proposed]_
4. A failed test MUST fail its check. Automatic retries MUST NOT be added. _[proposed]_
5. Merging into `main` SHOULD require all three checks. The owner MAY bypass them. _[proposed]_
6. The Desktop workflow MUST keep testing and packaging each push to `main`. _[proposed]_

## Considered options

- **A new workflow with three jobs side by side.** Every failure shows at once, and the wait is only as long as the slowest job. Each job installs its own dependencies. Chosen.
- **A new workflow with one job.** Simpler to read, but about twice as slow, and the first failure hides the rest.
- **The Desktop workflow on pull requests.** No new file, but each pull request would run the Rust and native setup, unless each of those steps got its own condition.

## Consequences

- **Good:** A failing test means something is broken, and it shows before the merge.
- **Cost:** Branch coverage starts within 0.2 points of the 95% gate in both suites, so a small untested change fails its check.
- **Cost:** Pull requests are tested on Linux only. Desktop packages are built after a merge, or when somebody starts the Desktop workflow on a branch by hand.
- **Risk:** A pull request runs its own version of the workflow, scripts and tests, so it can weaken its own checks. Changes to those need the same careful review as product code.
- **Risk:** Results aren't refreshed when `main` moves on or a pull request gets a new base, so two changes that pass separately can still break `main` together. Pushing to the pull request or reopening it runs the checks again.
- **Follow-ups:** Make the three checks required on `main` when the owner agrees.
- **Follow-ups:** The owner proposed raising both coverage gates from 95% to 99% (not built; the gates are 95% today in
  `vitest.config.ts` and `vitest.ui.config.ts`). The target applies to lines, statements, functions and branches of each
  suite as a whole, not to each file. Start from a fresh `npm run coverage`, because the old counts predate the slice
  reorganization. Close the gaps by testing the behavior, with no exclusions, ignore directives or production test hooks,
  and keep the 60-second test and hook timeouts. When both suites reach 99%, raise all eight thresholds, and update
  `CONTRIBUTING.md`, `AGENTS.md` and this record in one pull request. The old plan lists the weakest areas as of 25 December 2026
  (see References), but measure again before using it.

## References

- [Pull request workflow](../../.github/workflows/pull-request.yml), [Desktop workflow](../../.github/workflows/desktop-ci.yml) and [how to choose checks](../../CONTRIBUTING.md#choose-the-checks)
- [Standard GitHub-hosted runners](https://docs.github.com/en/actions/reference/runners/github-hosted-runners), checked 23 December 2026
- [Plan to raise coverage to 99%](https://github.com/arolariu/software-factory/blob/f3da50ef751043164c1b377038885d484baf1171/docs/superpowers/plans/2026-12-12-coverage-to-99.md), as of 25 December 2026
