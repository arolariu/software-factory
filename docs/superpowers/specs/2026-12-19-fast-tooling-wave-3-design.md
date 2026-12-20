# Fast tooling, Wave 3: both full coverage suites in under two minutes

**Date:** 2026-12-19

**Status:** Approved by the owner, 2026-12-19

**Follows:** [Wave 1](2026-12-17-fast-tooling-pipeline-design.md), [Wave 2 and its measured results](../plans/2026-12-17-fast-tooling-wave-2.md), [Classic Git](2026-12-17-classic-git-connector-design.md)

## Outcome

The owner wants developers and agents to spend less time waiting for evidence
that a change works. The first priority is **one `npm run coverage` from Git
Bash on the development Windows machine, passing in less than 120 seconds
end to end**. Both full Vitest suites must execute and collect fresh V8
coverage. Two simultaneous runs in independent worktrees must both pass
without timeouts; measure each, but the two-minute limit applies to a single
run. No host-wide lock or hidden queue.

The owner chose to improve the production Classic Git adapter **and** the
tests, keeping one uninterrupted real-Git issue-to-merge proof. Each of
three warm edit workloads (server, portal and shared contract) must improve
by at least 10x independently. Playwright is next, followed by the remaining
build, check and test loops. A faster subset is useful feedback, not proof
of a faster full run.

## Why the command took 21 minutes

The [coverage script](../../../package.json) runs server/shared and then
Chromium with `&&`. The supplied Windows run stopped at the first failure.
Redirecting output until the command exits hides progress but does not
explain the time spent inside Vitest.

| Observation | Meaning |
| --- | --- |
| Server/shared: 1,286.71 s, 248 files, 4,012 passed, 7 skipped, 30 failed | All 30 failures were timeouts across nine Git-backed files. There was also a cleanup permission error. Chromium never started in this command. |
| [Classic Git pull scenarios](../../../src/server/slices/repo-connectors/local-git/pulls.test.ts): 1,268.02 s for nine cases | Eight failed. Their individual durations totalled 1,188.61 s. Two cases each reached five minutes. Explicit case deadlines override the 15-second command default. Other files overlap this one. |
| Separate Chromium coverage: 164.49 s, 92 files, 1,798 passed; branches 95.05% | Issue composition (127.51 s), run detail (120.58 s), jobs (107.77 s) and the app shell (93.89 s) were the longest files. These times overlap too. |
| Separate Playwright: 17 passed in 45.6 s | The Classic Git discussion flow took 25.6 s. Playwright is not part of either Vitest gate. |

These are observations of the reported worktree, not a clean benchmark of
`main`. Its Git tests and Vitest configurations matched `a126fd192`, but
the portal had additional changes. Other coverage jobs were active and
host CPU samples were near 100%. Do not add the separate runs and call
that a measured baseline. The earlier 162.79-second passing coverage run
predated the Classic Git suites.

Two focused runs of the repository-move case on `a126fd192` **without
coverage** took 33.97 and 35.39 seconds inside the test. Each launched 181
Git processes: 57 `for-each-ref`, 35 `cat-file`, 20 `config`, 13 `ls-tree`,
10 `rev-parse` and 46 others. At least one Git process was active for
33.01 and 34.36 seconds, respectively, counting overlapping intervals only
once. This measures time waiting on Git, not CPU time or the cost of V8.
Changing the coverage provider or warming the compiler cannot remove it.

In three alternating trials, reading 12 immutable blobs separately took a
median 3.073 seconds versus 0.260 seconds through one `git cat-file --batch`.
All bytes matched. That is 11.8x **for those reads only**. The full command
needs more than a 10.7x reduction relative to the failed server stage alone.

## Approaches

1. **Reduce production Git round trips and redesign the expensive tests
   together (selected).** Keep the checks at each real write, group reads
   that observe the same state and stop rebuilding a whole repository to
   test a single decision. This benefits local operations and Playwright
   too. It requires explicit equivalence tests for the adapter.
2. **Change tests and scheduling only.** Copy prepared repositories, split
   long files and balance workers. Lower product risk, but the real lifecycle
   and recovery proofs still perform hundreds of process launches per case.
   Even one such case can determine the entire command's duration.

Simply running both suites at once cannot get below the longer suite.
Increasing deadlines, dropping integration cases, accepting cached passes,
turning off file isolation or excluding slow code from coverage are not
solutions.

## Design

The following implementation choices and time budgets are engineering
proposals. The command, scope, priorities and acceptance conditions above
are the owner's decisions.

### Keep the measurement honest

Use the [pinned Node and npm](../../../package.json), Git Bash, installed
Chromium and the same local disk, Git version and output redirection for
both sides of a comparison. Record the commit, worktree changes, worker
counts, cache state and competing jobs. Do not change machine settings.
Time from launching Bash through the command's exit, including process
startup, transforms, fixtures, teardown, coverage reports and any waiting.
Dependency and browser installation are prerequisites, not part of the run.

Record both suites' wall times, top file and case durations, case inventory,
failures, skips and all four coverage measures. For a focused diagnosis,
count Git operations by verb and union their start-to-close intervals.
Keep that probe outside the timed acceptance run. Do not log arguments,
paths to private repositories, environment contents or record bytes.
Capture the browser and server results separately when diagnosing a failure;
never turn those into a passing combined result.

On `a126fd192`, [the existing architecture check](../../../src/server/core/architecture-rules.test.ts)
counts 515 lines for `IssuesPage.svelte` and requires fewer than 500. This
is independent of the reported Git timeouts. Recheck the target base before
benchmarking. Resolve that failure separately; do not waive the assertion
or count a failing candidate. If the original command still times out,
record the failure and measure the candidate against the absolute limit.
A failed baseline prevents a full-suite speedup claim, not acceptance of
a passing candidate under 120 seconds.

### Replace repeated Git reads with bounded operations

Keep the change inside the [Classic Git adapter](../../../src/server/slices/repo-connectors/local-git/).
Callers need typed records and exact branch heads, not Git protocol details.

- **Read several refs at one observation point.** Extend [ref reads](../../../src/server/slices/repo-connectors/local-git/refs.ts)
  to resolve a bounded set of validated branch names with one `for-each-ref`.
  Match full ref names, not prefixes. Preserve missing, symbolic, invalid
  and unavailable outcomes. Start with base/head in [pull reads](../../../src/server/slices/repo-connectors/local-git/pulls.ts)
  and adjacent reads in [connector verification](../../../src/server/slices/repo-connectors/local-git/connector.ts).
  This is not an atomic snapshot or a substitute for a write precondition.
- **Read a committed tree once per operation.** Where [the tracker](../../../src/server/slices/repo-connectors/local-git/tracker.ts)
  already validates `ls-tree` at a pinned commit, pass that path-to-blob
  mapping through the read. Resolve only the requested paths. Use it for
  `listRecords` and [checkpoint import](../../../src/server/slices/repo-connectors/local-git/checkpoints.ts)
  rather than opening a new process per issue, comment, pull or history
  record. Never return shared mutable parsed records. Do not fetch unrelated
  attachments, broaden accepted paths or require a full tree for a single
  lookup that does not already need one.
- **Bound the batch.** Use the existing [Git process wrapper](../../../src/server/slices/repo-connectors/local-git/git.ts)
  with a finite stdin and one child per group. Start with four validated
  full blob IDs per call, matching the current concurrent read bound.
  Parse binary output by advertised byte count, not by splitting payloads
  on newlines. Verify order, ID, type, size, separators and exact end of
  output. Bound aggregate bytes including headers and retain each caller's
  [per-record limit](../../../src/shared/slices/artifacts/constants.ts).
  No partial list on missing, unexpected, oversized, truncated or malformed
  output. Preserve sanitized Git errors, drift reporting, schema checks and
  cancellation. Keep the single-object path for isolated reads.

There is **no cache of live refs, configuration, authorization or filesystem
identity**. Discard read state at the end of the operation; never reuse it
across a mutation, reconnect, publication, recovery or final verification.
Retain exact-root checks, the stripped child environment, disabled hooks,
private clones, occupancy and ancestry checks, expected old refs, index and
prepared-ref locks, and post-write verification. Leave the SQLite receipt,
effect reconciliation, owner confirmation and ownership-epoch rules intact.
An uncertain write must not be retried as a read optimization.

### Pay for real Git where Git is the behavior

- Build an immutable seed repository once per isolated test file and copy
  it to a new directory per case using the existing [template pattern](../../../src/server/slices/agents/agent-scripts.test-helper.ts).
  Use the [migrated database snapshot](../../../src/server/core/persistence/test-db.test-helper.ts)
  from test-only code for fresh independent databases. Keep real migrations
  in migration tests. Separate database and data-directory setup from
  repository creation: adoption needs a fresh instance, not a second
  disposable project before cloning the first.
- Reinspect and bind each copy. Never copy an old identity, active lock,
  live connection, linked worktree or shared writable object store. Register
  cleanup for each owned resource, wait for children to close before
  deleting directories and exercise the failure and cancellation paths.
- Preserve one **uninterrupted** real-Git case in every full run: create
  the issue, start the run, plan in its private clone, approve, implement,
  review and explicitly merge the reviewed tips. Verify the target commit
  and original checkout contents. Keep the same repository and factory
  throughout. No saved checkpoint, fake Git or handoff substitutes for any
  step. The existing simulated Copilot turns stay local to the test.
- Split the side cases into independent files by behavior: checkpoint
  validation and replay, workspace and planning, adoption and takeover.
  These may start from prepared committed states. Keep real Git proofs of
  directory replacement, dirty checkout preservation, drift, occupied
  targets, compare-and-swap publication, uncertain receipts, manual merge
  and interrupted recovery. No test may depend on another test having run
  first.
- Exercise combinations of malformed records, revision choices and
  decision rules against the same production validation logic with typed
  inputs. Keep representative malformed trees and changed refs through
  Git. Do not emulate Git commands or replace the only integration proof
  of a behavior. Apply the same distinction to the [workspace cases](../../../src/server/slices/runs/runtimes/factory-managed/workspace/workspace.test.ts).
  Track every existing assertion group through the split.

### Shorten Chromium's longest files

Keep [real Chromium coverage](../../../vitest.ui.config.ts). Split the
measured long files into independently scheduled, colocated behavior
groups. Start with issue drafting, attachments and publication; separate
run decisions, recovery and file review. Then address job editing versus
execution, and shell navigation versus account and feedback behavior.
Re-rank on the actual base before splitting smaller files.

Share builders, not mounted views, mutable stores or browser state.
Measure mount, interaction, waiting and cleanup separately. For mocked
requests, wait on the response or rendered outcome the test controls;
advance virtual time only when the behavior is a timer. Avoid redundant
viewport changes and full-page setup for local decisions. Preserve real
input, focus, routing, accessibility, layout and cancellation checks.
Restore timers, globals, history, storage, viewport and mounts per case.
Do not run cases concurrently against one document.

### Schedule for elapsed time, not worker count

Start with the existing sequential command and independent reports.
Aim for **65 s server/shared, 40 s Chromium, 10 s other overhead**, leaving
five seconds of margin. These are diagnostic budgets, not new timeouts.
Measure worker settings on the same workload, starting from the current
eight [server workers](../../../vitest.config.ts) and the browser default.
Avoid multiplying file workers by concurrent Git-heavy cases.

If both stages pass separately but their sum still misses the target,
compare bounded overlap using the [existing parallel runner](../../../scripts/run-parallel.mjs)
with separate reports and non-conflicting caches. Adopt it only if the
combined command gets faster, either gate still fails the command, errors
are visible and cancellation leaves no children. Otherwise keep sequential
execution and address the next measured bottleneck. Do not add a daemon,
machine-wide coordinator, dependency or alternate runtime.

### Repeat edits and the next tooling work

Compare warm Vitest watch to warm Vitest watch, without coverage on either
side. Use the server config and `vitest.ui.config.ts` in their own processes.
After initial collection and a warm-up, make the same reversible source
edit on the base and candidate in each of these three workloads:

| Edit | Observe |
| --- | --- |
| [Tracker](../../../src/server/slices/repo-connectors/local-git/tracker.ts) | Affected server tests, including real Git |
| [Issues page](../../../src/web/slices/issues/IssuesPage.svelte) | Affected Chromium tests |
| [Shared identifier contract](../../../src/shared/core/constants.ts) | Both consumers, ending at the later result |

Time each save through the final relevant test result, including debounce.
Record cold startup separately. Freeze the edits and expected behavior
groups before optimizing, verify a deliberate failure is detected, and
restore the clean inputs. For each workload publish three successful warm
samples per revision, case lists and medians. **Each** candidate median
must be at most one tenth of its own baseline. Do not average across edits
or count a missed invalidation, zero tests or a failing baseline as a win.
Report an unmeasurable comparison as unresolved.

Use [changed-test commands](../../../CONTRIBUTING.md) for one-shot feedback
only. If runtime inputs such as SQL, bundled scripts, configuration or
fixtures make selection uncertain, run the affected full suites. Neither
watch nor changed tests can satisfy the coverage gates.

After coverage, time Playwright with a fresh production build separately
from building it. Start with [the Classic Git flow](../../../src/web/slices/repo-connectors/LocalGit.e2e.test.ts)
to measure how much the adapter work carried over. Preserve independent
data directories, ports, real browser actions and teardown. Track ordinary
Vitest, cold and warm `npm run check`, and `npm run build` separately.
Live provider actions, compiler upgrades and changes to external waits
are outside this coverage project.

## Acceptance and handoff

1. On comparable checkouts, record the original and candidate results.
   Run one cold and two successive warm full commands without competing
   validation jobs. Cold means a prepared checkout without generated Vite
   or Vitest caches; warm means rerunning with transforms available, **not**
   reusing test outcomes. Each candidate run must exit zero in **<120 s**.
   Report all timings, not just the best. A timeout, retry to green,
   incomplete report or skipped stage is a failed measurement.
2. Run two full commands together in separate prepared worktrees. Record
   both elapsed times and require both to pass without retries, timeouts,
   leaked processes, data collisions or temporary-directory errors.
3. Retain file isolation, the existing timeouts, test discovery and
   production coverage scope. Each report independently requires at least
   **95% statements, branches, functions and lines**. Reconcile renamed
   tests and existing platform skips; no silent loss of cases. Exercise
   malformed batches, exact ref matching, fresh observations after writes,
   independent fixture mutations and failure propagation. Prefer stable
   command-count assertions over wall-clock assertions in unit tests.
4. Run the normal check, build and Playwright commands. Preserve strictness,
   package contents and the offline container check. Update the explicit
   [container allowlist](../../../.containerignore) for every changed input.
   Document verified commands and results, including misses. Keep the
   repeat-edit measurements separate from the full-run claim.

The builder chooses helper names, exact split points, worker counts and
whether measured overlap is worthwhile. If the target remains unmet,
report which cases and operations set the floor and revisit the design;
do not silently lower the quality bar.

This is an internal performance change, not a new storage, protocol,
runtime or trust decision. Preserve [ADR 0002](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md),
[0003](../../adr/0003-backend-one-node-process-fastify-modular-monolith.md),
[0004](../../adr/0004-storage-embedded-sqlite-and-a-separate-vault.md),
[0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md)
and [0026](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md).
The [Classic Git proposal](../../adr/0034-classic-git-local-repositories.md)
and [threat model](../../architecture/threat-model.md) describe the checks
that must survive the optimization.
