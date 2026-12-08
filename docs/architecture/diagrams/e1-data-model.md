# E1 · Data model

**Question it answers:** which core tables hold the factory's state, which module owns each, and how do they relate?

```mermaid
erDiagram
  USERS ||--o{ IDENTITIES : "has"
  IDENTITIES ||--o{ DELEGATED_GRANTS : "holds"
  IDENTITIES ||--o{ REPO_CONNECTIONS : "connects as"
  REPOSITORIES ||--o{ REPO_CONNECTIONS : "is connected by"
  DELEGATED_GRANTS |o..o{ REPO_CONNECTIONS : "serves as the owner grant"
  RUNNERS |o--o{ DELEGATED_GRANTS : "keeps its BYOC grant in"
  AZURE_DEVOPS_GRANTS |o--o{ REPO_CONNECTIONS : "authorizes"
  REPO_CONNECTIONS ||--o{ REPOSITORY_SOURCES : "syncs into"
  REPO_CONNECTIONS ||--o{ POLL_CURSORS : "is polled through"
  REPO_CONNECTIONS ||..o{ CHANGE_NOTICES : "is named in"
  REPO_CONNECTIONS ||--o{ RUNS : "runs work items of"
  REPO_CONNECTIONS ||--o{ DRAFTS : "drafts work items for"
  RUNNERS |o--o{ RUNS : "hosts"
  RUNS ||--o{ RUN_REQUESTS : "receives"
  RUNS ||--o{ RUN_ADDITIONAL_PASSES : "retains"
  RUNS ||--o{ RUN_MESSAGES : "holds"
  RUNS ||--o{ RUN_EVENTS : "appends"
  RUNS ||--o{ RUN_EFFECTS : "reserves"
  RUNS ||--o{ RUN_PIECES : "splits into"
  RUNS ||--o{ RUN_SESSIONS : "starts"
  RUNS ||--o{ RUN_COST_CHECKPOINTS : "retains"
  RUNS |o--o{ NEEDS_YOU_ITEMS : "raises"
  RUN_PIECES |o--o{ RUN_SESSIONS : "is worked by"
  RUN_SESSIONS ||--o{ RUN_COST_CHECKPOINTS : "measures"
  RUN_SESSIONS |o--o{ RUN_EVENTS : "reports"
  RUN_SESSIONS ||--o{ RUNNER_LEASES : "is leased as"
  RUNNERS ||--o{ RUNNER_LEASES : "holds"
  DRAFTS ||--|{ DRAFT_VERSIONS : "is saved as"
  DRAFTS ||--o{ DRAFT_MESSAGES : "converses in"
  DRAFTS |o--o{ RUN_EFFECTS : "publishes through"
  SKILLS ||--|{ SKILL_VERSIONS : "is versioned as"
  PLUGINS ||--|{ PLUGIN_VERSIONS : "is versioned as"
  MCP_SERVERS ||--|{ MCP_SERVER_VERSIONS : "is versioned as"
  PLUGIN_VERSIONS |o--o{ MCP_SERVER_VERSIONS : "brings"
  SKILL_VERSIONS }o--o{ CUSTOMIZATION_BLOBS : "stores files in"
  PLUGIN_VERSIONS }o--o{ CUSTOMIZATION_BLOBS : "stores files in"
  RUNS ||--o{ RUN_LOADOUT_ITEMS : "pins"
  RUN_LOADOUT_ITEMS }o..o| SKILL_VERSIONS : "pins by id and hash"
  RUN_LOADOUT_ITEMS }o..o| PLUGIN_VERSIONS : "pins by id and hash"
  RUN_LOADOUT_ITEMS }o..o| MCP_SERVER_VERSIONS : "allows tools of"

  USERS {
    text id PK
  }
  IDENTITIES {
    text id PK
    text user_id FK
    text provider UK
    text issuer UK
    text subject UK
  }
  DELEGATED_GRANTS {
    text id PK
    text identity_id FK
    text runner_id FK
    text kind "owner or runner"
    text credential_ref "vault reference"
  }
  AZURE_DEVOPS_GRANTS {
    text id PK
    text organization UK
    text credential_ref "vault reference"
  }
  REPOSITORIES {
    text id PK
    text provider_repo_id UK
  }
  REPO_CONNECTIONS {
    text id PK
    text repo_id FK
    text identity_id FK
    text azure_devops_grant_id FK
    integer generation
  }
  REPOSITORY_SOURCES {
    text connection_id PK, FK
    text source PK
  }
  POLL_CURSORS {
    text connection_id PK, FK
    text resource PK
  }
  CHANGE_NOTICES {
    integer id PK "global and increasing"
    text kind
  }
  RUNS {
    text id PK
    text connection_id FK
    text work_item_key UK "one non-terminal run"
    text runner_id FK
    text runtime
    text state
  }
  RUN_REQUESTS {
    text run_id PK, FK
    text request_id PK
  }
  RUN_ADDITIONAL_PASSES {
    text run_id PK, FK
    integer number PK
    text request_id "unique with run_id"
    text state "one requested or running per run"
    text session_id "optional session reference"
  }
  RUN_MESSAGES {
    text id PK
    text run_id FK
  }
  RUN_EVENTS {
    text id PK
    text run_id FK, UK
    integer seq UK
    text session_id FK
  }
  RUN_EFFECTS {
    text id PK
    text run_id FK, UK
    text draft_id FK, UK
    text kind UK
    text subject UK
  }
  RUN_PIECES {
    text run_id PK, FK
    text piece_id PK
  }
  RUN_SESSIONS {
    text id PK
    text run_id FK
    text piece_id FK
    text role
  }
  RUN_COST_CHECKPOINTS {
    text run_id PK, FK
    text stage PK
    text run_session_id PK, FK
    text source PK
    text source_id PK
    integer observation_marker
  }
  NEEDS_YOU_ITEMS {
    text id PK
    text run_id FK "null when factory-scoped"
    text kind
  }
  RUNNERS {
    text id PK
    text public_key UK
  }
  RUNNER_LEASES {
    text id PK
    text run_session_id FK
    text runner_id FK
    integer epoch
  }
  DRAFTS {
    text id PK
    text connection_id FK
    text publish_effect_id FK
  }
  DRAFT_VERSIONS {
    text draft_id PK, FK
    integer version PK
  }
  DRAFT_MESSAGES {
    text draft_id PK, FK
    integer seq PK
  }
  SKILLS {
    text id PK
    text name UK
  }
  SKILL_VERSIONS {
    text skill_id PK, FK
    integer version PK
  }
  PLUGINS {
    text id PK
    text name UK
  }
  PLUGIN_VERSIONS {
    text id PK
    text plugin_id FK, UK
    text tree_hash UK
  }
  MCP_SERVERS {
    text id PK
    text name UK
    text owner_plugin_id FK
  }
  MCP_SERVER_VERSIONS {
    text server_id PK, FK
    integer version PK
    text plugin_version_id FK
  }
  CUSTOMIZATION_BLOBS {
    text hash PK "SHA-256 of the bytes"
  }
  RUN_LOADOUT_ITEMS {
    text run_id FK
    text role
    text version_id "pinned without FK"
  }
```

## Legend

| Look | Meaning |
|---|---|
| Solid line | A foreign key the database enforces, or will once the table is built |
| Dotted line | A reference without a foreign key: ids inside JSON, or pins that outlive their source |
| `PK`, `FK`, `UK` | Primary key, foreign key, part of a unique key (several `UK` columns form one key) |

## Notes

- **Core tables, key columns only.** The [data model reference](../data-model.md) lists every table with its columns, source, status and retention, and the indexes behind each `UK`.
- **Owner modules** (ADR 0021 rule 12): `identity` USERS, IDENTITIES, DELEGATED_GRANTS, AZURE_DEVOPS_GRANTS · `connectors` REPOSITORIES, REPO_CONNECTIONS, REPOSITORY_SOURCES · `events` POLL_CURSORS, CHANGE_NOTICES · `runs` RUNS, RUN_REQUESTS, RUN_MESSAGES, RUN_EVENTS, RUN_EFFECTS, RUN_PIECES, RUN_SESSIONS, RUN_COST_CHECKPOINTS, NEEDS_YOU_ITEMS · `byoc` RUNNERS, RUNNER_LEASES · `drafts` DRAFTS, DRAFT_VERSIONS, DRAFT_MESSAGES · `customizations` SKILLS, SKILL_VERSIONS, PLUGINS, PLUGIN_VERSIONS, MCP_SERVERS, MCP_SERVER_VERSIONS, CUSTOMIZATION_BLOBS, RUN_LOADOUT_ITEMS. A solid line between two modules is a foreign key for integrity; it never cascades, and writes go through the owner's port.
- **Status:** built on `main`: USERS, IDENTITIES, DELEGATED_GRANTS, REPOSITORIES, REPO_CONNECTIONS, REPOSITORY_SOURCES. In PR #22, re-cut by ADR 0018: RUNS, RUN_REQUESTS, RUN_EFFECTS, RUN_PIECES, RUN_SESSIONS. RUN_COST_CHECKPOINTS is in PR #70. In PR #23: SKILLS, SKILL_VERSIONS, MCP_SERVERS, MCP_SERVER_VERSIONS. Everything else is proposed.
- **Not drawn:** the vault (`credentials.sqlite`, another file, so `credential_ref` is no foreign key); `management_*`; the `tasks` history; the runtime tables (`github_managed_runs`, `github_managed_passes`, `task_workspaces`, `factory_managed_runs`); plan revisions, review rounds and piece dependencies; default loadouts; plugin files, parts and decisions; `run_loadouts` and `run_loadout_files`; `repository_rows` and `repository_sync`; `credential_issuances`; `schema_migrations`. Every owner-scoped table also carries `user_id` to USERS.
- **Many-to-many lines** stand for join tables: `skill_files` and `plugin_files` between versions and blobs. RUN_LOADOUT_ITEMS hangs off `run_loadouts`, keyed by run and role. Azure DevOps connections name their organization grant; `connection_access` keeps only access checks.
- **Proposed shapes:** DELEGATED_GRANTS' `kind` and `runner_id` come from the identity and tokens spec (ADR 0022's owner grant serves every GitHub connection, so no foreign key links them); RUNNERS and RUNNER_LEASES from the BYOC runs and dispatch spec; RUN_EFFECTS' `draft_id`, which lets the one ledger hold a draft's `create_work_item`, from the run engine spec. Cardinalities of proposed tables are proposals.
- **One active run per work item** is a partial unique index over the connection's repository and `work_item_key`; one current connection per user and repository is another, on REPO_CONNECTIONS.

## Sources

[ADR 0021](../../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md) · [Data model reference](../data-model.md) · [ADR 0004](../../adr/0004-storage-embedded-sqlite-and-a-separate-vault.md) · [ADR 0014](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md) · [ADR 0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md) · [ADR 0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) · [ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) · [ADR 0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md) · [ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md) · [ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) · [Runtime contract spec](../../superpowers/specs/2026-11-29-runtime-contract-design.md) · [Plugins and loadouts spec](../../superpowers/specs/2026-11-29-plugins-and-loadouts-design.md) · [Glossary](../../../GLOSSARY.md)
