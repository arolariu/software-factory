---
status: proposed
date: 2026-12-04
supersedes: []
superseded_by: []
amends: [0012]
amended_by: []
---

# Use Copilot code review as a bounded fallback after clean mention reviews

GitHub-managed runs use GitHub's Copilot code review REST API after the standard `@copilot` mention review is clean and before the piece can reach the existing ready-for-review path. Findings enter the existing fix pass and review round, while a clean, unavailable or timed-out fallback advances under the existing merge gate with a visible safe status. The implementation is durable and idempotent by pull-request head SHA, uses the existing review limit, and does not run on another runtime or merge automatically.

## Context

Issue #66 asks for a second review mechanism so findings missed by the current mention-driven review are caught before merge. The current implementation in `src/server/runs/github-managed/pieces.ts` implements each plan piece in the run's one draft pull request, asks `@copilot` to review it into a verdict file, applies `src/server/runs/review-policy.ts`, and uses an `@copilot` fix pass. It records at most `runLimits.maxReviewRounds` fix rounds and transitions the run to `ready_for_review` after every piece is ready.

ADR 0012 already names Copilot code review and a `request_copilot_review` effect, but its older proposed shape described native code review as the review mechanism. The current implementation instead uses mention-driven review files, and issue #66 defines native code review as a fallback rather than a replacement. ADR 0026 permits only an explicit owner merge operation; this decision does not authorize automatic merge. ADR 0010 permits exactly three runtimes and requires capabilities to vary inside adapters rather than by adding a new runtime. ADR 0011 disallows a feature flag for shipped functionality.

GitHub documents the native operation at `POST /repos/{owner}/{repo}/pulls/{pull_number}/copilot-code-review` using API version `2026-03-10` (checked 2026-12-04). A request returns `201 PENDING`; a pending request returns `409`. Eligibility, quota and licensing denials return stable `422` business reasons; actor refusal is `403`, rate limiting is `429`, and temporary service failure is `503`. A completed review and its inline comments are read through GitHub's pull request review resources. The API takes no review topics, so findings from the fallback can be fixed by the existing mention pass that already carries Software Factory's topics.

## Decision

1. Copilot code review MUST be a step inside the GitHub-managed piece review process, not a new run phase and not a separate portal workflow.
2. The standard `@copilot` mention review remains first. The factory MUST NOT schedule the fallback while that review has findings.
3. A mention review with no findings MUST schedule the fallback once for the pull request's current head before the piece becomes ready, including while checks are pending or failed. The existing check/fix policy still applies after the fallback, and any fix pass carries both API findings and failed checks. The factory MUST capture the head SHA and MUST ignore a review result for a different or superseded head.
4. The GitHub request, status observation, review-comment filtering and error classification MUST stay behind `GitHubPort`. The orchestration layer MUST use normalized typed results and the existing owner grant; it MUST NOT create credentials, token values, raw GitHub URLs or provider-specific parsing.
5. The fallback request MUST be an effect with a deterministic subject containing the pull request and head SHA. One head MUST have at most one factory-scheduled review request. `409` means an upstream request is pending and MUST be observed rather than duplicated.
6. The factory MUST persist the captured head, provider reference when returned, status, start time, terminal reason and finding count with the review round. A forward-only migration owns any new columns or table, and an uncertain request MUST reconcile before another write is attempted.
7. The factory MUST poll through the existing worker cadence with a bounded timeout. `429` and `503` MAY back off within that bound and MUST honor provider retry information where available. The poll loop MUST terminate even when GitHub keeps returning pending or retryable failures.
8. Completed API findings MUST be normalized into the existing `Finding` and `Verdict` model and sent through the existing fix pass. After the implementer changes the head, the next review MUST begin with the standard mention review; that clean result MAY trigger the fallback for the new head.
9. The API fallback MUST share `runLimits.maxReviewRounds` with the existing fix/re-review budget. A clean API review consumes no fix round; a findings result followed by a fix consumes one. The factory MUST NOT schedule another fix or API fallback after that budget is exhausted.
10. A clean API review MUST use the existing piece-completion path. Eligibility or quota denial (`422`), actor refusal (`403`), unsupported review, ordinary API/provider failure, exhausted bounded retries or timeout MUST record a safe activity warning and make that head's fallback terminally skipped so it proceeds to existing readiness logic. This fail-open behavior is limited to the optional API fallback.
11. Authentication revocation, account mismatch, cancellation, uncertain-effect recovery and other run-wide policies MUST continue to use their established engine behavior. The fallback MUST NOT convert them into a blind retry or automatic merge.
12. Activity and run status MAY show generic labels and counts such as `Copilot API review: scheduled`, `Copilot API review: completed, N findings`, and `Copilot API review: skipped (TIMEOUT)`. They MUST NOT contain prompts, tokens, credentials, transcripts or review-comment bodies.
13. Only the GitHub-managed adapter MAY invoke this fallback. It MUST be absent from factory-managed and BYOC orchestration, and it MUST preserve ADR 0026's explicit owner click for marking/merging through the ledger.

## Considered options

- **Mention review first, Copilot code review as a fallback.** Chosen. It preserves the requested sequencing and existing mention/fix behavior while adding an independent reviewer before merge readiness.
- **Replace mention review with Copilot code review.** Rejected. It would change existing behavior, review-file discovery and the existing review/fix flow, contrary to the issue scope.
- **Run both review mechanisms concurrently.** Rejected. It would violate the requirement that the API review wait until mention findings are exhausted, and could create duplicate or conflicting fixes on one head.
- **Add a separate API review phase and portal station.** Rejected. The issue explicitly keeps the step in the review process, and a new phase would complicate one-runtime behavior and the shared run state machine.
- **Block merge readiness whenever the API is unavailable.** Rejected as the default because Copilot review is an additional mechanism, the issue defines fail-open behavior, and hard-blocking would make quota or GitHub outages stop otherwise completed work.
- **Always continue after any error, including auth or ledger uncertainty.** Rejected. Run-wide grant loss, cancellation and uncertain external effects already have durable policies; converting them to skipped reviews could hide unsafe or unreconciled state.
- **Request `copilot-pull-request-reviewer[bot]` through the requested-reviewers API.** Rejected. GitHub provides a dedicated Copilot code review endpoint with `PENDING` and stable failure reasons, so the dedicated operation is the narrower and more explicit contract.
- **Store the API review only in process memory.** Rejected. A restart could lose the pending request, post the review again, or hang the run indefinitely.

## Consequences

- **Good:** GitHub-managed runs gain a second independent review before owner merge without changing the owner workflow or the other runtimes.
- **Good:** Existing finding normalization, fix mentions, re-review sequencing, workflow checks and review limits remain the single implementation path.
- **Good:** Head-scoped ledger subjects and persisted state make crash recovery and duplicate prevention testable.
- **Cost:** The GitHub adapter gains review and review-comment reads, plus one forwarded migration and additional polling while a review is pending.
- **Cost:** A slow API review can delay readiness up to the bounded review timeout; fail-open then permits the run to continue.
- **Risk:** A `409` may represent GitHub's automatically requested review rather than Software Factory's request. The adapter therefore observes a Copilot review on the captured head instead of treating `409` as confirmed completion.
- **Risk:** Copilot review is pull-request-wide while pieces are sequential. Findings are routed through the current clean piece's fix pass, and a changed head always restarts the standard mention-first sequence.
- **Security:** Review comments are untrusted data. The factory stores only normalized finding fields and safe counts/reasons, uses the existing neutralized fix-pass fence, and never logs prompts, tokens or review bodies.
- **Follow-up:** The implementation updates the GitHub-managed runtime spec, ADR 0012's review description and the runtime capability/architecture diagrams alongside the code and tests from issue #66.

## Diagrams

```mermaid
sequenceDiagram
  participant Engine as GitHub-managed piece phase
  participant Mention as @copilot reviewer
  participant Port as GitHubPort
  participant GitHub as GitHub API
  participant Merge as Ready-for-review gate
  Engine->>Mention: Request standard review
  Mention-->>Engine: Clean verdict
  Engine->>Port: Schedule Copilot code review(head SHA)
  Port->>GitHub: POST copilot-code-review
  GitHub-->>Port: 201 PENDING or 409 pending
  loop Existing cadence, bounded timeout
    Port->>GitHub: Observe review and inline comments for head
    GitHub-->>Port: Pending or completed
  end
  alt Clean
    Port-->>Engine: No findings
    Engine->>Merge: Existing readiness path
  else Findings and budget remains
    Port-->>Engine: Normalized findings
    Engine->>Mention: Existing fix pass
    Mention-->>Engine: New head
    Engine->>Mention: Start standard review again
  else Unavailable or timeout
    Port-->>Engine: Terminal skip reason
    Engine->>Merge: Warning; existing readiness path
  end
```

## Amendments

- 2026-12-04: Initial proposed amendment for issue #66.

## References

- Issue #66: Add GitHub API Copilot review session fallback after `@copilot` mention reviews in PR runs.
- [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md)
- [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md)
- [ADR 0012](../../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md)
- [ADR 0026](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md)
- [GitHub-managed runtime spec](../../superpowers/specs/2026-11-29-github-managed-runtime-design.md)
- [Runtime capability matrix](../../architecture/runtime-capability-matrix.md)
- [GitHub REST: Copilot code review](https://docs.github.com/en/rest/pulls/copilot-code-review), checked 2026-12-04.
