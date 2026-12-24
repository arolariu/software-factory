# A workspace for brainstorming, reviewing an idea and recovering a draft

**Status:** Implemented (PR #176); follow-up to the
[work-item brainstorm design](2026-12-18-work-item-brainstorming-design.md).
See [Brainstorming operations](../../operations.md#brainstorm-a-work-item) and the
[archived implementation plan](https://github.com/arolariu/software-factory/blob/eec6606ef2e7887cc8785803c2f3680f5182f7f1/docs/superpowers/plans/2026-12-20-brainstorming-workspace.md).

## Why

An owner should be able to find a private discussion, see what each agent
contributed, and finish a work item without paying to repeat a successful
stage. The dialog hides the distinction between a suggestion, a verdict, a
saved draft and a publication. Today the [coordinator](../../../src/server/slices/issues/brainstorming/discussion.ts)
collects proposals, has one agent write a version, then requests votes on it.
If the writer times out, a message saying "agree on v2" can sit beside v1
and zero votes. Continuing starts a whole new round.

On the observed build, the five proposal writes were followed by a board
update about 40 seconds later, with no intervening version or vote insert.
That fits the [per-call deadline](../../../src/server/slices/issues/constants.ts);
the traces did not identify the failing stage. In a separate browser sample,
47 successful board reads had a median duration of 6.5 ms, but nine pairs of
reads were less than 250 ms apart. HTTP timing does not measure motion.
An isolated check of the built portal showed ten different frames in ten
samples while following live, one with reduced motion and one in history.
The existing control disappears in both static cases.

## Owner decisions

- Replace the dialog with a session library and a full-page workspace.
  Keep the composer shortcut. Bind each session to a supported repository
  before starting. Allow renaming, guidance, archiving and reopening, not
  direct draft editing, retargeting or team changes.
- Review the **idea** in fresh sessions before drafting. Exclude the
  reviewing peer's own contribution. Show a recap and a provisional draft
  after each completed round. No second ballot on the wording.
- For malformed answers, allow one automatic correction per failed answer
  and at most three extra model turns per round.
- Group manual retries for failed agents into one explicitly priced action.
  If repository context changed or cannot be verified, keep valid proposals
  as suggestions, disclose the change and collect fresh verdicts before writing.
- Respect reduced motion initially. Allow Play for this visit without
  changing the system setting or remembering a preference across visits.

The specifics below are design proposals. Preserve the current owner-only
approval, unanimity, three-round initial allowance, 2-20 agents, and maximum
of three leased SDK processes. No coding runs, direct model tools, new
service, agent-discovery protocol, feature flag, raw token streaming,
automatic publication, forced consensus or automatic retry of an issue write.

## Approaches

- **Fresh verdict sessions (selected).** Each reviewer keeps its model,
  effort, role and peer number, but receives a clean conversation. Extra
  session opens buy meaningful exclusion of its own proposal without
  adding a model turn. The writer can see all validated proposals and votes.
- **Reuse the proposing session.** Faster setup, but omitting a message
  from the new prompt does not remove it from the model's memory. This
  fails the intended independence of the verdict.
- **Keep the final wording ballot.** Stronger evidence about the exact
  wording, but a separate idea ballot plus draft review costs up to 61
  turns for 20 peers before retries. The owner chose to review the text
  personally. Do not imply the agents approved what they never saw.

## Finding and updating a session

Use the existing static SvelteKit portal and Fastify API per
[ADR 0036](../../adr/0036-serve-a-static-sveltekit-portal-from-fastify.md).
Keep the feature in the Issues slice. Nest **Brainstorming** under **Issues**
in Work. The Issues link opens the queue, and its separate chevron expands
or collapses the child without navigating. Open the group when entering
the library or a session. Keep scope, keyboard navigation, titles and Back.

```text
Brainstorming       All repositories                  New brainstorm
Discussing 2   Paused 3   Ready 4   Archived 8   Published 5
Name               Repository   Round    Status          Updated
Export orders      Storefront   2        4/5 agree       Just now
```

- `/issues/brainstorming` lists accessible sessions, most recently updated first.
  Show state counts across the entire selected repository scope, not just
  the page. Include creating and uncertain sessions with a clear recovery
  action. Filter by state, paginate by update time and ID, deduplicate on
  refresh, and refresh when returning or while active sessions are visible.
- **New brainstorm** opens inline setup on this page. **Brainstorm with AI**
  in Issues transfers a text-only seed and origin through owner-scoped
  in-memory draft state. No text, model input or draft snapshot in URLs,
  browser history or web storage. Losing that handoff must not silently
  start an empty discussion. Setup keeps the cost comparison, effort,
  second family, access checks and visible limits. Only **Start** spends turns.
- `/issues/brainstorming/:brainstormId` uses the opaque ID as a stable deep link.
  Direct navigation, refresh and history restore read saved state only.
  Show the original repository and team, even if another filter is active.
  Changing repository scope never rebinds a board. Leaving detaches the view,
  not a server job. Never auto-resubmit guidance, retries or approval.
- Add owner-only, no-store aggregate listing and ID lookup in the
  [Issues routes](../../../src/server/slices/issues/brainstorming/routes.ts).
  Resolve the binding on the server. Check owner, repository ID, provider,
  original connection generation and current grant **before** returning
  titles, counts, details or the connection ID. Use the existing scoped
  command, options and stream paths. No fan-out over every repository in
  the browser. Treat a revoked/unknown board as unavailable; clear local
  content, pending reads and subscriptions on access loss or sign-out.
- A display name is separate from the generated issue title. Rename is a
  receipt-backed metadata change (1-256 nonblank characters, same secret
  checks), not guidance and not a model call. Archive stops work and retains
  the record. Resume returns to paused without calling Copilot. Published
  boards are read-only. No edits or archival while publishing or uncertain.

## A round the owner can follow

```text
Export orders    Storefront      Round 2 of 3       Draft v2 saved
Proposals 5/5    Idea verdicts 5/5    Recap ready    4/5 agree
Event horizon [Pause animation]     Live messages [Back to latest]
Round 2 recap: where we agree / blockers / changes since v1
Agent 3 · Model B    Objected     Include a limit for large exports
Work item v2 · Provisional          Compare with v1
Message the agents...               Send guidance     Pause agents
```

While writing, show **Writing v2... · Last saved v1**. Render the new
work item and completed recap together only after commit.

1. **Propose.** Freeze the round's owner brief, guidance sequence, prior
   version, open objections, roster and repository context. Use the same
   baseline for all peers. Persist one validated contribution per peer,
   attribute it on the server, and label it as a proposal. Nobody can vote
   by writing "agree" or choose a draft version by mentioning its number.
2. **Decide on the idea.** Wait for all proposals. Ask every peer in a
   fresh, tool-free session to agree or object to the same owner goal and
   direction. Include the full seed, current owner guidance, relevant prior
   context and *every other peer's* proposal in board order. Exclude its
   own current proposal, all other verdicts from this round and all SDK
   history. All see the same frozen source set except for that exclusion.
   Store the verdict and concise reason against the round, guidance and peer.
   An objection names a concrete blocker. No abstention or inferred vote.
3. **Recap and draft.** After every verdict, one rotating peer sees the
   entire proposal and verdict set, including its own. In one structured
   response produce a short summary, changed direction and a work item.
   Normalize and validate title, Markdown and labels for the bound connector.
   Save the immutable candidate and recap atomically. Derive participation,
   verdicts and open blockers from records, not writer claims. A summary
   cannot invent agreement, conceal dissent or change the owner's target.
4. **Settle.** If any peer objects, mark the draft **Provisional**, carry
   open points forward and continue within the allowance. Only a later
   verdict by that peer in a completed, non-superseded round replaces its
   objection. If guidance interrupts drafting, the superseded agreement
   cannot clear an earlier blocker. After three rounds, pause.
   Explicit Continue or Refine grants one more round. If all agree and the
   corresponding version exists, show **Idea agreed · Draft for your review**.
   The owner can refine or explicitly approve that exact saved version.

Recaps remain inline at the round boundary even if the next round has begun.
Lead with the goal, agreed points, unresolved questions and draft changes;
expand to each numbered agent's model, proposal and verdict with a link to
the original post. Keep duplicate-model peers separate. Allow inspecting
earlier recaps and versions without changing the active round. Never show
an incomplete round as a finished recap.

## Limits and recovery

Keep authorization, process isolation and accounting in the
[worker pool](../../../src/server/slices/issues/brainstorming/pool.ts).
Serialize each process's SDK operations. Open the stage's required sessions
before sending work; disconnect obsolete sessions and drain interrupted
calls before reuse. Fresh verdict sessions use the same pinned account and
model choices, not a new worker per agent. No silent substitutions.

The normal cost is `2N + 1` turns per round. The maximum including automatic
corrections is `2N + 4`: 8 for two peers, 14 for five and 44 for twenty.
Show the normal and worst-case initial allowance before starting (123 and
132 respectively at 20 peers). Manual recovery is a separate owner choice
with its remaining work and potential spend visible. Count all dispatched
attempts, including invalid, interrupted or superseded replies. Keep measured
totals and a sticky partial indicator separate; no readings means unknown.

- **Recoverable format or schema error:** give just that peer one short
  correction using a safe reason and expected shape. Never echo rejected
  content. Reserve the shared retry budget atomically before dispatch, even
  for concurrent failures. A correction cannot retry itself. After exhaustion
  pause with the failed stage, peer and a specific next action; no raw response.
- **Deadline:** distinguish a peer timeout from the entire round ending.
  Keep 40 seconds for short contributions and verdicts. Propose 90 seconds
  for the larger writing step, always inside the existing round deadline
  (three minutes plus 90 seconds per additional group of up to three peers,
  maximum 12 minutes). Do not automatically resend a timed-out or
  ambiguously completed request. Require confirmed cleanup before retry.
- **Save progress:** persist stage, successful peer results, attempt counts,
  round identity and current guidance before notifying. Do not discard valid
  siblings on one failure. Allow other eligible peers in the same stage to
  finish within budget unless cancellation or access loss stops the stage.
  Do not run a dependent stage on partial results.
- **Recover one round:** show the failed agents, any not yet dispatched,
  dependent stages still due and maximum additional turns before offering
  **Retry this agent**, **Retry 2 failed agents** or **Retry drafting**.
  A single receipt authorizes one attempt per named failure and completion
  of the remaining work, not another full round. Recheck stage, access,
  team, inputs and guidance. Grant a fresh deadline bounded by the normal
  round limit, without resetting the correction allowance or retrying
  successful peers. Block duplicate clicks, stale attempts and late results
  with a persisted attempt identity. No automatic resumption after a restart.
- **Stop conditions:** no automatic correction for sensitive content,
  account, access, quota, unavailable workers, cancellation, overflow or
  publication errors. Give the applicable remedy. A restart pauses interrupted
  work and never automatically resends. Stale results may update cost, never
  the board's decision. New guidance supersedes unfinished steps and ballots;
  a dispatched round still consumes its allowance.
- **Context bounds:** preserve the [existing limits](2026-12-18-work-item-brainstorming-design.md#worker-pool-and-context)
  and source fencing. Include required owner instructions, unresolved
  objections and all required current-stage posts before optional history.
  Deduplicate by sequence. Indicate omissions. If required content exceeds
  the limit, pause before dispatch; never silently clip a vote or instruction.

**Example:** five proposals and five idea verdicts are saved, but writing
times out. Show "Draft v2 wasn't saved. v1 is unchanged. All five verdicts
are saved." With unchanged context, **Retry drafting** requests one writer
turn, not eleven, before any eligible correction. A timeout creates
neither a new version nor an issue.

**Context change:** persist a fingerprint of the actual selected context
(including labels, document selection, recent issue titles and missing
sources), excluding retrieval timestamps and cache-hit metadata. Recompute
on recovery. If changed, absent or unverifiable, do not silently broaden
an approved retry. Explain which sources may differ and show **Review saved
proposals** with the new turn estimate. Keep the proposals, complete any
missing contributions, bind a new review attempt to the refreshed context,
invalidate prior verdicts and collect a full fresh ballot before writing.
If context changes again before dispatch, require renewed confirmation.
This never overrides a changed owner, repository, generation, account,
team or guidance. A different guidance sequence requires a new round.

## Delivery and Event horizon

Keep content-free post-commit notices and authorized incremental board
reads. Coalesce redundant reads, not messages. Apply every unseen sequence
once and in order; use the last applied cursor for catch-up. Keep the log
immediately readable, with one polite progress announcement per batch.
Show actual queued, working, submitted, correcting and paused stages, not
fabricated typing or simulated model output.

Animate validated arrivals separately from log insertion. Replace the
current last-three-only policy with a bounded sequence queue and stagger
flights. Under sustained load, group excess arrivals visibly by count
without losing any log entries. Do not replay history on reload, scroll
or tab return. Keep cached disk artwork and one animation loop. Stop it
when hidden or unmounted. Reading history stops auto-scroll, not live
motion. **Back to latest** restores following without replaying old flights.

Default to motion during active work unless reduced motion is requested.
Always show a clear play/pause control when animation is available; explain
the default when still. An explicit override lasts only for this visit.
Pausing motion never pauses agents. When work pauses or finishes, show
why it is still; never imply paid work continues. Keep the keyboard log,
text activity and recap fully usable without canvas and at narrow widths.

## Persistence, compatibility and publication

- Append an Issues-owned, timestamped migration after v52, register and test
  it, and update the container allowlist. Keep v51/v52 immutable. Store
  round checkpoints and idea verdicts separately from the existing
  version-bound ballots. Enforce one result per stage/peer and at most one
  candidate per round. Bind a new version to the exact completed round and
  guidance. Retain only validated public-to-the-board data, not raw model
  output, transcripts, token text, repository excerpts or prompts.
- Keep existing IDs, drafts, posts, votes, costs, archives and receipts.
  Show earlier votes as **draft reviews**, not idea verdicts. Legacy ready
  drafts retain their original approval checks; new rounds use idea
  verdicts. For a paused legacy round with exactly one valid proposal per
  peer after the latest guidance and no revision, offer **Review saved
  proposals**. Require owner intent and verify binding. The old schema has
  no context fingerprint: disclose that, collect fresh idea verdicts and
  then write. Five valid saved proposals cost six normal turns to finish
  (five verdicts and one writer), not eleven. Never promote free-form
  agreement. If the legacy proposal set is incomplete or ambiguous, explain
  why a fresh round is necessary. ([ADR 0035](../../adr/0035-work-item-brainstorms-use-a-private-message-board.md#amendments)
  now lets recovery finish an incomplete set.)
- Owner actions use existing receipt, sequence and binding checks. Approval
  requires the current candidate, unchanged guidance, applicable unanimous
  evidence, and explicit owner confirmation. Preserve connector preflight,
  refusal, lost-response reconciliation and read-only **Recheck**. Never
  publish the recap, conversation or internal metadata. Clear only the
  unchanged originating composer, never a separate pending Classic Git write.
- Expire published private content including names, recaps, checkpoints
  and verdicts under the existing 30-day policy. Keep publication receipts.
  New links and telemetry use route templates, not private content or IDs
  as metric labels. Record only safe stage, failure category, attempt,
  timeout class, elapsed time and aggregate delivery timings. No raw inputs.

## Verification and implementation boundaries

Test 2, 5 and 20 peers, isolated verdict inputs, overlapping correction
reservations, disagreement, failed synthesis, grouped timeouts, changed
context, superseded agreement, late callbacks, reconnects, restart and
two-tab approval. Include a v52 paused five-peer fixture with
only proposals, a genuine old ready draft, and an uncertain publication.
Prove that resuming cannot double-charge successful work or issue a second
create. Verify scope-filtered counts across page boundaries and inaccessible
connections. Exercise both supported connectors with controlled transports.

In the built portal, sample actual changed canvas frames with normal and
reduced motion, explicit Play, history selection and teardown; check bursts
larger than three, stable scroll, keyboard interaction and missed notices.
Verify deep links, Back, refresh and sign-out with no paid work on navigation.
No live model calls or real issue creation are required for verification.

The builder chooses the internal table layout, DTO names, page composition,
animation pacing and test seams. Reuse SvelteKit, Fastify, SQLite and the
pinned SDK. Update the proposed [ADR 0035](../../adr/0035-work-item-brainstorms-use-a-private-message-board.md)
to distinguish idea agreement from version approval, and the glossary,
operations, data model, threat model and affected diagrams when implementing.
Follow [ADR 0000](../../adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md)
and [ADR 0031](../../adr/0031-vendor-neutral-opentelemetry-with-unified-console-sink.md).
No change to accepted decisions, trust boundaries, ordinary drafting or run
semantics is proposed.
