---
status: proposed
date: 2026-12-06
supersedes: []
superseded_by: []
amends: ["0012", "0018", "0023"]
amended_by: []
---

# Recover final-pass dangling reviews without a third review round

## Context

- A GitHub-managed review is limited to two fix rounds. When the second
  review requests changes, the piece becomes ready with open findings and the
  run proceeds; no ordinary fix pass remains.
- Each mention review is published as a Markdown file ending in a fenced JSON
  verdict block. The current verdict records severity, path, line, summary
  and suggestion, but not a stable finding id, finding status or
  pass-limit-reached state.
- The portal receives the latest stored verdict through the run-detail API;
  it does not read review Markdown in the browser. Historical verdicts must
  therefore continue to satisfy the parser and shared API validation.
- `runDetail` already exposes piece evidence, sessions and activity. The
  visible run stations are a deliberate user-facing sequence and must not
  gain an owner-triggerable dangling-fix phase.
- GitHub-managed external writes use the effect ledger. The existing mention
  mechanism binds a request to a stable subject, hidden run/effect marker and
  session row, avoids concurrent Copilot sessions and reconciles uncertain
  comments.
- ADR 0012 requires one draft pull request and a two-fix-round review policy.
  ADR 0018 requires state changes to go through the run engine and every
  external write to use the effect ledger. ADR 0023 requires platform and
  agent text to be neutralized and finding text to remain untrusted when it
  reaches another agent.

The issue requires visibility and one automatic recovery opportunity, not a
new ordinary review phase or an unlimited remediation loop.

## Decision

1. The existing verdict artifact and fenced JSON schema are the review
   contract. New reviews add piece and pass identity, a `passLimitReached`
   indicator, and finding ids, canonical description/location and
   `addressed` / `unaddressed` / `unknown` status. All new fields are
   optional at the schema boundary for backward compatibility. Missing
   fields normalize to `unknown`; malformed present values still produce a
   typed review problem.
2. The reviewer prompt names the piece id and current one-based pass and
   requests stable finding ids. The factory validates factory-owned piece and
   pass identity against the round before persisting or projecting the
   normalized verdict.
3. `run_review_rounds` gains bounded dangling-fix attempt/outcome fields
   through a forward-only migration. The run store remains the single writer.
   Raw review Markdown, prompts, provider bodies and transcripts are not
   copied into those fields.
4. A hidden `fixDanglingReviews` step runs after every ordinary piece is
   settled and before the existing conflict and merge-readiness path. It is a
   GitHub-managed implementation detail, not a runtime capability, owner
   action, review round or run station.
5. A finding is eligible only when it is explicitly unaddressed and belongs
   to a pass-limit review, or bounded later evidence proves that a legacy or
   unknown finding remains. Explicit addressed status wins. Evidence that
   cannot distinguish addressed from unaddressed leaves the finding unknown
   and visible.
6. Eligible findings are grouped by review. Each group produces at most one
   targeted `@copilot` comment listing the factory-derived piece and pass plus
   only that group's selected finding metadata. The factory calls a dedicated
   neutralizing prompt builder and uses the existing review-finding untrusted
   fence.
7. The hidden attempt is subject to the existing `mention` and effect-ledger
   flow. Its subject is stable for a run, piece and review pass, and its
   per-round durable state is updated before and after each observable
   outcome. A restart observes an attempted or confirmed effect rather than
   posting another comment.
8. A hidden attempt has one automatic opportunity per review. It is never
   rescheduled by a generic retry or invoked through `requestFix`; it therefore
   cannot enter the ordinary review loop or change `maxReviewRounds`.
9. No eligible findings records a no-op without an external effect. Submitted
   work is followed through the existing task/session observer. Terminal
   success records completed. A refused comment, missing/malformed artifact,
   session failure or timeout records a bounded visible problem, but advances
   the run to the next review or normal merge-readiness path.
10. Run detail exposes optional review-pass/finding and dangling-fix status
    fields. The portal treats absent fields as historical unknown state. The
    detailed piece evidence and compact run summary display the state, while
    the station list and action controls remain unchanged.
11. The pass's activity labels contain only safe metadata and counts. Finding
    descriptions and suggestions remain bounded run-detail data; neither they
    nor provider text are placed in run events, logs or activity labels.

## Alternatives considered

### Add a third normal fix round

Rejected. It directly changes the two-pass policy that issue #88 explicitly
leaves out of scope and can turn one exception into a longer unbounded review
loop.

### Add a user-visible retry phase

Rejected. The recovery is automatic and should not compete with the existing
owner actions or phase sequence. The portal needs visibility, not another
station or launch control.

### Mention every latest finding whenever reviews finish

Rejected. It can resend findings that were already addressed or submitted and
can include unrelated findings from other pieces. Stable ids, pass scoping
and explicit per-review subjects are required for safe idempotency and a
targeted request.

### Parse and repair review Markdown again in the frontend

Rejected. The browser currently validates server-projected run detail, not
repository files. Reintroducing a second parser would duplicate validation,
trust rules and compatibility behavior, and the browser has no guaranteed
GitHub file access.

### Create a separate dangling-reviews table

Rejected. A dangling pass belongs to a particular persisted review round,
and the round already owns its verdict and attempt. Adding columns avoids two
parallel representations while keeping the run store as the one owner.

### Retry failed dangling mentions until they succeed

Rejected. The requirement bounds each review to one attempt, and repeated
provider errors could hold a run forever or duplicate an uncertain write.
The effect ledger retains the existing recovery semantics, while an ordinary
attempt failure becomes a visible non-fatal outcome.

### Treat unknown findings as unaddressed

Rejected. This makes old artifacts look actionable without evidence and can
cause Copilot to repair stale or malformed reports. Unknown stays explicit;
only proven unaddressed findings receive a comment.

## Consequences

### Positive

- Final-pass findings no longer disappear behind only an aggregate open count.
- New and legacy verdicts share one parser, one store representation and one
  run-detail projection.
- A final targeted remediation is restart-safe without re-entering review or
  changing the two-round limit.
- Mention failures remain observable without turning merge readiness into a
  hard failure.
- The normal phase controls and explicit owner merge gate stay unchanged.

### Costs and risks

- The review schema, run-round persistence and run-detail DTO gain bounded
  fields, requiring migration and compatibility tests.
- Determining an old finding's status from later evidence is intentionally
  conservative; some legacy items remain unknown and receive no automatic
  mention.
- A hidden Copilot request can still be semantically ineffective even when the
  task completes. This design reports the attempt, not a claim that the code
  is correct.
- One serial hidden attempt per review can add latency after normal review.
  The no-op path avoids an external call when nothing qualifies.
- Review finding text remains untrusted agent/platform data. The mention
  builder and tests must prove inert fencing, neutralization and size bounds.

## Follow-ups

- Update ADR 0012's review decision, the GitHub-managed runtime specification,
  runtime capability wording, data model, S5/L1/M1 diagrams and architecture
  overview to show the hidden non-phase step.
- Add the compatible schema parser, run-store migration, dangling detector and
  session/outcome tests before exposing UI state.
- Add browser coverage for old responses, unaddressed and unknown findings,
  no-op/completed/failure outcomes and the absence of a hidden station or
  action.
- Add before/after screenshots to the implementation pull request and record
  check, test and coverage evidence there.
- Keep "Closes #88" in the draft pull request description.
