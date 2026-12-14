---
status: proposed
date: 2026-11-28
supersedes: []
superseded_by: []
amends: []
amended_by: ["0006", "0008", "0010", "0015", "0017", "0018", "0020", "0022"]
---

# The portal uses one origin and the server owns coordination

The portal asks the server what work is available and submits owner decisions.
The server owns state, platform access and recovery. The original point numbers
below are stable so later amendments can refer to them.

## Context

Browser tabs close and provider calls can outlive a request. Work must remain
observable without handing credentials to the browser or duplicating a write.

## Decision

1. **One origin.** The server MUST serve the SPA and JSON routes together. Native
   and runner boundaries are separate ([ADR 0008](0008-runners-reach-the-factory-over-one-iroh-link.md),
   [ADR 0028](0028-factory-gateway-uses-stdio-pipes-and-publishes-worker-metadata.md)).
2. **Server-owned state.** The server MUST compute eligibility, available actions,
   run state, pending decisions and freshness.
3. **Identity.** The factory MUST use the authorized account and purpose, not ambient
   credentials. [ADR 0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md)
   proposes consolidating the separate grants.
4. **Execution.** Replaced by [ADR 0010](0010-agent-work-runs-on-three-runtimes-behind-one-contract.md).
   GitHub is not the only execution host.
5. **Platforms.** Also replaced by 0010. [ADR 0015](0015-one-connector-per-platform-and-azure-devops-writes.md)
   proposes the common connector port and Azure DevOps writes.
6. **Observe.** The server SHOULD poll providers; a local or desktop deployment
   MUST NOT require a publicly reachable webhook receiver.
7. **Notify after commit.** A live update MUST NOT publish an uncommitted change.
   [ADR 0020](0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md)
   proposes broader delivery than the current per-run activity stream.
8. **Effects.** The engine MUST reserve a write, perform it outside the database
   transaction and confirm it from evidence. Unknown outcomes require reconciliation
   ([ADR 0018](0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md)).
9. **Deploy together.** The server and portal MUST share a build. `npm start` is for
   local development; [deployment modes](../architecture/README.md#deployment) share the same API.

## Considered options

Provider calls in the browser would move authorization and recovery into each tab.
Separate workers and a message broker add infrastructure to a single-owner installation.

## Consequences

The server must be running for orchestration to progress. GitHub-hosted work may
continue while it is offline. A subsequent read must distinguish stale or unavailable
state from a successful empty result.

See [C3a](../architecture/diagrams/c3a-factory-server-components.md) and the
[data model](../architecture/data-model.md).
