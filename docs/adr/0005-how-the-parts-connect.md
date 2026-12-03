---
status: proposed
date: 2026-11-28
supersedes: []
superseded_by: []
amends: []
amended_by: ["0008", "0010", "0015", "0017", "0018", "0020", "0022"]
---

# How the parts connect: one origin, server-owned state, GitHub as the execution layer

An instance of Software Factory has three parts:

- a portal in the browser;
- one server process with its SQLite files;
- a Copilot SDK runtime that the server starts when it needs one.

Everything else is GitHub. This record fixes how those parts talk to each other, so that:

- every surface agrees;
- every write has one author;
- a restart never loses or repeats work.

```mermaid
flowchart LR
    R([Requester]) -->|HTTPS, one origin| P[Portal<br/>Svelte SPA]
    P -->|REST reads, commands return 202| S[Factory server<br/>Node.js, Fastify]
    S -.->|SSE: change notices, run activity| P
    S --> DB[(factory.sqlite)]
    S --> V[(credentials.sqlite<br/>encrypted vault)]
    S -->|spawn, JSON-RPC over stdio| RT[Copilot SDK runtime]
    RT -->|factory-managed sessions| CA[Copilot cloud agent<br/>GitHub-hosted]
    S -->|as the requester: REST, GraphQL, agent tasks API| GH[GitHub<br/>issues, PRs, checks, Actions]
    CA -->|copilot/ branches, draft PRs| GH
```

## Decisions

1. **One instance, one origin.**
   - The factory server serves the portal, the JSON API and the provider callbacks from one HTTPS origin. The desktop edition uses its own private origin.
   - The browser never calls GitHub or Copilot itself, and nothing is cross-origin.
   - An instance is one process on one data directory. In the PoC it has a single requester: its instance owner.
2. **The server decides, the portal presents.** The server computes each of these and sends it with each read:
   - eligibility: whether an issue can start a run;
   - run and piece state;
   - the actions available now;
   - attention: what needs the requester's decision;
   - freshness.

   The portal never derives them from provider data, so the home screen, the run view and the header count always agree.
3. **Identity per purpose.**
   - Portal sign-in, the repository grant and the Copilot grant are separate user-to-server authorizations of the instance's GitHub App.
   - They are obtained through the device flow and stored only in the encrypted vault.
   - Starting work requires the repository grant and the Copilot grant to belong to the same GitHub user on the same host.
   - The factory never uses personal access tokens, installation tokens, bot accounts or logged-in CLI users, and never falls back to another account or host.
4. **The factory coordinates, GitHub executes.** The factory plans, holds the approval gate, files pieces, schedules, reviews and follows up. GitHub-hosted Copilot does all the work. The requester picks one work mode per run ([ADR 0001](0001-github-runs-github-managed-or-factory-managed.md)):
   - **GitHub-managed:** the factory assigns each piece's sub-issue to Copilot through GitHub's Copilot API and follows up with `@copilot` mentions. GitHub manages the sessions.
   - **Factory-managed:** the factory creates, streams and resumes Copilot cloud sessions through the SDK runtime it hosts.

   Planner and reviewer sessions are factory-managed in both work modes. An unavailable work mode is shown with its reason, and a run never falls back to the other work mode.
5. **GitHub only in the PoC.**
   - Supported: repositories on github.com, including Enterprise Managed Users.
   - `<tenant>.ghe.com` hosts work today only in the legacy configured mode. Bringing them to the device-flow setup is deferred.
   - Azure DevOps connections stay out of the PoC. Its runner is a later, separate decision.
   - GitHub Enterprise Server isn't supported.
6. **Freshness by request and by bounded polling.**
   - Repository lists change only when the requester selects **Sync**. Every list is read from a SQLite snapshot and shows its age.
   - Active runs are observed by polling the agent tasks API, pull requests, checks and issues at a bounded rate, with at most one poll in flight per run.
   - A state changes only on evidence from GitHub.
7. **Live updates: persist first, then push.** Session events from factory-managed work, and changes the observer finds, are normalized and written to SQLite. Only then are they pushed to the portal over Server-Sent Events.
   - **One stream per browser tab.** It carries change notices for the requester and, on a run page, that run's activity.
   - **Activity replays from its sequence number.** Every activity event carries its run's sequence number as its event ID. The server replays missed events from `Last-Event-ID` when the browser reconnects automatically, or from `?after=<sequence>` when the page opens a new stream.
   - **An old gap resets the page.** When a gap is older than the retained activity, the server sends a reset and the page re-reads the run. Activity is kept for a bounded window per run, which the builder sets.
   - **Change notices carry no sequence.** After any reconnect, the page re-reads the summaries it shows.
   - **The server keeps streams healthy.** It sends a periodic heartbeat comment so idle proxies keep the stream open. It ends every stream when it starts draining.
   - **GitHub-managed run pages** subscribe the same way. They receive change notices from the observer's polls, but no activity feed.
   - **Streams follow access.** Delivery and replay make the same checks as private REST reads: a valid portal session, and repository access verified within the last 15 minutes. When either fails, the server sends the problem code (`AUTH_REQUIRED`, `ACCESS_DENIED` or `ACCESS_UNVERIFIED`) as a final event and closes the stream. The portal clears the affected views and counts, as it does when a read fails the same way.
   - **When streaming is unavailable,** the portal polls the same reads and says how old its data is.
   - **Streams carry normalized activity only:** no transcripts, prompts or tokens.
   - **The route.** Accepting this decision adds `GET /api/events` to the internal API.
     - **Scope:** the requester's change notices, plus one run's activity when `run` names a run the requester can read. `after` sets where replay starts.
     - **Authentication and errors:** the same as any private read. A problem found before the stream opens gets the same status and problem code as a read. A later one ends the stream, as above.
     - **Caching:** `Cache-Control: no-store`.
     - **Superseded rules:** the [internal API](../superpowers/specs/2026-11-26-internal-api-design.md)'s "the UI observes progress with ordinary authenticated GETs" becomes the fallback. The [Active Sessions design](../superpowers/specs/2026-11-26-active-sessions-attention-design.md)'s "no event log" gives way to the bounded activity log each run keeps.
8. **Durable effects.** Every external effect is reserved in SQLite before it is made, then confirmed by its exact provider reference. The effects are:
   - creating or resuming a session;
   - filing an issue, a sub-issue link or a blocked-by link;
   - posting a comment or an `@copilot` mention;
   - assigning Copilot;
   - approving a held workflow run.

   Commands return `202` with a `Location`, and a replayed command returns the same receipt. An uncertain outcome becomes needs recovery and is settled by evidence, never by a blind retry. A restart resumes from stored state and reattaches factory-managed sessions by ID.
9. **One build, two deployments.** The same artifacts run in either of two ways:
   - as a Linux container behind trusted HTTPS ingress;
   - as the Windows desktop edition, where a native supervisor runs the same server on a loopback port behind a Tauri window. The window is still planned.

   `npm start` is for development only.

## Considered options

- **WebSockets for live updates.**
  - For: two-way communication.
  - Against: the portal's writes are already ordinary REST commands. A socket adds a protocol to secure against cross-site hijacking, a plugin, and reconnection logic that `EventSource` already provides.
  - Rejected.
- **Polling only.**
  - For: it's the simplest option.
  - Against: too coarse for a live run view, and wasteful when nothing changes.
  - Kept as the fallback.
- **GitHub App webhooks.**
  - For: fresher data, and lighter on the requester's rate limit.
  - Against: they need a public endpoint, which desktop and loopback instances don't have, plus signature checks and replay handling.
  - Deferred. A hosted instance may add them later as a hint to poll sooner, never as the source of truth.
- **The browser calling GitHub directly.**
  - For: fewer hops.
  - Against: tokens in the browser, and decisions split across two places.
  - Rejected.
- **A gateway or backend-for-frontend in front of the server.**
  - For: one place for cross-cutting concerns such as caching.
  - Against: there's nothing to gain when one process already serves one origin.
  - Rejected.

## Consequences

- **Polling has a budget.** An active run costs a bounded number of GitHub calls per minute under the requester's rate limit. Polls use conditional requests, which GitHub doesn't count against the rate limit when nothing has changed. The observer backs off when GitHub says so.
- **Proxies must stream.** The hosted ingress and the desktop's native proxy must pass `text/event-stream` responses through without buffering. The hosted ingress should speak HTTP/2, so that several open tabs don't exhaust the browser's per-host connection limit.
- **Every view distinguishes three freshness states:**
  - live;
  - stale, with the time of the last read;
  - unavailable.

  No view shows an unknown value as zero.
- **New effects need a reconciliation rule before they're enabled.** Every new route returns `409 CAPABILITY_UNAVAILABLE` until its proof passes.
- **Adding a provider** means new adapters behind the same interfaces, plus its own execution decision. The portal's shape doesn't change.

For details, see the [diagrams](../architecture/software-factory/README.md), the [GitHub team runs design](../superpowers/specs/2026-11-28-github-team-runs-design.md) and the [UI/UX vision](../ux/ui-ux-vision.md).

## Amendments

Entries proposed with Waves 2 and 3 take effect when the ADR they cite is accepted; ADRs 0010 and 0011 are accepted, so theirs apply now.

- 2026-11-29, proposed with [ADR 0008](0008-runners-reach-the-factory-over-one-iroh-link.md): Point 1 gains a second listener. Besides its HTTPS origin, the factory listens on loopback for its own gateway, a Rust program that accepts runner links over iroh QUIC and forwards each one, so runners never reach the HTTP API.
- 2026-11-29, accepted with [ADR 0010](0010-agent-work-runs-on-three-runtimes-behind-one-contract.md): Points 4 and 5 are replaced. Agent work runs on one of three runtimes behind one runtime contract (*runtime* replaces *work mode*): GitHub-managed, where GitHub's Copilot cloud agent plans and implements and Copilot code review reviews; factory-managed, local sessions on the factory host; and BYOC, sessions on a runner the owner pairs. The factory creates no Copilot cloud sessions, a run never falls back to another runtime, and Azure DevOps runs on factory-managed for basic tasks and on BYOC, the recommended runtime.
- 2026-11-29, proposed with [ADR 0015](0015-one-connector-per-platform-and-azure-devops-writes.md): Point 5 gains the Azure DevOps connector. The factory reaches each platform only through its connector, behind one connector port, and reads and writes Azure DevOps Services (`dev.azure.com`) under the owner's Microsoft Entra grant for each organization, obtained with the device flow; every write goes through the effect ledger with a reconciliation marker.
- 2026-11-29, proposed with [ADR 0017](0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md): Point 1: the factory MCP gateway runs inside the server and is reached only over the runner link, never through the HTTPS origin; a session's MCP tool calls travel through the runner's MCP shim as `tool.call` messages. The server calls remote MCP servers over guarded HTTPS and runs local ones as separate low-privilege processes on its host, in a process sandbox ([ADR 0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md), proposed), so MCP secrets never leave the factory.
- 2026-11-29, proposed with [ADR 0018](0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md): Point 8: creating or resuming a session is no longer an effect, because local sessions and BYOC leases replace the factory's cloud sessions; an effect proven absent may be performed again, up to 3 attempts in all, and one whose target no longer matters becomes `abandoned`. After a restart a factory-managed local session doesn't come back: it ends `failed` and its run needs attention, instead of being reattached by its ID.
- 2026-11-29, proposed with [ADR 0020](0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md): Points 6 and 7: connected repositories are also polled in the background every 5 minutes, one poll in flight per connection and within one rate budget per host and account, so lists no longer change only on **Sync**. Change notices get a global id and replay like run events, through one cursor per stream (`<epoch>:<notice id>[:<run seq>]`) that `Last-Event-ID` or `after` carries, and GitHub-managed run pages receive run events too. Run events live as long as their run, with `session.progress` compacted 30 days after it ends, and change notices 7 days.
- 2026-11-29, proposed with [ADR 0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md): Point 3: sign-in, connections and Copilot share one owner grant, created by the device flow that claims the factory and renewed at each sign-in, so signing in gives the factory Copilot; each runner keeps its own BYOC grant, and each Azure DevOps organization its organization grant. Point 5: every GitHub grant belongs to the owner's account on one host, github.com or one `<tenant>.ghe.com`, and the legacy configured mode goes once `<tenant>.ghe.com` works through the device flow (else `<tenant>.ghe.com` leaves the supported platforms).
- 2026-11-29, following [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) (accepted): "requester" and "instance owner" in this record mean the owner. The consequence that every new route answers `409 CAPABILITY_UNAVAILABLE` until its proof passes no longer holds: unfinished work stays unmerged, and `CAPABILITY_UNAVAILABLE` means only that a real precondition fails (rules 5 and 6).
