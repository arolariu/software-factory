# Fast Tooling Wave 3 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Pass both full Vitest coverage gates in under 120 seconds on the Windows development machine and make each of three warm edits at least 10x faster.

**Architecture:** Group compatible reads inside the Classic Git adapter, never across writes. Separate the real uninterrupted issue-to-merge proof from tests of individual rules, and give the longest Chromium files independently schedulable behavior groups. Keep the combined command authoritative; tune workers only after reducing the work.

**Tech Stack:** Node 24.22.3, npm 12.2.3, Git Bash, Git 2.38+, TypeScript 7.0.2, better-sqlite3 13.2.0, Vitest/V8 5.1.1, Svelte 5.58.0, Playwright 1.65.1 and Chromium.

**Spec:** [Fast tooling, Wave 3: both full coverage suites in under two minutes](../specs/2026-12-19-fast-tooling-wave-3-design.md)

## Global Constraints

- Run from the repository root in Git Bash. `npm` below means the pinned CLI, not a different version found first on `PATH`. No new dependencies, services, flags or machine-wide settings.
- Full means `npm run coverage`: fresh results for both suites, each at least 95% statements, branches, functions and lines. Keep V8, file isolation, original discovery and exclusions, `--testTimeout=15000` and the existing per-case deadlines. No retries to green or cached passes.
- Preserve real Chromium and one continuous, real Git issue-to-merge test. Same owner, factory and repository throughout; only the existing Copilot turns are simulated. No network or live proofs.
- Keep the [Classic Git checks](../../architecture/threat-model.md#boundaries), receipts, effect reconciliation, public failures, wire formats and database schema. No new trust or persistence decision.
- Keep strict types, colocated tests, non-test files at most 1,000 lines, existing build outputs and offline container verification. Include each new file in `.containerignore` in its task. Do not remove production code from the coverage denominator.
- Use the [contributor checks](../../../CONTRIBUTING.md) and commit only the task's changed paths, with the required co-author trailer. Stop on unrelated changes to those paths.

## Review Focus

1. A ref prefix, symbolic alias or concurrent movement must not look like the requested direct head or authorize a later write (Task 1).
2. Embedded newlines, duplicate IDs and truncated or oversized replies must not shift blob boundaries or yield a partial record set (Tasks 2-3).
3. Repository copies must not share identity, locks, mutable Git objects, receipts or open handles, even after failed setup (Task 4).
4. A late browser response after teardown, retarget or navigation must not change the next draft, job or owner's state (Tasks 7-8).
5. A failed gate, cancelled child or missed shared-file invalidation must never produce a fast green result (Tasks 9-10).

---

## File map and order

Paths below are relative to these roots. Tests retain their original names
and assertions unless explicitly split; record the new location of each
moved case.

| Key | Root | Responsibility |
| --- | --- | --- |
| `L` | `src/server/slices/repo-connectors/local-git` | Ref and blob reads, tracker, checkpoints, Git fixtures and lifecycle |
| `S` | `src/server` | Composition, shared test database and runner tests |
| `W` | `src/server/slices/runs/runtimes/factory-managed/workspace` | Real clone, merge and conflict tests |
| `I`, `R`, `J` | `src/web/slices/issues`, `src/web/slices/runs`, `src/web/slices/jobs` | Browser tests and their local builders |
| `H` | `src/web/shell` | Navigation and account tests |

Record the baseline first. Tasks 1-6 are the server track; Tasks 7-8 are
the browser track. They can be reviewed independently. Do not benchmark
them simultaneously. Tasks 9-10 accept the combined result. For test-only
reorganizations the red signal is the measured cost or a missing behavior
in the inventory, not a new assertion about test code.

### Baseline: freeze the workload before changing it

**Files:** Read `package.json`, `vitest.config.ts`, `vitest.ui.config.ts`,
`S/core/architecture-rules.test.ts:455-457` and the spec. Write timings and
inventories only to a private directory outside the checkout.

- [ ] Verify `node --version`, `npm --version`, `git --version`, `git rev-parse HEAD` and `git status --short`. Use the same prepared machine, disk, tools, redirects and load for both revisions. Separate dependency installation from timing.
- [ ] Run `npm test -- architecture-rules.test.ts -t "enforces zero violations"`. On `a126fd192` this failed independently: 515 lines in `IssuesPage.svelte`, expected `<500`. Record it and secure a separate resolution for acceptance. Do not adjust the limit here.
- [ ] Record discovery with `npm exec -- vitest list --filesOnly --json="$OUT/server.json"` and `npm exec -- vitest list --config vitest.ui.config.ts --filesOnly --json="$OUT/ui.json"` where `OUT` is the private directory. Use the JSON files, not stdout, which can contain Vite notices. Expect 248 and 92 files on this base; inventory actual cases and platform skips from results, not these counts alone.
- [ ] Time the original `npm run coverage` once from **outside** Git Bash, including startup and report writing. Keep the exit status. If server fails, run `npm exec -- vitest run --config vitest.ui.config.ts --coverage --testTimeout=15000` separately for diagnosis. Never add independently timed runs and claim a combined pass.
- [ ] Record Task 9's three warm baselines now. Also capture the slowest file/case names and durations. For the move case use `npm test -- pulls.test.ts -t "resumes the original run only" --reporter=verbose`. A temporary counter around asynchronous Git spawn-to-close and synchronous Git calls measured 181 launches across 34-35 seconds in two trials. Count verbs and union overlapping intervals; never record arguments, environment or payloads. Remove instrumentation before acceptance.

### Task 1: Resolve adjacent direct heads in one Git call

**Files:** Modify `L/refs.ts:21-32`, `L/connector.ts:82-97,149-151`,
`L/pulls.ts:38-43,138-139`; test `L/tracker.test.ts`, `L/connector.test.ts`.

**Interfaces:** Add `observeHeads(repo: GitRoot, names: readonly [string] | readonly [string, string]): Promise<(name: string) => string | null>` in `refs.ts`. Keep `branchHead(repo: GitRoot, branch: string): Promise<string | null>`.

- [ ] Add `reads only exact direct refs and never reuses a prior observation`. With `localFixture()`, create `topic/child` but not `topic` and spy on `commands.gitText` after setup, following `merge.test.ts`. Assert:

  ```ts
  const first = await observeHeads(repo, ['main', 'topic']);
  expect([first('main'), first('topic')]).toEqual([initial, null]);
  expect(spy.mock.calls.filter(([, args]) => args[0] === 'for-each-ref')).toHaveLength(1);
  expect(() => first('unrequested')).toThrow('INVALID_REQUEST');
  expect(await branchHead(repo, 'later')).toBeNull();
  git('branch', 'later', initial);
  expect(await branchHead(repo, 'later')).toBe(initial);
  ```

  Also exercise duplicate input names, a symbolic second ref (`LOCAL_GIT_UNSAFE`), a moved head on a second call and a failing Git command (`LOCAL_GIT_UNAVAILABLE`, not `null`). Restore the spy in `finally`.
- [ ] Run `npm test -- tracker.test.ts -t "reads only exact"`; expect the missing observation interface or two launches.
- [ ] Validate names with `branchRef`, check repository identity, and call the existing `gitText` once with distinct full names. Match exact NUL-delimited names. Validate each requested result when consumed: check artifact drift and record it **before** a target error can mask it. Use the lookup only within the immediate read. Preserve single-ref callers.
- [ ] Replace the adjacent pairs in `verify`, the final `connectLocal` recheck, and pull lookup/creation. Do not reuse the initial preview at the recheck. Do not change `commitRefs`, config reads, locks, verification after publication or the merge decision.
- [ ] Run `npm test -- tracker.test.ts connector.test.ts merge.test.ts transport.test.ts`. Require green including changed configuration and the late linked-checkout refusal.
- [ ] Commit `perf(repo-connectors): group direct Git head reads`.

### Task 2: Read bounded groups of immutable blobs

**Files:** Create `L/tracker-blobs.ts`, `L/tracker-blobs.test.ts`. Consume
`L/git.ts:24-78`, `L/refs.ts` and `src/shared/slices/artifacts/constants.ts`.

**Interfaces:** `readBlobGroup(repo: GitRoot, ids: readonly string[], signal?: AbortSignal): Promise<Buffer[]>`. One to four full object IDs in requested order. No path input or long-lived child.

- [ ] Add `returns exact bytes in request order including repeats`. Write an empty blob and one containing `Buffer.from([0, 10, 255, 10])` in a temporary real repository. Call with `[binaryId, emptyId, binaryId]`; expect `[binary, Buffer.alloc(0), binary]` and one `cat-file` invocation. Mutate one result and verify the other is independent.
- [ ] Add `never accepts a partial group`. Spy only on `gitBytes` to inject malformed output: `missing`, wrong ID/type, non-decimal or excessive length, truncated bytes, missing separator, missing final record or extra bytes. Assert `await expect(readBlobGroup(repo, ids)).rejects.toMatchObject({ code: 'LOCAL_GIT_UNAVAILABLE' })`. A valid 524,288-byte record succeeds; 524,289 fails. Invalid IDs or group lengths 0/5 reject `INVALID_REQUEST` before spawn. Exercise a cancelled real read.
- [ ] Run `npm test -- tracker-blobs.test.ts`; expect the absent reader.
- [ ] Check the repository and `objectId` for each input. For one blob keep `cat-file blob`. Otherwise send newline-terminated IDs to `gitBytes` with `['cat-file', '--batch']`, existing signal handling and `limit: ids.length * (RUN_SNAPSHOT_MAX_BYTES + 64)`. For each ID consume a bounded header, exactly the declared bytes, then one LF; require exact EOF. Bound each blob separately. Return no results until all frames validate. Map transport/framing errors to `LocalGitFailure`; do not expose stdout or stderr.
- [ ] Rerun the same command; require all cases to pass against real Git and the malformed frame matrix.
- [ ] Commit `perf(repo-connectors): batch bounded tracker blob reads`.

### Task 3: Share one validated tree within a tracker read

**Files:** Modify `L/tracker.ts:57-102`, `L/work-items.ts:53-55,122-161`,
`L/checkpoints.ts:60-160`, `L/pulls.ts:52-55`; test `L/work-items.test.ts`,
`L/tracker.test.ts`, `L/pulls.test.ts`. Update the Classic Git implementation
notes in `docs/architecture/README.md`, the `0034` row in `docs/adr/README.md`
and the read step in `docs/architecture/diagrams/s2-connect-a-repository-and-sync.md`.

**Interfaces:** In `tracker.ts` introduce `openTrackerView(repo: GitRoot, head: string): Promise<TrackerView>` with `readonly paths: ReadonlyMap<string, string>` and `bytes(paths: readonly string[]): Promise<Buffer[]>` for up to four paths. Extract `decodeRecord<S extends TSchema>(bytes: Buffer, schema: S): Static<S>` from `readRecord`. Change `listRecords<S extends TSchema>(view: TrackerView, prefix: string, schema: S): Promise<Static<S>[]>`. Use Task 2 for each group.

- [ ] In the existing two-issue test, spy on `gitText` and `gitBytes` **only around** `reopened.issues()`. Assert `expect(rows.map(r => r.key)).toEqual(['2', '1'])`, one `ls-tree` and one `cat-file --batch`. Add `reads nine records in 4/4/1 groups` with one synthetic publication, requiring three blob commands and stable order. An empty prefix match launches none.
- [ ] Test `uses the requested commit, not the last operation`: read, edit, reread; expect the old view to yield the old bytes and a new view to show the new revision. Invalid tree modes, missing referenced history, corrupt JSON or schema mismatches must still fail with their existing problem codes.
- [ ] Run `npm test -- work-items.test.ts tracker.test.ts`; expect repeated `ls-tree`/`cat-file` or the missing view.
- [ ] Bind `trackerPaths` once to the checked repository and immutable head. Resolve only approved paths, never whole attachment bodies. Parse a new record for every caller. Keep direct `readRecord` for one-off lookups. Pass the view to the issue and pull lists, grouping requested comment pages in descending order without crossing the cursor.
- [ ] In `readAll` and `read`, use the same checked tree for the current head and a distinct one for a different root. Group independent record and history reads only after validating their paths. Retain manifest, counts, issue revision, branch, history and effect checks. Do not group reads across a mutation; the verification following `tracker.write` starts from a fresh head.
- [ ] Run `npm test -- work-items.test.ts tracker.test.ts pulls.test.ts connector.test.ts local-git.test.ts`; require unchanged failure semantics, no partial imports, and fewer processes than the baseline move case. Document only the implemented read change.
- [ ] Commit `perf(repo-connectors): reuse a pinned tracker tree per read`.

### Task 4: Stop rebuilding unused test repositories

**Files:** Modify `L/fixtures.ts:12-56` and its callers in `L/{connector,merge,pulls,source,tracker,transport,work-items}.test.ts`, `S/slices/repo-connectors/routes.test.ts` and `S/core/composition/local-git.test.ts`. Test in `L/connector.test.ts`.

**Interfaces:** Factor out `localInstance(db: SQLite.Database): { db: SQLite.Database; base: string; data: string }`. Make `localFixture(db: SQLite.Database)` and `connectedFixture(db: SQLite.Database)` retain their current inferred result shapes. Pass `openMigratedTestDb()` from `S/core/persistence/test-db.test-helper.ts` at test-only call sites; do not import a test helper into the production build graph.

- [ ] Add `isolates two copies after a failed first operation`. Mutate one copy's README, refs and owner row, then refuse a write to its checked-out `main`. Expect `LOCAL_GIT_CHECKED_OUT` and no leftover `index.lock`. Expect the second copy's original bytes, absent new branch and unchanged login. Assert `expect(a.repo.identity).not.toBe(b.repo.identity)` and `expect(b.db.pragma('foreign_keys', { simple: true })).toBe(1)`. Check that setup-only adoption creates a data directory but no throwaway `project`.
- [ ] Run `npm test -- connector.test.ts -t "isolates two copies"`; expect missing `localInstance` or extra repository creation.
- [ ] Use `localInstance` for the database, seed rows and cleanup. Lazily build one committed `main` template per isolated file; copy it using `cpSync` into a unique directory per case as in `W/workspace.test.ts:54-112`. Never share writable objects or absolute remote paths. Reinspect each copy, restage the selection and connect through the actual connector. A failed first seed must not be published.
- [ ] In `adopt` and the fresh-instance graft test use only `localInstance` before the real independent clone or selection. Keep explicit migration paths unchanged. Close services, Git children and databases before removing their directories, including on failed setup. Use `afterAll` only for the owned template.
- [ ] Run `npm test -- src/server/slices/repo-connectors local-git.test.ts --sequence.shuffle.files --sequence.seed=19`. Require no leaked locks, cleanup errors or fixture coupling. Run `npm run check` and require no diagnostics.
- [ ] Commit `perf(test): seed independent Classic Git fixtures`.

### Task 5: Keep a continuous lifecycle and isolate the side cases

**Files:** Modify `L/pulls.test.ts:14-514`, `L/checkpoints.ts`; create
`L/pulls.test-helper.ts`, `L/pulls-planning.test.ts`, `L/pulls-checkpoints.test.ts`
and `L/pulls-takeover.test.ts`.

**Interfaces:** Move `runService`, `writePlan` and `adopt` unchanged after
Task 4 into the test helper. `type Connected = Awaited<ReturnType<typeof connectedFixture>>`;
`adopt(fixture: Connected)` must open a fresh instance. Extract the production
predicate `validateCheckpointLinks(snapshot: LocalCheckpoint, issue: LocalIssue, pull: LocalPull | null, branch: Static<typeof LocalBranch> | null): void` in `checkpoints.ts`. Keep path, repository and history membership checks at the reader.

- [ ] Keep `runs a local plan in a private clone` in `pulls.test.ts`. Compare its case duration and Git calls before and after. Assert the ordered planner, implementer and reviewer launches, matching reviewed tips, `expect(checkpoint().status.state).toBe('completed')`, the merged README and preservation of the user's original edits. Do not restart the run, import state or mock Git between these points.
- [ ] Add `rejects mismatched checkpoint links` by varying issue revision, pull identity, head, branch epoch or missing branch on typed data from the real snapshot. Assert `expect(() => validateCheckpointLinks(snapshot, issue, pull, branch)).toThrow('LOCAL_GIT_DRIFT')` for each mismatch and no throw for the intact inputs.
- [ ] Run `npm test -- pulls.test.ts pulls-checkpoints.test.ts -t "checkpoint links|private clone"`; expect the missing validator or the baseline long case. Extract existing comparisons into the predicate; use it in the real reader. Keep actual invalid-tree imports for path, mode, history and missing-blob handling.
- [ ] Put repository relocation, planning retry and frozen issue-revision cases in `pulls-planning`. Move stale writers, lost acknowledgment and corrupt imports to `pulls-checkpoints`. Move evidence retirement and interrupted claims to `pulls-takeover`. Separate manual integration and re-adoption from the continuous proof using independent verified committed inputs. Keep the database interruption and real recovery, no-op replays, changed target, missing branch and unresolved effect checks.
- [ ] Run `npm test -- pulls.test.ts pulls-planning.test.ts pulls-checkpoints.test.ts pulls-takeover.test.ts --reporter=verbose`. Confirm all nine original behavior groups and the new predicate cases. If the continuous test alone exceeds the 65 s server budget, profile its stages before wider runs; do not replace it with checkpoint handoffs.
- [ ] Commit `perf(test): isolate Git planning and takeover scenarios`.

### Task 6: Reduce repeated workspace setup under contention

**Files:** Modify `W/workspace.test.ts:54-154,161-1538`. Keep the production `GitWorkspacePort` unchanged.

**Interfaces:** Preserve `createRepoFixture(registerCleanup: RegisterCleanup): TestFixture` and `pushRemoteCommit(fixture, branch, files, message): Promise<string>`. Use the existing private seed and bare remote per case.

- [ ] Run `npm test -- workspace.test.ts --reporter=verbose`. Record the conflict, trailer, diverged-head and inherited-workflow cases. Compare serial execution with the existing `describe.concurrent` group under the same load.
- [ ] Move input-only rejection cases ahead of unnecessary clone setup. For repeated conflict setup, copy a prepared bare history and matching seed into each case **before** the operation being tested. Rebuild per-case remote paths. Never copy an active merge, index lock or the workspace under test. Keep real push, divergence, conflict, protected-file and cleanup assertions.
- [ ] Repeat the command with `--sequence.shuffle.tests --sequence.seed=19`. Require the existing cases, including both inherited-workflow outcomes, to pass within their 60 s deadlines. Keep the faster stable grouping, not an extra worker pool.
- [ ] Commit `perf(test): reuse isolated workspace histories`.

### Task 7: Split issue composition and run detail in Chromium

**Files:** Keep `I/IssuesComposer.test.ts` and `R/RunDetailPage.test.ts`. Create
`I/IssuesAttachments.test.ts`, `I/IssuesDrafting.test.ts`, `R/RunDecisions.test.ts`,
`R/RunEvidence.test.ts`, `R/RunRecovery.test.ts`, `R/run-detail.test-helper.ts`.
Reuse `I/work-pages.test-helper.ts`.

**Interfaces:** Move `R/RunDetailPage.test.ts:37-134` into `makeRunDetail(): RunDetail` returning fresh data and preserve the typed `ok`/`off` inputs. Keep mount handles and mutable browser state in each case. No new production interface.

- [ ] Run `npm exec -- vitest run --config vitest.ui.config.ts IssuesComposer RunDetailPage --reporter=verbose`. Record the slowest cases, separating time to mount, wait and interact in the worst examples. The reported branch had 127.51 s and 120.58 s files; use current measurements to balance the split.
- [ ] Preserve `cancels a pending draft on close` with `expect(signals[0]?.aborted).toBe(true)` and stale-result rejection after re-entry. Preserve the run feedback case: `await expect.element(field).toHaveValue('Include the acceptance checks')` after owner discovery, keep it on cancelled navigation and clear it on confirmed departure.
- [ ] Keep issue creation, labels, receipts and retargeting in the original. Move upload/drop/recovery to attachments and AI generation, undo and cancellation to drafting. Replace polls on controlled fake requests with start/finish promises (`Promise.withResolvers`), then await the actual rendered outcome. Drive only intentional timers with virtual time.
- [ ] Keep run navigation and overview in the original. Separate plan decisions/feedback, file/diff/evidence review and retry/takeover/activity. Mount `RunView` or `IssueComposerPanel` directly only where page routing is not under test. Retain real user events, focus and browser layout checks.
- [ ] Run `npm exec -- vitest run --config vitest.ui.config.ts IssuesComposer IssuesAttachments IssuesDrafting RunDetailPage RunDecisions RunEvidence RunRecovery --sequence.shuffle.tests --sequence.seed=19`. Verify the full moved inventory, cleanup of telemetry, globals, history and timers, and reduced longest-file time.
- [ ] Commit `perf(web): split composer and run detail tests by behavior`.

### Task 8: Separate job and shell workflows

**Files:** Modify `J/JobsPage.test.ts`, `H/AppShell.test.ts`. Create
`J/jobs-page.test-helper.ts`, `J/JobEditing.test.ts`, `J/JobOutput.test.ts`,
`H/app-shell.test-helper.ts`, `H/ShellAccount.test.ts`, `H/ShellFeedback.test.ts`.

**Interfaces:** Move the existing `MockServerState`, `makeRepo`, `makeExecution`, `makeSeededJobs` and `installMockApi(state: MockServerState)` from `J/JobsPage.test.ts:23-473` with unchanged types. Reuse the shell `Reply` type and `connected` builder from `H/AppShell.test.ts`; no shared app or DOM node.

- [ ] Run `npm exec -- vitest run --config vitest.ui.config.ts JobsPage AppShell --reporter=verbose`. Preserve `keeps a delayed contract save` with `await expect.element(branch).toHaveValue('digest-next')` after the late response. In shell draft recovery check `expect(signal?.aborted).toBe(true)` after navigation and that a late enhancement never replaces the original draft.
- [ ] Keep job list and sync in the original, move contracts/versions to editing and executions/draft publication to output. Keep routing, rail and any direct slice imports in `AppShell.test.ts`; move owner, scope and access changes to account, notifications and shortcuts to feedback. Do not expand shell import exemptions.
- [ ] Establish the default viewport once per file where possible. Restore it after any viewport-changing case, including exceptions. Unmount and restore mocks, timers, storage, titles, preferences and history after each case. Do not parallelize against a shared document.
- [ ] Run `npm exec -- vitest run --config vitest.ui.config.ts JobsPage JobEditing JobOutput AppShell ShellAccount ShellFeedback --sequence.shuffle.tests --sequence.seed=19`. Compare cases and durations, then run the complete UI coverage command from Baseline. Require all four measures >=95%, including branches.
- [ ] Commit `perf(web): isolate browser job and shell workflows`.

### Task 9: Prove each repeat edit separately

**Files:** Document the measured workflow in `CONTRIBUTING.md`. Use `vitest.config.ts`, `vitest.ui.config.ts` and the three spec inputs. No permanent benchmark mutations.

**Interfaces:** Two resident runners, `npm exec -- vitest --watch` and `npm exec -- vitest --watch --config vitest.ui.config.ts`, without coverage. Use the same settings before and after. Start from a disposable clean checkout; stop the runners at the end.

- [ ] On both revisions, record startup separately. After collection and one warm-up, toggle one edit per save: explicit versus default UTF-8 in `L/tracker.ts` `jsonEntry`; add/remove an inert `data` attribute on the `work-page` root of `I/IssuesPage.svelte`; equivalent template literal versus string concatenation for `OPAQUE_ID_PATTERN` in `src/shared/core/constants.ts`. Confirm each save changes transformed input and triggers the expected cases.
- [ ] Inject one deliberate failing assertion in a known affected case per consumer, wait for that edit to settle, then exercise the corresponding source change. Require the failure to be reported again; restore the assertion and confirm green. For the shared edit require both processes to rerun. A missing group or stale green result invalidates the sample.
- [ ] Record three successful saves per workload from write completion through the final affected result, including debounce and the later runner for shared changes. Compare the same behavior groups. Require `candidateMedianMs * 10 <= baselineMedianMs` **three separate times**, once per workload. No ratio when the original cannot pass.
- [ ] If slow, use the rerun list to locate the remaining expensive affected groups and return to the owning task. Do not filter out a slow consumer. Document the changed-test commands as one-shot feedback only; run the relevant full suites when SQL, scripts, configuration or runtime inputs make selection uncertain.
- [ ] Restore only benchmark edits, verify `git status --short`, and commit `docs: describe measured warm verification workflows`.

### Task 10: Fit the two complete gates into the budget

**Files:** `vitest.config.ts`, `vitest.ui.config.ts`, `package.json` only if the measured schedule changes; `S/core/tooling-scripts.test.ts` if changing orchestration. Reuse `scripts/run-parallel.mjs`. Record verified results in `CONTRIBUTING.md` or the implementation PR.

**Interfaces:** Keep `npm run coverage`, `coverage/server/coverage-summary.json` and `coverage/ui/coverage-summary.json`. Exit zero only after both current runs pass. `runParallelTasks` is an existing option, not a requirement.

- [ ] Start sequentially. Compare `npm exec -- vitest run --coverage --testTimeout=15000 --maxWorkers=4` with 6 and 8 workers; for the standalone UI command from Baseline compare the default, 4 and 8. Change one variable at a time, stop once budgets are met and repeat the winner. Aim for 65 s server, 40 s Chromium and 10 s other overhead. Use fresh reports and verify all four thresholds per report.
- [ ] Only if the sum still misses 120 s, compare bounded overlap using `scripts/run-parallel.mjs` with distinct labels, cache paths and existing report directories. First exercise both failure orders in `tooling-scripts.test.ts` with a failing child and a sleeping sibling: `expect(result.exitCode).not.toBe(0)` and `expect(stillAlive).toBe(false)`. Run `npm test -- tooling-scripts.test.ts`. Retain overlap only if it improves combined elapsed time and preserves failure output and cleanup; otherwise keep `&&`.
- [ ] In a disposable checkout, force a controlled failure in each suite in turn. Include a coverage-only failure by temporarily raising one threshold above the measured percentage. Require a nonzero combined exit, visible diagnosis, no orphan workers and no stale summary accepted as current. Restore before timing. Never run these probes as nested full suites inside Vitest.
- [ ] Time one prepared cold checkout with no generated Vite/Vitest caches, then two warm full reruns on the same checkout. No competing builds, watchers or coverage. Require **each** command to exit zero in `<120,000 ms` with both new reports, no added skips, timeouts, retries or lost cases. Record all three times and Task 9's independent results. A failed original is not the denominator of a speedup claim.
- [ ] Start the same command simultaneously in two separate prepared worktrees. Both must pass without timeouts, collisions, cleanup errors or retries. Record both times without applying the solo limit. If either fails, revisit worker counts and the longest cases, not timeouts.
- [ ] Time cold and warm `npm run check`, ordinary `npm test` and `npm exec -- vitest run --config vitest.ui.config.ts`. Require zero diagnostics and failures.
- [ ] Time `npm run build`, then `npm run test:browser` with the isolated local server. Report build and Playwright separately, including `LocalGit.e2e.test.ts`. Require every scenario to pass.
- [ ] Check the offline container inputs and `git diff --check`. Do not claim completion for a missed budget; document the limiting operation and next experiment.
- [ ] Commit the verified schedule and evidence as `perf(tooling): balance full coverage on Windows`.

## Measured results

Windows, Git Bash, Node 24.22.3, npm 12.2.3, Git 2.56.1, 16 logical
processors. These observations are not portable deadlines. The original
21-minute **failed** command is not a baseline for claiming a speedup.
For a like-for-like comparison, both revisions include the merged portal
changes. Timings include Git Bash startup and process exit.

### Full coverage

| Solo command | Before (`025d887f2`) | After (`10e075b69`) | Under 120 s |
| --- | ---: | ---: | --- |
| Cold, dependencies installed | 488.216 s | 370.624 s | No |
| First warm, new coverage | 458.648 s | 311.943 s | No |
| Second warm, new coverage | 472.192 s | 328.253 s | No |

All six commands passed both gates. Median elapsed time fell by 143.939 s
(30.5%, 1.44x). **The two-minute goal remains open.** Two overlapping
checkouts passed in 516.346 s and 515.348 s. In each final run, server/shared
passed 4,052 tests with 7 platform skips and Chromium passed 1,802. The
lowest branch coverage was 95.06% for server/shared and 95.04% for Chromium.
The other three measures exceeded 97% in both suites.

Six server workers and eight browser workers were fast in isolation but a
takeover test timed out under overlap. Four and eight passed under overlap
but took 361.819 s solo. The chosen 30% and 40% yield five and six workers
on this host. The command retains the original timeouts. It isolates Vite
caches and reclaims temporary files even when a sibling is cancelled.
Controlled server failure and a temporary UI threshold of 100% both
produced a nonzero exit; neither override ships. Two runs targeting the
same report directory are different from two worktrees: Vitest rejects
the competitor and the original retains its reports.

The server still determines elapsed time. A separate instrumented run of
the continuous proof and its mirror assertions took 75.04 s, with a Git
process active for 73.29 s. Of 994 launches, 299 were `for-each-ref`, 151
`cat-file` and 101 `config`. The next experiment should count repeated
checks **within each read-only phase** and test alternatives against
concurrent changes of tip and configuration. Do not cache mutable refs or
remove the fresh checks protecting publication. More workers alone did not
close the gap.

Cold/warm `npm run check` took 19.31/6.77 s with no diagnostics. The
production build took 8.58 s. All 17 Playwright tests passed in 29.80 s
including invocation; the Classic Git scenario took 15.8 s.

### Repeat edits

Warm Vitest watch at `4f1072053`, three successful saves after warm-up;
startup excluded. These are intermediate measurements, not a claim about
the final schedule.
For the shared edit, take the later consumer on each save. The server and
shared groups include six additional regression cases. Host load varied,
particularly during the original server measurements.

| Edit | Control median | Candidate median | Observed ratio | 10x |
| --- | ---: | ---: | ---: | --- |
| Tracker | 438.981 s | 163.286 s | 2.69x | Miss |
| Issues page, 818 cases | 53.190 s | 46.061 s | 1.15x | Miss |
| Shared identifier | 425.470 s | 218.352 s | 1.95x | Miss |

| Workload | Control samples (s) | Candidate samples (s) | Passing cases per save |
| --- | --- | --- | --- |
| Tracker | 405.658, 438.981, 460.192 | 175.193, 163.286, 156.237 | 210 to 216 |
| Issues page | 53.190, 57.073, 53.035 | 46.065, 45.100, 46.061 | 818 on both |
| Shared identifier | 420.050, 425.470, 431.011 | 218.352, 211.823, 227.353 | 4,479 to 4,485 |

After splitting, the ordinary portal watcher selected 696 cases (38.029 s
median). The table uses an expanded comparison that included all 818
original cases instead. Earlier expanded trials saw intermittent failures
in screenshot recovery and a narrow confirmation dialog. The former was
fixed by holding the recheck request only after the upload reached the
server, not when file selection returned. Injected failures
in each consumer were detected after source edits and cleared after
restoring the inputs. No artificial edits or trigger overrides ship.
