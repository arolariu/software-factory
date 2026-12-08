# Run engine

**Status:** Proposed for review, 29 November 2026. Details [ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) (proposed). Builds on [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) (accepted), the [runtime contract](2026-11-29-runtime-contract-design.md), PR #22's run engine and `main`'s supervised task engine (PR #13).

## Intent

The run engine owns runs: it creates them, moves them through one set of states, calls the runtime adapters, writes every external effect through the effect ledger, keeps the Needs you items, and recovers every run after a restart. ADR 0018 decides the rules; this spec gives the builder the tables. It is done when the engine tests pass against fake adapters, and a run on each runtime survives a stop from every state and a crash at every effect boundary without losing or repeating a write.

## Goals and non-goals

Goals: one table of states for all three runtimes (ADR 0010 rule 4); no external write made twice or lost; every owner click applied once, every refusal with its reason; everything that waits on the owner in one place.

Non-goals: event kinds, streams and retention ([ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md)); dispatch and piece states ([ADR 0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md)); each runtime's own flow (ADRs 0012, 0013, 0019); grants ([ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md)); migrations ([ADR 0021](../../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md)); drafting, which is not a run (ADR 0014) but publishes through the same ledger.

## Platform facts this design relies on

| Fact, checked 29 November 2026 | Source |
|---|---|
| GitHub refuses a rate-limited request with 403 or 429: obey `retry-after`; else, with no quota left, wait for `x-ratelimit-reset`; else wait a minute and back off | [GitHub REST rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) |
| Azure DevOps sends `Retry-After` and `X-RateLimit-*` before it delays; a blocked request answers 429 | [Azure DevOps rate limits](https://learn.microsoft.com/en-us/azure/devops/integrate/concepts/rate-limits) |

The store is SQLite in WAL mode with one writer (ADR 0004); PR #22's migration already has the partial unique index kept here (`one_active_run_per_issue`). Assumptions, each with what confirms it:

- **E1.** A factory-managed local session ends with the factory process for good (ADR 0013's spike; if it can resume, restart resumes it).
- **E2.** A complete marker search proves a write absent (PR #22 on GitHub; ADR 0015's spike CN3 on Azure DevOps).
- **E3.** An agent task can be cancelled through an API (ADR 0012's Spike 3; else stop waits for the task).
- **E4.** A runner keeps its sessions and outbox across a factory restart and reports them in `hello` (the BYOC design's restart test).

## Design

### Where the engine sits

`src/server/runs/` (PR #22, re-cut) owns the engine, the ledger, the Needs you projection and the tables under [Records](#records-and-invariants), on a worker of the one server process (ADR 0003). Adapters reach it only through `RunHost` ([contract types](2026-11-29-runtime-contract-design.md#types)), performers reach platforms through connectors (ADR 0015), and the portal shows what the server computes ([ADR 0005](../../adr/0005-how-the-parts-connect.md) point 2).

### States and transitions

[M1](../../architecture/diagrams/m1-run-states.md) draws them. A run is created `queued`, in phase `plan` when its runtime plans, else `implement`. `RunHost.transition` refuses any move not listed here, as a defect. Every row after the first appends `run.state_changed`, with its reason; the table names the other events.

| From | To | Trigger | Guard | Other events | Needs you |
|---|---|---|---|---|---|
| — | `queued` | `start` | Probe not `unavailable`; no non-terminal run on the work item, which is no piece of one | `run.queued` | — |
| `queued` | `planning`, `working` | Work starts: the assignment confirmed, the session started, or the planner's lease accepted | `planning` if the runtime plans | `run.started` | — |
| `planning` | `awaiting_approval` | A validated revision | Within the revision limit | `plan.ready` | Opens `plan_approval` |
| `awaiting_approval` | `planning` | Request changes | Current revision, a note, revisions left | `plan.decided` | Resolves it |
| `awaiting_approval` | `filing`, `working` | Approve | `filing` with one pull request per piece | `plan.decided`, `run.phase_changed` | Resolves it |
| `awaiting_approval` | `rejected` | Reject | Its effects confirmed, sessions ended | `plan.decided` | Resolves it |
| `filing` | `working` | Filing confirmed | — | `piece.filed` | — |
| `working` | `waiting_for_merge` | Every movable piece waits for a merge | — | — | Opens `merge_needed` |
| `waiting_for_merge` | `working`, `ready_for_review` | A blocking pull request merged; nothing left to start | — | `pr.state_changed` | Resolves or closes `merge_needed` |
| `working` | `resolving_conflicts` | Work ready: last round or review skipped; inspect the pull request before merge readiness | A supported pull request target and a runtime-declared conflict capability | `conflict_resolution.started` | — |
| `resolving_conflicts` | `ready_for_review` | No conflicts (`skipped`) or conflicts resolved and revalidated | Mergeability is no longer conflicted; required checks pass | `conflict_resolution.settled` | — |
| `ready_for_review` | `resolving_conflicts` | An additional pass observes a changed PR head | Invalidate old conflict and check evidence; revalidate the new head | — | — |
| `needs_attention` | `resolving_conflicts` | Owner requests `retry_conflicts` | Retryable conflict failure, PR present, no active resolver or uncertain resolver write | Attempt recorded | Resolves the item |
| `ready_for_review` | `working` | A piece starts; a retry | — | — | — |
| `working`, `waiting_for_merge`, `ready_for_review` | `completed` | Every pull request merged, or closed where the runtime counts that as done | GitHub-managed: from any phase on a merge (ADR 0012) | `pr.state_changed` | Closes all |
| Unblocked, not `stopping` | A `needs_*` state | A blocker opens | [Precedence](#blockers-and-the-resume-state) | — | Opens `grant_renewal`, `recovery` or `attention` |
| `needs_*` | Another `needs_*` | Precedence changes | — | — | Items stay |
| `needs_*` | `resume_state` | The last blocker closes | — | — | Resolves it |
| `needs_attention`, `needs_recovery` | `queued`, `planning`, `working` | `retry` | [Retries](#retries) | — | Resolves the item |
| Non-terminal | `stopping` | `stop` | — | — | Closes all run-scoped |
| `stopping` | `stopped` | Sessions ended, nothing in flight | — | — | — |
| Non-terminal, not `stopping` | `failed` | Work item, repository or account gone, verified (`ISSUE_GONE`, `REPOSITORY_GONE`) | — | — | Closes all run-scoped |

Phases change only by `run.phase_changed`: `plan` to `implement` on approval, `implement` to `review` when a round starts, back when work returns for fixes (ADR 0019 says how several pieces report it). Each row is one transaction: the run row (`state`, `resume_state`, `state_reason`, `last_event_seq`), its events, its Needs you items and the notices `run.listed` and `needs_you.changed` (ADR 0020). The event hub hears of it after the commit.

`resolving_conflicts` is an optional pre-merge stage, not a new run phase. Its durable row copies the three-attempt and 30-minute limits, binds the expected pull-request head, and records `skipped`, `running`, `resolved` or `failed`. If a required check passes only on GitHub's test merge, the row also binds that exact base and test-merge pair; a later change to either value reopens validation. Indeterminate mergeability waits only until the copied deadline. A missing resolver capability or a terminal stage failure moves to `needs_attention`; neither path exposes merge readiness.

For a retryable conflict failure, the owner can submit `retry_conflicts` with optional trimmed guidance (at most 4,000 characters). A request receipt makes the action idempotent; admission requires a PR, a retryable state and no active resolver or uncertain resolver write. It records an ordered owner attempt, resets transient stage evidence and returns the same run to conflict resolution, without restarting planning, implementation or review. Automatic and owner attempts have separate history from the mutable stage: each retains its trigger, guidance, pinned merger and expected heads, with state, safe outcome and optional observed model updated as evidence arrives. The portal displays guidance in run detail, not activity.

The intended re-launch reads live PR/base evidence, uses a fresh resolver request and attempt-bound effect subject, fences guidance after fixed rules and preserves published commits. A failure returns to `needs_attention`; successful validation returns to `ready_for_review`, not an automatic merge. The [issue #76 plan](../../plans/issue-76/plan.md) and [decision](../../plans/issue-76/adr.md) specify this contract alongside ADRs 0010, 0018, 0023 and 0026. PR #81 remains in review: clean-head retry validation, resolver liveness on Stop, and portal pending-request recovery have open findings, so these guarantees are not yet fully verified.

The resolver session initially records the run's pinned merger model, the conflict-stage default; an absent or unavailable saved merger falls back to the pinned implementer (Auto for GitHub-managed runs), and historical runs use their pinned implementer. GitHub-managed mentions do not send a model, and a provider-reported actual model replaces the initial attribution. The session persists whether its model is configured or provider-reported; historical rows without provenance remain unknown. This stage does not merge the pull request: the final merge is an owner action.

`ready_for_review` describes the run's lifecycle readiness, not GitHub's PR state. A run still stores the last observed pull-request `draft` value separately; until an explicit owner **Mark ready** effect is observed, Control Room and Run detail continue to show **Draft** even when the conflict stage is settled.

Run detail and Control Room projections include the durable conflict-stage outcome, attempt count, limits, expected head/base evidence, deadline and safe problem code. Portal stage reporting uses `resolve_conflicts` between `review` and `merge`; a merge-ready decision exists only after the stage is `skipped` or `resolved`.

### Additional pass at the merge stage

The [issue #96 decision](../../plans/issue-96/adr.md) proposes a capability-derived additional pass, currently supported by the GitHub-managed adapter. The owner submits nonblank instructions of at most 4,000 Unicode code points with a request id and expected PR head. Admission requires an owned, supported `ready_for_review` run, an open PR at that head, and no active pass or merge write. A receipt replays an identical request; a run-owned history row records the exact instructions and starts in `requested`. The run remains `ready_for_review`: this is a sub-operation, not a new run state. While it is `requested` or `running`, both another pass and merge are unavailable.

The adapter reserves a session and a unique `mention:additional-pass:<number>` `post_comment` effect, fences the instructions after fixed rules and observes the GitHub task. An uncertain write is reconciled through the ledger, not blindly repeated. Completion records a safe `changed` or `unchanged` outcome; failure records `failed` without changing the plan or pieces. A changed head, including one observed after a failed task, invalidates the old merge evidence and returns through conflict/check validation before merge readiness. An unchanged head can retain the verified merge stage. Merge always remains a separate explicit owner action.

Optional enhancement is a transient, no-tools local session: it creates no pass, run event, platform comment or merge effect. The owner can edit the validated rewrite or undo it. Pass prompts remain in run-owned pass history for the lifetime of the run and are omitted from activity, events, logs, cost checkpoints and factory-stored transcripts. Dispatch necessarily sends the fenced instructions in the PR comment to GitHub and Copilot; the factory cannot control provider-side retention.

### Blockers and the resume state

A run can have several blockers at once, each an open Needs you item. Its state shows the most urgent: `needs_auth` (nothing works without the grant, rechecks included), then `needs_recovery` (no write starts while an outcome is unknown), then `needs_attention`. `resume_state` is set when a blocker first interrupts an unblocked state and cleared on return; it is never a `needs_*` state, `stopping` or terminal. A blocker closes by evidence (a read with the renewed grant, R52; a settled recheck), by itself (a precondition holds again, as `RUNNER_OFFLINE` on a queued run), or by the owner (a retry, an answer, the fix its reason names). `needs_recovery` becomes `needs_attention` when the evidence shows the write failed or used its attempts (`EFFECT_FAILED`). A piece's blocker holds only its piece; the run is blocked when every remaining piece is (PR #17; ADR 0019).

### The advance loop

- **Due runs.** A worker every 500 ms (like `main`'s) calls the adapter's `advance` for non-terminal runs whose `next_advance_at` is due, oldest first: one in flight per run, at most 4 at once (tunable).
- **Waking.** `RunHost.wake(run, at?)` pulls `next_advance_at` forward. Inbound signals (SDK callbacks, runner-link messages, the gateway) may only `append`, `storeMessage` and `wake`. A stored owner operation wakes its run.
- **Single flight.** Operations, `advance`, `reconcile` and retries for one run take turns in one queue.
- **Cadence.** `nextAt` is clamped to 1 s to 15 minutes ahead, 60 s if absent; a rate limit pushes it later, past 15 minutes if the platform says so, and the run page shows the wait. GitHub-managed sets its polling rate (ADR 0012).
- **Deadline.** A step gets an `AbortSignal` that fires after 2 minutes. A step that hits it or throws ends, its in-flight effects settle by recheck, and the run wakes after 5 s, doubling to 5 minutes; after 5 failed steps in a row it needs attention (`ADVANCE_FAILED`).
- **Transactions.** Reads run outside them. A state change is one transaction; an effect is reserved in one, performed outside any, settled in another.
- **After the end,** a run gets no steps, except reads of final usage for 1 hour.

### Owner operations

Every owner operation is a `POST` with a `requestId`, one per click, under the [internal API](2026-11-26-internal-api-design.md)'s rules (session cookie, `Origin`, `X-CSRF-Token`, problem details). The engine checks, in order: the request id (a repeat returns the stored receipt, even after the run ended; another body is `409 REQUEST_ID_REUSED`); a terminal run (`409 RUN_TERMINAL`); capabilities (`409 ACTION_UNAVAILABLE`); the state (`409 STATE_CONFLICT`); its own checks. One transaction stores the request, the owner's text as a run message and the first step, then `202` returns the receipt `{ runId, requestId, operation, acceptedAt }`. The rest applies in the run's turn, after any pending reconcile; outcomes arrive as events.

| Operation and route | Allowed when | Own checks and errors |
|---|---|---|
| `start`: `POST /api/connections/{id}/runs`, the contract's body, keyed by `startRequestId`; `202 {runId, state: "queued"}` | No non-terminal run on the work item | `409 RUN_ALREADY_ACTIVE` with `activeRunId` and its link; `409 PIECE_OF_ACTIVE_RUN`; `409 CAPABILITY_UNAVAILABLE` with the probe's reason and fix. Pins runtime, models, runner, loadouts, limits |
| `decidePlan`: `POST /api/runs/{id}/plan-decisions` `{requestId, revision, decision, feedback?}` | `awaiting_approval`, with `phases.plan` | `409 PLAN_REVISION_CHANGED`, `PLAN_DECISION_CLOSED`, `PLAN_REVISIONS_EXHAUSTED`; request changes needs a note (`422`) |
| `steer`: `POST /api/runs/{id}/steer` `{requestId, message, target?}` | `planning` or `working`; `talksToAgent.steer`; a live session takes messages | `409 STATE_CONFLICT` (`NO_LIVE_SESSION`); `422 STEER_TARGET_REQUIRED`, `MESSAGE_TOO_LONG` |
| `answer`: `POST /api/runs/{id}/questions/{questionId}/answer` `{requestId, text?, choice?}` | The question is open; not `stopping` | `409 QUESTION_CLOSED`; `422 MESSAGE_TOO_LONG`, or a choice it didn't offer |
| `retry`: `POST /api/runs/{id}/actions` `{requestId, action: "retry", target, pieceId?, runnerId?}`, the contract's route with `target` for `phase` | The target's row in [Retries](#retries) | `409 PIECE_BUSY` while the piece's old session is live |
| `stop`: `POST /api/runs/{id}/stop` `{requestId, confirmed: true}` | Any non-terminal state | `422` without `confirmed`. In `stopping`: `202` with the running stop's receipt |

### Retries

Frontend pull-request readiness uses the shared visual-evidence policy on live
issue labels, PR description and changed files. If evidence is missing or the
file listing cannot be verified and the PR lacks complete evidence, the run
waits in `needs_attention` with an
actionable reason; no image text is copied into run activity. The owner can
correct the PR or labels on GitHub and use Recheck. The worker also polls and
revalidates automatically, resuming the existing review or conflict-validation
path when the evidence is valid. Merge checks the evidence again; a completed
check is not cached across label, description or file changes.

The [proposed visual-evidence decision](../../plans/issue-77/adr.md) permits
descriptive Before and After capture placeholders in work items but requires
real image references in the PR at completion. For new UI, Before shows the
previous or absent state. Planner, implementer and reviewer guidance covers
capture, attachment and review; no screenshot bytes are stored in the run.
Known classification limits in the current implementation are tracked in the
[piece review](../../plans/issue-77/reviews/piece-agent-and-pr-evidence-round-4.md);
the intended contract above should not be read as proof that every path enforces it.
The factory-managed planner receives the live issue labels as untrusted context.
File classification includes client-side JavaScript and TypeScript and rendered
view paths while excluding backend-only templates and fixture paths. A piece's
own labels and changed files are checked, and the live parent labels also apply
when the piece's title or scope identifies UI work. An unrelated backend piece
does not inherit the parent label. A merged PR is rechecked before the run is
completed, including when the owner merged it outside the factory.
At GitHub's 3,000-file limit, the listing is complete only if the live PR count
confirms exactly 3,000 distinct paths. A larger or otherwise unverifiable listing
requires complete evidence or a smaller PR before the run can proceed.

A retry restarts work that failed or stalled, and never repeats what a confirmed effect did; each attempt takes new subjects from its attempt counter (R46). On BYOC, `session` with `runnerId` moves the run to another paired runner (ADR 0019).

| Target | Allowed when | GitHub-managed | Factory-managed | BYOC | Given up |
|---|---|---|---|---|---|
| `plan` | `needs_attention` in phase `plan` | The plan or revise pass again: assign again if no pull request exists, else a `retry` comment (ADR 0012) | Not offered | Resume the parked planner with the last revision and feedback, else a new one; numbering and the limit hold (PR #17) | Nothing |
| `session` | `needs_attention` in phase `implement` or `review`; on BYOC, the runner lost, offline or unpaired | The failed implement or fix pass again | Nothing pushed: a new session on a fresh clone, through `queued`. Pushed: the failed git step again, never a second pull request (as R79) | The lost sessions restart from their pushed heads, on the same runner or, with `runnerId`, another: a move | The old workspace, kept 24 hours; on a move, the old leases (`RUN_MOVED`) |
| `review` | A review reason (GitHub-managed); a piece blocked on its reviewer (BYOC) | Request Copilot code review again on the head | Not offered | A new reviewer on the piece's head; the round count holds | The failed round's verdict |
| `piece` | A piece `failed`, `closed` or blocked on the owner; the run `working`, `waiting_for_merge`, `ready_for_review` or `needs_attention` | Not offered | Not offered | Resume the implementer that has a pull request (R79), else a new one from the last pushed head; a closed pull request gets a replacement, never a reopen | The piece's unsettled effects on its closed pull request, `abandoned` (R91) |
| `recheck` | The run or a piece in `needs_recovery`, or the run waiting for visual evidence | Recheck uncertain effects or visual evidence | Same | Same, plus the runner's leases | Nothing |

Elsewhere a retry answers `409 STATE_CONFLICT`; where "Not offered", `409 ACTION_UNAVAILABLE` (`NOT_SUPPORTED`).

### Stop

Stop always works and never closes issues or pull requests. In one transaction the request is stored, the run becomes `stopping` with `resume_state` cleared, reserved effects that haven't started fail (`RUN_STOPPED`), and open run-scoped Needs you items close (questions by `question.closed`, `run_stopped`), so nothing asks the owner for an action that would now be refused. Then:

1. No platform call starts except reads and the stop's own effects (R68); in-flight effects settle by their answer or a recheck.
2. The adapter's `cancel` ends the sessions. GitHub-managed cancels the agent task if an API allows (E3), else links it, and waits, polling every 60 s, until no task is `queued`, `in_progress` or `waiting_for_user`; GitHub's task limit bounds it (ADR 0012). Factory-managed aborts the session, discards the workspace, and stops the Copilot runtime process after 30 s (ADR 0013). BYOC sends `lease.revoke`; containers die within 30 s, `token.get` is refused for a stopping run, so nothing is pushed, and a lapsed lease (3 minutes without a heartbeat) counts as ended (ADR 0019).
3. Once every session has ended and nothing is in flight, each uncertain effect gets one recheck, those still unknown become `abandoned` (`RUN_STOPPED`), and the run becomes `stopped`. Final usage may follow.

After 5 minutes in `stopping`, the run page says what the run still waits for. [S11](../../architecture/diagrams/s11-stop-and-recovery.md) draws it.

### Restart

1. Migrations run after a backup, or the factory refuses to start (ADR 0021).
2. Non-terminal runs are marked pending in memory. The API serves reads, and keeps storing owner requests and answering `202`, but applies none to a run before its reconcile ends.
3. Every `in_flight` effect becomes `uncertain`: its answer died with the process.
4. Each `uncertain` effect is rechecked, reads only: found is `confirmed`; proven absent goes back to `reserved` while attempts remain, else `failed`; unknown stays, and its run or piece needs recovery.
5. Requests stored before or during the restart and not yet applied wait for their run's reconcile; subjects derive from the request id, so applying one again writes nothing twice.
6. Each non-terminal run is reconciled, oldest first. GitHub-managed re-reads assignees, agent tasks, the pull request and its commits, marked comments, reviews and held workflow runs (ADR 0012 rule 23). Factory-managed: a live session ended with the process (E1), so `session.ended` with `failed` and `needs_attention` (`SESSION_LOST`), workspace kept; a run in its git steps continues from its workspace record (ADR 0013). BYOC waits for `hello`: reported leases are readopted at a new epoch, or revoked if unneeded; a lease without `hello` lapses 3 minutes after the restart, then follows ADR 0019 (`RUNNER_LOST`).
7. A run's mark clears when its reconcile ends; only then do its stored requests apply, in request order (ADR 0018 rule 17); `advance` resumes; queued runs start.

Separately, the current portal worker schedules one cost hydration pass after its startup recovery and module construction, after migrations. It runs asynchronously and does not gate API readiness or run reconciliation. The pass selects at most 50 sessions with source identities: those without a measured checkpoint first, then active and inactive sessions with a measured checkpoint, in that order. The pass has a 30-second deadline and 5-second source deadlines. It first attempts to recover provable persisted boundaries, then uses the normal run access and provider ports. A missing grant, unavailable source, timeout or per-run failure leaves existing checkpoints intact and does not stop other candidates; logs contain counts and stable codes, not provider payloads. A later startup can try again.

### The effect ledger

[M6](../../architecture/diagrams/m6-effect-ledger-entry.md) draws one entry.

- **Reserve** in the caller's transaction, unique per run (or draft), kind and subject; subjects come from durable state (request id, revision, piece, round, attempt: R39, R46), so a repeat finds the same row.
- **Perform.** The effects runner commits `in_flight`, checks the run isn't stopping or terminal (R68), and calls the kind's one performer outside any transaction.
- **Settle.** A platform reference: `confirmed`. A definitive refusal (a 4xx other than a rate limit or an auth failure): `failed`. A rate limit or auth failure wrote nothing: back to `reserved` until the wait or the renewal. Anything else (timeout, 5xx, lost connection, crash): `uncertain`, and the run or piece needs recovery.
- **Recheck**, at a restart and on the owner's `recheck`: `findEffect` (ADR 0015) answers found, absent or unknown; a search that hits its page bound never proves absence.
- **Attempts.** Proven absent before the third perform: back to `reserved` and performed again, which is no blind retry. At 3: `failed` (`PROVIDER_ERROR`, R78), and the run or piece needs attention.
- **Abandoned:** an unsettled effect whose outcome no longer matters, with its cause (`PIECE_RETRIED`, `RUN_STOPPED`, `RUN_FAILED`); the run page says its outcome is unknown.
- **Markers.** Text writes end with `<!-- software-factory run=<run-id> effect=<effect-id> -->` (`draft=` for drafts), after neutralization ([markers](2026-11-29-connectors-and-azure-devops-design.md#markers)).
- **Scope.** An effect naming a piece blocks only that piece. On BYOC, pushes, pull requests, findings comments and a pull request's work-item link name their piece; filing, and everything on the other runtimes, is run-wide.

| Kind | Subject | Evidence: confirmed by; recheck finds |
|---|---|---|
| `assign_copilot`, `unassign_copilot` | `issue:<n>:attempt:<k>` | The assignee, plus a task since the reservation |
| `post_comment` | `<purpose>:<ordinal>`, `steer:<request-id>`, `answer:<question-id>` | The comment id; the marker among the owner's comments since the reservation |
| `request_copilot_review` | `round:<r>:<head-sha>` | `2xx` or `409`; a review requested or done on that head |
| `approve_workflow_run` | `workflow-run:<id>:<head-sha>` | No longer held; approve again only if still held on that head |
| `close_pull_request`, `cancel_agent_task` | `pull:<n>`, `task:<id>` | Reads closed, or terminal |
| `push_branch` | `branch:<name>:<sha>` | The remote head is the commit; no branch is absent, another commit unknown |
| `open_pull_request` | `pull-request:<branch>` | Number and URL; a pull request from the branch with the marker |
| `create_issue`, `create_child_work_item` | `piece:<id>:item:<attempt>` | Id and URL; the marker among the owner's work items since the reservation |
| `link_sub_issue`, `add_dependency`, `link_work_item` | `link:<from>:<relation>:<to>` | The relation exists (linking is an ensure) |
| `create_work_item` | `draft:<id>:version:<v>` | Id and URL; the marker with the draft id (a draft, ADR 0014) |
| `update_work_item` | Reserved, no v1 caller (ADR 0015) | — |

GitHub-managed subjects are ADR 0012's spec's; the rest are proposed, and ADR 0019 may refine those of pieces. Drafts write the same ledger, keyed by `draft_id`, through the engine's ledger port, so one effects runner and one recheck path serve every write.

### Needs you

Run-scoped items are written in the transaction of their run event, so a rebuild from events gives the same items. Factory-scoped items have no run; their modules open and close them through the engine's Needs you port, with a `needs_you.changed` notice (ADR 0020). Each item names its action and is `open`, then `resolved` (acted on) or `closed` (moot); an ended run closes what is left.

| Kind | Scope | Opened by | Action | Resolved by | Closed by |
|---|---|---|---|---|---|
| `plan_approval` | Run | `plan.ready` | Approve, request changes, reject | `plan.decided` | A newer `plan.ready`; stop |
| `question` | Run or piece | `question.asked` | Answer, or open the task on GitHub | `question.answered` | `question.closed`; stop |
| `workflow_approval` | Run (GitHub-managed) | `workflow.approval_needed` | Approve on GitHub | `workflow.approved` | `pr.head_changed`; stop |
| `merge_needed` | Run (BYOC) | `waiting_for_merge`, one per blocking pull request | Merge on the platform | `pr.state_changed` to merged | Closed unmerged; stop |
| `grant_renewal` | Run | `needs_auth`: the run's blocker, naming the grant | By the grant (ADR 0022): "Sign in to GitHub again" (owner grant), "Approve Copilot again for {runner}" (BYOC grant) or "Sign in to Microsoft again for {organization}" (organization grant) | Leaving `needs_auth` | Stop |
| `recovery` | Run or piece | `needs_recovery` | Recheck | Leaving it | Stop |
| `attention` | Run or piece | `needs_attention`, or a piece blocked on the owner | Retry, or the fix its reason names | Leaving it | Stop |
| `grant_renewal` | Factory: one per grant that needs renewal | `identity` (ADR 0022); names the grant and lists the runs that wait on it | The same text as the run's item, by the grant's kind | The grant renewed | The grant revoked, or its runner unpaired |
| `tool_changes` | Factory | Factory MCP gateway (ADR 0017) | Review the tools | Accepted | A newer listing |
| `plugin_update` | Factory | `customizations` (ADR 0016) | Review the update | Accepted or declined | A newer import |

The first four kinds are decisions. `merge_needed` is new: PR #20 shows "Merge needed" as a decision, and merging stays on the platform (ADR 0011 rule 7). The portal shows one Needs you entry per grant, with its waiting runs under it; for a BYOC grant, `byoc` also marks the runner `needs_copilot` ([M4](../../architecture/diagrams/m4-runner-and-lease-states.md)).

**The "N need you" pill.** `GET /api/needs-you` answers `{ items, counts: { runs, factory, decisions } }`: runs with at least one open item (PR #20 counts runs, not items), open factory-scoped items, open decisions. The pill shows `runs + factory`, amber while a decision is open; lists put decisions first, then the oldest (PR #20). A factory-scoped `grant_renewal` counts in `factory` only while no run waits on its grant; once a run does, the run is what counts.

### Limits and timeouts

A run copies its limits into `limits_json` at start, and nothing changes them afterwards (ADR 0011 rule 8). Tunable values are never zero. A stuck timer, such as the reviewer's (R59), counts from when its session starts running (BYOC: from `lease.accept`), never while it is queued, offered or parked.

| Value | Default | Pinned | Owner |
|---|---|---|---|
| Plan revisions; review rounds; pieces | 3; 2; 1 to 6 | Yes | ADR 0019 (ADR 0001's limits); ADR 0012 for GitHub-managed |
| Running BYOC sessions, account-wide | 3 | No, read at dispatch | ADR 0011 rule 8; ADR 0019 |
| Lease lapse; lapse window | 3 minutes; 30 minutes | No | BYOC design; ADR 0019 |
| Factory-managed active-time cap; question wait | 30 minutes each | Yes | ADR 0013 |
| GitHub-managed polling | 30 s active, 60 s otherwise | No | ADR 0012 (R82) |
| No task after a pass; review not done | 10 minutes (R83); 30 minutes | Yes | ADR 0012's spec |
| Reviewer stuck; pending checks | 10 minutes (R59); 30 minutes (R75) | Yes | ADR 0019 |
| Owner's message length; effect attempts | 4,000 characters; 3 (R78) | Yes | Runtime contract spec; ADR 0018 |
| Advances at once; step deadline; cadence | 4; 2 minutes; 1 s to 15 minutes, 60 s idle | No | This spec |
| Failed steps before `ADVANCE_FAILED`; final usage reads | 5; 1 hour | No | This spec |
| Factory-managed abort grace; stop notice | 30 s; 5 minutes | No | This spec, for ADR 0013 |
| Workspace kept after a failure | 24 hours | No | ADR 0013 |

### Run messages and usage

- **Kinds:** `question` (an agent's, with up to 6 choices), `answer`, `steer`, `plan_feedback`; author `owner` or `session`.
- **Order:** stored before the adapter is called and before any event names it; events carry the `messageId` only.
- **Size:** the owner's text at most 4,000 characters (`422 MESSAGE_TOO_LONG`); an agent's question as its runtime allows (BYOC's `ask_owner`: 1,000 characters), longer text cut with a visible "(cut)"; request changes needs a note (PR #20).
- **Once:** a question takes one answer; another is `409 QUESTION_CLOSED`.
- **Custody:** stored as written, neutralized only when a connector posts it (ADR 0023), never logged or in events, deleted with its run.
- **Usage:** The current GitHub-managed and factory-managed observers checkpoint normalized Tasks API and SDK observations under `runs`; Tasks API wins when measured, SDK is the fallback, never both for the same pass and source. `run_sessions` retains the latest sample; `run_cost_checkpoints` retains stage attribution and source coverage across restarts. A reused cumulative task uses the prior coverage as its baseline; where a boundary cannot be proved, its stage remains unmeasured rather than guessed. Null is unmeasured, not zero; an all-zero SDK sample is unmeasured (R31). Merge has no measured Copilot session cost. Run detail, list and overview project measured checkpoint usage, retaining known aggregate-only coverage when its stage split is unknown.
- **Checkpoint writes:** the run, stage, run-session pass, source kind and source identity form the key. Observation markers order upserts, so repeated or stale observations cannot add a second count or overwrite a newer checkpoint; recovery can fill provable missing values. Checkpoints contain no prompts, transcripts, credentials or provider payloads and remain with their run.

### Engine tests

Against fake adapters and performers, with crash hooks at every boundary, beside the [contract tests](2026-11-29-runtime-contract-design.md#contract-tests). Every change to `src/server/runs/` keeps them passing.

1. **Table:** every move outside the table is refused.
2. **One transaction:** a crash before the commit leaves neither state nor event; listeners see committed events only.
3. **One active run:** two concurrent starts give one run and one `RUN_ALREADY_ACTIVE`.
4. **Replays:** a repeated request returns its receipt, across a restart and after the end; another body gives `REQUEST_ID_REUSED`.
5. **Single flight:** two wakes give one `advance`; an operation waits for the step in flight.
6. **Crash matrix:** a crash before reserve, after reserve, after `in_flight`, and after the platform answered but before confirm, for every kind, never repeats or loses a write.
7. **Attempts:** proven absent three times fails with `PROVIDER_ERROR` and needs attention.
8. **Stop:** from every reachable state to `stopped`; nothing reserved or written after `stopping`; every run-scoped item closed; a second stop returns the first receipt.
9. **Restart:** steps in order; no request applied before its run's reconcile.
10. **Projection:** items rebuilt from events equal the stored items.
11. **Precedence:** `needs_auth`, then `needs_recovery`, then `needs_attention`; back to `resume_state` when the last closes.
12. **Pins:** a Settings change alters no running run.
13. **Terminal:** every operation answers `RUN_TERMINAL`; only final usage follows; every effect is `confirmed`, `failed` or `abandoned`.
14. **Retry:** a confirmed effect is never performed again.
15. **Usage and secrets:** no sample means unmeasured, never zero; planted tokens and message text never reach events or logs.

### What PR #22 keeps

| PR #22 file or module | Verdict | What happens |
|---|---|---|
| `engine.ts` | Change | The single-flight loop stays; phases move into adapters; transitions go through the table |
| `effects-runner.ts` | Keep | Reserve, perform, reconcile, settle (R39, R68, R78), plus `abandoned`, drafts and the contract's kinds |
| `states.ts` | Change | Gains `queued`, this table and precedence |
| `commands.ts`, `reads.ts` | Change | Request ids and this spec's codes; reads add Needs you, events, available actions |
| `run-store`, `run-effects` | Keep | Re-cut to the tables below |
| `capabilities.ts`, `access.ts` | Change | The adapters' probes and capability declarations |
| `work-modes.ts`, `turns.ts`, `phase.ts` | Drop | GitHub-managed's path moves to its adapter (ADR 0012); the cloud-session path goes |
| `phases/*`, `scheduler.ts`, `plan.ts`, `verdict.ts`, `review-policy.ts` | Move | Planning, filing, pieces and rounds to BYOC (ADR 0019); passes and rounds to GitHub-managed (ADR 0012) |
| `checks.ts`, `evidence.ts`, `session-url.ts`, `usage.ts`, `models.ts` | Keep | R58, R70, R75; R33; usage sources `agent-tasks`, `sdk`, `runner` (R29, R31) |
| `instructions.ts` | Change | One prompt set per adapter, untrusted text fenced (ADR 0023) |
| `github/*` | Move | Reads and generic writes to the GitHub connector; assignment, tasks and Copilot code review to the GitHub-managed adapter |
| `copilot/sessions.ts` | Drop | The SDK refuses factory cloud sessions |
| `module.ts`, `types.ts` | Change | The root registers adapters and performers; shared types to `src/server/runtimes/contract.ts` |
| `fake-ports.ts`, `proofs/` | Change | Fakes grow into the test harness; GitHub proofs feed ADR 0012's spikes |
| `src/web/runs/` | Drop | PR #20's Run page replaces it |
| The neutralizer `inert` (R18, R19, R32, R35); the poller (R82) | Keep | Moves into the connectors (ADR 0023); each adapter sets its cadence |
| `011-team-runs.sql` | Change | A timestamped migration (ADR 0021); `team_runs` and `RUNS_DISABLED` go (ADR 0011) |

## Records and invariants

Proposed: one migration named as ADR 0021 says re-cuts PR #22's tables, with `main`'s conventions (opaque text ids, millisecond `*_at`, `*_json`, 0 or 1 booleans, `STRICT`, user keys kept).

| Table | Columns that matter here |
|---|---|
| `runs` | New or changed against PR #22: `user_id`, `runtime` (never updated), `runner_id` (changes only when the owner moves a BYOC run), `models_json`, `resume_state`, `state_reason`, `state_detail` (≤ 200 characters), `phase`, `limits_json`, `last_event_seq`, `next_advance_at`, `ended_at`. Partial unique `(repo_id, work_item_key)` over non-terminal states; unique `(user_id, start_request_id)` |
| `run_requests` | `run_id`, `request_id`, `operation` (`start`, `decide_plan`, `steer`, `answer`, `retry`, `stop`), `fingerprint` (SHA-256 of the canonical body), `receipt_json`, `accepted_at`, `applied_at`; unique `(run_id, request_id)` |
| `run_messages` | `id`, `run_id`, `kind`, `author`, `session_id`, `question_id`, `text`, `choices_json`; one answer per question |
| `run_effects` | `id`, `run_id` or `draft_id` (exactly one), `piece_id`, `kind`, `subject`, `state`, `performer` (`factory`, `runner`), `attempts`, `platform_ref` (PR #22's `provider_ref`), `problem_code`, `request_id`, `connection_generation`, `reserved_at`, `settled_at`; unique `(run_id, kind, subject)` and `(draft_id, kind, subject)`; `platform_ref` set exactly when `confirmed` |
| `run_sessions` | `run_id`, `piece_id`, `role`, `model`, `upstream_ref`, `url`, `state`, `outcome`, `usage_source`, `ai_credits`, `premium_requests` (null: unmeasured), `started_at`, `ended_at`; PR #22's one-active-session indexes |
| `run_additional_passes` | Run-owned `(run_id, number)` history with unique `(run_id, request_id)`, exact bounded `prompt`, PR number and expected head, state, session, safe outcome, head-change indicator and timestamps; one `requested` or `running` row per run |
| `run_cost_checkpoints` | Current PR #70: key `(run_id, stage, run_session_id, source, source_id)`; normalized usage, cumulative source coverage and monotonic observation marker; retained with the run |
| `run_events`; `run_plan_revisions`, `run_review_rounds` | The envelope, unique `(run_id, seq)`, append-only (ADR 0020); PR #22's, plus ADR 0012's fields |
| `needs_you_items` | `id`, `kind`, `scope` (`run`, `factory`), `run_id`, `piece_id`, `subject`, `action`, `reason`, `decision`, `state` (`open`, `resolved`, `closed`), `opened_seq`, `closed_seq`, `opened_at`, `closed_at`; one open item per run or scope, kind and subject |

`run_pieces` and `run_piece_dependencies` are ADR 0019's.

1. A run's `runtime` never changes, and only its own adapter is called for it.
2. At most one non-terminal run per work item, and none on a piece of a non-terminal run.
3. Each state change commits with one `run.state_changed` and gapless `seq`, before any listener hears.
4. `resume_state` is set exactly while the state is a `needs_*` state, and is never a `needs_*` state, `stopping` or terminal.
5. Every external write has a ledger row first; `confirmed` carries a platform reference.
6. After `stopping`, nothing is reserved or started but the stop's own effects.
7. A terminal run has no live session, no open run-scoped item, and only `confirmed`, `failed` or `abandoned` effects.
8. A request applies once; `limits_json` never changes; a question has at most one answer.
9. No token, secret, prompt or transcript is stored in `runs`, `run_effects`, `run_events` or `needs_you_items`.

## HTTP and protocol additions

All proposed. The write routes are in [Owner operations](#owner-operations); the reads gain:

- `GET /api/runs/{id}`: `resumeState`, `stateReason`, `limits`, the unsettled and abandoned effects, and `availableActions`, each enabled or with its reason.
- `GET /api/needs-you`: `{ items, counts: { runs, factory, decisions } }`.

| Code | When |
|---|---|
| `409 RUN_ALREADY_ACTIVE` | A start on a work item with a non-terminal run; carries `activeRunId` and its link |
| `409 RUN_TERMINAL` | Any operation on an ended run; replaces `ACTION_UNAVAILABLE`'s `TERMINAL` |
| `409 STATE_CONFLICT` | Not allowed in the current state; carries `state` and `reason` (`NOT_IN_STATE`, `NO_LIVE_SESSION`, which leave `ACTION_UNAVAILABLE`) |
| `409 REQUEST_ID_REUSED` | A request id seen with another body (`main`'s code) |
| `409 ACTION_UNAVAILABLE` | Only `NOT_SUPPORTED`: the runtime lacks the capability |

The contract's other codes stand, and `retry` keeps its route; `ALREADY_STOPPING` retires, since a second stop gets the first one's receipt. Reasons added: `EFFECT_UNCERTAIN` and `EFFECT_FAILED` (PR #20's), `ADVANCE_FAILED`; effect causes `RUN_STOPPED`, `RUN_FAILED`, `PIECE_RETRIED`, `PROVIDER_ERROR`.

## Failure handling and recovery

| Situation | What the engine does |
|---|---|
| A read or poll fails | Retries by itself, from 5 s doubling to 5 minutes, and keeps the state; after 15 minutes the run page shows PR #20's "Stale since 12:52" |
| A rate limit; a `401` or lost access | Waits as the platform says, never failing a run (ADR 0015 rule 10); `needs_auth`, left only on evidence (R52, R53), never inherited by another account (PR #17) |
| A database write fails | The transaction rolls back and the operation answers `503`; nothing is half done |

Uncertain writes, failing steps and restarts: [the ledger](#the-effect-ledger), [the advance loop](#the-advance-loop), [Restart](#restart).

## Trust and permissions

Every external write starts from an owner action; a started run acts within its pinned limits (ADR 0011 rule 7), and after `stopping` only reads and the stop's own effects go out. Requests, receipts, events and items carry references, never tokens; adapters get tokens per call (ADR 0022). Run messages and plans are bounded, never logged or in events, and neutralized when posted ([ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)).

## Portal

In [PR #20](https://github.com/arolariu/software-factory/pull/20)'s terms:

- **Run page:** "What needs you" pins the run's open items, decisions first, each with its one action. **Retry planning**, **Retry piece**, **Retry review**, **Retry** and **Recheck** come from `availableActions`; one that isn't available says why (ADR 0011 rule 6). Recheck lists each unsettled write in plain words ("A comment on pull request 61 may have been posted"), and a stopped run lists its abandoned writes the same way.
- **Stopping:** "Stopping: waiting for 2 sessions", with links; after 5 minutes it names what is still live, and a GitHub-managed run without a cancel API links **Stop Copilot on GitHub**.
- **Ended runs** are read-only, with **Start a new run** (Configure run on the same work item); the new run links "Previous run".
- **Top bar:** the "N need you" pill, amber while a decision is open, opens Runs › Needs you. Configure run shows the limits it will pin; Settings says changes apply to new runs; an unknown state reads "Unknown state", never a raw code.

## Proofs and spikes before building

None of its own: the engine runs against fakes. It relies on the spikes behind E1 to E4, and one measurement (steps per minute and transaction time with 30 non-terminal runs, PR #20's scale) sets the pool and the idle cadence.

## Acceptance

1. The engine tests pass, and so does the contract suite for all three adapters.
2. Two starts at once on one work item make one run; the other answers `409 RUN_ALREADY_ACTIVE` with its id.
3. A crash at every effect boundary of every kind neither repeats nor loses a write; what evidence can't settle waits in `needs_recovery` until Recheck settles it.
4. Stop from every reachable state on every runtime ends `stopped`, with no write after `stopping` but the stop's own.
5. After a restart, GitHub-managed writes nothing before reading GitHub; a factory-managed run whose session was live is `needs_attention` (`SESSION_LOST`); a BYOC lease is readopted on `hello`.
6. A grant failing during recovery shows `needs_auth`, then `needs_recovery` after renewal, then the interrupted state; an ended run answers `409 RUN_TERMINAL`, and **Start a new run** makes a second one.

## Left to the builder

Table layouts within the invariants; id formats; the canonical form behind `fingerprint`; pool, cadence and backoff within the bounds above; how due runs are found; read-model shapes; the reasons' wording (the API spec).

## References

- ADRs: [0004](../../adr/0004-storage-embedded-sqlite-and-a-separate-vault.md) · [0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md) · [0012](../../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) · [0013](../../adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) · [0014](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md) · [0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md) · [0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) · [0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md)
- Specs: [GitHub-managed](2026-11-29-github-managed-runtime-design.md) · [factory-managed and drafting](2026-11-29-factory-managed-runtime-and-drafting-design.md) · [BYOC runs and dispatch](2026-11-29-byoc-runs-and-dispatch-design.md) · [events and live updates](2026-11-29-events-and-live-updates-design.md) · [identity and tokens](2026-11-29-identity-and-tokens-design.md) · [GitHub team runs (PR #17)](2026-11-28-github-team-runs-design.md)
- [S10](../../architecture/diagrams/s10-needs-you.md) · [M2](../../architecture/diagrams/m2-github-agent-task-states.md) · [M4](../../architecture/diagrams/m4-runner-and-lease-states.md) · [Glossary](../../../GLOSSARY.md) · PR #22 and its rulings: https://github.com/arolariu/software-factory/pull/22
