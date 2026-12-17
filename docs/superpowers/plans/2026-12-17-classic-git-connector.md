# Classic Git Connector Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the owner connect a verified same-host Git repository, manage issues and reviews on its artifact branch, and deliver and recover factory-managed runs without a Git hosting service.

**Architecture:** Implement a `local_git` adapter at the existing repository, artifact and run seams, aligned with the parallel repository connector work. Git holds the portable records and code refs; SQLite holds live execution, intents and projections. Only the factory changes approved refs and the agent works in a private clone.

**Tech Stack:** The repository-pinned Node, npm, TypeScript, Fastify, TypeBox, better-sqlite3, Svelte 5, Vitest, Playwright and Rust/Tauri with `rfd`; system Git 2.38 or newer.

**Spec:** [Approved Classic Git design](../specs/2026-12-17-classic-git-connector-design.md)

## Global Constraints

- One authenticated owner. Local always means on the factory host. Use existing host selection mechanisms, not a browser filesystem dependency, network path, upload or generic `file:` URL.
- `factory_managed` only. No BYOC leases, cloud tasks, scheduled jobs, hidden switches, fallback runtime, repository OAuth or upstream traffic. Copilot inference still needs the owner's usable grant.
- Work only from committed refs in an independent clone. One run branch and local PR per run; generated plan, decision notes and reviews land with the code.
- No checkout, reset, clean or stash in the owner's worktree. No ref update behind any checkout. Merge only after explicit confirmation of a reviewed base and head.
- Keep the owner-scoped orphan branch `software-factory-artifacts-<owner-alias>`. Preserve every structured plan, decision and verdict outside the 512 KiB summary. Do not export secrets, host paths, private sessions or raw prompts.
- Persist intent before Git writes; compare expected old values, confirm outcomes and reconcile uncertainty. The engine alone changes run state. Imported history is inert until explicitly claimed.
- Reuse the pinned toolchain and public slice seams. No new dependency, service, barrel file or implementation file over 1,000 lines. Bash for automation; Cargo `--locked`.
- Every new build input, test and directory under `src/` needs its `.containerignore` entry. Append timestamped SQL in registry order with upgrade tests. Never edit merged SQL or accepted ADR Decision text.
- Verify every task against unchanged hosted behavior. Keep the independent 95% lines, branches, statements and functions gates. Commit only the named task files and their allowlist changes, with the repository's required co-author trailer.

## Review Focus

1. A subdirectory inside a valid parent repo, a substituted directory or a linked Git directory must not grant access to the parent or replacement (Tasks 1, 3).
2. Selecting a repository with a configured upstream and uncommitted changes must neither contact the upstream nor copy or change edits (Tasks 1, 8).
3. Lost acknowledgements between Git and SQLite must not allocate a second issue, publish a duplicate PR, replay a merge or bump an epoch twice (Tasks 4, 6, 9, 11).
4. Coalesced checkpoint writes and oversized summaries must not lose superseded reviews, feedback or decisions (Task 10).
5. A checked-out target, including a clean linked worktree, or a target moved after preview must refuse a portal merge. A deleted run branch alone is not evidence of integration (Task 9).

---

## Execution map

The owner chose **native execution**. Use a dedicated worktree: the enterprise session is changing the connection model concurrently. Base this branch on committed code, not copies of its uncommitted files. At integration, match the shared connector kinds, binding union, module registrations and migration order; never introduce a parallel provider registry or replace the enterprise implementation. Where its proposed interfaces have not landed, extend the current public interfaces only as needed by real callers.

Paths below use `S = src/server/slices`, `D = src/shared/slices`, `W = src/web/slices`, `C = S/repo-connectors`, `L = C/local-git`, `R = S/runs`, `F = R/runtimes/factory-managed`, `A = S/artifacts`, `K = src/server/core`, `P = K/persistence`. A test beside a new module uses `<module>.test.ts`. Each task's **Green** command repeats its **Red** command, then `npm run check` for TypeScript/Svelte. Red means an expected missing behavior, not missing dependencies; Green means zero failures and no new diagnostics.

| Location | Responsibility |
|---|---|
| `D/repo-connectors` and `C/{module,types,routes}.ts` | Non-secret DTOs, owner-only local selection/inspection/connection and bound adapter |
| `L/{git,repository,refs,store}.ts` | Headless local Git, exact-root proof, object/ref transactions, local binding and operation records |
| `D/artifacts` and `A/metadata-sync` | Local manifest, safe paths, complete history, validation, outbox and recovery |
| `L/{tracker,work-items,pulls,source}.ts` | Local records, native issue/PR operations, Git comparisons and document reads |
| `R`, `F`, `S/{identity,repositories,issues,pull-requests}` | Existing engine, workspace, owner access, projections and commands |
| `src-tauri/app/src`, `src/server/main.ts`, `W` | Host-approved selection, unified Connections and local review/merge/recovery controls |

### Task 1: Verify an exact local Git root

**Files:** `L/{git,repository,repository.test}.ts`, `C/types.ts`, `K/http/constants.ts`; `docs/adr/0034-classic-git-local-repositories.md`, ADR index, `GLOSSARY.md`, `docs/architecture/{threat-model,diagrams/t1-trust-boundaries-and-data-flows}.md`. Check the next free ADR number against the enterprise reservation before writing.

**Interfaces:** `inspectLocalRepository(directory: string, dataDir: string): Promise<LocalRepository>` returns a private canonical root, common Git directory, filesystem identity, bare flag, local branches and optional HEAD suggestion. `verifyTarget(repo: LocalRepository, branch: string): Promise<string>` returns the commit ID. Neither result is a browser-provided path.

- [ ] **Test** `accepts exact worktree and bare roots` and `rejects subfolder, empty, indirect and network roots`: `expect(info.branches).toContain('main')`, `expect(await verifyTarget(info,'main')).toBe(initialSha)`, `await expect(inspect(child)).rejects.toMatchObject({code:'LOCAL_GIT_NOT_ROOT'})`. Snapshot original HEAD, index, dirty files and upstream invocation count.
- [ ] **Red:** `npm test -- src/server/slices/repo-connectors/local-git/repository.test.ts`.
- [ ] **Implement** the proposed ADR before changing filesystem authority. Use argument-vector Git with stripped environment, inert hooks, optional locks disabled, bounded output/time and sanitized errors. Inspect `rev-parse --is-bare-repository`, `--absolute-git-dir`, `--path-format=absolute --git-common-dir` and, for a checkout, `--show-toplevel`. Canonicalize and compare the exact selection, reject escaping links, unsupported object layouts, data-directory overlap and shallow/partial history. Verify the selected `refs/heads/...^{commit}` with `--verify --end-of-options`, not `git status` alone.
- [ ] **Green:** repeat Red and check; verify zero network calls and byte-identical user files and index.
- [ ] **Commit:** `feat: verify same-host Git repository roots`.

### Task 2: Represent local bindings without repository credentials

**Files:** `D/repo-connectors/{constants,schemas,schemas.test}.ts`, `D/repositories/{schemas,schemas.test}.ts`, `P/migrations/20261217210000-repo-connectors-local-git.sql`, `P/{migrations,migrations.test}.ts`, `L/{store,store.test}.ts`, `S/identity/{records,store,module,types}.ts`, `S/repositories/types.ts`.

**Interfaces:** `LocalBinding` contains connection ID, repository UUID, owner identity, generation, pinned target/artifact refs and installation-only repository proof. `createLocalGitStore(db: Database): LocalGitStore` resolves `binding(ownerId: string, connectionId: string): LocalBinding | undefined`. `local_git` is a repository kind, not an identity or OAuth provider.

- [ ] **Test** `upgrades existing hosted connections without granting local access`: `expect(db.pragma('foreign_key_check')).toEqual([])`, `expect(afterHosted).toEqual(beforeHosted)`, `expect(localGrantRows).toHaveLength(0)`, `expect(otherOwnerBinding).toBeUndefined()`. Validate a local connection but reject path-bearing network profiles.
- [ ] **Red:** `npm test -- src/server/core/persistence/migrations.test.ts src/server/slices/repo-connectors/local-git/store.test.ts src/shared/slices/repositories`.
- [ ] **Implement** repository-only provider support and local selection, binding and write-receipt tables. Preserve repository keys, FK constraints, uniqueness and hosted grant validation. Make local access a distinct union member with no grant. Use owner operations for repository/connection rows; use a non-navigable stable repository locator internally. Never expose the path via connection summaries. Advance the actual next schema version and upgrade assertions.
- [ ] **Green:** repeat Red and check, including old database and fresh database cases.
- [ ] **Commit:** `feat: bind local repositories to the factory owner`.

### Task 3: Authorize host selection and inspect a candidate

**Files:** `src/server/{main,main.test}.ts`, `C/{module,routes,routes.test}.ts`, `L/selection.ts`, `K/composition/{management-runtime,management-routes,types}.ts`, `src-tauri/app/src/{proxy,tests}.rs`.

**Interfaces:** Host-only `stageLocalSelection(ownerId: string, directory: string): Promise<string>` returns a 10-minute single-use ID. `GET /api/connectors/local/selections` returns owner-bound IDs, safe labels and expiry. `POST /api/connectors/local/inspect` takes `{ selectionId, targetBranch? }` and returns `{ label, bare, branches, suggestedBranch, targetSha, artifactHead }` without paths. Use existing owner, origin and CSRF guards.

- [ ] **Test** `cannot pick another directory via HTTP` and `rechecks selection at use`: `expect(pathPost.statusCode).toBe(400)`, `expect(replaced.statusCode).toBe(409)`, `expect(expired.available).toBe(false)`. Assert canceled dialogs create no selection and only the approved owner sees the entry.
- [ ] **Red:** `npm test -- src/server/main.test.ts src/server/slices/repo-connectors/routes.test.ts`; `cargo test --locked --manifest-path src-tauri/Cargo.toml -p factory-desktop-app`.
- [ ] **Implement** an interactive `register-local-repo` host subcommand following `setup-code`, for a directory on the same host as the running factory. On desktop route a bounded owner intent through the existing authenticated native proxy, then `rfd::FileDialog::pick_folder` and a private proxy-to-sidecar handoff. Reject browser-supplied native fields, verify the owner intent before opening the dialog, and preserve the empty Tauri webview permissions. No generic filesystem route. Use Task 1 on both paths.
- [ ] **Green:** repeat both Red commands and check. Invalid folder, wrong origin, expired intent and cancel leave no connection or artifact ref.
- [ ] **Commit:** `feat: select local repositories through trusted host actions`.

### Task 4: Publish artifact records with expected-head Git transactions

**Files:** `L/{refs,refs.test,tracker,tracker.test}.ts`, `D/artifacts/{manifest,constants,local-records,local-records.test}.ts`, `A/{module,types,branch-store}.ts`.

**Interfaces:** `RefChange = { ref: string; expected: string | null; next?: string }` (omitted next means verify). `commitRefs(repo: LocalRepository, changes: readonly RefChange[]): Promise<void>`. `readTracker(head: string): Promise<LocalTracker>` and `publish(expectedHead: string | null, operationId: string, entries: readonly LocalEntry[]): Promise<string>` are bound to the approved repo. `LocalEntry` is validated path plus bytes.

- [ ] **Test** `creates an orphan without touching HEAD` and `reconciles lost acknowledgement`: `expect(rootParents).toEqual([])`, `expect(indexAfter).toEqual(indexBefore)`, `expect(replayedHead).toBe(firstHead)`, `expect(staleWrite).rejects.toMatchObject({code:'LOCAL_GIT_DRIFT'})`. Refuse symbolic or checked-out destinations.
- [ ] **Red:** `npm test -- src/server/slices/repo-connectors/local-git src/shared/slices/artifacts`.
- [ ] **Implement** a versioned local manifest with UUID, stable owner marker and alias, `local/counters.json` and the spec's exact path rules. Use bounded object reads, a private temporary index or tree builder, `commit-tree` and transactional `update-ref --stdin` against expected OIDs. Recheck all worktrees before publication. Reserve and persist intended commit identity before moving refs. Confirm by exact lineage; ambiguous results stay pending. Never repurpose the user's index.
- [ ] **Green:** repeat Red and check; legacy hosted readers must reject local execution formats, not relax signatures.
- [ ] **Commit:** `feat: publish a local orphan tracker with compare-and-swap`.

### Task 5: Connect, adopt, revalidate and disconnect

**Files:** `L/{connector,connector.test}.ts`, `C/{module,types,routes,routes.test}.ts`, `K/composition/{portal,portal.test,workers}.ts`, `S/identity/{module,store}.ts`, `S/repositories/{module,access-checks,sync}.ts`, `A/metadata-sync/{service,hydrator}.ts`.

**Interfaces:** `connectLocal(requester: Requester, input: LocalConnect): Promise<{ connectionId: string }>` behind `POST /api/connectors/local/connect`. `LocalConnect` contains `requestId`, `selectionId`, `targetBranch`, `expectedTargetSha`, nullable `expectedArtifactHead`, `confirmed: true` and optional existing connection ID for reconnect. Reuse `/api/connections`, Sync, access-checks and removal.

- [ ] **Test** `connect requires explicit approval of the exact refs` and `rename is not transfer`: `expect(inspectWrites).toBe(0)`, `expect(secondConnect.connectionId).toBe(first.connectionId)`, `expect(foreignAdoption.statusCode).toBe(409)`, `expect(refsAfterDisconnect).toEqual(before)`.
- [ ] **Red:** `npm test -- src/server/slices/repo-connectors src/server/core/composition/portal.test.ts src/server/slices/repositories/access-checks.test.ts`.
- [ ] **Implement** identity and generation rechecks, explicit orphan initialization or reviewed same-owner adoption, durable reconnect/removal and a bound connector handle. Compare owner issuer/immutable subject scoped by repo UUID, not Git email. Keep unknown heads stale until full drift review; reject rewrites and counter rollback. A missing branch must never auto-initialize a replacement. Do not invoke hosted verification, metadata writers or job dispatch for unsupported capabilities.
- [ ] **Green:** repeat Red and check; test interrupted initialization, moved root, duplicate binding and hosted regressions.
- [ ] **Commit:** `feat: connect and recover local Git bindings`.

### Task 6: Store native issues and discussion

**Files:** `L/{work-items,work-items.test}.ts`, `D/issues/schemas.ts`, `S/issues/{module,types,mutations,options,routes,routes.test}.ts`, `S/repositories/{module,sync,sync.test}.ts`, `D/repo-connectors/schemas.ts`.

**Interfaces:** Implement the existing repository issue list/detail/edit methods. Add `create(input: CreateIssueDto & { requestId: string }): Promise<IssueRow>`, `comment(key: string, input: { requestId: string; expectedRevision: string; body: string }): Promise<void>` and `close(key: string, revision: string, requestId: string): Promise<IssueRow>` on the bound tracker. Reuse issue routes; add `POST /api/connections/:id/issues/:key/comments` if absent.

- [ ] **Test** `concurrent creates and replay use one durable number per command`: `expect(keys.sort()).toEqual(['1','2'])`, `expect(replay.key).toBe(first.key)`, `expect(rehydrated.description.content).toBe(body)`, `expect(staleEdit.code).toBe('ISSUE_CHANGED')`. Check label, discussion, close and oversized UTF-8 body behavior.
- [ ] **Red:** `npm test -- src/server/slices/repo-connectors/local-git/work-items.test.ts src/server/slices/issues/routes.test.ts src/server/slices/repositories/sync.test.ts`.
- [ ] **Implement** write receipts and serialized revision-checked counter plus entity commits. Refresh projections only after Git confirmation. Preserve unsent drafts, never replace full issues with hosted provenance metadata, and keep internal entity links distinct from HTTPS schema validation. Surface stale snapshots explicitly.
- [ ] **Green:** repeat Red and check; drop the response after a committed issue and recover without another commit.
- [ ] **Commit:** `feat: persist local Git issues and comments`.

### Task 7: Supply source evidence, documentation and images

**Files:** `L/{source,source.test}.ts`, `A/attachments/{service,publication,service.test,publication.test}.ts`, `A/module.ts`, `S/issues/drafting/coordinator.ts`, `R/{pull-file,pull-reads}.ts`, `F/visual-evidence.ts`.

**Interfaces:** `compare(base: string, head: string): Promise<{ files: PullFile[]; complete: boolean }>`, `fileAt(path: string, sha: string): Promise<string | null>`, `previewPullFile(pull: PullInfo, fileId: string): Promise<RunPullFileDto>`; reuse documentation selection, existing attachment receipt and visual-evidence interfaces.

- [ ] **Test** `previews a committed rename and refuses stale evidence`: `expect(file.previousPath).toBe('old.ts')`, `expect(stale.code).toBe('SNAPSHOT_CHANGED')`, `expect(imageDigest).toBe(originalDigest)`, `expect(otherConnectionPreview.statusCode).toBe(404)`.
- [ ] **Red:** `npm test -- src/server/slices/repo-connectors/local-git/source.test.ts src/server/slices/artifacts/attachments src/server/slices/runs/pull-file.test.ts`.
- [ ] **Implement** immutable Git tree/blob reads, NUL-delimited diffs and ancestry with completeness. Use the existing signed file and base/head guards, documentation bounds and image validator. Pin images to validated artifact content and serve through owner-checked same-origin preview. No path links or copied host credentials. Distinguish incomplete comparisons from empty diffs.
- [ ] **Green:** repeat Red and check; cover binaries, unsupported paths, digest substitution and draft fences.
- [ ] **Commit:** `feat: read local source and commit-pinned evidence`.

### Task 8: Run in an independent clone and publish a local PR

**Files:** `L/{pulls,pulls.test}.ts`, `R/{access,access.test,capabilities,capabilities.test,module,types,states}.ts`, `R/engine/{dispatch,reconcile}.ts`, `F/{host-port,context,planning,git-exec}.ts`, `F/workspace/{workspace,workspace.test,git-ops}.ts`, `F/pieces/{pieces,turn-executor}.ts`, `F/conflicts/resolver.ts`, `D/{runs,pull-requests}/schemas.ts`.

**Interfaces:** Narrow host operations to genuine repository capabilities. The local workspace target exposes `cloneInto(directory: string, ref: string, expectedSha: string): Promise<void>`, `refresh(directory: string, ref: string): Promise<string>` and `publishBranch(directory: string, ref: string, old: string | null, head: string): Promise<void>`. Bound PR operations use the current `createPull`, `findPullByHead`, `pull`, `updatePull`, `pullFiles` and `markReadyForReview` signatures with native issue/run keys, not agent tasks.

- [ ] **Test** `no remote, dirty original, planning to local review`: `expect(modes.factory_managed.available).toBe(true)`, `expect(modes.byoc.available || modes.github_managed.available).toBe(false)`, `expect(leases + repositoryTokens + upstreamCalls).toBe(0)`, `expect(userTreeAfter).toEqual(userTreeBefore)`, `expect(prForRun).toHaveLength(1)`.
- [ ] **Red:** `npm test -- src/server/slices/runs/access.test.ts src/server/slices/runs/capabilities.test.ts src/server/slices/runs/runtimes/factory-managed/workspace/workspace.test.ts src/server/slices/repo-connectors/local-git/pulls.test.ts`.
- [ ] **Implement** open-issue and runtime capability admission without a hosted installation. Use a controlled `--no-local --single-branch --no-tags` clone, then verify the commit and remove persisted source location. Supply approved paths only inside the executor. Transfer validated objects without moving a public ref, then advance only the expected run ref. Preserve phase checks, plan/review paths, conflict handling and effect reconciliation. Map hosted checks as unavailable/none, not passed.
- [ ] **Green:** repeat Red and check; exercise restart, tampered clone configuration, branch collisions and workspace cleanup.
- [ ] **Commit:** `feat: supervise factory-managed runs on local Git branches`.

### Task 9: Enforce both merge paths

**Files:** `L/{merge,merge.test,pulls}.ts`, `R/engine/{completion,types,engine.test}.ts`, `R/{effects-runner,pull-checks,states}.ts`, `F/{watch,watch.test}.ts`, `D/runs/schemas.ts`.

**Interfaces:** `MergeCandidate = { runRef: string; headSha: string; targetRef: string; baseSha: string; epoch: number }`; `merge(candidate: MergeCandidate, requestId: string): Promise<{ sha: string }>` and `observeIntegration(candidate: MergeCandidate): Promise<'merged' | 'open' | 'unknown'>`. Bind local confirmation to both tips and epoch. Preserve hosted requests.

- [ ] **Test** `zero portal writes to checked-out targets` for clean, dirty, linked, stale and concurrent checkout cases. Assert `expect(writeCount).toBe(0)`, `expect(mergedParents).toEqual([base,head])`, `expect(replayedMergeCount).toBe(1)`, `expect(deletionOnly).not.toBe('merged')`, `expect(manualAfterBranchRemoval).toBe('merged')`.
- [ ] **Red:** `npm test -- src/server/slices/repo-connectors/local-git/merge.test.ts src/server/slices/runs/runtimes/factory-managed/watch.test.ts src/server/slices/runs/engine/engine.test.ts`.
- [ ] **Implement** pinning after final review documents and conflict validation. Require the owner confirmation and existing run lock/ledger. Only `merge`; use a clean isolated merge result. Refuse unknown occupancy, parse all `worktree list --porcelain -z` entries, and verify expected tips and artifact authority while publishing. Demonstrate checkout-race refusal before relying on the operation. Detect manual integration by exact ancestry, never textual similarity. A squash, rebase or cherry-pick without that ancestry stays unconfirmed. Keep issue closure explicit.
- [ ] **Green:** repeat Red and check; include manual fast-forward, rewritten history, stale base, conflicts and lost response.
- [ ] **Commit:** `feat: merge reviewed local changes without updating a checkout`.

### Task 10: Preserve complete structured history and checkpoints

**Files:** `D/artifacts/local-records.ts`, `A/metadata-sync/{outbox-worker,service,metadata-sync.test}.ts`, `R/{local-checkpoint,local-checkpoint.test,module,snapshot-codec}.ts`, `R/store/{pieces-reviews-queries,store,run-effects}.ts`, `P/migrations/20261217210100-runs-local-history.sql`, `P/{migrations,migrations.test}.ts`.

**Interfaces:** `buildLocalCheckpoint(input: SerializeRunSnapshotInput): { summary: LocalCheckpoint; history: LocalEntry[] }`; `queueLocalHistory(runId: string, entry: LocalEntry): void` inside the owning transaction; `flushCheckpoint(runId: string, version: number): Promise<void>` returns only after verifying the artifact head. Define `LocalCheckpoint` and the discriminated record union in `D/artifacts/local-records.ts` using the field sets in sections 5 and 6 of the spec. Add `LocalEntry = {path: string; bytes: Uint8Array}` there in Task 4.

- [ ] **Test** `coalescence cannot remove earlier verdicts`: `expect(fullBytes).toBeGreaterThan(512*1024)`, `expect(summaryBytes).toBeLessThanOrEqual(512*1024)`, `expect(restored.decisions).toEqual(decisions)`, `expect(restored.verdicts).toEqual(verdicts)`. Include rejected plans, retry attempts and a crash before draining.
- [ ] **Red:** `npm test -- src/server/slices/runs/local-checkpoint.test.ts src/server/slices/artifacts/metadata-sync src/server/core/persistence/migrations.test.ts`.
- [ ] **Implement** keyed immutable plan/decision/verdict entries before compaction. Include attempt in any reusable key. Persist exact history references and digest alongside the latest summary in one expected-head update. Include required limits, steps, effects, ownership and source evidence; trim only display detail. Hold dependent writes until their checkpoint is confirmed. Reject immutable-key conflicts and missing entries.
- [ ] **Green:** repeat Red and check; stop the writer at ref/SQLite boundaries and verify idempotent reconciliation.
- [ ] **Commit:** `feat: preserve full Classic Git decisions and recovery evidence`.

### Task 11: Rebuild history and explicitly resume or retire

**Files:** `A/metadata-sync/{hydrator,metadata-sync.test}.ts`, `R/{local-checkpoint,snapshot-hydrator,snapshot-hydrator.test,states,module}.ts`, `R/commands/{merge-and-takeover,commands.test,start}.ts`, `R/store/{conflicts-takeover-queries,run-store.test}.ts`, `R/engine/reconcile.ts`, `D/runs/schemas.ts`, `K/composition/portal-hydration.test.ts`.

**Interfaces:** Reuse `takeoverPreview` and `takeover` with local reviewed artifact head, checkpoint blob, epoch, observed ref tips, `intent: 'resume' | 'stop'` and explicit owner acknowledgement. Use the existing durable takeover intent and `LOCAL_SESSION_TRANSFERRED` recovery path.

- [ ] **Test** `fresh factory import is inert until a verified claim`: `expect(imported.syncMode).toBe('mirrored')`, `expect(dispatches).toBe(0)`, `expect(recovered.ownershipEpoch).toBe(oldEpoch+1)` on replay, `expect(retired.state).toBe('stopped')`, `expect(newRunId).not.toBe(retired.id)`.
- [ ] **Red:** `npm test -- src/server/slices/runs/snapshot-hydrator.test.ts src/server/slices/runs/commands/commands.test.ts src/server/slices/runs/store/run-store.test.ts src/server/core/composition/portal-hydration.test.ts`.
- [ ] **Implement** validated read-only restoration. Reconcile uncertain writes independently, require explicit adoption and claim, revalidate plan history, immutable Git evidence and inference access. Increment the epoch once, deactivate former sessions and restore an isolated workspace on retry. Never auto-approve, resume an old process or replay a merge. Retire through the engine without deleting refs or blocking the issue indefinitely.
- [ ] **Green:** repeat Red and check; cover missing source, competing claims, account mismatch, stale approval, crashed claim and incomplete evidence.
- [ ] **Commit:** `feat: recover or retire verified local run checkpoints`.

### Task 12: Expose the local workflow in the portal

**Files:** `W/repo-connectors/{LocalGitConnect.svelte,local-git.ts}`, `W/settings/{SettingsPage.svelte,SettingsPage.test.ts,components/ConnectionsSettingsTab.svelte}`, `src/web/shell/layout/ScopePicker.svelte`, `W/issues/{IssuesPage.svelte,WorkPages.test.ts,components/IssueDetailPane.svelte,components/IssuesQueueList.svelte}`, `W/pull-requests/PullRequestsPage.svelte`, `W/runs/{RunDetailPage.svelte,RunDetailPage.test.ts,labels.ts,api.ts}`, `W/runs/components/{RunLaunch,RunFiles,RunHeader,RunMergeDialog,RunPendingStack,TakeoverDialog}.svelte`.

**Interfaces:** `listLocalSelections()`, `inspectLocal(selectionId: string)`, `connectLocal(input: LocalConnect)` return promises of the DTOs in Tasks 3 and 5. Render the server's runtime, merge and recovery availability, not inferred host heuristics.

- [ ] **Test** `select confirm and reconnect without path fields`, `shows only the eligible local runtime`, `renders internal review and checked-out refusal`, `recover and retire require explicit confirmation`: `expect(postedSelection).not.toHaveProperty('path')`, `expect(cloudStarts + byocStarts).toBe(0)`, `expect(mergePostsBeforeConfirm).toBe(0)`. Check loss of access and unsynced history.
- [ ] **Red:** `npm exec -- vitest run --config vitest.ui.config.ts src/web/slices/settings src/web/slices/issues/WorkPages.test.ts src/web/slices/runs src/web/shell/layout/ScopePicker.test.ts`.
- [ ] **Implement** within the existing Connections layout, issue composer, queues, Files and merge/recovery dialogs. Use native selection or approved host labels. Show target, tracker visibility, committed-only scope and manual-merge guidance. Reuse current styling, feedback and leave guards. Route local links within the portal, never to a fake hosted URL. Distinguish incomplete checks, pending publication and blocked recovery.
- [ ] **Green:** repeat Red and check; unchanged hosted flows remain usable.
- [ ] **Commit:** `feat: connect and review Classic Git repositories in the portal`.

### Task 13: Prove the whole flow and document deployment

**Files:** `K/composition/local-git.test.ts`, `W/repo-connectors/LocalGit.e2e.test.ts`, `README.md`, `docs/operations.md`, `docs/architecture/{README,data-model,threat-model,runtime-capability-matrix}.md`, `docs/architecture/diagrams/{s2-connect-a-repository-and-sync,s6-factory-managed-run,s13-artifact-sync,s14-run-takeover,e1-data-model}.md`, ADR index and glossary.

**Interfaces:** Use real temporary Git repositories, two independent application databases, the public portal operations and an injected deterministic `LocalSessionSupervisor` or SDK client. No live user accounts, private fixtures or repository remotes.

- [ ] **Test** the acceptance example in the spec: `expect(reopened.issues).toEqual(publishedIssues)`, `expect(observedMerges).toHaveLength(2)`, `expect(recovered.runId).toBe(interruptedId)`, `expect(replayedWrites).toBe(0)`. Assert no path in responses, tracker exports, diagnostics or activities.
- [ ] **Red:** `npm test -- src/server/core/composition/local-git.test.ts`; `npm run test:browser -- LocalGit.e2e.test.ts`. Use failures to identify missing real wiring, not to add feature gates.
- [ ] **Implement** remaining composition in `K/composition/{management-runtime,portal,workers}.ts` and document approved directory selection, trust, refs to copy, merge limitations and recovery. Update current-state documentation only for shipped behavior.
- [ ] **Green:** repeat Red, then `npm run check`, `npm run build`, `npm run coverage`, `npm run test:browser`, `cargo test --locked --manifest-path src-tauri/Cargo.toml --all-targets`, `npm run desktop:smoke` and Linux `bash scripts/container-smoke.sh` on supported hosts. Report blocked checks separately, never as passes.
- [ ] **Commit:** `test: prove the local Git lifecycle and document recovery`.

## Handoff

One end-to-end connector, not independently deployable switches. Review the resulting branch against the spec, including the five Review Focus cases, before integration. Do not automatically merge with the enterprise session.
