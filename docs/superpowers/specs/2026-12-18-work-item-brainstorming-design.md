# Brainstorm with AI: turn an idea into one reviewed work item

**Date:** 2026-12-18

**Status:** [Issues MVP](../../operations.md#brainstorm-a-work-item) implemented (PR #169);
[live verification](../../live-proofs.md#work-item-brainstorming) outstanding.
[Archived implementation plan](https://github.com/arolariu/software-factory/blob/eec6606ef2e7887cc8785803c2f3680f5182f7f1/docs/superpowers/plans/2026-12-18-work-item-brainstorming.md).

**Scope:** Issues, new work items, GitHub.com and Classic Git. See
[proposed ADR 0035](../../adr/0035-work-item-brainstorms-use-a-private-message-board.md).

## Intent

Generate with AI answers "can you write this up?" Brainstorm with AI helps
the owner decide **what to ask for**. Two to twenty Copilot peers challenge one
another, make disagreements explicit and revise a shared draft with the owner.
Agreement makes one version eligible for publication. Only the owner publishes it.

For example, "export filtered orders" leaves an important question open. One
peer proposes exporting the visible page. Another points out that this silently
drops later pages. The owner posts "all matches, in the current sort order".
The next version requires 150 rows when 150 orders match a 25-row page. Every
peer evaluates that version. The owner can still refine or archive it.

This is **not an issue run**. No coding, fixes, checkout, plan approval, PR,
runner, job or new runtime. No change to sequential runs, team-run settings,
manual creation, Generate/Enhance, field suggestions, the issue editor or
create-and-start actions. No branch for unpublished ideas, sharing between
installations, owner loadouts, agent tools or automatic creation.

## Approaches

| Approach | Benefit | Cost and decision |
|---|---|---|
| Extend one-shot generation with several suggestions | Least new state; useful for rewriting an existing draft. | No live exchange, shared candidate or owner steering. Keep it as the quick path. |
| **Factory-coordinated peers and a private SQLite board** | Real independent sessions, explicit votes, bounded cost, restart recovery and one publication authority. | Requires a small worker pool, versioned discussion and publication receipts. **Selected** for the MVP. |
| Also publish archive checkpoints to the managed Git branch | Another installation could recover a sanitized draft and decision summary. | Repository readers can see it; requires new formats, synchronization and conflict rules. Not selected. |

### Event horizon and larger discussions

The owner chose **Event horizon** over a filter-first signal desk and a
draft-first weave. It keeps the shared discussion visible while showing where
each post came from. The owner also chose independent sessions on at most
three local processes over a process per peer. The latter could finish a large
round faster but would multiply idle memory and concurrent provider calls.
Larger groups are real participants, not extra animated copies of three peers.

The useful idea from [Agensh 1.5](https://agens-harness.github.io/project/v1-5/)
is sharing findings and challenging peers rather than sharing a long-lived
conversation. Its [worker infrastructure](https://github.com/microsoft/Agensh/blob/b1b4a11e67d5dae759240b56c2babbbbf1344f73/core/README.md)
includes Git hosting, messaging, a board database, worker containers and a
model proxy. None is needed to decide the wording of one issue. The
[pinned SDK's peer management](https://github.com/microsoft/copilot-sdk/blob/v1.0.34/docs/session-management.md)
is experimental and ties discovery to a shared configuration directory.
Instead, the factory supplies each peer with validated posts as data. It never
enables discovery or agent-to-agent tools. No Agensh dependency or performance
claim. Sources checked 2026-12-18.

## Owner experience

The owner chose family-level configuration, reciprocal judging rather than
a dedicated judge, a three-round pause, private resumable archives, two tabs,
and continued bounded work when the dialog closes. Defaults, limits beyond
those choices and the mechanics below are engineering proposals.

### Start from Issues

- In [Create work item](../../../src/web/slices/issues/components/IssueComposerPanel.svelte),
  put **Brainstorm with AI** beside **Create work item**, not inside its submit
  action. It is a non-submit button and works without a title. The existing
  [Generate/Enhance](../../../src/web/slices/issues/AiAssistance.svelte)
  controls stay where they are.
- Open a [dialog](../../../src/web/shell/feedback/DialogShell.svelte) for the
  selected repository. Start with a copy of the idea, title, Markdown and
  labels, or an empty idea field. Require some nonblank text to start. Show
  what goes to Copilot, the destination and the extra usage risk. Opening,
  configuring and cancelling never start a discussion or write to a connector.
- Choose **2 to 20 agents** (default 2), a model and supported reasoning effort.
  Suggest the lowest comparable published cost for four input tokens per
  output token, normalizing billing units and batch sizes. Prefer supported
  `none`, `minimal` or `low` effort in that order, including as a price
  tie-breaker. This is a starting choice, not a price or speed guarantee.
  Without complete rates, keep the first enabled model at model default and
  disclose the missing comparison. Refresh must not replace a selection.
  **Include a second model family** adds a second
  model and its own effort. Show the actual distribution before starting:
  alternate A/B starting with A. Without it all peers use A. Every peer contributes and reviews.
  There is no extra agent, weighted vote, vetoing moderator or deciding model.
- Show available capacity and any concrete remedy: e.g. "1 of 20 agents
  available. Wait for another discussion to pause." Recheck on **Start
  brainstorming**. Never substitute a model, effort, account or smaller group.
  If no second family is verifiable, explain why only that choice is unavailable.
- This first version is text only. Do not start from a composer during
  generation, creation, unresolved uploads or attachment recovery. If it has
  uploaded screenshots, keep the original intact and explain that brainstorming
  needs a text-only draft. Do not send attachment bytes, receipts or preview
  URLs. Do not silently truncate fields, labels or an oversize draft.

### Follow and steer

Keep the repository, roster, round, vote count and state visible above the
tabs. Use the existing portal styles, keyboard navigation, focus restoration
and status vocabulary. Reserve amber for a decision the owner owes.

```text
Brainstorm with AI                         Sample storefront / GitHub
3 agents     Round 2 of 3     2 of 3 agree on v2                 Close

[Message board]   [Work item · v2]
Agent 1   Proposal     Export the visible orders.
Agent 2   Objection    Page limits could drop matching orders.
Agent 3   Check        How many rows when 150 match a 25-row page?
You       Guidance     All matches, in the current sort order.

[Message the agents...                                  ] [Post message]
Private to this Factory                                [Archive] [Pause]
```

- **Message board** opens first. Show actual progress and each validated post
  as it arrives: author, model, round, proposal, objection, brief rationale,
  check, reply or vote. Show what is unresolved, not just a spinner. Never
  expose private model reasoning, raw token streams, prompts or SDK transcripts.
  Don't steal focus or scroll away from older posts; show new-message counts.
  Above a ruled time, sender, type and message log, show the rose accretion
  disk between the agents. A committed message travels from its author into
  the shared board, not to an invented recipient. Select an agent or earlier
  post to inspect it locally without repeating a turn. Link to outstanding
  objections. Adapt names to numbered positions for larger groups and narrow
  windows; retain model, effort, vote and usage details. Cache the static
  artwork. Stop the animation when hidden, inactive or motion is reduced;
  the log and all actions must work without canvas. Stopping the animation
  is not pausing the discussion.
- **Work item** shows the current immutable version, title, safe Markdown
  preview and labels, what changed since the previous version, each peer's
  verdict and unresolved points. Show "No draft yet" before the first version.
  A changed version requires a fresh review. Only this tab offers
  **Approve and create GitHub issue** or **Approve and create local issue**
  for the version actually displayed. **Refine** returns to the board to post
  guidance; opening the input alone does not spend credits or lose votes.
- **Close** or navigation disconnects the view, not the discussion. Work
  continues only to agreement, a problem, or the authorized round limit.
  Provide **Brainstorms** in Issues, scoped to accessible repositories, with
  active, paused, ready, archived and published entries. Reopen an entry
  without needing the original composer. Do not mix it into Archived issues.
- **Archive** cancels outstanding peer work and saves the board without
  publishing. Reopen read-only; an explicit **Resume** returns to a paused
  discussion, not to live model calls. **Continue one round** or **Refine**
  starts new work. There is no permanent discard operation in this MVP.
  A confirmed publication instead makes the board read-only and links the
  created work item.
- The original composer is independent. Never overwrite its fields or undo
  history on Close, failure, retarget, archive or a late reply. After creation,
  reuse the Issues success flow without starting a run; clear only an unchanged
  originating composer, never a different draft. Preserve the existing
  [owner-scoped recovery](../../../src/web/shell/AppShell.test.ts) behavior.

## How peers reach consensus

The Issues module owns the discussion, not the browser or a lead agent. Pin
the connection generation, immutable target repository, Copilot account,
roster and model choices. Assign stable peer numbers. The server, not agent
text, attributes every post. One active round per brainstorm.

1. **Contribute.** In parallel, each peer receives the same bounded brief,
   current candidate if any, relevant prior posts and all current guidance.
   Ask each for a short proposal, a concrete improvement or objection, and
   a way to check it. Give peers complementary starting perspectives (user
   outcome, feasibility, edge cases), not exclusive roles.
2. **Revise.** Rotate the drafting duty among the peers by round. That peer
   incorporates all contributions into one proposed title, body and labels,
   with a brief change summary. It cannot settle a vote or change the target.
   Validate, normalize for the chosen connector, and persist the exact
   publishable candidate as a new immutable version before requesting votes.
3. **Review.** All peers, including the drafter, independently review that
   same version against the brief, owner guidance and one another's proposals.
   Each returns `agree` or `object` with a short explanation. An objection
   must name a concrete blocker. Record votes against the peer, version and
   guidance sequence. Only one vote per peer counts. Never count a missing,
   malformed, superseded or failed response as agreement.
4. **Settle.** Unanimous agreement on the current version makes it ready for
   the owner. Otherwise feed objections into the next round. After **three**
   automatic rounds, pause, display outstanding objections and release the
   workers. The owner may steer, continue **one** more round at a time or
   archive. No override, endless polling or reset of the budget on a message.

Each round uses at most `2N + 1` model turns: 5 for two peers, 7 for three
or 41 for twenty. Show the three-round maximum before starting (15, 21 or
123 respectively). No automatic resends. Allow three minutes per round plus
90 seconds for each additional group of up to three peers (at most twelve
minutes), with individual deadlines and bounded teardown.
Report measured usage per peer and total when available;
unreported usage is unknown, never zero. Agreement is not evidence of correctness.

**Steering has precedence.** Persist an owner message immediately, increment
the guidance sequence and invalidate prior votes atomically. If it races a
round, cancel outstanding calls, discard stale results, and coalesce guidance
for the next round. A round already dispatched consumes its budget. If none
remains, pause with the message saved. Refine after agreement authorizes one
new round with the new message. Approve, refine and archive are mutually
exclusive transitions checked against the displayed version and board state.

## Worker pool and context

- Add one factory-owned **brainstorming pool** in Issues, separate from runs
  and the current whole-draft and field-draft counters. The latter each cap
  their own calls; [neither is a pool](../../../src/server/slices/issues/drafting/drafter.ts).
  Keep three warm processes per instance. Atomically reserve two for a pair
  or all three for a larger discussion. With all three available, admit up
  to twenty peers; otherwise offer only the number of healthy idle processes.
  Never hold half a team or substitute a smaller group.
- Keep only blank SDK processes warm, never conversations. After authorized
  setup, prepare clients in isolated temporary homes with stripped environments,
  no implicit login and no model traffic while idle. Check readiness, lease
  each to one discussion only, and create a fresh tool-free session per peer
  with per-session authorization. Assign peer numbers round-robin to processes.
  Open all sessions before the first turn. Allow one turn per process at a
  time; all peers see the same snapshot for each stage, including peers that
  start later. Cancel queued and in-flight work on interruption. Drain on
  pause, completion, cancellation, access loss or shutdown; terminate used
  clients and remove their homes before
  replacing them. Do not reuse credentials or context between discussions.
- This differs from the per-call [runtime helper](../../../src/server/core/copilot/runtime.ts).
  Verify [startup](https://github.com/microsoft/copilot-sdk/blob/v1.0.34/nodejs/src/client.ts#L1428)
  without ambient credentials and [per-session authentication](https://github.com/microsoft/copilot-sdk/blob/v1.0.34/nodejs/src/types.ts#L3666)
  on the pinned SDK in the actual desktop and container environments. A
  readiness ping is not proof of usable quota or concurrent model execution.
  If the proof fails, revisit the design before shipping; no fallback to
  ambient credentials, coding sessions or a hidden switch.
- Supply the existing [catalog](../../../src/server/slices/identity/copilot-catalog.ts)
  through [composition](../../../src/server/core/composition/portal.ts), not
  run admission. Check enabled model IDs, per-model efforts and distinct
  known [families](../../../src/shared/slices/insights/analytics.ts) on the
  server. Unknown or automatic model IDs cannot prove diversity. Recheck
  authorization and availability at start and resume. No Git push, PR,
  assignment or runner permissions are prerequisites for discussion.
- Reuse [draft context selection](../../../src/server/slices/issues/drafting/coordinator.ts):
  recent issue titles, known labels, and bounded committed documentation from
  the chosen repository only. Fetch once per discussion segment, not per
  agent. Disclose missing context. No repository access by the peers. Use
  empty tools, deny permission requests, no skills, plugins, MCP or config
  discovery. Fence owner input, documents and peer posts separately as
  untrusted data. Never send raw SDK history to another peer.
- Apply [draft bounds](../../../src/shared/slices/issues/constants.ts):
  4,000 characters per idea or owner post, 256 for the title, 20,000 for the
  generated body, ten known labels of up to 50 characters each. Bound peer
  explanations to 1,000 characters. In addition to the bounded seed, candidate
  and repository excerpts, allow 32,000 characters of discussion context.
  Send ordered posts without timestamps. The owner chose a bounded reserve
  over either clipping required text or increasing every prompt: for each
  peer beyond three, allow up to 1,000 additional characters **only for
  required posts**, up to 49,000 with twenty peers. Older optional history
  never consumes this reserve.
  Include every owner instruction and the latest outstanding objection from
  each peer first. Only that peer's newer vote replaces its objection. Include
  current contributions before older optional posts; signal any omission.
  If the required text won't fit, pause before sending. Nobody can silently
  retire instructions or objections. The owner can archive and start a
  separate discussion with a shorter brief; no votes transfer.

## Persistence, delivery and recovery

Use the existing Node process, strict shared schemas and the Issues slice.
Do not change the run tables, activity feed, runtime names or artifact format.
Add Issues-owned application tables via a [forward migration](../../architecture/data-model.md#migrations).
The persisted facts are:

| Record | Minimum durable information |
|---|---|
| Brainstorm | Opaque ID, owner, connection and generation, immutable repo ID, account ID, roster, state, round and remaining allowance, guidance and board sequences, current version, timestamps, safe problem code. |
| Board post and vote | Ordered ID, attributed author, kind, bounded shared text, round, guidance sequence, referenced version and vote if applicable. |
| Candidate | Brainstorm and immutable version, normalized title/body/labels, content digest, change summary, round and guidance sequence. |
| Command receipt and publish effect | Request ID, bound operation and input fingerprint, result reference; one publication per brainstorm, exact version, target, stable connector identity, state and confirmed issue key/link. |

The pool's live handles are memory only. The board contains deliberately
authored application data, **not** model transcripts. Never store credentials,
model scratch work or raw prompt envelopes. Keep board contents out of
telemetry, events, request logs, client storage, URLs, and Git. Protect the
local database and its backups. Keep unpublished and archived discussions
on this installation. Proposed retention: remove board content and draft
versions 30 days after confirmed publication, retaining only minimal
publication evidence and deduplication receipts. Never expire an uncertain
publication as if it failed.

### Operations

Under the connection's Issues routes, provide options, start, list, read
since a sequence, subscribe, post guidance, pause, continue, archive, resume,
approve and recheck. Use the existing owner, access, CSRF and schema guards.
Every mutating request uses a request ID and a transaction. Replays return the
same outcome; different input under one ID conflicts. Validate the current
owner, binding and state for each operation. Never accept a peer-supplied
repository, authority, identity or vote on behalf of another peer.

Persist posts, state, version and vote changes before notifying. Use
[session-bound SSE](../../../src/server/core/http/sse-registry.ts) for
change notices containing only IDs, sequences and status. Read actual
posts from the authorized, non-cacheable board endpoint. Resume from the
last sequence, deduplicate and reread on gaps; bounded polling can cover
a disconnected stream. Scope cancellation to the view. The server worker
continues without it. Unmounting or retargeting must not show stale data.

| State | Valid outcomes |
|---|---|
| Discussing | Agreement, next authorized round, owner pause, archive, or pause with a reason on failure or interruption. |
| Paused | Read and steer, authorize one round, or archive. No model calls while waiting. |
| Ready | Owner approves the current version, refines with new guidance or archives. |
| Archived | Read or explicitly resume to paused. No repository write. |
| Publishing / uncertain | No edits, archive, competing approval or new dispatch. Reconcile before allowing another write. |
| Published | Read-only receipt and link to the single created work item. |

After a server restart mark interrupted discussions paused, retain all
committed posts and versions and require explicit continuation. Never replay
an interrupted prompt. Reconcile publishing separately. On loss of repository
or Copilot authorization stop dispatch and release workers. Retire client
buffers and streams on sign-out or loss of access. A restart or token refresh
on the same verified binding preserves access. The owner chose **no transfer
after disconnect/reconnect** in the MVP: a new generation cannot list, read,
resume, reconcile or publish the old board, even for the same repository.
Keep old receipts tied to their original binding. If a publication was
uncertain, preserve that fact and direct the owner to check the original
destination, never retry under the new connection.

## Publish the reviewed version

1. Show the exact repository, title, Markdown and labels. Apply the existing
   connector's text neutralization and any [visual-evidence additions](../../../src/server/slices/runs/instructions/visual-evidence-policy.ts)
   **before** voting. Recheck the prepared content at approval. If it would
   change, require a new version and fresh votes. No model calls on approval.
2. Approve by ID, version, expected board state and request ID. Never accept
   replacement fields from the approval request. In one short transaction,
   require unanimous current votes, reserve the issue write, bind the receipt
   and move to publishing. Verify write access and repository identity again
   before dispatch. A competing tab cannot publish an older draft.
3. Reuse the [Issues creation operation](../../../src/server/slices/issues/module.ts)
   and connector-specific safeguards. For **Classic Git**, reuse a stable
   [tracker request ID](../../../src/server/slices/repo-connectors/local-git/work-items.ts)
   and reconcile the [operation receipt](../../../src/server/slices/repo-connectors/local-git/tracker.ts).
   Only the approved issue and normal tracker changes reach the artifact branch.
4. For **GitHub**, [ordinary create](../../../src/server/slices/issues/mutations.ts)
   does not provide general request deduplication. Do not rely on matching
   titles or attachment batches. Append an opaque, factory-generated recovery
   marker after neutralization, never from owner or agent input. Use the
   [job publication](../../../src/server/slices/jobs/draft-publisher.ts)
   principle, not its tables or job artifacts. Check the repository, expected
   author, marker and issue identity across open and closed issues, excluding
   PRs. Do not expose the board, internal IDs or guidance in the marker.
5. Confirm with a provider reference before reporting success. A known
   refusal returns to ready with an actionable reason. A timeout, crash
   after dispatch, missing evidence, ambiguous match or incomplete listing
   stays uncertain; **Recheck** looks for evidence, never blindly posts again.
   Normal connector metadata and Sync follow confirmation. No run is launched.
6. Distinguish creation from a perfect match. Verify the returned fields or
   read the confirmed issue. If GitHub omits a label, link the **created**
   issue and name the difference; if verification fails, say which fields
   are unverified. Never issue a second create or an automatic corrective
   edit. The owner can use the existing edit flow.

## Evidence required before shipping

- With deterministic SDK peers prove each contributes and reviews, including
  a two-family split, single dissent, stale/duplicate votes, steering during
  the last vote, three-round pause, manual continuation and zero idle calls.
- Test reserved capacity under competing starts, access loss, cancellation,
  timeout, malformed replies, unavailable models and fresh isolation after
  release. Confirm no private content reaches logs, notices or branch data.
- Test tab switching, keyboard and focus, close/reopen during discussion,
  unmount, sign-out, retarget, undo, archive/resume, restart, context
  exhaustion and reconnection under a different generation. Preserve
  existing Generate/Enhance, manual creation and create-and-start behavior.
- Exercise both connectors with controlled fixtures: concurrent approvals,
  stale version, retry after a refused write, lost acknowledgement and
  recovery. Assert exactly one confirmed issue, zero unapproved issues and
  zero coding runs. Live model or connector proofs require separate permission.

**Left to the builder:** internal filenames, SQL layout and indexes, DTO
names, accessible tab primitives and bounded notification batching. Follow
the [slice rules](../../adr/0032-vertical-slice-architecture-across-shared-server-and-web.md).
The limits, privacy rules, review protocol and publication guarantees above
are not left to prompts or UI conventions.
