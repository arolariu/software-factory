# Non-Blocking Frontend Visual Evidence on Work-Item Create & Draft — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove hard `VISUAL_EVIDENCE_INVALID` rejections from work-item creation and AI drafting while auto-appending a valid `## Before and after` bonus template to frontend issues on publish when the section is absent, keeping PR-level screenshot enforcement unchanged.

**Architecture:** Add one pure helper `appendVisualEvidenceBonus` in `src/server/identity/visual-evidence-policy.ts` so classification, section detection, and default bonus copy stay in one place. Remove draft/create rejection gates from `work-item-draft.ts` and `portal.ts`, invoke `appendVisualEvidenceBonus` before `neutralizeGitHubText` in `createIssue`, clean up now-dead create/draft error mapping in `IssuesPage.svelte`, and amend `docs/plans/issue-77/adr.md`.

**Tech Stack:** TypeScript, Node 24, Fastify 5, Svelte 5, Vitest (Node + Playwright browser mode).

**Spec:** `docs/superpowers/specs/2026-12-06-non-blocking-visual-evidence-draft-design.md`

## Global Constraints

- `npm run check` (`tsc --noEmit`, `tsc -p tsconfig.test.json`, `svelte-check`) must exit 0 with 0 errors and 0 warnings.
- Coverage must remain `>= 99%` across statements, branches, functions, and lines on both server (`vitest run --coverage`) and UI (`vitest run --config vitest.ui.config.ts --coverage`).
- PR readiness/merge screenshot validation (`pull-checks.ts`, `engine.ts`, `pull.ts`, `conflicts.ts`, `reviewing.ts`) must remain unchanged.
- Appended bonus text must pass `validateVisualEvidence(..., 'draft')` and `neutralizeGitHubText` (ADR 0023), and must never push the body over `65_536` characters.

## Review Focus

- **Empty/omitted body on a frontend issue (`input.body === undefined` or `''`):** must publish the bonus section cleanly without leading blank lines (`## Before and after\n...`).
- **Owner already wrote a custom/incomplete `## Before and after` section:** must publish verbatim without duplicating or overwriting the section, and without returning `422`.
- **Body near the `65_536`-character schema limit:** must skip auto-appending rather than exceeding `65_536` characters or failing creation.
- **Non-frontend issue with omitted or custom body:** must remain untouched (no `## Before and after` added; `undefined` body stays `undefined`).
- **AI draft omits `## Before and after` for a frontend prompt:** must succeed on the first valid JSON turn with no `VISUAL_EVIDENCE_INVALID` error or wasted correction turn.

---

### Task 1: Add `appendVisualEvidenceBonus` helper in `visual-evidence-policy.ts`

**Files:**
- Modify: `src/server/identity/visual-evidence-policy.ts`
- Test: `src/server/identity/visual-evidence-policy.test.ts`

**Interfaces:**
- Consumes: `classifyFrontendWorkItem`, `parseVisualEvidenceSection`, `validateVisualEvidence` (all in `visual-evidence-policy.ts`)
- Produces: `export const defaultVisualEvidenceBonusSection: string` and `export function appendVisualEvidenceBonus(input: { title?: string; body?: string; labels?: readonly string[] }, maxBodyLength?: number): string | undefined`

- [ ] **Step 1: Write failing tests in `src/server/identity/visual-evidence-policy.test.ts`**

Add tests asserting:
1. `validateVisualEvidence(defaultVisualEvidenceBonusSection, 'draft').valid === true`.
2. Frontend item with `body: undefined` or `''` returns `defaultVisualEvidenceBonusSection` (no leading blank lines).
3. Frontend item with existing body (`'## Summary\nAdd toggle.'`) returns `${body}\n\n${defaultVisualEvidenceBonusSection}`.
4. Frontend item that already contains `## Before and after` (even incomplete, e.g. `'## Before and after\nTBD'`) returns the original body unchanged.
5. Non-frontend item returns `input.body` unchanged (including `undefined`).
6. Frontend item whose body plus bonus would exceed `maxBodyLength` (default `65_536`) returns `input.body` unchanged instead of overflowing.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/server/identity/visual-evidence-policy.test.ts`
Expected: FAIL (`appendVisualEvidenceBonus` is not exported).

- [ ] **Step 3: Implement `defaultVisualEvidenceBonusSection` and `appendVisualEvidenceBonus` in `src/server/identity/visual-evidence-policy.ts`**

Define `defaultVisualEvidenceBonusSection` containing `## Before and after` with `![Before: current UI state before the change](BEFORE_SCREENSHOT_URL)` + capture instruction and `![After: updated UI state after the change](AFTER_SCREENSHOT_URL)` + capture instruction. In `appendVisualEvidenceBonus(input, maxBodyLength = 65_536)`: return `input.body` if `!classifyFrontendWorkItem(input).isFrontendRelated` or `parseVisualEvidenceSection(input.body ?? '').sectionFound`; build `trimmed ? `${trimmed}\n\n${defaultVisualEvidenceBonusSection}` : defaultVisualEvidenceBonusSection`; return `next.length <= maxBodyLength ? next : input.body`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/server/identity/visual-evidence-policy.test.ts`
Expected: PASS.

---

### Task 2: Make AI drafting & work-item creation non-blocking and auto-append bonus on publish

**Files:**
- Modify: `src/server/identity/work-item-draft.ts`
- Modify: `src/server/identity/portal.ts`
- Modify: `docs/plans/issue-77/adr.md`
- Test: `src/server/identity/work-item-draft.test.ts`
- Test: `src/server/identity/portal.test.ts`

**Interfaces:**
- Consumes: `appendVisualEvidenceBonus` from `./visual-evidence-policy.js`
- Produces: `createIssue` auto-appends bonus on frontend work items lacking `## Before and after`; `parseDraftResponse`, `draftWorkItemWithClient`, and `createWorkItemDrafter` never fail with `VISUAL_EVIDENCE_INVALID`.

- [ ] **Step 1: Update/add failing tests in `work-item-draft.test.ts` and `portal.test.ts`**

1. In `work-item-draft.test.ts`:
   - `parseDraftResponse` accepts a valid frontend JSON draft without `## Before and after` (`ok: true`) instead of returning `VISUAL_EVIDENCE_INVALID`.
   - `draftWorkItemWithClient` and `createWorkItemDrafter` succeed on the first turn when the model omits `## Before and after` for a frontend prompt, while `buildDraftPrompt` still mentions `## Before and after` as an optional bonus with `BEFORE_SCREENSHOT_URL` / `AFTER_SCREENSHOT_URL`.
2. In `portal.test.ts`:
   - `POST /api/connections/:id/issues` succeeds (`201`) for a frontend work item with no `## Before and after` section (both with body text and with omitted/empty body) and sends the appended `## Before and after` bonus section to GitHub.
   - `POST /api/connections/:id/issues` succeeds (`201`) without duplicating or mutating when the owner already wrote a custom/incomplete `## Before and after` section.
   - `POST /api/connections/:id/issues` leaves non-frontend issues untouched.
   - `POST /api/connections/:id/issues` skips auto-appending when the body is near `65_536` characters and still succeeds (`201`).

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/identity/work-item-draft.test.ts src/server/identity/portal.test.ts`
Expected: FAIL on the updated expectations (`422 VISUAL_EVIDENCE_INVALID` still returned).

- [ ] **Step 3: Update `work-item-draft.ts`, `portal.ts`, and `docs/plans/issue-77/adr.md`**

- In `work-item-draft.ts`:
  - Soften the frontend guidance in `buildDraftPrompt` from `MUST include` to optional bonus guidance (still naming `## Before and after`, `BEFORE_SCREENSHOT_URL`, and `AFTER_SCREENSHOT_URL`).
  - Remove `VISUAL_EVIDENCE_INVALID` rejection from `parseDraftResponse`, `draftWorkItemWithClient`, and `createWorkItemDrafter` (and remove unused `visualEvidenceProblems`, `visualFailure`, `visualCorrectionPrompt`, and `requireVisualEvidence` parameter).
- In `portal.ts`:
  - Replace the `visualEvidenceProblems` rejection in `createIssue` with `const rawBody = appendVisualEvidenceBonus({ title: rawTitle, body: input.body, labels: input.labels ?? [] });` before `neutralizeGitHubText(rawBody)`.
- In `docs/plans/issue-77/adr.md`:
  - Add a `2026-12-06` amendment noting that draft/create validation is now non-blocking and frontend work items auto-append the `## Before and after` bonus template on publish when absent, while PR completion-mode validation remains required.

- [ ] **Step 4: Run server tests and typecheck**

Run: `npx tsc --noEmit && npx tsc -p tsconfig.test.json && npx vitest run src/server/identity/visual-evidence-policy.test.ts src/server/identity/work-item-draft.test.ts src/server/identity/portal.test.ts`
Expected: PASS, 0 errors.

---

### Task 3: Clean up dead create/draft `VISUAL_EVIDENCE_INVALID` error path in `IssuesPage.svelte`

**Files:**
- Modify: `src/web/work/IssuesPage.svelte`
- Test: `src/web/work/WorkPages.test.ts`

**Interfaces:**
- Consumes: `POST /api/connections/:id/issues` and `POST /api/connections/:id/issues/draft` (neither returns `VISUAL_EVIDENCE_INVALID` anymore)

- [ ] **Step 1: Update `WorkPages.test.ts`**

Remove/replace the test expecting `POST /issues` / `POST /issues/draft` to render `VISUAL_EVIDENCE_INVALID` field error copy, and confirm non-blocking draft/create error handling remains covered (`DRAFT_INVALID_RESPONSE`, generic create error, etc.).

- [ ] **Step 2: Remove dead `visualEvidenceMessage` helper and `VISUAL_EVIDENCE_INVALID` branches from `IssuesPage.svelte`**

Remove `visualEvidenceMessage` and the `code === 'VISUAL_EVIDENCE_INVALID'` ternaries in `enhanceWithAi` and `submitWorkItem` so no unreachable UI branches remain.

- [ ] **Step 3: Run full check, full server & UI coverage, production build, commit & push to `main`, and relaunch dev server**

Run:
1. `npm run check` → 0 errors, 0 warnings
2. `npm run coverage` → server `>= 99%` and UI `>= 99%` on all 4 metrics (statements, branches, functions, lines)
3. Atomic commits pushed directly to `origin/main`
4. `npm run build` → exit 0
5. Stop previous live server and relaunch `node dist/server/main.js` detached; verify `GET /healthz` and `GET /api/build`.
