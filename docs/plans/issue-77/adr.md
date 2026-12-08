---
status: proposed
date: 2026-12-06
supersedes: []
superseded_by: []
amends: ["0014", "0018", "0023"]
amended_by: []
---

# Require visual evidence for frontend work items and pull requests

Frontend-related work uses one `## Before and after` section throughout its
work-item lifecycle. Drafts and newly created work items contain two labeled
capture placeholders plus instructions for producing the images. A frontend
pull request cannot become ready until those placeholders have been replaced
with at least one real, captioned before screenshot and one real, captioned
after screenshot.

## Context

- The current Generate with AI flow builds one offline drafting prompt in
  `work-item-draft.ts`; it requires summary, context, requirements, acceptance
  criteria, and Copilot notes, but no visual-evidence section.
- Manual work-item creation and generated drafting converge on the existing
  `/issues` and `/issues/draft` endpoints. Validation in the TypeBox schemas
  currently covers shape and length only.
- Run planning reads the live GitHub issue title and body, but the run issue
  type and prompt path do not preserve label metadata. Pull-request metadata
  and changed files are read independently later in the run.
- Frontend work may be signaled by the exact labels `frontend`, `ui`, `ux`, or
  `accessibility`. It may also change UI/UX behavior without one of those
  labels, so labels alone are insufficient.
- A screenshot cannot exist before an entirely new UI is implemented. For such
  work, the valid before state is the absence or previous empty screen, while
  the after state shows the implemented behavior.
- ADR 0014 requires structured, validated work-item drafts in an offline
  session. ADR 0018 keeps runs moving through readiness boundaries and
  external effects. ADR 0023 treats work-item, agent, and pull-request text as
  untrusted at every boundary.
- Screenshot capture and attachment are agent/runtime actions. The factory
  should require and verify evidence, not become an image-uploading service or
  store screenshot bytes.

## Decision

1. A single pure visual-evidence policy is the source of truth for
   `isFrontendRelated`, section extraction, screenshot counting, and
   before/after validation. No generation or run caller duplicates the label
   predicate or parser.
2. Classification is true when a trimmed, case-insensitive label is
   `frontend`, `ui`, `ux`, or `accessibility`, or when a caller provides an
   explicit, source-specific fact that the work changes UI/UX behavior.
   Generation derives that signal from owner input; pull-request validation
   derives it from existing changed-file evidence. A repository merely having
   frontend code is not sufficient.
3. The required heading is exactly `## Before and after`. The policy considers
   content only until the next level-one or level-two heading, and counts
   Markdown image syntax and HTML `<img>` elements there. Images elsewhere do
   not satisfy this requirement.
4. At least two entries are required. At least one entry must be labeled
   Before and describe the prior or absent state; at least one must be labeled
   After and describe the changed state. Every entry needs meaningful alt text
   or a short caption.
5. New work items use draft mode. It accepts two unmistakable image
   placeholders with capture instructions because implementation has not
   happened, and requires at least one Before and one After placeholder. The
   Generate with AI and Enhance prompt produces that shape automatically, and
   the response parser asks for one correction if it is missing.
6. Draft-mode validation also runs on the existing create endpoint after the
   owner has finished editing. This is the authoritative check before
   publication and applies equally to generated and manually written work
   items.
7. Completion mode rejects placeholders. Pull-request readiness requires at
   least one real, renderable Before image and one real, renderable After image
   in the section. Additional screenshots, including viewport or interaction
   variants, are allowed.
8. The platform readers supply live issue labels and pull-request
   descriptions. Readiness validation reads those values and the changed-file
   evidence again instead of relying on the classification used at draft time.
   A label added after creation can activate the rule; removing a label
   deactivates it only if no UI/UX behavior remains.
9. Validation errors are structured and mapped to one clear, stable API/run
   problem. Their messages state whether the section, an image, the opposite
   before/after state, descriptive text, or real completion evidence is
   missing. The existing Issues page displays the message without discarding
   the form.
10. Planner, implementer, and reviewer prompts propagate the policy. Implementer
    instructions require capturing the before state, using the same viewport
    and interaction state for after, attaching images through the existing
    platform mechanism, replacing placeholders in the PR description, and
    keeping the PR not ready if either image is absent. Reviewer instructions
    require checking the evidence.
11. Screenshot image bytes remain outside the factory. Only the platform image
    reference, Markdown description, and safe validation status appear in
    provider text or run state. Existing neutralization and untrusted-data
    fencing continue to apply.
12. Non-frontend work items and pull requests bypass this section requirement
    and retain the existing format, creation, planning, review, and readiness
    behavior.
13. **Amendment (2026-12-07 — instance-level Settings control):** Visual-evidence
    enforcement is gated by a persisted owner setting (`visualEvidenceEnabled` in
    `management_settings`, configured under **Settings → Team runs**), defaulting
    to **Off** (`false`). When off, Factory never checks pull requests for
    before/after screenshots, never requests screenshot validation in planner,
    implementer, reviewer, or work-item drafting prompts, and never auto-appends
    the `## Before and after` template on work-item creation. Turning the setting
    off immediately schedules any runs currently held on `VISUAL_EVIDENCE_INVALID`
    so they unblock without posting a `@copilot` request.

## Alternatives considered

### Require before and after images on every work item

Rejected. The issue explicitly scopes the rule to frontend work. Applying it to
backend, pipeline, documentation, and dependency work creates irrelevant
evidence and changes existing flows without improving verification.

### Use labels as the only frontend classifier

Rejected. A UI/UX change can exist before a label is added or in a repository
that lacks the four conventional labels. The explicit UI-behavior signal is
needed, while one predicate still owns how labels and that signal combine.

### Add a separate issue template or a parallel drafting endpoint

Rejected. The repository's existing issue structure and Generate with AI
prompt already form the work-item template. Duplicating them would let manual,
enhanced, and generated items evolve under different rules.

### Reject frontend work-item creation until screenshots exist

Rejected. New UI has not been implemented at creation time. Draft mode
therefore permits explicit, descriptive capture placeholders; completion mode
is the strict check at PR readiness.

### Accept any two images anywhere in the body

Rejected. Unrelated context, debugging artifacts, or design references could
be counted accidentally. The exact heading, per-image labels, descriptive text,
and section boundary make the evidence reviewable and accessible.

### Build screenshot capture and upload into Software Factory

Rejected. The issue requires enforcement and agent guidance, not a new browser
capture service. Runtime agents can use their existing browser and platform
attachment mechanisms, and the readiness gate can fail when they do not. A
factory uploader would add token, trust, storage, and retention design outside
this change.

### Enforce the rule only in a GitHub Actions workflow

Rejected. The product creates and validates work items on several paths and
must provide a clear owner-facing error before publication and inside runs.
A provider workflow also would not cover draft-mode validation or the existing
factory-managed readiness flow.

## Consequences

### Positive

- Generated, enhanced, and hand-written frontend work items share one
  reviewable visual format.
- Reviewers can distinguish the old or absent state from the implemented state,
  including for entirely new UI.
- Generation, publication, and PR readiness use one parser and one classifier,
  reducing contradictory checks.
- Live revalidation handles label changes and behavior discovered from the
  actual diff.
- Non-frontend work keeps its current behavior.
- The rule improves accessibility through mandatory descriptive alt text or
  captions rather than accepting anonymous image URLs.

### Costs and risks

- A UI or accessibility run may stop at readiness if the agent runtime cannot
  capture or attach images; this is an intentional fail-closed consequence
  rather than a silent exemption.
- The explicit UI/UX signal needs disciplined adapters. Classification that is
  too narrow can miss visual changes, while an overly broad one can annoy
  backend-only work. Focused tests and exact path/signal sources limit that
  risk.
- Markdown and HTML image forms have many edge cases. The policy deliberately
  supports the two requested syntaxes within the bounded section instead of
  attempting a full Markdown renderer.
- Real screenshots prove visual state but do not prove every supported browser,
  viewport, accessibility mode, or interaction. Existing tests and review
  criteria still cover behavior and accessibility independently.
- Provider attachment URLs and descriptions are untrusted text. Existing
  neutralization remains necessary, and raw agent/provider content must not be
  written to logs or run events.

## Amendments

- **2026-12-06:** Softened decisions 5 and 6 so `POST /api/connections/:id/issues` and `POST /api/connections/:id/issues/draft` never block the owner with `422 VISUAL_EVIDENCE_INVALID`. AI drafting encourages `## Before and after` as an optional bonus for frontend items, and `createIssue` automatically appends a valid `## Before and after` capture template on publish for frontend work items that lack the section (when within GitHub's 65,536-character body limit). Decision 7 (PR completion-mode screenshot enforcement for agents) remains unchanged.
- **2026-12-07:** Added a bounded 1-shot automatic `@copilot` regression fixer in `recoverVisual()` for open GitHub-managed pull requests held on `VISUAL_EVIDENCE_INVALID` (reusing `run_effects` and `run_sessions` with `mention:visual-evidence:<pr>:<attempt>`, zero DB migration), registered `"Visual evidence needed"` status and pending item across the portal, and added an explicit `retry_visual_evidence` owner action (**Retry with Copilot**) alongside **Recheck** if the automated pass cannot produce valid screenshots.

## Follow-ups

Implementation updates the drafting specification and prompt, the work-item
format documentation, run instructions, readiness behavior, and architecture
cross-references. It adds no migration. If a future supported connector cannot
represent issue labels or pull-request image Markdown, it must map the same
policy to that platform's native taxonomy and fail with a capability-specific
precondition rather than silently weakening the rule.
