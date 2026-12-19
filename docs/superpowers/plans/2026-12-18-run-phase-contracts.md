# Run Phase Contracts and Owner-Requested Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep each agent within its assigned phase and give the owner an evidence-based decision when a piece needs work beyond the automatic budget.

**Architecture:** Derive shared phase rules in the runs slice, use them to select static POML and validate observable changes, and leave tools and publication to the adapters. Extend the existing review policy and receipted commands rather than introducing a second orchestrator. The portal shows one decision above the run tabs.

**Tech Stack:** Pinned Node 24.22.3, npm 12.2.3, TypeScript, TypeBox, Fastify, SQLite, Svelte 5, Vitest/Chromium and build-only `pomljs` 0.0.8.

**Spec:** [Approved design](../specs/2026-12-18-run-phase-contracts-design.md) · [Proposed ADR 0036](../../adr/0036-enforce-phase-handoffs-and-owner-requested-fixes.md). Read both. This is an implementation plan, not authorization to run live agents.

## Global Constraints

- Preserve 9 GitHub-managed, 9 factory-managed and 8 BYOC passes. Classic Git uses factory-managed. No new runtime, provider, phase, model judge, flag or fallback.
- Only trusted static POML at build time. No runtime interpolation, untrusted template inputs, prompt snapshots, secrets, transcripts or raw review text in telemetry, test output or activity.
- Keep assignment `32,768`, comment `65,536 - 256`, workspace `262,144 - 1,024` UTF-8 byte budgets; never shorten protected facts. Keep exactly one active mention on PR comments, none on assignments.
- Preserve the v2 wire formats, older approved plans, pinned BYOC bytes and actual tool intersection. No owner customizations outside BYOC. Never bypass checks, approve a workflow on a read-only recheck or authorize final merge.
- Two automatic fixes **per piece**, not per source. Reviews do not consume fixes. One extra fix and independent review per explicit owner request; no fixed count of owner requests. Clean results advance automatically.
- Use transaction-bound state and activity, receipts and the effect ledger. No network calls in SQLite transactions. No retries of uncertain writes. Persist before notifying. No direct cross-slice table access.
- Use repository Bash commands, exact pins and the existing isolated checkout. Add explicit `.containerignore` entries for every new source, test, script, POML and migration in the creating task. Regenerate owned files; never hand-edit generated output.
- Make each task a separate conventional commit with normal signing and hooks. Stage only that task's files. Keep intermediate commits on the topic branch; release these dependent changes together.

## Review Focus

1. The review document advances the PR after the code review. Accept the verified document-only successor, never a later unrelated push or a stale confirmation (Tasks 5, 8).
2. An out-of-scope deletion disguised as a rename into the plan directory, or the 300-file comparison limit, must not pass on a partial path list (Tasks 1, 5).
3. Two checks with the same display name but different apps or failing assertions must not be classified as the same pre-existing failure (Task 6).
4. A missing lease result, an interrupted turn and a successful unchanged fix look similar. Only the last earns one independent reassessment, even on native review feedback (Task 9).
5. A lost response followed by two clicks, a restart or a transfer during a grant must not create duplicate work or lose the decision under snapshot pressure (Tasks 8, 9, 11, 13).

---

## File map and execution order

Paths below are repository-relative. Braces list exact alternatives, not new directories. The three runtimes exercise one policy, and the same decision identity connects the engine, storage and portal; these are not separately releasable features.

| Key | Directory and responsibility |
| --- | --- |
| `P`, `T` | `prompts/runs`, `scripts`: reusable instructions and build-time bindings |
| `R`, `I` | `src/server/slices/runs`, `R/instructions`: shared policy, contracts, rendering and evidence |
| `G`, `F`, `B` | `R/runtimes/github-managed`, `R/runtimes/factory-managed`, `R/runtimes/byoc`: adapter operations |
| `D`, `S`, `A` | `src/server/core/persistence`, `src/shared/slices/runs`, `src/shared/slices/artifacts`: migrations, DTOs, snapshot schemas |
| `W`, `U` | `src/web/slices/runs`, `src/web/shell/ui`: owner actions, evidence and status families |

For each POML change run `npm run prompts:check` before regeneration, verify the advertised consumers, then `npm run prompts:generate` and `npm run prompts:check`. Include only affected outputs under `agents/`, `I/pass-sections.generated.ts` and `src/server/slices/loadouts/byoc-skills.generated.ts`. The final check must report `0 stale`. For each Red command below, repeat that exact command for Green; a missing dependency is not a valid Red.

### Task 1: Define pass authority and compare both sides of each change

**Files:** Create `I/phase-contract.ts` and `I/phase-contract.test.ts`. Modify `I/document-contracts.ts`, `G/documents.ts`, `T/run-prompt-map.mjs`. Test `I/pass-sections.test.ts` and `G/documents.test.ts`.

**Interfaces:** Consume `LocalPassKind`, `PullFile`, `documentPaths` and `LOCAL_PASS_KINDS`. Export `PassKind = LocalPassKind | 'planner_assignment'`, `phaseRules` keyed exhaustively by `PassKind`, `bindScope(binding: PhaseBinding): PhaseScope` and `checkPhaseDiff(scope: PhaseScope, diff: {complete: boolean; files: readonly PullFile[]}): DiffResult` from `I/phase-contract.ts`.

- [ ] **Test** `planning and review own exact files`: with issue 42, `expect(check(plan, [planMd, adrMd]).kind).toBe('ok')`; for another file under the issue directory, another review round or `{path:planMd,previousPath:'src/dialog.ts'}`, `expect(result.kind).toBe('outside')`. For an incomplete comparison even with only permitted files, `expect(result.kind).toBe('incomplete')`.
- [ ] **Test** `a supporting caller is not a new goal`: `expect(check(piece, ['src/caller.ts']).kind).toBe('ok')`; either side inside the protected issue directory gives `outside`; an empty verified change gives `empty`, not `incomplete`. Use small local test helpers building `PullFile` records.
- [ ] **Red:** `npm test -- phase-contract.test.ts pass-sections.test.ts documents.test.ts` fails on absent authority checks.
- [ ] **Bind:** `PhaseBinding` is a discriminated union: planning and piece passes use `issueNumber`; review adds `pieceId, round`; implementation and fixes add optional `targetPaths`; resolver and evidence-only specs use `planDirectory`, with known `conflictedFiles` for resolution. Derive `PhaseScope` with `kind: 'plan'|'piece'|'review'|'merge'|'evidence'`, allowed documents, protected root and pass-specific conditions. Move the canonical `reviewPath(issueNumber: number, pieceId: string, round: number): string` beside `documentPaths`; re-export it from `G/documents.ts`.
- [ ] **Compare:** Return `{kind:'ok'|'empty'|'incomplete'}` or `{kind:'outside'; paths:string[]}`. Inspect `path` and non-null `previousPath` without case folding. Check actual required artifacts separately. Permit only the requested evidence channel on an evidence-only pass. Keep merge inheritance and protected-file checks with adapters; no broad allowance for plan changes.
- [ ] **Connect:** Use `phaseRules` for role and task grouping in `bind` in `T/run-prompt-map.mjs` and the runtime scope binder. Keep this dependency free of generated imports so generation works with outputs absent.
- [ ] **Green:** Repeat Red; the 26-variant matrix and existing path tests pass. **Commit:** `feat(runs): define shared phase authority and path checks`.

### Task 2: Make assignments concise without supplying fictitious answers

**Files:** Modify `P/planner/{agent,initial,revise,fix,replan,output,verify,skill,byoc-skill}.poml`, `P/reviewer/{review,output,verify}.poml`, `P/shared/{inputs,plan,verdict}.poml`, `T/{run-prompt-map,generate-run-prompts}.mjs`, `I/{blueprint,document-contracts,pass-facts}.ts`, `G/instructions.ts`, `F/instructions/builders.ts`, `B/instructions.ts`. Test `I/{blueprint,document-contracts,pass-sections}.test.ts`, `G/instructions.test.ts`, `F/instructions/instructions.test.ts` and `src/server/core/run-prompts.test.ts`.

**Interfaces:** Consume Task 1 and `instructionTextSchemas`. Add `opening: readonly string[]` to generated `PassSections` and a checked `opening` to `InstructionBlueprint`. Keep `planContract` and `reviewContract` signatures and their schema-derived field rules.

- [ ] **Test** `briefs before long input without supplying an answer`: assert `expect(firstWriteRuleOffset).toBeLessThan(inputOffset)` for a 20,000-character issue, `expect(hasTrustRule).toBe(true)` with no embedded data, and `expect(hasCopyableVerdict || containsUnrelatedParserFinding).toBe(false)` on a synthetic keyboard-focus review across all three builders. Assert booleans, never print the prompt.
- [ ] **Test** `small planning assignment`: render `{pass:'planner_assignment',issueNumber:42,baseBranch:'main',visualEvidence:false}` with no guidance. `expect(result.ok).toBe(true); expect(result.bytes).toBeLessThanOrEqual(3424)`. Keep real validator tests using `planV2Example(42)` and `verdictV2Example(expected)` with 1 and 8 checks, including wrong provenance rejection.
- [ ] **Red:** `npm test -- blueprint.test.ts document-contracts.test.ts pass-sections.test.ts instructions.test.ts run-prompts.test.ts` fails on example leakage, ordering or the byte target.
- [ ] **Render:** Bind short write, publication, trust and owner-stop instructions before context. Move, do not repeat, applicable directives. Preserve the common section headings, required rules and runtime-specific stops. A pass must work without loading a skill. Make the agent state the role, the skill teach procedure, and the pass name just this output. Keep correction diagnostics and revision feedback specific to their planning pass.
- [ ] **Trim:** Remove worked JSON from live contracts, not the validated field names, heading groups, literal provenance, limits or consistency rules. Replace tests that extract the live example with independent validator fixtures and field coverage. Keep the ordered piece progress in one fenced representation, including IDs, status, titles and dependencies.
- [ ] **Green:** Regenerate and repeat Red. Compare byte counts on identical synthetic fixtures; retain the 32,768 / 65,280 / 261,120 boundary tests. **Commit:** `refactor(prompts): lead with phase limits and remove live sample answers`.

### Task 3: Give implementers executable checks and reviewers actionable findings

**Files:** Modify `P/implementer/{agent,implement,fix,verify,output,skill,byoc-skill}.poml`, `P/reviewer/{agent,review,verify,prior,skill,byoc-skill,missing-evidence}.poml`, `P/shared/{progress,verification,verdict}.poml`, `P/delivery/local-scripts.poml`, `T/run-prompt-map.mjs`, `I/{pass-facts,verdict-v2}.ts`, `F/instructions/{prompts,builders}.ts`, `F/pieces/turn-executor.ts`, `G/instructions.ts`. Change `agents/factory-implementer/skills/factory-implementer/scripts/check-scope.mjs` and `agents/factory-reviewer/skills/factory-reviewer/scripts/validate-verdict.mjs`. Test `src/server/slices/agents/agent-scripts.test.ts`, `I/verdict-v2.test.ts`, both `instructions.test.ts` and `F/pieces/pieces.test.ts`.

**Interfaces:** Add `startSha: string` to local implementation and fix specs when a scope command is supplied, validated with `shaSchema`; pass `prepared.snapshot.headSha`. Add `retryGuidance?: string | null` to fix specs, using the existing fenced `guidance` helper. No new review document schema.

- [ ] **Test** `scope command is bound to the prepared commit`: `expect(hasBoundBase && !hasStartPlaceholder).toBe(true)` on implementation and fix. A missing required SHA is refused before launch. Preserve the long-path and unsafe shell argument cases. `expect(emptyInitialExit).toBe(1); expect(verifiedEmptyFixExit).toBe(0)` with no exemption for forbidden paths. Test both the CLI and the generated invocation.
- [ ] **Test** `each failed criterion identifies a concrete finding`: two failures with a link only to index 1 give `expect(result).toMatchObject({ok:false,problem:'VERDICT_CONSISTENCY_INVALID'})` from the server and a nonzero script exit. An independently evidenced blocking regression without a failed criterion remains valid. Test missing evidence on a shell-less reviewer.
- [ ] **Red:** `npm test -- agent-scripts.test.ts verdict-v2.test.ts instructions.test.ts factory-tools.test.ts pieces.test.ts` fails on unbound scope, empty fixes or the unlinked failure.
- [ ] **Implement:** Supply real command arguments, keep the shell-safe target filter and clearly label agent-supplied screenshot arguments. Allow `--allow-empty-fix` only on `fix_piece`; return `emptyDiff: true` with all other checks still enforced. Have the agent account for each supporting file, run focused checks then required gates and avoid unchanged failing loops. Unlisted files do not grant new goals. Ask about ambiguities; a different goal needs a new run and approval, not a prompt override.
- [ ] **Handoff:** Require a reviewer to relate trigger, impact, evidence and verification to the exact code head; no fixes or invented failures. Enforce the failed-index relation in both validators for new submissions. Give the fixer prior evidence, not just summaries; use existing `reviewPath` plus fenced findings, checks, native feedback and optional guidance. Register `shared/retry` as an optional fix consumer for all three profiles. Preserve historical verdict reads.
- [ ] **Green:** Regenerate and repeat Red. **Commit:** `feat(runs): bind verification to the piece and connect findings to fixes`.

### Task 4: Persist scope holds, decision identity and owner intent

**Files:** Create `D/migrations/20261218210000-runs-phase-handoffs.sql` and `R/store/handoff-queries.ts`. Modify `D/{migrations,constants}.ts`, `R/types.ts`, `R/store/{store,row-mappers,pieces-reviews-queries}.ts`, `.containerignore`, `docs/architecture/data-model.md`. Test `D/migrations.test.ts` and `R/store/run-store.test.ts`.

**Interfaces:** Add `RunStore.scopeHold(runId): ScopeHold | null`, `setScopeHold(runId, hold: ScopeHold | null): void`, `reviewControl(runId,pieceId): ReviewControl | null`, `saveReviewControl(runId,pieceId,expectedVersion: number | null,next: ReviewControl): boolean` and `recordPieceDecision(row: PieceDecisionRecord): void`. IDs are strings; use `RunStoreContext` and `store.atomic`.

- [ ] **Test** `upgrades a live v50 review without inventing consent`: `expect(store.reviewControl(id,pieceId)).toBeNull(); expect(piece.roundsUsed).toBe(2)` and round, request and effect rows survive. `expect(db.pragma('foreign_key_check')).toEqual([])`. Test fresh creation and required table/index detection.
- [ ] **Test** `one writer replaces a decision`: two updates against version 3 return `[true,false]`. A thrown transaction leaves no choice, version bump or notification. A fifth owner cycle still has `expect(piece.roundsUsed).toBe(2)`.
- [ ] **Red:** `npm test -- migrations.test.ts run-store.test.ts` fails on missing storage or accessors.
- [ ] **Store:** Append v51 on this base, using the next contiguous version if the ledger advances. Create strict `run_phase_holds` keyed by run, `run_piece_review_controls` keyed by run/piece, and append-only `run_piece_decisions` keyed by run/decision ID with a unique run/request index. Use runs-owned foreign keys, bounded validated records and the existing owned snapshot version bump. Do not rebuild `run_pieces` or relax `rounds_used BETWEEN 0 AND 2`.
- [ ] **Bind:** `ScopeHold` records ID, pass, optional piece/attempt, original base/start, observed head, branch or PR, cause and bounded offending paths. `ReviewControl` records version, piece starting SHA, automatic-closed flag, owner cycle count, last unchanged fix attempt and nullable current decision. Each decision binds ID, epoch, review attempt, reviewed SHA, branch head, evidence digest, reason and disposition (`pending`, `requested`, `claimed`, `accepted`); retain the claimed session ID. Audit each choice with the same binding, request ID, action and timestamp. Keep optional guidance separate from activity and the audit row.
- [ ] **Green:** Repeat Red and `npm run check`. Update all version assertions and the allowlist. **Commit:** `feat(runs): persist phase holds and versioned piece decisions`.

### Task 5: Enforce phase scope before publication and advancement

**Files:** Create `R/phase-handoffs.ts` and `R/phase-handoffs.test.ts`. Modify `G/{planning,pieces,pull}.ts`, `F/{planning,watch,pieces/turn-executor,pieces/pieces}.ts`, `B/{planning,pieces,watch,github-validator}.ts`, `R/{states,engine/dispatch,engine/reconcile}.ts`. Test each adapter's `planning.test.ts`, `pieces.test.ts`, `B/github-validator.test.ts`, `R/{states,engine/engine}.test.ts`.

**Interfaces:** Consume Tasks 1 and 4. Export `verifyPlanHead(github: GitHubPort, run: RunRecord, pull: PullInfo): Promise<DiffResult>`, `holdScope(ctx: PhaseContext, hold: ScopeHold): void` and `recheckScope(ctx: PhaseContext, hold: ScopeHold): Promise<void>`. Use `PHASE_SCOPE_INVALID` and `PHASE_DIFF_INCOMPLETE` as action reasons on `needs_attention`.

- [ ] **Test** `valid plan plus source never reaches approval`: `expect(store.revisions(id)).toHaveLength(0); expect(store.run(id)?.state).toBe('needs_attention')`. On local publication `expect(pushCount).toBe(0)`. Cover a corrective commit that leaves an earlier unauthorized file, a reviewer changing a sibling file at the fix limit and a comparison returning `complete:false`.
- [ ] **Test** `review commit is not a code rewrite`: the exact review-only successor validates against its parent code SHA; a second change or rename out of code holds the run. `expect(piece.state).not.toBe('ready'); expect(piece.roundsUsed).toBe(2)` even where `useUpRound` used to advance it.
- [ ] **Red:** `npm test -- phase-handoffs.test.ts planning.test.ts pieces.test.ts github-validator.test.ts states.test.ts engine.test.ts` fails on outside-file approval and note-only advancement.
- [ ] **Gate:** Check local `validateChanges` files before committing and verify the committed tree before pushing. Keep BYOC write prefixes and verified compares, then check exact paths. For hosted work require complete, head-stable evidence before accepting a handoff. Re-read the PR around `pullFiles`; compare from the original base for the complete planning diff, and from the turn start for edits/reviews. Verify document contents at the observed head. Hold a changed plan, review or protected file instead of merely logging a warning. Never count a reviewer edit as a fix.
- [ ] **Recover:** Retire the offending turn and hold atomically. For local unpublished work use the existing isolated recovery path; for published work wait for owner correction. Recheck against the saved start, including a BYOC run branch before PR creation. Require a new valid revision or fresh review before advancement. Disable approval, Skip and unrelated retries while held. Keep stop, access recovery and uncertain effects authoritative.
- [ ] **Green:** Repeat Red with the revised outside-file and reviewer-edit expectations. **Commit:** `fix(runs): prevent invalid phase changes from advancing`.

### Task 6: Collect the evidence behind a decision

**Files:** Create `R/review-evidence.ts` and `R/review-evidence.test.ts`. Modify `R/{types,checks,pull-checks,fake-ports}.ts`, `R/github/github-port.ts`, `G/pieces.ts`, `F/pieces/turn-executor.ts`, `B/pieces.ts`. Test `R/{checks,pull-checks,github/github-port}.test.ts` and all three `pieces.test.ts` suites.

**Interfaces:** Export `readReviewEvidence(github: GitHubPort, run: RunRecord, piece: PieceRecord, round: RoundRecord, startSha: string | null): Promise<ReviewEvidence>`. Define `ReviewEvidence = CurrentReviewEvidence | {kind:'stale'|'unavailable'; reason:string}`. `CurrentReviewEvidence` carries `kind:'current'`, `reviewedSha`, `headSha`, validated `verdict: Verdict`, `feedback: CopilotReviewFeedback[]`, `checks: Checks`, `unrelated: {name:string; url:string|null}[]`, `onlyUnrelatedFailures: boolean` and `digest: string`.

- [ ] **Test** `same check name is not a baseline`: changed app, test location, assertion or implicated input yields `expect(onlyUnrelatedFailures).toBe(false)`. Verified matching diagnostics with unchanged inputs on the piece start and current head yield `true`. A mixed new failure remains actionable.
- [ ] **Test** `a native count is not proof`: missing or changed established feedback returns `unavailable` or `stale`, never `current` with zero findings. `expect(approvals + modelRequests + writes).toBe(0)` on read-only refresh. Verify reordering equivalent evidence preserves its digest.
- [ ] **Red:** `npm test -- review-evidence.test.ts github-port.test.ts checks.test.ts pieces.test.ts` fails on missing or conflated evidence.
- [ ] **Collect:** Factor a side-effect-free check observation out of `readChecks`; it must not call `approveHeldRuns`. Check completeness of paged results and re-read the head after collection. Keep `none`, pending, approval-required, failed and passed separate. Preserve the real piece verdict when native feedback arrives; stop replacing it with an empty `changes_requested` verdict.
- [ ] **Attribute:** In `G/pieces.ts`, `F/pieces/turn-executor.ts` and `B/pieces.ts`, persist the starting commit before first implementation. Extend the existing provider port with optional `failureEvidence(sha: string): Promise<readonly FailureIdentity[]>` where `FailureIdentity` carries app ID, check name, diagnostic digest, path and location. For failures only, compare bounded validated check annotations at start and head, verifying implicated inputs unchanged. A missing capability, absent baseline, ambiguous identity, incomplete proof or status-only result is unclassified, never proof of unrelatedness. Do not fetch raw logs, store annotation bodies or trust an agent's assertion.
- [ ] **Correlate:** Reuse `observeCopilotReview` for the stored PR, provider reference and API head. Canonically sort and hash the structured findings, criterion evidence, native feedback and failure identities in memory. Preserve the existing fallback policy before feedback is established. Do not accidentally request another native review on a read.
- [ ] **Green:** Repeat Red. **Commit:** `feat(runs): bind piece decisions to observed review and check evidence`.

### Task 7: Make one shared review decision across all runtimes

**Files:** Modify `R/review-policy.ts`, `R/phase-handoffs.ts`, `G/pieces.ts`, `F/pieces/pieces.ts`, `B/pieces.ts`, `R/{states,engine/reconcile,engine/dispatch}.ts`. Test `R/{review-policy,phase-handoffs,engine/engine}.test.ts` and all three `pieces.test.ts` suites.

**Interfaces:** Extend `nextReviewStep(input: ReviewFacts): 'ready'|'wait_for_checks'|'follow_up'|'owner_decision'` with booleans `ownerControlled`, `unchangedFix`, `onlyUnrelatedFailures` and integer `nativeFindingCount` in addition to current inputs. Export `holdPieceDecision(ctx: PhaseContext, piece: PieceRecord, round: RoundRecord, evidence: CurrentReviewEvidence): void` using Tasks 4 and 6.

- [ ] **Test** `two fixes across all sources`: with a current blocker at automatic counts 0, 1 and 2, `expect(steps).toEqual(['follow_up','follow_up','owner_decision'])`. Test native-only, structured findings, checks only and mixed cases. A proven unrelated failure alone asks at 0. A clean result after an owner cycle is `ready`.
- [ ] **Test** `polls cannot release a decision`: `expect(run.attentionCode).toBe('PIECE_DECISION_REQUIRED'); expect(nextPiece.state).toBe('pending')`. Repeated ticks produce no new mention, lease or local turn. Pending and approval-held checks do not create a false acceptance opportunity.
- [ ] **Red:** `npm test -- review-policy.test.ts phase-handoffs.test.ts pieces.test.ts engine.test.ts` fails because the current policy returns `ready_with_findings`.
- [ ] **Route:** Replace all three `actOnVerdict` limit branches and GitHub's separate native limit branch. Classify actionable issues together; omit proven unrelated problems from automatic fix instructions, retain them for disclosure. Preserve existing wait deadlines and access gates. A blocker following an unchanged fix or owner cycle always asks.
- [ ] **Hold:** Keep the piece `in_review` and the reviewed round available. Close automatic spending, capture fresh decision identity and open counts, transition to `needs_attention` and append safe activity atomically. This is not a generic `PIECES_BLOCKED` retry. Guard `settle` and scheduler paths against resuming it. Notify only after commit.
- [ ] **Green:** Repeat Red. **Commit:** `feat(runs): pause unresolved reviews for an owner decision`.

### Task 8: Accept one current owner command, once

**Files:** Modify `S/schemas.ts`, `R/{module,routes,states,engine/types,engine/engine,commands/commands,commands/decisions-and-actions}.ts`. Create `R/commands/piece-decisions.ts`. Test `R/{commands/commands,module,routes,states,engine/engine}.test.ts`.

**Interfaces:** Extend `RunActionRequest` at `POST /api/runs/:id/actions` with `request_fix_review`, `accept_piece_risk`, `recheck_piece` carrying `requestId, pieceId, decisionId, expectedHeadSha, reviewAttempt`; only the first accepts optional `guidance` (1..4,000 characters). Add `recheck_scope` with `requestId, holdId`. Retain `OperationAcceptedDto` receipts. Add a serialized `RunEngine` operation `withCurrentRun<T>(runId: string, work: (ctx: PhaseContext) => Promise<T>): Promise<T>` for checked commands, not for ordinary reads.

- [ ] **Test** `a lost response is replayed even after the head moves`: `expect(replay.operationId).toBe(first.operationId)`; same ID with changed content rejects `REQUEST_ID_REUSED`. Two IDs racing one decision produce one success, one unavailable refusal, one audit record and no duplicate grant.
- [ ] **Test** `decision tied to evidence`: a changed head, replaced review, changed evidence digest, owner epoch change or late Stop prevents spending. Recheck on the same head can replace stale check results but cannot clear an open finding. Mirrored runs reject writes. Stale planning approval creates no pieces.
- [ ] **Red:** `npm test -- commands.test.ts states.test.ts runs/routes.test.ts runs/module.test.ts engine.test.ts` fails on unknown action or stale approval.
- [ ] **Verify:** Reuse engine serialization, ownership/access checks and the repository port. Verify requester/receipt first. Outside any transaction revalidate live plan scope on approval, or the decision and complete evidence on a piece action. Recheck is allowed to observe changed evidence. In the final `command` transaction re-read state, epoch, action availability, session and binding; atomically compare versions, persist choice and record the receipt. Await asynchronous decisions before `afterCommand` flushes the checkpoint. Reject a changed revision with `PLAN_REVISION_CHANGED` or a stale piece with `ACTION_UNAVAILABLE` and refresh, never apply an old choice to new work.
- [ ] **Apply:** A request marks one `requested` grant and transitions the held run to `working` for scheduled dispatch. Acceptance concludes the round and marks only that piece `ready` with unresolved counts and the acceptance retained. Recheck submits no agent work: advance only if clear or replace the pending decision with a fresh ID and updated evidence. Resume normal work only when no other blocker remains. Route scope recheck through Task 5. Reject generic Retry/Skip shortcuts even for direct requests.
- [ ] **Green:** Repeat Red and `npm run check`; test unavailable, stale, replay and successful responses through Fastify. **Commit:** `feat(runs): bind owner actions to current phase evidence`.

### Task 9: Deliver one fix and a fresh review, including no-change fixes

**Files:** Modify `R/{phase-handoffs,review-policy,engine/reconcile,effects-runner}.ts`, `G/{pieces,mentions}.ts`, `F/pieces/{turn-executor,pieces}.ts`, `B/pieces.ts`, `R/byoc-bridge.ts`. Test all three `pieces.test.ts`, `R/{effects-runner,engine/engine,module}.test.ts`.

**Interfaces:** Consume the Task 8 grant and Task 6 evidence. Add `FixIntent = {origin:'automatic'} | {origin:'owner'; decisionId:string; guidance:string|null}` to fix dispatch. Export `classifyFixCompletion(input: {completed:boolean; startSha:string; resultSha:string|null; complete:boolean; files:readonly PullFile[]}): 'changed'|'unchanged'|'unverified'` in `R/phase-handoffs.ts`.

- [ ] **Test** `owner controls the next fix` in `R/module.test.ts` and `R/engine/engine.test.ts`: use all three runtimes with two dependent pieces, two automatic fixes, two successive owner requests and a blocker in between. `expect(piece.roundsUsed).toBe(2); expect(ownerCycles).toBe(2); expect(extraFixes).toBe(2); expect(extraReviews).toBe(2); expect(dependentStartsBeforeDecision).toBe(0); expect(mergeCalls).toBe(0)`. Exercise acceptance and clean advancement separately. Check that guidance is fenced once and absent from the next cycle.
- [ ] **Test** `one reassessment after no change`: a finished fix at the same verified head causes one fresh review path and no empty push. A repeated blocker returns `owner_decision` even at automatic count 1. Missing result, incomplete compare, failed turn and empty initial implementation do not qualify. Verify native feedback survives and no duplicate native request is made for the same head.
- [ ] **Red:** `npm test -- pieces.test.ts effects-runner.test.ts engine.test.ts runs/module.test.ts` fails on no-change rejection or grant consumption.
- [ ] **Dispatch:** Check for a `requested` grant before normal exhausted-budget evaluation. Revalidate it before any side effect. Atomically associate it with the fix session or reserved mention; count the owner cycle once on claim. Include its stable ID in the GitHub fix subject, including native fix and reconciliation lookups. Reuse `fix_piece`, not `retry_piece`; pass original findings, failing checks, owner guidance and exact pins. Only automatic fixes increment `roundsUsed`. Carry the grant through rate limits and reconcile uncertain effects.
- [ ] **Reassess:** For a successful unchanged fix require complete proof at the bound head. Local: validate the workspace, confirmed empty diff and unchanged HEAD, not just `commitAll === null`. BYOC: require completed lease and verified result equal to start, not null. GitHub: completed task and verified unchanged head/diff. Skip empty publication, retain the prior findings, request one new `review_piece` with increasing attempt, then use Task 7. Never let missing results or a changed unrelated head masquerade as no change. Clear the spent grant, not the closed-budget flag; a later blocker gets a new decision ID.
- [ ] **Recover:** A failed manual fix with unchanged verified head returns to a fresh decision, not another spend. If already published, recover review only. A replay uses the same session/effect; Stop wins over late completion. Test each recovery before committing.
- [ ] **Green:** Repeat Red. **Commit:** `feat(runs): execute one authorized fix and independent reassessment`.

### Task 10: Limit the resolver to mechanical work and specific questions

**Files:** Modify `P/merger/{agent,resolve,verify,skill,byoc-skill,missing-state}.poml`, `P/delivery/{pr-merge,local-question,local-stop}.poml`, `P/delivery/{github,workspace}/conflict_checks_failed.poml`, `I/pass-facts.ts`, `G/{conflicts,instructions}.ts`, `F/{factory-tools,conflicts/resolver,conflicts/merge-tree,instructions/prompts}.ts`, `B/conflicts.ts`. Test `G/{conflicts,instructions}.test.ts`, `F/{factory-tools,conflicts/conflicts,sessions/local-sessions}.test.ts` and `B/conflicts.test.ts`.

**Interfaces:** Extend both resolver specs with `approvedIntent?: string | null`; bind the approved summary as fenced narrative. Preserve `baseSha`, `headSha`, conflict attempt, pin, model selection, owner guidance and the existing escalation channels.

- [ ] **Test** `restore lost behavior, ask about incompatible intent`: assert the delivered briefing contains both bound commits, known conflicting files when available, a scoped repair condition and an explicit request for a choice. `expect(hasSecondMergeInstruction).toBe(false)` on prepared merges. Assert an actual local question ends the attempt and no publication follows that escalation.
- [ ] **Red:** `npm test -- conflicts.test.ts instructions.test.ts factory-tools.test.ts local-sessions.test.ts agent-scripts.test.ts` fails on missing intent or contradictory question behavior.
- [ ] **Implement:** Preserve the GitHub ancestry/error split; only remaining markers or a confirmed merge regression justify a repair on an integrated base. Local/BYOC cannot restart a prepared merge. Avoid dispatching a known impossible retry. Distinguish inherited files from edits. Ask with both intentions, consequences and the smallest owner decision; never guess on ambiguity. Align the local tool text with attempt termination and BYOC with its real question channel. Do not claim that prose alone blocks a remote push.
- [ ] **Green:** Regenerate, repeat Red and verify immutable legacy-pin refusal and current variants. **Commit:** `feat(runs): ground resolver repairs and escalate ambiguous conflicts`.

### Task 11: Keep decisions safe across restart, compaction and takeover

**Files:** Modify `A/{branch-metadata,local-records}.ts`, `R/{snapshot-codec,snapshot-hydrator,local-checkpoint,local-recovery,commands/merge-and-takeover,store/conflicts-takeover-queries,store/row-mappers}.ts` and `src/server/slices/repo-connectors/local-git/checkpoints.ts`. Test `A/{branch-metadata,local-records}.test.ts`, `R/{snapshot-codec,snapshot-hydrator,local-checkpoint,commands/commands,store/run-store}.test.ts`, `src/server/slices/repo-connectors/local-git/connector.test.ts`.

**Interfaces:** Add optional `phaseHold` and per-piece `reviewControl` projections to `RunBranchSnapshot` and `LocalCheckpoint`. Thread through `SerializeRunSnapshotInput`, `snapshotInput`, `projectRunSnapshot`, `HydratedRunBundle` and owning store hydration. Extend `LocalHistory` with immutable `piece_decision` records at `history/<runId>/piece-decisions/<pieceId>/<decisionId>.json`.

- [ ] **Test** `transfer while an owner fix is claimed`: `expect(duplicateOffers).toBe(0)` and no new dispatch on an old epoch. Legacy snapshots load with no invented grant. Accepted evidence remains distinguishable from approval. Tampered decision/round bindings fail closed.
- [ ] **Test** `retain the active review past display limits`: generate more than 200 reviews and 500 sessions across pieces with the current decision on a lexically early ID. Check the current review, its reviewer, grant identity, owner count and next attempt survive within `512 * 1024` bytes. Exercise a Classic Git round-trip and a missing history record.
- [ ] **Red:** `npm test -- branch-metadata.test.ts local-records.test.ts snapshot-codec.test.ts snapshot-hydrator.test.ts local-checkpoint.test.ts commands.test.ts local-git/connector.test.ts` fails on dropped decision context.
- [ ] **Persist:** Preserve current bindings before trimming old display history; never synthesize verdicts or approvals from counts. Keep authoritative Classic Git history digests and verify archived records independently of the bounded display window. Retain per-piece high-water marks and referenced sessions. If required proof cannot fit or be restored, use explicit recovery, never silent data loss. Keep private guidance out of decision metadata.
- [ ] **Reconcile:** Restore holds before resuming. Discard stale UI authority on epoch change. Revalidate against the repository; a mirrored snapshot cannot authorize a new spend. An in-flight effect must be reconciled before a replacement choice. Keep historical approvals, old pins and finished pieces intact.
- [ ] **Green:** Repeat Red. **Commit:** `feat(runs): preserve phase decisions and evidence across recovery`.

### Task 12: Expose complete evidence and consistent availability

**Files:** Modify `S/schemas.ts`, `R/{constants,reads,control-room,states,routes,module}.ts`, `W/{api,control-room-client,model,labels}.ts`, `U/status-families.ts`. Test `R/{reads,control-room,states,routes,module}.test.ts`, `W/{api,control-room-client,model,labels}.test.ts` and `U/status-families.test.ts`.

**Interfaces:** Add pending item `piece_decision` (decision) and `phase_hold` (action). Expose `reviewAttempt`, `automaticFixesUsed`, `ownerCycles`, accepted risk and current decision ID on the relevant piece, plus hold ID and recovery reason for a scope hold. Add read-only `GET /api/runs/:id/piece-decisions/:decisionId` and `W/api.ts` `readPieceDecision(runId:string, decisionId:string, signal:AbortSignal): Promise<PieceDecisionEvidenceDto>`. Derive this DTO from TypeBox: binding IDs, both SHAs, review attempt, findings with criterion/evidence/suggestion, native feedback, failed checks with attribution, and availability per action. Do not expose internal digests.

- [ ] **Test** `one blocker, one owner decision`: `expect(pending.map(p=>p.type)).toEqual(['piece_decision'])`; `expect(view).toMatchObject({reviewAttempt:5,automaticFixesUsed:2,ownerCycles:2})`. Verify scope holds are actions, review holds are decisions, and mirrored/terminal controls are unavailable.
- [ ] **Test** `show evidence, not a count`: return all 20 allowed findings, criterion text, evidence, suggestions, locations, failure outcomes/links and source. Unknown, missing or truncated evidence cannot look like a clean result. Test wrong owner, stale decision and malicious content as inert data.
- [ ] **Red:** `npm test -- runs/reads.test.ts runs/control-room.test.ts runs/states.test.ts runs/routes.test.ts runs/module.test.ts` fails on missing evidence/actions.
- [ ] **Project:** Replace the capped round display without changing the automatic-budget statistic. Reuse Task 6 on evidence reads; use stored validated evidence for historical accepted findings and give an explicit unavailable state for missing native evidence. Do not refetch provider bodies in every overview poll. Supply per-action availability and reasons. Keep existing stop and final merge preconditions.
- [ ] **Green:** Repeat Red, then `npm exec -- vitest run --config vitest.ui.config.ts runs/api.test.ts runs/control-room-client.test.ts runs/model.test.ts runs/labels.test.ts status-families.test.ts`. **Commit:** `feat(runs): expose revision-bound evidence for piece decisions`.

### Task 13: Put the decision above all run tabs

**Files:** Create `W/components/PieceDecision.svelte` and `W/components/PieceDecision.test.ts`. Modify `W/{RunDetailPage.svelte,RunsPage.svelte,detail-actions.ts,model.ts,constants.ts}`, `W/components/{RunPendingStack,RunPiecesTab,RunOverview,RunView}.svelte` and `src/web/slices/overview/OverviewPage.svelte`. Test `W/{RunDetailPage,RunsPage,model}.test.ts`, `W/components/RunView.test.ts` and `src/web/slices/overview/OverviewPage.test.ts`.

**Interfaces:** Consume Task 12 and the Task 8 action union. Add `pieceDecision(input: PieceDecisionAction): void` to `createRunDetailActions`; derive `PieceDecisionAction` from the three `RunActionDto` variants, with request ID managed by the action host. Bind optional guidance and pending confirmation to the decision ID.

- [ ] **Test** `layout A survives tab switches`: `await expect.element(page.getByRole('button',{name:'Run another fix and review'})).toBeVisible()` on Overview and Files. The evidence precedes the tab list. The Pieces link targets the same decision, not a second set of controls.
- [ ] **Test** `lost response or changed decision`: `expect(posts[1].body).toEqual(posts[0].body)` on uncertain retry, one call while busy, no acceptance before confirmation. Retain the draft on transient failure, clear it and confirmation on a new decision. Verify checks-only Recheck, mixed evidence, long paths, keyboard access, narrow view and an accepted finding after advancement.
- [ ] **Red:** `npm exec -- vitest run --config vitest.ui.config.ts PieceDecision.test.ts RunDetailPage.test.ts RunsPage.test.ts runs/model.test.ts RunView.test.ts OverviewPage.test.ts` fails on missing decision UI.
- [ ] **Implement:** Use one ruled decision region above the tabs with evidence, consequence, optional guidance and the approved primary label. Offer **Continue with finding…** or accurate plural/check wording with revision-bound confirmation. Keep Stop run in the header. Show separate review/automatic/owner counts, no fictitious `3/2`. Label the existing Runs filter and Overview statistic as automatic fixes used, not a cap on reviews. Load evidence once per decision, abort stale loads and offer an explicit retry. Use current portal tokens, amber only for decisions. Never expose raw reason codes or render provider HTML.
- [ ] **Scope recovery:** In the same pending area, identify offending paths or unavailable comparison, who must correct it and the available action. Send `recheck_scope` with the current hold ID for published work. `expect(approvalButton.query()).toBeNull()` until fresh, complete evidence validates.
- [ ] **Green:** Repeat Red and `npm run check`. **Commit:** `feat(web): let the owner review evidence and authorize one more cycle`.

### Task 14: Prove the whole handoff and update operating guidance

**Files:** Verify `R/{module,engine/engine}.test.ts`, `I/pass-sections.test.ts` and `W/RunDetailPage.test.ts`. Update `GLOSSARY.md`, `CONTRIBUTING.md`, `docs/{operations,live-proofs,adr/README,architecture/README,architecture/runtime-capability-matrix,architecture/data-model}.md` and `docs/architecture/diagrams/{e1-data-model,m1-run-states,s5-github-managed-run,s6-factory-managed-run,s8-byoc-run,s10-needs-you,s14-run-takeover}.md`.

**Interfaces:** Drive existing `RunRoutesPort`, `RunEngine.runNext`, fake provider ports, SDK supervisor and lease fixtures through the production modules. No new production interface.

- [ ] **Verify the assembled flow:** `npm test -- runs/module.test.ts engine.test.ts -t 'owner controls the next fix'` must run the Task 9 scenarios, not skip them. Then `npm test -- run-prompts.test.ts src/server/slices/runs src/server/slices/loadouts/run-store.test.ts` and `npm exec -- vitest run --config vitest.ui.config.ts src/web/slices/runs status-families.test.ts` must pass. Verify exact handoff counts, not just final state.
- [ ] **Document:** Describe actual holds/recovery and costs, distinguish a piece decision from final merge, update diagrams and the proposed record's index entry. Keep ADR 0036 proposed unless the owner accepts it. Record measured synthetic size deltas, not prompt bodies. Browser mockups are not production assets.
- [ ] **Release checks:** `npm run prompts:check` reports `0 stale`; `npm run check`, `npm run build` and `git diff --check` exit 0. Run both coverage suites (`npm run coverage`): require 95% each for lines, functions, statements and branches on each side. The starting tree has an unrelated `IssuesPage.svelte` 515-line assertion requiring fewer than 500. Report it separately if still present; run both Vitest coverage commands independently with `--coverage.reportOnFailure` rather than hiding failures or weakening the rule.
- [ ] **Commit:** `docs(runs): explain phase handoffs and owner-controlled fixes`. Report tests and any failed prerequisites. No live Copilot comparisons, external repository writes or merge without separate owner authorization.
