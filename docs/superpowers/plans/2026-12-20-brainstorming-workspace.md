# Brainstorming Workspace Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the owner a private, navigable session library, independent idea verdicts, a recap and draft per round, and recovery that does not repeat successful work.

**Architecture:** Keep the server-side Issues coordinator authoritative. Persist checkpoints separately from old draft votes, load authorized session projections through static SvelteKit pages and keep animation separate from message delivery.

**Tech Stack:** Node 24.22.3, npm 12.2.3, TypeScript, Fastify, TypeBox, SQLite, pinned Copilot SDK, SvelteKit, Vitest and Playwright.

**Spec:** [Approved workspace and recovery design](../specs/2026-12-20-brainstorming-workspace-design.md).

## Global constraints

- One owner. Pin checked GitHub.com or Classic Git repository, immutable ID, generation, account, team and effort. No run, tools, ambient credentials, live model test or real issue creation.
- Two to twenty peers, three clients maximum, one operation per client. Three initial rounds; one extra round per explicit continuation. No speculative model calls or creation on navigation, refresh, restart or recheck.
- One correction per invalid answer, three corrections per round. `2N+1` normal calls, `2N+4` maximum, up to 132 over three rounds. Respect the 40-second short turn, 90-second writer and 180-720 second round limits.
- Preserve current content bounds, owner-only access, secret rejection, typed errors, post-commit notices, measured usage and missing readings. Never log raw text. Apply receipts to all commands, including recovery and rename.
- Use the new branch based on `650fe1d48`. Keep the live installation and its data untouched. Use synthetic fixtures. Add all new build/test inputs and parent directories to `.containerignore` in the introducing task.
- In each task run the red selector first and inspect the reason, then the same selector after the change. Keep commits scoped, retain hooks and signing. Run both 95% coverage gates before publishing.

## Review focus

1. The real failure shape: v1 saved, five proposals about v2, zero actual verdicts, no v2. Never promote text into approval. Resume with six calls, not eleven.
2. Four simultaneous malformed results, a timed-out writer, lost recovery acknowledgements or a second tab must not exceed the allowance or repeat successful calls.
3. Late agreement during new guidance, or a different context under a reused connection ID, must not clear a blocker, leak a title or authorize publication.
4. A direct link, minimized draft, prior Classic Git retry or navigation during a live read must preserve the right draft and spend nothing.
5. Reduced motion, history inspection, a burst of twenty posts and a final notice immediately before pause must not make the log lie about new work.

Paths in the tasks are relative to the project root. `B` = `src/server/slices/issues/brainstorming`, `I` = `src/server/slices/issues`, `P` = `src/server/core/persistence`, `S` = `src/shared/slices/issues`, `W` = `src/web/slices/issues`, `R` = `src/web/routes`, `H` = `src/web/shell`. Use the existing module tests alongside each implementation.

---

### Task 1: Define the session, verdict and recovery contracts

**Files:** `S/brainstorm.ts`, `S/brainstorm.test.ts`, `S/constants.ts`, `I/constants.ts`.

**Interfaces:** Extend `BrainstormDetailDto` with `displayName`, `stage`, a current round projection, `recovery` and an explicit decision basis (`draft` for earlier reviews or `idea` for new rounds). Add strict `BrainstormLibraryDto`, `BrainstormRoundDto` and `BrainstormRecoveryDto`. `BrainstormNoticeDto` remains `{id,sequence,state}`.

- [ ] Red: `npm exec -- vitest run src/shared/slices/issues/brainstorm.test.ts`. Accept only `rename` with a nonblank name, `retry` with reviewed attempt/plan identity and `review_saved` with refreshed identity, all with receipt and expected sequence. Reject routing, token, replacement draft or voter fields supplied by the caller.
- [ ] Add stage names `propose`, `verdict`, `draft`, `complete`; distinguish current progress from last saved version. Include numbered peer status, verdict reason, recovery action/affected peers, expected and maximum remaining turns. Represent counts by existing board states; bound lists and recap history.
- [ ] Add one shared calculation of normal and maximum turns. Test `expect([normal, maximum]).toEqual([41, 44])` at 20 and `[5,8]` at 2, and evidence-free notices.
- [ ] Green: repeat the selector. Commit `feat(issues): define brainstorming workspace contracts`.

### Task 2: Persist round evidence and migrate existing boards

**Files:** create `P/migrations/20261220120000-issues-brainstorm-rounds.sql` and `B/round-store.ts`; modify `P/{constants,migrations,migrations.test}.ts`, `B/{store,store.test,publication-store,publisher.test}.ts`.

**Interfaces:** `createRoundStore(db)` owns stage and peer checkpoints. `store` remains the only entry for board changes. Extend `RoundKey` with attempt identity; write stage, context digest, original version, remaining corrections, slot outcomes, idea verdicts and the completed recap. Use the existing board sequence and transaction/notify ordering.

- [ ] Red: `npm exec -- vitest run migrations.test.ts brainstorming/store.test.ts brainstorming/publisher.test.ts`. Upgrade a populated v52 database containing five proposals after guidance, an old unanimous version, an archive, a confirmed receipt and an in-flight create. Assert `PRAGMA foreign_key_check` returns no rows.
- [ ] Register the next contiguous migration (v53 on this base). Add a nullable display name and indexed Issues-owned round/peer records with unique stage results, attempt identity and peer checks. Preserve old tables and their version-bound votes. Update upgrade fixtures, version assertions and required schema checks.
- [ ] Make recovery eligibility data-driven: a paused old round must have exactly one current proposal per roster member after the latest guidance and no revision for that round. Never use text matching. Earlier approvals still require actual draft votes; an old incomplete set needs a new round.
- [ ] Atomically bind one validated revision and recap to its current idea ballot. Reject stale writes and duplicate votes. Separate cost-only settlement from content. Purge new private records and the display name alongside text at publication expiry.
- [ ] Test `expect(board.current?.version).toBe(1)` through a failed writer, then exactly one v2 after completing the same round. Preserve the previous blocker if an interrupted ballot never settles. Keep approval locked on dissent, stale guidance or missing draft.
- [ ] Green: repeat the selector. Commit `feat(issues): checkpoint idea verdicts and draft recovery`.

### Task 3: Give reviewers a fresh, bounded conversation

**Files:** `B/{peer,peer.test,pool,pool.test}.ts`, `I/constants.ts`.

**Interfaces:** Extend the lease with a stage-open operation for selected peer numbers. Preserve numbering, role and assignment even when only one peer retries. Make stage-specific `PeerRequest` and validated `PeerReply` carry proposal, idea verdict or combined recap and draft.

- [ ] Red: `npm exec -- vitest run brainstorming/peer.test.ts brainstorming/pool.test.ts`. An injected SDK captures session identities and synthetic input structure. Assert distinct proposal and verdict sessions, all selected sessions open before dispatch, the same model and role, and isolation between stages and boards.
- [ ] Serialize starts, opens, turns, abort acknowledgements and teardown per client. Keep the three-slot limit on late startup or failed stop. Dispose obsolete sessions, reset per-session usage deltas and retain cumulative board usage.
- [ ] Fence owner, repository and shared data separately. Validate one bounded public response for the requested stage; keep exact label and secret checks. Distinguish correctable schema failures from sensitive content. Never echo a rejected reply in a correction or error.
- [ ] Verify stage timeouts with fake clocks, cancellation while queued, safe correction prompts, valid permission denials and malformed replies with known cost.
- [ ] Green: repeat the selector. Commit `feat(issues): isolate and validate fresh idea reviews`.

### Task 4: Coordinate verdicts, synthesis and precise retries

**Files:** `B/{discussion,discussion.test,service,service.test,store,publisher,publisher.test}.ts`, `I/drafting/coordinator.ts`, `src/server/core/telemetry/{constants,sanitize}.ts` and their existing tests as needed.

**Interfaces:** `runDiscussion` accepts a checkpoint or a newly reserved round. Use a single frozen input and the existing preparation path. Compute a stable context fingerprint from the selected repository context and missing-source status, excluding timing, cache metadata and raw credentials. Return a safe recovery preview; bind a recovery receipt to the reviewed attempt, guidance and context.

- [ ] Red: `npm exec -- vitest run brainstorming/discussion.test.ts brainstorming/service.test.ts brainstorming/publisher.test.ts`. For 2, 5 and 20 peers assert the operation order, counts 5/11/41, concurrency at most three, and exactly `N-1` other proposals in each fresh verdict input. No reviewer receives a sibling verdict. The rotating writer sees all proposals and all verdicts.
- [ ] Implement stage barriers. Store each success before notifying. Complete eligible siblings after an isolated failure; cancel on access loss or newer guidance. Do not discard prior votes during a failed synthesis. Persist a recap and provisional version for dissent; only unanimous current idea verdicts plus the matching saved version unlock owner review.
- [ ] Reserve each correction atomically before sending. Simulate four invalid results at once: `expect(extraCalls).toBe(3)`. A second invalid response pauses that slot. Never resend a timeout, cancelled turn, unsafe input or write automatically. Report all usage, including missing readings.
- [ ] Test writer timeout with five saved verdicts: `expect(retryStages).toEqual(['draft'])`. Group failed peers into one reviewed action. Recheck access, generation, stage, digest and slow cleanup before dispatch. Reset only the manual execution deadline, not the automatic allowance or previous receipts. A replay or stale browser does no work.
- [ ] Test a legacy complete proposal set and changed context. Require a new explicit review preview, then five fresh verdicts and one writer. Changed guidance requires a fresh round. Stop after the recovered round, even with objections. Restart never starts a model turn. Validate manual approval and uncertain-write reconciliation under both decision bases.
- [ ] Add safe failure/latency signals for stage, attempt, reason category, deadline and status. Prove telemetry excludes content and private identifiers as metric labels. Green: repeat the selector and relevant sanitization tests. Commit `feat(issues): recover failed brainstorm stages without replaying the team`.

### Task 5: Expose private library and detail reads

**Files:** `B/{routes,service,service.test,store,store.test}.ts`, `I/{module,types,routes.test}.ts`, `src/server/core/composition/portal.ts`, `H/telemetry/{constants,telemetry.test}.ts`.

**Interfaces:** `GET /api/brainstorms` returns authorized summaries with repository coordinates, state counts and next cursor. `GET /api/brainstorms/:id` resolves the authorized connection and first detail page. Add scoped paged round history and an explicit scoped recovery preview. Keep existing commands, options, streams and detail cursors.

- [ ] Red: `npm exec -- vitest run brainstorming/service.test.ts brainstorming/store.test.ts src/server/slices/issues/routes.test.ts`. Seed 51 eligible boards plus inaccessible and stale-generation rows. With page size 50 expect full totals, one result left and no private metadata from excluded bindings.
- [ ] Reuse the combined GitHub and Classic Git connection listing at composition. Pass checked bindings into Issues queries, with access checks before projection. Use a stable `(updatedAt DESC, id ASC)` cursor, scoped counts, no-store, read/write guards and non-enumerating ID lookup. Revalidate reads and subscriptions on access loss.
- [ ] Exercise repeatable rename without model calls or draft mutation, archive and resume without implicit dispatch, cross-scope cursors, CSRF, filtered history, generation replacement and post-commit invalidation. Keep API route templates low-cardinality.
- [ ] Green: repeat the selector. Commit `feat(issues): list and reopen authorized brainstorming sessions`.

### Task 6: Route the library, setup and board through SvelteKit

**Files:** create `R/issues/brainstorming/{+page.ts,+page.svelte}`, `R/issues/brainstorming/[brainstormId=opaque]/{+page.ts,+page.svelte}`, `W/BrainstormingPage.svelte` and `W/BrainstormPage.svelte`. Replace `W/components/BrainstormDialog.svelte` with inline setup (`BrainstormSetup.svelte`). Adapt `W/{IssuesPage.svelte,composer-session.svelte.ts,composer-drafts.svelte.ts,brainstorm-api.ts,Brainstorm.test.ts,IssuesComposer.test.ts}`, `H/routing/{routes,routes.test,commands.test}.ts`, `H/layout/{Rail.svelte,Rail.test.ts}`, `H/ui/icons.ts`, `H/AppShell.test.ts`, `R/{Portal.test-helper.svelte,route-loads.test.ts}`.

**Interfaces:** Add `brainstorming` and `brainstorm-detail` under one expandable Issues child in the rail. Follow the opaque run route and `beginRead` lifetime pattern. Use `factory:brainstorms` and `factory:brainstorm` dependencies. Keep setup and draft origin in owner-scoped memory, never URL payloads.

- [ ] Red: `npm exec -- vitest run --config vitest.ui.config.ts route-loads.test.ts routing/routes.test.ts AppShell.test.ts Brainstorm.test.ts IssuesComposer.test.ts`. Navigate from Issues, open a deep link, go Back, change scope and sign out. Verify `expect(modelStarts).toBe(0)` before explicit Start; a direct link does not depend on visiting the library.
- [ ] Implement the library with counts, repository filter, state filters, pagination, empty states, rename, archive and resume. Refresh active summaries while visible and on return. Keep the original repository visible and prevent stale results replacing a new target.
- [ ] Move setup and board mounting out of the dialog. Preserve model/effort pricing, repository support explanations, three-round maximum including retries and text-only limits. Reuse the existing draft store and receipt identity across route changes. Verify a later edit, another draft, or an uncertain Classic Git submission survives publication.
- [ ] Green: repeat the selector. Commit `feat(web): give brainstorming a library and permanent workspace`.

### Task 7: Show honest stage progress, recaps and smooth motion

**Files:** `W/{BrainstormPage.svelte,brainstorm-api.ts,brainstorm-horizon.ts,Brainstorm.test.ts}`, `W/components/{BrainstormBoard,BrainstormHorizon}.svelte`; create `W/components/BrainstormRecap.svelte`.

- [ ] Red: `npm exec -- vitest run --config vitest.ui.config.ts Brainstorm.test.ts`. Verify the live stage, last saved and target versions, named recovery actions and estimate, 5/5 ideas with no draft yet, and provisional vs owner-review states. Test the latest and a prior recap, duplicate models, context warnings and missing usage.
- [ ] Render stored evidence, not inferred votes. Make history keyboard-accessible. Recheck version, sequence and attempt on actions. Make **Pause agents** separate from **Pause animation**. Preserve the last saved draft, approvals and pending publication receipt across refreshes.
- [ ] Keep data and animation queues independent. Insert all unseen log rows promptly in order, deduplicate cursor overlap and bound staggered flights, showing an overflow count instead of silently dropping bursts. Respect visibility and system motion, expose Play for this visit and keep following independent of manual scroll.
- [ ] Sample actual canvas changes over distinct frames. Test visible motion, reduced default, Play, paused/hidden and teardown, history inspection without jump, final batch on completion and 20 arrivals with no replay. Green: repeat the selector. Commit `feat(web): show round decisions and animate live activity independently`.

### Task 8: Verify the upgrade, release paths and documentation

**Files:** `W/Brainstorm.e2e.test.ts`, `src/server/core/composition/portal.image.test.ts`, `scripts/container-smoke.sh`, `.containerignore`, `GLOSSARY.md`, `docs/{operations,live-proofs}.md`, `docs/adr/{README,0035-work-item-brainstorms-use-a-private-message-board}.md`, `docs/architecture/{README,data-model,threat-model}.md` and affected diagrams in `docs/architecture/diagrams/`.

- [ ] Extend the controlled Classic Git and GitHub journeys. Start from the composer, steer, leave, reopen by ID, recover a writer, inspect recap, approve once and reconcile a lost response. Assert one issue, zero coding runs and no private text in URLs, logs or the issue metadata. Test a v52 replacement with legacy receipts, no automatic model calls and recovery eligibility intact.
- [ ] Update the proposed ADR and index, state and sequence diagrams, site map, data and access boundaries and operational remedies. Do not mark proposals accepted. Verify the release input allowlist includes routes, fixtures, new migration and modules, and removes stale dialog inputs.
- [ ] Run `npm run check`, `npm run build`, `npm run coverage`, `npm run test:browser -- Brainstorm.e2e.test.ts`, `git diff --check` and the existing image smoke check when available. Require passing diagnostics, both 95% gates, both provider journeys and verified migration/backup recovery; report anything blocked rather than implying it ran.
- [ ] Commit `test(issues): verify workspace upgrade and publication recovery`. Inspect the PR template, publish the dedicated branch and open the requested follow-up against current `main` with real validation results and the proposed decision change called out. Leave merging to the owner.
