# Automatic Visual-Evidence Regression Fixer & Clear Run Status

**Date:** 2026-12-07
**Status:** Approved
**Amends:** `docs/plans/issue-77/adr.md`

## Intent & Why

Finished frontend runs created before PR `#80` (or frontend pull requests whose descriptions lack valid `## Before and after` screenshots) currently sit in `Waiting for you` with the fallback banner `Needs you · reason not recognized` because `VISUAL_EVIDENCE_INVALID` is missing from the UI status maps and pending-item builder, and `recoverVisual()` only polls GitHub passively.

Software Factory should display a clear `"Visual evidence needed"` status, automatically run **1 bounded `@copilot` remediation pass** on open GitHub-managed pull requests to capture and attach before/after screenshots, and fall back to `Needs you` with both **Recheck** and **Retry with Copilot** when Copilot cannot satisfy the requirement.

## Goals

1. **Clear status & pending item everywhere:** Register `VISUAL_EVIDENCE_INVALID` in `families.ts` (`"Visual evidence needed"`), `labels.ts`, and `control-room.ts` (emitting an `action` pending item with `id: 'visual-evidence'`, `type: 'recheck'`, `label: 'Visual evidence needed'`).
2. **Automatic 1-shot `@copilot` regression fixer (open GitHub-managed PRs):**
   - In `recoverVisual(ctx)`, for `github_managed` runs with an **open** PR that fails `visualEvidenceProblem(ctx, pull)`:
     - If an active visual-evidence session (`role: 'implementer'`, `pieceId: null`, `pendingTurnId` starting with `mention:visual-evidence:`) exists, follow it via `progressOf(ctx, row, pull)` at `pollMs.active` cadence (capturing cost and URL).
     - When that session finishes (`ended`), retire it and re-run `visualEvidenceProblem(ctx, pull)`. If valid, reset the conflict stage and transition back to `working` (`"Visual evidence added and verified"`). If still invalid, stay in `needs_attention` (`VISUAL_EVIDENCE_INVALID`) with the remaining problem note.
     - If the session fails or enters `agent_waiting`, retire it and stay in `needs_attention` (`VISUAL_EVIDENCE_INVALID`) with a clear note.
     - If **no** active visual-evidence session exists and **zero** prior `mention:visual-evidence:<pullNumber>:` effects exist in `run_effects`, automatically post 1 `@copilot` mention (`mention:visual-evidence:<pullNumber>:1`) asking Copilot to capture before/after screenshots and add `## Before and after` to the PR description without unrelated code changes.
     - Never auto-retry more than once per PR once an effect exists in `run_effects`.
3. **Owner fallback actions (`Recheck` + `Retry with Copilot`):**
   - Add optional `retryVisualEvidence` availability to `runActions` (`states.ts`) and `schemas.ts`, and `'retry_visual_evidence'` to `runAction` (`schemas.ts`, `commands.ts`).
   - `retryVisualEvidence` is available when a `github_managed` run is in `needs_attention` with `VISUAL_EVIDENCE_INVALID`, has a non-null `pull`, and has no active visual-evidence session (`SESSION_ACTIVE` while running).
   - Clicking **Retry with Copilot** is idempotent by `requestId`, reserves the next subject (`mention:visual-evidence:<pullNumber>:<N+1>`) on an active `implementer` session row (`pieceId: null`), and schedules the run immediately so `recoverVisual` posts the `@copilot` mention.
   - Surface both **Recheck** and **Retry with Copilot** in `RunDetailPage.svelte` and `RunView.svelte`.

## Non-Goals & Anti-Goals

- Do not add a database migration or new `RunState`; reuse `run_effects`, `run_sessions`, `mention()`, and `progressOf()`.
- Do not post `@copilot` comments on closed/already-merged PRs or non-`github_managed` runs (those still get clear `"Visual evidence needed"` status + `Recheck`).
- Do not loop automatically on repeated `@copilot` mentions (strictly 1 automatic pass per PR).

## Constraints

- External writes go through the effect ledger (`mention()` / `post_comment`, ADR 0005 / 0018).
- Prompts fence/neutralize untrusted text and never log secrets/tokens/transcripts (ADR 0023).
- `npm run check` must pass with 0 errors and 0 warnings; coverage must stay `>= 99%` across statements, branches, functions, and lines on both server and UI.

## Approaches Considered

- **Approach 1 (Selected):** Bounded `@copilot` remediation inside `recoverVisual` using `run_effects` + `run_sessions` + `mention()`/`progressOf()`, zero DB migration, with `Recheck` + `Retry with Copilot`.
- **Approach 2:** Dedicated `fixing_visual_evidence` run state + SQL migration (`run_visual_attempts` table). *Rejected:* disproportionate schema and state-machine footprint for a 1-attempt regression fixer.

## Left to the Builder

- Exact `@copilot` prompt copy in `src/server/runs/instructions.ts`.
- Unit and browser tests maintaining `>= 99%` coverage on both server and UI, ADR 77 amendment, atomic commits on `main`, push, production build, and local dev server relaunch.
