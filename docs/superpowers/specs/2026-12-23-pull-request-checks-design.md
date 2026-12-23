# Checks on every pull request

**Status:** Approved by the owner on 2026-12-23. Not built yet. The cause of the
back-navigation bug was found while writing the
[implementation plan](../plans/2026-12-23-pull-request-checks.md).

## What you get

Every pull request runs three checks side by side: server tests, portal
tests, and a build followed by the E2E tests. Once the rule is on, nothing
merges into `main` until all three pass. The same fixes should turn `main`
green again.

## Why

- `main` has failed its last 12 builds, so a red result no longer tells you
  anything.
- Pull requests aren't checked. The only workflow runs after a merge.
- The E2E tests have never run in CI. Running them on Linux for the first
  time found a real bug, described below.

## Owner decisions

- Pull requests check code coverage, unit tests, E2E tests and a build.
- They don't package, release or publish anything.
- The checks run as three jobs side by side, in a new workflow.

## The workflow

A new `.github/workflows/pull-request.yml` has three jobs:

| Check | What it runs | Expected time |
|---|---|---|
| Server tests | Server and shared unit tests with coverage | 5–8 minutes |
| Portal tests | Portal unit tests in Chromium with coverage | 2–4 minutes |
| Build and E2E | Type check, build, E2E tests | 3–4 minutes |

The times are estimates from recent CI logs and a local trial.

- It runs for every pull request, including drafts, forks and pull requests
  into other branches. A new push cancels the older run.
- It can only read the repository and has no secrets. Actions are pinned to
  exact commits, as in the [Desktop workflow](../../../.github/workflows/desktop-ci.yml).
- A job stops after 20 minutes. GitHub's default is six hours.
- The Desktop workflow doesn't change. It still tests and packages each push
  to `main`.
- `npm run coverage` still runs both suites. Two new commands,
  `coverage:server` and `coverage:web`, run one each.

## What has to be fixed first

The checks were tried in a container that matches the CI machine: Ubuntu
22.04, the same Node and browser, and four cores. It reproduced CI's
failures. The first four fixes were tried there, and the portal ones on Windows
too. The last one was found later and has only been tried on Windows.

| Problem | Cause | Fix | Trial result |
|---|---|---|---|
| Server tests time out | Eight test files run at once on four cores, with a 15-second limit | Run as many at once as there are cores, up to eight. Allow 60 seconds for each test and its setup. | 31 failures before, none after, across 3,982 tests |
| Layout tests fail on Linux | Linux has no Segoe UI, and Chromium there rounds letter widths | Portal tests load Selawik, Microsoft's open replacement for Segoe UI, and turn the rounding off. The portal itself doesn't change. | All 2,064 portal tests pass on Linux and Windows, together with the next two fixes |
| **The header wraps on phone-width screens** | It fits with 1.5 px to spare. Twelve waiting runs, or 146 credits, already wrap it. | Below 640 px, stop showing "this week" after the credits. Screen readers still read it. | Stays on two lines with 128 runs and 1,146 credits |
| An image comparison test fails | It moves the second image while the first is still scrolling | Wait until the first image stops | 12 of 12 runs pass |
| **Going back to a queue sometimes lands 117 px off** | When the next page takes over 150 ms to load, a "Loading view…" panel pushes the queue down. That shifted position is the one saved. | Float the message over the page, so nothing moves. | With a slow page, 5 of 5 runs failed before and none after |

The two in bold are bugs you can run into, not only CI problems.

Selawik comes from one new development dependency, `@fontsource/selawik`
5.2.1. Its font files are identical to Microsoft's release, its license is
the SIL Open Font License, and it runs no install scripts.

## Approaches

- **A. A new workflow with three jobs side by side (chosen).** Every failure
  shows at once, and the wait is only as long as the slowest job. Each job
  installs its own dependencies, which is free on a public repository.
- **B. A new workflow with one job.** It's simpler to read, but takes about
  twice as long, and the first failure hides the rest.
- **C. Extend the Desktop workflow.** It avoids a new file, but pull requests
  would run the Rust and native setup, unless each of those steps got its own
  condition.

## Choices approved with the design

- **The build job also runs the type check.** The build alone misses type
  errors in Svelte files and tests. It adds about 20 seconds.
- **All server tests get the longer time limit.** The earlier idea was to run
  the slow ones separately, but the trial showed that isn't needed. The limit
  is there to catch a hung test, not to measure speed.
- **Server tests keep temporary files in memory on pull requests.** That cut
  the trial run from 13 minutes to 8. The Desktop workflow still uses the disk.
- **No automatic retries.** They would have hidden the back-navigation bug.
- **ADR 0025 is included as a proposal.** The [ADR index](../../adr/README.md#reserved-numbers)
  reserves that number for CI. Approving this design doesn't accept the ADR.

## Turning it on

1. One pull request brings the workflow and all five fixes, and runs its own
   checks.
2. It's ready when all three checks pass five times in a row.
3. After it merges, the checks become required on `main`. That changes the
   repository's settings, so it needs the owner's go-ahead at that point. The
   owner can still bypass them.

Pull requests that are already open show the checks as missing until their
next push.

## Expect this

- **Both suites barely clear the coverage gate.** Branch coverage is 95.16%
  for the server and 95.05% for the portal, against 95%. A small untested
  change will fail the check. That's the gate working.
- **Desktop packaging hasn't run since 15 December**, because the tests
  before it kept failing. Once `main` is green, packaging runs again and may
  show problems of its own. Those are separate work.

## Not included

Rust checks, desktop packages, the container image, releases and lint rules.

## Left to the builder

File names for the test helpers, the order of steps within a job, and the
wording in [CONTRIBUTING.md](../../../CONTRIBUTING.md), which still says CI
doesn't check proposed branches.
