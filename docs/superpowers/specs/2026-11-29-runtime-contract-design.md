# Runtime contract

**Status:** Proposed for review, 29 November 2026. Details [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) (accepted). Builds on [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md), [GitHub team runs](2026-11-28-github-team-runs-design.md) with PR #22's run engine, and the [BYOC runner design](2026-11-29-byoc-runner-design.md). The runtimes behind it: [GitHub-managed](2026-11-29-github-managed-runtime-design.md), [factory-managed and drafting](2026-11-29-factory-managed-runtime-and-drafting-design.md); with [connectors and Azure DevOps](2026-11-29-connectors-and-azure-devops-design.md), [plugins and loadouts](2026-11-29-plugins-and-loadouts-design.md) and the [factory MCP gateway](2026-11-29-factory-mcp-gateway-design.md).

## Intent

ADR 0010 puts the three runtimes behind one contract with four parts: capabilities, availability, lifecycle and events. This spec fixes their names and shapes, so that one run engine, one API, one event log and one portal serve every runtime, and a new runtime is a new adapter plus the shared contract tests.

Every name here is proposed. Run states, Needs you kinds, effect states and run codes are proposed in [ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md), whose [run engine spec](2026-11-29-run-engine-design.md) holds their tables; event kinds are proposed in [ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md), which adopts this spec's catalog. This spec keeps the capabilities, the availability codes, the effect kinds and each event kind's `data`.

**`decidePlan` and `retry` are proposed additions** to ADR 0010's lifecycle list (start, steer, answer, cancel, reconcile). ADR 0010 is accepted, so they become an amendment of ADR 0010 when the owner accepts them ([ADR 0000](../../adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md) rule 11). The engine-facing `advance` hook carries ADR 0010's events part; it is not an owner operation.

## Goals and non-goals

Goals:

- Outside `src/server/runtimes/`, nothing branches on a runtime's name, only on capabilities (ADR 0010 rule 4).
- Every owner operation is idempotent on the run id plus a request id, and safe to replay after a restart.
- One event envelope and one catalog of kinds; an event is stored before anyone is notified.
- Adapters never write to a platform directly: they ask the run engine for an effect, which goes through the effect ledger.
- A run never moves to another runtime (ADR 0010 rule 6).

Non-goals: run-model detail beyond the contract (ADR 0018), event retention, replay and server-sent events (ADR 0020), BYOC dispatch (ADR 0019), all Wave 3; each runtime's own flow (its spec); drafting, which is not a run and uses the factory-managed session wrapper directly (ADR 0014).

## Platform facts this design relies on

| Fact, checked 29 November 2026 | Source |
|---|---|
| The agent tasks API (public preview) has task states `queued`, `in_progress`, `completed`, `failed`, `idle`, `waiting_for_user`, `timed_out`, `cancelled`, and accepts user-to-server tokens only. `suggestedActors` shows whether Copilot can be assigned. The cloud agent isn't available on repositories owned by managed user accounts | [Copilot cloud agent through the API](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/use-cloud-agent-via-the-api) |
| Since 24 March 2026, `@copilot` in a pull-request comment changes that pull request; not for pull requests from forks | [GitHub changelog](https://github.blog/changelog/2026-03-24-ask-copilot-to-make-changes-to-any-pull-request/) |
| Copilot code review answers `409`, `422`, `429`, `403` with `ACTOR_FLAGGED` or `503`, and takes no topics | [Copilot code review REST API](https://docs.github.com/en/rest/pulls/copilot-code-review) |
| Workflow runs triggered by Copilot's pushes wait for approval unless a repository setting lets them run | GitHub; see [ADR 0012](../../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) |
| The SDK refuses factory-created cloud sessions; tool-less model sessions inside the factory work | PR #22's live tests, in ADR 0010 |

Runner-link messages and BYOC constants (heartbeats every 30 s, lease lapse after 3 minutes) come from the BYOC runner design: design inputs, not platform facts.

Assumptions:

- **A1.** Node SDK 1.0.34 local sessions report turn start and end, tool use, requests for input, errors and usage as events, and accept a session id the factory picks. Confirmed by the ADR 0013 spike.
- **A2.** The agent tasks API and the pull request's commits tell when Copilot's plan commit is ready and when an implementation or fix pass ends. Confirmed by ADR 0012's spikes.
- **A3.** An agent task can be cancelled through GitHub's API. Confirmed by ADR 0012's stop spike; otherwise see [Stop](#stop).

## Design

### Where the contract lives

| Module (proposed) | Owns |
|---|---|
| `src/server/runtimes/contract.ts`, `registry.ts`, `contract-suite.ts` | The types and `RunHost` port; the registry and startup checks; the shared contract tests |
| `src/server/runtimes/{github-managed,factory-managed,byoc}/` | One adapter each |
| `src/server/runs/` (PR #22) | The run engine: run records, the state table, requests, event appends, Needs you items, the effect ledger and its runner, the single-flight loop per run |

Adapters use `src/server/connectors/`, identity, `src/server/byoc/` (runner endpoint, pairing, scheduler, token broker), `src/server/customizations/` and `src/server/mcp-gateway/`. The engine calls adapters; adapters call back only through `RunHost`.

### Types

Illustrative TypeScript; the TypeBox schemas in `src/shared/api/` mirror it.

```ts
export type RuntimeKind = "github-managed" | "factory-managed" | "byoc";
export type Platform = "github" | "azure-devops";
export type RunPhase = "plan" | "implement" | "review";
export type SessionRole = "planner" | "implementer" | "reviewer";
export type Channel = "pull-request-comment" | "session";

export interface RuntimeCapabilities {
  kind: RuntimeKind;
  platforms: readonly Platform[];
  placement: "platform" | "factory-host" | "runner";  // where the agent loop runs
  phases: { plan: boolean; implement: true; review: boolean };
  sessionsAtOnce: "one" | "several";                  // several: no per-run cap
  modelChoices: readonly { roles: readonly SessionRole[]; reasoningEffort: boolean }[];
  customizations: boolean;
  runsBuildsAndTests: boolean;
  talksToAgent: { steer: Channel | null; answer: Channel | null };
  pushedBy: "copilot" | "factory" | "runner";
  pullRequestsPerRun: "one" | "one-per-piece";
  needsYou: readonly NeedsYouKind[];                  // kinds it may raise
  effects: readonly EffectKind[];                     // kinds it may request
}

export type Availability =
  | { state: "available" }
  | { state: "busy"; reason: BusyReason; detail?: string }
  | { state: "unavailable"; reason: UnavailableReason; fix: string; detail?: string };

export interface RunStart {
  runId: RunId; runtime: RuntimeKind; workItem: WorkItemRef; repository: RepositoryRef;
  models: Partial<Record<SessionRole, { model: string; reasoningEffort?: string }>>;
  runnerId?: RunnerId;              // placement "runner"
  loadouts?: PinnedLoadoutsRef;     // customizations (ADR 0016)
  reviewTopics?: readonly string[]; // phases.review
  limits: RunLimits;                // Settings values pinned at start (ADR 0011 rule 8)
}

export interface RuntimeAdapter {
  capabilities(): RuntimeCapabilities;
  probe(repository: RepositoryRef, hint?: { runnerId?: RunnerId }): Promise<Availability>;
  start(run: RunStart): Promise<void>;
  steer(run: RunId, request: SteerRequest): Promise<void>;
  answer(run: RunId, request: AnswerRequest): Promise<void>;
  decidePlan?(run: RunId, request: PlanDecision): Promise<void>; // proposed; iff phases.plan
  retry(run: RunId, request: RetryRequest): Promise<void>;        // proposed
  cancel(run: RunId, request: { requestId: RequestId }): Promise<void>;
  reconcile(run: RunId, request?: { requestId: RequestId }): Promise<void>;
  advance(run: RunId): Promise<{ nextAt?: Date }>;                // engine-facing
}

export interface RunHost {
  run(run: RunId): RunView;                                  // state, phase, pins, sessions, PRs, questions
  append(run: RunId, event: EventDraft): RunEvent;           // the engine sets id, seq, at, phase
  transition(run: RunId, to: RunState, reason?: ReasonCode): void;
  setPhase(run: RunId, to: RunPhase): void;
  effect<K extends EffectKind>(run: RunId, request: EffectRequest<K>): Promise<EffectOutcome>;
  storeMessage(run: RunId, kind: MessageKind, text: string): MessageId;
  messageText(message: MessageId): string;
  wake(run: RunId, at?: Date): void;                         // ask for advance()
}
```

Requests: `SteerRequest {requestId, messageId, target?: {sessionId?, pieceId?}}`, `AnswerRequest {requestId, questionId, messageId?, choice?}`, `PlanDecision {requestId, revision, decision: "approve" | "request_changes" | "reject", feedbackMessageId?}`, `RetryRequest {requestId, target, pieceId?, runnerId?}`, where `target` is `plan`, `piece`, `review`, `session` or `recheck` (the run engine spec's [Retries](2026-11-29-run-engine-design.md#retries)). On GitHub-managed a `revision` is one plan commit, so a decision is bound to that commit's SHA; when the head moves, the adapter records a newer revision (ADR 0012). The engine stores the owner's text as a run message before it calls the adapter.

Rules: lifecycle operations and `advance` are single-flight per run, as in PR #22. Inside them an adapter MAY use all of `RunHost`; handlers for inbound signals (SDK callbacks, runner-link messages) MAY call only `append`, `storeMessage` and `wake`. An adapter MUST NOT write to a platform except through `effect`.

### Capabilities

| Field | `github-managed` | `factory-managed` | `byoc` |
|---|---|---|---|
| `platforms` | `github` | `github`, `azure-devops` | `github`, `azure-devops` |
| `placement` | `platform` | `factory-host` | `runner` |
| `phases.plan`, `.review` | yes, yes | no, no | yes, yes |
| `sessionsAtOnce` | `one` | `one` | `several` |
| `modelChoices` | One model for planner and implementer, no effort (the assignment takes `model` only) | Implementer, with effort | Planner, implementer, reviewer, each with effort |
| `customizations` | no | no | yes |
| `runsBuildsAndTests` | yes | no | yes |
| `talksToAgent` | `pull-request-comment` | `session` | `session` |
| `pushedBy` | `copilot` | `factory` | `runner` |
| `pullRequestsPerRun` | `one` | `one` | `one-per-piece` |
| `needsYou` | `plan_approval`, `question`, `workflow_approval`, `grant_renewal`, `recovery`, `attention` | `question`, `grant_renewal`, `recovery`, `attention` | `plan_approval`, `question`, `merge_needed`, `grant_renewal`, `recovery`, `attention` |
| `effects` | See [Effects](#effects) | | |

Against ADR 0010's sketch: `sessionsPerRun {default, max}` becomes `sessionsAtOnce`, because BYOC has no per-run number; `talksToAgent` names the channel, because a pull-request comment is visible to the team; `placement`, `modelChoices`, `needsYou` and `effects` let Configure run and the contract tests read capabilities instead of names.

**BYOC parallelism:** sessions start whenever a runner has room, within the account-wide limit (default 3, a value the owner can tune, ADR 0011 rule 8); there is no separate per-run cap (ADR 0007). [ADR 0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md) (proposed) settles dispatch: one runner per run, and parked sessions don't count. Limits are Settings values, not capabilities (plan revisions 3, review rounds 2, pieces 1 to 6), pinned in `RunStart.limits`.

### Availability

`probe` answers for one repository and, on BYOC, one runner (the hint, else the default). It checks real preconditions only (ADR 0011 rule 6), reads only and starts nothing. `busy`: the run can start later and waits as `queued`. `unavailable`: a reason and a fix; the API answers `409 CAPABILITY_UNAVAILABLE` with both.

| Code | Kind | Raised by | Fix (template; the API spec owns the wording) |
|---|---|---|---|
| `PLATFORM_UNSUPPORTED` | unavailable | GitHub-managed on Azure DevOps | Pick BYOC (recommended for Azure DevOps) or factory-managed |
| `GRANT_MISSING` | unavailable | All | Sign in to GitHub (the owner grant), approve Copilot for {runner} (its BYOC grant) or sign in to Microsoft for {organization} (the organization grant), as ADR 0022 says |
| `PERMISSION_MISSING` | unavailable | All | Accept the GitHub App's {permission} for this repository, then check again |
| `COPILOT_AGENT_UNAVAILABLE` | unavailable | GitHub-managed | Enable the Copilot cloud agent for this repository on GitHub |
| `MANAGED_USER_REPOSITORY` | unavailable | GitHub-managed | Not available on repositories owned by managed user accounts; pick BYOC or factory-managed |
| `REPOSITORY_IS_FORK` | unavailable | GitHub-managed | Copilot can't change pull requests from forks; connect the upstream repository or pick another runtime |
| `COPILOT_REAUTH_REQUIRED` | unavailable | Factory-managed, BYOC | Sign in again (BYOC: approve the runner's grant again) |
| `COPILOT_ENTITLEMENT_MISSING` | unavailable | Factory-managed, BYOC (ADR 0022) | Get Copilot for {account}, then check again |
| `RUNTIME_START_FAILED` | unavailable | Factory-managed | The Copilot runtime didn't start on the factory host: {detail}. With detail `RUNTIME_VERSION_MISMATCH` and both versions (ADR 0024): reinstall the release's image or desktop bundle |
| `NO_RUNNER` | unavailable | BYOC | Pair a runner in Settings › Runners |
| `RUNNER_OFFLINE` | unavailable | BYOC | Start `factory-runner run` on {host}, or pick another runner |
| `ENGINE_UNAVAILABLE` | unavailable | BYOC | Start Docker or Podman on {runner}; `factory-runner doctor` says what's wrong |
| `RUNNER_UPDATE_REQUIRED` | unavailable | BYOC (added here) | Update the runner from Settings › Runners: its link version is no longer supported |
| `FACTORY_UPDATE_REQUIRED` | unavailable | BYOC (ADR 0024) | This runner speaks a newer runner link than the factory: update the factory, or install the runner Settings › Runners offers |
| `QUOTA_EXHAUSTED` | unavailable | Any runtime that can read the quota | Wait for the Copilot quota to reset on {date} |
| `GIT_UNAVAILABLE` | unavailable | Factory-managed (ADR 0013) | Install the pinned git on the factory host, or use the container image that ships it |
| `ENTRA_CLIENT_MISSING` | unavailable | Factory-managed, BYOC on Azure DevOps (ADR 0015) | Register a Microsoft Entra application and enter its client ID in Settings › Factory |
| `GRANT_EXPIRED`, `GRANT_REVOKED` | unavailable | All (ADR 0022) | Sign in to GitHub again, approve Copilot again for {runner}, or sign in to Microsoft again for {organization} |
| `ACCESS_LOST` | unavailable | All (ADR 0015) | The repository is gone or out of the account's reach: reconnect it, or remove the connection |
| `PIECE_TYPE_MISSING` | unavailable | BYOC on Azure DevOps (ADR 0015) | Choose the work-item type for pieces in Settings › Connections |
| `SESSION_SLOT_BUSY` | busy | Factory-managed | Waits for the running factory-managed task |
| `RUNNER_CAPACITY_FULL` | busy | BYOC | Waits for room on {runner} |
| `ACCOUNT_LIMIT_REACHED` | busy | BYOC | Waits until fewer than {n} BYOC sessions run; the limit is in Settings |
| `RATE_LIMITED` | busy | All (ADR 0015) | Waits until the platform's `Retry-After` passes |

**Probing again.** Configure run and Start run probe every runtime on open; **Check again** re-probes one. The server re-probes on precondition events (a grant added or renewed; a runner online, offline or with new capacity; a pairing finished; the task-session slot freed) and writes a `run_options.changed` notice (ADR 0020, proposed). Results are cached per runtime, repository and runner: 5 minutes for GitHub-managed (its probe spends the owner's rate limit), 30 s for factory-managed, none for BYOC, whose registry is in memory (tunable values). `start` always re-probes on the server.

### Lifecycle operations

1. Every owner operation carries a request id, one per click. The engine stores `(runId, requestId)`, the operation and a body fingerprint (PR #22's `run_requests`) before it calls the adapter. A replay returns the first receipt; the same id with another body is `409 REQUEST_ID_REUSED`. `start` is keyed by `startRequestId`.
2. After a restart the engine first reconciles each run, then calls the adapter again for the run's requests not marked applied, in request order; the API keeps storing requests and answering `202` meanwhile. Upstream writes go through `effect` with subjects derived from the request id, so nothing is written twice. `reconcile` and `advance`, when the engine calls them on its own, take no request id: they read upstream and settle effects, so repeating them is safe.
3. Operations return `202` once accepted; outcomes arrive as events.
4. The engine refuses, before calling the adapter, an operation on an ended run (`409 RUN_TERMINAL`), one the runtime doesn't offer (`409 ACTION_UNAVAILABLE`) and one the state doesn't allow (`409 STATE_CONFLICT`).

| Operation | Allowed when | GitHub-managed | Factory-managed | BYOC |
|---|---|---|---|---|
| `start` | Right after creation, unless the probe is `unavailable` | `assign_copilot` with plan-only instructions | Claims the task-session slot (else stays `queued`), prepares the workspace, starts the session | Asks the scheduler for the planner lease on the run's runner |
| `steer` | `planning` or `working`, a live session takes messages; for `pull-request-comment`, an open PR | `post_comment`: `@copilot` and the neutralized message | Sends into the session | `session.send`; a parked session resumes when there is room |
| `answer` | The question is open; not `stopping` or terminal | `post_comment` on the PR | Sends into the session | `question.answer` |
| `decidePlan` (proposed) | `phases.plan`, `awaiting_approval`, current revision | Approve: `post_comment` to implement, bound to the plan commit's SHA. Changes: `post_comment`. Reject: `close_pull_request` | — | Approve: filing, then implementer leases. Changes: the planner continues. Reject: `rejected` |
| `retry` (proposed) | The target's row in the run engine spec's [Retries](2026-11-29-run-engine-design.md#retries); the old session is terminal | Targets `plan`, `session`, `review` and `recheck`, as ADR 0012 decides | Targets `session` (a new session in a fresh workspace, or the failed git step) and `recheck` | Targets `plan`, `piece` and `review`, as in team runs; `session`, which with `runnerId` moves the run to another runner; `recheck` |
| `cancel` | Not terminal; in `stopping`, a second stop gets the first one's receipt | Stops the factory's actions; cancels the task (A3) | Aborts the session, frees the slot, discards the workspace | `lease.revoke` for every lease |
| `reconcile` | After a restart; on Recheck in `needs_recovery` | Re-reads assignees, tasks, commits, marked comments, review requests | Finds the session gone; settles push and PR effects | Waits for `hello`; re-adopts or revokes leases by epoch |

| Error | When |
|---|---|
| `409 RUN_TERMINAL` | Any operation on an ended run; replaces `ACTION_UNAVAILABLE` with `TERMINAL` |
| `409 STATE_CONFLICT` | The state doesn't allow it: `reason` `NOT_IN_STATE`, or `NO_LIVE_SESSION` for steering without a live session |
| `409 ACTION_UNAVAILABLE` | `reason` `NOT_SUPPORTED` only: the runtime doesn't offer it |
| `409 RUN_ALREADY_ACTIVE`, `PIECE_OF_ACTIVE_RUN` | One active run per work item (ADR 0018 rule 6, proposed) |
| `409 QUESTION_CLOSED` | Already answered or closed (BYOC design) |
| `409 PLAN_REVISION_CHANGED`, `PLAN_DECISION_CLOSED` | Stale revision; decision made (PR #17) |
| `409 PLAN_REVISIONS_EXHAUSTED` | Changes requested past the revision limit |
| `409 PIECE_BUSY` | Retry while the piece's old session is live (PR #17) |
| `409 COPILOT_ALREADY_ASSIGNED` | GitHub-managed start on an issue that someone else assigned to Copilot (ADR 0012) |
| `422 STEER_TARGET_REQUIRED` | Several live sessions and no target |
| `422 MESSAGE_TOO_LONG` | Steer, answer or feedback over 4,000 characters (a tunable value) |

**`advance`.** The engine calls it when the run is due: at the returned `nextAt`, after `wake`, and after every lifecycle operation. The adapter observes (GitHub-managed polls at ADR 0012's rate), appends events, requests effects, changes state and returns. With nothing new it does nothing.

#### Stop

In one transaction the engine stores `stopping`, stops reserving effects for the run, marks reserved, unperformed effects `failed` (`RUN_STOPPED`) and closes the run's open Needs you items; effects in flight are reconciled, never retried. Then it calls `cancel`. The run becomes `stopped` when the adapter reports every session ended and nothing is in flight; an effect still unknown after one last recheck becomes `abandoned` (`RUN_STOPPED`). A second stop answers `202` with the running stop's receipt, so PR #22's `ALREADY_STOPPING` (R13) retires. If a runtime can't stop a session (GitHub-managed, if A3 fails), the run stays `stopping` and links the live session until it ends, as in PR #17. Stop never closes issues or pull requests, and on BYOC nothing is pushed after it.

### Run states and phases

Proposed in ADR 0018; the run engine spec's [table](2026-11-29-run-engine-design.md#states-and-transitions) gives each move's trigger, guard, events and Needs you items. Every run is created `queued`; `run.queued` is its first event. Its phase starts as `plan` when `phases.plan`, else `implement`, and changes only by `run.phase_changed`: `plan` → `implement` on approval, `implement` → `review` when a round starts, `review` → `implement` when a BYOC piece goes back. GitHub-managed uses `working` for both implementation and review; the phase tells which.

| State | Meaning | Reached on | Owner can |
|---|---|---|---|
| `queued` | Waiting for room: the task-session slot or BYOC capacity | All; GitHub-managed passes straight through | Stop |
| `planning` | A plan is being written | GitHub-managed, BYOC | Steer, answer, stop |
| `awaiting_approval` | A plan revision waits | GitHub-managed, BYOC | Decide, answer, stop |
| `filing` | Pieces are filed (Wave 3) | BYOC | Stop |
| `working` | Implementing or reviewing | All | Steer, answer, retry a piece, stop |
| `waiting_for_merge` | A piece waits for a merge it depends on (ADR 0019) | BYOC | Retry a piece, stop |
| `ready_for_review` | The run's PRs are ready for the owner | All | Retry where offered, stop |
| `needs_attention` | Blocked until the owner retries or fixes something | All | Retry, answer, stop |
| `needs_auth` | A grant expired or was revoked; resumes by itself once renewed | All | Renew, stop |
| `needs_recovery` | An effect's outcome is uncertain, or a runner is lost | All | Recheck; on BYOC, retry or move the run; stop |
| `stopping` | Sessions are ending | All | — |
| `completed`, `rejected`, `stopped`, `failed` | Terminal. `failed`: the work item, repository or account is gone | All; `rejected` only with a plan phase | — |

Transitions that `RunHost.transition` allows:

- Any non-terminal state → `stopping`; any non-terminal state but `stopping` → `failed`; `stopping` → `stopped` only, never `needs_auth` or `failed` (PR #22's R37).
- Any unblocked state but `stopping` → a `needs_*` state when a blocker opens. With several blockers open, the run shows the most urgent: `needs_auth`, then `needs_recovery`, then `needs_attention`.
- `queued` → `planning` or `working`; → `needs_attention` when a precondition fails before start, back by itself when it holds again.
- `planning` → `awaiting_approval`, `needs_attention`, `needs_recovery`.
- `awaiting_approval` → `planning` (changes), `filing` or `working` (approved), `rejected`.
- `filing` → `working`, `needs_recovery`.
- `working` → `resolving_conflicts`, `waiting_for_merge`, `completed`, `needs_attention`, `needs_recovery`; `resolving_conflicts` → `ready_for_review` or `needs_attention`; `waiting_for_merge` → `working`, `ready_for_review`, `completed`.
- `ready_for_review` → `completed` once every pull request is merged or closed, or `working` when a BYOC piece starts or on a retry. On GitHub-managed a merge completes the run from any phase (ADR 0012).
- A `needs_*` state → another as the precedence changes, and back to the state the first blocker interrupted (`resume_state`, PR #22) when the last blocker closes; `needs_recovery` → `needs_attention` when the evidence shows a failure (`EFFECT_FAILED`).
- `needs_attention` or `needs_recovery` → `queued`, `planning` or `working` on a retry, as the run engine spec's Retries allow; `needs_attention` → `resolving_conflicts` on an admitted conflict re-launch. A BYOC run in `needs_recovery` with `RUNNER_LOST` changes runner only by the `session` target with `runnerId`, a move.

Conflict resolution is a runtime capability. The engine performs one shared pre-merge stage and may branch only on the capability declaration, never on a runtime name. A clean PR records `skipped`; an unavailable or failed resolution cannot enter `ready_for_review`.

The GitHub-managed adapter performs its hidden dangling-review pass after ordinary review and before that stage. It is internal to the adapter, not a new capability, phase, station or owner action; it does not change the ordinary review-round limit.

The owner may re-launch a failed conflict stage with optional guidance via the idempotent `retry_conflicts` action on the existing run and PR. GitHub-managed records each attempt and requests a fresh resolver through the effect ledger; guidance is fenced as untrusted input. No other runtime is selected as a fallback, and final merge still requires the owner. See the [issue #76 plan](../../plans/issue-76/plan.md) and [decision](../../plans/issue-76/adr.md); PR #81 has open review findings on retry validation and session liveness.

The normalized session role `resolver` is used only for a bounded pre-merge conflict pass. Its initial model attribution is the pinned merger, the conflict-stage default; an absent or unavailable saved merger falls back to the resolved implementer, and historical runs use their pinned implementer. GitHub-managed mentions do not send a model, and provider-reported actual models replace the initial attribution. The portal reports usage and outcome in Run detail alongside planner, implementer and reviewer sessions. A runtime that lacks the `conflictResolution` capability reports an actionable stage failure and never falls back to another runtime. Final merge remains an owner action.

### Normalized run events

Proposed in ADR 0020, which adopts this catalog ([events spec](2026-11-29-events-and-live-updates-design.md#two-records)).

```ts
export interface RunEvent<K extends RunEventKind = RunEventKind> {
  id: EventId;     runId: RunId;
  seq: number;     // 1, 2, 3 per run, no gaps
  at: string;      // ISO 8601 UTC, when stored
  kind: K;
  phase: RunPhase; // the run's phase when stored
  sessionId?: SessionId;
  source: "owner" | "engine" | "runtime" | "gateway" | "reconcile";
  data: RunEventData[K];
}
```

1. The engine sets `id`, `seq`, `at` and `phase`, and stores the event in the transaction that changes the state; listeners hear of it only after the commit.
2. `run.queued` comes first. After a terminal `run.state_changed`, only `session.usage` with `final: true` may follow.
3. No tokens, secrets, prompts or transcripts (ADR 0005). Questions, answers, steer messages and plan feedback are run messages, referenced by `messageId`. Free text is limited to `summary` (from `report_progress`) and the factory's `detail` and `error`, each at most 200 characters.
4. Adapters coalesce activity: at most one `session.progress` per session every 10 s (tunable), with tool counts by category.

| Kind | `data` |
|---|---|
| `run.queued` | `runtime`, `workItem`, `runnerId?`, `reason?` (appended again when the waiting reason changes) |
| `run.started` | `upstreamRef?` (the run leaves `queued`) |
| `run.state_changed` | `from`, `to`, `reason?`, `detail?` |
| `run.phase_changed` | `from`, `to` |
| `plan.ready` | `revision`, `commitSha?`, `pullRequest?`, `pieces?` |
| `plan.decided` | `revision`, `decision`, `feedbackMessageId?` |
| `session.started` | `role`, `model?`, `pieceId?`, `upstreamRef?`, `url?` |
| `session.progress` | `state?` (`queued`, `starting`, `working`, `waiting`, `parked`, `lapsed`), `turn?`, `tools?`, `summary?` |
| `session.ended` | `outcome` (`completed`, `failed`, `cancelled`, `timed_out`), `error?` |
| `session.usage` | `source` (`agent-tasks`, `sdk`, `runner`), `aiCredits?`, `premiumRequests?`, `final`; cumulative per session |
| `question.asked` | `questionId`, `messageId?` (text and choices), `choiceCount?`, `link?` |
| `question.answered` | `questionId`, `messageId`, `channel` |
| `question.closed` | `questionId`, `reason` (`resumed_upstream`, `session_ended`, `timed_out`, `run_stopped`) |
| `steer.sent` | `requestId`, `messageId`, `channel`, `target?` |
| `pr.opened` | `pullRequest`, `pieceId?`, `headSha`, `openedBy` (`copilot`, `factory`) |
| `pr.head_changed` | `pullRequest`, `headSha`, `pushedBy` (`copilot`, `factory`, `runner`, `other`) |
| `pr.checks_changed` | `pullRequest`, `headSha`, `summary` (`none`, `pending`, `held`, `passing`, `failing`, `unknown`), `counts?` |
| `pr.state_changed` | `pullRequest`, `from`, `to` (`draft`, `ready`, `merged`, `closed`) |
| `review.requested` | `pullRequest`, `headSha`, `round`, `by` (`copilot-code-review`, `reviewer-session`) |
| `review.completed` | `pullRequest`, `headSha`, `round`, `verdict` (`approved`, `changes_requested`, `commented`, `skipped`, `failed`), `findings`, `reason?` |
| `fix.requested` | `pullRequest`, `round`, `findings`, `channel` |
| `workflow.approval_needed` | `pullRequest`, `headSha`, `runs`, `reason` |
| `workflow.approved` | `pullRequest`, `headSha`, `runs`, `approvedBy` (`factory`, `owner`) |
| `tool.called` | `role`, `server`, `tool`, `startedAt`, `durationMs`, `outcome`, `requestBytes`, `responseBytes` (metadata only, ADR 0017) |

A session without usage is unmeasured, never zero; a check the factory can't read is `unknown`, never `passing`. ADR 0019 (proposed) adds `piece.filed`, `piece.state_changed`, `session.queued` and `run.runner_changed`, whose `data` the [BYOC runs and dispatch spec](2026-11-29-byoc-runs-and-dispatch-design.md#events) gives. Drafts are not runs: their changes are the change notices `draft.changed`, `draft.published` and `draft.discarded`, never run events, with ids only and never draft or message text (ADR 0014; ADR 0020, proposed).

**GitHub-managed** ([M2](../../architecture/diagrams/m2-github-agent-task-states.md) has the details):

| Upstream | Events (state) |
|---|---|
| `assign_copilot` confirmed | `run.started` (`planning`) |
| A new agent task for the run | `session.started` with `url` |
| Task `queued`, `in_progress` | `session.progress` |
| Task `waiting_for_user` | `question.asked` with `link`; text if ADR 0012's spike finds it |
| Task `idle` or `completed` (M2 fixes what `idle` means) | `session.ended`; in the plan phase, with the plan commit on the draft PR, `plan.ready` (`awaiting_approval`) |
| Task `failed`, `timed_out`, or `cancelled` outside a stop | `session.ended` (`needs_attention`) |
| PR linked on evidence; its head, checks, state | `pr.opened`, `pr.head_changed`, `pr.checks_changed`, `pr.state_changed` (merged or closed: `completed`) |
| Held workflow runs | `workflow.approved`, or `workflow.approval_needed` when the PR changes workflows |
| Review requested; review in, or `422` | `review.requested`, `review.completed` (last round: `ready_for_review`) |
| Fix-pass comment confirmed; task usage | `fix.requested`; `session.usage` (`agent-tasks`) |

**Factory-managed** (SDK session events, A1):

| Upstream | Events (state) |
|---|---|
| Session started | `run.started`, `session.started` (`working`) |
| Turns and file tools | `session.progress` |
| Request for user input | `question.asked` with `messageId` |
| No answer for 30 minutes (ADR 0013) | `question.closed`, `session.ended` (`needs_attention`) |
| Work done; diff refused | `session.ended` (`needs_attention`) |
| Work done; `push_branch` and `open_pull_request` confirmed | `session.ended`, `pr.opened` (`ready_for_review`) |
| Error, or session gone after a restart | `session.ended` with `failed` (`needs_attention`) |
| Usage; PR polled | `session.usage` (`sdk`); `pr.checks_changed`, `pr.state_changed` (`completed`) |

**BYOC** (runner-link messages):

| Upstream | Events (state) |
|---|---|
| `lease.accept` | `session.started`; the first also `run.started` (`planning`) |
| `session.events`, stored before `events.ack` | `session.progress` |
| `session.state` | `session.progress` with `state`; terminal ones `session.ended` |
| `question.ask` | `question.asked` |
| Built-in `submit_plan`; `submit_review` with `report_finding`; `report_progress` | `plan.ready` (`awaiting_approval`); `review.completed`; `session.progress` with `summary` |
| `usage.report` | `session.usage` (`runner`) |
| `git.pushed` | Confirms `push_branch`; then `pr.head_changed`, or `open_pull_request` and `pr.opened` |
| `tool.call` | `tool.called`, appended by the factory MCP gateway |
| Lease lapsed; runner lost | `session.progress` with `lapsed`; lost after the lapse window: `needs_recovery` with `RUNNER_LOST` (ADR 0019, [M4](../../architecture/diagrams/m4-runner-and-lease-states.md)) |

`session.send` and `question.answer` map back to `steer.sent` and `question.answered`. `hello`, `heartbeat`, `welcome`, `token.get`, `token.rotated`, `loadout.get`, `blob.get` and `runner.unpaired` change runner records, not run events. ADR 0017 renames `ask_requester` to `ask_owner`.

### Needs you

Proposed in ADR 0018; the run engine spec's [table](2026-11-29-run-engine-design.md#needs-you) gives each kind's action. The first four kinds are decisions. The engine keeps run-scoped items as a projection of events, in the same transaction; factory-scoped items come from their modules.

| Kind | Opened by | Raised on | Closed by |
|---|---|---|---|
| `plan_approval` | `plan.ready` | GitHub-managed, BYOC | `plan.decided`, a newer revision, stop |
| `question` | `question.asked` | All (GitHub-managed: a link when the text is unreadable) | `question.answered`, `question.closed` |
| `workflow_approval` | `workflow.approval_needed` | GitHub-managed | `workflow.approved`, a new head, stop |
| `merge_needed` | `waiting_for_merge`, one per blocking pull request | BYOC | The pull request merged, or closed unmerged; stop |
| `grant_renewal` | Run-scoped: `needs_auth`, naming the grant. Factory-scoped: `identity`, one per grant that needs renewal, listing its waiting runs (ADR 0022) | All | Run-scoped: leaving `needs_auth`, by evidence after the renewal. Factory-scoped: the grant renewed; closed when it is revoked or its runner unpaired |
| `recovery` | `needs_recovery` | All | Recheck settles it; retry; stop |
| `attention` | `needs_attention` | All | Retry, the fix applied, answer, stop |
| `tool_changes` | The gateway's `TOOL_CHANGED` (ADR 0017) | BYOC, factory-scoped | The owner accepts the tools |
| `plugin_update` | A new plugin version (ADR 0016) | No runtime; factory-scoped | The owner reviews it |

### Effects

An adapter calls `RunHost.effect` with a kind, a subject and an input. The engine reserves it in the ledger (unique per run, kind and subject), calls the kind's one performer and confirms it by the platform's reference, as PR #22's effects runner does. States are `reserved`, `in_flight`, `confirmed`, `uncertain`, `failed` and `abandoned` (ADR 0018): an abandoned effect's outcome stayed unknown when it stopped mattering (`PIECE_RETRIED`, `RUN_STOPPED`, `RUN_FAILED`). Uncertain moves the run to `needs_recovery`, or only its piece when the request names one. Subjects derive from durable state (request id, revision, piece, round, attempt; PR #22's R39 and R46). Writes carry a hidden marker with the run and effect ids where the platform allows (ADR 0015).

| Kind | Performer | GitHub-managed | Factory-managed | BYOC |
|---|---|---|---|---|
| `assign_copilot`, `unassign_copilot` | GitHub-managed adapter | Start; retry where ADR 0012 uses it | — | — |
| `post_comment` | Connector | Implement, revise, fix, steer, answer | — | Plan and findings comments |
| `request_copilot_review`, `approve_workflow_run`, `close_pull_request` | GitHub-managed adapter | Review rounds; held runs without workflow changes; reject | — | — |
| `cancel_agent_task` | GitHub-managed adapter | Stop, only if ADR 0012's spike finds a cancel API | — | — |
| `push_branch` | Connector; the runner on BYOC | — | The factory's push | Each runner push |
| `open_pull_request` | Connector | — | One draft PR | One per piece |
| `create_issue`, `link_sub_issue`, `add_dependency` | GitHub connector | — | — | Filing on GitHub |
| `create_child_work_item`, `link_work_item` | Azure DevOps connector | — | The PR's work-item link, if separate (ADR 0015) | Filing on Azure DevOps |
| `create_work_item` | Connector | Drafting only, not a run (ADR 0014) | | |
| `update_work_item` | Connector | Reserved for later callers; none in v1 (ADR 0015) | | |

**BYOC pushes.** The runner pushes, but the push is the owner's write. So the runner's `token.get` for a push names the session branch and the head SHA; the factory reserves `push_branch` with that subject before it answers and confirms it on `git.pushed`. If the link drops in between, reconcile reads the remote branch head. This touches ADR 0015 and the BYOC design's `token.get`.

PR #22's `create_session` and `resume_session` retire: local sessions write nothing outside the factory, and a start stays idempotent through the session id the factory picks (A1) or the lease and its epoch.

### The registry

```ts
export interface RuntimeRegistry {
  register(adapter: RuntimeAdapter): void;                    // once per kind, at startup
  adapterFor(run: { runtime: RuntimeKind }): RuntimeAdapter;  // dispatch by the stored runtime
  all(): readonly RuntimeAdapter[];
  registerPerformer(kind: EffectKind, performer: EffectPerformer): void;
}
```

- The composition root registers all three adapters and every performer. The server refuses to start if a `RuntimeKind` lacks an adapter or a declared effect kind lacks a performer. Nothing can be switched off.
- `adapterFor` is dispatch, not branching, and never returns another runtime's adapter, so nothing can fall back.
- Run options probe `all()` and pre-select from data in the registry (ADR 0010 rule 7): GitHub `github-managed`, `byoc`, `factory-managed`; Azure DevOps `byoc`, `factory-managed`, with BYOC marked recommended. The first `available` wins; else the first `busy`, with its reason; else nothing.
- A lint rule (proposed) refuses `RuntimeKind` literals in comparisons outside `src/server/runtimes/` and the shared schema; labels keyed by kind are fine.

### Contract tests

`contract-suite.ts` runs against each adapter through a harness the adapter supplies: a fake upstream (GitHub, SDK or runner link), a way to break each precondition, a way to drive the run to every state it can reach, and crash and restart hooks at each effect boundary. Every adapter MUST pass:

1. **Honest capabilities:** only declared effect and Needs you kinds; `decidePlan` exactly when `phases.plan`; steer refused when `talksToAgent.steer` is null.
2. **Probe reasons:** each broken precondition gives its code and a fix; probes write nothing; busy and unavailable are told apart.
3. **Idempotent start:** two calls, or a crash between reserve and confirm plus a restart, give one upstream start and one `run.started`.
4. **Replays:** the same request id twice gives one effect; another body gives `REQUEST_ID_REUSED`.
5. **Cancel in every state:** from each reachable state the run reaches `stopped` once the fake's sessions end; a second stop returns the first one's receipt, and a stop on an ended run answers `RUN_TERMINAL`; no effect is reserved after `stopping`.
6. **Reconcile after restart:** a crash before reserve, after reserve, during perform or before confirm never repeats or loses a write; the unprovable ends in `needs_recovery`.
7. **Event ordering:** gapless `seq`; `run.queued` first; `session.started` before that session's events; `question.asked` before its answer or close; `pr.opened` before that pull request's events; only final usage after a terminal state; listeners see committed events only.
8. **No fallback:** the run's `runtime` never changes, and no other adapter is called for it.
9. **Legal transitions** only, per the list above.
10. **No secrets in events:** planted tokens, prompts and message text never appear.
11. **Writes only through effects:** the fake upstream refuses a write without a ledger effect id.

### What PR #22 and `main` keep, and what changes

| Today | Becomes |
|---|---|
| PR #22's `workMode` (`StartRun`, `runs.work_mode`, `run_defaults`) | `runtime: RuntimeKind`; the default runtime is a Settings value |
| `main`'s shared `runtime` enum `github_cloud \| ado_worktree`, `tasks.runtime_kind` | `RuntimeKind` for runs; task rows stay as history with the enum renamed `taskRuntime` |
| `work-modes.ts` | The adapters |
| `engine.ts`, `effects-runner.ts`, `states.ts`, `run_requests`, `run_effects` | Kept; `states.ts` gains `queued` and the transitions above |
| `copilot/sessions.ts`, planner and reviewer SDK cloud sessions | Removed: the SDK refuses them |
| `github/rest.ts`, `github-port.ts`, `agent-tasks.ts` | Reads and generic writes to the GitHub connector; assignment, tasks and Copilot code review to the GitHub-managed adapter |
| `capabilities.ts`, `access.ts` | Probes and capability declarations |
| `phases/filing`, review rounds, `evidence.ts`, `checks.ts` | Kept where used: filing in BYOC; rounds and evidence in GitHub-managed and BYOC |
| `run_activity`; `usage_source` `tasks_api \| sdk` | `run_events`; `agent-tasks \| sdk \| runner` |
| `management_settings.team_runs`, `RUNS_DISABLED` | Removed (ADR 0011) |
| `inert` neutralization, rate-limit mapping (R28), usage rules (R29, R31) | Kept |
| `011-team-runs.sql` | A timestamped migration (ADR 0021) |

## Records and invariants

Proposed, extending PR #22's tables; migrations timestamped (ADR 0021).

| Table | Columns that matter here |
|---|---|
| `runs` | `runtime` (never updated), `state`, `resume_state`, `state_reason`, `phase`, `runner_id`, `limits_json`, `last_event_seq`, `next_advance_at` |
| `run_events` | `id`, `run_id`, `seq`, `at`, `kind`, `phase`, `session_id`, `source`, `data_json`; unique `(run_id, seq)`; append-only |
| `run_requests` | `run_id`, `request_id`, `operation`, `fingerprint`, `receipt_json`, `applied_at` |
| `run_messages` | `id`, `run_id`, `kind` (`question`, `answer`, `steer`, `plan_feedback`), `author`, bounded `text` |
| `needs_you_items` | `id`, `kind`, `run_id` (null when factory-scoped), `subject`, `state` (`open`, `resolved`, `closed`), `opened_seq`, `closed_seq` |
| `run_effects`, `run_sessions` | New kinds and `performer` (`factory`, `runner`); `role`, `model`, `piece_id`, `upstream_ref`, `url`, `state`, `usage_source` |

Adapters keep private state (BYOC leases, for example) in their own modules' tables; the engine never reads them.

1. A run's `runtime` never changes.
2. `seq` is gapless per run when written (ADR 0020's compaction later removes old `session.progress`), and an event is committed before any listener hears of it.
3. At most one non-terminal run per work item (ADR 0018 rule 6, proposed).
4. Every write the factory makes outside itself has a ledger row first; `(run, kind, subject)` is unique.
5. A question is answered at most once.
6. `run_events` holds no token, secret, prompt or transcript.
7. A terminal run has no live session, no open run-scoped Needs you item, and only `confirmed`, `failed` or `abandoned` effects.

## HTTP and protocol additions

All proposed, under the [internal API](2026-11-26-internal-api-design.md)'s shared rules.

| Route | Contract |
|---|---|
| `GET /api/connections/{id}/run-options` | `?workItem&runnerId`. Per runtime: `kind`, `capabilities`, `availability`, `models`, `limits`, `runners?`, `loadouts?`; plus `preselected`, `recommended` |
| `POST /api/connections/{id}/runs` | `{startRequestId, workItemKey, runtime, models?, runnerId?, loadouts?, reviewTopics?}` → `202 {runId, state: "queued"}`; `409` as above |
| `GET /api/runs/{id}`; `GET /api/runs/{id}/events?after={seq}` | Detail with `runtime`, `capabilities`, state, phase, available actions; events after `seq` (live stream: ADR 0020) |
| `POST /api/runs/{id}/steer` | `{requestId, message, target?}` |
| `POST /api/runs/{id}/questions/{questionId}/answer` | `{requestId, text?, choice?}` (BYOC design) |
| `POST /api/runs/{id}/plan-decisions` | `{requestId, revision, decision, feedback?}` (PR #17) |
| `POST /api/runs/{id}/actions` | `{requestId, action: "retry", target, pieceId?, runnerId?}`, replacing PR #17's four actions; Recheck is the target `recheck`, and `runnerId` with `session` moves a BYOC run |
| `POST /api/runs/{id}/stop` | `{requestId, confirmed: true}` |
| `GET /api/needs-you` | Open Needs you items, run-scoped and factory-scoped |

On the runner link, `token.get` for a push gains `branch` and `headSha`; the rest is the BYOC design's, as ADRs 0015 to 0017 amend it.

## Failure handling and recovery

**Restart order:** (1) settle every `in_flight` effect through its performer's reconcile; (2) `reconcile` every non-terminal run, oldest first; (3) once a run's reconcile ends, call the adapter for its requests not marked applied, in request order (ADR 0018 rule 17); (4) resume `advance` and accept new starts.

**Upstream failures:** `Retry-After` and rate-limit headers set `nextAt`; network errors back off inside the effect machinery, and an effect with an unknown outcome is reconciled before anything else; auth failures mean `needs_auth`. A capability lost mid-run leaves the run in `needs_attention` with the reason and fix, never on another runtime.

**Factory offline:** GitHub-managed work continues on GitHub and `reconcile` catches up. A factory-managed session ends with the factory process, and the run goes to `needs_attention` (A1's spike tells whether it can resume). BYOC sessions continue; the runner keeps events in its outbox until `events.ack`; MCP calls fail fast with `GATEWAY_UNREACHABLE` (ADR 0017); questions wait.

## Trust and permissions

- `RunStart` and requests carry references, never tokens. Adapters get tokens from identity per call and keep none.
- Every operation except `reconcile` after a restart and `advance` starts from an owner request. Within a run, the runtime acts for the owner inside the run's limits (ADR 0011 rule 7): fix passes, review requests, held workflow runs that don't change workflows.
- Text posted on a platform is neutralized as in PR #22: every `@` broken except the factory's own `@copilot ` prefix, `<!--` escaped (ADR 0023).
- Run messages are protected application state with bounded size; events hold none of them.

## Portal

Controls come from capabilities and state, never from names ([PR #20](https://github.com/arolariu/software-factory/pull/20)'s terms).

| Control | Shown when | Enabled when |
|---|---|---|
| Runtime choice in Configure run | One per registered runtime | Not `unavailable`; else its reason and fix |
| Runner picker; Capacity panel | `placement` is `runner` | A paired runner exists |
| Loadouts in Configure run and on the Run page | `customizations` | Always; pinned at start |
| Model pickers; review topics | One per `modelChoices` entry; `phases.review` | The catalog has models |
| Plan and Approve stations, Plan tab | `phases.plan` | — |
| File station, Pieces tab | `pullRequestsPerRun` is `one-per-piece` | — |
| Review station | `phases.review` | — |
| Resolve conflicts station | `conflictResolution` or a recorded conflict stage | Immediately before Merge |
| Steer, noting "visible on the pull request" for `pull-request-comment` | `talksToAgent.steer` | As the `steer` row above |
| Answer box in Needs you | A `question` item | Its text exists; else a link to the platform |
| Approve, Request changes, Reject | `phases.plan` | `awaiting_approval` |
| Retry, Recheck, Stop run | Always | The run's available actions |

The "N need you" pill counts `GET /api/needs-you`. An unknown `runtime` value shows as "Unknown runtime", never a raw code.

## Proofs and spikes before building

The contract tests run against fakes, so the contract needs no live proof of its own. It depends on: the ADR 0013 spike (A1); ADR 0012's spikes (A2, A3, and the question text of a waiting task); BYOC Proofs 4 (resume in a new container), 8 (safe git) and 9 (pinned MCP tools) from the [proofs plan](../plans/2026-11-29-byoc-runner-proofs.md); and one measurement of `session.progress` volume on a factory-managed and a BYOC session, to set the coalescing window.

## Acceptance

1. All three adapters pass the eleven contract tests; together they cover replays, restarts at every effect boundary, event order, stop from every state, no fallback and no secrets in events.
2. No comparison with a `RuntimeKind` literal exists outside `src/server/runtimes/`.
3. Run options on a GitHub and an Azure DevOps repository list all three runtimes with capabilities, availability and ADR 0010 rule 7's pre-selection.
4. Breaking each precondition shows its code and fix in Configure run, and `POST …/runs` answers `409 CAPABILITY_UNAVAILABLE` with the same reason.
5. A start on a busy runtime returns `202` with `queued`, and the run starts by itself when room appears.
6. The live view never shows an event that a reload doesn't.
7. Steering a GitHub-managed run warns that the message is visible on the pull request; with several live sessions, steer needs a target.

## Left to the builder

Table layouts within the invariants; id formats (`src/shared/api/opaque-id.ts`); the coalescing window, cache lifetimes and message limit within the defaults above; the `RunView` shape; how adapters store private state; the final fix texts (the API spec).

## References

- ADRs [0007](../../adr/0007-byoc-sessions-run-in-containers-on-a-rust-runner.md), [0008](../../adr/0008-runners-reach-the-factory-over-one-iroh-link.md), [0009](../../adr/0009-byoc-credentials-are-issued-on-demand-and-rotated.md), [0013](../../adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md), [0014](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md), [0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md), [0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md), [0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md); the specs and facts linked above.
- Diagrams: [C2](../../architecture/diagrams/c2-containers.md) · [C3b](../../architecture/diagrams/c3b-runner-components.md) · [M2](../../architecture/diagrams/m2-github-agent-task-states.md) · [M4](../../architecture/diagrams/m4-runner-and-lease-states.md) · [S9](../../architecture/diagrams/s9-mcp-tool-call.md) · [Runtime capability matrix](../../architecture/runtime-capability-matrix.md) · [Glossary](../../../GLOSSARY.md)
