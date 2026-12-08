# Legacy v1 Approved-Run Continuation

**Date:** 2026-12-08
**Size:** Small change (amendment to Track 1)
**Status:** Approved

---

## Intent & Why

After deploying Track 1's clean-break v2 plan schema (`docs/superpowers/specs/2026-12-07-github-managed-instruction-schemas-design.md`), several active GitHub-managed runs approved before the upgrade (#96 at 4/5 pieces done, #87 at 2/4, plus #91, #84, #98, #88, and #86 once retried) hit `PLAN_INCOMPATIBLE` (`Needs you · reason not recognized`). Stopping and replanning runs that are 50%–80%+ complete wastes finished work and Copilot credits.

We want already-approved legacy v1 runs to finish cleanly through implementation, review, fix, conflict resolution, and merge — while keeping **all new planning** strictly v2.

## Goals, Non-Goals, and Anti-Goals

- **Goals:**
  - Validate and adapt already-approved legacy v1 plans (`{ summary, pieces: [{ id, title, scope, acceptanceChecks, dependsOn }] }`) in memory when building piece instructions (`implement_piece`, `review_piece`, `fix_piece`).
  - Auto-resume runs already held in `needs_attention` (`PLAN_INCOMPATIBLE`) on server startup (`engine.recoverInterrupted()`) whenever their approved plan is valid v2 or adaptable v1.
  - Keep holding truly corrupt/unreadable approved plans with `PLAN_INCOMPATIBLE`, and register `PLAN_INCOMPATIBLE` in the portal UI (`families.ts` and `labels.ts`) so it never renders as `"reason not recognized"`.
- **Non-Goals:**
  - Relaxing `validatePlanDocuments` for new plans or replans (all newly authored `plan.md` + `adr.md` files stay strictly v2).
  - Adding SQLite schema migrations or mutating historical `run_plan_revisions.plan_json` rows.
  - Supporting legacy v1 review verdict parsing (remaining pieces receive v2 `review_piece` prompts and produce v2 verdicts; all active runs currently have zero open v1 review rounds).
- **Anti-Goals:**
  - Fabricating fake placeholder strings (`targetPaths: ['.']`, `nonGoals: ['None']`, `verification: ['Run checks']`) that mislead Copilot.
  - Blindly casting unvalidated `plan_json` rows without schema verification.

## Constraints

- Preserve ADR 0011 (no feature flags), ADR 0012 (approved plans stay immutable on the PR; clean approve with `findings: []`), and ADR 0023 (all plan fields remain fenced inside `<untrusted-data>`).
- Zero DB migrations; maintain `>= 95%` coverage and clean `npm run check`.

## Approaches Considered

| Approach | Summary | Trade-offs | Verdict |
|---|---|---|---|
| **1. Runtime v1 Approved-Plan Adapter + UI Label + Startup Auto-Resume** | Strictly validate legacy v1 plans with `legacyPlanV1Schema`, allow v2-only fields to be omitted on piece execution prompts, auto-resume held `PLAN_INCOMPATIBLE` runs in `recoverInterrupted()`, and label `PLAN_INCOMPATIBLE` in UI. | Zero credits spent, zero DB migration, no fake placeholder fields, new plans stay strictly v2. Adds one small compatibility schema strictly for already-approved revisions. | **Selected** |
| **2. SQLite Backfill Migration to Synthetic v2** | Rewrite stored v1 `plan_json` rows in SQLite with placeholder `goal`/`nonGoals`/`targetPaths`/`verification`. | Keeps `pieces.ts` v2-only, but mutates approved historical rows with fabricated placeholders and requires a migration for a temporary transition. | Rejected |
| **3. Automated `@copilot` Plan-Upgrade Pass** | Ask Copilot via `@copilot` comment to rewrite `plan.md` on the PR into v2 before resuming pieces. | Produces real v2 metadata, but costs credits/time, mutates `plan.md` after approval (ADR 0012), and risks breaking an 80%-complete run. | Rejected |

## Design

1. **Legacy v1 plan schema (`src/server/instructions/plan-v2.ts`):**
   - Export strict `legacyPlanV1Schema` matching `{ summary: nonBlankString(4_000), pieces: Type.Array(strictObject({ id: pieceIdSchema, title: nonBlankString(120), scope: nonBlankString(2_000), acceptanceChecks: Type.Array(nonBlankString(300), { minItems: 1, maxItems: 8 }), dependsOn: Type.Array(pieceIdSchema) }), { minItems: 1, maxItems: 6 }) }`.
   - Export `isAdaptableApprovedPlan(plan: unknown): boolean` returning `Value.Check(planDocumentV2Schema, plan) || Value.Check(legacyPlanV1Schema, plan)`.

2. **Optional v2-only context fields on piece execution specs (`src/server/runs/github-managed/instructions.ts`):**
   - Make `targetPaths` and `verification` optional on `planPieceSpecSchema`, and make `goal`, `nonGoals`, and `constraints` optional on `planContextSpecSchema` (keeping `summary` required).
   - When rendering `pieceAndPlanEntries`:
     - Include `targetPaths` and `verification` in `<untrusted-data source="plan-piece">` only when present.
     - Emit `<untrusted-data source="plan-context">` only when at least one of `goal`/`nonGoals`/`constraints` is present; always emit `<untrusted-data source="plan-summary">`.
   - In `implement_piece` / `fix_piece` rules and verification bullets, reference `targetPaths` and `verification` only when present (falling back to `"Stay strictly within this piece scope and acceptanceChecks..."` and `"Run the repository typecheck, lint, and test checks."`).

3. **In-memory v1 adaptation (`src/server/runs/github-managed/pieces.ts`):**
   - In `pieceInstructionContext(ctx, piece)`:
     - If `Value.Check(planDocumentV2Schema, approvedPlan)`, return the full v2 context unchanged.
     - Else if `Value.Check(legacyPlanV1Schema, approvedPlan)`, find the piece and return adapted context with real v1 fields (`id`, `title`, `scope`, `acceptanceChecks`, `dependsOn`, `summary`), omitting `targetPaths`/`verification`/`goal`/`nonGoals`/`constraints`, and deriving `visualEvidenceRequired` via `classifyFrontendWorkItem({ labels: [], title: approvedPiece.title, body: approvedPiece.scope }).isFrontendRelated`.
     - Otherwise return `null` and hold with `PLAN_INCOMPATIBLE`.

4. **Startup auto-resume (`src/server/persistence/run-store.ts` & `src/server/runs/engine.ts`):**
   - Add `incompatiblePlanRuns(): RunRecord[]` to `RunStore` (selects `state = 'needs_attention' AND attention_code = 'PLAN_INCOMPATIBLE'`).
   - In `engine.recoverInterrupted()`, after `effects.recoverInterrupted()`, inspect each `PLAN_INCOMPATIBLE` run: if its approved revision exists and passes `isAdaptableApprovedPlan(plan)`, atomically transition `['needs_attention'] -> 'working'` (`attentionCode: null, attentionNote: null`), add activity note `'Resumed legacy plan run'`, and schedule `store.schedule(run.id, now())`.

5. **Portal status & reason label (`src/web/status/families.ts` & `src/web/runs/labels.ts`):**
   - Map `PLAN_INCOMPATIBLE` in `families.ts` (`family: 'action'`, label `'Incompatible plan schema'`) and `labels.ts` (`'This run was approved with an incompatible legacy plan schema. Stop this run and start a new run to replan.'`).

## What's Left to the Builder

- Exact helper names and unit/UI test additions across `plan-v2.test.ts`, `github-managed/instructions.test.ts`, `pieces.test.ts`, `engine.test.ts`, `families.test.ts`, and `labels.test.ts` maintaining `>= 95%` coverage and clean `npm run check`.
