# Copilot code review fallback for GitHub-managed runs

## Problem

A GitHub-managed run currently reviews each implemented piece by posting an `@copilot` mention, waiting for that task to write a verdict file, and feeding findings or failed checks into the existing fix pass. Once that review is clean, the piece is marked ready and, after all pieces are ready, the run becomes `ready_for_review`. This can miss findings that GitHub's native Copilot code review would report, because the `@copilot` review and Copilot code review are separate review mechanisms.

Issue #66 requires the native GitHub API review as a fallback inside the existing review process. It must run only after the standard mention review is clean, before merge readiness, and its findings must return to the same fix and re-review loop. A failed or unavailable API review must not hang the run: after its bounded wait, the default is to record a visible warning and continue with the existing review and merge policy.

## Goals

- Add a Copilot code review fallback to the GitHub-managed piece review flow, without adding a top-level run phase.
- Schedule the review through GitHub's Copilot code review REST endpoint as soon as the current `@copilot` mention review returns no findings, before the existing check/fix policy allows merge readiness.
- Poll through the existing GitHub port until the review completes, with a bounded timeout and bounded rate-limit backoff.
- Normalize the review's inline comments into the existing `Finding` and `Verdict` shapes, then use the existing fix-pass and mention-review path for any findings.
- Reuse the run's review-round limit. The fallback may not create an indefinite sequence of reviews and fixes.
- Make scheduling idempotent per pull-request head SHA and reconcile uncertain writes through the effect ledger.
- Continue to owner-controlled merge readiness when the API review is clean or skipped, but never merge automatically.
- Record safe `run_activity` entries for scheduled, pending, completed, skipped, timed-out and findings outcomes.
- Keep all orchestration in the GitHub-managed adapter. Factory-managed behavior remains unchanged.

## Non-goals

- Changing the `@copilot` review prompt, verdict file, task observation, or fix-pass behavior before the new fallback is needed.
- Enabling the fallback for factory-managed runs or changing BYOC behavior.
- Adding a feature flag, setting or runtime selector. ADR 0011 requires shipped capabilities to be on.
- Creating a new review phase, merge decision, portal screen or separate review queue.
- Automatically marking, approving or merging the pull request beyond the current owner-controlled behavior in ADR 0026.
- Storing review prose, prompts, transcripts, tokens or Copilot-internal text in the application event log.
- Introducing a second review findings parser or a parallel review state machine when the existing `Finding`, `Verdict`, round and fix logic can be reused.

## Approach

GitHub exposes the native operation as `POST /repos/{owner}/{repo}/pulls/{pull_number}/copilot-code-review` with API version `2026-03-10`. A `201` response identifies a pending review. A `409` means a review is already pending and therefore must be observed rather than requested again. Business unavailability and eligibility failures return `422`, actor refusal returns `403`, rate limiting returns `429`, and temporary service failure returns `503`. The implementation will encapsulate these provider details in the existing `GitHubPort`; the review orchestrator will consume a normalized result and will not construct GitHub URLs or inspect raw HTTP responses.

The port will also encapsulate the observation mechanism: list the pull request's reviews and review comments, identify Copilot's review on the captured head SHA, and return either pending, completed-with-findings, or completed-with-no-findings. Provider payloads remain schema-validated and untrusted review text becomes data only. The normalized findings are mapped to the existing `Finding` shape, with unavailable severity or location represented by the narrowest valid defaults already supported by the codebase rather than by a provider-specific model.

The run's review round record will own the durable API fallback state. It must record at least the captured head SHA, provider request/reference when available, status, first-request time, outcome reason and finding count. A forward-only timestamped migration is used; no merged migration is edited. The effect kind for requesting the native review is subject to the pull request and exact head SHA, so the same head cannot schedule a second request. Reconciliation confirms a request from GitHub observations or releases it only when a complete bounded observation proves that no request exists.

Inside `github-managed/pieces.ts`, a mention verdict with no findings reaches a new fallback step before `actOnVerdict` can make the piece ready. This is independent of pending or failed checks: the existing check/fix policy still runs after the fallback, and a fix request carries both API findings and any failed checks as it does today. The fallback is absent from the factory-managed `phases/reviewing.ts` path. A pending fallback holds the piece in review and the run worker polls it at its existing cadence. A clean result resumes the current completion/check path. Findings become a normal reviewed verdict and call the existing `requestFix`; the next head begins with the standard mention review again. The next mention verdict with no findings may invoke the API fallback for the new SHA.

The total fallback sequence shares `runLimits.maxReviewRounds`. A fallback review that needs a fix consumes a round exactly as a mention review with findings does. Once that budget is exhausted, the existing out-of-rounds behavior remains authoritative: the run records open findings and may reach `ready_for_review`, but no further fix or API review is scheduled. A clean API review never consumes a fix round.

Temporary scheduling failures follow short, bounded backoff while staying inside one review timeout. `409` is pending, not an error and not a request to post another review. `429` and `503` honour the provider wait while possible; the total wait remains bounded. On timeout, `422` eligibility/quota/unavailability, unsupported API payloads or ordinary provider failure, the adapter writes a warning such as `Copilot API review: skipped (<reason>); continuing to merge readiness` and makes the head's fallback terminally skipped. This fail-open policy is specific to the optional fallback. Existing global access-loss, cancellation and owner-action policies still apply, and an uncertain external effect still enters the normal ledger recovery path rather than a blind retry. A successful clean review or terminal skip is what opens the existing path to `ready_for_review`; explicit owner action is still required to merge.

```mermaid
flowchart TD
  mention["Standard @copilot review"] --> findings{"Mention findings or failed checks?"}
  findings -->|"yes"| fix["Existing fix pass"]
  fix --> moved["New head SHA"]
  moved --> mention
  findings -->|"no"| api["Request Copilot code review through GitHubPort"]
  api --> duplicate{"Same head already requested?"}
  duplicate -->|"yes"| observe["Observe pending/completed review"]
  duplicate -->|"no"| ledger["Ledger effect keyed by PR + head SHA"]
  ledger --> observe
  observe --> outcome{"API outcome"}
  outcome -->|"clean"| ready["Existing ready-for-review path"]
  outcome -->|"findings and round left"| fix
  outcome -->|"findings and no round left"| ready
  outcome -->|"error, unavailable or timeout"| warn["Record warning; fail open"]
  warn --> ready
  outcome -->|"pending"| observe
```

## Tests and verification

Port tests will mock the REST transport and verify the `2026-03-10` API version, request path and omitted `review_effort`, normalized `201`/`409`/`422`/`429`/`503` outcomes, Copilot review and comment filtering, head-SHA correlation, malformed payload rejection, and no accidental duplicate request.

Orchestration tests will extend `src/server/runs/github-managed/pieces.test.ts` with the fake GitHub port. They will prove that API review is not scheduled while a mention review has findings; a clean mention schedules exactly one API review; a clean API result allows piece completion; API findings enter the existing fix pass and restart with a mention review on the new head; the second fallback is allowed when budget remains; the limit prevents a further cycle; equal-SHA retries do not request twice; and timeout, rate limit, unavailable and API failure paths stop waiting with a visible warning and continue to merge readiness. Existing review, workflow, mark-ready and merge tests remain unchanged and pass.

Persistence and effect tests will cover the new migration, round-state round trip, deterministic effect subject, confirmation, pending `409`, lost response reconciliation, rate-limit deferral and stale-head invalidation. The implementation pieces will run their focused tests, then the repository's `npm run check`, `npm run build` and test suite. A reviewer should also verify that no production path outside `github-managed` invokes the port methods and that logs contain only counts and stable reason codes.

## Risks and mitigations

- **The PR already has an automatic Copilot review.** A request can return `409` even though the current task did not create it. Mitigation: treat `409` as pending and observe the review for the exact captured head; never immediately post again.
- **Copilot reviews are PR-wide while pieces are sequential.** A fallback can inspect cumulative work from completed and current pieces. Mitigation: trigger the fallback only for the current clean piece, route findings through that piece's existing fix pass, and always bind the result to the observed head.
- **Provider review text is untrusted.** Review prose could contain instructions or false findings. Mitigation: parse only the typed review-comment metadata needed for `Finding`, neutralize no text into privileged prompts beyond the existing fenced fix-pass path, and log counts/reason codes rather than review bodies.
- **A slow or missing review could stall merge readiness.** Mitigation: persist the first-request time, apply bounded polling/backoff and a terminal timeout, then use the documented fail-open policy.
- **An uncertain POST could be duplicated after restart.** Mitigation: reserve a head-SHA-specific effect, reconcile against existing pending/completed reviews, and never blind-retry an uncertain effect.
- **The head can move while a review is pending.** Mitigation: re-read the pull request, discard stale observations without applying their findings, and let the new head start from the mention review.
- **API semantics or payloads can change.** Mitigation: keep request, status, review and comment adaptation behind `GitHubPort`, and fail closed on validation within the adapter before applying the fallback's fail-open policy.
- **A new persisted field can drift from the store and migrations.** Mitigation: add one timestamped migration, register it in the migration list, extend strict store types and version/persistence tests, and update the container allowlist only if the implementation adds a new source path.
- **Open findings may remain at the round limit.** This already exists in the review policy. The API fallback must preserve that visible outcome and must not quietly restart the loop.

## ADR

See [adr.md](adr.md). The decision amends the implementation detail of ADR 0012's proposed review rules without changing the three-runtime contract or ADR 0026's explicit-owner merge requirement.

```json
{
  "summary": "Add a bounded, durable Copilot code review fallback inside GitHub-managed piece review. A clean @copilot review schedules one API review per head; its findings use the existing fix pass and return to @copilot review, while clean or unavailable/timeout outcomes continue through existing merge readiness with explicit warning activity. The plan isolates GitHub REST and review-observation details behind GitHubPort, persists the fallback as part of review rounds, and keeps every other runtime and automatic merging unchanged.",
  "pieces": [
    {
      "id": "api-review-foundation",
      "title": "Add typed GitHub API review access and durable round state",
      "scope": "Extend GitHubPort, the REST adapter, types, fake ports and a forward-only migration/store path for native Copilot code review. Normalize request, pending, completed, skipped and finding results; validate API 2026-03-10 payloads; identify Copilot reviews and inline comments by pull number and head SHA; add a deterministic request_copilot_review effect kind/subject and reconciliation support. Cover the endpoint, result mapping, persistence round trip and uncertain-request reconciliation in focused tests. Leave phase sequencing and merge gating to the next piece.",
      "acceptanceChecks": [
        "GitHubPort can request and observe native Copilot code review without leaking REST response details to orchestration.",
        "The request uses POST /repos/{owner}/{repo}/pulls/{pull_number}/copilot-code-review with X-GitHub-Api-Version 2026-03-10 and no review_effort override.",
        "The adapter normalizes 201, 409, 422, 429, 503 and malformed responses; review comments are schema validated and matched to the captured head SHA.",
        "A timestamped migration and run store persist fallback status, provider reference, timing, reason and finding count without editing a merged migration.",
        "The ledger subject is unique per pull request and head SHA, and reconciliation plus fake-port tests cover uncertain and duplicate requests."
      ],
      "dependsOn": []
    },
    {
      "id": "integrate-api-fallback",
      "title": "Integrate the fallback into GitHub-managed review rounds",
      "scope": "Extend github-managed/pieces.ts only, as soon as an @copilot mention verdict has no findings, to schedule and poll the native API review before the piece can become ready. Feed normalized findings through the existing fix mention and re-review flow, preserve the existing checks handling, return to the mention review after a head change, reuse runLimits.maxReviewRounds, stop on a bounded timeout, and fail open with safe activity warnings for unavailable, rate-limited or failed API review. Never run it for another work mode. Add sequencing, findings, clean, checks, limit, same-SHA, stale-head, timeout and API-error tests; preserve existing mark-ready and merge behavior.",
      "acceptanceChecks": [
        "A clean mention review schedules the API fallback, while a mention verdict with findings schedules only the existing fix pass.",
        "API findings use the same fix pass, consume the existing round budget, and cause the new head to return to the standard mention review before another fallback.",
        "A clean API review advances through the existing piece and run readiness path; one head SHA is never scheduled twice.",
        "Timeout, 422/429/503 or ordinary API failure records a clear warning and ends the optional fallback without hanging or automatically merging.",
        "The API review rounds are bounded by runLimits.maxReviewRounds and out-of-round findings remain visible.",
        "Focused tests cover sequencing, clean and findings paths, restart/idempotency, stale heads, limits, timeout and failure; existing review and merge tests pass."
      ],
      "dependsOn": [
        "api-review-foundation"
      ]
    },
    {
      "id": "document-review-fallback",
      "title": "Document the fallback behavior and failure policy",
      "scope": "Update the GitHub-managed ADR/spec, runtime capability overview and affected architecture diagrams or glossary entries to describe the mention-first, API-fallback sequence, bounded timeout and rounds, head-SHA idempotency, fail-open policy and owner-controlled merge gate. Reconcile older wording that presents Copilot code review as the only review mechanism. Add only directly related documentation changes and no UI redesign or behavior change.",
      "acceptanceChecks": [
        "The GitHub-managed runtime documentation clearly distinguishes the @copilot mention review from native Copilot code review fallback.",
        "The sequence, same-head deduplication, shared round limit and timeout/rate-limit/unavailable policy match the implemented code and tests.",
        "Documentation states that a skipped fallback warns and continues to existing merge readiness, while merging still requires an owner action under ADR 0026.",
        "Updated diagrams and terminology show the step without introducing a new phase or claiming it runs on another runtime.",
        "npm run check and npm run build remain clean after the implementation and documentation changes."
      ],
      "dependsOn": [
        "integrate-api-fallback"
      ]
    }
  ]
}
```
