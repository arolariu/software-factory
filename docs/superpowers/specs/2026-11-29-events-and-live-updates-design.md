# Events and live updates

**Status:** Proposed for review, 29 November 2026. Details [ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md) (proposed). Builds on [ADR 0005](../../adr/0005-how-the-parts-connect.md) points 6 and 7, the [runtime contract](2026-11-29-runtime-contract-design.md), the [connectors and Azure DevOps design](2026-11-29-connectors-and-azure-devops-design.md), [ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) and [PR #20](https://github.com/arolariu/software-factory/pull/20)'s control room.

Factory-side names (modules, tables, columns, routes, event and notice kinds, codes, limits) are proposed. Run states and Needs you kinds are ADR 0018's, piece states [ADR 0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md)'s, grants and portal sessions [ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md)'s, and tables follow [ADR 0021](../../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md).

## Intent

ADR 0020 decides that the factory polls the platforms, writes every change before it announces it, and pushes server-sent events to the portal. This design fixes the two records and their catalogs, the stream protocol, replay and retention, the pollers and their rate budgets, and the portal's client, so that every page is live, a dropped connection resumes exactly, and a page with no stream at all is still correct.

`main` (d690a20) has none of it: its portal re-reads with GETs, every 15 s in its sessions view, and lists change only when the owner selects **Sync**. PR #22 polls runs every 30 or 60 s, single-flight per run, and logs `run_activity` labels, which `run_events` replace.

**Done when** a change on GitHub or Azure DevOps reaches every open tab within one poll interval, and a change the factory makes (a run event, a draft turn, a runner going offline) within a second; a tab that loses its connection for a minute resumes without re-reading; and with streaming blocked the portal still works on 15-second reads and says so.

## Goals and non-goals

**Goals:** one live path for every page; persist first, then announce; exact resume; polls that cost nothing when nothing changed; one rate budget per host and account that slows down before the platform refuses; honest freshness.

**Non-goals:** inbound webhooks and service hooks (ADR 0020 rule 1); push notifications, tab-title counts and transcripts (PR #20's non-goals); a drafting reply shown while it is written; events shared with another process (one process, ADR 0003); a public or versioned events API (the portal and the server ship together).

## Platform facts this design relies on

Checked 29 November 2026:

| Fact | Source |
|---|---|
| The server sets `id:`; on reconnect `EventSource` sends the last id in `Last-Event-ID`; `retry:` sets the reconnection delay in milliseconds; lines starting with `:` are comments, and the standard suggests one about every 15 s as a keep-alive. `EventSource` can't set custom headers (only `withCredentials`). | [WHATWG HTML, server-sent events](https://html.spec.whatwg.org/multipage/server-sent-events.html) |
| Without HTTP/2, browsers allow 6 open SSE connections per browser and domain, across all tabs; over HTTP/2 the limit is negotiated (100 streams by default). | [MDN, EventSource](https://developer.mozilla.org/en-US/docs/Web/API/EventSource) |
| A GitHub user access token uses the user's 5,000 requests an hour, shared with their other tokens and apps. Secondary limits include at most 100 concurrent requests (shared with GraphQL) and 80 content-creating requests a minute and 500 an hour. Headers `x-ratelimit-limit`, `-remaining`, `-used`, `-reset`, `-resource`. A secondary limit returns 403 or 429: obey `retry-after`; else, if remaining is 0, wait for `x-ratelimit-reset`; else wait at least a minute and back off. | [GitHub REST rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) |
| A `304 Not Modified` answer to `If-None-Match` or `If-Modified-Since` doesn't count against the primary limit when the request carries a valid `Authorization` header. | [GitHub REST best practices](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api) |
| GraphQL allows 5,000 points an hour per user; running out still returns HTTP 200 with an error. | [GitHub GraphQL rate limits](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api) |
| Azure DevOps allows 200 TSTUs per user in a sliding 5-minute window. `Retry-After`, `X-RateLimit-Resource`, `X-RateLimit-Delay`, `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` (and `X-RateLimit-Cost`) arrive before delays start; delayed requests still return 200, blocked ones 429. | [Azure DevOps rate limits](https://learn.microsoft.com/en-us/azure/devops/integrate/concepts/rate-limits) |

**Assumptions**, each confirmed by its [spike](#proofs-and-spikes-before-building) or test:

| ID | Assumption | Confirmed by |
|---|---|---|
| A1 | GitHub's issue and pull-request lists can be read most recently updated first; the first page's ETag changes whenever an item on it changes; a conditional request for a repository the token can no longer read answers 403 or 404, never 304 | EV1 |
| A2 | Azure DevOps can select work items changed after a time (WIQL on `System.ChangedDate`) and list pull requests in a stable, bounded order; a poll costs a small share of 200 TSTUs per 5 minutes | EV2 |
| A3 | `EventSource` sends the portal's session cookie on the same origin, reconnects after `retry` when the server ends a response, and stops reconnecting when a reconnect is answered with a status other than 200, such as 401; the desktop window's web view behaves as MDN describes | EV3 |
| A4 | The hosted ingress and the desktop's native proxy pass `text/event-stream` through unbuffered, as ADR 0005 requires | EV4 |
| A5 | SQLite serializes write transactions, so an `AUTOINCREMENT` id grows in commit order and is never reused; in WAL mode a reader never blocks the writer | Acceptance 3 |

## Design

### Where it lives

| Module | Owns |
|---|---|
| `src/server/events/` | `change_notices` and its append port; the event hub; the stream behind `GET /api/events`, whose route `http` registers ([C3a](../../architecture/diagrams/c3a-factory-server-components.md)); the poll scheduler, `poll_cursors` and the rate budgets |
| `src/server/runs/` (ADR 0018) | `run_events`, appended through `RunHost.append`, with their `run.listed` and `needs_you.changed` notices; `session.progress` compaction |
| `src/server/connectors/` (ADR 0015) | Platform reads and conditional requests; the snapshot tables and `connection_access` |
| Every module that changes what the portal shows | Its notices, through `events`' port, inside its own transaction |

Each table has one owner (ADR 0021), so `events` reads run events through `runs`' port. The scheduler runs on ADR 0003's 500 ms single-flight worker tick, beside Sync and the run engine's `advance` (C3a).

### Two records

Both are written in the transaction of the change they report; listeners hear of them only after the commit; a rollback leaves none.

**Run events** keep the runtime contract's envelope `{ id, runId, seq, at, kind, phase, sessionId?, source, data }`, with `seq` gapless per run. ADR 0020 adopts the contract's [catalog](2026-11-29-runtime-contract-design.md#normalized-run-events), whose table holds each kind's `data`, with ADR 0019's additions:

| Group | Kinds |
|---|---|
| Run | `run.queued`, `run.started`, `run.state_changed`, `run.phase_changed`; `run.runner_changed` (ADR 0019: the owner moved the run to another runner) |
| Plan | `plan.ready`, `plan.decided` |
| Sessions | `session.started`, `session.progress`, `session.ended`, `session.usage`; `session.queued` (ADR 0019: a ready BYOC session waits for room, before its `session.started`) |
| Talk | `question.asked`, `question.answered`, `question.closed`, `steer.sent` |
| Pull requests | `pr.opened`, `pr.head_changed`, `pr.checks_changed`, `pr.state_changed` |
| Review | `review.requested`, `review.completed`, `fix.requested` |
| Workflows | `workflow.approval_needed`, `workflow.approved` |
| Pieces (BYOC) | `piece.filed`, `piece.state_changed` (ADR 0019) |
| Tools | `tool.called` (ADR 0017, metadata only) |

The contract's ordering rules stand, and `session.queued` comes before its session's `session.started`. The `data` of ADR 0019's kinds is the [BYOC runs and dispatch design](2026-11-29-byoc-runs-and-dispatch-design.md)'s. A new kind joins only by a change to this table.

**Change notices** record every other change the portal shows. Illustrative:

```ts
interface ChangeNotice<K extends NoticeKind = NoticeKind> {
  id: number;          // global; grows in commit order; never reused
  at: string;          // ISO 8601 UTC, when stored
  kind: K;
  data: NoticeData[K]; // ids, keys, codes and counts only; at most 2 KB
}
```

| Kind | Written by, when | `data` |
|---|---|---|
| `connection.changed` | `connectors`: a connection is added or removed; its access or settings change | `connectionId`, `change` (`added`, `removed`, `access`, `settings`), `access?` (`verified`, `unverified`, `denied`) |
| `connection.synced` | `events`: a poll cycle or a Sync ends, whatever the outcome | `connectionId`, `trigger` (`owner`, `poll`, `write`, `first`), `outcome` (`unchanged`, `changed`, `partial`, `failed`), `problem?`, `checkedAt` |
| `work_items.changed` | `connectors`: a poll or Sync changed the work-item snapshot | `connectionId`, `keys` (at most 100), `more` |
| `pull_requests.changed` | `connectors`: the same, for pull requests | `connectionId`, `keys`, `more` |
| `run.listed` | `runs`: a run is created, or its list row changes (state, phase, Needs you count, pieces, pull requests, checks, usage) | `runId`, `connectionId`, `workItem`, `changed` |
| `run_options.changed` | The module whose precondition changed: a grant (`identity`), a runner (`byoc`), the task-session slot (`runs`), a setting (`management`) | `connectionId?` (none: every connection), `cause` |
| `needs_you.changed` | `runs` for run-scoped items; `identity`, `customizations` and `mcp-gateway` for factory-scoped ones | `itemId`, `kind` (ADR 0018's), `runId?`, `change` (`opened`, `resolved`, `closed`) |
| `draft.changed` | `drafts`: created; a version or a message stored; a turn started or ended; the state changed | `draftId`, `connectionId`, `change` |
| `draft.published` | `drafts`: `create_work_item` confirmed | `draftId`, `connectionId`, `workItem` (key, URL) |
| `draft.discarded` | `drafts` | `draftId`, `connectionId` |
| `runner.changed` | `byoc`: paired, online, offline, lost, capacity, default, update required, unpaired | `runnerId`, `change` |
| `grant.changed` | `identity`: a grant is created, renewed, needs renewal or is revoked | `grantId`, `grantKind` (`owner`, `runner`, `organization`), `state` (ADR 0022's) |
| `customization.changed` | `customizations`, `mcp-gateway`: a skill, plugin, MCP server or default loadout changes | `type`, `id`, `change` |
| `settings.changed` | `management`: Settings › Factory, Copilot or defaults change | `section` |

Notices never carry titles, bodies, comments, message or draft text. A factory with 10 connections writes about 120 `connection.synced` an hour plus one notice per real change, so 7 days stay well under 100,000 rows (EV5 measures).

### The event hub

One process holds every stream (ADR 0003), so the hub is in memory:

1. A writer commits. Its after-commit hook pokes the hub with the newest notice id and the runs that got events; a rollback pokes nothing.
2. The hub wakes every open stream and the in-process listeners, for example the probe cache on `run_options.changed` and the poll scheduler on `connection.changed`.
3. Each stream reads from SQLite the notices above its cursor and its run's events above its `seq`, in order, and writes them. Live delivery and replay are one code path.
4. At every keep-alive, each stream reads above its cursors again, so a lost poke delays delivery by at most 15 s and loses nothing.

### The stream

`GET /api/events?run=<runId>&after=<cursor>`, on the factory's origin, with the `factory_session` cookie. Both parameters are optional.

```text
cursor = epoch ":" noticeId [ ":" runSeq ]
epoch  = 8 random base-32 characters, new at every factory start
```

- `noticeId` is the last change notice delivered (0 before any); `runSeq` the last event of the stream's run delivered.
- `Last-Event-ID`, which the browser sends on its own reconnects, wins over `after`. A page that opens a new stream passes `after` with the last id it received, so nothing is lost while it switches runs. Without a cursor, or without its run part, that part starts at the current position, with no replay.

The answer is `200`, `Content-Type: text/event-stream`, `Cache-Control: no-store`, and first `retry: 3000`. Frames:

| `event` | `id` | `data` | When |
|---|---|---|---|
| `ready` | The cursor after any replay | `{ notices, run, replayed }`: each part `resumed` or `fresh` (`run` is null without a run) | Once per connection, after the replay. `fresh` tells the page to read that part through REST |
| `notice` | The cursor after it | The change notice | Each notice |
| `run` | The cursor after it | The stored run event, as `GET /api/runs/{id}/events` returns it | Each event of the stream's run |
| `reset` | The current cursor | `{ code: "STREAM_RESET", reason }`: `epoch`, `pruned`, `unknown` or `too_many` | Instead of a replay. The page re-reads everything it shows |
| `closed` | — | `{ code }`: `AUTH_REQUIRED`, `ACCESS_DENIED`, `ACCESS_UNVERIFIED` or `STREAM_REPLACED` | The last frame before the server ends the stream for a reason the page must act on. The page closes its `EventSource`, so the browser doesn't reconnect |
| `: keep-alive` comment | — | — | Every 15 s |

Illustrative:

```text
retry: 3000

id: 4f9k2m7q:1044:17
event: notice
data: {"id":1044,"at":"2026-11-29T14:02:11Z","kind":"work_items.changed","data":{"connectionId":"c1","keys":["42"],"more":false}}

: keep-alive
```

**Before the stream opens**, a problem gets the status and code a read would get (ADR 0005): no session, `401 AUTH_REQUIRED`; an unknown run, `404`; a run whose connection's access isn't verified, `503 ACCESS_UNVERIFIED`.

**While it is open:**

- Sign-out ends every stream of the portal session at once with `closed` `AUTH_REQUIRED`, and so does the session's expiry (`portal_sessions.expires_at`), checked at every keep-alive. ADR 0022 sets the lifetimes (3 days idle, 14 in all); neither a stream nor an automatic re-read should count as activity.
- The run part follows access: when the run's connection becomes unverified or denied, `closed` with that code; the page re-reads, shows the access state and reopens without `run`.
- A portal session holds at most 4 streams (tunable): a fifth replaces the oldest with `closed` `STREAM_REPLACED`, and that tab falls back to polling until it is next shown.
- Draining at shutdown ends every stream without a `closed` frame. Browsers reconnect after 3 s and get `reset` (a new epoch); the tab then checks `GET /api/build` and reloads on another build ([ADR 0024](../../adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md)).
- A stream whose unsent output passes 1 MiB (a stalled client) is ended; the browser reconnects and resumes.

### Replay and retention

On a valid cursor the stream replays the notices above `noticeId` in id order, then its run's events above `runSeq` in `seq` order, each with its own id, then sends `ready`. Each id carries both positions, so a drop in the middle resumes from the last frame delivered.

A cursor gets `reset` instead when:

| Reason | Test |
|---|---|
| `epoch` | Its epoch isn't this process's: a restart, or a restored backup |
| `pruned` | `noticeId + 1 < min(id)` in `change_notices`: retention passed it |
| `unknown` | It doesn't parse, `noticeId` is above the newest notice, or `runSeq` is above the run's `last_event_seq` |
| `too_many` | More than 1,000 notices or 2,000 run events would replay (tunable): re-reading is cheaper |

| Record | Kept | How |
|---|---|---|
| Run events | As long as their run (ADR 0021's data model) | Append-only |
| `session.progress` | 30 days after the run ends; then each session keeps its first and last | `runs`' daily purge sets `runs.events_compacted_at`; the events read says `compacted: true`, and the Activity tab says older progress was removed |
| Change notices | 7 days | `events`' daily purge deletes notices older than 7 days except the newest of them, so `min(id)` marks where retention starts |

Compaction leaves gaps in `seq`, but never under a live stream: only runs that ended 30 days ago are compacted.

### Pollers

**What is polled.** Per connection: its work items, its pull requests and, every 6 hours (tunable), ADR 0015's `metadata`. On GitHub the poller reads each list most recently updated first, conditional on the first page's ETag, then pages until the source's watermark (A1). On Azure DevOps it asks WIQL for work items changed since the watermark, and compares the bounded pull-request list with the snapshot by id and last update (A2). A run's own upstream (agent tasks, pull requests, checks, workflow runs) is read by its runtime adapter inside `advance`.

**Cadence by activity** (tunable values, ADR 0011 rule 8):

| Situation | Next poll |
|---|---|
| A GitHub-managed run: an active task, a pending review or an effect in flight; otherwise | 30 s; 60 s ([ADR 0012](../../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md)) |
| A factory-managed run with an open pull request | 60 s (proposed here; ADR 0013 sets none) |
| A BYOC run's open piece pull requests: while the run is `working`; otherwise | 30 s; 60 s ([BYOC runs and dispatch design](2026-11-29-byoc-runs-and-dispatch-design.md)) |
| A connection, in the background | 5 minutes after its last check, with ±10 % jitter |
| A connection the factory just wrote to, or whose work item or pull request a run saw change | At once, folded into one poll |
| The owner's **Sync** | At once, as a full read |
| A full read of each source | Daily (tunable) and on every Sync: it catches deletions that incremental reads miss |
| After a failed check | 1, 2, 4 … up to 30 minutes (`poll_cursors.failures`) |
| A host that sent `Retry-After`, or ran out | When it passes |

**Single-flight.** One lock per connection serves polls and Syncs; a Sync during a poll queues behind it, and `main`'s `repository_sync` rows and in-flight index stay. One `advance` per run (ADR 0018).

**From a poll to snapshots and notices:**

1. The scheduler takes the due connection's lock and asks its rate budget for a background slot; it may wait or skip.
2. The connector reads with the stored ETag or watermark, outside any transaction.
3. Then, in one transaction: the snapshot change, if any (changed items merged by key, or a full read swapped in as `main`'s Sync does); the cursor's ETag, watermark, `last_checked_at`, `next_poll_at` and `failures`; `connection_access.access_verified_at`; and the notices: `connection.synced` always, `work_items.changed` or `pull_requests.changed` when rows changed, `connection.changed` when access changed.
4. After the commit, the hub wakes the streams.

A 304 changes no snapshot row, and an incremental read that reaches `main`'s 20-page bound becomes a full read. `main` stores rows by list position and replaces them on each Sync, so changed items merge by the stable `item_key` that `repository_rows` gains (ADR 0021's data model).

**Access.** Every successful platform read with a connection's grant (a poll's 200 or 304, a Sync, a run's read) records `access_verified_at`. `main`'s rule stays: lists verified more than 15 minutes ago read as `ACCESS_UNVERIFIED`, and reading a page never renews access (PR #20); the 5-minute cadence gives three chances inside the window. A 403 or 404 on the repository records `denied_at`: reads answer `ACCESS_DENIED`, and run options show `ACCESS_LOST` (ADR 0015). As PR #20 decides, such a repository drops out of cross-repository summaries with **Check access** instead of failing them ("2 of 3 repositories").

**Rate budgets.** One budget per platform host and account: GitHub per host (github.com or a `<tenant>.ghe.com`) and per `x-ratelimit-resource`; Azure DevOps per organization. GitHub's limit belongs to the user across all their tokens and apps, so this replaces the connectors design's "one limiter per grant"; reading the remaining quota from every answer also accounts for runners and the owner's other tools.

| Signal | Effect |
|---|---|
| GitHub remaining under 20 % of the limit | Background polls every 15 minutes |
| GitHub remaining under 10 % | Background polls stop until `x-ratelimit-reset`; run polls double their interval |
| GitHub 403 or 429 on a secondary limit, remaining 0, or a GraphQL 200 with a rate-limit error | Every call to that host and resource waits: `retry-after`; else the reset when remaining is 0; else at least 60 s, with backoff |
| Content-creating writes | At most 60 a minute and 400 an hour (headroom under 80 and 500); more wait |
| Azure DevOps `X-RateLimit-Remaining` under 20 % of `X-RateLimit-Limit`, or an `X-RateLimit-Delay` | Background polls pause until `X-RateLimit-Reset` |
| Azure DevOps 429 | Every call to that organization waits `Retry-After` (at least 1 s, as the connectors design says) |
| Always | At most 8 requests in flight per host and account |

A waiting caller is busy with `RATE_LIMITED` and a resume time (ADR 0015 rule 10); nothing fails. When the budget is tight, owner actions (Sync, **Create**, run operations) go first, then effects and their reconciliation, then run polls, then background polls. Budgets live in memory; after a restart the first answers rebuild them.

### The portal's client

**One `EventSource` per tab**, owned by the app shell; components subscribe to it by kind. Moving to another run page closes it and opens `?run=<id>&after=<last id>`; leaving a run page reopens it without `run`.

**Order and duplicates.** Each part arrives in order, and the two parts interleave freely. The client keeps the newest notice id and run `seq` it applied, and drops anything at or below them. A `run` frame whose `seq` isn't the next one makes the page re-read the run.

**Re-reads.** A page re-reads what a frame names and never renders state from the frame, with at most one read per resource in flight and one more queued, so a burst costs at most two reads. The Activity tab appends a `run` frame as it is, because it is the stored record a reload returns (runtime contract acceptance 6). Lists hold their rows while focus or the pointer is in them and offer "3 updates" (PR #20).

| Page ([X1](../../architecture/diagrams/x1-portal-sitemap.md)) | Stream | Re-reads on |
|---|---|---|
| Shell, on every page | Notices | `needs_you.changed`: the pill (`GET /api/needs-you`); `connection.*`: the scope picker and freshness (`GET /api/connections`) |
| Overview | Notices | `run.listed`, `needs_you.changed`, `pull_requests.changed`, `connection.synced` |
| Runs | Notices | `run.listed`, `needs_you.changed` |
| Run page | Notices and its run | Every `run` frame joins Activity, and any but `session.progress` and `tool.called` re-reads the run (`GET /api/runs/{id}`); `needs_you.changed` for the run; `runner.changed` for its Capacity panel |
| Issues, with open drafts | Notices | `work_items.changed`, `connection.synced`, `run.listed` (the "Run 43 in flight" chip), `draft.*` |
| Draft editor | Notices | `draft.changed`, `draft.published`, `draft.discarded` for its draft |
| Pull requests | Notices | `pull_requests.changed`, `run.listed`, `connection.synced` |
| Insights | Notices | `run.listed`, at most once a minute |
| Configure run | Notices | `run_options.changed`, `runner.changed`, `grant.changed`: `GET /api/connections/{id}/run-options` |
| Skills, Plugins, MCP servers, Default loadouts | Notices | `customization.changed` |
| Settings › Runners | Notices | `runner.changed`, `grant.changed` |
| Settings › Account, Connections, Copilot, Factory | Notices | `connection.changed`, `grant.changed`, `settings.changed` |

While a run is active, its page also re-reads the run every 60 s, the only timed read of a live page, so "Status from GitHub, 12 s ago" stays true.

**Fallback.** The stream has failed when its `EventSource` closes for good, or when no `ready` arrives within 10 s of opening (a buffering proxy). The tab then reads its page's REST endpoints every 15 s, as `main` does, shows **Polled**, and tries a stream again every 60 s and whenever it is shown; on `ready` it stops polling and re-reads once. Each fallback read, and each `ready` after a reconnect, also reads `GET /api/build`, and the tab reloads when the build differs ([ADR 0024](../../adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md) rule 11).

**Hidden tabs.** A tab hidden for 5 minutes closes its stream and stops polling; shown again, it reopens with `after`.

**Two tabs.** Each has its own stream and gets the same notices, so a command from one shows in both through the notices it causes. Neither tab changes its view before the read; conflicting commands are settled by the server (request ids, `409` state checks).

**Sign-out mid-stream.** Every tab of that browser gets `closed` `AUTH_REQUIRED`, clears its views and counts (ADR 0005) and shows the sign-in page. A tab whose stream was down at that moment reconnects, gets `401`, and its `EventSource` stops (A3); its next read gets `401` too.

## Records and invariants

Migrations are timestamped (ADR 0021).

- **`change_notices`** (owner `events`): `id` (integer, `AUTOINCREMENT`), `at`, `kind`, `data_json` (at most 2 KB). No foreign keys: a notice may name something since removed. Index on `at`.
- **`poll_cursors`** (owner `events`): `connection_id`, `resource` (`work_items`, `pull_requests`, `metadata`), `generation` (the connection's; a new one resets the row), `etag`, `watermark`, `last_checked_at`, `last_changed_at`, `last_full_at`, `next_poll_at`, `failures`, `last_problem`. Key `(connection_id, resource)`; index on `next_poll_at`.
- **Elsewhere:** `run_events` as the runtime contract has it (owner `runs`), plus `runs.events_compacted_at`; `connection_access.access_verified_at` and `denied_at` (`main`), written by polls through `connectors`' port; `repository_rows.item_key`, unique per connection and source.

1. A run event or change notice is committed in the transaction of the change it reports, and no listener hears of it earlier; a rolled-back change leaves none.
2. Notice ids grow in commit order and are never reused; `seq` is gapless per run when written.
3. Neither record holds a token, secret, prompt, transcript, run message or draft text; a notice holds ids, keys, codes and counts only.
4. A stream never delivers what a REST read made after it couldn't show.
5. At most one background poll or Sync per connection, and one `advance` per run, are in flight.
6. A cursor that is pruned, unknown, from another epoch or over the replay cap gets `reset`, never a partial replay.
7. A 304 never changes a snapshot; a changed source, its cursor and its notices commit together.
8. `poll_cursors` holds no token.

## HTTP and protocol additions

All proposed. Compare the current [run activity stream](../../architecture/diagrams/s3-poll-event-log-live-update.md)
and [HTTP routes](../../../src/server/http/).

| Route | Contract |
|---|---|
| `GET /api/events` | `?run&after`; `text/event-stream`; the frames above. Before opening: `401 AUTH_REQUIRED`, `404`, `503 ACCESS_UNVERIFIED` |
| `GET /api/runs/{id}/events` (runtime contract) | `?after={seq}&limit` (at most 100); adds `compacted` |
| `GET /api/connections`, `GET /api/connections/{id}` | Gain `freshness`: `lastCheckedAt`, `lastChangedAt`, `lastFullAt`, `nextCheckAt`, `problem?`, `retryAt?`, `access` (`verified`, `unverified`, `denied`), `accessVerifiedAt` |
| `POST /api/connections/{id}/sync` (exists) | Unchanged contract (`202` and an operation); a full read that resets the cursors and ends with notices |

Codes: `STREAM_RESET` (an event, never an HTTP error) and `STREAM_REPLACED` (a `closed` frame) are new. `AUTH_REQUIRED`, `ACCESS_DENIED` and `ACCESS_UNVERIFIED` are the codes ADR 0005 names; `RATE_LIMITED` and `ACCESS_LOST` are ADR 0015's.

## Failure handling and recovery

| Failure | Handling |
|---|---|
| A factory restart, or a restored backup | A new epoch: every reconnect gets `reset`, and every tab re-reads once; an old cursor never resumes into another history |
| A poll's network error or 5xx | `failures` grows, with backoff from 1 to 30 minutes; after two failed checks the connection shows "Stale since …" |
| 401 on a poll | The grant refreshes (ADR 0022); if it can't, `grant.changed` with `needs_renewal` and one factory-scoped `grant_renewal` for the grant; its connections stop polling, and their runs go to `needs_auth`, each with its own run-scoped item |
| 403 or 404 on the repository | `denied_at`, `connection.changed`; the connection drops out with **Check access** |
| Throttling | The rate budget: busy, never failed |
| Clock skew | Watermarks compare the platform's own times, overlapping by 1 minute; the factory's clock only schedules |

## Trust and permissions

- A stream is a same-origin GET with the portal session cookie; the factory sends no CORS headers, so another origin can't read it, and `Origin` and CSRF checks stay on unsafe calls (`main`).
- Notices carry no repository content, so every stream gets them, and the reads they cause apply the access rule. Run events carry repository facts (pull-request numbers, head SHAs, check summaries), so the run part follows its connection's access.
- Pollers use the owner grant on GitHub and the organization grant on Azure DevOps (ADR 0022). Tokens never enter `poll_cursors`, notices, events or logs; [ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) owns the boundaries.
- Event text is bounded by the contract (`summary`, `detail` and `error`, at most 200 characters each) and rendered as text, never as HTML.

## Portal

In PR #20's terms:

| Where | The owner sees |
|---|---|
| Top bar | **Live · 3 s ago** (since the last frame or keep-alive) · **Reconnecting** · **Polled · 12 s ago** · **Stale since 12:52** (nothing has worked since) · **Unavailable** (signed out, or the factory unreachable) |
| Lists and the scope picker | Per connection "Checked 2 min ago"; "Stale since 12:40 · GitHub asked to wait until 14:05"; **Check access** when unverified or denied |
| A list in focus | "3 updates", to apply the new rows |
| Run page | "Status from GitHub, 12 s ago" on GitHub-managed runs; "Older progress removed" on compacted runs |
| **Sync** | "Syncing…", then "Checked just now" |

Nothing unknown shows as zero (PR #20).

## Proofs and spikes before building

A failed spike blocks merging what depends on it (ADR 0011 rule 5).

- **EV1 · GitHub conditional lists** (A1): the issue and pull-request lists sorted by update; the first page's ETag; a 304 without primary-limit cost; 403 or 404 instead of 304 once access is removed; on github.com and a `<tenant>.ghe.com` tenant.
- **EV2 · Azure DevOps change reads** (A2): WIQL by changed date, the pull-request list's order, the TSTU cost of a poll, and the rate-limit headers.
- **EV3 · Browsers** (A3): Chromium, Firefox, Safari and the desktop's web view: the cookie, `Last-Event-ID`, `retry`, a 401 on reconnect, and 6 connections over HTTP/1.1 with 4 streams open.
- **EV4 · Proxies** (A4): the hosted ingress and the desktop's native proxy deliver every frame at once; HTTP/2 at the ingress.
- **EV5 · Volume:** notices and run events an hour on a factory with 10 connections and 3 active runs, to confirm retention and the replay caps.

## Acceptance

1. A change is delivered only after its transaction commits; a rolled-back change produces no frame.
2. A tab whose network drops for 60 s resumes with `Last-Event-ID`, receives every frame it missed once after its duplicate check, and gets no `reset`.
3. Notices written from two concurrent code paths reach a stream in id order, none missing (A5).
4. A cursor from before a restart, older than the notices kept, past the newest position or over the replay cap gets `reset`, and the page re-reads.
5. Two tabs get the same notices; a command in one shows in the other within 2 s on a local factory.
6. Sign-out ends every stream of the session with `closed` `AUTH_REQUIRED` at once, an expired session's within 15 s; a fifth stream ends the oldest with `STREAM_REPLACED`, and that tab shows **Polled**.
7. Behind a buffering proxy a tab shows **Polled** within 10 s and works on 15-second reads; without it, **Live**.
8. An unchanged GitHub source costs one conditional request answered 304, writes `connection.synced` and changes no snapshot row.
9. Never two polls in flight for one connection, a Sync during a poll included.
10. A `retry-after: 120` holds every call to that host for 120 s, with runs busy as `RATE_LIMITED` and nothing failed; under 10 % remaining, background polls stop while owner actions and runs go on.
11. Planted tokens, prompts, message text and draft text never appear in `change_notices`, `run_events` or a stream.
12. Compaction keeps each session's first and last `session.progress` and every other kind.
13. A connection with no successful read for 15 minutes reads as `ACCESS_UNVERIFIED`, leaves cross-repository totals with **Check access**, and returns after the next good poll.
14. The live Activity tab never shows an event that a reload doesn't (runtime contract acceptance 6).

## Left to the builder

The hub's code; batch sizes; debounce timings within the rules above; the epoch's alphabet; the exact JSON of `ready` and `closed`; when the daily purges run; how snapshot rows merge within invariant 7; how components subscribe to the shell's stream.

## References

- [ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md), and the ADRs linked where they decide a point.
- Specs: [runtime contract](2026-11-29-runtime-contract-design.md) · [connectors and Azure DevOps](2026-11-29-connectors-and-azure-devops-design.md) · [persistent drafting proposal](2026-11-29-factory-managed-runtime-and-drafting-design.md) · [run engine](2026-11-29-run-engine-design.md) · [BYOC runs and dispatch](2026-11-29-byoc-runs-and-dispatch-design.md) · [identity and tokens](2026-11-29-identity-and-tokens-design.md) · [HTTP routes](../../../src/server/http/)
- Diagrams: [S2](../../architecture/diagrams/s2-connect-a-repository-and-sync.md) · [S3](../../architecture/diagrams/s3-poll-event-log-live-update.md) · [X1](../../architecture/diagrams/x1-portal-sitemap.md) · [C3a](../../architecture/diagrams/c3a-factory-server-components.md) · [Data model](../../architecture/data-model.md) · [Glossary](../../../GLOSSARY.md)
- PRs: [#20](https://github.com/arolariu/software-factory/pull/20), the portal control room; [#22](https://github.com/arolariu/software-factory/pull/22), rulings R28 and R82. `main` (d690a20): `src/server/persistence/002-identity.sql` and `003-repository-sync.sql`.
