# Make dangling review findings visible and recoverable

## Problem

GitHub-managed review rounds are deliberately limited to two fix rounds. When
the final review returns findings, `githubPieces` marks the piece ready and the
run advances without another fix pass. The round and the latest verdict remain
in the run store, but the verdict's current fields do not identify findings
stably or say whether they were addressed, unaddressed or unknown. The
pass-limit decision is likewise represented only indirectly by round and
piece counters. As a result, the portal can show that a review requested
changes, but it cannot reliably say which last-pass findings are left over or
whether anything was submitted to resolve them.

Review artifacts already end in one fenced JSON verdict block, parsed by
`parseVerdict` and published through
`docs/plans/issue-<number>/reviews/piece-<piece>-round-<round>.md`. The
front-end does not parse those Markdown files directly: the server projects the
latest stored verdict through the `runDetail` TypeBox schema. The change will
extend this existing verdict shape rather than introduce frontmatter or a
second artifact format.

The existing `mention` path is also the correct write boundary. It creates one
ledger-backed `post_comment` effect, carries a stable subject and hidden
marker, avoids posting while another Copilot task is active, and retires a
session when a request fails. A dangling fix must use that mechanism so a
restart cannot repeat a mention.

## Goals

- Extend each new mention-review artifact with review identity, pass identity,
  stable finding ids, severity, description, optional location, finding status
  and a `passLimitReached` indicator, while accepting old verdicts unchanged.
- Project per-review finding status and dangling-fix outcome through the
  existing run-detail data instead of adding an owner action or a new normal
  phase.
- Run one bounded, internal dangling-review recovery step after all pieces
  finish their ordinary two-round review and before merge-readiness
  processing.
- Submit at most one concise `@copilot` mention per review, containing only
  that review's findings that are proven unaddressed, through the existing
  effect ledger and mention/session machinery.
- Record no-op, submitted, completed and failure outcomes without turning a
  mention refusal or provider error into failure of the whole run.
- Preserve the `runLimits.maxReviewRounds` value of 2 and every existing
  review-round behavior.
- Keep logs, activity and events free of review prose, prompts and provider
  transcripts; expose only bounded finding metadata needed by the owner.

## Non-goals

- Changing, removing or adding ordinary review rounds, or allowing the
  dangling pass to loop.
- Making the dangling pass user-triggerable or adding it to the Plan, Build,
  Review, Resolve conflicts or Merge stations.
- Replacing the existing mention review or native Copilot code review with a
  new review service.
- Treating a legacy finding's unknown status as automatically addressed or
  automatically unaddressed.
- Adding a new runtime, a runtime-name branch or a fallback between runtimes.
- Automatically merging or changing the explicit owner merge gate.
- Retrying a refused mention after the single dangling-fix attempt has been
  recorded, unless an explicit later configuration is designed and approved.
- Retaining full prompts, transcripts, provider response bodies or arbitrary
  malformed artifact text in the run store.

## Approach

### Version the existing verdict shape compatibly

Add optional metadata to the current verdict and finding TypeBox shapes and to
the corresponding TypeScript types. New reviews will be instructed to emit:

- `pieceId` and `pass` (one-based);
- `passLimitReached`, true only when a finding-bearing review is the final
  allowed review and no ordinary fix round remains;
- finding `id`, `description`, optional `location`, and `status`
  (`addressed`, `unaddressed` or `unknown`).

Keep the existing `path`, `line`, `summary` and `suggestion` fields valid, so
reviewers and persisted historical JSON continue to parse. New findings may
duplicate a legacy summary/location in the expanded canonical fields during a
transition, but the normalized server value will have one definition of
description and location for the run DTO. Missing new fields normalize to
`unknown`; they never make a valid old artifact fail. Invalid values in new
artifacts continue to produce the existing typed verdict problem rather than
throwing. The JSON block size and 20-finding bound remain unchanged.

The review prompt is parameterized with the piece id and current pass. It
tells the reviewer to assign stable ids, report the status of each finding
when evidence exists, and set the pass-limit field according to the current
pass. The normal `nextReviewStep` policy and the value of
`runLimits.maxReviewRounds` are not changed.

Persist the per-round dangling-fix state in the existing run-owned review
round record rather than create a parallel review model. A forward-only
migration adds bounded state fields for the hidden attempt and safe outcome.
`run-store` remains the only writer. The round record also retains the
normalized verdict, so a restart or legacy read can derive the same candidate
set without downloading artifact prose from GitHub again.

### Detect dangling findings and perform one hidden recovery

After `githubPieces` has no unsettled piece, insert an internal
`fixDanglingReviews` step before conflict resolution. It is not added to the
runtime capability list, run-action schema or `buildStations` phase list, and
it has no owner trigger. It reads all concluded rounds from the run store,
ordered by piece and pass.

For each finding, detection uses this precedence:

1. explicit `addressed` skips the finding;
2. explicit `unaddressed` is eligible when the review reached the pass limit;
3. legacy or `unknown` status is classified only from bounded later evidence,
   such as a subsequent review that records the same stable id as addressed,
   or a later review/artifact head that no longer reports a finding while its
   location changed. If evidence cannot classify it, it remains `unknown` and
   visible rather than being claimed fixed.

Only an eligible, non-submitted review generates a comment. The comment is
built by a dedicated neutralizing prompt function and contains the piece,
review pass, stable id, severity, description and optional location for only
the selected findings. Each review gets one effect/session subject based on
run, piece and pass; one review is handled at a time so the existing
active-session check cannot be bypassed.

The pass follows the resulting implementer session through the existing task
observer. A terminal success records `completed`; refusal, malformed/missing
review data, a terminal task failure, timeout or any other safe problem
records a bounded failure outcome and continues to the next review or to
merge-readiness. A missing or malformed review artifact is not reparsed
destructively and does not fail the run. If there are no eligible findings,
the round/run pass records `no_op` and continues immediately.

The effect subject and per-round state enforce idempotency independently:
restart reconciliation observes the already-attempted effect, an addressed
finding is omitted on rerun, and a submitted or failed review is never given
a second automatic attempt. The hidden step never calls ordinary
`requestFix`, so it cannot consume another review round or re-enter the
review loop.

```mermaid
flowchart TD
  review["Final ordinary review<br/>pass 2 of 2"] --> store["Normalize and persist<br/>piece, pass, finding status,<br/>passLimitReached"]
  store --> done["All pieces ready"]
  done --> scan["Hidden dangling-review pass<br/>scan concluded reviews"]
  scan --> classify{"Finding eligible?"}
  classify -->|addressed or no longer reported| skip["Skip finding"]
  classify -->|unknown without proof| unknown["Show unknown; no mention"]
  classify -->|unaddressed and pass limit reached| batch["Build one concise batch<br/>for that review"]
  batch --> effect{"Ledger subject already attempted?"}
  effect -->|yes| reconcile["Observe existing session/effect"]
  effect -->|no| mention["@copilot mention<br/>targeted findings only"]
  mention --> outcome["Record submitted, completed,<br/>failed or no-op"]
  skip --> outcome
  unknown --> outcome
  reconcile --> outcome
  outcome --> next{"More reviews?"}
  next -->|yes| scan
  next -->|no| conflicts["Existing merge-readiness<br/>and conflict stage"]
```

### Expose review and recovery state

Extend the `runDetail` schemas compatibly with optional review-pass
collections and optional dangling-fix state. Keep optional fields optional
for mixed-version reads and map absent historical values to unknown/no state
in the portal.

The detailed Pieces view will show the review pass and each finding's status,
including an explicit distinction among **Addressed**, **Unaddressed** and
**Unknown**. The existing latest-review row may continue to summarize verdict
and round, but each piece's expanded evidence must show dangling findings and
the hidden pass outcome. The pass stays out of the station list and ordinary
actions. Its progress is visible in the existing run evidence/activity area,
with safe labels such as `Dangling review fix: submitted`, `completed`,
`no findings` or `failed`. Compact run status should surface an aggregate
count or warning without becoming a new control.

The UI parser and model helpers will validate the optional fields rather than
assuming every response has the new shape. Legacy server payloads therefore
render with `Unknown` status and no dangling-fix outcome. Focused Svelte
browser tests cover both old and new payloads, including the hidden-pass
restriction and non-blocking error state. Before/after screenshots are
attached to the implementation pull request.

### Verification

Server tests will be colocated with `verdict`, review instructions, the
GitHub-managed pieces/orchestrator code and run reads. They will cover:

- new and legacy fenced verdict parsing, missing optional fields, invalid
  status values, zero findings and malformed/missing artifacts;
- pass-limit marking and preservation of the exact two-round limit;
- detection from explicit statuses and bounded later evidence, with unknown
  remaining unknown;
- no-op behavior, a single finding-targeted mention, and no duplicate mention
  after a rerun/restart;
- fully addressed reviews, failed mention/session outcomes, and continuation
  of the overall run;
- one run-detail projection per piece/review with safe problem metadata; and
- stable Svelte rendering for legacy and new API payloads.

After implementation, run the focused Vitest suites, `npm run check`, the
normal coverage command on pinned Node 24.22.3, and the affected browser-mode
or Playwright test. The implementation pieces may update tests and fixtures
already colocated with the touched modules; they must not weaken the 95%
thresholds.

## Risks and mitigations

- **A reviewer can invent finding text or ids.** Review text remains untrusted
  data, is length-bounded and is never inserted un-fenced into another
  `@copilot` request. The factory derives the piece and pass identity from its
  own round record as well as validating the artifact.
- **An unknown finding could be incorrectly called addressed.** Explicit
  statuses win; inference is limited to bounded, deterministic later evidence.
  Otherwise the status remains unknown and visible.
- **A restart could post twice.** The hidden attempt uses the existing
  attempt-aware effect subject and per-round durable state, and restart tests
  exercise an uncertain/already-confirmed comment.
- **The hidden pass could recreate the ordinary fix loop.** It reuses only the
  mention transport and session observer, never `nextReviewStep` or
  `requestFix`, and is bounded to one attempt per review.
- **Mention failure could stall the run.** The failure becomes a safe visible
  outcome with no blocker and the pass proceeds to other reviews and existing
  merge readiness.
- **Malformed reviews could expose raw content.** Parsing keeps the current
  typed error classes, DTO limits and safe note policy; raw Markdown/JSON and
  provider bodies do not enter events or activity.
- **Serial hidden mentions can add latency.** They run only after ordinary
  review completion, one bounded attempt at a time, and a review with no
  eligible findings performs no external write.
- **The user might mistake the hidden pass for a normal phase or retry.**
  `buildStations`, action availability and controls remain unchanged; only
  status/evidence is exposed.

## Pieces

```json
{
  "summary": "Extend the existing GitHub-managed review verdict without breaking legacy artifacts, add a bounded and idempotent hidden recovery step for final-pass unaddressed findings, expose its safe status in run detail, and document the lifecycle while preserving the two-round limit and owner merge gate.",
  "pieces": [
    {
      "id": "extend-review-schema",
      "title": "Extend compatible review artifacts and round status",
      "scope": "Extend the existing fenced verdict/finding types and TypeBox parser with optional pieceId, pass, passLimitReached, finding id, canonical description/location, and addressed/unaddressed/unknown status. Update the GitHub-managed review prompt so new artifacts populate the fields while old artifacts normalize missing fields to unknown and continue to parse. Add a run-store-owned, forward-only review-round extension for bounded dangling-fix state/outcome and project it through internal types. Add focused parser, prompt, migration, store and compatibility tests. Leave the ordinary two-round policy and portal unchanged.",
      "acceptanceChecks": [
        "New artifacts validate piece id, pass, stable finding id, severity, description, optional location, status and pass-limit state",
        "Legacy verdicts with no new fields still parse and every missing new finding status reads as unknown",
        "Malformed or oversized review blocks produce the existing typed problem and review zero-findings cases remain valid",
        "Review-round persistence/restoration retains dangling-fix state without raw prompt or transcript text",
        "runLimits.maxReviewRounds remains exactly 2 and nextReviewStep behavior is unchanged"
      ],
      "dependsOn": []
    },
    {
      "id": "run-dangling-fix",
      "title": "Run one hidden idempotent dangling-review fix",
      "scope": "Add a GitHub-managed hidden step after ordinary pieces are ready and before existing conflict/merge-readiness work. Scan every concluded generated review, classify addressed, unaddressed and unknown findings with bounded later evidence, and create one ledger-backed @copilot mention per eligible review containing only that review's unaddressed findings. Observe one resulting session attempt, record submitted/completed/no-op/failure in the round, never add another ordinary review round, and continue the run on mention or task failure. Use stable effect subjects and run-store state for restart idempotency; reuse the existing mention, neutralizer, task observer and effect ledger. Do not add a user action or visible station.",
      "acceptanceChecks": [
        "A pass-2 review with unaddressed findings yields exactly one mention listing only that review's eligible findings",
        "Fully addressed reviews and reviews with zero eligible findings produce no mention and record a no-op outcome",
        "Repeated advances or restarts do not duplicate a submitted, confirmed or failed dangling mention",
        "Legacy unknown findings remain visible as unknown unless bounded evidence proves another status",
        "Mention refusal, malformed/missing artifact data and implementer failure are surfaced safely without failing the run",
        "The hidden step does not consume a review round, expose an action, loop, or alter runLimits.maxReviewRounds"
      ],
      "dependsOn": [
        "extend-review-schema"
      ]
    },
    {
      "id": "show-dangling-findings",
      "title": "Show dangling findings and hidden recovery status",
      "scope": "Extend the shared runDetail schema and read projection with optional per-review metadata and hidden dangling-fix state/outcome. Update the run detail model and Pieces evidence to show each pass, addressed/unaddressed/unknown finding status, dangling aggregate and safe no-op/submitted/completed/failure outcome. Keep all new response fields optional for old payloads and keep the hidden pass absent from buildStations and owner-triggered controls. Add schema, model, compact-view and Svelte browser tests plus before/after screenshots in the pull request. Leave the backend dangling-fix orchestration and ordinary review controls unchanged.",
      "acceptanceChecks": [
        "A mixed or legacy run-detail payload parses and renders without throwing or losing existing verdict data",
        "Each piece shows its review pass and the correct addressed, unaddressed or unknown finding status",
        "The UI visibly distinguishes dangling findings from findings already addressed",
        "Hidden-pass submitted, completed, no-op and failed outcomes appear in existing run evidence without a normal station or action",
        "Existing retry-review and two-round controls continue to render and behave unchanged",
        "Browser screenshots in the PR show the before and after dangling-review state"
      ],
      "dependsOn": [
        "extend-review-schema",
        "run-dangling-fix"
      ]
    },
    {
      "id": "document-dangling-fix",
      "title": "Document and verify the dangling-review lifecycle",
      "scope": "Update only documentation directly affected by the implemented lifecycle: ADR 0012 and the GitHub-managed run spec, architecture overview, runtime capability/contract wording, data-model entry and S5/L1/M1 diagrams, plus the glossary's review/fix definitions. Record that the hidden pass is internal, single-attempt, effect-ledger-backed, failure-tolerant and not a third review round. Reconcile acceptance tests and run check, focused Vitest, browser and 95% coverage verification on pinned Node 24.22.3; report commands and results in the pull request. Do not change product behavior in this piece.",
      "acceptanceChecks": [
        "Docs and diagrams show the hidden pass after ordinary review and before merge-readiness without adding a station or runtime capability",
        "The documented verdict schema and backward-compatibility/idempotency rules match implementation and tests",
        "The glossary and existing ADR 0012 terminology use review round, fix pass and hidden pass consistently",
        "npm run check, focused tests and coverage pass on Node 24.22.3 and the PR records the evidence",
        "The implementation remains draft and the pull request description includes Closes #88"
      ],
      "dependsOn": [
        "show-dangling-findings"
      ]
    }
  ]
}
```
