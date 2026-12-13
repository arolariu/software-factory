# Cross-Device Work-Item and Run Metadata Sync on the Artifact Branch

**Date:** 2026-12-10  
**Status:** Approved (2026-12-10)  
**Relates to:** `docs/superpowers/specs/2026-12-09-artifact-branch-storage-design.md`, ADRs 0004, 0005, 0011, 0015, 0018, 0020, 0021, 0022, 0023

---

## 1. Intent and the Why

Today, Software Factory persists all operational state for created work items and runs strictly inside the local `factory.sqlite` database:

- `createIssue` (`src/server/identity/portal.ts`) publishes a GitHub issue without recording durable cross-instance provenance, so another device or a fresh install cannot tell which work items were created through Software Factory.
- All run records (`runs`, `run_plan_revisions`, `run_pieces`, `run_sessions`, `run_review_rounds`, `run_conflict_stages`, `run_conflict_attempts`, `run_cost_checkpoints`, `run_effects`, `run_activity`) exist only in local `factory.sqlite`.

If the owner reinstalls Software Factory or runs it on multiple devices (for example, a desktop workstation and a laptop), connecting the same repository starts with an empty run history: Issues show *"No run"*, Pull Requests show *"No Software Factory run is associated with this pull request"*, Runs / Overview / Insights lose historical runs and usage metrics, and in-flight runs started elsewhere become invisible and risk duplicate launches.

This design extends the existing owner-scoped orphan artifact branch (`software-factory-artifacts-<owner-alias>`) and its `manifest.json` contract (`2026-12-09-artifact-branch-storage-design.md`) to store durable, non-secret metadata for **created work items** and **runs** so every Software Factory instance owned by the user automatically reconstructs the same view of work items, assigned runs, run status, and full run details—without introducing an external sync service or cloud database (ADR 0004).

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- Extend `software-factory-artifacts-<owner-alias>` and `manifest.json` (bumping cleanly from schema v1 to v2 with full v1 backwards compatibility) with two new metadata namespaces: `work-items/` and `runs/`.
- Record durable provenance for every work item created through Software Factory so all instances identify Software Factory-created work items and their linked runs.
- Persist full structured run snapshots—including configuration/models, run state, pull request ref, plan revisions, pieces, sessions, cost checkpoints (so Insights works across devices), review rounds, conflict attempts, bounded activity milestones, non-secret effect ledger receipts, and owner instructions/feedback (`customInstructions`, `pendingFeedback`, `retryGuidance`, conflict guidance).
- Support **Mirror + explicit Take over** across multiple installed devices:
  - Every device automatically mirrors work items, finished runs, and live status/details of active runs from the branch into its local `factory.sqlite`.
  - Only the single owning device advances an active run's state machine.
  - Any other device (or a freshly reinstalled instance) displays active runs owned elsewhere as read-only (*"Active on `<device>`"*) and offers an explicit **Take over** action that bumps `ownershipEpoch` on the branch, reconciles against live GitHub state, and resumes execution locally while causing the prior device to step down cleanly.
- Evolve the artifact branch's single-writer drift guard so valid metadata/attachment commits from the owner's other devices fast-forward automatically, while preserving strict ADR 0023 drift halts for `jobs/`, `workers/`, `manifest.json` tampering, and unknown paths.
- Keep local `factory.sqlite` as the immediate write-first authority (ADR 0005) and keep GitHub write volume well below secondary mutation rate limits (~80 writes/min) via coalesced per-connection milestone commits.

### Non-Goals
- **Active-active concurrent execution of the same run on two devices.** Only one device drives an active run at a time; switching devices mid-run uses explicit **Take over**.
- **Syncing secrets, vault credentials, OAuth grants, local settings, or raw session transcripts.** Credentials remain local to each installation's vault (`credentials.sqlite`, ADR 0004 / ADR 0022).
- **Real-time sub-second streaming over Git.** Cross-device updates flow through the existing repository Sync cadence, manual Sync, and run milestone commits (ADR 0020).
- **Resuming local-only `factory_managed` Copilot SDK processes or local disk workspaces remotely.** Mirrored `factory_managed` runs display full history/status across devices; taking one over reconciles against GitHub state or prompts the owner rather than transferring local filesystem workspaces.
- **Azure DevOps adapter implementation in Phase 1.** The metadata schemas and `ArtifactStore` port remain platform-neutral; the Azure DevOps Git push adapter ships when Phase 2 of the artifact branch lands (ADR 0015).

### Anti-Goals (Failure Conditions Even If Code Works)
- **Committing secrets, tokens, vault references, local DB IDs (`user_id`, `identity_id`, `connection_id`, `copilot_account_id`), or raw transcripts to the branch.** The branch is readable by repository collaborators (and the public on public repositories).
- **Split-brain run execution when online.** Two online devices concurrently posting `@copilot` mentions, assigning Copilot, or merging PRs for the same run. (Prevented via a pre-write conditional ETag ref check before external mutations in `engine.runNext()` and `mergeRun()`; a live-device heartbeat warning covers the rare fully-offline window.)
- **Blindly executing untrusted instructions or `jobs/`/`workers/` changes from Git.** Under ADR 0023, any collaborator with repo push access could push to `software-factory-artifacts-<owner-alias>`; incoming branch metadata is untrusted data, `jobs/` and `workers/` remain strictly drift-gated, and taking over a run displays its pending instructions/feedback plus live commit-signature provenance for explicit owner confirmation before executing.
- **Breaking existing v1 artifact branches or commit-pinned attachment URLs.** No force-pushes, squashes, or history rewrites; existing v1 branches adopt seamlessly and upgrade in place.
- **Blocking work-item creation, screenshot uploads, or local run progress when the artifact branch is unavailable or drifted.** Local SQLite remains authoritative; metadata publication stays in an overwrite-idempotent outbox separate from `artifact_effects` and retries asynchronously when the branch becomes ready.

---

## 3. Constraints and ADR Alignment

- **ADR 0004 (Storage):** Preserved. No external sync server or cloud DB; `factory.sqlite` remains the local store and `software-factory-artifacts-<owner-alias>` is the durable repository-scoped sync medium.
- **ADR 0005 (Persist first, then notify / publish):** Preserved. Local SQLite commits first; branch publication runs asynchronously from a durable outbox (except explicit **Take over** / remote-stop, which confirms the CAS epoch bump before changing local ownership).
- **ADR 0011 (One owner, owner-initiated external writes, no feature flags):** Preserved. Ongoing metadata publication is bound to explicit owner actions (creating a work item, starting/approving/acting on a run, clicking Take over). On upgrade, pre-existing local runs (previously started by the owner) are automatically backfilled in bounded batches to ready artifact branches so existing history and Insights become immediately portable; background branch polling remains strictly read-only (never creating branches unprompted); no feature flags are introduced.
- **ADR 0015 (Connector boundary):** Preserved. Multi-file Git commits and tree-diff reads live behind the `ArtifactStore` port in `src/server/repositories/` (future `src/server/connectors/`).
- **ADR 0018 (Run state machine & effect ledger):** Preserved, with explicit scoping:
  - Mirrored runs are never advanced by `engine.runNext()`.
  - Take over is an explicit idempotent owner operation (`run_requests` with `kind = 'takeover'`) backed by a synchronous confirmed CAS commit before mutating local ownership.
  - Confirmed non-secret `run_effects` subjects travel in the run snapshot so a taking-over device never re-issues already-confirmed external writes (and marks any `in_flight`/`uncertain` effects from the previous device as `uncertain` for read-only GitHub reconciliation).
  - Background metadata snapshot writes use an overwrite-idempotent `artifact_metadata_outbox` (reconciled deterministically via remote blob SHA / `snapshotVersion` on retry) rather than `artifact_effects`, so a transient background metadata timeout never blocks screenshot uploads or `acknowledgeDrift`.
- **ADR 0020 (Polling & rate limits):** Preserved. Passive branch polling and pre-write ownership checks use conditional `If-None-Match` ETag on `GET /git/ref/heads/<branch>` (zero primary GitHub quota when `304 Not Modified`), tree reads diff blob SHAs so unchanged files are never re-fetched, and publication coalesces dirty records per connection into single multi-file GraphQL `createCommitOnBranch` mutations.
- **ADR 0021 (Module-owned tables & timestamped migrations):** Preserved. Each module owns its new tables/columns via forward-only timestamped SQL migrations (`YYYYMMDDHHMMSS-<module>-<slug>.sql`).
- **ADR 0022 (Tokens & vault):** Preserved. All branch reads/writes use the repository connection's existing short-lived owner token; zero token material enters snapshots.
- **ADR 0023 (Untrusted inputs & trust boundaries):** Preserved. Every JSON file read from the branch is byte-capped, schema-validated via TypeBox, sanitized/neutralized, and treated as non-executable display data until explicit owner Take over. Metadata commits use GraphQL `createCommitOnBranch` so GitHub signs every factory commit (`verification.verified === true`) tied to the owner's GitHub account; Take over lazily verifies the latest commit touching `runs/<run-id>.json` and warns if unsigned or authored by a different account, while displaying any pending `customInstructions`/feedback for confirmation or clearing.

---

## 4. Approaches Considered

*(Embedding all work items and runs inside `manifest.json` or one monolithic `state.json` was dropped because it creates unbounded file growth and constant multi-device merge collisions. Separate branches per device or per run were dropped because they proliferate Git refs on `git clone` and deviate from extending the existing owner artifact branch.)*

| Approach | Summary | Trade-offs | Decision |
|---|---|---|---|
| **1. Per-Entity Snapshot Files (`work-items/` & `runs/`) + Manifest v2 + Safe-Namespace CAS Sync** | Extend `manifest.json` to v2 with `work-items/<key>.json` and `runs/<run-id>.json`. Coalesce milestone updates into multi-file Git Data API commits; fast-forward safe metadata namespaces across devices while keeping `jobs/`/`workers/` strictly drift-gated; hydrate changed blobs into `factory.sqlite` using Git tree SHA diffs. | **For:** Disjoint files eliminate collisions between devices working on different work items or runs; O(changed files) sync via one recursive tree call; directly extends `ArtifactStore`; hydrates straight into existing SQLite tables so all portal views work identically.<br>**Against:** Replaces one JSON blob (~10–40 KB, delta-compressed by Git) per run milestone; requires multi-file commit support and namespace-aware drift classification in `artifact-github.ts`. | **Selected** |
| **2. Per-Device Append-Only Event Log (`events/<device-id>/<seq>.json`)** | Each device appends immutable event files under its own prefix; every device replays all devices' event streams to rebuild local SQLite. | **For:** Zero file-level contention between devices; native event-sourced audit log.<br>**Against:** Expensive reinstall replay across hundreds/thousands of tiny files (requiring a separate compaction/snapshot layer); hard to inspect on GitHub; permanent event-reducer maintenance burden whenever run schemas evolve. | Rejected |
| **3. Per-Entity Snapshots + Central `index.json` Summary** | Same per-entity files as Approach 1 plus one shared `index.json` listing all work items and run summaries for 1-read list rendering. | **For:** Fastest initial list hydration on repositories with hundreds of historical runs.<br>**Against:** Re-introduces a single hot file modified on every write across all devices, requiring JSON three-way merging; unnecessary because `GET /git/trees/<sha>?recursive=1` already lists all paths and blob SHAs in one API call. | Rejected |

---

## 5. Architecture and Diagrams

### 5.1 Multi-Device Sync & Ownership Overview

```mermaid
flowchart TB
  subgraph DeviceA["Device A (Owns Active Run R1)"]
    UI_A["Portal UI"]
    Runs_A["Runs Engine & Store<br/>(sync_mode='owned')"]
    Outbox_A["Metadata Sync Outbox<br/>(coalesced milestones)"]
    Art_A["ArtifactStore<br/>(multi-file CAS + safe fast-forward)"]
    DB_A[("factory.sqlite A<br/>factory_instance (id=A)")]
  end

  subgraph GitHub["Connected Git Repository (Zone 9)"]
    Branch["Orphan Branch: software-factory-artifacts-&lt;owner-alias&gt;<br/>├── manifest.json (v2)<br/>├── attachments/&lt;uuid&gt;.&lt;ext&gt;<br/>├── work-items/schema.json and &lt;key&gt;.json<br/>├── runs/schema.json and &lt;run-id&gt;.json<br/>├── jobs/ (strict drift gate)<br/>└── workers/ (strict drift gate)"]
    IssuesPRs["GitHub Issues & Pull Requests"]
  end

  subgraph DeviceB["Device B / Fresh Reinstall (Mirrors R1)"]
    Art_B["ArtifactStore<br/>(ETag ref + tree SHA diff)"]
    Hydrate_B["Metadata Hydrator<br/>(work_item_metadata + runs)"]
    Runs_B["Runs Store<br/>(sync_mode='mirrored')"]
    UI_B["Portal UI<br/>(Read-only + 'Take over')"]
    DB_B[("factory.sqlite B<br/>factory_instance (id=B)")]
  end

  UI_A --> Runs_A
  Runs_A -->|"commit first (ADR 0005)"| DB_A
  Runs_A -->|"mark dirty"| Outbox_A
  Outbox_A -->|"batched multi-file commit"| Art_A
  Art_A -->|"GraphQL createCommitOnBranch CAS"| Branch
  Runs_A -->|"GitHub API"| IssuesPRs

  Branch -->|"conditional GET ref + recursive tree diff"| Art_B
  Art_B -->|"only changed blobs"| Hydrate_B
  Hydrate_B -->|"atomic FK-ordered upsert"| DB_B
  DB_B --> Runs_B
  Runs_B --> UI_B
  UI_B -.->|"Explicit 'Take over' (epoch+1 CAS)"| Art_B
```

### 5.2 Multi-Device Write, Safe Fast-Forward, and Drift Classification

```mermaid
sequenceDiagram
  participant Pub as Metadata Publisher (Device A)
  participant Art as ArtifactStore
  participant DB as factory.sqlite A
  participant GH as GitHub API

  Pub->>DB: Claim pending dirty items for connection (work-items + runs)
  Pub->>Art: putMetadataBatch(connectionId, files[])
  Art->>GH: GraphQL createCommitOnBranch(expectedHeadOid=lastFactoryCommitSha, additions=files[])
  alt 200 OK (no concurrent commit)
    Art->>DB: Advance last_factory_commit_sha + observed_head_sha + synced_artifact_blobs
    Pub->>DB: Mark queued items published
  else CAS mismatch (remote HEAD moved)
    Art->>GH: Inspect remote HEAD + compare commits since last_factory_commit_sha
    alt Only valid manifest v1->v2 / attachments / work-items / runs touched (safe tree + orphan ancestry)
      Art->>GH: Fetch changed remote blobs
      Art->>DB: Hydrate remote changes (step down any local run with higher remote ownershipEpoch!)
      Art->>Art: Drop superseded local run updates; rebuild remaining batch on new remote HEAD
      Art->>GH: Retry createCommitOnBranch CAS (bounded max 3 attempts)
    else Any change to jobs/, workers/, unknown paths, invalid schema, or non-orphan ancestry
      Art->>DB: Mark artifact_branches state='drifted' (halt all writes; alert owner)
      Pub->>DB: Keep outbox items queued until owner resolves drift
    end
  end
```

### 5.3 Explicit Run Takeover and Prior-Device Step-Down

```mermaid
sequenceDiagram
  actor Owner
  participant UI_B as Portal UI (Device B)
  participant Runs_B as Runs Service (Device B)
  participant Art_B as ArtifactStore (Device B)
  participant GH as GitHub Artifact Branch
  participant Dev_A as Device A (if still online)

  Owner->>UI_B: Click "Take over run" on mirrored active run R1
  UI_B->>Runs_B: GET /api/runs/:runId/takeover-preview
  Runs_B->>GH: GET /commits?path=runs/R1.json&per_page=1 (verify signed owner commit + heartbeat)
  UI_B->>Owner: Show confirmation (state, models, pending instructions/feedback, provenance & live-device check)
  Owner->>UI_B: Confirm Take over (with requestId)
  UI_B->>Runs_B: POST /api/runs/:runId/takeover { requestId, expectedEpoch, copilotAccountId, clearGuidance }
  Runs_B->>Art_B: Fetch latest runs/R1.json from remote HEAD
  alt Remote already terminal or epoch > expectedEpoch
    Runs_B-->>UI_B: 409 CONFLICT (hydrate latest state; refresh UI)
  else Remote active at expectedEpoch
    Runs_B->>Art_B: createCommitOnBranch CAS runs/R1.json with owner={Device B, epoch: expectedEpoch + 1}
    Art_B->>GH: GraphQL createCommitOnBranch(expectedHeadOid)
    GH-->>Art_B: Confirmed commitSha
    Runs_B->>Runs_B: Flip local runs row to sync_mode='owned', bind local copilotAccountId/connectionGeneration, mark prior unsettled effects 'uncertain', schedule immediate reconcile tick
    Runs_B-->>UI_B: 200 OK (run now owned locally)
  end
  Note over Dev_A,GH: Before Device A's next mutating tick (engine.runNext / mergeRun)
  Dev_A->>GH: Conditional GET /git/ref/heads/<branch> (If-None-Match: ETag)
  GH-->>Dev_A: 200 OK (HEAD moved) -> delta-hydrate runs/R1.json (epoch = expectedEpoch + 1, owner = Device B)
  Dev_A->>Dev_A: Immediately flip R1 to sync_mode='mirrored', abort pending write, stop polling R1, update UI
```

---

## 6. Detailed Design

### 6.1 Instance Identity (`factory_instance`)

Today, Software Factory has no persistent installation identifier. Add a `management`-owned singleton table `factory_instance` initialized automatically on database open/migration:

- `singleton INTEGER PRIMARY KEY CHECK (singleton = 1)`
- `instance_id TEXT NOT NULL` — randomly generated UUID v4 created once per `factory.sqlite`. Reinstalling the app creates a fresh `factory.sqlite` and therefore a fresh `instance_id`, cleanly distinguishing the new install from the lost one.
- `device_label TEXT NOT NULL` — sanitized human-readable name (1–64 chars, printable ASCII/UTF-8, neutralized; defaults to `os.hostname()` or `"Software Factory"` if unavailable). Editable by the owner in Management Settings so devices show meaningful names (e.g., *"Alex-Desktop"*, *"Work-Laptop"*).
- `created_at INTEGER NOT NULL`, `updated_at INTEGER NOT NULL`.

### 6.2 Branch Layout and `manifest.json` Schema v2

```text
software-factory-artifacts-<owner-alias>   (orphan branch, parents: [])
├── manifest.json                          # schemaVersion: 2 (v1 branches accepted & upgraded seamlessly)
├── attachments/                           # existing: immutable work-item screenshots
│   └── <effect-uuid>.<ext>
├── work-items/                            # NEW: created-in-Software-Factory provenance & run links
│   ├── schema.json                        # work-item metadata schema
│   └── <work-item-key>.json               # e.g., work-items/42.json
├── runs/                                  # NEW: full structured run snapshots
│   ├── schema.json                        # run metadata schema
│   └── <run-id>.json                      # e.g., runs/550e8400-e29b-41d4-a716-446655440000.json
├── jobs/                                  # reserved (strict ADR 0023 drift gate)
└── workers/                               # reserved (strict ADR 0023 drift gate)
```

Each metadata file's schema is `schema.json` in the same directory; schema
files are reserved artifacts, not metadata records. The authoritative TypeBox
contracts in `src/shared/branch-metadata.ts` produce deterministic JSON Schema
documents without changing metadata payloads
([issue #124 decision](../../plans/issue-124/adr.md), proposed).

**Root `manifest.json` (schema v2):**
```json
{
  "schemaVersion": 2,
  "kind": "software-factory-artifacts",
  "ownerAlias": "arolariu",
  "provider": "github",
  "repositoryId": "123456789",
  "namespaces": {
    "attachments": { "path": "attachments", "immutability": "append-only" },
    "workItems": { "path": "work-items", "immutability": "versioned-metadata" },
    "runs": { "path": "runs", "immutability": "versioned-metadata" },
    "jobs": { "path": "jobs", "immutability": "versioned-reviewed" },
    "workers": { "path": "workers", "immutability": "versioned-hash-pinned" }
  },
  "createdAt": "2026-12-09T00:00:00.000Z"
}
```

**v1 → v2 backwards compatibility and upgrade rules:**
- `parseArtifactManifest` accepts both `schemaVersion: 1` and `schemaVersion: 2`.
- Newly initialized branches are created directly at `schemaVersion: 2`.
- Existing v1 branches remain `ready` on read (never flagged `FOREIGN_BRANCH_CONTENT`). On the first metadata write (`work-items/` or `runs/`), the multi-file commit atomically includes the upgraded `manifest.json` (preserving the original `createdAt`, setting `schemaVersion: 2`, and adding `workItems` and `runs` namespaces) and updates `artifact_branches.manifest_version = 2`.
- `ALLOWED_ARTIFACT_ROOT_TREES` in `artifact-github.ts` expands to `Set(['attachments', 'work-items', 'runs', 'jobs', 'workers'])`.
- Path validation (`assertArtifactPath` and SQLite `CHECK` constraints) enforces:
  - `work-items/<key>.json` where `<key>` matches `/^[1-9][0-9]{0,15}$/` (platform work-item numeric key).
  - `runs/<run-id>.json` where `<run-id>` matches `/^[a-z0-9][a-z0-9_-]{0,127}$/i` (UUID / safe run ID, no slashes or traversal).

### 6.3 Work-Item Metadata Schema (`work-items/<key>.json`)

Captures durable provenance for every work item created in Software Factory (and optionally updates its linked run list whenever a run starts on that work item):

```json
{
  "schemaVersion": 1,
  "kind": "software-factory-work-item",
  "provider": "github",
  "repositoryId": "123456789",
  "workItemKey": "42",
  "issueUrl": "https://github.com/arolariu/repo/issues/42",
  "title": "Add cross-device metadata sync",
  "createdInFactory": true,
  "origin": "composer",
  "createdAt": "2026-12-10T10:15:00.000Z",
  "updatedAt": "2026-12-10T10:20:00.000Z",
  "createdBy": {
    "ownerAlias": "arolariu",
    "deviceId": "8f2b...c1",
    "deviceName": "Alex-Desktop"
  },
  "draft": {
    "enhancedWithCopilot": true,
    "visualEvidenceIncluded": false
  },
  "attachments": [
    {
      "repositoryPath": "attachments/8f3a...9c12.png",
      "commitSha": "a1b2c3...",
      "mimeType": "image/png",
      "displayName": "before.png"
    }
  ],
  "runs": [
    {
      "runId": "550e8400-e29b-41d4-a716-446655440000",
      "relation": "parent",
      "state": "working",
      "startedAt": "2026-12-10T10:18:00.000Z"
    }
  ]
}
```

- **Capture triggers:**
  1. Immediately after `createIssue` (`src/server/identity/portal.ts`) succeeds on GitHub, write a local `work_item_metadata` row (`created_in_factory = 1`) and enqueue `work-items/<key>.json` in the metadata sync outbox.
  2. When a run starts on a work item that was *not* created in Software Factory (e.g., created directly on GitHub), `runs/<run-id>.json` is authoritative for the run association; we do **not** falsely mark `createdInFactory: true`. Optionally, if a `work-items/<key>.json` record already exists, its `runs[]` summary is updated; if it does not exist, `runs/<run-id>.json` alone links the run to `workItemKey` (avoiding creating unnecessary work-item files for GitHub-native issues).
  3. When a `factory_managed` run files piece sub-issues on GitHub (`phases/filing.ts`), it may also record `work-items/<piece-issue-number>.json` with `createdInFactory: true`, `origin: "run_piece"`, and `runs: [{ runId, relation: "piece", ... }]`.
- **Size cap:** 64 KiB max per `work-items/<key>.json`.

### 6.4 Run Metadata Schema (`runs/<run-id>.json`)

Captures the complete, self-contained structured state of a run—strictly excluding secrets, tokens, vault refs, local DB primary/foreign keys (`user_id`, `identity_id`, `connection_id`, `copilot_account_id`), and raw prompts/transcripts:

```json
{
  "schemaVersion": 1,
  "kind": "software-factory-run",
  "runId": "550e8400-e29b-41d4-a716-446655440000",
  "provider": "github",
  "repository": {
    "repositoryId": "123456789",
    "owner": "arolariu",
    "name": "software-factory",
    "defaultBranch": "main"
  },
  "ownership": {
    "deviceId": "8f2b...c1",
    "deviceName": "Alex-Desktop",
    "epoch": 1,
    "claimedAt": "2026-12-10T10:18:00.000Z",
    "lastHeartbeatAt": "2026-12-10T10:32:00.000Z"
  },
  "snapshotVersion": 7,
  "updatedAt": "2026-12-10T10:32:00.000Z",
  "createdAt": "2026-12-10T10:18:00.000Z",
  "requester": {
    "login": "arolariu",
    "githubId": "12345"
  },
  "workItem": {
    "key": "42",
    "parentIssueNumber": 42,
    "title": "Add cross-device metadata sync",
    "issueUrl": "https://github.com/arolariu/software-factory/issues/42"
  },
  "config": {
    "workMode": "github_managed",
    "customInstructions": "Follow ADR 0021 strictly.",
    "planner": { "model": "claude-opus-4.6", "reasoningEffort": "high" },
    "implementer": { "model": "gpt-5.3-codex", "reasoningEffort": null },
    "reviewer": { "model": "claude-sonnet-4.6", "reasoningEffort": null, "sameFamily": false },
    "merger": { "model": "gpt-5.3-codex", "reasoningEffort": null },
    "conflictLimits": { "maxAttempts": 3, "timeoutMs": 1800000 }
  },
  "status": {
    "state": "working",
    "resumeState": null,
    "attentionCode": null,
    "attentionNote": null,
    "pendingFeedback": null,
    "planCorrectionUsed": false,
    "pull": {
      "number": 118,
      "url": "https://github.com/arolariu/software-factory/pull/118",
      "headSha": "deadbeef...",
      "draft": true
    }
  },
  "revisions": [ /* RevisionRecord[] — revision, plan, headSha, outsideFiles, decision, feedback, decidedAt, createdAt */ ],
  "pieces": [ /* PieceRecord[] — pieceId, ordinal, title, scope, acceptanceChecks, dependsOn, state, blocker, issue/PR refs, checks, roundsUsed, openFindings, attempts, retryGuidance, closedPrs, updatedAt */ ],
  "sessions": [ /* SessionRecord[] — id, pieceId, role, workMode, model, modelSource, reasoningEffort, sessionId, sessionUrl, headSha, pendingTurnId, providerState, observedAt, active, usageSource, usage, createdAt, updatedAt */ ],
  "reviewRounds": [ /* RoundRecord[] — pieceId, attempt, headSha, reviewerSession, state, counted, verdict, commentId, followUpRef, apiReview* fields, timestamps */ ],
  "costCheckpoints": [ /* RunCostCheckpoint[] — stage, runSessionId, source, sourceId, usage, sourceCoverage, observationMarker, timestamps */ ],
  "conflictStage": null,
  "conflictAttempts": [ /* ConflictAttemptRecord[] — attempt, trigger, guidance, mergerModel, observedModel, expected SHAs, state, outcome, problemCode, problemNote, timestamps */ ],
  "effects": [ /* Bounded non-secret effect receipts: id, pieceId, kind, subject, state, providerRef, problemCode, attempts, reservedAt, updatedAt */ ],
  "activity": [ /* Latest 100 ActivityRecord entries: pieceId, kind, label, occurredAt */ ]
}
```

- **Size cap & bounds:** 512 KiB hard cap per `runs/<run-id>.json`. Activity log is bounded to the latest 100 entries; plans and verdicts already honor existing 40 KiB SQLite limits (`011-team-runs.sql`), and `customInstructions` / `pendingFeedback` / `attentionNote` honor existing 4,000-char limits.
- **Why `effects` travels in the snapshot:** On Take over (or reinstall recovery), hydrating confirmed `(kind, subject, providerRef)` rows into local `run_effects` guarantees the taking-over engine knows which GitHub comments, assignments, sub-issues, and merges already happened—preserving ADR 0018 idempotency. Any effect serialized in `in_flight` or `uncertain` is hydrated as `uncertain` so the taking-over engine runs read-only reconciliation before issuing any new GitHub write.
- **Monotonic snapshot ordering:** `snapshotVersion` (strictly increasing integer per run) + `ownership.epoch` let any device deterministically reject stale snapshots and recognize newer state.

### 6.5 Multi-File Atomic Commits, Coalesced Metadata Outbox, and Auto-Backfill

1. **GitHub-signed multi-file CAS commits (`createCommitOnBranch`):**
   - For metadata batch writes (`work-items/`, `runs/`, and optional `manifest.json` v1 → v2 upgrade), use GitHub's GraphQL `createCommitOnBranch` mutation with `expectedHeadOid: lastFactoryCommitSha` and `fileChanges` additions and managed deletions.
   - Reconcile the complete local schema catalog in that same bounded commit: add or update changed schema bytes, omit unchanged schemas, and include obsolete managed paths as deletions. The current publisher requires both registered paths; removing either from the catalog currently fails validation rather than deleting it. A missing or invalid required local schema defers the outbox before a branch write. Schema additions and deletions count against the file bound; addition bytes count against the byte bound. Unchanged metadata and schemas do not create a commit.
   - **Why `createCommitOnBranch` over REST Git Data API here:**
     1. Performs multi-file blob upload, tree creation, commit creation, and atomic CAS ref advance in **one single API call** instead of `N + 3` calls.
     2. Produces **GitHub-signed commits (`verification.verified === true`)** cryptographically bound by GitHub to the authenticated owner's token—preventing collaborators with push access from spoofing the owner's Git commit author email.
   - Orphan branch initialization (`init_branch`, `parents: []`) continues to use REST Git Data API because `createCommitOnBranch` requires an existing branch head.
2. **Overwrite-idempotent metadata outbox (`artifact_metadata_outbox`) — separate from `artifact_effects`:**
   - Owned by `repositories`; keyed by `(connection_id, entity_kind, entity_key)` where `entity_kind IN ('work_item', 'run')`.
   - Background metadata snapshots are **intentionally kept out of `artifact_effects`** (which remains the strict single-path ADR 0018 receipt ledger for `init_branch`, `attachments/`, and future `jobs/`/`workers/`). Because every metadata snapshot is a complete declarative JSON document with a monotonic `snapshotVersion`, retry reconciliation is purely overwrite-idempotent (compare remote blob SHA / `snapshotVersion`), and a transient background metadata timeout **never halts screenshot uploads or blocks `acknowledgeDrift`**.
   - When `createIssue` succeeds or `runs` records a publishable change, it upserts the outbox row (`target_version`, `updated_at`) inside or immediately after the local SQLite commit—never blocking the UI or local run engine on GitHub latency.
3. **Milestone-driven coalescing (rate-limit discipline, ADR 0020):**
   - **Publish immediately (1–2s debounce window per connection):**
     - Work item created (`createIssue`)
     - Run started (`planning`), plan revision arrived (`awaiting_approval`), plan approved/changes requested/rejected
     - Run state transition (e.g., `filing`, `working`, `resolving_conflicts`, `ready_for_review`, `needs_attention`, `needs_auth`, `needs_recovery`, `stopping`, and every terminal state `completed` / `rejected` / `stopped` / `failed`)
     - Piece state transition (filed, PR opened, review verdict posted, merged/closed/failed/skipped)
     - Conflict stage started/resolved/failed or owner action applied (retry, steer, merge)
     - Explicit **Take over** / remote stop (synchronous `createCommitOnBranch` CAS commit, bypassing debounce)
   - **Coalesce at low cadence (at most once per 60s per active run while no state changed):**
     - Routine usage/cost checkpoint updates, check count ticks, or `observedAt` heartbeats.
   - **Never commit on no-op polls:** If a poll tick produces no meaningful state/piece/session/cost delta, nothing is enqueued.
   - Multiple dirty work items and runs on the same connection flush together in **one single commit** (capped at 25 files / 4 MiB per commit to stay comfortably within GraphQL payload limits).
4. **Automatic startup backfill of pre-existing local history:**
   - On upgrade/startup after the migration runs, a one-time idempotent backfill pass scans local `runs` where `remote_blob_sha IS NULL` and `sync_mode = 'owned'` (plus confirmed `attachment_batches` with a published `issue_url` that have no `work_item_metadata` row yet) and enqueues them into `artifact_metadata_outbox`.
   - The outbox flushes backfilled items in bounded multi-file batches (up to 25 files per commit, spaced cleanly across connections to stay well under GitHub's ~80 writes/min limit).
   - Connections whose artifact branch is `unavailable`, `drifted`, `needs_auth`, or not yet initialized are skipped without error and picked up automatically once the branch transitions to `ready`.
5. **Degraded branch handling:** If `artifact_branches.state` is `unavailable`, `needs_recovery`, or `drifted`, outbox items stay queued locally with bounded retry backoff and flush automatically once the branch returns to `ready`.

### 6.6 Safe-Namespace Fast-Forward vs. Strict Drift Gate

Today's `artifact-github.ts` flags **any** commit where `remote.sha !== last_factory_commit_sha` as `drifted (EXTERNAL_COMMITS_DETECTED)` and halts all writes. To support multiple devices safely without weakening ADR 0023:

When `inspectBranch` or a CAS mismatch sees `remote.sha !== last_factory_commit_sha`:
1. Verify root `manifest.json` at `remote.sha` matches `{ ownerAlias, provider, repositoryId }` (`schemaVersion` 1 or 2), verify `verifySafeTreeAt` passes, and verify `verifyOrphanAncestry` still holds. If any check fails → **`drifted (FOREIGN_BRANCH_CONTENT)`**.
2. Compare `last_factory_commit_sha...remote.sha` via GitHub's Compare API (`GET /repos/{owner}/{repo}/compare/{base}...{head}`):
   - Verify linear fast-forward ancestry (`status === 'ahead'` and `base_commit.sha === last_factory_commit_sha`; if diverged or truncated > 250 commits/300 files → fall back to **`drifted (EXTERNAL_COMMITS_DETECTED)`**).
   - Inspect every changed file path in the compare diff:
     - **Safe auto-sync paths:** `work-items/<key>.json`, `runs/<run-id>.json`, their managed `schema.json` siblings, `attachments/<uuid>.<ext>` (added only; never modified/deleted), and strictly a valid `manifest.json` v1 → v2 upgrade (same `ownerAlias`/`provider`/`repositoryId`/`createdAt`). Required schema removals are rejected.
     - **Restricted paths (ALWAYS drift):** ANY addition, modification, or deletion under `jobs/`, `workers/`, any attachment modification/deletion, any unexpected manifest edit, or any path outside the allowed namespaces.
   - Validate every added/modified JSON file in `work-items/` and `runs/` against strict TypeBox schemas + size caps. If any file fails validation → **`drifted (EXTERNAL_COMMITS_DETECTED)`**.
3. If all checks pass:
   - Hydrate the changed `work-items/` and `runs/` blobs into local `factory.sqlite` (applying step-down rules for any local run whose remote `ownership.epoch` increased).
   - Advance `artifact_branches.last_factory_commit_sha = remote.sha` and `observed_head_sha = remote.sha`, keeping `state = 'ready'`.
   - If triggered during a CAS write retry, rebuild the remaining non-superseded local dirty files on top of the new `remote.sha` and retry `createCommitOnBranch` (up to 3 attempts).

### 6.7 Hydration Engine (Reinstall, Periodic Passive Sync, and Multi-Device Sync)

Because `repositories/sync.ts`'s `recoverAutomatically` only triggers when a snapshot is `unavailable` (failed/empty), passive cross-device mirroring requires a dedicated, quota-safe trigger in `portal.ts`:

**Hydration triggers:**
1. **Repository connect / reconnect:** Right after `ensureBranch` adopts an existing branch on a fresh install or second device.
2. **Manual Sync (`POST /api/connections/:id/sync`) & explicit `acknowledgeDrift`:** Always inspects the branch and hydrates deltas.
3. **Server-side periodic ETag branch poller (new, ADR 0020 zero-quota when idle):** A lightweight timer in `portal.ts` runs read-only `inspectBranch` + delta-hydrate for connected repositories with `artifact_branches.state = 'ready'`:
   - Every **30s** for connections that have an active mirrored run or while an authenticated portal session has been active within the last 5 minutes.
   - Every **120s** (or paused when no portal session is active and no runs are in flight).
   - Because `inspectBranch` sends `If-None-Match: <etag>` on `GET /git/ref/heads/<branch>`, unchanged branches return `304 Not Modified` and consume **zero primary GitHub rate-limit quota**.
4. **Mirrored run manual refresh (`POST /api/runs/:runId/refresh`):** When invoked on a run with `sync_mode = 'mirrored'`, runs read-only `inspectBranch` + delta-hydrate for that run's connection instead of calling `engine.refreshRun()`.

**Delta-only blob fetching (`synced_artifact_blobs`):**
1. Fetch the remote tree at `headSha`: `GET /git/trees/<headSha>?recursive=1`. (If `truncated: true`, walk the `work-items` and `runs` subtrees individually.)
2. Recognize reserved schema paths separately from work-item and run records; compare record `(path, blob_sha)` entries against `synced_artifact_blobs` for this `connection_id`.
3. Fetch **only** blobs whose `blob_sha` is new or changed (bounded concurrency, e.g., max 4 concurrent blob fetches; prioritize `work-items/` and active/recent `runs/` first).
4. Read each present sibling schema with a size cap, parse it and compare its structure with the trusted local catalog before using it to validate records. Malformed, oversized or mismatched schemas reject the hydration batch; absent schemas on older branches fall back to local TypeBox validation. Always apply the local TypeBox parser, size cap, and `repositoryId === connection.repositoryId` check. Malformed record blobs are skipped and logged as a bounded warning (never crashing sync).
5. **Upsert rules inside one atomic SQLite transaction per entity:**
   - **Work item (`work_item_metadata`):** Upsert `(connection_id, repo_id, work_item_key)` with `created_in_factory`, `origin`, `created_at`, `created_by_device_id`, `created_by_device_name`, `attachments_json`, `remote_blob_sha`. Never overwrite `created_in_factory = 1` with `0`.
   - **Run (`runs` + child tables):**
     - **Case A — Run not present locally:** Re-bind instance-local FKs (`requester_id`, `connection_id`, `repo_id`, `identity_id`, `connection_generation` to the current active connection; `copilot_account_id` set to `''` or nullable for mirrored runs). Set `sync_mode = 'mirrored'`, `owner_device_id`, `owner_device_name`, `ownership_epoch`, `snapshot_version`, `remote_blob_sha`. Insert in FK order: `runs` → `run_plan_revisions` → `run_pieces` → `run_sessions` → `run_review_rounds` → `run_cost_checkpoints` → `run_conflict_stages` → `run_conflict_attempts` → `run_effects` (with any `in_flight` mapped to `uncertain`) → `run_activity`.
     - **Case B — Run already present locally with `sync_mode = 'mirrored'`:** If remote `(ownership_epoch, snapshot_version)` is strictly newer than local, replace the run and its child rows atomically.
     - **Case C — Run already present locally with `sync_mode = 'owned'`:**
       - If remote `ownership_epoch > local.ownership_epoch` (and `remote.deviceId !== localInstanceId`): **Step down immediately!** Flip `sync_mode = 'mirrored'`, adopt remote state, deactivate local polling for this run, cancel any queued local outbox entry for this run, and add an activity note (*"Run taken over by `<remoteDeviceName>`"*).
       - If remote `ownership_epoch === local.ownership_epoch` and `remote.deviceId === localInstanceId`: ignore older snapshots; local SQLite is ahead.
     - **Offline duplicate active-run collision (`one_active_run_per_issue`):** If two devices independently started *different* active `runId`s for the same `(repo_id, work_item_key)` before syncing, scope `one_active_run_per_issue` to `WHERE sync_mode = 'owned' AND state NOT IN ('stopping', 'completed', 'rejected', 'stopped', 'failed')` so the remote run hydrates cleanly as `mirrored`. Both the issue row and run detail views display a collision banner offering two non-deadlocking actions:
       1. **Stop local run** (transitions local run to `stopping`; because `stopping` is excluded from the unique index, the owner can immediately Take over the remote run if desired).
       2. **Stop remote run** (`POST /api/runs/:remoteRunId/takeover` with `intent: 'stop'`, which bumps `ownershipEpoch` on the branch and sets `state = 'stopping'` directly—allowing the owner to keep their local run active while cleanly halting the colliding remote run without violating `one_active_run_per_issue`).

### 6.8 Explicit Run Takeover, Pre-Write ETag Guard, and Reinstall Recovery

- **Pre-write ETag guard on Device A (split-brain prevention):**
  - Before `engine.runNext()` performs any external GitHub mutation on an owned run—and at the start of `mergeRun()`—if the connection's artifact branch is `ready`, perform a fast conditional `If-None-Match: <etag>` `GET /git/ref/heads/<branch>` check:
    - **`304 Not Modified` (common path, zero primary quota):** Proceed immediately with the tick/merge.
    - **`200 OK` (HEAD moved):** Run safe fast-forward hydration for the branch. If this run's `ownershipEpoch` increased (taken over or remote-stopped by another device), immediately flip the run to `sync_mode = 'mirrored'` and **abort the tick/merge before any GitHub write executes**.
    - **Branch unreachable / `unavailable` / `drifted`:** Fail open locally (log bounded warning, do not stall the local run), preserving Anti-Goal #5.
- **Takeover eligibility & lazy provenance check:**
  - Available on any non-terminal run where `sync_mode = 'mirrored'` and the owner has valid repository access + an eligible Copilot account on this device.
  - **Pre-confirmation inspection (`GET /api/runs/:runId/takeover-preview`):** When the owner clicks **Take over** in the UI, the server runs one lazy commit lookup `GET /repos/{owner}/{repo}/commits?path=runs/<run-id>.json&per_page=1` to inspect the exact latest commit that touched that run file, returning:
    - `provenanceVerified: boolean` (`commit.verification.verified === true && String(author.id) === ownerGithubId`)
    - `liveDeviceWarning: boolean` (`now - remote.ownership.lastHeartbeatAt < 5 * 60_000`)
    - Current `ownership.deviceName`, `ownership.epoch`, configured models, and any non-empty `customInstructions`, `pendingFeedback`, `retryGuidance`, or conflict guidance for explicit review (with a checkbox to clear untrusted instructions/feedback on takeover).
- **Takeover execution (`POST /api/runs/:runId/takeover`):**
  - Request body: `{ requestId, expectedEpoch, copilotAccountId, intent?: 'resume' | 'stop', clearGuidance?: boolean }`.
  - Steps:
    1. Verify idempotency receipt (`run_requests` with `kind = 'takeover'`).
    2. Read the latest `runs/<run-id>.json` from the artifact branch (live read, not cached) to verify the run is still non-terminal and `remote.ownership.epoch === expectedEpoch`. If not, hydrate the latest snapshot and return `409 CONFLICT` (`RUN_STATE_CHANGED`).
    3. Commit updated `runs/<run-id>.json` via `createCommitOnBranch` CAS (`expectedHeadOid`) with:
       - `ownership: { deviceId: localInstanceId, deviceName: localDeviceLabel, epoch: expectedEpoch + 1, claimedAt: now, lastHeartbeatAt: now }`
       - `snapshotVersion: remote.snapshotVersion + 1`
       - If `intent === 'stop'`, set `status.state = 'stopping'`; if `clearGuidance === true`, clear `customInstructions`, `pendingFeedback`, and piece `retryGuidance`.
    4. Once the CAS commit is confirmed on GitHub, atomically update local `factory.sqlite`:
       - Set `sync_mode = 'owned'`, `owner_device_id = localInstanceId`, `owner_device_name = localDeviceLabel`, `ownership_epoch = expectedEpoch + 1`, `copilot_account_id = copilotAccountId`, `connection_generation = currentConnectionGeneration` (and `state = 'stopping'` if `intent === 'stop'`).
       - Ensure any `in_flight` effects hydrated from the prior device are `uncertain` so the engine reconciles them read-only on GitHub first.
       - Add activity note: *"Taken over by `<localDeviceLabel>` (epoch `<N>`)"*.
       - Schedule `next_poll_at = now()` so `engine.runNext()` immediately reconciles against live GitHub PR/issue/session state (or finishes stopping).
- **`factory_managed` takeover nuance:** Because `factory_managed` runs execute local Copilot SDK sessions against local disk workspaces (`workspaces/<run-id>/`), a taken-over `factory_managed` run cannot resume the old device's local SDK session ID. Taking over a `factory_managed` run with `intent: 'resume'` retires any active remote `factory_managed` session rows (`active = 0`) and transitions the run to `needs_attention` (`LOCAL_SESSION_TRANSFERRED`) with live GitHub PR/sub-issue reconciliation so the owner can retry pieces or continue cleanly from GitHub state.

### 6.9 Persistence Schema (`factory.sqlite`, Owned per ADR 0021)

Three forward-only timestamped migrations:

1. **`<timestamp>-management-factory-instance.sql`** (owned by `management`):
   - `CREATE TABLE factory_instance (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), instance_id TEXT NOT NULL, device_label TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;`
2. **`<timestamp>-repositories-branch-metadata-sync.sql`** (owned by `repositories`):
   - Note: `artifact_effects` schema stays unchanged for single-path strict receipts (`init_branch`, `attachments/`, `jobs/`, `workers/`); metadata batch sync lives in its own overwrite-idempotent outbox so background metadata flushes never block attachment uploads.
   - `CREATE TABLE work_item_metadata (...) STRICT`: PK `(connection_id, work_item_key)`, `user_id`, `repo_id`, `created_in_factory INTEGER NOT NULL CHECK (created_in_factory IN (0, 1))`, `origin TEXT`, `issue_url TEXT`, `created_by_device_id TEXT`, `created_by_device_name TEXT`, `draft_meta_json TEXT`, `attachments_json TEXT`, `created_at INTEGER`, `updated_at INTEGER`, `remote_blob_sha TEXT`.
   - `CREATE TABLE synced_artifact_blobs (...) STRICT`: PK `(connection_id, repository_path)`, `blob_sha TEXT NOT NULL`, `commit_sha TEXT NOT NULL`, `synced_at INTEGER NOT NULL`.
   - `CREATE TABLE artifact_metadata_outbox (...) STRICT`: PK `(connection_id, entity_kind, entity_key)`, `user_id TEXT NOT NULL`, `repository_path TEXT NOT NULL`, `target_version INTEGER NOT NULL`, `attempts INTEGER NOT NULL DEFAULT 0`, `last_error_code TEXT`, `next_attempt_at INTEGER NOT NULL`, `updated_at INTEGER NOT NULL`.
3. **`<timestamp>-runs-cross-device-ownership.sql`** (owned by `runs`):
   - Add columns to `runs`:
     - `sync_mode TEXT NOT NULL DEFAULT 'owned' CHECK (sync_mode IN ('owned', 'mirrored'))`
     - `owner_device_id TEXT` (backfilled with `factory_instance.instance_id` for existing local runs)
     - `owner_device_name TEXT`
     - `ownership_epoch INTEGER NOT NULL DEFAULT 1 CHECK (ownership_epoch >= 1)`
     - `snapshot_version INTEGER NOT NULL DEFAULT 1 CHECK (snapshot_version >= 1)`
     - `remote_blob_sha TEXT`
   - Allow `copilot_account_id` to be empty/nullable while `sync_mode = 'mirrored'` (required when `sync_mode = 'owned'`).
   - Update `runs_due` index to filter `WHERE sync_mode = 'owned' AND state NOT IN ('completed', 'rejected', 'stopped', 'failed')`.
   - Update `one_active_run_per_issue` to filter `WHERE sync_mode = 'owned' AND state NOT IN ('stopping', 'completed', 'rejected', 'stopped', 'failed')`.
   - Allow `kind = 'takeover'` in `run_requests`.

### 6.10 Security and Threat Model Updates (ADR 0022 & ADR 0023)

- **Zero secrets on branch:** Enforced by explicit allow-listed serializers (`serializeWorkItemMetadata`, `serializeRunSnapshot`) and TypeBox schemas with `additionalProperties: false`. No tokens, vault refs, cookies, CSRF values, local file paths, or raw transcripts are ever serialized.
- **Public-repository visibility:** Because the owner opted to include `customInstructions`, plan feedback, and retry/conflict guidance in run snapshots (and auto-backfill pre-existing runs on upgrade), the composer/run-launch UI notes on public repositories that run metadata (including custom instructions and feedback) is published to the repository's artifact branch.
- **Prompt-injection & tamper defense on read/takeover (ADR 0023):**
  - All strings read from `work-items/*.json` and `runs/*.json` pass strict length caps, schema validation, and text neutralization before storage/rendering.
  - Mirrored runs are strictly read-only—nothing executes from hydrated branch data automatically.
  - Metadata commits are written via GraphQL `createCommitOnBranch`, giving GitHub-verified commit signatures (`verified: true`) bound to the owner's GitHub account.
  - Clicking **Take over** calls `GET /api/runs/:runId/takeover-preview` to verify the exact latest commit touching `runs/<run-id>.json` (`verified === true` and `author.id === ownerGithubId`) and displays: current state, configured models, any non-empty `customInstructions` / `pendingFeedback` / `retryGuidance` / conflict guidance (with a checkbox to clear them), a live-device warning if Device A heartbeated within 5 minutes, and an explicit tamper/provenance warning if the commit is unverified or authored by another account.
- **Strict isolation of executable namespaces:** Any commit touching `jobs/` or `workers/` NEVER auto-fast-forwards and ALWAYS triggers `drifted`, preserving the Phase 3–4 security invariant.

### 6.11 Portal UX Surface

- **Issues page (`IssuesPage.svelte`):**
  - Show a subtle *"Created in Factory"* badge on work items where `work_item_metadata.created_in_factory === 1` (and support filtering by *"Created in Factory"* alongside open/closed/archived).
  - Show linked active or historical run status (hydrated from both `owned` and `mirrored` runs), preventing duplicate starts when an active mirrored run exists on another device.
- **Runs, Pull Requests, Overview, and Insights pages:**
  - Automatically display hydrated historical and mirrored active runs (including Insights cost analytics from hydrated `run_cost_checkpoints` and `run_sessions`).
  - On active mirrored runs, show a status badge *"Active on `<deviceName>`"* and disable standard mutating controls (Approve, Retry, Merge) in favor of **"Take over on this device"** (plus **"Stop remote run"** when resolving an offline duplicate-run collision).
  - Show a non-blocking metadata sync indicator on the repository connection status if outbox commits are pending or paused due to branch unavailability/drift.
- **Management Settings:**
  - Expose the editable **Device name** (`factory_instance.device_label`) so the owner can label each installed machine clearly.

### 6.12 Phased Rollout Plan

- **Phase 1 — Foundation, Manifest v2, Work-Item Provenance & Safe Fast-Forward:**
  1. Add `factory_instance` table + editable device label in Management Settings.
  2. Bump `ArtifactManifest` to v2 (backwards-compatible with v1), expand `ALLOWED_ARTIFACT_ROOT_TREES` for `work-items/` and `runs/`.
  3. Add GraphQL `createCommitOnBranch` multi-file commit support, safe-namespace fast-forward classification in `artifact-github.ts`, `synced_artifact_blobs`, `artifact_metadata_outbox`, and the periodic zero-quota ETag branch poller in `portal.ts`.
  4. Wire `createIssue` provenance capture (`work-items/<key>.json`), Sync hydration into `work_item_metadata`, and the *"Created in Factory"* badge/filter in `IssuesPage.svelte`.
- **Phase 2 — Run Snapshot Publication, Auto-Backfill & Cross-Device Read-Only Hydration:**
  1. Add `runs` cross-device ownership columns (`sync_mode`, `owner_device_id`, `owner_device_name`, `ownership_epoch`, `snapshot_version`, `remote_blob_sha`) and relaxed `runs_due` / `one_active_run_per_issue` indexes.
  2. Implement allow-listed `serializeRunSnapshot`, milestone-driven outbox triggers in `runs` (`store`/`engine`/`commands`), and bounded automatic startup backfill for pre-existing local runs.
  3. Implement FK-ordered atomic run hydration in Sync + mirrored-run `POST /api/runs/:runId/refresh` so Issues, PRs, Runs, Overview, and Insights render full cross-device history and live mirrored status.
- **Phase 3 — Pre-Write ETag Guard, Explicit Run Takeover, Prior-Device Step-Down & Docs/Diagrams:**
  1. Add the pre-write conditional ETag ref check + automatic step-down to `engine.runNext()` and `mergeRun()`.
  2. Implement `GET /api/runs/:runId/takeover-preview` (lazy GitHub-verified commit provenance + live-heartbeat check) and `POST /api/runs/:runId/takeover` (supports `intent: 'resume' | 'stop'`, CAS epoch bump, `clearGuidance`, `factory_managed` transfer handling).
  3. Build the Take over confirmation modal and duplicate-run collision banner.
  4. Update `GLOSSARY.md` (add *device identity*, *mirrored run*, *run takeover*, *ownership epoch*), `docs/architecture/data-model.md`, `docs/architecture/threat-model.md`, `docs/architecture/README.md`, `.containerignore`, and Mermaid diagrams, plus full Vitest (server + UI browser mode, 95% coverage), `tsc`, `svelte-check`, and Playwright E2E verification.

---

## 7. Decisions Made vs. Left to the Builder

### Settled by the Owner
- **Architecture:** Approach 1 — Per-entity snapshot files (`work-items/<key>.json` and `runs/<run-id>.json`) extending `software-factory-artifacts-<owner-alias>` and `manifest.json` (v2).
- **Multi-device model:** **Mirror + explicit Take over** — all devices automatically sync work items, run history, and live active run status/details; only the owning device advances an active run; other devices show it read-only until explicit **Take over** (which also handles reinstall recovery).
- **Metadata fidelity:** **Full structured snapshot including instructions & feedback** (`customInstructions`, `pendingFeedback`, `retryGuidance`, conflict guidance, plus full plan/piece/session/cost/review/conflict/activity/effect metadata), with zero secrets/tokens/transcripts.
- **Split-brain protection:** **Pre-write ETag guard + live-device warning** — before external writes in `engine.runNext()` / `mergeRun()`, run a zero-quota conditional ETag ref check and step down immediately if `ownershipEpoch` bumped; stay fail-open locally if the branch is unreachable; warn on Take over if the prior device heartbeated recently (< 5 min).
- **Pre-existing local history on upgrade:** **Auto-backfill on startup** — automatically enqueue and publish pre-existing local runs (and known factory-created work items) in bounded multi-file batches to ready artifact branches.

### Proposed Calls in This Design (Check While Reviewing)
1. **Backwards-compatible `manifest.json` v2 auto-upgrade:** Keep v1 branches `ready` on read and atomically upgrade `manifest.json` from v1 → v2 on the first `work-items/` or `runs/` write (preserving `createdAt`).
2. **GraphQL `createCommitOnBranch` for metadata commits + lazy per-run provenance check:** Uses one atomic GitHub-signed (`verified: true`) mutation per coalesced batch instead of `N + 3` unsigned REST calls, and checks `GET /commits?path=runs/<id>.json&per_page=1` lazily at Take over time (`verified === true && author.id === ownerGithubId`) rather than making `N` extra calls during initial tree hydration.
3. **Overwrite-idempotent `artifact_metadata_outbox` separate from `artifact_effects`:** Keeps `artifact_effects` strictly for single-path ADR 0018 receipts (`init_branch`, `attachments/`, `jobs/`, `workers/`) so a transient background metadata timeout never halts screenshot uploads or `acknowledgeDrift`.
4. **Periodic zero-quota ETag branch poller + mirrored refresh:** Adds a lightweight timer in `portal.ts` (30s active / 120s idle) using conditional `If-None-Match` on `GET /git/ref/heads/<branch>` (0 primary quota on `304`), and routes `POST /api/runs/:id/refresh` for mirrored runs to read-only branch inspection instead of `engine.refreshRun()`.
5. **Namespace-scoped fast-forward vs. strict drift gate:** Auto-fast-forward intervening commits that touch only valid schema-checked files in `work-items/`, `runs/`, `attachments/` (add-only), or a valid v1 → v2 manifest upgrade; keep `jobs/`, `workers/`, attachment edits/deletes, and unknown paths strictly halted in `drifted`.
6. **Non-deadlocking offline duplicate active-run resolution:** Scopes `one_active_run_per_issue` to `sync_mode = 'owned'` excluding `stopping`, and supports `POST /api/runs/:runId/takeover` with `intent: 'stop'` so the owner can stop either the local run or the colliding remote run from the same device.
7. **Non-secret `effects` ledger included in `runs/<run-id>.json`:** Prevents a taking-over device from re-issuing already-confirmed GitHub writes (ADR 0018); `in_flight` effects from a previous device hydrate as `uncertain` for read-only reconciliation.
8. **`factory_managed` takeover behavior:** Because local SDK sessions and disk workspaces stay on the originating machine, taking over a `factory_managed` run with `intent: 'resume'` retires remote local-session rows and transitions to `needs_attention` (`LOCAL_SESSION_TRANSFERRED`) with GitHub reconciliation rather than attempting remote session resume.

### Left to the Builder
- Exact file/module organization inside `src/server/repositories/` and `src/server/runs/` (keeping clean ports per ADR 0021).
- Exact TypeBox schema helper names in `src/shared/` and HTTP problem codes in `src/server/http/problems.ts`.
- Exact debounce window / retry backoff / backfill batch-size tuning and bounded concurrency for initial hydration.
- Exact UI layout, icons, and copy for the *"Created in Factory"* badge, *"Active on `<device>`"* chip, Take over modal, collision banner, and Management Settings device label input.
- Unit, integration, browser-mode UI, and Playwright E2E test suites meeting the 95% coverage thresholds.
