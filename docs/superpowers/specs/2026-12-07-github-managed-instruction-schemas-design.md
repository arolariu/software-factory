# Runtime-Agnostic Instruction Engine & GitHub-Managed Artifact Schemas

**Date:** 2026-12-07
**Scope:** Track 1 of 2 — Runtime-agnostic schema-driven instruction & validation core (`src/server/instructions/`), paired with the GitHub-managed runtime adapter and v2 plan/review artifact schemas. (Track 2 — work-item drafting & repository documentation grounding — will reuse the same `src/server/instructions/` core in a follow-on design.)
**Status:** Approved (updated with owner's runtime-agnostic layering requirement)

---

## 1. Intent & Why

GitHub-managed runs drive Copilot across six distinct roles on a single draft pull request (ADR 0012): **Planner** (initial assignment, replan, plan-fix, revise), **Implementer**, **Reviewer**, **Fixer**, **Conflict Resolver (Merger)**, and **Visual Evidence Fixer**. Because each `@copilot` comment starts or resumes a cloud session without guaranteed memory of earlier passes, every comment is the agent's complete contract.

Today, those prompts are assembled by hand-concatenated string helpers in `src/server/runs/instructions.ts`, while output parsing in `src/server/runs/plan.ts` and `src/server/runs/verdict.ts` performs boolean-only `Value.Check` calls. An audit of the current codebase and real run artifacts (`docs/plans/issue-*`) identified six recurring sources of agent hiccups, loops, and silent context loss:

1. **Dropped run context:** `run.customInstructions` is passed only to planner passes and silently dropped from `implementMention`, `reviewMention`, `fixMention`, `conflictResolutionMention`, and `visualEvidenceMention`. `planning.ts:conclude()` also drops `visualEvidence` when posting `planFixMention`.
2. **No structured instruction contract or preflight check:** Call sites cannot be statically or runtime-checked for missing context, unneutralized untrusted inputs, or GitHub comment byte-budget overflow (`65,536` bytes), and prompt rules can drift from the parsers that validate agent output.
3. **Under-specified and under-validated `plan.md` / `adr.md`:** The planner prompt asks for `adr.md`, spec sections, and a Mermaid diagram, but `parsePlanDocument` validates only the trailing JSON block (`summary` + 5 minimal piece fields). Field-level validation errors are discarded, so `planFixMention` sends a vague generic sentence instead of pointing to the exact failing field or missing section.
4. **Weak review context and uncalibrated verdicts:** Reviewers are not told the exact `headSha`, `round`, or previous round's review path (leading to 4–5 round review loops in practice), are not warned that touching *any* file other than the review file discards the review and burns a round, and do not emit per-criterion verification or provenance (`pieceId`, `round`, `headSha`).
5. **Unguided retries and missing guardrails:** Conflict retries resend the identical generic prompt without naming why the previous attempt failed (`CONFLICT_MARKERS_PRESENT`, `CONFLICT_BASE_NOT_CONTAINED`, `CONFLICT_CHECKS_FAILED`), omit `git fetch` + merge-commit-only (no rebase) guidance, and hardcode `"Keep the pull request a draft"` even on non-draft PRs re-entering conflict resolution from `ready_for_review`. Implementer and mention-review fix prompts omit `"Do not open a separate pull request"`, and implementers receive no sibling-piece progress map or test/verification prompt.
6. **Unconditional visual-evidence boilerplate:** Whenever `visualEvidenceEnabled` is true globally, a 110-word UI screenshot block is injected into every backend-only piece prompt instead of targeting UI pieces cleanly.

The goal is **robustness by construction** using a **two-layer, runtime-agnostic architecture** aligned with ADR 0010:
1. **Runtime-agnostic instruction & contract core (`src/server/instructions/`):** Reusable TypeBox building blocks for defining structured instruction blueprints, fencing/neutralizing untrusted inputs, enforcing transport byte budgets and post-render security invariants, and validating agent output contracts with safe field-level diagnostics. Designed from day one to serve GitHub-managed runs today, work-item drafting in Track 2, and factory-managed and BYOC sessions next — with zero coupling to GitHub comments or `@copilot` mentions.
2. **Runtime & domain adapters (Track 1: GitHub-managed runs):** Thin TypeBox-typed pass specifications and transport profile (`github_pr_comment` / `github_issue_assignment`) on top of the core, plus clean-break v2 schemas for `plan.md`/`adr.md` and review files.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- Build a **runtime-agnostic instruction & validation core** under `src/server/instructions/` that any runtime or drafting workflow can reuse without GitHub-specific coupling:
  - Strict TypeBox `InstructionBlueprint` schema (`role`, `objective`, `context`, `untrusted`, `rules`, `verification`, `outputContract`).
  - Pluggable `TransportProfile` (e.g., `github_pr_comment`, `github_issue_assignment`, and ready for future `local_sdk_session`, `byoc_session`, `offline_draft`) encapsulating prefixing, neutralization, byte limits, marker headroom, and post-render security assertions.
  - Shared untrusted-input fencing, priority-ordered narrative-only truncation (`truncatable: true` vs non-truncatable structured data), and deterministic section rendering.
  - Shared TypeBox `ValidationDiagnostic` formatting, `lastJsonBlock` extraction, and Markdown structural validators (headings, fenced diagram blocks).
- Build the **GitHub-managed adapter & v2 artifact schemas** on top of that core:
  - Strict TypeBox schemas for all **9 GitHub-managed instruction passes** across all **6 roles** (`planner_assignment`, `planner_replan`, `planner_fix`, `planner_revise`, `implement_piece`, `review_piece`, `fix_piece`, `resolve_conflicts`, `fix_visual_evidence`).
  - Clean-break **v2 plan schema** (`schemaVersion: 2`) and **v2 review verdict schema** (`schemaVersion: 2`) defined as runtime-agnostic domain schemas (`PlanV2`, `ReviewVerdictV2`) validated with actionable, safe field-level diagnostics.
  - Full context wiring at every GitHub-managed call site (`planning.ts`, `pieces.ts`, `conflicts.ts`, `engine.ts`), fixing the `conclude()` `visualEvidence` bug and propagating `run.customInstructions` to all roles.

### Non-Goals
- Changing `factory_managed` runtime prompts (`plannerPrompt`, `implementerInstructions`, `reviewerPrompt`), `parsePlan` (reply parser), or `parseVerdict` (factory-managed session reply parser).
- Adding new agent-written handoff files for implementer, fixer, conflict resolver, or visual-evidence passes — those remain verified via git diff, ancestry, marker scan, PR description, and CI checks.
- Adding SQLite schema migrations or changing Portal REST API DTOs (`run_revisions.plan_json` and `run_rounds.verdict_json` already store the full JSON objects; `planView` and `reviewView` project only the existing DTO fields).
- Backward-compatible parsing of legacy v1 `plan.md` or review files in GitHub-managed runs (owner chose a clean break).
- Work-item drafting and `github-documentation.ts` fixes (deferred to Track 2).

### Anti-Goals
- **Raw JSON Schema dumps in prompts:** Dumping machine JSON Schema blocks bloats prompts and degrades agent adherence compared to concise numbered rules paired with a parser-verified concrete example.
- **Trusting agent declarations to weaken safety or policy gates:** Per ADR 0023 rule 7, `visualEvidenceRequired: false` in a plan never disables `visualEvidenceProblem` when the implementer actually touches UI files or UI labels; `targetPaths` are guidance, not an exemption from `docs/plans/issue-N/` protection or conflict-marker scanning.
- **Leaking untrusted text into diagnostics or activity logs:** Per ADR 0005 and ADR 0020, validation diagnostics report only schema paths and fixed constraint messages — never raw prompt/plan/review prose, tokens, or secrets.
- **Feature flags or rollout switches:** Per ADR 0011, no opt-in variables or legacy-mode switches.

---

## 3. Constraints & Governing ADRs

- **ADR 0003 / 0004 (Stack):** Node 24, TypeScript, TypeBox for all schemas, zero new runtime dependencies.
- **ADR 0010 (Three runtimes):** Keep GitHub-managed instruction schemas cleanly scoped to the GitHub-managed flow without breaking shared runtime contracts or `factory_managed` code paths.
- **ADR 0011 (No flags):** Ship cleanly without toggles or preview modes.
- **ADR 0012 (GitHub-managed single draft PR):**
  - Plan is committed first to `docs/plans/issue-<N>/plan.md` and `adr.md` on the draft PR.
  - Mention review runs first; **only an explicit `approve` verdict with zero findings (`findings: []`)** triggers native Copilot code review through GitHub's API (rule 4).
  - Plan and review files stay in the repo and merge with the change.
- **ADR 0018 (Effect ledger):** All PR comments and issue assignments continue to execute through the existing idempotent effect ledger with reconciliation markers.
- **ADR 0020 (Events & logs):** No transcripts, prompts, or raw agent prose in events or activity notes.
- **ADR 0023 (Trust boundaries & neutralization):**
  - All untrusted text reaches agents only inside `<untrusted-data source="...">` fences (closing tags escaped).
  - Every platform write passes `neutralizeGitHubText`; only the leading `@copilot ` prefix and the trailing reconciliation marker stay live.
  - Agent outputs are acted on only through schema-checked structures verified against the run's binding (`issueNumber`, `pieceId`, `round`, `headSha`).
- **Build & packaging invariants:** Every new directory and file under `src/server/runs/` MUST be allowlisted in `.containerignore`. Tests must maintain `>= 95%` lines/statements/branches/functions coverage, with clean `tsc` and `svelte-check`.

---

## 4. Approaches Considered

| Approach | Summary | Trade-offs | Verdict |
|---|---|---|---|
| **A. Unified TypeBox Instruction Blueprints + Contract-Paired v2 Output Schemas** | Add a dedicated `src/server/runs/contracts/` layer defining TypeBox schemas for all 9 GitHub-managed instruction specs, a single renderer with preflight security & budget validation, and clean-break v2 plan/review document validators with structured field diagnostics. Re-export/delegate from `instructions.ts`. | Moderate refactor (~10–15 files + test updates). Eliminates prompt/parser drift by construction, makes untrusted-fencing & byte-budget enforcement structural, and gives Track 2 (drafting) a proven pattern to reuse. | **Selected** |
| **B. Incremental Hardening in Existing `instructions.ts` / `plan.ts` / `verdict.ts`** | Keep flat string builders in `instructions.ts`, add ad-hoc parameter checks and `Value.Errors` formatting without formal instruction schemas or richer v2 document structure. | Smaller diff, but leaves prompt text and parser rules duplicated, cannot structurally guarantee fencing/budget invariants across roles, and skips `plan.md`/`adr.md` structural checks and per-criterion review verification. | Rejected |
| **C. External Markdown/YAML Prompt Templates + Raw JSON Schema Emission** | Move prompts to static template files loaded at runtime and emit compiled JSON Schema blocks into comments. | Adds runtime file I/O and `.containerignore` asset coupling, weakens TypeScript compile-time checking of context fields, and raw JSON Schema dumps add noisy tokens that hurt agent accuracy. | Rejected |

---

## 5. Detailed Design

### 5.1 Module Architecture (Runtime-Agnostic Core + Thin Runtime Adapter)

Separate **reusable, runtime-agnostic instruction & validation primitives** from **GitHub-managed runtime specifics** so work-item drafting (Track 2), factory-managed sessions, and BYOC sessions can adopt the exact same engine with their own thin adapters:

#### Layer 1 — Runtime-Agnostic Core (`src/server/instructions/`)
1. **`primitives.ts`** — Shared TypeBox schemas, bounds, fencing, neutralization, and safe diagnostic helpers:
   - `pieceIdSchema`: `^[a-z][a-z0-9-]{0,31}$`
   - `shaSchema`: `^[0-9a-f]{40}$` (lowercase 40-char git SHA)
   - `repoRelativePathSchema`: 1..300 chars; rejects leading `/`, `\\`, drive letters, control characters, NUL bytes, and `..` path segments.
   - `severitySchema`: `'high' | 'medium' | 'low'`
   - `findingSchema`: strict object `{ severity, criterionIndex?, path, line?, summary, suggestion }`
   - `fenceUntrusted(source, text)`, `neutralizeGitHubText(text)`, `escapeJsonUntrusted(value)` (single source of truth, re-exported by `src/server/runs/instructions.ts` for existing callers).
   - `ValidationDiagnostic`: `{ code: string; path: string; message: string }` (capped at 12 items, each message `<= 240` chars, static templates + JSON pointer paths only — zero raw untrusted content).
   - `formatTypeBoxDiagnostics(schema, value)`: collects up to 12 deduplicated TypeBox `Value.Errors` entries mapped into safe `ValidationDiagnostic[]`.
   - Markdown structure utilities: `lastJsonBlock(text)` (also reused by `plan.ts`/`verdict.ts`), `extractMarkdownHeadings(text)` (outside fenced code blocks), `hasNonEmptyFencedBlock(text, language)`.

2. **`blueprint.ts`** — Runtime-agnostic `InstructionBlueprint` TypeBox schema, `TransportProfile`, renderer, and preflight verifier:
   - `InstructionBlueprintSchema`:
     ```ts
     {
       role: string,                     // e.g. 'planner' | 'implementer' | 'reviewer' | 'fixer' | 'resolver' | 'visual_evidence' | 'drafter'
       objective: string,                // concise opening directive
       context: Array<{                  // authoritative factory metadata rendered under ## Context
         label: string,
         value: string | string[],
       }>,
       untrusted: Array<{                // untrusted inputs rendered under ## Untrusted inputs; ALWAYS fenced
         source: string,                 // ^[a-z-]{1,40}$
         preamble: string,               // explains what this data is and that it never overrides rules
         format: 'text' | 'json',
         content: string | unknown,
         truncatable: boolean,           // true ONLY for free-form narrative prose; false for structured findings/piece data
         truncationPriority?: number,    // lower number truncates first when fitting byte budget
         maxChars?: number,              // optional hard char cap before rendering
       }>,
       rules: string[],                  // hard invariants rendered under ## Rules & guardrails (never truncated)
       verification: string[],           // pre-finish checklist rendered under ## Verification before finishing (never truncated)
       outputContract?: {                // optional structured output contract rendered under ## Output contract (never truncated)
         rules: string[],
         exampleLabel?: string,
         exampleJson?: unknown,
       },
     }
     ```
   - `TransportProfile`:
     ```ts
     {
       id: string,                       // e.g. 'github_pr_comment' | 'github_issue_assignment' | 'local_sdk_session' | 'byoc_session'
       prefix?: string,                  // e.g. '@copilot ' for GitHub PR mentions; omitted for SDK/BYOC/assignment
       maxBytes: number,                 // e.g. 65_536 (comment) | 32_768 (assignment)
       reserveBytes: number,             // e.g. 256 for trailing reconciliation marker
       neutralizeText: (text: string) => string, // GitHub neutralizer for platform writes; identity for offline/BYOC
       assertPostRender?: (rendered: string) => void, // e.g. zero live @ outside prefix and zero raw <!-- for GitHub
     }
     ```
   - `renderInstruction(blueprint, profile)`: validates `blueprint` with TypeBox, fences & neutralizes every `untrusted` block, renders the 6 deterministic sections, applies priority-ordered truncation ONLY to `truncatable: true` blocks with a visible `… [truncated]` marker, verifies byte budget (`{ ok: true; text; bytes } | { ok: false; reason: 'INSTRUCTION_TOO_LARGE'; bytes; limit }`), and runs `profile.assertPostRender`.

3. **`plan-v2.ts`** & **`verdict-v2.ts`** — Runtime-agnostic domain artifact contracts (`PlanDocumentV2`, `ReviewVerdictV2`):
   - `planDocumentV2Schema` + `validatePlanDocuments({ planText, adrText, expectedIssueNumber, planDirectory })` + `planV2Limits` + `planV2Example(issueNumber)`.
   - `reviewVerdictV2Schema` + `validateReviewDocument({ text, expected: { pieceId, round, headSha, acceptanceCheckCount } })` + `verdictV2Limits` + `verdictV2Example()`.
   - Because these live in `src/server/instructions/` with zero GitHub-API dependencies, future factory-managed and BYOC planners/reviewers can validate against the exact same v2 domain contracts.

#### Layer 2 — GitHub-Managed Runtime Adapter (`src/server/runs/github-managed/instructions.ts`)
- Defines the GitHub transport profiles (`githubPrCommentProfile`, `githubIssueAssignmentProfile`), the strict TypeBox `GitHubInstructionSpec` union for all 9 passes, and `renderGitHubInstruction(spec)` which maps each pass spec to a generic `InstructionBlueprint` and calls `renderInstruction(blueprint, profile)`.
- Existing `src/server/runs/instructions.ts` re-exports shared primitives (`fenceUntrusted`, `neutralizeGitHubText`, `marker`) and delegates GitHub-managed instruction builders to the adapter while keeping legacy `factory_managed` helpers (`plannerPrompt`, `implementerInstructions`, `reviewerPrompt`, `pieceIssueBody`, `planComment`, `findingsComment`, `followUp`, `retryFollowUpText`) intact until factory-managed migrates onto `src/server/instructions/`.
- Every new directory and file under `src/server/instructions/` and `src/server/runs/github-managed/` is explicitly allowlisted in `.containerignore`.

---

### 5.2 Structurally Sound v2 Plan Contract (`plan.md` + `adr.md`)

A valid GitHub-managed plan at `pull.headSha` must satisfy **three layers** of validation in `validatePlanDocuments`:

#### Layer 1 — Required Files & Markdown Structure (outside fenced code blocks)
- **`docs/plans/issue-<N>/plan.md`** must exist and be non-empty.
  - Must contain a non-empty fenced ` ```mermaid ` diagram block (closed fence, at least one non-whitespace line inside).
  - Must contain required level-2 Markdown headings (matched case-insensitively outside code fences):
    - `## Problem`
    - `## Goals`
    - `## Non-goals`
    - `## Approach`
    - `## Risks`
    - `## Pieces`
- **`docs/plans/issue-<N>/adr.md`** must exist and be non-empty.
  - Must contain required level-2 Markdown headings (matched case-insensitively outside code fences):
    - `## Context`
    - `## Decision`
    - `## Alternatives` (accepts `## Alternatives` or `## Alternatives considered`)
    - `## Consequences`

#### Layer 2 — Trailing Machine-Checked JSON Block (`planDocumentV2Schema`)
- Extracted via `lastJsonBlock(planText)` (must be the **last** closed ` ```json ` block in `plan.md`, `<= 32,768` UTF-8 bytes).
- Strict TypeBox schema (`additionalProperties: false` everywhere):

```ts
{
  schemaVersion: 2,              // literal 2
  issueNumber: number,           // integer >= 1; MUST equal run.parentIssueNumber
  summary: string,               // 1..4000 chars (non-whitespace)
  goal: string,                  // 1..1000 chars — single clear objective
  nonGoals: string[],            // 1..10 items, each 1..300 chars (non-whitespace)
  constraints: string[],         // 0..12 items, each 1..300 chars (ADRs, invariants, repo rules)
  risks: Array<{                 // 1..10 items
    risk: string,                // 1..300 chars
    mitigation: string,          // 1..500 chars
  }>,
  pieces: Array<{                // 1..6 items (runLimits.maxPieces)
    id: string,                  // ^[a-z][a-z0-9-]{0,31}$, unique across pieces
    title: string,               // 1..120 chars
    scope: string,               // 1..2000 chars (what changes and what is left to other pieces)
    targetPaths: string[],       // 1..20 repo-relative paths or path prefixes (no .., no leading /)
    acceptanceChecks: string[],  // 1..8 verifiable reviewer checks, each 1..300 chars
    verification: string[],      // 1..6 concrete test/build/check steps or test files, each 1..300 chars
    dependsOn: string[],         // 0..5 unique sibling piece IDs; no self-dependency; acyclic DAG
    visualEvidenceRequired: boolean,
  }>,
}
```

#### Layer 3 — Semantic & Cross-Reference Checks
- `issueNumber === expectedIssueNumber` (prevents copy-pasting another issue's plan).
- `summary.trim().length > 0`, `goal.trim().length > 0`, and no whitespace-only strings in arrays.
- Piece `id`s are unique; `pieces.length` is `1..6`.
- Every `dependsOn` entry references a distinct sibling `id` (no self-dep, no duplicates) and the graph is a DAG (no cycles).
- Every `targetPaths` entry passes `repoRelativePathSchema` and does **not** point inside `docs/plans/issue-<N>/` (implementers are forbidden from modifying the plan directory).

#### Validation Problem Codes & Diagnostics
`PlanDocumentProblem` expands to cover the new structural checks:
- Existing codes: `PLAN_FILE_MISSING`, `NO_PLAN_BLOCK`, `PLAN_TOO_LARGE`, `PLAN_JSON_INVALID`, `PLAN_SCHEMA_INVALID`, `PLAN_PIECE_COUNT`, `PLAN_DEPENDENCY_INVALID`, `PLAN_CYCLE`, `SUMMARY_MISSING`, `SUMMARY_TOO_LONG`.
- New codes: `ADR_FILE_MISSING`, `PLAN_SECTIONS_MISSING`, `ADR_SECTIONS_MISSING`, `MERMAID_DIAGRAM_MISSING`, `PLAN_ISSUE_MISMATCH`, `PLAN_TARGET_PATH_INVALID`.
- `readPlan(ctx, headSha)` reads **both** `plan.md` and `adr.md` at `headSha` and returns:
  - `{ ok: true; plan: Plan }` (where `Plan` / `PlanPiece` carry the v2 fields alongside the existing fields so `run_revisions.plan_json` stores them automatically), or
  - `{ ok: false; problem: PlanDocumentProblem; diagnostics: ValidationDiagnostic[] }`.
- When `planning.ts` invokes `planFixMention`, it passes both `problem` and `diagnostics` so Copilot receives a concrete bulleted list of exact failures (e.g., `plan.md: missing heading "## Risks"`, `adr.md: file missing`, `$.pieces[1].verification: expected array with at least 1 item`).
- When `planCorrectionUsed` is already true, `PLAN_INVALID`'s `attentionNote` combines `planProblemNote(problem)` with the first diagnostic message (bounded, safe, no raw untrusted prose).

---

### 5.3 Structurally Sound v2 Review Verdict Contract (`reviews/piece-<id>-round-<n>.md`)

A valid GitHub-managed review file at `pull.headSha` must satisfy **three layers** of validation in `validateReviewDocument`:

#### Layer 1 — Prose & File Hygiene
- The review file at `docs/plans/issue-<N>/reviews/piece-<id>-round-<n>.md` must exist at `pull.headSha`, must have been changed in this review session, and **no other file** may have been added, modified, renamed, or deleted (existing invariant in `pieces.ts`).
- Non-empty review prose must appear before the trailing ` ```json ` block.

#### Layer 2 — Trailing Machine-Checked JSON Block (`reviewVerdictV2Schema`)
- Extracted via `lastJsonBlock(text)` (`<= 32,768` UTF-8 bytes).
- Strict TypeBox schema (`additionalProperties: false` everywhere):

```ts
{
  schemaVersion: 2,                   // literal 2
  pieceId: string,                    // pieceIdSchema; MUST equal expected pieceId
  round: number,                      // integer >= 1; MUST equal expected round attempt
  headSha: string,                    // 40-char lowercase hex; MUST equal expected round.headSha (the reviewed commit before the review file commit)
  verdict: 'approve' | 'changes_requested',
  criteriaChecks: Array<{             // 1..8 items; exact 1:1 coverage of acceptanceChecks 1..N
    index: number,                    // integer 1..8
    status: 'pass' | 'fail',
    evidence: string,                 // 1..400 chars (non-whitespace: file/test/behavior verified)
  }>,
  findings: Array<{                   // 0..20 items
    severity: 'high' | 'medium' | 'low',
    criterionIndex?: number,          // optional integer 1..N linking to an acceptance check
    path: string,                     // repoRelativePathSchema (1..300 chars)
    line?: number,                    // optional integer >= 1
    summary: string,                  // 1..500 chars (non-whitespace)
    suggestion: string,               // 1..1000 chars (non-whitespace)
  }>,
}
```

#### Layer 3 — Provenance & Consistency Invariants
- `readVerdict(ctx, path, fileRef, expected)` reads the review file at `fileRef` (`pull.headSha`, the commit that added the review file) while validating provenance against `expected`: `pieceId === expected.pieceId`, `round === expected.round`, and `headSha === expected.headSha.toLowerCase()` where `expected.headSha` is `round.headSha` (the exact commit SHA passed to Copilot in `review_piece` before Copilot committed the review file). This stops stale or misdirected review files from being accepted without requiring Copilot to predict its own future commit SHA.
- `criteriaChecks.length === expected.acceptanceCheckCount`, and its `index` values are a permutation of `1..expected.acceptanceCheckCount` (every acceptance check verified exactly once).
- Any `finding.criterionIndex` must be in `1..expected.acceptanceCheckCount`.
- **Verdict / Findings / Criteria consistency (aligned with ADR 0012 rule 4):**
  - If `verdict === 'approve'`: EVERY `criteriaChecks` item MUST have `status === 'pass'` AND `findings.length` MUST be `0`. (Non-blocking observations/nits belong in the Markdown prose above the JSON block, never in `findings`, preserving ADR 0012's clean-approve trigger for native Copilot API review.)
  - If `verdict === 'changes_requested'`: `findings.length` MUST be `>= 1` (never request changes without telling the fixer what to fix).
  - If ANY `criteriaChecks` item has `status === 'fail'`: `verdict` MUST be `'changes_requested'`.

#### Validation Problem Codes
`VerdictDocumentProblem` expands with:
- Existing codes: `REVIEW_FILE_MISSING`, `NO_VERDICT_BLOCK`, `VERDICT_TOO_LARGE`, `VERDICT_JSON_INVALID`, `VERDICT_SCHEMA_INVALID`.
- New codes: `REVIEW_PROSE_MISSING`, `VERDICT_PROVENANCE_MISMATCH`, `VERDICT_CRITERIA_MISMATCH`, `VERDICT_CONSISTENCY_INVALID`.
- `readVerdict` returns `{ ok: true; verdict: Verdict }` or `{ ok: false; problem; diagnostics }`, and `pieces.ts` records a clear, bounded note naming the problem + first diagnostic when blocking for `reviewer_failed`.

---

### 5.4 Typed Instruction Blueprints (Factory → Agent)

Every GitHub-managed prompt is built from a strict TypeBox-validated `GitHubInstructionSpec` discriminated union on `pass`:

| `pass` | Delivery | Authoritative Context (`meta` / `context`) | Untrusted Inputs (`untrusted` — always fenced & neutralized) | Key Invariants & Fixes |
|---|---|---|---|---|
| `planner_assignment` | `assignCopilot` (`custom_instructions`) | `issueNumber`, `baseBranch`, `planPath`, `adrPath`, `planDirectory`, `visualEvidence` | `customInstructions?` | Ground plan in repo docs/AGENTS/ADRs/tests; write ONLY `plan.md` & `adr.md`; keep draft + `"Closes #N"`; v2 structure & JSON rules + example; JSON must be last ` ```json ` block. |
| `planner_replan` | `@copilot` comment | Same + `keepDraft` | `customInstructions?` | Same document contract without re-specifying `"Closes #N"`. |
| `planner_fix` | `@copilot` comment | Same + `keepDraft`, `problem`, `diagnostics[]` (factory-generated safe list) | `customInstructions?` | Lists exact `diagnostics[]` so Copilot fixes every missing heading, Mermaid diagram, `adr.md` gap, or JSON schema error in one pass. **Fixes `conclude()` `visualEvidence` omission bug.** |
| `planner_revise` | `@copilot` comment | Same + `keepDraft` | `feedback`, `customInstructions?` | Instructs Copilot to read current `plan.md`/`adr.md`, revise per feedback, update `adr.md` if decisions change, and **ensure `plan.md` is modified** (avoiding `PLAN_UNCHANGED`). |
| `implement_piece` | `@copilot` comment | `issueNumber`, `planPath`, `adrPath`, `planDirectory`, `baseBranch`, `keepDraft`, `visualEvidence` (global), `pieceVisualEvidence` (`piece.visualEvidenceRequired`), `piecePosition` (`index` of `total`), `pieceProgress[]` (ordered `{ id, title, status: 'completed' \| 'current' \| 'upcoming', dependsOn }`), `numberedChecks` | `piece` (v2 fields: `id`, `title`, `scope`, `targetPaths`, `acceptanceChecks`, `verification`), `planContext` (`goal`, `nonGoals`, `constraints`, `summary`), `retryGuidance?`, `customInstructions?` | Read `plan.md` & `adr.md` first; build on completed pieces, leave upcoming pieces alone; commit & push to **this PR branch** (**never open a separate PR**); never edit `planDirectory/`; zero-change sessions fail; run `verification` & repo checks before pushing; targeted visual-evidence block (full checklist when `pieceVisualEvidence` is true, 1-line conditional guardrail otherwise). |
| `review_piece` | `@copilot` comment | `issueNumber`, `planPath`, `reviewPath`, `previousReviewPath?` (latest prior round in state `'posted' \| 'followed_up' \| 'concluded'`, omitted if none), `baseBranch`, `headSha` (`round.headSha`), `round` (`attempt`), `fixRoundsUsed`, `maxFixRounds`, `keepDraft`, `visualEvidence`, `pieceVisualEvidence`, `piecePosition`, `pieceProgress[]` | `piece`, `planContext`, `customInstructions?` | **Write ONLY `reviewPath`** (warn explicitly: touching any other file discards the review & burns a round; keep working tree clean if running checks); inspect diff for this piece against `baseBranch` and (if `previousReviewPath` is present) check it to verify prior findings without moving goalposts; severity calibration (`high`/`medium` block; put non-blocking nits in prose, not `findings`); v2 verdict JSON as last ` ```json ` block with exact `pieceId`, `round`, `headSha`, `criteriaChecks` `1..N`. Note: `round` (`attempt`) increments monotonically across failed/discarded rounds and may legitimately exceed `maxFixRounds`, so the schema never constrains `round <= maxFixRounds`. |
| `fix_piece` | `@copilot` comment | `issueNumber`, `planPath`, `adrPath`, `planDirectory`, `reviewPath`, `round`, `keepDraft`, `visualEvidence`, `pieceVisualEvidence`, `failingChecks[]` | `piece`, `planContext`, `findings[]`, `reviewFeedback[]`, `customInstructions?` | Always references `reviewPath` for narrative context alongside fenced `findings`/`reviewFeedback`; reproduces `failingChecks` locally rather than assuming private CI log URLs work; unconditionally states commit & push to this PR branch (**never open a separate PR**) and never edit `planDirectory/`; runs `verification` & repo checks before pushing. |
| `resolve_conflicts` | `@copilot` comment | `baseRef`, `baseSha`, `headSha`, `planDirectory`, `keepDraft` (from `pull.draft`), `attempt`, `maxAttempts`, `previousFailure?` (`{ code, guidance }` derived strictly from a fixed factory `problemCode -> safe guidance` map — never raw `ConflictAttemptRecord.problemNote`) | `guidance?`, `customInstructions?` | Clean checkout at `headSha`; `git fetch` `baseRef`/`baseSha`; **create a true merge commit** (explicitly forbid rebase, squash, amend, and force-push so reviewed heads & `baseSha` stay ancestors); resolve conflicts preserving both sides; do not modify `planDirectory/` unless conflicted; grep for `<<<<<<<`/`|||||||`/`=======`/`>>>>>>>` across all changed files; run available repo checks; stop without pushing if anything fails; do not open a separate PR; surface `previousFailure` on retries. |
| `fix_visual_evidence` | `@copilot` comment | `pullNumber`, `baseBranch`, `planDirectory`, `keepDraft` (from `pull.draft`), `problem` (factory-generated fixed policy message) | `customInstructions?` | Capture real before (from `baseBranch` if needed) & after screenshots at same viewport/interaction state; exact `## Before and after` heading; at least one labeled Before & one labeled After image with descriptive alt text/caption; valid attached image URL or image file path; remove `BEFORE_SCREENSHOT_URL`/`AFTER_SCREENSHOT_URL`; no unrelated code changes, no `planDirectory/` edits, no separate PR. |

#### Structured Prompt Layout (Rendered by `renderGitHubInstruction`)
Every rendered prompt follows the same predictable Markdown hierarchy so Copilot agents parse intent, context, rules, and output contracts cleanly without burying critical invariants:

1. Opening directive (`@copilot ` prefix for mentions; role & single-sentence objective)
2. `## Context` (authoritative factory metadata: paths, SHAs, round, piece progress map, prior review path, previous failure if any)
3. `## Untrusted inputs` (one clear trust-boundary preamble + labelled `<untrusted-data source="...">` blocks in deterministic order)
4. `## Rules & guardrails` (concise bullet list of hard invariants)
5. `## Verification before finishing` (exact pre-commit / pre-push checklist for that role)
6. `## Output contract` (for planner & reviewer: concise rules derived from v2 schema constants + a parser-verified concrete example JSON block)

#### Preflight Validation & Byte Budgets
`renderGitHubInstruction(spec)` returns a discriminated result `{ ok: true; text: string; bytes: number } | { ok: false; reason: 'INSTRUCTION_TOO_LARGE'; bytes: number; limit: number }` and executes three checks:
1. **Schema check:** `Value.Check(specSchema, spec)` — throws an internal error with TypeBox paths if a caller passes invalid or missing data (programmer error, caught in unit tests).
2. **Budget check & bounded truncation (no-drop for structured findings):**
   - Computes UTF-8 byte length including marker headroom (`<= 65,536` for comments, `<= 32,768` for `assignCopilot`).
   - Truncates ONLY free-form narrative untrusted prose in priority order (`customInstructions`, `feedback`, `retryGuidance`, `guidance`, `planContext.summary`) with a visible `… [truncated]` marker (ADR 0023 rule 8) — **never** truncates authoritative rules, schema instructions, verification invariants, or structured `findings` / `reviewFeedback` JSON items (preserving the existing no-drop guarantee in `pieces.ts:requestApiFix`).
   - If the rendered prompt still exceeds the hard limit, returns `{ ok: false, reason: 'INSTRUCTION_TOO_LARGE', bytes, limit }`. Call sites handle this explicitly without crashing:
     - `requestApiFix` preserves its exact `'Copilot API review: feedback exceeds the comment limit; retry review.'` blocker (`reviewer_failed`).
     - Other piece call sites (`requestImplementation`, `requestReview`, `requestFix`) block the piece with `'implementer_failed'` / `'reviewer_failed'` and a fixed safe note.
     - Run-level call sites (`planning.ts`, `conflicts.ts`, `engine.ts` visual evidence) hold the run in `needs_attention` with their existing failure code and a fixed safe note.
3. **Post-render security self-check:** Verifies that after stripping the optional single leading `@copilot `, the rendered body contains zero live `@` mentions (`/@(?!\u200b)/`) and zero raw `<!--` comment openers.

---

### 5.5 Call-Site Wiring & Persistence Integration

- **`src/server/runs/types.ts`:** Extend `Plan`, `PlanPiece`, `Finding`, and `Verdict` with the optional v2 fields (`schemaVersion?`, `issueNumber?`, `goal?`, `nonGoals?`, `constraints?`, `risks?`, `targetPaths?`, `verification?`, `visualEvidenceRequired?`, `pieceId?`, `round?`, `headSha?`, `criteriaChecks?`, `criterionIndex?`). Optionality keeps `factory_managed` phases, proofs, and `run-store.ts` compiling cleanly with **zero DB migrations**, while GitHub-managed v2 validators strictly require them (clean break: GitHub-managed execution expects v2 plans from `plan.md`, with no v1 legacy fallback).
- **`src/server/runs/github-managed/documents.ts`:**
  - `readPlan(ctx, headSha)` reads both `plan.md` and `adr.md` via `github.fileAt` and validates via `validatePlanDocuments`.
  - `readVerdict(ctx, path, fileRef, expected)` reads `path` at `fileRef` (`pull.headSha`) and validates via `validateReviewDocument` against `expected` (`{ pieceId, round, headSha: round.headSha, acceptanceCheckCount }`).
- **`src/server/runs/github-managed/planning.ts`:**
  - Passes `visualEvidence: ctx.visualEvidenceEnabled !== false` everywhere (including `conclude()`'s `planFixMention`).
  - Feeds `read.diagnostics` into `planFixMention` and attaches the first diagnostic to `PLAN_INVALID`'s attention note when correction is already used.
- **`src/server/runs/github-managed/pieces.ts`:**
  - Looks up the approved revision's v2 `plan` to construct `planContext` (`goal`, `nonGoals`, `constraints`, `summary`), full v2 `piece` fields (`targetPaths`, `verification`, `visualEvidenceRequired`), and `pieceProgress[]` (derived from `pieceOrder(store.pieces(run.id))`).
  - Passes `run.customInstructions`, `baseBranch: run.defaultBranch`, `keepDraft: pull.draft`, `pieceVisualEvidence: planPiece.visualEvidenceRequired`, `headSha: pull.headSha` (which becomes `round.headSha`), `round: attempt`, `fixRoundsUsed: piece.roundsUsed`, `maxFixRounds: runLimits.maxReviewRounds`, and `previousReviewPath` (from the latest prior round in state `'posted' | 'followed_up' | 'concluded'`, if any).
  - Uses `verdict.verdict === 'approve' && verdict.findings.length === 0` (guaranteed by v2 consistency check) to keep ADR 0012 rule 4 intact.
- **`src/server/runs/github-managed/conflicts.ts`:**
  - Passes `run.customInstructions`, `keepDraft: pull.draft`, `attempt: stage.attempts`, `maxAttempts: stage.maxAttempts`, and `previousFailure` (mapped from the latest failed `ConflictAttemptRecord.problemCode` via a fixed factory `problemCode -> safe guidance` table, never raw `problemNote`).
- **`src/server/runs/engine.ts`:**
  - Passes `run.customInstructions`, `baseBranch: run.defaultBranch`, `planDirectory`, and `keepDraft: pull.draft` to `visualEvidenceMention`.
- **`src/server/runs/reads.ts`:** No API DTO breaking changes; `planView` and `reviewView` continue projecting the existing Portal fields.

---

## 6. What's Left to the Builder

- Exact internal helper decomposition within `src/server/instructions/` and `src/server/runs/github-managed/instructions.ts` (so long as the runtime-agnostic core stays free of GitHub-managed coupling and TypeBox schemas, v2 validators, renderer, and preflight checks cover every contract in Section 5).
- Exact Markdown phrasing within the 6 structured prompt sections, provided every invariant, bound, fence label, and parser-verified example is preserved.
- Exact truncation priority splits among `truncatable: true` narrative fields when multiple untrusted fields are simultaneously large, provided authoritative rules, output contracts, and structured `findings`/`reviewFeedback` are never truncated and truncated untrusted text carries a visible `[truncated]` note.
- Updating existing test suites (`instructions.test.ts`, `plan.test.ts`, `verdict.test.ts`, `documents.test.ts`, `planning.test.ts`, `pieces.test.ts`, `conflicts.test.ts`, `engine.test.ts`) to v2 fixtures and adding dedicated core/adapter/preflight/diagnostic unit tests to keep `>= 95%` coverage across all thresholds.
- Adding `.containerignore` allowlist entries for `src/server/instructions/` and its files (plus `src/server/runs/github-managed/instructions.ts`), and updating `docs/architecture/README.md` / affected docs where module structure changes.
