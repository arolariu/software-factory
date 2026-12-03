# S3 · Poll, event log, live update

**Question it answers:** how does a change on a platform reach an open portal tab, written to the factory first, and how does a tab catch up after a dropped connection or a restart?

```mermaid
sequenceDiagram
  autonumber
  participant S as Poll scheduler
  participant C as GitHub connector
  participant G as GitHub
  participant D as factory.sqlite
  participant H as Event hub
  participant A as Factory API
  participant T as Portal tab

  Note over S: A connection is due, no poll is in flight, and its rate budget has room
  S->>C: Poll work items with the stored ETag and watermark
  C->>G: First page, most recently updated first, If-None-Match
  alt 304 Not Modified
    G-->>C: 304, no primary quota spent
    C-->>S: Unchanged, access confirmed
    S->>D: One transaction: cursor checked, access verified, connection.synced
  else 200 with changes
    G-->>C: Items and a new ETag
    C->>G: Next pages, until the watermark
    G-->>C: Older items
    C-->>S: Changed items, new ETag and watermark
    S->>D: One transaction: merge the rows, cursor, access, connection.synced and work_items.changed
  end
  Note over D: Committed before anyone is told. Notice ids grow in commit order.
  S->>H: Poke, after the commit
  H->>A: Wake every open stream
  A->>D: Notices above each stream's cursor
  D-->>A: Notice 1044
  A--)T: event notice, id 4f9k2m7q:1044:17
  T->>T: Drop it if seen, else mark the work items stale
  T->>A: GET the work items again
  A->>D: Read the snapshot
  A-->>T: Rows to render
  Note over A,T: Run events take the same path: the run engine appends them in its own transaction, and the hub wakes the streams after the commit.
  alt Reconnect after a drop
    Note over T: The connection drops, and EventSource waits retry, 3 s
    T->>A: GET /api/events?run=r43 with Last-Event-ID 4f9k2m7q:1044:17
    A->>D: Notices above 1044, run events above seq 17
    A--)T: Each missed frame with its id, then ready, resumed
  else Cursor too old, unknown or from before a restart
    T->>A: GET /api/events with an older Last-Event-ID
    A--)T: reset, STREAM_RESET, with a fresh cursor
    T->>A: Read again everything the page shows
  end
  Note over A,T: A keep-alive comment every 15 s keeps idle proxies open.
```

## Legend

| Look | Meaning |
|---|---|
| Solid arrow | A call, a read or a write |
| Dashed arrow | A reply |
| Dashed arrow with an open head | A server-sent event on the tab's stream |
| `alt` boxes | Branches: a poll that finds nothing or a change; a resume or a reset |

## Notes

- Everything drawn is planned ([ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md), proposed): `main` has no event log, hub or stream, and its portal re-reads with GETs.
- An event id is `<epoch>:<notice id>[:<run seq>]`. The epoch is new at every factory start, so after a restart or a restored backup a reconnect gets `reset` instead of resuming into another history. A replay of more than 1,000 notices or 2,000 run events also gets `reset`.
- Delivery is at least once: the tab keeps the newest notice id and run `seq` it applied and drops anything at or below them. It re-reads what a frame names; only the Activity tab appends a run event as it is.
- Azure DevOps has no ETag here: the poller asks for changes since the watermark (spike EV2). A1, that a 304 never answers a token that lost access, is spike EV1.
- Not drawn: the rate budget holding a poll until `Retry-After` passes; the run part of a stream closing with `ACCESS_UNVERIFIED`; the fallback to 15-second reads when no `ready` arrives within 10 s. The [events and live updates design](../../superpowers/specs/2026-11-29-events-and-live-updates-design.md) has them.
- Notice kinds, frame names and codes are proposed; `STREAM_RESET` is an event, never an HTTP error.

## Sources

[ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md) · [Events and live updates design](../../superpowers/specs/2026-11-29-events-and-live-updates-design.md) · [Runtime contract, normalized run events](../../superpowers/specs/2026-11-29-runtime-contract-design.md#normalized-run-events) · [Connectors and Azure DevOps design](../../superpowers/specs/2026-11-29-connectors-and-azure-devops-design.md) · [S2 · Connect a repository and sync](s2-connect-a-repository-and-sync.md) · [C3a · Factory server components](c3a-factory-server-components.md)
