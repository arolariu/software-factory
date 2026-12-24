# E1 · Core application tables

How do an owner's connections relate to repository snapshots, artifacts and runs?

```mermaid
erDiagram
  users ||--o{ identities : has
  users ||--o{ repo_connections : owns
  repositories ||--o{ repo_connections : identifies
  users ||--o{ connector_profiles : configures
  users ||--o{ identity_linked_flows : starts
  delegated_grants |o--o{ identity_linked_flows : confirms
  delegated_grants ||--o| identity_grant_bindings : pins
  repo_connections ||--o{ repo_connector_bindings : authorizes
  users ||--o{ local_git_selections : registers
  repo_connections ||--o| local_git_bindings : locates
  users ||--o{ local_git_operations : requests
  connector_profiles ||--o{ repo_connector_bindings : versions
  identity_grant_bindings ||--o{ repo_connector_bindings : supplies
  repo_connections ||--o{ repository_sources : refreshes
  repository_sources ||--o{ repository_rows : contains
  repo_connections ||--o| artifact_branches : tracks
  artifact_branches ||--o{ artifact_ownership_holds : has
  repo_connections ||--o{ attachment_batches : scopes
  repo_connections ||--o{ issue_brainstorms : scopes
  issue_brainstorms ||--o{ issue_brainstorm_peers : seats
  issue_brainstorms ||--o{ issue_brainstorm_missing_context : lacks
  issue_brainstorms ||--o{ issue_brainstorm_posts : orders
  issue_brainstorms ||--o{ issue_brainstorm_rounds : checkpoints
  issue_brainstorm_rounds ||--o{ issue_brainstorm_steps : tracks
  issue_brainstorm_posts |o--o{ issue_brainstorm_steps : substantiates
  issue_brainstorms ||--o{ issue_brainstorm_versions : proposes
  issue_brainstorm_versions ||--o{ issue_brainstorm_votes : legacy
  issue_brainstorms ||--o{ issue_brainstorm_requests : deduplicates
  issue_brainstorms ||--o| issue_brainstorm_publications : reserves
  repo_connections ||--o{ runs : scopes
  runs ||--o{ run_plan_revisions : proposes
  runs ||--o{ run_local_history : preserves
  runs ||--o{ run_pieces : schedules
  run_pieces ||--o{ run_piece_checks : requires
  run_pieces ||--o{ run_piece_dependencies : awaits
  run_pieces ||--o{ run_piece_closed_pulls : abandoned
  runs ||--o{ run_sessions : records
  runs ||--o{ run_effects : reserves
  runs ||--o{ run_requests : deduplicates
  runs ||--o{ run_activity_events : orders
  runs ||--o| run_workspaces : uses
  run_sessions ||--o| run_local_turns : executes
  run_local_turns ||--o{ run_local_turn_statuses : passes
  run_local_turns ||--o{ run_local_turn_assets : loads
  plugins |o--o{ mcp_servers : owns
  mcp_servers ||--o{ mcp_server_versions : versions
  mcp_server_versions ||--o{ mcp_tool_listings : describes
  mcp_servers ||--o{ mcp_server_secrets : references
```

This is a subset of `factory.sqlite`. The vault
is a separate database referenced by opaque IDs, not cross-database foreign keys.
With credential cleanup pending, Identity requires the original key and an
existing, initialized vault with a verified marker. [Desktop startup](d1-deployment.md)
checks for pending references before creating a missing key for an existing
database. Identity acknowledges each reference after the vault
deletion, never against a newly created database.
Hosted connector bindings retain profile and connection generations; replacing a
profile or grant does not transfer historical work to its replacement.
The [brainstorm scope](../data-model.md#work-item-brainstorming) is a logical
binding to the original connection generation, not a cascading foreign key.
An idea verdict is a submitted review step linked to its post. Earlier
version-bound ballots stay in `issue_brainstorm_votes`; no upgrade turns them
into review steps.
Linked intents pin the original session and profile generation without a cascading
session foreign key; their device codes and checkpointed tokens remain in the vault.
The [database guide](../database.md) lists every table and explains the constraints. The
[data model](../data-model.md) covers branch namespaces and backup requirements.
