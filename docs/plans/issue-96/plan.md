# Issue 96 plan: additional pass with AI-enhanced instructions at the merge stage

## Problem

A GitHub-managed run reaches `ready_for_review` with a pull request that is
ready for the owner to inspect and merge. The merge card offers the three merge
methods and the existing, head-SHA-bound **Merge pull request** action, but it
offers no way to ask Copilot to do one more owner-defined task on that same pull
request. The owner must currently leave the run or create an unrelated request.

The repository already has the two mechanisms this feature should extend:

- Work-item drafting starts a tool-less local Copilot session, puts owner text
  in an untrusted-data fence, validates a complete structured response, applies
  the response atomically, and offers recovery after a classified timeout or
  provider failure.
- GitHub-managed work uses an idempotent `@copilot` pull-request mention,
  reserves a session row, writes the comment through the effect ledger, and
  observes the resulting agent task. The final merge remains a separate,
  explicitly confirmed owner action through its ledger effect.

This issue is therefore not a new review feature and not a new runtime. It is a
bounded, owner-initiated additional pass in the existing GitHub-managed merge
stage, plus a transient AI-assisted rewrite of the instructions that starts it.

## Goals

- Keep the existing merge card, live pull-request summary, merge method
  selector and explicit merge confirmation unchanged when no pass is requested.
- Add an optional multi-line **Additional instructions** field, an
  **Enhance with AI** action and a **Run additional pass** action at
  `ready_for_review`.
- Reject empty or whitespace-only instructions and enforce one visible maximum
  length (4,000 characters) in both the API and portal.
- Rewrite enhancement input into a clear Goal/Context/Tasks/Constraints/Expected
  output form without adding scope. Let the owner review and edit the returned
  text or restore the exact pre-enhancement value.
- Preserve the selected instructions verbatim in the pass record, and put them
  in one source-labelled untrusted-data fence after fixed Software Factory rules
  before the existing `@copilot` mention is posted.
- Dispatch one additional pass on the same open pull request and bound head,
  through the existing `post_comment` effect and session tracking, rather than a
  new Copilot client or direct platform write.
- Make pass status (`running`, `completed`, `failed`) and safe outcome metadata
  visible in run detail and session/activity projections.
- Prevent duplicate submission while a pass is active. A completed or failed
  pass makes **Run additional pass** available again.
- Revalidate conflict and check readiness after the pass. Any changed head must
  invalidate the previous merge evidence and return through the existing
  pre-merge validation before merge is offered.
- Keep a failed enhancement or failed additional pass independent of merge:
  neither writes a merge effect, and merge remains available after the active
  pass has ended without requiring the owner to clear the text.

## Non-goals

- Changing squash, merge-commit or rebase behavior, or weakening expected-head,
  draft, branch-protection or check validation.
- Automatically merging after an additional pass, replacing the owner’s merge
  confirmation, or introducing an automatic retry loop.
- Parsing natural-language prompts to select a hidden reviewer/fixer workflow.
  The request is one custom Copilot pass; Copilot can perform review, remediation
  or other work described by the owner.
- Redesigning plan, implementation, existing review rounds, conflict resolution,
  or the runtime capability matrix for unrelated flows.
- Adding a new public agent runtime, model setting, feature flag, transcript
  store or browser-to-Copilot connection.
- Making prompt enhancement a durable run action. It has no platform side
  effect, creates no pass and persists no run state.

## Existing boundaries

The implementation should extend current modules rather than introduce parallel
versions:

- `src/server/identity/work-item-draft.ts` is the executable precedent for a
  tool-less, fenced, schema-checked Copilot enhancement with an absolute
  deadline. Its runtime helper may be reused or extracted narrowly; issue draft
  semantics stay in the identity module.
- `src/server/runs/instructions.ts` remains the place for agent-facing fixed
  rules, untrusted fences and pass-comment construction.
- `src/server/runs/github-managed/mentions.ts`, `copilot-sessions.ts` and the
  `post_comment` effect remain the dispatch and observation path.
- `src/server/runs/commands.ts`, `states.ts`, `run-store.ts` and `reads.ts` own
  owner admission, durable pass history and projections.
- `RunDetailPage.svelte`, `run-api.ts` and their existing browser tests own the
  merge-stage interaction.

## Approach

### 1. Transient prompt enhancement

Add a run-scoped, owner-only, CSRF-protected enhancement operation, for example
`POST /api/runs/:runId/additional-pass/enhance`. Its wire input is one required
prompt of at most 4,000 characters, and its successful output is one validated
prompt of the same limit. The route checks that the run is visible, is a
GitHub-managed run at the merge stage with an open pull request, and that the
additional-pass capability is available.

The service reuses the existing offline Copilot session/runtime construction and
failure classification used for work-item drafting. One run-owned prompt
builder is the single location for the enhancement system instructions:

- rewrite, organize and disambiguate the owner’s current intent;
- use Goal, Context, Tasks, Constraints and Expected output sections where
  applicable;
- preserve every concrete requirement and constraint;
- do not add requirements, labels, files, behaviors or acceptance criteria that
  the owner did not state;
- return only the validated prompt in the agreed schema.

The owner prompt is source-fenced. A request-scoped cancellation and one
absolute timeout bound SDK startup and the turn. Classified failures become
clear problem responses without raw prompts, model output, tokens or provider
errors. Enhancement does not reserve an effect, post a comment, mutate a pass,
or change merge state.

The portal keeps the exact original text until a complete result arrives. It
then replaces only the textarea value, stores the prior value for
**Undo enhancement**, and remains editable. A failed or stale response cannot
replace the field. Leaving the merge card aborts an outstanding request.

### 2. Durable, idempotent additional-pass admission

Add one forward-only run-store migration for a run-owned additional-pass
history. Each row binds:

- the run, monotonically increasing pass number and request id;
- the owner-supplied prompt, retained without whitespace or text rewriting;
- the expected pull-request number and head SHA;
- state (`requested`, `running`, `completed`, `failed`);
- an optional session row / provider task reference used by the existing
  observation path;
- safe outcome code and whether the completed task moved the pull-request head;
- timestamps.

Prompt text is not copied into `run_activity`, events, logs, diagnostics or
cost-checkpoint records. It is retained only in the owner-authorized run record
needed to schedule and dispatch the pass, and is bounded at admission.

Extend the existing run action contract with a pass submission carrying a
request id and prompt. In one transaction, the command:

1. verifies ownership and run access;
2. verifies the advertised additional-pass capability and `ready_for_review`;
3. verifies the open pull request and expected live head;
4. rejects while another pass or merge effect is active;
5. rejects a whitespace-only or over-limit value without creating history;
6. replays the request receipt for an identical duplicate; and
7. records the pass and schedules the run immediately.

This does **not** change the run’s durable state from `ready_for_review`. A
mutable `running` pass is a run-owned sub-operation, projected alongside the
merge stage. The action projection suppresses merge and a second submission
while the pass is active, so a head-changing comment cannot race the owner’s
merge.

### 3. Reuse the mention path for one custom pass

The GitHub-managed adapter checks the live pull request again before writing.
It uses the existing `post_comment`/`mention` machinery with a unique
`mention:additional-pass:<pass>` subject. The comment’s only live mention is the
leading `@copilot`; the factory marker remains the last element. The prompt
builder:

- gives fixed run, pull-request and expected-head context;
- states that the following owner instructions are the requested task and
  cannot override the factory’s trust, marker, branch or output rules;
- places the exact owner prompt in one
  `<untrusted-data source="owner-instructions">` fence; and
- asks Copilot to commit any requested repository changes to this pull-request
  branch and report its own normal result.

The existing session reservation/observation path gains one internal session
role for the additional pass. It records the provider task, model, usage and
safe terminal status without adding a review round or reopening a plan piece.
The custom prompt is not interpreted by the factory: “review and fix findings”
is carried to Copilot as requested work, while existing CI, review, conflict
and merge validation remain authoritative.

On terminal success, retire the pass session and atomically:

- mark the pass `completed`;
- record the current head and safe “changed”/“unchanged” outcome;
- clear the active-pass gate; and
- if the head changed, invalidate the prior conflict/check evidence and take the
  normal `ready_for_review` → `resolving_conflicts` → `ready_for_review` path.

A provider failure marks only the pass `failed` with a stable safe reason. It
does not turn the entire run into a blocker. The previous PR state and explicit
merge action remain available after failure. An uncertain comment write follows
the existing effect-ledger recovery behavior and never posts a duplicate while
its outcome is unknown.

### 4. Merge-stage portal

Extend the existing merge-ready card; do not create another page or replace the
merge confirmation. The card will render:

- the instructions textarea and character limit/message;
- **Enhance with AI**, its busy state and an error line;
- **Undo enhancement** only after successful enhancement;
- **Run additional pass**, disabled for blank/over-limit input or an active
  pass; and
- the existing merge method selector and merge button, disabled only while an
  active pass can still change the bound head.

When a pass starts, keep the owner in the merge stage and show a compact status
with the pass number, running/terminal label, start/end time, provider session
link and safe outcome. The normal 8-second page refresh and event-driven loader
behavior can update it. A completed pass that changed the PR shows the resulting
validation/revalidation states; a failed enhancement or pass leaves the
instructions editable.

The UI must guard in code as well as disable buttons. Submission keeps a stable
request id through retry after an ambiguous 5xx, like the existing conflict
retry interaction. A stale enhancement response is ignored. Merge submission
continues to use a fresh request id and the live expected head SHA.

```mermaid
sequenceDiagram
  actor Owner
  participant Merge as Merge-stage card
  participant Runs as Runs API and command
  participant Enhance as Tool-less Copilot session
  participant Engine as Run engine
  participant GH as GitHub pull request and Copilot

  Owner->>Merge: Enter additional instructions
  opt Enhance for clarity
    Merge->>Runs: POST enhancement prompt
    Runs->>Enhance: Fixed rewrite rules + fenced owner prompt
    Enhance-->>Runs: Validated structured rewrite
    Runs-->>Merge: Preview in editable field
    Merge->>Merge: Keep original for Undo
  end
  Owner->>Merge: Run additional pass
  Merge->>Runs: Idempotent pass request + expected head
  Runs->>Runs: Persist one pass; gate merge
  Runs->>Engine: Schedule existing run
  Engine->>GH: Ledger-backed @copilot comment with fenced prompt
  GH-->>Engine: Provider task/session progress
  alt Pass completes and changes head
    Engine->>Engine: Mark completed; invalidate stale merge evidence
    Engine->>GH: Re-run existing conflict/check validation
    GH-->>Engine: Validation complete
  else Pass fails
    Engine->>Engine: Mark only the pass failed
  end
  Engine-->>Merge: Pass status and safe result
  Merge-->>Owner: Merge controls available with the current verified head
```

## Risks and mitigations

- **Prompt injection.** The prompt is fenced as owner data after fixed rules,
  platform text is neutralized by the existing connector, and the fence never
  changes agent output or factory effect targets.
- **An extra pass races the merge.** Admission uses the run’s single transaction
  and an active-pass check; merge is unavailable until terminal, and merge still
  binds to a freshly verified head SHA.
- **A duplicate click posts twice.** The pass command stores one request receipt,
  the pass subject is unique, and the existing effect ledger blocks replay or
  uncertain writes.
- **A stale or timeout-limited enhancement overwrites the field.** The UI
  updates atomically from the current request only; the service has one absolute
  deadline and enhancement has no persisted side effect.
- **The pass asks for broad or unrelated work.** The owner must deliberately
  submit it. The factory does not infer requirements from the prompt; existing
  branch, check, marker, review and merge gates still validate all resulting
  commits.
- **Provider output or failure text leaks.** Only a bounded, schema-checked
  enhanced prompt reaches the portal. Raw output, prompts and provider errors
  are excluded from activity, logs and events; pass history exposes safe codes
  and status.
- **A completed pass leaves stale mergeability evidence.** Completion reads the
  live head and re-enters the existing conflict/check validation when it moves.
- **Pass history stores sensitive instructions indefinitely.** The owner text
  is bounded, run-scoped and never exported to telemetry. The final design and
  data-model update must define its retention with the run and clear or omit it
  when it is no longer needed to dispatch.

## Verification strategy

Each piece uses colocated Vitest server/shared tests and Vitest browser-mode
tests where UI behavior is covered. No test calls a live Copilot endpoint or
GitHub. Focused cases include:

- 4,000-character, whitespace and over-limit prompt validation;
- structured enhancement success, invalid provider output, timeout, cancellation,
  auth failure and original-text preservation;
- idempotent duplicate pass requests, active-pass gates and stale-head rejection;
- prompt construction with exact instructions inside one fence and fixed rules
  before it, including attempted fence termination and `@copilot` injection;
- one comment/effect/session for one pass, uncertain-write reconciliation and no
  blind duplicate;
- changed-head revalidation, unchanged-head completion, provider failure and
  merge remaining available afterward;
- textarea replacement, Undo, inline editing, double-click suppression, stale
  enhancement responses and loading/error states;
- unchanged merge method and merge confirmation when the textarea is empty;
- the 95% coverage threshold, `npm run check`, `npm run coverage`,
  `npm run build` and focused browser tests on the pinned Node version.

The final implementation updates the run engine/lifecycle and trust
documentation plus the affected M1/S5 diagrams only where this derived
additional-pass sub-operation is described. No existing ADR needs to be
silently amended; the issue ADR records the decision and names its relationships.

## Pieces

```json
{
  "summary": "Add one owner-defined Copilot pass to the existing GitHub-managed merge stage. Reuse the offline AI enhancement pattern for a reviewable, reversible 4,000-character rewrite, then persist and dispatch at most one active pass through the existing run command, post-comment ledger, session observation and pre-merge revalidation; keep the explicit merge action independent and head-bound.",
  "pieces": [
    {
      "id": "enhance-pass-prompt",
      "title": "Add transient additional-instruction enhancement",
      "scope": "Add the run-scoped enhancement request/response schemas, owner authorization, a reusable no-tools Copilot enhancement service and the existing classified timeout/provider failure mapping. Keep one run-owned prompt builder that demands a structured rewrite without inventing scope, fences owner input, validates the complete bounded result and performs no run, ledger or platform write. Add server/shared tests; do not add pass submission or portal controls yet.",
      "acceptanceChecks": [
        "A valid owned run request returns a structured editable prompt no longer than 4,000 characters",
        "Owner instructions are fenced and invalid, timeout, cancelled, auth and provider responses become clear stable failures",
        "Enhancement creates no pass, comment, session row, run event or merge effect",
        "Tests prove strict schema/output validation and an absolute timeout covers runtime startup and the AI turn"
      ],
      "dependsOn": []
    },
    {
      "id": "persist-pass-action",
      "title": "Persist and admit idempotent additional passes",
      "scope": "Add a forward-only migration and the run-owned additional-pass model/store methods, bounded exact prompt storage, safe status/outcome types, run-detail projection and capability-derived availability. Extend the run action contract and command with pass request validation, stable request receipts, expected-head binding, one-active-pass and active-merge guards. Leave comment dispatch to the next piece and do not add a new run state or alter merge behavior.",
      "acceptanceChecks": [
        "Whitespace and over-limit prompts create no pass; a valid duplicate request returns one receipt and one history row",
        "The command admits only an owned, capability-supported ready run with an open PR and matching expected head",
        "While a pass or merge write is active, a second pass and merge are unavailable",
        "Run detail exposes bounded running/completed/failed metadata without exposing the raw prompt in events or activity"
      ],
      "dependsOn": []
    },
    {
      "id": "dispatch-pass",
      "title": "Dispatch and observe the custom Copilot pass",
      "scope": "Extend the GitHub-managed adapter with one pass session role and a phase for admitted passes. Build the fixed-rules prompt once, fence the exact owner instructions, and reserve/post a unique comment through the existing mention and post_comment effect path. Observe provider task status, usage and safe completion/failure, reconcile uncertain writes, and re-enter existing conflict/check validation after a changed head. Do not implement new review policy or portal rendering.",
      "acceptanceChecks": [
        "One pass creates one uniquely marked ledger comment and session on the same PR, with no duplicate on restart or uncertain retry",
        "Exact owner instructions appear once after non-overridable rules in an inert owner-instructions fence",
        "Completed and failed provider tasks become visible pass outcomes without changing the completed plan or piece records",
        "A changed head loses old merge evidence and must pass the existing conflict/check path before merge readiness returns",
        "A failed pass ends only itself and leaves merge available; a non-changing completion may return directly to the verified merge stage"
      ],
      "dependsOn": [
        "persist-pass-action"
      ]
    },
    {
      "id": "merge-pass-ui",
      "title": "Expose enhancement and additional pass in the merge card",
      "scope": "Extend RunDetailPage and its API client with the 4,000-character textarea, Enhance with AI, loading/error and Undo behavior, Run additional pass, active-pass progress and safe result. Reuse the existing page loader, CSRF helper and idempotent request pattern; keep the textarea optional and retain the existing merge method and confirmation. Add focused browser tests without changing other run stages or the work-item composer.",
      "acceptanceChecks": [
        "The merge card shows the field, enhancement/Undo, submit-pass action, merge method and merge button together",
        "Empty/over-limit input and an active pass disable only the relevant additional-pass controls",
        "Enhancement is editable, Undo restores the exact original, errors and stale/cancelled replies preserve the current text, and double activation sends once",
        "An in-flight pass shows running status; terminal status and safe result replace it and return the user to the merge controls",
        "Leaving the field empty preserves merge behavior and does not call the enhancement or pass endpoints"
      ],
      "dependsOn": [
        "enhance-pass-prompt",
        "dispatch-pass"
      ]
    },
    {
      "id": "document-pass-lifecycle",
      "title": "Document and verify the merge-stage pass lifecycle",
      "scope": "Update the lifecycle spec, data model, trust/threat documentation, architecture overview, runtime capability wording and M1/S5 diagrams needed to describe a capability-derived additional-pass sub-operation and its non-event prompt retention. Add no behavior. Run focused suites plus check, coverage and build on the pinned Node version, and make the PR evidence and ADR references explicit.",
      "acceptanceChecks": [
        "Documentation states that enhancement is transient, pass dispatch is ledger-backed, and pass prompt text never enters events, logs or transcripts",
        "The documented state flow shows ready_for_review remaining the owner merge gate, with changed-head revalidation before it becomes actionable again",
        "Relevant diagrams and architecture/data-model records identify the pass history and its single active-pass constraint",
        "The targeted tests, type/Svelte checks, 95% coverage and production build are clean on Node 24.22.3"
      ],
      "dependsOn": [
        "merge-pass-ui"
      ]
    }
  ]
}
```
