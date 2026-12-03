# BYOC runs and dispatch

**Status:** Proposed for review, 29 November 2026. Details [ADR 0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md) (proposed). Builds on the [BYOC runner design](2026-11-29-byoc-runner-design.md) with ADRs 0007–0009, the [runtime contract](2026-11-29-runtime-contract-design.md), the [run engine](2026-11-29-run-engine-design.md) and [GitHub team runs](2026-11-28-github-team-runs-design.md) (PR #17, with PR #22's rulings).

## Intent

A BYOC run turns one work item into a swarm: a planner proposes pieces, the owner approves, the factory files them, implementers work on them on the owner's runner, a reviewer checks each pull request, and the owner merges. This design fixes how sessions are dispatched (which runner, how much room, in which order), what a waiting session does, what happens when a runner disappears, and how pieces move from filing to merge.

**Done when**, with one runner of capacity 2 and the default limit of 3, a run files 3 pieces, one depending on another; two implementers run while the third waits for a merge; findings go back to the parked implementer; a runner back within the lapse window loses nothing, and one gone longer leaves the run in `needs_recovery` with `RUNNER_LOST` until the owner moves it to a second runner, which continues each piece from its pushed head. On Azure DevOps the pieces are child work items.

## Goals and non-goals

Goals: one runner per run and one queue for the account; parking that frees room; filing, rounds and replacements that survive restarts without duplicates; waits that explain themselves; lost runners bounded in time and recoverable by the owner.

Non-goals: failover, spreading a run over runners, stacked pieces, preemption, a per-run cap; sub-agents inside a session; marking ready, merging or closing pull requests; merge conflicts and CI fixes outside review rounds (PR #17). The runner link, pairing, tokens and containers stay with the BYOC runner design; run states, retries, stop and Needs you with [ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md); events with [ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md).

## Platform facts this design relies on

| Fact | Source |
|---|---|
| GitHub's REST API adds and lists sub-issues and `blocked_by` dependencies | PR #17's platform facts, checked 28 November 2026 |
| Workflow runs on Copilot's pushes wait for approval unless a repository setting lets them run | GitHub Docs, checked 29 November 2026 |
| Secondary limits: 80 content-creating requests a minute, 500 an hour | GitHub REST rate limits, checked 29 November 2026 |
| Entra access tokens last 60 to 90 minutes and can't be revoked early; Azure DevOps may reject one early with a claims challenge | Microsoft Learn, checked 29 November 2026 |

Design inputs from the BYOC runner design: heartbeats every 30 s, a lapse after 3 minutes without one, 2 CPUs and 3 GiB per container, parking after a turn or 10 minutes of waiting, and the push guard (HTTPS, hooks off, the session branch only, never forced).

| Assumption | Confirmed by |
|---|---|
| BA1. A runner push with the owner's GitHub App user token runs the repository's workflows without the hold on Copilot's pushes | Spike BD1 |
| BA2. A parked session resumes in a new container from its checkout and Copilot home, and a pending `ask_owner` call takes the answer as its result | BYOC Proof 4 |
| BA3. The owner's Copilot plan runs 3 sessions at once without serializing them | BYOC Proof 7 |
| BA4. The runner reads cores, memory and free disk as its container engine sees them (the engine's VM on Windows and macOS) | BYOC Proof 6, extended |
| BA5. The owner's GitHub App user token creates sub-issues and `blocked_by` dependencies | Spike BD2 |
| BA6. Azure DevOps creates a child with its parent link in one request, and dependency links work on every process | Connectors spike CN4 |

## Design

### The swarm end to end

| Step | What happens | Run | Pieces | Events |
|---|---|---|---|---|
| Start | The probe passes; the planner is queued | `queued` | — | `run.queued` |
| Planner | Room: offered and accepted | `planning`, phase `plan` | — | `run.started`, `session.started` |
| Plan | `submit_plan` validated (one correction, PR #17); the planner parks | `awaiting_approval` | — | `plan.ready` |
| Decision | Changes: the planner resumes. Reject or approve: its lease is revoked | `planning`, `rejected` or `filing`; phase `implement` | `pending` | `plan.decided` |
| Filing | Work items, parent links, dependencies, the plan comment | `filing` | `filed`, or `blocked` behind a prerequisite | `piece.filed`, `piece.state_changed` |
| Implement | One implementer per `filed` piece, as room allows | `working` | `implementing` | `session.queued`, `session.started` |
| Push | `token.get` reserves `push_branch`, `git.pushed` confirms it; the first opens the draft pull request | `working` | — | `pr.head_changed`, `pr.opened` |
| Review | The implementer parks; round n's reviewer is queued at head H | `working` | `in_review` | `review.requested` |
| Verdict | A fix session, or the piece is ready | `working` | `revising`, `ready` | `review.completed`, `fix.requested` |
| Wait | Nothing left to start | `waiting_for_merge`, `ready_for_review` | `ready`, `blocked` | `run.state_changed` |
| Merge | The owner merges; the piece's sessions retire; dependents become startable | `working`, `completed` | `merged`; dependents `filed` | `pr.state_changed` |

**Phase** (proposed here, as the run engine spec leaves it to ADR 0019): `plan` until approval; then `review` while a piece is in review and none is filed, implementing or revising (PR #20's station rule), else `implement`.

**Polling.** Most progress arrives over the runner link. For merges, closes, others' pushes and checks, the BYOC adapter reads each open piece pull request every 30 s while the run is `working` and every 60 s in `waiting_for_merge` or `ready_for_review` (PR #22 R82), with ADR 0020's conditional requests, and at once after `git.pushed`.

### Pieces

| State | Meaning |
|---|---|
| `pending` | Approved; its work item isn't confirmed yet |
| `filed` | Filed, every prerequisite merged: its implementer waits for room or starts |
| `blocked` | A prerequisite's pull request isn't merged |
| `implementing` | The implementer runs, until its turn ends with a pushed head |
| `in_review`, `revising` | A round is open for the current head; a fix session works on its findings |
| `ready` | Approved or out of rounds; the draft pull request waits for the owner |
| `merged`, `closed` | Its pull request was merged, or closed unmerged |
| `failed` | A write for it failed for good (R78), or its work item is gone |
| `needs_recovery` | An uncertain effect, or a session lost with its runner; keeps `resume_state` |

Moves: `pending` → `filed` at `piece.filed`, → `blocked` at the end of filing if it has a prerequisite; `blocked` → `filed` when the last prerequisite merges; `filed` → `implementing` on `lease.accept` → `in_review` when the turn ends with a pushed head → `revising` or `ready` on the verdict; `revising` → `in_review`, or `ready` after the last round's fix; with a pull request, → `merged` or `closed` whenever the platform says so (R64); `closed` or `failed` → `filed` on Retry piece; `needs_recovery` → `resume_state` once settled.

**Blockers** say what a piece waits for from the owner without changing its state (PR #22's split); `blocker_detail` holds the code:

| Blocker | Set when | Cleared by |
|---|---|---|
| `agent_waiting` | Its session asked the owner (`ask_owner`) | The answer, or the question closing |
| `implementer_failed` | An implementer or fix session failed: not started, declined 3 times, crashed, no push (`NO_PUSH`), missing after readoption | Retry piece |
| `reviewer_failed` | The reviewer failed or ended without `submit_review` | Retry review |
| `effect_uncertain`, `runner_lost` | An uncertain effect; a running session when the runner was lost | Recheck, readoption, retry, move |
| `prerequisite_closed` | A prerequisite was closed unmerged | Retry piece on it, then its merge |

PR #22's `workflow_approval` and `deployment_approval` don't apply: runner pushes are the owner's (BA1), and checks held by a deployment gate are `held` under the bounded checks wait.

**The run follows its pieces** after filing; the first match wins:

1. Every piece `merged` or `closed`: `completed`.
2. A piece is `filed`, `implementing`, `in_review` or `revising` without a blocker: `working`.
3. A `blocked` piece waits only on `ready` prerequisites: `waiting_for_merge`.
4. Every remaining piece is `ready`: `ready_for_review`.
5. Otherwise: `needs_attention` with `PIECES_BLOCKED`.

Run-wide conditions come first: an uncertain run-wide effect or a lost runner (`needs_recovery`), a grant that needs renewal or was revoked (`needs_auth`); a blocker interrupts any unblocked state, `filing` and `waiting_for_merge` included (ADR 0018's precedence).

### Filing

On approval the factory writes the `run_pieces` rows (`pending`) and `run_piece_dependencies`, then reserves these run-wide effects (R50), in order, with the run engine's subject patterns:

| Write | GitHub | Azure DevOps | Subject |
|---|---|---|---|
| Each piece's work item, in plan order | `create_issue`: title, scope, acceptance checks, a link to the run's issue | `create_child_work_item`: the connection's piece type, else the task backlog's default, else `Task`; the run's area and iteration | `piece:<id>:item:<attempt>` |
| Its parent link | `link_sub_issue` | None: made with the child (BA6) | `link:<piece>:parent:<run-item>` |
| A dependency, A after B | `add_dependency`: A `blocked_by` B | `link_work_item` (dependency) | `link:<A>:depends_on:<B>` |
| The plan comment on the run's work item | `post_comment` | `post_comment` | `plan:<revision>` |

Callers take the kinds from the connector's capabilities, never from the platform's name ([connectors design](2026-11-29-connectors-and-azure-devops-design.md)). Planner text is neutralized (R19), and every body ends with the connector's marker, which recheck searches for. An uncertain filing effect moves the run to `needs_recovery`, a failed one to `needs_attention` with `EFFECT_FAILED`. Six pieces take about 25 content-creating requests, paced by the connector (ADR 0015 rule 10).

### Implementers, pushes and pull requests

- **Branch** (proposed): `factory/<run-id>-<ordinal>-<slug>`, with `-<attempt>` after the ordinal for a replacement; the slug is the piece's title in lower-case ASCII, at most 40 characters, as ADR 0013 names branches. Only an implementer lease may push, and only there.
- **Start.** A first implementer clones the base branch, which holds every merged prerequisite. A session that continues a piece (a fix without the parked session, a retry, a move) starts from the remote branch head.
- **Push.** `token.get` names the branch and head SHA; the token broker checks the lease, epoch, run and branch, reserves `push_branch` (`branch:<name>:<sha>`), then issues a per-lease GitHub token from the runner's BYOC grant ([ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md), amending ADR 0009) or a fresh Entra token (ADR 0015). On `git.pushed`, a remote head equal to the SHA confirms it.
- **Pull request.** After the first confirmed push, `open_pull_request` (`pull-request:<branch>`): a draft to the base with `Fixes #<sub-issue>` on GitHub, or a link to the child on Azure DevOps, and the marker.
- **Before parking**, the runner pushes what the session committed (proposed for the BYOC design), so a parked or lost session holds no unpushed work.

### Review rounds and verdicts

A round starts when an implementer's or fix session's turn ends with a confirmed head H on an open pull request. The reviewer lease names the round and H and has no branch to push; the reviewer calls `report_finding`, ends with `submit_review`, and its session ends, so each round has a fresh reviewer. If the head has moved from H when the verdict arrives, the round is discarded, uncounted, and restarts (PR #17).

| Verdict and checks on H | Next |
|---|---|
| `approved`; checks passing, or none | `ready` ("No checks" when none) |
| `approved`; checks pending or held | The bounded checks wait (30 minutes, tunable; R75), then `ready` with "Checks pending" |
| `changes_requested`, or checks failing | A findings comment (`findings:<piece>:<attempt>:<round>`), `fix.requested`, a fix session: `revising`; after the last round's fix, `ready`, not reviewed again |

Unreadable checks are `unknown`, never passing. The fix session is the parked implementer resumed, else a new implementer from the branch head, and gets the findings fenced as untrusted data. A reviewer without a verdict 10 minutes after its session starts running (from `lease.accept`; time queued, offered or parked never counts; R59, pinned in the run engine's limits) fails; a failed round isn't counted and sets `reviewer_failed`. A merge or close retires every session of the piece (R61).

### Dependencies and waiting for merge

`run_piece_dependencies` holds the approved revision's edges, acyclic by plan validation. When a prerequisite merges, each dependent whose prerequisites are all merged becomes `filed` and its implementer is queued at that moment. A prerequisite closed unmerged leaves its dependents `blocked` (`prerequisite_closed`) until Retry piece on it opens a replacement that merges. In `waiting_for_merge` each blocking pull request opens a `merge_needed` item (ADR 0018), which names the pieces it unblocks.

### The scheduler

The `byoc` module's scheduler reads the account limit; per runner, whether it can take work (paired with Copilot, online, a working engine, a link version [ADR 0024](../../adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md) accepts, not paused) and its effective capacity; the leases that take room (offered, starting, working, waiting for the owner, stopping), plus lapsed ones inside their window for the account; and the ready leases (`queued`, or `parked` with input waiting).

```ts
// Illustrative. One pass, single-flight in the factory process.
interface ReadyLease { leaseId: string; runnerId: string; readyAt: number; runStartedAt: number; ordinal: number }
interface Room { refused?: WaitingReason; paused: boolean; capacity: number; used: number }
type WaitingReason = "RUNNER_OFFLINE" | "ENGINE_UNAVAILABLE" | "RUNNER_UPDATE_REQUIRED" | "FACTORY_UPDATE_REQUIRED"
  | "GRANT_EXPIRED" | "GRANT_REVOKED" | "COPILOT_REAUTH_REQUIRED" | "RUNNER_CAPACITY_FULL" | "ACCOUNT_LIMIT_REACHED";

function schedule(ready: ReadyLease[], rooms: Map<string, Room>, limit: number, accountUsed: number) {
  const offers: string[] = [];
  const waiting = new Map<string, WaitingReason>();
  let free = limit - accountUsed;          // accountUsed counts lapsed leases inside their window
  const queue = [...ready].sort((a, b) => a.readyAt - b.readyAt || a.runStartedAt - b.runStartedAt
    || a.ordinal - b.ordinal || a.leaseId.localeCompare(b.leaseId));
  for (const s of queue) {
    const room = rooms.get(s.runnerId)!;
    if (room.refused) { waiting.set(s.leaseId, room.refused); continue; }
    if (room.paused || room.used >= room.capacity) { waiting.set(s.leaseId, "RUNNER_CAPACITY_FULL"); continue; }
    if (free <= 0) { waiting.set(s.leaseId, "ACCOUNT_LIMIT_REACHED"); continue; }
    offers.push(s.leaseId);                // a full runner never holds back other runners
    room.used += 1;
    free -= 1;
  }
  return { offers, waiting };
}
```

Each offer is its own transaction (the lease becomes `offered` at the next epoch) before `lease.offer` goes out. A changed waiting reason appends `session.queued`, or `run.queued` while the run is `queued`. While the owner's Copilot quota is exhausted, where it can be read, nothing is offered (`QUOTA_EXHAUSTED`). A pass runs when a session ends, parks or becomes ready, when an offer is declined or times out, when a runner says `hello` or reports more room, when the owner changes a limit, when a lapse window ends, and every 30 s as a safety net.

**Offers.** `lease.decline` returns the lease with its `ready_at` and pauses the runner until its next capacity report; a third decline in a row sets `implementer_failed` or `reviewer_failed` with the reason (such as `LOADOUT_UNAVAILABLE`, plugins design), or moves a planner's run to `needs_attention` with `PLANNING_FAILED`. An offer unanswered for 60 s (tunable) returns the same way.

**Values read live** (proposed, an exception to ADR 0018's pinning): the account limit, runner limits and the lapse window govern the account, not one run, so each pass reads them. A change never stops what runs; a lapse deadline is fixed when the lease lapses.

### Capacity reports

The runner computes `min(cores / 2, (RAM − 4 GiB) / 3 GiB, disk / 10 GiB)`, at least 1, from what its engine sees (BA4), disk being the free space for checkouts and images, and reports it in `hello` and every heartbeat: 8 cores, 16 GiB and 200 GiB free give 4. The effective capacity is the lower of that and the owner's limit, at least 1. A rise triggers a pass; a drop preempts nothing.

### Parking and resume

- When a turn ends, the runner stops the container, keeps the checkout and Copilot home, and reports the session parked. The lease stays the session's and takes no room.
- A session waiting for an answer keeps its room for 10 minutes, then parks. A BYOC question never times out: it stays open until answered, the session ends or the run stops.
- **Resume.** The owner's input is stored first as a run message, and the lease becomes ready at that time. Offered again (`resume`, the next epoch) and accepted, it gets a new container on the same checkout and Copilot home, then `question.answer`, or `session.send` for findings, a steer or plan feedback.
- A parked session ends once it can't be needed: the planner when planning ends, an implementer when its piece merges or closes, all sessions when the run ends.
- **Without Proof 4** (BA2) a session ends with its turn, and a fix, an answer or plan feedback starts a new one from the branch head with the run messages it needs.

### Lapse, readoption and lost runners

| Time without a heartbeat | What happens |
|---|---|
| 3 minutes | The runner is offline and gets no offers. Its running leases lapse (`session.progress` `lapsed`), keep their place in the account limit, and get a deadline at the end of the lapse window (30 minutes, tunable) |
| Within the window | `hello` reports the sessions, and each is readopted at the next epoch |
| After the window | The runner is lost. Its lapsed running leases go to `needs_recovery`, out of the account count, with their pieces (`runner_lost`); a run with such a lease, or with a session ready to start there, goes to `needs_recovery` with `RUNNER_LOST`, one `recovery` item naming the runner and pieces. The grants whose tokens the runner held rotate (ADR 0009, ADR 0022) |
| Later | `hello` again: sessions still wanted are readopted, even above the limit, and pieces and run return to `resume_state`; the rest get `lease.revoke` with `LAPSE_WINDOW_PASSED` |

Parked leases lapse too but need no recovery, since their work is pushed; a run waiting for a merge is untouched until it needs the runner. A `queued` run whose runner goes offline moves to `needs_attention` with `RUNNER_OFFLINE` and back by itself (the contract's rule for `queued`). After a factory restart every lapse clock starts again, and `offered` leases wait for `hello`. In `hello`, a live lease the runner doesn't report fails with `SESSION_MISSING`; a session the factory ended or doesn't know is revoked.

### Retrying and moving a run

ADR 0018 owns `retry`; on BYOC each target does this:

| Target | When | What happens |
|---|---|---|
| `plan` | `PLANNING_FAILED`, `PLAN_INVALID` | The parked planner resumes, else a new one gets the last revision and feedback; numbering continues |
| `piece` | `implementer_failed`, `failed`, `closed` | Open pull request: the parked implementer resumes (R79), else a new one from the branch head. Closed: the next attempt on a new branch, a replacement for the same work item; the old one stays in `closed_prs`, its unsettled effects abandoned (R91) |
| `review` | `reviewer_failed` | A new reviewer on the current head |
| `session` | The run's runner is lost, offline or unpaired | Every lost session restarts, and every waiting one waits, on the same runner or, with `runnerId`, on another: a move |
| `recheck` | `needs_recovery` | Settles the effect; for `RUNNER_LOST`, readopts if the runner is back |

**Moving**, in one transaction: the target's probe must be `available` or `busy` (else `409 CAPABILITY_UNAVAILABLE`); `runs.runner_id` changes (`run.runner_changed`); live leases on the old runner end with `RUN_MOVED`, so late messages are refused (`LEASE_NOT_CURRENT`, detail `MOVED`) and a returning runner gets `lease.revoke`; waiting sessions keep their place. Each piece that lost a session settles any uncertain `push_branch` from the remote head, then continues on the same branch and pull request; a lost round restarts at the current head; a lost planner restarts from the last revision.

### Stop

BYOC's part of ADR 0018's stop: tokens (`RUN_STOPPING`), tool calls (`RUN_NOT_ACTIVE`) and offers are refused at once; queued leases end; the others get `lease.revoke`, and the runner aborts the session, stops the container (killed after 30 s) and deletes the checkout and Copilot home. A lease on an offline runner ends on the factory's side, since its tokens are refused and the runner's grants rotate (ADR 0009); the runner deletes what's left when it returns. Open questions close, and the run is `stopped` once every lease has ended. Work items and pull requests stay as they are.

### Link messages and what a lease carries

The [BYOC runner design](2026-11-29-byoc-runner-design.md#the-runner-link) defines the messages, as ADRs 0016 and 0017 amend them; this design adds none. It relies on `hello` and `heartbeat` carrying capacity and held sessions, on the `lease.*` messages, on `token.get` and `git.pushed` for pushes, and on `tool.call` for the built-in tools. Beyond the lease id, epoch, run, session, role, model and pinned loadout, a `lease.offer` must carry four fields, proposed for the BYOC design: the piece and round; where to start (the base branch, or a branch and head SHA); the session branch, for an implementer only; and `resume` for a parked session. It carries no token and no MCP secret.

### Events

Run events this design appends (ADR 0020 owns the catalog):

| Kind | `data` | When |
|---|---|---|
| `piece.filed` | `pieceId`, `ordinal`, `title`, `workItem` (`key`, `url`) | A piece's work item and parent link are confirmed |
| `piece.state_changed` | `pieceId`, `from`, `to`, `blocker?`, `reason?`, `detail?` | Its state or blocker changes |
| `session.queued` | `role`, `pieceId?`, `round?`, `runnerId`, `reason` | A session waits for room, or its reason changes; it may precede `session.started` (ADR 0020) |
| `run.runner_changed` | `from`, `to`, `requestId` | The owner moved the run |

The others are the contract's, with `session.progress` states `parked` and `lapsed` and `session.usage` from the `runner`. ADR 0020's `runner.changed` notice (`runnerId`, `change`) tells pages to read the runner again; this design adds the change `lost`.

## Records and invariants

Proposed; migrations named as [ADR 0021](../../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md) says. The BYOC runner design leaves its tables to the builder, so the `byoc` names are new here.

| Table | Module | Columns that matter here |
|---|---|---|
| `run_pieces` (PR #22) | `runs` | Adds `resume_state`, `blocker_detail`, `work_item_key` and `work_item_url` (for the `issue_*` columns) and `branch` (for `head_ref`); drops `depends_on` and `assigned_at` |
| `run_piece_dependencies` | `runs` | `run_id`, `piece_id`, `depends_on`; key on all three; both ends reference `run_pieces`; `piece_id <> depends_on` |
| `runners` | `byoc` | `id`, `name`, `public_key` (unique), `state` (`needs_copilot`, `paired`, `unpaired`), `is_default`, `version`, `link_version`, `engine`, `reported_capacity`, `capacity_limit`, `last_heartbeat_at` |
| `runner_pairings` | `byoc` | `id`, `secret_hash`, `state` (`waiting`, `needs_copilot`, `paired`, `expired`), `expires_at`, `runner_id` |
| `runner_leases` | `byoc` | `id`, `runner_id`, `run_id`, `run_session_id`, `role`, `piece_id`, `round`, `state` (M4's, without the momentary `readopted`), `epoch`, `ready_at`, `run_started_at`, `ordinal`, `waiting_reason`, `branch`, `declines`, `lapse_deadline`, `events_acked_seq`, `end_reason` |
| `byoc_settings` | `byoc` | `account_limit` (default 3, at least 1), `lapse_window_s` (default 1800, at least 300) |

PR #22's checks `ordinal BETWEEN 1 AND 6`, `rounds_used BETWEEN 0 AND 2` and `revision BETWEEN 1 AND 3` keep only their lower bounds: the limits are Settings values (ADR 0011 rule 8), pinned per run and checked by the engine. `events_acked_seq` drops `session.events` resent after a reconnect. The token broker issues runner tokens through identity, which records each issuance and refusal in `credential_issuances`, a table of module `identity` (ADR 0022, [data model](../../architecture/data-model.md)).

1. A run's `runner_id` changes only by the owner's move, and its live leases are all on that runner; at most one runner is the default.
2. A lease's epoch only grows; any link message or `token.get` on a lease the runner no longer holds at the current epoch is refused with `LEASE_NOT_CURRENT`, detail `LAPSED`, `REVOKED`, `MOVED` or `EPOCH_STALE`.
3. At most one live lease per run session, one live implementer per piece and one reviewer per head (PR #22's indexes).
4. An offer never takes a runner past its capacity or the account past its limit; only readoption or a lowered value leaves them above.
5. A piece starts only when every prerequisite is `merged`; it has at most one open pull request, and one closed unmerged is never reopened or linked again (R89).
6. Every platform write, runner pushes included, has a ledger row first, and none is reserved once the run is `stopping`; no lease, event or issuance holds a token, secret or prompt.

## HTTP and protocol additions

All proposed, under the [internal API](2026-11-26-internal-api-design.md)'s rules and problem responses.

| Route | Change |
|---|---|
| `GET /api/runners` (BYOC design) | Per runner: `state` (`pairing`, `needs_copilot`, `online`, `offline`, `lost`, `unpaired`), `isDefault`, `capacity` (`reported`, `limit`, `effective`, `running`, `parked`), `lastHeartbeatAt`, `version`, `engine`, its runs |
| `PATCH /api/runners/{id}` (BYOC design) | `{requestId, capacityLimit?, isDefault?}`; `422 VALUE_INVALID` below 1 |
| `GET`, `PATCH /api/settings/byoc` | `{accountLimit, lapseWindowMinutes}`; `422 VALUE_INVALID` below 1, or below 5 minutes |
| `GET /api/connections/{id}/run-options` (contract) | BYOC's `runners`, each `{id, name, state, isDefault, capacity, availability}`, and `preselectedRunnerId` |
| `POST /api/connections/{id}/runs` (contract) | Without `runnerId` the preselection applies; with none, `422 RUNNER_REQUIRED` |
| `POST /api/runs/{id}/actions` (run engine) | `action: "retry"` with target `session`: `runnerId?` moves the run |
| `DELETE /api/runners/{id}` (BYOC design) | Its runs go to `needs_attention` with `RUNNER_UNPAIRED`; the answer lists them |

| Code (proposed) | Kind | Meaning |
|---|---|---|
| `RUNNER_LOST` | Reason for `needs_recovery`; blocker `runner_lost` | The runner has been offline longer than the lapse window. Fix: bring it back, retry on it, or move the run |
| `LAPSE_WINDOW_PASSED` | `lease.revoke` reason | A session reported after its window, already replaced or ended; its other messages are refused with `LEASE_NOT_CURRENT` (`LAPSED`) |
| `RUNNER_UNPAIRED` | Reason for `needs_attention` | The run's runner was unpaired. Fix: move or stop the run |
| `RUNNER_REQUIRED` | 422 | A BYOC start with several runners and no default. Fix: choose one in Configure run |
| `RUN_MOVED` | `lease.revoke`, `session.ended` reason | The owner moved the run |

Proposed blocker details: `NO_PUSH`, `SESSION_MISSING`, or the code of a decline or a failed start. Reused: the contract's availability codes, the gateway's `LEASE_NOT_CURRENT` (details `LAPSED`, `REVOKED`, `MOVED`, `EPOCH_STALE`), the connectors' `RUN_STOPPING` and `BRANCH_NOT_ALLOWED`, the plugins design's `LOADOUT_UNAVAILABLE`, and PR #22's `EFFECT_FAILED`, `PLANNING_FAILED`, `PLAN_INVALID` and `PIECES_BLOCKED`.

## Failure handling and recovery

| Failure | What happens |
|---|---|
| A container or session fails to start, or crashes and doesn't resume | `session.ended` (`failed`): `implementer_failed`, a failed round with `reviewer_failed`, or for the planner `needs_attention` with `PLANNING_FAILED` |
| The link drops between `token.get` and `git.pushed` | Recheck reads the remote head: the reserved SHA confirms the push; no branch means absent (pushed again, up to 3 attempts, R78); another SHA is uncertain, and the piece goes to `needs_recovery` |
| Azure DevOps rejects a push token early (claims challenge) | The runner asks `token.get` again for the same push; the reserved effect doesn't change |
| A push is rejected (policy, not a fast-forward) | `push_branch` fails with the reason, `implementer_failed`; a retry starts from the remote head |
| The runner's BYOC grant can't be refreshed | The grant is `needs_renewal` and the runner `needs_copilot` (M4), so it gets no offers; runs that need it go to `needs_auth` (`GRANT_EXPIRED`) until the owner renews it from its `grant_renewal` item ("Approve Copilot again for {runner}") |

Lapses, losses, moves and restarts are in [Lapse, readoption and lost runners](#lapse-readoption-and-lost-runners).

## Trust and permissions

- Every platform write of a BYOC run is the owner's, from the owner's start or approval, within the run's limits (ADR 0011 rule 7): the factory files, comments and opens pull requests; the runner pushes with tokens issued per lease.
- Epochs fence everything: a runner that lost a lease can't push, call tools or get tokens (`LEASE_NOT_CURRENT`), and a move or a loss rotates its grants. Only implementer leases push, only to their branch; offers carry no token or MCP secret (ADR 0017).
- Planner text is neutralized before filing; findings reach a fix session fenced as data; others' comments are never acted on ([ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md), [threat model](../../architecture/threat-model.md)). Parked checkouts may hold secrets until the piece merges or the run ends, the BYOC design's accepted risk; token custody is [ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md)'s.

## Portal

In [PR #20](https://github.com/arolariu/software-factory/pull/20)'s terms; texts are illustrative.

**Configure run** shows a runner picker when `placement` is `runner`, the default preselected and every paired runner listed:

| Shown | Reason | Start run |
|---|---|---|
| "studio · 1 of 2 running" | `available` | Starts now |
| "studio · starts when there's room (2 of 2)" | `RUNNER_CAPACITY_FULL` | Starts `queued` |
| "BYOC sessions at the limit (3 of 3)" | `ACCOUNT_LIMIT_REACHED` | Starts `queued`; links Settings › Factory |
| "Offline since 12:52: run `factory-runner run` on studio" | `RUNNER_OFFLINE` | Unavailable |
| The contract's fix text | `NO_RUNNER`, `GRANT_MISSING`, `GRANT_EXPIRED`, `GRANT_REVOKED`, `COPILOT_REAUTH_REQUIRED`, `ENGINE_UNAVAILABLE`, `RUNNER_UPDATE_REQUIRED`, `FACTORY_UPDATE_REQUIRED` | Unavailable |

It states the pinned limits ("up to 6 pieces, 2 review rounds each; sessions start as studio has room, at most 3 at once across your BYOC runs"). **Start run** uses the default runner, else opens Configure run.

**Run page.** The station strip follows the run and its pieces. The **Pieces** tab has a row per piece: title with its sub-issue or child; state and blocker; "after piece 1"; the draft pull request and head; checks; "round 1 of 2" with verdict and open findings; the session ("running", "parked", "waiting for room on studio, 2nd in line", "runner offline since 12:52"); credits. Its actions: Retry piece, Retry review, and Steer to the piece's implementer. The side column's **Capacity** panel shows the runner's and the account's room. A lost runner pins one recovery item ("studio offline for 31 minutes; 2 pieces wait") with **Recheck**, **Retry on studio** and **Move run**.

**Needs you** from BYOC runs: `plan_approval`, `question`, `merge_needed`, `recovery`, `attention` (blockers, `PIECES_BLOCKED`, `RUNNER_UNPAIRED`) and `grant_renewal`: for the runner's BYOC grant, one entry that lists its waiting runs. **Settings › Runners** shows each runner's state, last heartbeat, version, engine and capacity ("4 reported · your limit 2 · 1 running, 3 parked"), with **Default runner**, **Unpair** (naming the affected runs) and **Add runner** ([S7](../../architecture/diagrams/s7-pair-a-runner.md)). **Settings › Factory** holds "BYOC sessions at once" (3) and "Wait for a lost runner" (30 minutes).

## Proofs and spikes before building

- BYOC Proofs 4 (parking), 6 (engines, extended to record what each reports: BA4), 7 (the default limit) and 8 (safe git), in the [proofs plan](../plans/2026-11-29-byoc-runner-proofs.md).
- **BD1** (new): on a repository that holds Copilot's pushes, a runner push with the owner's App user token starts the workflows without approval. If not, BYOC takes ADR 0012's workflow-approval path and this design changes.
- **BD2** (new): PR #17's Proof 5 for sub-issues and `blocked_by`, through the GitHub connector with the owner's App user token; connectors spike CN4 covers Azure DevOps.
- **BD3** (measurement): how long runners take to reconnect after sleep or a network change, on each OS, to check the 30-minute window.

The scheduler needs no live proof: contract tests run it against a fake runner link with crash hooks.

## Acceptance

1. One runner of capacity 2, limit 3, 4 independent pieces: at most 2 sessions at once; the others wait as `filed` with `RUNNER_CAPACITY_FULL` and start in plan order.
2. Two runners of capacity 2, limit 3: two runs never exceed 3 sessions together, the waiting one shows `ACCOUNT_LIMIT_REACHED`, and a full runner never holds back the other's sessions.
3. A session waiting 10 minutes for an answer parks and frees its room; the answer re-queues it at the answer's time.
4. Lowering the limit from 3 to 1 with 3 running stops none, and nothing is offered until none runs.
5. A dependent piece starts only after its prerequisite merges; meanwhile the run is `waiting_for_merge`.
6. Filing makes sub-issues with `blocked_by` on GitHub and typed child work items with dependency links on Azure DevOps; a crash during filing repeats no write.
7. A runner killed mid-turn and back within the window is readopted at a new epoch; nothing is duplicated or lost.
8. After the window the run is `needs_recovery` with `RUNNER_LOST` and one Needs you item; its lapsed sessions leave the account count.
9. Move run continues each piece on the other runner from its pushed head, same branch and pull request; the old runner is told to revoke and can't push.
10. A pull request closed unmerged is never reopened; Retry piece opens a replacement for the same work item.
11. Round 1's findings go to the parked implementer, round 2 reviews the new head, and the piece ends `ready`; a moved head discards a verdict.
12. Stopping a run on an offline runner reaches `stopped` without it, and nothing is pushed afterwards.
13. A factory restart with 3 sessions running lapses none, and all 3 are readopted.
14. Start run with several runners and no default answers `422 RUNNER_REQUIRED`.
15. The same stored rows always give the same offers and waiting reasons.

## Left to the builder

Table layouts within the invariants; id and branch formats within the patterns above; the offer timeout, safety tick and decline count within the defaults; caching runner rooms; how `hello` lists held sessions; final texts.

## References

- ADRs 0007–0011 and 0015–0017, through [ADR 0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md)'s references · [Plugins and loadouts](2026-11-29-plugins-and-loadouts-design.md) · [Factory MCP gateway](2026-11-29-factory-mcp-gateway-design.md)
- [S8 · BYOC run](../../architecture/diagrams/s8-byoc-run.md) · [L3 · Issue to PRs, BYOC](../../architecture/diagrams/l3-issue-to-prs-byoc.md) · [M4](../../architecture/diagrams/m4-runner-and-lease-states.md) · [M1](../../architecture/diagrams/m1-run-states.md) · [S11](../../architecture/diagrams/s11-stop-and-recovery.md) · [Runtime capability matrix](../../architecture/runtime-capability-matrix.md) · [Glossary](../../../GLOSSARY.md)
- PR #22 and its rulings R50, R61, R64, R75, R78, R79, R82, R89, R91: https://github.com/arolariu/software-factory/pull/22
