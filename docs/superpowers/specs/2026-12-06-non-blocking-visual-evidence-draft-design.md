# Make Frontend Visual Evidence a Non-Blocking Bonus on Work-Item Create & Draft

**Date:** 2026-12-06
**Status:** Approved
**Amends:** `docs/plans/issue-77/adr.md`

## Intent & Why

PR `#80` (Issue `#77`) added hard `422 VISUAL_EVIDENCE_INVALID` rejections to both `POST /api/connections/:id/issues` and `POST /api/connections/:id/issues/draft` whenever a work item is classified as frontend-related and lacks a strict `## Before and after` placeholder block. In practice this obliges the owner to write screenshot placeholder syntax just to file a UI work item, and causes AI drafting to fail when the model omits or slightly varies the section.

Visual evidence should stay required from coding agents on frontend pull requests, while being treated as a non-blocking bonus on work-item creation and drafting.

## Goals

1. `POST /api/connections/:id/issues` never rejects a work item with `VISUAL_EVIDENCE_INVALID`.
2. When a published work item is classified as frontend-related (`classifyFrontendWorkItem`) and does not already contain a `## Before and after` section (`parseVisualEvidenceSection(body).sectionFound === false`), the server appends a default `## Before and after` bonus template (with `BEFORE_SCREENSHOT_URL` and `AFTER_SCREENSHOT_URL` placeholders and capture instructions that pass `validateVisualEvidence(..., 'draft')`) before neutralizing and publishing to GitHub.
3. `POST /api/connections/:id/issues/draft` still asks Copilot to include `## Before and after` as an optional bonus for frontend work items, and never rejects or throws `VISUAL_EVIDENCE_INVALID` when the draft omits or varies that section.
4. PR readiness, review, conflict-resolution, and merge checks (`pull-checks.ts`, `engine.ts`, `pull.ts`, `conflicts.ts`, `reviewing.ts`) stay unchanged—coding agents remain gated on real before/after screenshots for frontend PRs.

## Non-Goals & Anti-Goals

- Do not weaken PR completion-mode screenshot enforcement for agents.
- Do not overwrite or duplicate an existing `## Before and after` section the owner already included, even if it does not satisfy strict placeholder syntax.
- Do not fail issue creation if appending the bonus section would exceed GitHub's `65,536`-character issue body limit (`schemas.ts`); skip appending instead.
- Do not leak tokens, raw payloads, or un-neutralized text; the final body (including any appended bonus section) still passes through `neutralizeGitHubText` (ADR 0023).

## Constraints

- `npm run check` (`tsc --noEmit`, `tsc -p tsconfig.test.json`, `svelte-check`) must pass with 0 errors and 0 warnings.
- Coverage must stay `>= 99%` across statements, branches, functions, and lines on both server and UI.
- Work directly on `main` as a hotfix with atomic commits pushed to `origin/main`, then rebuild and relaunch the local dev server.

## Approaches Considered

- **Approach A:** Remove create/draft hard gates and soften the AI prompt to a best-effort bonus without auto-appending on publish. *Rejected:* manually created frontend issues would arrive on GitHub without a ready-made `## Before and after` capture template for agents.
- **Approach B (Selected):** Remove create/draft hard gates, keep the AI prompt bonus, and auto-append the `## Before and after` bonus block on `POST /issues` for frontend issues that lack the section.

## Left to the Builder

- Exact wording of the default bonus template in `visual-evidence-policy.ts` (must pass `validateVisualEvidence(..., 'draft')` cleanly).
- Removing now-dead `VISUAL_EVIDENCE_INVALID` create/draft handling in `IssuesPage.svelte` and updating tests and `docs/plans/issue-77/adr.md`.
- Atomic commits pushed to `main`, production build, and local dev server relaunch.
