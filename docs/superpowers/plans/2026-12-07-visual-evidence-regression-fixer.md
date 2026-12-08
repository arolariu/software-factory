# Automatic Visual-Evidence Regression Fixer — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Register clear `"Visual evidence needed"` status/pending-item UI for `VISUAL_EVIDENCE_INVALID`, run 1 automatic bounded `@copilot` remediation pass on open GitHub-managed PRs in `recoverVisual()`, and offer both **Recheck** and **Retry with Copilot** when parked.

**Architecture:** Reuse `run_effects` (adding a `countByPrefix` read helper), `run_sessions` (`role: 'implementer'`, `pieceId: null`, `pendingTurnId: 'mention:visual-evidence:<pr>:<attempt>'`), `mention()`, and `progressOf()` with zero DB migration. Wire `retry_visual_evidence` through `schemas.ts`, `states.ts`, `commands.ts`, `reads.ts`, `control-room.ts`, `RunDetailPage.svelte`, and `RunView.svelte`.

**Tech Stack:** TypeScript, Node 24, Fastify 5, better-sqlite3, TypeBox, Svelte 5, Vitest (Node + Playwright browser mode).

**Spec:** `docs/superpowers/specs/2026-12-07-visual-evidence-regression-fixer-design.md`

## Global Constraints

- Zero DB migrations; reuse `run_effects` and `run_sessions`.
- All external comments go through `mention()` / effect ledger (`kind: 'post_comment'`).
- `npm run check` (`tsc --noEmit`, `tsc -p tsconfig.test.json`, `svelte-check`) exits 0 with 0 errors and 0 warnings.
- Coverage remains `>= 99%` across statements, branches, functions, and lines on both server and UI.

## Review Focus

- **Already-merged PR held on `VISUAL_EVIDENCE_INVALID`:** must NOT post an `@copilot` mention; delegates to `githubWatch` and keeps clear status + `Recheck`.
- **Restart / uncertain effect after automatic mention:** must never post a second automatic `@copilot` comment for the same PR once `mention:visual-evidence:<pr>:1` exists in `run_effects`.
- **Active Copilot session already running on the PR:** `mention()` waits without posting mid-session; `retryVisualEvidence` is disabled (`SESSION_ACTIVE`) and `cadence` polls at `pollMs.active`.
- **Owner clicks `Retry with Copilot` twice with same `requestId` vs new `requestId`:** same `requestId` replays idempotently; second click while session is active throws `PIECE_BUSY`; retry after session ends increments attempt number (`:2`, `:3`) so effect subjects never collide.
- **Non-`github_managed` (`factory_managed`) run held on `VISUAL_EVIDENCE_INVALID`:** keeps existing passive validation + clear UI label + `Recheck`, never offering `retryVisualEvidence`.

---

### Task 1: Add effect-prefix counter, schema, state actions, and `retry_visual_evidence` command

**Files:**
- Modify: `src/server/persistence/run-effects.ts`
- Modify: `src/shared/api/schemas.ts`
- Modify: `src/server/runs/states.ts`
- Modify: `src/server/runs/commands.ts`
- Modify: `src/server/runs/reads.ts`
- Modify: `src/server/runs/control-room.ts`
- Test: `src/server/persistence/run-effects.test.ts`, `src/shared/api/schemas.test.ts`, `src/server/runs/states.test.ts`, `src/server/runs/commands.test.ts`, `src/server/runs/control-room.test.ts`, `src/server/runs/reads.test.ts`

**Interfaces:**
- Produces:
  - `RunEffects.countByPrefix(runId: string, kind: EffectKind, prefix: string): number`
  - `schemas.runDetail.actions.retryVisualEvidence?: Availability` and `schemas.runAction` accepting `'retry_visual_evidence'`
  - `runActions({ ..., visualFixActive?: boolean })` returning `retryVisualEvidence`
  - `commands.act(requester, runId, { requestId, action: 'retry_visual_evidence' })` reserving `mention:visual-evidence:<pullNumber>:<nextAttempt>` on `run_sessions` (`role: 'implementer', pieceId: null`)
  - `runPendingItems` emitting `id: 'visual-evidence'` (`type: 'recheck'`, `label: 'Visual evidence needed'`, `externalUrl: null`) for `VISUAL_EVIDENCE_INVALID`

- [ ] **Step 1: Write failing tests** across `run-effects.test.ts`, `schemas.test.ts`, `states.test.ts`, `commands.test.ts`, `control-room.test.ts`, and `reads.test.ts` covering prefix counting, `retryVisualEvidence` availability (including `SESSION_ACTIVE`, `NOT_NEEDED`, `NO_PULL_REQUEST`, `PULL_CLOSED`, `factory_managed`), idempotent `retry_visual_evidence` command reserving sequential subjects, and `visual-evidence` pending item emission.
- [ ] **Step 2: Run tests to verify RED**
  Run: `npx vitest run src/server/persistence/run-effects.test.ts src/shared/api/schemas.test.ts src/server/runs/states.test.ts src/server/runs/commands.test.ts src/server/runs/control-room.test.ts src/server/runs/reads.test.ts`
- [ ] **Step 3: Implement** `countByPrefix`, schema additions, `runActions`, `retryVisualEvidence` in `commands.ts` (releasing failed visual-evidence effects and reserving `mention:visual-evidence:<pr>:<N+1>`), wiring `visualFixActive` in `reads.ts` and `commands.ts`, and the `VISUAL_EVIDENCE_INVALID` pending item in `control-room.ts`.
- [ ] **Step 4: Run tests to verify GREEN**

---

### Task 2: Add visual-evidence remediation prompt and bounded `@copilot` fixer in `recoverVisual`

**Files:**
- Modify: `src/server/runs/instructions.ts`
- Modify: `src/server/runs/engine.ts`
- Modify: `docs/plans/issue-77/adr.md`
- Test: `src/server/runs/instructions.test.ts`, `src/server/runs/engine.test.ts`

**Interfaces:**
- Consumes: `RunEffects.countByPrefix`, `mention`, `retire`, `progressOf`, `visualEvidenceProblem`, `holdVisualEvidence`
- Produces: `visualEvidenceFixInstructions(input: { pullNumber: number; problem: string }): string` and bounded automatic + manual `@copilot` remediation inside `recoverVisual` in `engine.ts` (plus `pollMs.active` cadence while a visual-evidence session is active).

- [ ] **Step 1: Write failing tests** in `instructions.test.ts` and `engine.test.ts` covering:
  1. `visualEvidenceFixInstructions` starts with `@copilot`, names the PR, includes `## Before and after`, `BEFORE_SCREENSHOT_URL`/real attachment guidance, and instructs not to make unrelated code changes.
  2. Automatic 1-shot `@copilot` pass on an open GitHub-managed PR held in `VISUAL_EVIDENCE_INVALID`: posts `mention:visual-evidence:<pr>:1`, polls at active cadence while running, and on completion with valid screenshots retires the session and transitions to `working` (`Visual evidence added and verified`).
  3. Automatic pass when Copilot ends without valid screenshots, fails, or enters `waiting_for_user`: retires the session, stays in `needs_attention` (`VISUAL_EVIDENCE_INVALID`) with clear note, and does NOT auto-post a second `@copilot` mention on subsequent ticks.
  4. Manual `retry_visual_evidence` reserved session triggers `mention:visual-evidence:<pr>:2` on the next tick and completes when screenshots are added.
  5. Already-merged PR and `factory_managed` run do NOT post `@copilot` comments.
- [ ] **Step 2: Run tests to verify RED**
  Run: `npx vitest run src/server/runs/instructions.test.ts src/server/runs/engine.test.ts`
- [ ] **Step 3: Implement** `visualEvidenceFixInstructions`, `recoverVisual` remediation + `cadence` active polling for active visual-evidence sessions in `engine.ts`, and amend `docs/plans/issue-77/adr.md`.
- [ ] **Step 4: Run tests to verify GREEN**

---

### Task 3: Register `VISUAL_EVIDENCE_INVALID` UI status and add `Retry with Copilot` button

**Files:**
- Modify: `src/web/status/families.ts`
- Modify: `src/web/runs/labels.ts`
- Modify: `src/web/runs/RunDetailPage.svelte`
- Modify: `src/web/runs/RunView.svelte`
- Test: `src/web/status/families.test.ts`, `src/web/runs/labels.test.ts`, `src/web/runs/RunDetailPage.test.ts`, `src/web/runs/RunView.test.ts`

**Interfaces:**
- Consumes: `detail.actions.retryVisualEvidence`, `action: 'retry_visual_evidence'`, `attentionCode: 'VISUAL_EVIDENCE_INVALID'`

- [ ] **Step 1: Write failing UI tests** verifying:
  - `reasonStatus('VISUAL_EVIDENCE_INVALID', [])` returns `{ family: 'action', label: 'Visual evidence needed' }` (never `reason not recognized`).
  - `reasonText('VISUAL_EVIDENCE_INVALID')` returns clear copy.
  - `RunDetailPage` and `RunView` show `Visual evidence needed`, offer both **Recheck** and **Retry with Copilot** when `retryVisualEvidence.available` is true, and clicking **Retry with Copilot** posts `{ requestId, action: 'retry_visual_evidence' }`.
- [ ] **Step 2: Run UI tests to verify RED**
  Run: `npx vitest run --config vitest.ui.config.ts src/web/status/families.test.ts src/web/runs/labels.test.ts src/web/runs/RunDetailPage.test.ts src/web/runs/RunView.test.ts`
- [ ] **Step 3: Implement** the status entries in `families.ts` and `labels.ts`, and wire `Retry with Copilot` in `RunDetailPage.svelte` and `RunView.svelte`.
- [ ] **Step 4: Run UI tests to verify GREEN**

---

### Task 4: Final code review, full verification (>= 99% coverage), commit & push to `main`, rebuild & relaunch dev server

- [ ] **Step 1:** Run a fresh `code-review` subagent over the full diff against the spec & Review Focus; fix any Critical/Important findings via TDD.
- [ ] **Step 2:** Run `npm run check && npm run coverage` and confirm 0 errors/warnings and `>= 99%` on all 4 metrics for both server and UI.
- [ ] **Step 3:** Commit atomically on `main` and push to `origin/main`.
- [ ] **Step 4:** Run `npm run build`, stop the previous live server, relaunch `node dist/server/main.js` detached, and verify `/healthz` and `/api/build`.
