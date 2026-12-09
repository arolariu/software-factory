# Legacy v1 Approved-Run Continuation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Allow already-approved legacy v1 GitHub-managed runs to continue cleanly through implementation, review, fix, conflict resolution, and merge, auto-resume runs currently held in `PLAN_INCOMPATIBLE` on startup, and add portal labels for `PLAN_INCOMPATIBLE`.

**Architecture:** Add a strict `legacyPlanV1Schema` and `isAdaptableApprovedPlan` helper in `src/server/instructions/plan-v2.ts`, allow v2-only piece/plan fields (`targetPaths`, `verification`, `goal`, `nonGoals`, `constraints`) to be omitted on piece execution prompts in `src/server/runs/github-managed/instructions.ts`, adapt approved legacy v1 plans in memory in `pieces.ts` (using `classifyFrontendWorkItem` for `visualEvidenceRequired`), auto-resume adaptable `PLAN_INCOMPATIBLE` runs during `engine.recoverInterrupted()`, and map `PLAN_INCOMPATIBLE` in `families.ts` and `labels.ts`.

**Tech Stack:** Node 24.22.3, TypeScript 6, TypeBox 1.4.7, Vitest 5.1.1, Svelte 5.

**Spec:** [docs/superpowers/specs/2026-12-08-legacy-v1-run-continuation-design.md](../specs/2026-12-08-legacy-v1-run-continuation-design.md)

## Global Constraints

- Pin Node `24.22.3` (`C:\Users\aolariu\AppData\Local\nvm\v24.22.3`) for `npm run check`, `npm test`, `npm run coverage`, and `npm run build`.
- Keep `validatePlanDocuments` strictly v2 for all new plans and replans (zero relaxation on new planning).
- Zero SQLite migrations and zero mutations to stored `run_plan_revisions.plan_json` rows.
- Never fabricate placeholder strings (`targetPaths: ['.']`, `nonGoals: ['None']`, etc.); omit absent v2-only fields cleanly.
- All plan fields remain fenced inside `<untrusted-data>` (ADR 0023); no feature flags (ADR 0011).
- Maintain `>= 95%` lines/statements/branches/functions coverage across both server and UI suites, clean `npm run check`, and `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>` commit trailers.

## Review Focus

1. **Truly corrupt approved plans must still hold:** A stored plan missing `summary`, having 0 pieces, extra keys, or invalid piece IDs must fail both `planDocumentV2Schema` and `legacyPlanV1Schema`, hold with `PLAN_INCOMPATIBLE`, and NOT auto-resume on startup — tested in Tasks 1 and 2.
2. **Legacy v1 plan with missing target piece:** If a stored valid v1 plan does not contain `piece.pieceId`, `pieceInstructionContext` returns `null` and holds cleanly instead of throwing — tested in Task 2.
3. **Frontend vs backend visual evidence inference on legacy v1 pieces:** A legacy v1 piece with UI/UX title/scope gets `visualEvidenceRequired: true` (full screenshot checklist when global toggle is on), while a backend piece gets `false` (short conditional guardrail) — tested in Task 2.
4. **Auto-resume skips unadaptable or already-stopped runs:** `engine.recoverInterrupted()` resumes ONLY `needs_attention` + `PLAN_INCOMPATIBLE` runs whose approved plan passes `isAdaptableApprovedPlan`, leaving corrupt `PLAN_INCOMPATIBLE` runs held — tested in Task 2.
5. **UI displays friendly status without raw fallback:** `PLAN_INCOMPATIBLE` renders as `'Incompatible plan schema'` (`family: 'action'`) rather than `'Needs you · reason not recognized'` — tested in Task 3.

## File Structure

- Modify `src/server/instructions/plan-v2.ts` + `plan-v2.test.ts` — Add strict `legacyPlanV1Schema`, `LegacyPlanV1`, and `isAdaptableApprovedPlan`.
- Modify `src/server/runs/github-managed/instructions.ts` + `instructions.test.ts` — Make `targetPaths`/`verification`/`goal`/`nonGoals`/`constraints` optional on piece execution specs and render cleanly when omitted.
- Modify `src/server/runs/github-managed/pieces.ts` + `pieces.test.ts` — Adapt approved legacy v1 plans in `pieceInstructionContext` using `classifyFrontendWorkItem`; keep holding corrupt plans with `PLAN_INCOMPATIBLE`.
- Modify `src/server/persistence/run-store.ts` + `run-store.test.ts` — Add `incompatiblePlanRuns(): RunRecord[]`.
- Modify `src/server/runs/engine.ts` + `engine.test.ts` — Auto-resume adaptable `PLAN_INCOMPATIBLE` runs in `recoverInterrupted()`.
- Modify `src/web/status/families.ts` + `families.test.ts` and `src/web/runs/labels.ts` + `labels.test.ts` — Register `PLAN_INCOMPATIBLE` status & reason copy.

---

### Task 1: Legacy v1 Approved-Plan Schema & Optional v2 Piece Fields in Adapter

**Files:**
- Modify: `src/server/instructions/plan-v2.ts`
- Modify: `src/server/instructions/plan-v2.test.ts`
- Modify: `src/server/runs/github-managed/instructions.ts`
- Modify: `src/server/runs/github-managed/instructions.test.ts`

**Interfaces:**
- Produces:
  - `src/server/instructions/plan-v2.ts`: `legacyPlanV1Schema`, `type LegacyPlanV1`, `isAdaptableApprovedPlan(plan: unknown): boolean`
  - `src/server/runs/github-managed/instructions.ts`: `planPieceSpecSchema` (`targetPaths?`, `verification?`), `planContextSpecSchema` (`goal?`, `nonGoals?`, `constraints?`, `summary` required)

- [ ] **Step 1: Write failing tests in `plan-v2.test.ts` and `github-managed/instructions.test.ts`**
  - In `plan-v2.test.ts`: assert `isAdaptableApprovedPlan` returns `true` for `planV2Example(42)` and a valid legacy v1 plan `{ summary, pieces: [{ id, title, scope, acceptanceChecks, dependsOn }] }`, and `false` for corrupt objects (extra keys, blank summary, 0 pieces, invalid piece ID).
  - In `github-managed/instructions.test.ts`: assert `implement_piece`, `review_piece`, and `fix_piece` render cleanly when `targetPaths`/`verification`/`goal`/`nonGoals`/`constraints` are omitted — omitting `<untrusted-data source="plan-context">`, keeping `<untrusted-data source="plan-summary">`, and omitting `"listed in the piece \`verification\` field"`.
- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx vitest run src/server/instructions/plan-v2.test.ts src/server/runs/github-managed/instructions.test.ts`
  - Expected: FAIL.
- [ ] **Step 3: Implement `legacyPlanV1Schema` / `isAdaptableApprovedPlan` and optional fields in `github-managed/instructions.ts`**
- [ ] **Step 4: Run tests to verify pass and commit atomically**
  - Run: `npx vitest run src/server/instructions/plan-v2.test.ts src/server/runs/github-managed/instructions.test.ts`
  - Commit: `feat(instructions): add strict legacy v1 approved-plan schema and optional v2 piece prompt fields`

---

### Task 2: In-Memory v1 Adaptation in `pieces.ts` & Startup Auto-Resume in `engine.ts`

**Files:**
- Modify: `src/server/runs/github-managed/pieces.ts` + `pieces.test.ts`
- Modify: `src/server/persistence/run-store.ts` + `run-store.test.ts`
- Modify: `src/server/runs/engine.ts` + `engine.test.ts`

**Interfaces:**
- Consumes: `legacyPlanV1Schema`, `planDocumentV2Schema`, `isAdaptableApprovedPlan` from `../../instructions/plan-v2.js`; `classifyFrontendWorkItem` from `../../identity/visual-evidence-policy.js`
- Produces:
  - `RunStore.incompatiblePlanRuns(): RunRecord[]`
  - `pieces.ts`: adapts valid legacy v1 approved plans seamlessly; holds only truly corrupt/missing plans with `PLAN_INCOMPATIBLE`
  - `engine.ts`: `recoverInterrupted()` auto-resumes adaptable `PLAN_INCOMPATIBLE` runs to `'working'` and schedules immediately

- [ ] **Step 1: Write/update failing tests in `pieces.test.ts`, `run-store.test.ts`, and `engine.test.ts`**
  - `pieces.test.ts`: legacy v1 approved plan advances cleanly across `implement_piece`, `review_piece` (produces v2 review prompt), `fix_piece`, and `apiFix`, inferring `visualEvidenceRequired` via `classifyFrontendWorkItem` (UI vs backend piece); truly corrupt approved plan or missing piece still holds with `PLAN_INCOMPATIBLE`.
  - `run-store.test.ts`: `incompatiblePlanRuns()` returns only active `needs_attention` runs with `attentionCode: 'PLAN_INCOMPATIBLE'`.
  - `engine.test.ts`: `recoverInterrupted()` transitions adaptable `PLAN_INCOMPATIBLE` runs back to `'working'`, records `'Resumed legacy plan run'`, and schedules `now()`, while leaving corrupt `PLAN_INCOMPATIBLE` runs held.
- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx vitest run src/server/runs/github-managed/pieces.test.ts src/server/persistence/run-store.test.ts src/server/runs/engine.test.ts`
  - Expected: FAIL.
- [ ] **Step 3: Implement `pieces.ts`, `run-store.ts`, and `engine.ts`**
- [ ] **Step 4: Run tests to verify pass and commit atomically**
  - Run: `npx vitest run src/server/runs/github-managed/pieces.test.ts src/server/persistence/run-store.test.ts src/server/runs/engine.test.ts`
  - Commit: `feat(runs): continue legacy v1 approved runs and auto-resume PLAN_INCOMPATIBLE on startup`

---

### Task 3: Portal UI Labels for `PLAN_INCOMPATIBLE`, Full Verification, Push & Relaunch

**Files:**
- Modify: `src/web/status/families.ts` + `families.test.ts`
- Modify: `src/web/runs/labels.ts` + `labels.test.ts`

**Interfaces:**
- Produces: `PLAN_INCOMPATIBLE` mapping in `reasonStatus` (`family: 'action'`, label `'Incompatible plan schema'`) and `reasonText` (`'This run was approved with an incompatible legacy plan schema. Stop this run and start a new run to replan.'`)

- [ ] **Step 1: Add failing UI tests in `families.test.ts` and `labels.test.ts`**
- [ ] **Step 2: Run UI tests to verify failure**
  - Run: `npx vitest run --config vitest.ui.config.ts src/web/status/families.test.ts src/web/runs/labels.test.ts`
- [ ] **Step 3: Add `PLAN_INCOMPATIBLE` entries in `families.ts` and `labels.ts`**
- [ ] **Step 4: Run full `npm run check` and `npm run coverage` on pinned Node `v24.22.3`, commit, push to PR #104, rebuild, and relaunch live server on port 3000**
  - Commit: `feat(web): label PLAN_INCOMPATIBLE status and reason in run views`
