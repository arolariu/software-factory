# E1 · Core application tables

How do an owner's connections relate to repository snapshots, artifacts and runs?

```mermaid
erDiagram
  users ||--o{ identities : has
  users ||--o{ repo_connections : owns
  repositories ||--o{ repo_connections : identifies
  repo_connections ||--o{ repository_sources : refreshes
  repository_sources ||--o{ repository_rows : contains
  repo_connections ||--o| artifact_branches : tracks
  repo_connections ||--o{ attachment_batches : scopes
  repo_connections ||--o{ runs : scopes
  runs ||--o{ run_plan_revisions : proposes
  runs ||--o{ run_pieces : schedules
  runs ||--o{ run_sessions : records
  runs ||--o{ run_effects : reserves
  runs ||--o{ run_requests : deduplicates
  runs ||--o{ run_activity_events : orders
  runs ||--o| run_workspaces : uses
  run_sessions ||--o| run_local_turns : executes
```

This is a subset of `factory.sqlite`, not a migration specification. The vault
is a separate database referenced by opaque IDs, not cross-database foreign keys.
The [data model](../data-model.md) lists the other tables, branch namespaces and
backup requirements. [Registered migrations](../../../src/server/persistence/migrations.ts)
define constraints; [ADR 0021](../../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md)
proposes a different migration ledger.
