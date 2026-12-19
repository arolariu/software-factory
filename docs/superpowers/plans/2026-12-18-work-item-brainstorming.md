# Work Item Brainstorming Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn a rough idea into a unanimously reviewed work item through an owner-steered discussion in Issues, then publish exactly the reviewed version only on approval.

**Architecture:** Issues owns the board, a pool of isolated tool-free Copilot workers, and one durable publication intent. SQLite holds the private discussion. The portal reads committed changes and delegates publication to the existing GitHub or Classic Git creation path, independently of issue runs.

**Tech Stack:** Node 24.22.3, npm 12.2.3, strict TypeScript, Fastify, TypeBox, better-sqlite3, `@github/copilot-sdk` 1.0.34, Svelte 5, Vitest and Playwright. No new dependencies.

**Spec:** [Approved work-item brainstorming design](../specs/2026-12-18-work-item-brainstorming-design.md) and [proposed ADR 0035](../../adr/0035-work-item-brainstorms-use-a-private-message-board.md).

## Global Constraints

Tasks 1–8 describe the original two- and three-peer implementation. The
[Event horizon extension](#event-horizon-extension) replaces the roster
limit, scheduling and message board presentation, not the approval rules.

- One owner, one connection generation, one issue per brainstorm. Only GitHub.com and Classic Git. No fourth runtime, agentic run, workspace, tools, owner loadouts, branch-backed board or feature flag.
- Two or three peers, two by default, from three warm slots. One model with optional second known family and supported effort per model. A/B or A/B/A. No extra judge, substitutions or partial leases.
- Three automatic rounds, then one per explicit continuation. Three minutes per round. `2N + 1` sends per round at most, including the rotating writer. All peers must agree on the same version and guidance sequence.
- Idea and owner posts: 4,000 characters each. Peer explanations: 1,000. Discussion context: 32,000. Candidate: title 256, body 20,000, ten known labels of 50 characters. Text only.
- Board posts are intentional shared statements, not raw prompts, private reasoning or SDK transcripts. No content in logs, notices, browser storage, URLs or Git. The connector receives only the approved work item and normal publication metadata.
- No pre-approval write, no automatic model calls on restart, no retry of uncertain writes. Published board content expires after 30 days. Archived and uncertain records do not expire.
- Use existing slice interfaces. No pass-through barrels; keep implementation files under 1,000 lines. Add every new `src/` build input, test and directory to `.containerignore` in its task. Use Bash for repository automation.
- Use synthetic data and injected SDK clients, never a live account in normal tests. No network calls to a model or external writes without separate owner permission. Keep both independent 95% coverage gates.

## Review Focus

1. An owner post arriving with the last vote must win over an obsolete consensus; two tabs cannot approve different versions (Tasks 2, 4, 5).
2. A third worker that fails startup must not leave half a team reserved or leak another board's context (Task 3).
3. Closing the dialog, losing access and restarting the process have different consequences. No stale room or post may appear under another connection (Tasks 4, 6, 7).
4. A lost response after an issue was created, or GitHub omitting a label, must never cause a second issue (Task 5).
5. An ordinary draft with unsaved edits, labels or uploaded images must survive cancellation, restored discussions and late publication responses (Task 7).

---

## Execution map

Paths use `D = src/shared/slices/issues`, `S = src/server/slices/issues`,
`B = S/brainstorming`, `K = src/server/core`, `P = K/persistence`,
`W = src/web/slices/issues` and `U = W/components`. These are path
abbreviations, not new TypeScript aliases.

| Files | Responsibility |
|---|---|
| `D/brainstorm.ts`, `D/constants.ts` | Closed wire schemas, states, bounds and inferred types |
| `B/{store,publication-store}.ts`, `P/` | Board transitions, versioned votes, command receipts, effect state and upgrade |
| `B/{pool,peer,discussion}.ts`, `S/drafting/coordinator.ts` | Isolated capacity, structured peer replies, shared read context and bounded rounds |
| `B/{publisher,service,routes}.ts`, `S/{module,mutations,routes}.ts`, `K/composition/` | Owner operations, connector evidence, HTTP, lifecycle and notifications |
| `W/{brainstorm-api.ts,IssuesPage.svelte}`, `U/` | Opening, configuring, reading, steering and reviewing; no new top-level route |

Read the spec before each task. **Red** means a failing assertion or missing
new export, not a missing dependency. **Green** repeats the task's Red command
with zero failures, then `npm run check` with zero errors. Stage only the
named task files, tests and necessary allowlist changes at each commit.

### Task 1: Define the discussion contract

**Files:** Create `D/{brainstorm,brainstorm.test}.ts`. Modify `D/constants.ts`, `K/http/constants.ts`.

**Interfaces:** Consume `DraftIssueRequest`, `DraftedIssueResponse`, `strictObject`, `id`, `nullable`. Export the TypeBox schemas and matching `Static` types with the `Dto` suffix:

- `BrainstormOptions`: account ID, available/total slots, enabled models `{id,name,family,reasoning,defaultReasoning}`, availability and reason.
- `StartBrainstorm`: `{requestId,accountId,seed,agents,primary,secondary?}`. Seed is draft input without mode; model choices are `{model,reasoningEffort?}`. No repository path, role, target, attachment, tools or authority fields.
- `BrainstormCommand`: `{requestId,expectedSequence,action}` discriminated by `post`, `pause`, `continue`, `archive`, `resume`, `refine`, `approve`, `recheck`. Only post/refine carry `text`; only approve carries `version`. Approve never accepts replacement fields.
- `BrainstormSummary`, `BrainstormList`, `BrainstormDetail`, `BrainstormNotice`, `BrainstormAccepted`. Summary: ID, title, state, updated time and sequence. Detail adds roster, round and allowance, guidance sequence, current/previous candidate, votes, bounded post page and next cursor, measured usage, problem and publication reference. Notice: ID, sequence and state only. Accepted: `{id,sequence}`.

- [ ] **Test** `accepts configured peers but no authority`: `expect(Value.Check(StartBrainstorm, twoPeers)).toBe(true)`; reject 1, 4, blank seed, unknown keys, 4,001-character guidance and eleven labels. `expect(Value.Check(BrainstormCommand, {...approval,body:'replacement'})).toBe(false)`.
- [ ] **Red:** `npm test -- brainstorm.test.ts`.
- [ ] **Implement** strict objects and literal unions; use `discussing | paused | ready | archived | publishing | uncertain | published`. Add stable problems for stale state, capacity and no consensus. Use existing draft, validation and access failures where they fit.
- [ ] **Green:** repeat Red and check. Include schema tests for zero votes, unknown usage and a content-free notice.
- [ ] **Commit:** `feat(issues): define the brainstorming contract`.

### Task 2: Make board decisions durable

**Files:** Create `P/migrations/20261218200000-issues-brainstorms.sql`, `B/{store,store.test,publication-store}.ts`. Modify `P/{migrations,constants,migrations.test}.ts` and `docs/architecture/data-model.md`.

**Interfaces:** `createBrainstormStore(db: SQLite.Database, now?: () => number): BrainstormStore`. Use `BoardBinding` (owner, connection, generation, provider, immutable repository and account IDs), `RoundKey` (board ID, round, guidance sequence), `BoardChange` (typed post, candidate, vote, pause or settlement). Expose `start(binding, input)`, `command(binding, id, input)` returning `BrainstormAcceptedDto`, `record(key, change): boolean`, `list(binding, cursor?)`, `read(binding, id, afterSeq?)`, `recoverInterrupted(): void`, `prunePublished(before: number): number`. Store command identity with `issueUpdateFingerprint` from `S/updates-store.ts`. The publication store exposes `reserve`, `begin`, `confirm`, `refuse`, `uncertain` and `pending` for Task 5.

- [ ] **Test** `upgrades v50 without touching existing drafts or runs`: `expect(hasCurrentSchema(db)).toBe(true)`; `expect(db.pragma('foreign_key_check')).toEqual([])`. Test `new guidance invalidates old votes`: `expect(store.record(oldKey,lateVote)).toBe(false)`; a changed body on a reused request ID throws `REQUEST_ID_REUSED`.
- [ ] **Red:** `npm test -- migrations.test.ts brainstorming/store.test.ts`.
- [ ] **Implement** `STRICT` tables `issue_brainstorms`, `issue_brainstorm_posts`, `issue_brainstorm_versions`, `issue_brainstorm_votes`, `issue_brainstorm_requests`, `issue_brainstorm_publications`. Enforce unique board sequence, immutable versions, one vote per peer/version/guidance, owner/request uniqueness and one publication per board. Index scoped lists and unsettled publications. Append the next registry entry (v51 on v50), readiness names, prior-version fixture changes and upgrade assertions. Never edit merged SQL.
- [ ] **Implement** each transition in one immediate transaction. A command replay returns the recorded receipt even after later changes. Check expected sequence, binding, version and current votes atomically; append posts and advance sequence before any notice. Pause orphaned discussions and mark interrupted in-flight writes uncertain, not failed. Purge published text only, including seed, after 30 days in bounded batches.
- [ ] **Green:** repeat Red and check. Reopen a file-backed database; assert `expect(recovered.state).toBe('paused')` and that no archived content or pending receipt expired.
- [ ] **Commit:** `feat(issues): persist private brainstorms and versioned decisions`.

### Task 3: Reserve clean peer sessions

**Files:** Create `B/{pool,pool.test,peer,peer.test}.ts`; modify `S/{types,module}.ts`, `S/drafting/coordinator.ts`, `K/copilot/runtime.ts` and its test only for shared isolated startup helpers.

**Interfaces:** `createBrainstormPool(factory: WorkerFactory): BrainstormPool` with `warm(): Promise<void>`, `available(): number`, `acquire(count: 2 | 3): PeerLease`, `close(): Promise<void>`. `WorkerFactory` starts one blank client with `open`, `ping` and `close` operations. A lease has `peers` and idempotent `release(): Promise<void>`. Define `Peer.ask(input: PeerRequest, signal: AbortSignal): Promise<PeerReply>` in `B/peer.ts` with a discriminated `stage` (`contribute`, `revise`, `review`) and a corresponding post, candidate or vote result. `loadDraftContext(requester, connectionId, input, signal?): Promise<DraftContext>` factors existing context assembly out of `draftIssue`. Use `CopilotCatalogDto` and shared `modelProvider` for `resolveRoster(options: BrainstormOptionsDto, input: StartBrainstormDto)` returning the ordered, validated model choices.

- [ ] **Test** `reserves all peers or none`: with one failed worker, `expect(pool.available()).toBe(2)` before and after refusing three. After release, `expect(replacementHome).not.toBe(previousHome)`; `expect(idleModelCalls).toBe(0)`. Assert `expect(roster.map(p=>p.model)).toEqual([a,b,a])`. Reject disabled models, unsupported efforts and unverifiable or identical second families.
- [ ] **Test** `last peer cannot start`: fail session creation on slot three after slots one and two open; `expect(openSessions.size).toBe(0)` after teardown and `expect(pool.available()).toBe(3)` after successful replacement.
- [ ] **Red:** `npm test -- brainstorming/pool.test.ts brainstorming/peer.test.ts drafting/drafter.test.ts`.
- [ ] **Implement** warm, isolated empty-mode SDK clients after authorized setup. No stored login, idle credentials, host secrets, project config discovery or workspace. Health-check each slot. At lease time create fresh tool-free sessions with the selected models, efforts and bound account using session-scoped authorization. Deny permissions. Time-bound startup, cancellation and force-stop. On partial failure dispose every acquired handle before replenishing.
- [ ] **Implement** fenced shared context and strict stage-specific replies. Reuse draft parsing/neutralization, known label rules and `readCopilotUsage`. Only accept authored proposals, explanations, candidate fields and votes. Do not relay internal SDK events. Check that initial draft and field helpers are behaviorally unchanged.
- [ ] **Green:** repeat Red and check. Before shipping prove the installed SDK can start blank, authenticate at assignment and isolate two simultaneous sessions. Do not make a live call without separate permission or substitute ambient credentials if blocked.
- [ ] **Commit:** `feat(issues): lease isolated tool-free brainstorming peers`.

### Task 4: Coordinate reciprocal reviews

**Files:** Create `B/{discussion,discussion.test}.ts`. Modify `S/mutations.ts` to expose shared pre-publication content preparation for Task 5.

**Interfaces:** `runDiscussion(input: DiscussionInput, signal: AbortSignal): Promise<void>` consumes a lease, binding, store, `DraftContext`, callback `prepareCandidate(draft: DraftedIssueDto): DraftedIssueDto`, clock and notice sink. Use the same candidate preparation when voting and before dispatch, including required visual-evidence instructions.

- [ ] **Test** `every participant critiques the same candidate`: `expect(voteVersions).toEqual([1,1,1])`; `expect(sends).toBe(7)`. `one objection pauses after three rounds`: `expect(sends).toBe(21)` and `expect(board.state).toBe('paused')`; continuing once adds at most seven. Two peers use at most five per round.
- [ ] **Red:** `npm test -- brainstorming/discussion.test.ts`.
- [ ] **Implement** parallel contributions, one rotating writer `(round - 1) % agents`, then independent parallel reviews by all peers. Attribute replies on the server, persist each validated contribution before notifying and require unanimity. The writer has no casting vote. Include latest owner guidance and outstanding objections before optional older posts. Pause rather than omit required content over 32,000 characters.
- [ ] **Implement** cancellation and stale-result checks at every await. Count dispatched rounds even if superseded. Coalesce steering into the next available round. Timeout, missing peer, malformed output, grant loss or unconfirmed cleanup pauses with a safe reason. Do not retry automatically. Always release the lease at settlement.
- [ ] **Green:** repeat Red and check. Assert `expect(lateAgreementAccepted).toBe(false)` after steering, archive or pause. Test expiry at 180,000 ms with fake timers and unmeasured usage.
- [ ] **Commit:** `feat(issues): coordinate bounded discussion and unanimous peer review`.

### Task 5: Publish a confirmed version once

**Files:** Create `B/{publisher,publisher.test}.ts`; modify `B/publication-store.ts`, `S/{module,mutations,types}.ts`, `K/composition/{portal,local-git.test}.ts`. Use `src/server/slices/repo-connectors/local-git/{work-items,tracker}.ts` through the existing connector interface.

**Interfaces:** `createBrainstormPublisher(deps: PublisherDeps)` exposes `approve(binding, id, command)` and `recheck(binding, id, command)` returning `Promise<BrainstormAcceptedDto>`. Use the Task 2 store and Task 4 preparation. The private create port consumes the bound `CreateIssueDto` plus a factory-owned opaque marker for hosted requests only. Never accept the marker in public create DTOs.

- [ ] **Test** `two tabs approve once`: `expect(create).toHaveBeenCalledTimes(1)`; a stale version cannot reserve. `lost acknowledgement never repeats a write`: after restart and recheck, `expect(recovered.issueKey).toBe(originalKey)` and the create count stays one.
- [ ] **Red:** `npm test -- brainstorming/publisher.test.ts composition/local-git.test.ts`.
- [ ] **Implement** approval and reservation together, pin normalized payload and expected generation, perform outside SQLite and confirm from evidence. Use a stable tracker request ID for Classic Git. Append the hosted recovery marker **after** neutralizing owner/agent text. Reconcile by exact marker, target and authorized author, excluding PRs. Missing, partial or ambiguous evidence remains uncertain. No title matching or automatic repost.
- [ ] **Implement** explicit known refusals versus uncertain transport outcomes. Report field mismatches or unverifiable labels on the confirmed issue, not as a second create. Reuse normal metadata and Sync, never a run launch. Assert `expect(missingLabels).toEqual([expectedLabel])` after simulated omission and zero automatic edits.
- [ ] **Green:** repeat Red and check. A temporary Classic Git repository must contain one new issue and one counter advance, with no discussion records, upstream request or checked-out file change.
- [ ] **Commit:** `feat(issues): publish approved brainstorms through existing connectors`.

### Task 6: Expose durable owner operations and live notices

**Files:** Create `B/{service,service.test,routes}.ts`. Modify `S/{module,routes,routes.test}.ts`, `K/composition/{management-runtime,portal,portal-routes,types,workers}.ts`, `src/web/shell/telemetry/{constants,telemetry.test}.ts`.

**Interfaces:** `createBrainstormService(deps: BrainstormServiceDeps)` composes Tasks 2-5. Expose `options`, `start`, `list`, `read`, `command`, `subscribe`, `recoverInterrupted`, `close` on the Issues module. Use `/api/connections/:id/issues/brainstorms` with POST `.../options`, GET/POST collection, GET `.../:key?afterSeq=`, POST `.../:key/commands`, GET `.../:key/stream`. Start and commands return the Task 1 receipt with `202` and a board Location.

- [ ] **Test** `a view disconnect does not cancel leased work`: `expect(workerSignal.aborted).toBe(false)`; access loss does cancel and a reconnected generation cannot list or open the board. `expect(Object.keys(notice).sort()).toEqual(['id','sequence','state'])`. Check owner authorization, CSRF, stale request, stream replay and disconnect on sign-out.
- [ ] **Red:** `npm test -- brainstorming/service.test.ts issues/routes.test.ts`.
- [ ] **Implement** separate view and worker lifetimes, authorized context/catalog wiring, post-commit notices and scoped reads. Check access on every operation and worker dispatch. Reuse the session SSE registry and no-store route registrar. Keep sequence cursor reads bounded and ordered; handle subscriber disconnect without cancelling the room. Normalize dynamic telemetry IDs.
- [ ] **Implement** startup recovery before accepting new work, retention cleanup and graceful shutdown through the existing portal worker lifecycle. Pass a `getIssues` callback alongside `getJobs`; inject an optional `brainstormWorkerFactory` from `ManagementOptions` through `createConfiguredPortal` for controlled tests only. No automatic resends after restart. Reject changed generations even if a name matches. Keep manual and one-shot operations independent of pool readiness.
- [ ] **Green:** repeat Red and check. Run `npm exec -- vitest run --config vitest.ui.config.ts telemetry.test.ts` and verify no request text or board IDs enter telemetry.
- [ ] **Commit:** `feat(issues): serve private brainstorm boards and live change notices`.

### Task 7: Add the tabbed Issues experience

**Files:** Create `W/brainstorm-api.ts`, `W/Brainstorm.test.ts`, `U/{BrainstormDialog,BrainstormBoard}.svelte`. Modify `W/{IssuesPage.svelte,IssuesComposer.test.ts}`, `U/IssueComposerPanel.svelte` and `src/web/shell/AppShell.test.ts`.

**Interfaces:** `openBrainstorm(connection: Connection, seed?: DraftIssueDto): void` lives in the Issues page. `BrainstormDialog` consumes the target, optional seed, view signal, `onClose` and `onPublished(result: IssueCreatedDto)`. `BrainstormBoard` consumes the detail DTO, `busy` and `onCommand(command: BrainstormCommandDto)`. `brainstorm-api.ts` provides typed Task 6 calls and `watchBoard(id, key, afterSeq, onChange, signal): () => void`.

- [ ] **Test** `opens without title and never submits on Brainstorm`: `expect(createCalls).toBe(0)`. `reopening respects the original connection`: `expect(title.value).toBe(unsavedTitle)` after a late result; no attached draft is submitted. Check unavailable families, effort reset, two/three-peer allocation and busy capacity text.
- [ ] **Red:** `npm exec -- vitest run --config vitest.ui.config.ts Brainstorm.test.ts IssuesComposer.test.ts AppShell.test.ts`.
- [ ] **Implement** non-submit **Brainstorm with AI** next to **Create work item** and **Brainstorms** for history. Keep configuration and board in `DialogShell`. Use **Message board** and **Work item** tabs at every width, keyboard focus, counts, unread updates, scroll stability, safe Markdown, version comparison, objections and explicit costs. Only show approval on the current reviewed candidate tab.
- [ ] **Implement** post, pause, continue, refine, archive, reopen, resume and recheck. Bound polling on SSE failure; discard stale replies by target and view lifetime. Preserve composer and undo state. Refactor `handleIssueCreated` so a late success never drops another draft. No implicit approval on Enter, no issue-run request. Assert `expect(runLaunches).toHaveLength(0)`.
- [ ] **Green:** repeat Red and check. Verify the same UI on Classic Git with local issue wording, no hosted URL expectation and no collapsing tabs on narrow widths.
- [ ] **Commit:** `feat(web): brainstorm new work items in a live tabbed dialog`.

### Task 8: Verify the complete owner journey

**Files:** Create `W/Brainstorm.e2e.test.ts` following `src/web/slices/repo-connectors/LocalGit.e2e.test.ts`. Update `docs/architecture/{README,data-model,threat-model}.md`, `docs/architecture/diagrams/{s4-draft-and-publish-a-work-item,m3-draft-states,t1-trust-boundaries-and-data-flows}.md`, `docs/{README,operations,live-proofs}.md`, glossary and ADR index to distinguish shipped work from proposals.

**Interfaces:** Use the production portal and Issues routes with a deterministic `WorkerFactory`, temporary SQLite and local Git, and a controlled GitHub transport. Never connect the proof to the owner's actual accounts.

- [ ] **Test** `steer, pause, archive, restore, reach consensus, publish once`: `await expect(approve).toHaveCount(0)` before all votes, `expect(createdIssues).toHaveLength(1)` after replay, `expect(codingRuns).toHaveLength(0)` throughout. Assert no private board data in Git, logs or browser history.
- [ ] **Red:** `npm run build` then `npm run test:browser -- Brainstorm.e2e.test.ts`. Prove an unhandled lost-acknowledgement or real lifecycle gap before changing production wiring.
- [ ] **Implement** only missing composition and recovery behavior surfaced by the proof. Document the two supported destinations, independent sessions, limits, release/retention rules, incomplete live evidence and no-running-code guarantee. Leave ADR acceptance to the owner.
- [ ] **Green:** repeat Red, `npm run check`, `npm run coverage` and `git diff --check`. Expect no failures, both coverage gates met and no whitespace defects. Recheck the container allowlist and explicit live-proof requirements; simulated agents are not evidence of real concurrency.
- [ ] **Commit:** `test(issues): prove brainstorm recovery and publication without coding runs`.

### Event horizon extension

Use the [bounded discussion design](../specs/2026-12-18-work-item-brainstorming-design.md#event-horizon-and-larger-discussions)
and the file abbreviations above. For each step, run the named tests before
and after the change; the new assertion must fail first and then pass.

- [ ] **Contract and upgrade.** In `D/{constants,brainstorm,brainstorm.test}.ts`
  accept integer counts 2 through 20, rejecting 1, 2.5 and 21. Register a
  forward v52 migration in `P` for boards, posts and votes. Prove that the
  v51 upgrade preserves votes and receipts, permits peer 20 and passes
  `foreign_key_check`. Run `npm test -- brainstorm.test.ts migrations.test.ts`.
- [ ] **Workers.** In `B/{pool,peer,service,store}.ts` and adjacent tests
  separate process count from session count, alternate models, and resume the
  pinned roster. Prove 20 independent sessions on three clients, no work on
  partial setup and complete teardown. In `B/discussion.ts` cap concurrent
  calls at three, sharing a snapshot per stage. Check that 20 votes need 41
  sends, that a single objection blocks approval and that steering cancels
  queued calls. Run `npm test -- brainstorming`.
- [ ] **Board.** In `U/{BrainstormDialog,BrainstormBoard,BrainstormHorizon}.svelte`
  and `W/brainstorm-horizon.ts`, render the selected design from committed
  posts. Check `W/Brainstorm.test.ts` in Chromium for the 123-turn disclosure,
  accessible log, selection without writes, scroll retention and reduced motion.
  Check the active and resting views at small and large widths; no clipping,
  idle animation or extra model calls. Include added sources in `.containerignore`.
- [ ] **Delivery.** Exercise both destinations in `W/Brainstorm.e2e.test.ts`,
  including the 20-peer path across multiple post pages. Update operations,
  proposed ADR 0035 and diagrams. Run `npm run check`, `npm run build`, both
  coverage gates and `npm run test:browser -- Brainstorm.e2e.test.ts`.

### Readiness follow-up

- [ ] Preserve catalog token prices in `D/brainstorm.ts` and `B/service.ts`.
  In `U/BrainstormDialog.svelte` suggest a low-cost model and effort for
  each family. Verify unit conversion, missing prices and manual choices
  in the service and Chromium tests.
- [ ] In `B/{discussion,peer}.ts` compact stage context and reserve space
  only for mandatory posts. Check exact guidance, outstanding objections,
  fresh contributions, safe overflow and all three rounds at 20 peers.
- [ ] Extract the unchanged run tab list from `RunDetailPage.svelte` into
  `components/RunDetailTabs.svelte` to restore the existing composition
  budget. Verify the architecture rule and run detail browser tests.
- [ ] Exercise cold starts, cancellation, restart and cleanup. Run the
  pinned desktop and container smoke checks on disposable data. Any live
  model benchmarks require separate authorization and a strict send limit;
  no publication or repository content.
