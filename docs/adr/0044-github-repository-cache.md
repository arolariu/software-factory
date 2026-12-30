---
status: proposed
date: 2026-12-26
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Fetch GitHub history once per connection

## Context

Per-blob REST downloads made indexing latency proportional to file count.
New factory-managed workspaces also downloaded the same default branch.
Caching only eligible excerpts cannot seed a private Git clone.

## Decision

1. The connector prepares a private, disposable bare repository under the
   factory data directory on GitHub.com connect and reconnect. Fetch the
   default branch with history and the information branch when present.
   Do not mirror unrelated refs, merge, run hooks or persist credentials.
   Preparation runs independently of connection success, issue sync and
   ordinary drafting. Classic Git keeps its existing source.
2. Local objects are not authority. Bind access to the owner, connection,
   principal, generation, host and immutable repository identity. Recheck
   authorization before transfers. Retire the copy on disconnect or known
   revocation. A locally present branch does not confer adoption.
3. Read pinned objects in batches. Apply the existing evidence policy.
   Only an explicit command under [0043](0043-repository-information-branch.md)
   may publish. Use Git pack transfer for creation and changes too large for
   the existing conditional GraphQL update. Create only an independent root
   or a direct child of the exact reviewed tip. Require the corresponding
   absent or exact remote ref. Never overwrite a different history.
4. Seed a [factory-managed workspace](0030-factory-managed-local-sdk-orchestrator.md)
   with an independent single-branch clone. No permanent alternates, shared
   writable files or run refs in the cache. The run keeps its GitHub origin.

## Considered options

An archive repeats the download on every revision and lacks history. A full
mirror retains unrelated refs. A shared checkout lets one run affect another.

## Consequences

The local copy contains history outside the indexing allowlist. Protect it
as source code, not sanitized evidence. Storage pressure can evict it.
Git-created commits are unsigned and a protected branch can reject them.
The source can be ready while an advertised information ref failed to fetch.
Do not serve the previous tree, infer deletion or fall back to per-blob requests.
GitHub does not lock the source and destination together; a later source
change makes the index stale. See [operations](../operations.md#index-a-repository).
