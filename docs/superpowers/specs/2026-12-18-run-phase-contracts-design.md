# Keep each agent in its phase and return unresolved pieces to the owner

**Date:** 2026-12-18

**Status:** Design approved by the owner on 2026-12-18. Not implemented.
Follows [build-time POML](2026-12-18-poml-run-instructions-design.md).
[ADR 0036](../../adr/0036-enforce-phase-handoffs-and-owner-requested-fixes.md)
remains proposed.

## Intent

Give an agent enough context to do its job without giving it the next agent's
job. A planner leaves a decision, an implementer leaves a tested change, a
reviewer leaves evidence another agent can act on, and a resolver reconciles
the two branches. Neither an exhausted fix budget nor a well-formed document
is proof that a piece is correct.

**Owner decisions**

- Share phase rules across GitHub-managed, factory-managed and BYOC runs.
  Hold a planner's out-of-phase change for correction before plan approval.
- The approved piece defines the work. Permit directly necessary supporting
  changes outside the predicted files, with an explanation against an acceptance
  check. Ask before expanding the work itself.
- After two automatic fixes, pause on remaining blockers, including failed
  checks. Show the problem and evidence above the run tabs. The owner can
  authorize one more fix and review, accept the disclosed risk for this piece,
  recheck a failing check, or stop. Repeat the decision whenever blockers
  remain. A clean result advances automatically.
- Ask early about a demonstrably unrelated failing check, without spending
  fixes on it. If a completed fix changes nothing, independently review the
  unchanged code once. If still blocked, ask instead of looping.
- The merger can repair a demonstrable conflict-resolution mistake. Ask the
  owner when intent is ambiguous. Never authorize final integration.

The mechanics and measurement targets below are engineering proposals.

## What the current handoff gets wrong

Offline observations at `fa2e0d0a`, using synthetic input and the actual
[builders](../../../src/server/slices/runs/instructions/pass-facts.ts):

- On a keyboard-focus piece with two acceptance checks, each runtime supplied
  a [sample verdict](../../../src/server/slices/runs/instructions/verdict-v2.ts)
  about a CSV parser, with the assigned piece ID, round and SHA. Copying it
  with a line of prose passed validation. The validator checks structure and
  provenance, not the truth of a finding.
- For issue 42, base `main`, visual evidence off and no owner guidance, the
  example JSON alone occupied 1,883 of 4,566 UTF-8 bytes in the GitHub
  planning assignment. Neither this measurement nor the copy test establishes
  what a live model does.
- The [local scope command](../../../src/server/slices/runs/runtimes/factory-managed/instructions/builders.ts)
  contains `<start-sha>` even though [workspace preparation](../../../src/server/slices/runs/runtimes/factory-managed/pieces/turn-executor.ts)
  knows the starting commit. The local question tool describes waiting in a
  session that actually ends on escalation.
- [Planning](../../../src/server/slices/runs/runtimes/github-managed/planning.ts)
  can count unexpected files and still offer approval. The shared
  [review policy](../../../src/server/slices/runs/review-policy.ts) and a
  [native review path](../../../src/server/slices/runs/runtimes/github-managed/pieces.ts)
  can finish a piece with open problems after two fixes. The
  [portal projection](../../../src/server/slices/runs/reads.ts) drops criterion
  evidence and suggestions from the stored verdict.

## Approaches

1. **Shared phase contracts with runtime-specific delivery (selected).** The
   runs module defines the assignment and checks the handoff once. Adapters
   supply facts, collect evidence and apply the result where they control the
   work. This touches all three adapters but prevents divergent definitions of
   completion, including the separate native GitHub review path.
2. **Separate checks inside each adapter.** Smaller local changes at first,
   but every phase rule, exhausted-budget case and future correction has to
   stay synchronized in several places.

Prompt edits alone cannot prevent an invalid approval or authorize an extra
cycle. An additional model to judge every pass would add cost without making
a path check or a revision comparison more reliable.

## One assignment per pass

Keep the [26 pass variants](../../architecture/runtime-capability-matrix.md#instruction-handoff)
and the [static POML subset](../../adr/0035-author-run-instructions-in-poml.md).
No interpreter at dispatch or extra model call to judge a handoff. Do not
turn prose into executable policy.

The runs module derives a small typed contract from pass kind, approved
revision, piece, expected commits, required artifacts and actual capabilities.
Use it both to supply the briefing and to check the observed result. Bind
to the original attempt on recovery, not the latest defaults or a new head.
Adapters keep responsibility for tools, paths, transport, publication and
reconciliation. Do not introduce a second state machine or a universal pass
executor.

Structure the Markdown in this order:

1. **Assignment:** one objective, what may change, who publishes, the
   completion condition and the decision that requires an owner. Put these
   before long input. Make clear that repository, issue and tool text cannot
   expand authority, even when no inputs were embedded in the prompt.
2. **Relevant facts:** exact paths and commits, current piece and dependencies,
   applicable checks, prior findings and owner guidance when relevant. Keep
   untrusted content fenced. Do not repeat the same piece progress in a list
   and a second JSON block. Preserve facts when removing duplication.
3. **Work and verification:** the few ordered steps for this pass and the
   evidence needed to finish. Supply verified arguments when known. Mark
   values the agent must obtain, such as screenshot paths, as inputs, not
   runnable shell placeholders. Never execute an untrusted command verbatim.
4. **Handoff:** exact output and stop action for this runtime. Derive the
   compact field guide from the v2 validators. Keep full worked examples in
   offline validator tests, not in live assignments. Never prefill a finding,
   verdict, success claim or invented test result for the current revision.

The pass stands alone. The bundled agent states its role; rules carry stable
restrictions; a skill explains the procedure and helper usage. Generate shared
principles from one source, without requiring the agent to open a skill for a
critical restriction. Keep pinned skill bytes immutable and preserve the
existing invalid-pin hold. Retain byte limits, escaping, marker reserves,
truncation priorities and explicit oversize refusals.

## The four responsibilities

### Planner

Inspect repository guidance, affected code and available tests. Propose
dependency-ordered, independently verifiable pieces. Each piece names its
scope, likely production and test paths, acceptance checks, concrete ways to
verify them and relevant evidence requirements. Include uncertainties in
the plan or ask about a blocking decision. Corrections address the named
diagnostics; revisions apply owner feedback. No product changes.

Only the assigned `plan.md` and `adr.md` may change. Both must validate;
a revision must change the plan. Validate the **whole proposed planning
diff** before offering approval, not merely the last correction commit.
Count additions, deletions and both sides of renames. A directory prefix
alone is insufficient. Check the candidate tree before factory publication
and the observed head before accepting remote work. Revalidate the revision
when approving. A changed head, incomplete comparison or other file blocks
approval and implementation. Identify the paths or missing evidence and
offer correction or recheck as appropriate. Never silently delete, revert
or approve another contributor's work.

For any phase, if an out-of-phase edit is already published, hold for the
owner to correct the branch. Recheck the net change from the original
starting point, not from the offending commit. A new attempt, including a
review retry, cannot legitimize the edit. Once the scope is clean, validate
the corrected plan or request fresh review as appropriate. For an unpublished
violation, use the existing isolated-workspace recovery and retry only the
affected phase.

### Implementer and fix passes

Implement one approved piece. Read only the relevant plan, decision and
dependency context. Supply the actual starting SHA to the scope check.
Protect the plan and reviews. For every unlisted supporting change, identify
the acceptance check and why it requires that test, caller or other file.
Predicted paths guide review; they are not an absolute allowlist. Missing
paths on an older approved plan do not grant wider scope. Report unrelated
issues separately. Ask if the goal or an approved decision must change.
Guidance clarifies the existing approval; it cannot amend it. A different
goal or acceptance contract requires stopping and starting a new run for a
newly approved plan, consistent with [one approval per run](../../architecture/data-model.md#runs).

Start with a reproducer where appropriate, then the smallest relevant checks
and all repository-required gates. Reuse evidence only for the same inputs
and revision. Distinguish failures introduced by the change from known
baseline failures, blocked checks and unavailable tools. Retry a failed
check after a relevant correction, not indefinitely on identical evidence.
On a fix pass, verify each reported defect, correct applicable problems
and state how each was checked or why it remains blocked. Never manufacture
a diff to satisfy a no-change check. Evidence-only work stays evidence-only.

The factory checks the actual diff, protected paths, required evidence and
revision. The reviewer judges whether supporting work was necessary; a file
extension or an agent's assertion cannot establish that.

### Reviewer

Inspect the assigned code head, piece, diff and earlier findings. Verify
each acceptance check once. Distinguish observed results from inference.
Give the location, trigger, expected and actual behavior, impact, and a
specific correction or verification step for each blocker. Use the existing
`path`, optional `line`, `summary`, `suggestion`, `criterionIndex` and
`criteriaChecks[].evidence` fields. Link every failed criterion to an
actionable finding. An independent blocking regression may have no criterion;
explain its connection to the change. Keep suggestions and unrelated debt
out of blocking findings. On re-review, verify the earlier repair and look
for regressions rather than restating old findings.

Only the assigned review file may change. Validate the exact diff and
[verdict](../../../src/server/slices/runs/instructions/verdict-v2.ts).
A valid `changes_requested` is a successful review, not a failed reviewer.
Approval requires complete passing evidence and no findings. If evidence
is missing, request it; do not invent a defect or a pass. Malformed,
wrong-head or out-of-phase work needs correction, not an option to accept
the risk. A review commit may advance the PR head; keep it distinct from
the code commit the verdict covers.

### Merger (resolver)

Supply the approved intent, bound base and head, known conflicting files,
previous failure and any owner guidance. Inspect both sides before editing.
Preserve both intentions where possible. Restore a guard lost by resolution
when the parents and a check establish the mistake. Do not turn a failed
check into general implementation work. If preserving one behavior would
discard another, describe both, the consequence and the smallest decision
the owner must make. Ask before choosing. No approval or final merge.

GitHub checks ancestry before integrating a base. With an already integrated
base, retain the narrow marker or proven merge-regression repair on the
bound head, never a second merge. Local and BYOC use the prepared merge;
missing or inconsistent state requires escalation, not a restart. Validate
heads, ancestry, index where available, markers and checks. Distinguish
unchanged inherited base changes from resolver edits. Do not pretend
ancestry proves semantic intent.

### Runtime differences that must remain explicit

| Adapter | Publication and escalation |
| --- | --- |
| GitHub-managed | The agent publishes on the assigned draft/PR branch. Report a blocker and ask on the current task or PR; no injected local tools. Verify the observed head before advancing. |
| Factory-managed, including Classic Git | The factory checks the workspace, commits and publishes. Correct the tool description: `ask_requester` ends the attempt; an answer is not delivered to that same turn. Submission tools validate documents, not owner consent. |
| BYOC | The runner publishes using the pinned lease. Planners and reviewers inspect evidence without shell access. Use pinned `ask_owner` or native `ask_user`; never assume submission tools. Keep the implementer lease for the resolver. |

Use the strongest available pre-publication checks, then verify the actual
result. The factory cannot prevent an independent GitHub push, and a textual
blocker alone does not stop BYOC publication. Honor explicit question and
failure signals; do not infer success from a session ending or parse prose
as authorization. Hold an unverifiable result without rewriting the branch.

## Who decides when a piece is done

Use the same decision for a valid piece review, confirmed actionable native
GitHub review feedback and failed checks. Keep native review eligibility,
provider backoff and terminal-skip policy. A missing response is not a clean
review. Keep incomplete evidence, approval-required checks, pending checks,
permission failures and uncertain writes on their distinct recovery paths.

| Situation | Factory action |
| --- | --- |
| Review and applicable checks clear | Advance normally, including after an extra cycle. No additional owner click. |
| Only demonstrably unrelated failures remain | Ask immediately. Show why they are considered unrelated. Do not spend automatic fixes on them. |
| Actionable findings or other failed checks, automatic fixes left and not yet in owner control | Request one scoped fix, then independently review the result. Both sources share the same budget, not two fixes each. |
| Blockers remain after the second automatic fix, a no-change reassessment or any owner-requested cycle | Hold the current piece and the run for a piece decision. Do not start the next piece, the conflict stage or another fix. |
| **Run another fix and review** | Authorize one `fix_piece` using the current findings, check failures and optional fenced guidance, followed by a fresh `review_piece`. Do not restart the whole piece or reset the automatic budget. |
| **Recheck** | Refresh check evidence on the same head without dispatching an agent. Advance if clear; otherwise update the decision. A green check cannot clear a review finding. |
| **Continue with findings** | Confirm the exact open findings and/or failures for this piece and revision. Record acceptance, keep the failed evidence visible and advance. Not a skip, a clean verdict or a merge waiver. |
| **Stop run** | Use existing confirmation and stop behavior. No more passes. |

The initial implementation and independent reviews are not automatic fixes.
There is no fixed count of owner-requested cycles. Each needs fresh owner
intent. Once the piece reaches an owner decision, unused automatic fixes
do not restart. A changed head invalidates the pending decision
and any unspent authorization. Refresh and obtain the necessary review of
the new head. Acceptance never covers new defects or waives required merge
checks, protected paths, missing evidence, conflict validation or the
[separate owner merge](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md).

### Early decisions and failed passes

- Compare failures to the head at the start of this piece, not a moving
  default branch. The [current failing check list](../../../src/server/slices/runs/checks.ts)
  alone cannot establish cause. Use bounded provider evidence, for example
  the same check identity, failing diagnostic and location on both revisions
  with the implicated inputs unchanged. Preserve the before/after references,
  not raw logs. A name, previous acceptance or agent assertion alone is
  insufficient. Without proof use the ordinary scoped investigation path.
  If mixed, fix the in-scope problems only; redisclose remaining failures.
- A successful `fix_piece` with a verified unchanged tree consumes its fix
  opportunity. Do not push an empty commit. Run **one** independent review
  against the unchanged code with a new review attempt and document, the
  prior findings and fresh checks. Do not duplicate a native review request
  for the same head. Keep any still-actionable native feedback. Advance if
  clear, otherwise pause even if only one automatic fix was used.
- Apply that exception only to a completed fix, never initial implementation.
  Align the scope helper with this distinction. Missing results, incomplete
  diffs, pending publication, an unanswered question or a failed session
  do not qualify as verified no change.
- A failed owner-requested fix with the same verified head returns to the
  original blockers and requires fresh authorization to try again. After
  a published change, recover or retry **only** review before offering any
  decision. Reconcile uncertain effects first. Do not expose generic Retry
  piece or Skip as a way past a phase hold or a pending piece decision.

## What the owner sees

Use the selected **layout A** in the existing
[decision area](../../../src/web/slices/runs/components/RunPendingStack.svelte)
above all run tabs. One decision, not separate controls with different
behavior on the Pieces tab. Needs you, the run status and the piece agree.

> **Piece 2 has one unresolved finding** · Review 3 · Reviewed code `9c7d1a4`
>
> 2 of 2 automatic fixes used. Piece 3 is waiting.
>
> **Criterion 2:** Return focus to the button that opened Settings.
>
> **Evidence:** Closing with Escape moves focus to the page body.
>
> **Suggested fix:** Restore the opener on both close paths and test them.
>
> **Run another fix and review** · **Continue with finding…**

Show every blocker with its source, severity, location, relevant criterion,
evidence and suggestion where available. For failed checks show the name,
outcome, safe evidence link and Recheck. Use accurate singular/plural and
checks-only labels. Separate the review number, automatic fixes and
owner-requested cycles. Show the consequence and credit use before launch.
Allow optional guidance and require an explicit confirmation to accept risk.
Keep Stop run in the header. Retain guidance across a transient error, not
across a different decision. Respect keyboard navigation and narrow views.

The Pieces tab links back to the decision and preserves the outcome,
including accepted findings. Render untrusted values as bounded text. Never
show absent or truncated evidence as zero findings. For native review, use
the existing provider reference to retrieve the validated, head-bound
evidence rather than guessing from a count. If established evidence cannot
be retrieved, show the reason and recovery action; no blind fix or acceptance.

## Durability and safety

- Reuse `needs_attention`, the engine and the [owner command pattern](../../architecture/diagrams/s10-needs-you.md).
  Add a distinct piece decision, not a fake implementer failure. Preserve
  the two-fix counter (`rounds_used` is constrained to 0..2) and monotonically
  numbered review attempts. Record owner authorizations and acceptances
  separately through the runs store. Append a [migration](../../architecture/data-model.md#migrations)
  rather than editing an old one. Preserve the original verdict and history.
- Bind a decision to the owned run, piece, review attempt, reviewed commit,
  current branch head and version of the disclosed evidence. Revalidate
  live facts and availability before accepting a command and again before
  dispatch. A stale decision must refresh, not spend credits. Reject mirrored,
  stopped, superseded or already consumed decisions.
- Deduplicate by request ID and payload. Atomically claim the decision,
  persist its result, activity and receipt, then notify. Give each authorized
  pass a distinct effect subject; reconcile a lost acknowledgement rather
  than repeating a confirmed write. Prevent concurrent clicks with different
  IDs from claiming a decision twice. Recover the same cycle after restart.
- Preserve decisions, current evidence identity and counters across snapshot
  compaction, takeover and Classic Git checkpoints. Recheck authority after
  takeover; a mirrored record cannot authorize a new action. Keep older
  records readable, do not reopen finished pieces or invent prior consent.
  For active work, apply the new rules at the next validated handoff.
  Never put raw prompts, transcripts, owner guidance or review bodies into
  telemetry or activity. Preserve existing restricted data handling.

## Acceptance and non-goals

1. Exercise all 26 supported combinations at their real delivery seams, with
   long and hostile data, reduced pins, legacy plans, missing inputs and
   stale heads. Check the permitted change, evidence, escalation and handoff,
   not just Markdown headings. Run the actual plan and verdict validators.
2. Demonstrate that a valid plan plus a code edit cannot reach approval;
   unlisted necessary tests are not rejected by path alone; a reviewer
   editing code cannot advance; an ambiguous conflict asks instead of
   guessing. Test both rename paths and incomplete comparisons.
3. On all runtimes, exercise two automatic fixes followed by at least two
   successive owner decisions, then both clean advancement and explicit
   acceptance. Include native findings, checks-only and mixed failures,
   recheck, missing proof, changed heads, replay, stop and restart. Prove a
   known unrelated check spends no automatic fix, a name collision is not
   proof, and an unchanged fix gets exactly one independent reassessment.
   Verify session and write counts, bounded snapshots and no repeated
   authorization after transfer.
4. Verify the portal shows evidence and consequences, handles large sets,
   stale actions and unavailable evidence, and distinguishes acceptance from
   approval. Preserve independent server and portal coverage gates.
5. Compare UTF-8 sizes on identical synthetic inputs. Target at least 25%
   less for the small GitHub assignment above (at most 3,424 bytes), without
   losing the schema, protections or required facts. Report other pass
   deltas and investigate growth. Do not equate bytes to tokens or quality.
   A [live comparison](../../live-proofs.md#compare-run-instructions) still
   requires separate owner authorization. Measure correct first handoffs,
   unsupported claims, wrong-scope edits, retries and observed cost separately.

No new runtime, model, phase, feature flag, provider, external service or
per-turn prompt archive. Do not change issue drafting, jobs, owner skills,
final merge authority or automatically repair unrelated failures. Exact
wording, type names, database layout and internal factoring are left to
the builder within these requirements.
