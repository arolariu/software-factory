---
status: proposed
date: 2026-12-26
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Keep a local GitHub copy current and refresh it before planning

The factory shares Git history, not working directories. It refreshes its
own copy in the background and checks again before each new issue run.
The planning source records what was verified, not a promise that the
branch will stay current.

## Context

Per-blob REST downloads made indexing latency proportional to file count.
New factory-managed workspaces also downloaded the same default branch.
Caching only eligible excerpts cannot seed a private Git clone.
Fetching only on connection leaves existing copies behind as PRs merge.

## Decision

1. The connector prepares a private, disposable bare repository under the
   factory data directory on GitHub.com connect and reconnect. Fetch the
   default branch with history and the information branch when present.
   Do not mirror unrelated refs, merge, run hooks or persist credentials.
   Preparation runs independently of connection success, issue sync and
   ordinary drafting. Classic Git keeps its existing source.
2. Local objects are not authority. Bind access to the owner, connection,
   principal, generation, host and immutable repository identity. Recheck
   authorization before transfers and verify the repository identity again
   before certifying a fetched source. Retire the copy on disconnect or
   known revocation. A locally present branch does not confer adoption.
3. Read pinned objects in batches. Apply the existing evidence policy.
   Only an explicit command under [0043](0043-repository-information-branch.md)
   may publish. Use Git pack transfer for creation and changes too large for
   the existing conditional GraphQL update. Create only an independent root
   or a direct child of the exact reviewed tip. Require the corresponding
   absent or exact remote ref. Never overwrite a different history.
4. Seed a [factory-managed workspace](0030-factory-managed-local-sdk-orchestrator.md)
   with an independent single-branch clone. No permanent alternates, shared
   writable files or run refs in the cache. The run keeps its GitHub origin.
5. The factory MUST refresh eligible GitHub.com connections at startup and
   every 15 minutes, without overlapping sweeps or queuing missed ticks.
   Before initial planning it MUST start or share a refresh that begins
   after the run reaches that step. It MUST NOT pull an owner's checkout,
   rebase existing run branches or change Classic Git upstreams.
6. Keep the last verified commit reachable separately from fetched refs.
   Publish authenticated metadata only after checking the ref, object and
   binding. After a transient network or provider failure the factory MAY
   use a verified prior copy of any age, marked stale. It MUST revalidate
   the binding and objects. A copy MUST NOT replace a live access, ownership,
   default branch, issue or remote run-branch check.
7. A new factory-managed checkout MUST check the real origin and record
   the commit checked out. Prefer a successful direct fetch or clone even
   if the cache failed. A [GitHub-managed assignment](0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md)
   MUST use the admitted branch, not a local SHA. Record the PR base tip
   separately when available. Neither observation proves the agent's start.

## Considered options

An archive repeats the download on every revision and lacks history. A full
mirror retains unrelated refs. A shared checkout lets one run affect another.
Using the local copy alone saves a request but misses changes between
refresh and checkout. Requiring it to work would block a direct clone.

## Consequences

The local copy contains history outside the indexing allowlist. Protect it
as source code, not sanitized evidence. Storage pressure can evict it.
Git-created commits are unsigned and a protected branch can reject them.
GitHub does not lock the source and destination together; a later source
change makes the index stale. See [operations](../operations.md#index-a-repository).
Periodic reads cost bandwidth, and a stale planning source can mean more
conflicts. The owner can inspect [refresh status](../operations.md#local-github-copy)
and the [run's evidence](../architecture/run-engine.md#planning-source).
