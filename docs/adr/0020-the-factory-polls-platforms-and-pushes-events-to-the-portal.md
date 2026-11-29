---
status: proposed
date: 2026-11-29
supersedes: []
superseded_by: []
amends: ["0005 point 6", "0005 point 7"]
amended_by: []
---

# The factory polls the platforms and pushes events to the portal

The factory learns what changed on GitHub and Azure DevOps by polling them, one poll in flight per connection and within one rate budget per host and account; it never waits for inbound webhooks. Every change is written first, as a run event or a change notice, in the transaction that makes it, and only after the commit does the event hub tell the open portal tabs. Each tab holds one server-sent events stream whose event ids carry its positions, so a dropped connection resumes exactly. An event tells the page what to read again: the REST read model stays the truth.

## Context

- [ADR 0005](0005-how-the-parts-connect.md) (proposed) refreshes lists only when the owner selects **Sync** and polls active runs, one poll in flight per run (point 6). It persists first, then pushes server-sent events, one stream per tab; run activity replays from its sequence number, change notices carry none, and GitHub-managed run pages get no activity (point 7).
- `main` (d690a20) has no event log, stream or webhook: the portal re-reads with GETs, every 15 s in its sessions view, and lists come from snapshots that Sync refreshes, read as `ACCESS_UNVERIFIED` 15 minutes after access was last verified.
- PR #22 polls a run every 30 s while active and 60 s otherwise, one poll in flight, and maps rate limits (R28). [PR #20](https://github.com/arolariu/software-factory/pull/20) designs the portal for server-sent events, else polling: "An event only tells the page to read again".
- Wave 2's [runtime contract](../superpowers/specs/2026-11-29-runtime-contract-design.md#normalized-run-events) proposes the run-event envelope and catalog until this record; [ADR 0014](0014-work-items-are-drafted-offline-and-published-through-the-connector.md) left open where draft events belong.
- Checked 29 November 2026 (sources in the design): `EventSource` resumes with `Last-Event-ID` and can't set headers; without HTTP/2 a browser allows 6 such connections per host, across tabs. A GitHub user token shares the owner's 5,000 requests an hour with their other apps, and a `304` to a conditional request doesn't count.
- On 29 November 2026 the owner accepted as defaults: polling without inbound webhooks, persisting before announcing, server-sent events, and no tokens, secrets, prompts or transcripts in events.

## Decision

Tags: _[settled]_ decided by the owner on 29 November 2026 · _[default]_ a default the owner accepted on 29 November 2026 · _[proposed]_ new here, open for the owner's decision.

The [events and live updates design](../superpowers/specs/2026-11-29-events-and-live-updates-design.md) holds the catalogs, the stream protocol and the pollers.

### Polling the platforms

1. The factory MUST learn of platform changes by polling GitHub and Azure DevOps, and MUST NOT depend on inbound webhooks or service hooks: a desktop or local factory has no public address. _[default]_
2. A connection MUST have at most one background poll or Sync in flight. Connected repositories are polled every 5 minutes (a tunable value) and whenever the owner selects **Sync**; a factory write or a run observation that touches a connection makes its poll due at once. _[proposed]_
3. Runs MUST poll as their runtime's ADR says, inside the run engine's `advance`, one poll in flight per run: GitHub-managed every 30 s while a task is active and 60 s otherwise ([ADR 0012](0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md), proposed). _[proposed]_
4. Reads MUST use conditional requests (ETags) on GitHub where the API offers them, and change watermarks elsewhere; each connection's ETags and watermarks live in `poll_cursors`. _[proposed]_
5. Every platform call MUST draw on one rate budget per host and account (an Azure DevOps organization has its own), which slows background polls when quota runs low, holds every call to that host until `Retry-After` or the reset passes, and serves owner actions and runs first. Throttling makes callers busy, never failed ([ADR 0015](0015-one-connector-per-platform-and-azure-devops-writes.md) rule 10). _[proposed]_
6. A successful platform read with a connection's grant MUST record its access as verified. `main`'s 15-minute `ACCESS_UNVERIFIED` rule stays, and reading a page never renews access (PR #20). _[proposed]_

### Two records, written first

7. Every change MUST be persisted, as a run event or a change notice, in the transaction that makes it, and announced only after the commit. _[default]_
8. Run events and change notices MUST NOT carry tokens, secrets, prompts or transcripts (ADR 0005, proposed; the runtime contract). _[default]_
9. Run events MUST be per run, with a `seq` that is gapless when written, in the runtime contract's envelope and catalog, which this record adopts with ADR 0019's kinds for pieces, queued sessions and a moved run. Change notices MUST cover every other change the portal shows: factory-wide, with a global id that grows in commit order, and carrying only ids, keys, codes and counts. _[proposed]_
10. Drafts belong to no run, so their events MUST be change notices: `draft.changed`, `draft.published` and `draft.discarded`. _[proposed]_

### Live updates

11. The portal MUST receive live updates as server-sent events. _[default]_
12. A browser tab MUST hold at most one stream: `GET /api/events` carries change notices, and a run page adds `?run=<id>` for that run's events. A portal session holds at most 4 streams (a tunable value); a fifth replaces the oldest. _[proposed]_
13. Each event id MUST carry the stream's positions as `<epoch>:<notice id>[:<run seq>]`, with an epoch that is new at every factory start, so `Last-Event-ID`, or `after` on a new stream, resumes exactly. _[proposed]_
14. An event MUST NOT be the only source of what a page shows: it tells the page what to read again, and the REST read model is the truth. Delivery is at least once; the client drops ids it has seen. _[proposed]_
15. Replay MUST run from the cursor while the events are retained; a cursor that is older, unknown or from an earlier epoch MUST get a `STREAM_RESET` event, and the page re-reads everything it shows. _[proposed]_
16. Run events MUST live as long as their run, except that `session.progress` is compacted 30 days after the run ends, keeping each session's first and last; change notices are kept 7 days. _[proposed]_
17. The server MUST send a keep-alive comment every 15 s and `retry: 3000`, and MUST end a portal session's streams with a final event at sign-out and when the session expires. Hosted deployments SHOULD serve HTTP/2 at the ingress (ADR 0005); the desktop serves HTTP/1.1 on loopback. _[proposed]_
18. When the stream can't connect or deliver (a buffering proxy, for example), the portal MUST read its REST endpoints every 15 s, as `main` does, and say that it isn't live. The top bar's live indicator MUST show the stream's state, and lists MUST show when each connection was last checked. _[proposed]_

## Considered options

- **Inbound webhooks, through a relay or a public endpoint.** Fresher and lighter on quota, but a desktop or local factory has no public address, and a relay adds a service, signature checks and replay handling. Not a dependency; a hosted factory MAY add them later as a hint to poll sooner, never as the source of truth (ADR 0005).
- **WebSockets.** Two-way, but the portal's writes are already REST commands, and a socket needs its own cross-site protection and reconnection, which `EventSource` provides. Rejected, as in ADR 0005.
- **A stream per run page plus a global stream.** Two connections per run tab: on the desktop's HTTP/1.1, three run tabs would hold all 6 that a browser allows per host. Rejected.
- **Long polling.** It passes buffering proxies, but every update costs a request. Rejected: the 15-second fallback covers those proxies.
- **Events kept in memory only.** A restart or a dropped connection loses changes that nothing can replay. Rejected.
- **Change notices without ids** (ADR 0005). Every reconnect re-reads every view, and a page can't tell what it missed. Not chosen: one cursor covers both records.
- **Events that carry the new state for the page to render.** Two sources of truth, and larger events that could carry text. Rejected.
- **Polling within one budget, two records written first, one resumable stream per tab.** Chosen.

## Consequences

- **Good:** one live path for every page and runtime, drafts and runners included; a dropped connection resumes without re-reading; a GitHub poll that finds nothing costs no primary quota; a page is still correct with no stream at all.
- **Cost:** two tables (`change_notices`, `poll_cursors`), an in-process hub and a poll scheduler; every module that changes what the portal shows writes a notice in its transaction; every page needs re-read rules; each factory restart resets every open stream once.
- **Risk:** changes the factory didn't make appear up to 5 minutes late; background polls spend the owner's rate limits around the clock, shared with their other tools; an ingress that buffers turns the portal into 15-second polling.
- **Follow-ups:** Wave 3: the design, diagrams S2, S3 and X1, the ADR 0005 amendment, draft events as change notices in ADR 0014 and the drafting design, and the two tables with their retention in [ADR 0021](0021-each-module-owns-its-tables-and-migrations-are-timestamped.md)'s data model. After Wave 3: `src/server/events/` and spikes EV1 to EV5.

## Diagrams

[S2 · Connect a repository and sync](../architecture/diagrams/s2-connect-a-repository-and-sync.md) · [S3 · Poll, event log, live update](../architecture/diagrams/s3-poll-event-log-live-update.md) · [X1 · Portal sitemap](../architecture/diagrams/x1-portal-sitemap.md)

## References

- [Events and live updates design](../superpowers/specs/2026-11-29-events-and-live-updates-design.md) · [Runtime contract](../superpowers/specs/2026-11-29-runtime-contract-design.md) · [Connectors and Azure DevOps design](../superpowers/specs/2026-11-29-connectors-and-azure-devops-design.md) · [Glossary](../../GLOSSARY.md)
- [ADR 0005](0005-how-the-parts-connect.md) · [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) · [ADR 0017](0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) · [ADR 0018](0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) · [ADR 0019](0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md) · [ADR 0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md)
- Platform facts, checked 29 November 2026, and the assumptions behind this record, each with its spike, are in the design.
