# Cross-Device Work-Item and Run Metadata Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extend Software Factory's owner-scoped orphan artifact branch (`software-factory-artifacts-<owner-alias>`) and `manifest.json` (v2) to store durable work-item provenance and full structured run snapshots so reinstalls and multiple installed devices share one consistent view of created work items, assigned runs, run status, and run details with Mirror + explicit Take over.

**Architecture:** `management` owns a persistent per-install `factory_instance` identity (`instance_id`, editable `device_label`). `repositories` upgrades `manifest.json` seamlessly from v1 to v2 (`work-items/` and `runs/` namespaces), writes coalesced multi-file batches via GitHub GraphQL `createCommitOnBranch` (atomic CAS + GitHub-signed commits), tracks overwrite-idempotent writes in `artifact_metadata_outbox` (separate from `artifact_effects`), auto-fast-forwards safe non-executable namespaces (`work-items/`, `runs/`, add-only `attachments/`, valid v1→v2 manifest upgrade) while keeping `jobs/` and `workers/` strictly drift-gated, and polls via zero-quota conditional ETag checks + recursive tree SHA diffs (`synced_artifact_blobs`). `runs` serializes full allow-listed snapshots (including `customInstructions`, feedback/guidance, cost checkpoints, and non-secret `effects`), auto-backfills existing local runs on startup, hydrates foreign runs as `sync_mode = 'mirrored'`, guards Device A mutations with a pre-write ETag check, and exposes lazy provenance preview + CAS Take over (`intent: 'resume' | 'stop'`).

**Tech Stack:** Node 24.22.3, TypeScript 6.0.3, Fastify 5.12.8, better-sqlite3 13.2.0, TypeBox 1.4.7, Svelte 5.58.0, Vitest 5.1.1 (server + browser mode), Playwright 1.65.1.

**Spec:** `docs/superpowers/specs/2026-12-10-branch-metadata-sync-design.md`

## Global Constraints

- **Node version:** Run all tests and checks on pinned Node `24.22.3` (`package.json` `engines.node`).
- **Quality gates:** `npm run check`, `npm run coverage` (95% lines/statements/branches/functions separately for server and UI), `npm run build`, and `npm run test:browser` must all pass.
- **No secrets or local IDs on the branch:** Zero tokens, vault refs, cookies, local `user_id`, `identity_id`, `connection_id`, `copilot_account_id`, local file paths, or raw transcripts in `work-items/*.json`, `runs/*.json`, commit messages, logs, or events.
- **Manifest v1/v2 compatibility:** Existing `schemaVersion: 1` branches stay `ready` on read and upgrade atomically to `schemaVersion: 2` on the first `work-items/` or `runs/` write (preserving original `createdAt`). Newly initialized branches start at `schemaVersion: 2`.
- **Size and path caps:** `work-items/<key>.json` max 64 KiB (`<key>` matches `/^[1-9][0-9]{0,15}$/`); `runs/<run-id>.json` max 512 KiB (`<run-id>` matches `/^[a-z0-9][a-z0-9_-]{0,127}$/i`); activity array capped at latest 100 entries; multi-file commit capped at 25 files / 4 MiB per commit.
- **Strict drift boundary (ADR 0023):** Any commit touching `jobs/`, `workers/`, modifying/deleting `attachments/`, mutating `manifest.json` beyond a valid v1→v2 upgrade, introducing unknown root entries, or breaking orphan ancestry MUST halt in `drifted`.
- **Outbox isolation (ADR 0018):** Background metadata writes use overwrite-idempotent `artifact_metadata_outbox` and NEVER create `artifact_effects` rows, so background metadata timeouts never block screenshot uploads or `acknowledgeDrift`.
- **Migrations & `.containerignore`:** Migrations 30–32 are forward-only timestamped SQL files (`YYYYMMDDHHMMSS-<module>-<slug>.sql`), registered in `src/server/persistence/migrations.ts`, tested in `migrations.test.ts`, and every added file under `src/` is allowlisted in `.containerignore`.
- **No feature flags (ADR 0011):** Unavailable states come strictly from preconditions (read-only repo, empty repo, ruleset block, drifted branch, missing Copilot account).

## Review Focus

1. **Collaborator pushes a valid `runs/<id>.json` via CLI with spoofed owner git email (`verified: false`):** `GET /api/runs/:runId/takeover-preview` inspects `GET /commits?path=runs/<id>.json&per_page=1` and requires BOTH `commit.verification.verified === true` AND `String(author.id) === ownerGithubId`; otherwise returns `provenanceVerified: false` so the Take over modal warns and offers `clearGuidance`. *(Pinned in Task 10.)*
2. **Mixed concurrent branch commit touching both `runs/<id>.json` AND `jobs/nightly.yaml` (or modifying/deleting `attachments/<uuid>.png`):** Safe-namespace fast-forward checks every changed file in the Compare diff and halts the entire branch in `drifted (EXTERNAL_COMMITS_DETECTED)` without advancing `last_factory_commit_sha` or hydrating any file from that commit. *(Pinned in Task 4.)*
3. **Device A offline during Take over, then reconnects and ticks `engine.runNext()` or `mergeRun()`:** Pre-write conditional `If-None-Match` ref check observes `200 OK`, hydrates the higher `ownershipEpoch`, flips the run to `sync_mode = 'mirrored'`, and aborts before issuing any GitHub write; if the branch endpoint itself errors (503/network), Device A fails open locally without stalling. *(Pinned in Task 9.)*
4. **Malformed, oversized (> 512 KiB), or wrong-`repositoryId` `runs/<id>.json` alongside valid files:** The hydrator skips the invalid blob with a bounded warning and still hydrates every valid `work-items/*.json` and `runs/*.json` file in the same pass without crashing Sync. *(Pinned in Tasks 4 & 8.)*
5. **Offline duplicate active runs for one issue (`R1` mirrored + `R2` owned locally) followed by collision resolution:** `one_active_run_per_issue` excludes `mirrored` and `stopping` rows so both hydrate cleanly; owner can either invoke **Stop remote run** (`POST /api/runs/:r1/takeover` with `intent: 'stop'`) while `R2` remains active, or stop `R2` and immediately Take over `R1` without violating any SQLite `UNIQUE` constraint. *(Pinned in Tasks 6 & 10.)*

---

## File Structure

| Action | File | Responsibility |
|---|---|---|
| Modify | `src/shared/artifacts.ts` & `.test.ts` | Support manifest v1 + v2, add `work-items` & `runs` namespaces and path validators (`work-items/<key>.json`, `runs/<run-id>.json`). |
| Create | `src/shared/branch-metadata.ts` & `.test.ts` | TypeBox schemas, parsers, and size guards for `WorkItemBranchMetadata` (64 KiB) and `RunBranchSnapshot` (512 KiB). |
| Modify | `src/shared/api/schemas.ts`, `management-schemas.ts` & `.test.ts` | Add `createdInFactory` on `issueRow`, ownership/mirror fields on `runRow`/`runDetail`/`controlRoomRun`, `takeoverPreview`/`takeoverRun` schemas, and `instanceId`/`deviceLabel` on `InstanceSettings`. |
| Create | `src/server/persistence/20261210120000-management-factory-instance.sql` | Migration 30: `factory_instance` singleton table. |
| Create | `src/server/persistence/20261210120100-repositories-branch-metadata-sync.sql` | Migration 31: `work_item_metadata`, `synced_artifact_blobs`, `artifact_metadata_outbox`. |
| Create | `src/server/persistence/20261210120200-runs-cross-device-ownership.sql` | Migration 32: `runs` ownership/sync columns, relaxed `runs_due` & `one_active_run_per_issue`, `takeover` kind in `run_requests`. |
| Modify | `src/server/persistence/migrations.ts` & `.test.ts` | Register migrations 30–32, update `requiredTables`/`requiredIndexes` and upgrade tests. |
| Create | `src/server/management/instance.ts` & `.test.ts` | Auto-provision and read/update `factory_instance` (`instanceId`, sanitized `deviceLabel`). |
| Modify | `src/server/management/settings.ts` & `.test.ts` | Expose `instanceId` and editable `deviceLabel` through `ManagementSettings`. |
| Create | `src/server/repositories/metadata-store.ts` & `.test.ts` | SQLite store owning `work_item_metadata`, `synced_artifact_blobs`, and `artifact_metadata_outbox`. |
| Modify | `src/server/repositories/artifact-branch-store.ts` & `.test.ts` | Support updating `manifest_version` (1→2) and recording fast-forward head/etag advances. |
| Modify | `src/server/repositories/artifact-github.ts` & `.test.ts` | Add GraphQL `createCommitOnBranch`, `putMetadataBatch`, safe-namespace fast-forward classification via Compare API, `listMetadataTree` (recursive + truncated subtree fallback), `readBlobBySha`, and `inspectFileCommitProvenance`. |
| Create | `src/server/repositories/metadata-sync.ts` & `.test.ts` | Coalesced outbox publisher (debounce + 60s usage throttle + 25-file/4 MiB chunking), delta hydrator orchestrator, and periodic zero-quota ETag branch poller. |
| Modify | `src/server/repositories/sync.ts` & `.test.ts` | Trigger delta hydration when `inspectBranch` advances head, and annotate `IssueRow` with `createdInFactory`. |
| Modify | `src/server/runs/types.ts`, `src/server/persistence/run-store.ts` & `.test.ts` | Add ownership/sync fields on `RunRecord`, `sync_mode = 'owned'` filter in `nextDue()`, atomic `hydrateMirroredRun`, `claimTakeover`, `stepDownToMirrored`, `listRunsPendingBackfill`. |
| Create | `src/server/runs/snapshot-codec.ts` & `.test.ts` | Allow-listed `serializeRunSnapshot` (zero secrets/local IDs, latest 100 activity, 512 KiB guard) and `normalizeHydratedRunSnapshot`. |
| Create | `src/server/runs/snapshot-hydrator.ts` & `.test.ts` | FK-ordered transactional hydration of `RunBranchSnapshot` into `runs` + child tables (Cases A/B/C, step-down, `in_flight`→`uncertain` effect mapping, invalid-blob isolation). |
| Modify | `src/server/runs/engine.ts`, `commands.ts`, `reads.ts`, `control-room.ts`, `module.ts` (+ tests) | Enqueue milestone metadata publishes, run startup auto-backfill, pre-write ETag guard in `runNext()` & `mergeRun()`, mirrored-run refresh, `takeoverPreview`, `takeover` (`resume` / `stop`), and ownership fields in read DTOs. |
| Modify | `src/server/identity/portal.ts`, `src/server/http/{portal-modules,problems,routes}.ts`, `src/server/main.ts` (+ tests) | Wire `factory_instance`, `metadata-sync`, `createIssue` provenance capture, startup backfill, periodic ETag poller lifecycle, `GET /api/runs/:runId/takeover-preview`, `POST /api/runs/:runId/takeover`, and new problem codes. |
| Modify | `src/web/work/IssuesPage.svelte`, `PullRequestsPage.svelte`, `src/web/runs/{RunsPage,RunDetailPage,ActiveRuns,run-api,control-room-client}.svelte/.ts`, `src/web/settings/Management.svelte` (+ tests) | "Created in Factory" badge/filter, "Active on `<device>`" badge, Take over confirmation modal (guidance review + clear checkbox + provenance & live-device warnings), duplicate-run collision banner, editable device label, public-repo visibility note. |
| Modify | `.containerignore`, `GLOSSARY.md`, `docs/architecture/{README,data-model,threat-model}.md`, Mermaid diagrams | Update container allowlist, glossary terms, architecture docs, and diagrams. |

---

## Phase 1 — Foundation, Manifest v2, Work-Item Provenance & Safe Fast-Forward

### Task 1: Shared Manifest v2, Metadata Schemas, and API DTO Contracts

**Files:**
- Modify: `src/shared/artifacts.ts`
- Test: `src/shared/artifacts.test.ts`
- Create: `src/shared/branch-metadata.ts`
- Test: `src/shared/branch-metadata.test.ts`
- Modify: `src/shared/api/schemas.ts`
- Modify: `src/shared/api/management-schemas.ts`
- Test: `src/shared/api/schemas.test.ts`

**Interfaces:**
- Consumes: `src/shared/artifacts.ts` (`ARTIFACT_BRANCH_PREFIX`, `ARTIFACT_OWNER_ALIAS_PATTERN`, `artifactProviders`, `ArtifactProvider`).
- Produces (`src/shared/artifacts.ts`):
  - `ARTIFACT_MANIFEST_SCHEMA_VERSION = 2` (with `ARTIFACT_MANIFEST_SUPPORTED_VERSIONS = [1, 2] as const`)
  - `artifactNamespaces = ['attachments', 'work-items', 'runs', 'jobs', 'workers'] as const`; `type ArtifactNamespace`
  - `workItemMetadataPath(workItemKey: string): string` (`work-items/<key>.json`, validates `/^[1-9][0-9]{0,15}$/`)
  - `runSnapshotPath(runId: string): string` (`runs/<run-id>.json`, validates `/^[a-z0-9][a-z0-9_-]{0,127}$/i`)
  - `ArtifactManifestV1`, `ArtifactManifestV2`, `ArtifactManifest = ArtifactManifestV1 | ArtifactManifestV2`
  - `buildArtifactManifest(input)` produces `ArtifactManifestV2` (`schemaVersion: 2`, adding `workItems: { path: 'work-items', immutability: 'versioned-metadata' }` and `runs: { path: 'runs', immutability: 'versioned-metadata' }`)
  - `parseArtifactManifest(rawText, expected)` accepts valid v1 and v2 manifests matching `{ ownerAlias, provider, repositoryId }`
- Produces (`src/shared/branch-metadata.ts`):
  - `WORK_ITEM_METADATA_MAX_BYTES = 64 * 1024`, `RUN_SNAPSHOT_MAX_BYTES = 512 * 1024`, `RUN_SNAPSHOT_MAX_ACTIVITY = 100`
  - `WorkItemBranchMetadata` (TypeBox schema + type, `additionalProperties: false`, `schemaVersion: 1`, `kind: 'software-factory-work-item'`)
  - `RunBranchSnapshot` (TypeBox schema + type, `additionalProperties: false`, `schemaVersion: 1`, `kind: 'software-factory-run'`)
  - `parseWorkItemBranchMetadata(rawText: string, expected: { provider: ArtifactProvider; repositoryId: string; workItemKey: string }): WorkItemBranchMetadata | null`
  - `parseRunBranchSnapshot(rawText: string, expected: { provider: ArtifactProvider; repositoryId: string; runId: string }): RunBranchSnapshot | null`
- Produces (`src/shared/api/schemas.ts` & `management-schemas.ts`):
  - `issueRow`: optional `createdInFactory?: boolean`
  - `artifactBranchStatus`: optional `pendingMetadataCount?: number` (non-blocking indicator of queued outbox updates)
  - `runOwnership` schema: `{ syncMode: 'owned' | 'mirrored', deviceId: string | null, deviceName: string | null, epoch: number }` on `runRow`, `runDetail`, `controlRoomRun`, plus optional `duplicateCollisionRunId?: string | null` on `runDetail`
  - `takeoverPreview`: `{ runId, state, workMode, ownerDeviceName, epoch, liveDeviceWarning, provenanceVerified, provenanceReason, models, customInstructions, pendingFeedback, pieceRetryGuidance: Array<{ pieceId, title, guidance }>, conflictGuidance }`
  - `takeoverRun`: `{ requestId, expectedEpoch, copilotAccountId, intent?: 'resume' | 'stop', clearGuidance?: boolean }`
  - `InstanceSettings`: adds `instanceId: string`, `deviceLabel: string`; `UpdateInstanceSettings`: adds optional `deviceLabel?: string` (1–64 chars)

- [ ] **Step 1: Write failing tests for Manifest v1/v2 parsing and metadata path/schema validation**

In `src/shared/artifacts.test.ts`, add cases verifying:
- `buildArtifactManifest` emits `schemaVersion: 2` with `workItems` and `runs` namespaces.
- `parseArtifactManifest` accepts both a v1 manifest (without `workItems`/`runs`) and a v2 manifest, and rejects `schemaVersion: 3` or extra root properties.
- `assertArtifactPath('work-items', 'work-items/42.json')` and `assertArtifactPath('runs', 'runs/run-abc_1.json')` pass, while `work-items/0.json`, `work-items/abc.json`, `work-items/42/nested.json`, `runs/../x.json`, and `runs/a/b.json` throw `TypeError`.

In `src/shared/branch-metadata.test.ts`, write tests asserting:
- `parseWorkItemBranchMetadata` accepts a valid work-item JSON matching expected `{ provider, repositoryId, workItemKey }` and rejects > 64 KiB payloads, extra unknown properties (like `accessToken` or `userId`), or mismatched `workItemKey`/`repositoryId`.
- `parseRunBranchSnapshot` accepts a full snapshot (with `ownership`, `config.customInstructions`, `revisions`, `pieces`, `sessions`, `reviewRounds`, `costCheckpoints`, `conflictStage`, `conflictAttempts`, `effects`, `activity` up to 100 items) and rejects > 512 KiB payloads, > 100 activity entries, extra unknown properties (like `copilotAccountId` or `connectionId`), or mismatched `runId`/`repositoryId`.

In `src/shared/api/schemas.test.ts`, add validation checks for `takeoverPreview`, `takeoverRun`, `runOwnership`, `issueRow.createdInFactory`, and `InstanceSettings.deviceLabel`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/shared/artifacts.test.ts src/shared/branch-metadata.test.ts src/shared/api/schemas.test.ts`
Expected: FAIL (`branch-metadata.js` missing, manifest v2 assertions fail).

- [ ] **Step 3: Implement shared schemas in `src/shared/artifacts.ts`, `src/shared/branch-metadata.ts`, `src/shared/api/schemas.ts`, and `src/shared/api/management-schemas.ts`**

Keep `src/shared/` strictly browser-safe (no `node:*` imports). Enforce `additionalProperties: false` on every object schema in `branch-metadata.ts` so local DB IDs or secrets can never pass validation.

- [ ] **Step 4: Run tests and type-check to verify they pass**

Run: `npx vitest run src/shared/artifacts.test.ts src/shared/branch-metadata.test.ts src/shared/api/schemas.test.ts && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/shared/artifacts.ts src/shared/artifacts.test.ts src/shared/branch-metadata.ts src/shared/branch-metadata.test.ts src/shared/api/schemas.ts src/shared/api/management-schemas.ts src/shared/api/schemas.test.ts
git commit -m "feat: add manifest v2 and cross-device branch metadata schemas"
```

---

### Task 2: Management Instance Identity (`factory_instance`) and Editable Device Label

**Files:**
- Create: `src/server/persistence/20261210120000-management-factory-instance.sql`
- Modify: `src/server/persistence/migrations.ts`
- Test: `src/server/persistence/migrations.test.ts`
- Create: `src/server/management/instance.ts`
- Test: `src/server/management/instance.test.ts`
- Modify: `src/server/management/settings.ts`
- Test: `src/server/management/settings.test.ts`

**Interfaces:**
- Consumes: `src/shared/api/management-schemas.ts` (`InstanceSettings`, `UpdateInstanceSettings`), `src/server/runs/instructions.ts` (`neutralizeGitHubText`).
- Produces (`src/server/management/instance.ts`):
  - `type FactoryInstanceIdentity = { instanceId: string; deviceLabel: string; createdAt: number; updatedAt: number }`
  - `sanitizeDeviceLabel(raw: string): string` (trims, strips control chars, neutralizes, bounds to 1–64 chars, falls back to `'Software Factory'`)
  - `createFactoryInstanceStore(db: SQLite.Database, options?: { defaultHostname?: () => string; newId?: () => string; now?: () => number })`:
    - `get(): FactoryInstanceIdentity` (lazily ensures singleton row on first call if absent)
    - `setDeviceLabel(label: string): FactoryInstanceIdentity` (validates 1–64 non-empty chars, updates `device_label` & `updated_at`)

- [ ] **Step 1: Write failing tests for migration 30, `createFactoryInstanceStore`, and `ManagementSettings` deviceLabel**

In `src/server/persistence/migrations.test.ts`, add a test verifying migration 30 creates `factory_instance` with `singleton = 1` CHECK constraint and upgrades cleanly from version 29.

In `src/server/management/instance.test.ts`, assert:
- First `get()` mints a UUID v4 `instanceId` and sanitizes `defaultHostname()` into `deviceLabel` (falling back to `'Software Factory'` on blank/control-only hostnames).
- Subsequent `get()` calls return the exact same `instanceId` without overwriting it.
- `setDeviceLabel('Alex-Laptop')` updates `deviceLabel` while keeping `instanceId` unchanged; empty/control-only labels throw `ApiFailure('INVALID_REQUEST')`.

In `src/server/management/settings.test.ts`, assert `read()` returns `instanceId` and `deviceLabel`, and `update()` with `deviceLabel: 'Work-Desktop'` persists the label and records a `DEVICE_LABEL_UPDATED` row in `management_audit`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/persistence/migrations.test.ts src/server/management/instance.test.ts src/server/management/settings.test.ts`
Expected: FAIL.

- [ ] **Step 3: Create migration 30, implement `src/server/management/instance.ts`, and wire into `src/server/management/settings.ts`**

Migration `20261210120000-management-factory-instance.sql` creates `factory_instance (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), instance_id TEXT NOT NULL CHECK (length(instance_id) BETWEEN 1 AND 128), device_label TEXT NOT NULL CHECK (length(device_label) BETWEEN 1 AND 64), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT`. Register as version 30 in `migrations.ts` and add `'factory_instance'` to `requiredTables`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/persistence/migrations.test.ts src/server/management/instance.test.ts src/server/management/settings.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/persistence/20261210120000-management-factory-instance.sql src/server/persistence/migrations.ts src/server/persistence/migrations.test.ts src/server/management/instance.ts src/server/management/instance.test.ts src/server/management/settings.ts src/server/management/settings.test.ts
git commit -m "feat: add persistent factory_instance identity and editable device label"
```

---

### Task 3: Repositories Metadata Persistence (`work_item_metadata`, `synced_artifact_blobs`, `artifact_metadata_outbox`)

**Files:**
- Create: `src/server/persistence/20261210120100-repositories-branch-metadata-sync.sql`
- Modify: `src/server/persistence/migrations.ts`
- Test: `src/server/persistence/migrations.test.ts`
- Create: `src/server/repositories/metadata-store.ts`
- Test: `src/server/repositories/metadata-store.test.ts`
- Modify: `src/server/repositories/artifact-branch-store.ts`
- Test: `src/server/repositories/artifact-branch-store.test.ts`

**Interfaces:**
- Consumes: `src/shared/branch-metadata.ts` (`WorkItemBranchMetadata`).
- Produces (`src/server/repositories/metadata-store.ts`):
  - `type MetadataEntityKind = 'work_item' | 'run'`
  - `type WorkItemMetadataRecord = { connectionId: string; workItemKey: string; userId: string; repoId: string; createdInFactory: boolean; origin: 'composer' | 'draft' | 'run_piece' | 'backfill'; issueUrl: string; title: string; createdByDeviceId: string | null; createdByDeviceName: string | null; draftMeta: { enhancedWithCopilot: boolean; visualEvidenceIncluded: boolean } | null; attachments: Array<{ repositoryPath: string; commitSha: string; mimeType: string; displayName: string }>; createdAt: number; updatedAt: number; remoteBlobSha: string | null }`
  - `type SyncedBlobRecord = { connectionId: string; repositoryPath: string; blobSha: string; commitSha: string; syncedAt: number }`
  - `type MetadataOutboxItem = { connectionId: string; entityKind: MetadataEntityKind; entityKey: string; userId: string; repositoryPath: string; targetVersion: number; attempts: number; lastErrorCode: string | null; nextAttemptAt: number; updatedAt: number }`
  - `createMetadataStore(db: SQLite.Database, now?: () => number)`:
    - `upsertWorkItem(input)` (monotonic `createdInFactory`: never downgrades `1` to `0`)
    - `getWorkItem(connectionId, workItemKey): WorkItemMetadataRecord | undefined`
    - `listWorkItemKeysCreatedInFactory(connectionId): Set<string>`
    - `listSyncedBlobs(connectionId): Map<string, SyncedBlobRecord>`
    - `recordSyncedBlobs(connectionId, commitSha, entries: Array<{ repositoryPath: string; blobSha: string }>): void`
    - `enqueueOutbox(input: { connectionId: string; userId: string; entityKind: MetadataEntityKind; entityKey: string; repositoryPath: string; targetVersion: number; readyAt?: number }): void`
    - `listDueOutbox(limitConnections?: number): Array<{ connectionId: string; userId: string; items: MetadataOutboxItem[] }>`
    - `completeOutbox(connectionId, published: Array<{ entityKind: MetadataEntityKind; entityKey: string; targetVersion: number }>): void` (deletes only rows whose `target_version <= published.targetVersion` so newer local mutations stay queued!)
    - `cancelOutbox(connectionId, entityKind, entityKey): void`
    - `deferOutbox(connectionId, keys: Array<{ entityKind: MetadataEntityKind; entityKey: string }>, errorCode: string, nextAttemptAt: number): void`
    - `pendingCount(connectionId): number`
- Produces (`src/server/repositories/artifact-branch-store.ts`):
  - `advanceHead(connectionId: string, patch: { commitSha: string; etag?: string | null; manifestVersion?: number }): ArtifactBranchRecord | undefined` (updates `last_factory_commit_sha`, `observed_head_sha`, `etag`, optional `manifest_version`, `last_verified_at`)

- [ ] **Step 1: Write failing tests for migration 31, `createMetadataStore`, and `advanceHead`**

In `src/server/persistence/migrations.test.ts`, assert migration 31 creates `work_item_metadata`, `synced_artifact_blobs`, and `artifact_metadata_outbox` + `artifact_metadata_outbox_due` index, while leaving `artifact_effects` untouched.

In `src/server/repositories/metadata-store.test.ts`, assert:
- `upsertWorkItem` preserves `createdInFactory: true` if a subsequent upsert passes `false`.
- `enqueueOutbox` coalesces repeated dirty marks on the same `(connectionId, entityKind, entityKey)` by taking `max(targetVersion)` and `min(readyAt)`.
- `completeOutbox` deletes rows at `targetVersion === 3`, but leaves a row untouched if a concurrent local edit bumped it to `targetVersion === 4` during flush.
- `recordSyncedBlobs` upserts `(connectionId, repositoryPath)` with latest `blobSha` and `commitSha`.

In `src/server/repositories/artifact-branch-store.test.ts`, assert `advanceHead` upgrades `manifestVersion` from 1 to 2 alongside advancing `lastFactoryCommitSha` and `observedHeadSha`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/persistence/migrations.test.ts src/server/repositories/metadata-store.test.ts src/server/repositories/artifact-branch-store.test.ts`
Expected: FAIL.

- [ ] **Step 3: Create migration 31, implement `metadata-store.ts`, and extend `artifact-branch-store.ts`**

Register migration 31 in `migrations.ts` and add the 3 tables + `artifact_metadata_outbox_due` index to `requiredTables`/`requiredIndexes`. Keep `artifact_effects` completely unchanged (per ADR 0018 isolation decision).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/persistence/migrations.test.ts src/server/repositories/metadata-store.test.ts src/server/repositories/artifact-branch-store.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/persistence/20261210120100-repositories-branch-metadata-sync.sql src/server/persistence/migrations.ts src/server/persistence/migrations.test.ts src/server/repositories/metadata-store.ts src/server/repositories/metadata-store.test.ts src/server/repositories/artifact-branch-store.ts src/server/repositories/artifact-branch-store.test.ts
git commit -m "feat: add work-item metadata, synced blob cache, and coalesced outbox tables"
```

---

### Task 4: GitHub Artifact Store — GraphQL `createCommitOnBranch`, Safe-Namespace Fast-Forward, and Delta Tree Reads

**Files:**
- Modify: `src/server/repositories/artifact-github.ts`
- Test: `src/server/repositories/artifact-github.test.ts`

**Interfaces:**
- Consumes: `src/shared/artifacts.ts` (`ArtifactManifest`, `buildArtifactManifest`, `parseArtifactManifest`, `assertArtifactPath`), `src/shared/branch-metadata.ts` (`parseWorkItemBranchMetadata`, `parseRunBranchSnapshot`, `WORK_ITEM_METADATA_MAX_BYTES`, `RUN_SNAPSHOT_MAX_BYTES`).
- Produces (methods added to `ArtifactGitHubService` in `src/server/repositories/artifact-github.ts`):
  - `putMetadataBatch(requester, connectionId, input: { files: Array<{ repositoryPath: string; bytes: Buffer }>; commitMessage: string; upgradeManifestIfV1?: boolean; onFastForward?: (delta: FastForwardDelta) => Promise<Array<{ repositoryPath: string; bytes: Buffer }> | null> }): Promise<{ commitSha: string; headEtag: string | null; blobs: Array<{ repositoryPath: string; blobSha: string }> }>`
  - `listMetadataTree(requester, connectionId, commitSha: string): Promise<Array<{ repositoryPath: string; blobSha: string; size: number }>>` (uses `GET /git/trees/<sha>?recursive=1`, falling back to individual `work-items` and `runs` subtree lookups if `truncated === true`)
  - `readBlobBySha(requester, connectionId, blobSha: string, maxBytes: number): Promise<Buffer | null>`
  - `checkRefHead(requester, connectionId): Promise<{ status: 'not_modified' } | { status: 'moved'; headSha: string; etag: string | null } | { status: 'missing' } | { status: 'unavailable' }>` (fast conditional ETag check used by periodic poller & pre-write ETag guard)
  - `inspectFileCommitProvenance(requester, connectionId, repositoryPath: string, ownerGithubId: string): Promise<{ verified: boolean; reason: 'verified_owner' | 'unsigned_commit' | 'different_author' | 'not_found' | 'provider_error'; commitSha: string | null; authorLogin: string | null }>` (calls `GET /repos/{owner}/{repo}/commits?path=<path>&per_page=1`)
  - Extended `inspectBranch(requester, connectionId)` returning `{ status: ArtifactBranchStatus; fastForwarded?: boolean; changedPaths?: string[] }` (or keeping `ArtifactBranchStatus` return and invoking an optional `onHeadAdvanced` hook—pick the cleaner non-breaking signature: keep `inspectBranch` returning `ArtifactBranchStatus` and add `inspectBranchWithDelta(requester, connectionId)` returning `{ status: ArtifactBranchStatus; headChanged: boolean; fastForwarded: boolean; headSha: string | null }`).

- [ ] **Step 1: Write failing tests in `src/server/repositories/artifact-github.test.ts`**

Add tests pinning:
1. **Manifest v1→v2 upgrade:** An existing v1 branch stays `ready` on `ensureBranch`/`inspectBranch`; first `putMetadataBatch` with `upgradeManifestIfV1: true` sends `manifest.json` (v2, preserving original `createdAt`) + `work-items/42.json` in one GraphQL `createCommitOnBranch` mutation and updates `artifact_branches.manifest_version = 2`.
2. **Safe-namespace fast-forward:** When `remote.sha !== lastFactoryCommitSha` and Compare API returns `status: 'ahead'` touching ONLY `work-items/42.json`, `runs/r1.json`, and an added `attachments/<uuid>.png` (all schema-valid and orphan-ancestry verified), `inspectBranchWithDelta` advances `last_factory_commit_sha = remote.sha`, stays `ready`, and reports `fastForwarded: true`.
3. **Review Focus #2 (Mixed commit halts in drift):** When Compare API shows a commit touching BOTH `runs/r1.json` AND `jobs/nightly.yaml` (or modifying/deleting an existing `attachments/<uuid>.png`, or adding an unknown root file `evil.txt`), `inspectBranchWithDelta` marks `state = 'drifted'` (`EXTERNAL_COMMITS_DETECTED`) and does NOT advance `last_factory_commit_sha`.
4. **CAS race retry in `putMetadataBatch`:** When `createCommitOnBranch` returns `expectedHeadOid` mismatch, `putMetadataBatch` runs safe-namespace fast-forward, invokes `onFastForward` to drop any superseded files, and retries `createCommitOnBranch` against the new `remote.sha` (up to 3 attempts).
5. **Truncated tree fallback & size cap (Review Focus #4):** `listMetadataTree` falls back to `work-items` and `runs` subtrees when root `recursive=1` returns `truncated: true`; `readBlobBySha` rejects blobs exceeding `maxBytes`.
6. **Lazy provenance check:** `inspectFileCommitProvenance` returns `{ verified: true, reason: 'verified_owner' }` ONLY when `commit.verification.verified === true && String(author.id) === ownerGithubId`, and returns `'unsigned_commit'` when `verified: false` even if `author.id === ownerGithubId`.

- [ ] **Step 2: Run test suite to verify it fails**

Run: `npx vitest run src/server/repositories/artifact-github.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement GraphQL `createCommitOnBranch`, safe-namespace fast-forward, delta tree reads, and provenance inspection in `src/server/repositories/artifact-github.ts`**

Expand `ALLOWED_ARTIFACT_ROOT_TREES` to `new Set(['attachments', 'work-items', 'runs', 'jobs', 'workers'])`. Keep `init_branch` on REST Git Data API (`parents: []`) and `putArtifact` (attachments) preserving existing `artifact_effects` guarantees (letting attachments also benefit from safe-namespace fast-forward when remote commits only touched `work-items/` or `runs/`). Classify Compare responses strictly: require `status === 'ahead'`, `base_commit.sha === record.lastFactoryCommitSha`, `total_commits <= 250`, and `files.length <= 300`; validate every changed metadata blob with `parseWorkItemBranchMetadata`/`parseRunBranchSnapshot` before advancing `last_factory_commit_sha`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/repositories/artifact-github.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/repositories/artifact-github.ts src/server/repositories/artifact-github.test.ts
git commit -m "feat: add GraphQL signed multi-file commits and safe-namespace fast-forward"
```

---

### Task 5: Work-Item Provenance Capture, Metadata Sync Service, Periodic ETag Poller & Issues UI

**Files:**
- Create: `src/server/repositories/metadata-sync.ts`
- Test: `src/server/repositories/metadata-sync.test.ts`
- Modify: `src/server/repositories/sync.ts`
- Test: `src/server/repositories/sync.test.ts`
- Modify: `src/server/identity/portal.ts`
- Test: `src/server/identity/portal.test.ts`
- Modify: `src/server/main.ts`
- Modify: `src/web/work/IssuesPage.svelte`
- Test: `src/web/work/WorkPages.test.ts`
- Modify: `src/web/settings/Management.svelte`
- Test: `src/web/settings/Management.test.ts`

**Interfaces:**
- Consumes: `createMetadataStore`, `ArtifactGitHubService`, `createFactoryInstanceStore`, `parseWorkItemBranchMetadata`.
- Produces (`src/server/repositories/metadata-sync.ts`):
  - `export interface MetadataSyncService`:
    - `recordCreatedWorkItem(requester: Requester, connection: RepositoryAccess, input: { workItemKey: string; issueUrl: string; title: string; origin: 'composer' | 'draft' | 'run_piece' | 'backfill'; createdAt: number; draftMeta?: { enhancedWithCopilot: boolean; visualEvidenceIncluded: boolean }; attachments?: WorkItemMetadataRecord['attachments'] }): void`
    - `enqueueWorkItemBackfill(): number` (backfills `work_item_metadata` + outbox from confirmed `attachment_batches` that have a published `issue_url` and no `work_item_metadata` row yet)
    - `enqueueRunSnapshot(connectionId: string, userId: string, runId: string, snapshotVersion: number, options?: { urgent?: boolean }): void`
    - `hydrateConnection(requester: Requester, connectionId: string, headSha: string): Promise<{ workItemsHydrated: number; runsHydrated: number; skippedInvalid: number }>`
    - `refreshConnection(requester: Requester, connectionId: string): Promise<void>` (runs read-only `inspectBranchWithDelta` and calls `hydrateConnection` when `headChanged`)
    - `flushDueOutbox(signal?: AbortSignal): Promise<void>`
    - `pollBranches(signal?: AbortSignal): Promise<void>` (runs conditional ETag `checkRefHead` on active/ready connections; zero primary quota on `304`, triggers `inspectBranchWithDelta` + `hydrateConnection` only on `moved`)
    - `start(): void` / `stop(): Promise<void>` (periodic 30s active / 120s idle ETag poller + 2s coalescing outbox flusher, cleanly drained on shutdown)
  - Optional `runSerializer` & `runHydrator` callbacks injected into `createMetadataSyncService` (wired in Phase 2 Tasks 7–8 so Phase 1 ships cleanly and independently testable for `work-items/`!).

- [ ] **Step 1: Write failing tests for `metadata-sync.ts`, `portal.ts` `createIssue` provenance, and UI badge/device label**

In `src/server/repositories/metadata-sync.test.ts`, assert:
- `recordCreatedWorkItem` persists `work_item_metadata` (`createdInFactory: true`), enqueues `work-items/42.json`, and `flushDueOutbox` publishes a single batch commit with `WorkItemBranchMetadata` JSON (and upgrades v1 manifest to v2).
- `hydrateConnection` diffs `listMetadataTree` against `synced_artifact_blobs`: fetches only new/changed `work-items/*.json` blobs, hydrates `work_item_metadata`, skips unchanged blobs on a second run (0 `readBlobBySha` calls), and skips malformed blobs without crashing.
- `pollBranches` calls `checkRefHead` (304 = 0 tree/blob calls) and triggers hydration when `status === 'moved'`.

In `src/server/identity/portal.test.ts`, assert creating an issue via `POST /api/connections/:id/issues` records `createdInFactory: true` so subsequent `GET /api/connections/:id/issues` returns `createdInFactory: true` on that row (even after clearing/refreshing snapshots or hydrating on a second instance).

In `src/web/work/WorkPages.test.ts`, assert IssuesPage displays the *"Created in Factory"* badge for issues with `createdInFactory: true` and supports filtering to Factory-created issues.

In `src/web/settings/Management.test.ts`, assert the Settings panel renders the current `deviceLabel` input and saves updated device names via `PUT /api/management/settings`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/repositories/metadata-sync.test.ts src/server/identity/portal.test.ts && npx vitest run --config vitest.ui.config.ts src/web/work/WorkPages.test.ts src/web/settings/Management.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `metadata-sync.ts`, wire `createIssue` + Sync annotation + periodic poller in `portal.ts` / `sync.ts` / `main.ts`, and update `IssuesPage.svelte` & `Management.svelte`**

Wire `sync.ts`'s `artifactBranchHooks` so explicit/background sync calls `inspectBranchWithDelta` and invokes `metadataSync.hydrateConnection` whenever `headChanged` (or on initial connect adoption). Annotate `IssueRow` in `sync.ts` using `metadataStore.listWorkItemKeysCreatedInFactory(connectionId)`. Ensure `portal.stop()` drains `metadataSync.stop()`.

- [ ] **Step 4: Run server + UI tests and type-check**

Run: `npx vitest run src/server/repositories/metadata-sync.test.ts src/server/repositories/sync.test.ts src/server/identity/portal.test.ts && npx vitest run --config vitest.ui.config.ts src/web/work/WorkPages.test.ts src/web/settings/Management.test.ts && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/repositories/metadata-sync.ts src/server/repositories/metadata-sync.test.ts src/server/repositories/sync.ts src/server/repositories/sync.test.ts src/server/identity/portal.ts src/server/identity/portal.test.ts src/server/main.ts src/web/work/IssuesPage.svelte src/web/work/WorkPages.test.ts src/web/settings/Management.svelte src/web/settings/Management.test.ts
git commit -m "feat: sync work-item provenance to artifact branch and surface Created in Factory UI"
```

---

## Phase 2 — Run Snapshot Publication, Startup Auto-Backfill & Cross-Device Read-Only Hydration

### Task 6: Runs Cross-Device Ownership Schema and Store Extensions

**Files:**
- Create: `src/server/persistence/20261210120200-runs-cross-device-ownership.sql`
- Modify: `src/server/persistence/migrations.ts`
- Test: `src/server/persistence/migrations.test.ts`
- Modify: `src/server/runs/types.ts`
- Modify: `src/server/persistence/run-store.ts`
- Test: `src/server/persistence/run-store.test.ts`

**Interfaces:**
- Consumes: `factory_instance` (`instanceId`, `deviceLabel`).
- Produces (`src/server/runs/types.ts`):
  - `type RunSyncMode = 'owned' | 'mirrored'`
  - Extends `RunRecord` with `syncMode: RunSyncMode`, `ownerDeviceId: string | null`, `ownerDeviceName: string | null`, `ownershipEpoch: number`, `snapshotVersion: number`, `remoteBlobSha: string | null`.
- Produces (`src/server/persistence/run-store.ts`):
  - `RequestKind = 'start' | 'plan_decision' | 'action' | 'stop' | 'takeover'`
  - `nextDue(at: number)` filters `sync_mode = 'owned'` so mirrored runs are NEVER polled by `engine.runNext()`.
  - `bumpSnapshotVersion(runId: string): number` (increments `snapshot_version` on owned runs)
  - `markSnapshotSynced(runId: string, remoteBlobSha: string): void`
  - `listRunsPendingBackfill(): Array<Pick<RunRecord, 'id' | 'requesterId' | 'connectionId' | 'snapshotVersion'>>` (owned runs with `remote_blob_sha IS NULL`)
  - `hydrateMirroredRun(input: HydratedRunBundle): 'inserted' | 'updated' | 'stepped_down' | 'ignored'` (atomic FK-ordered upsert across all 10 run tables; steps down an `owned` run if `remote.ownershipEpoch > local.ownershipEpoch`)
  - `claimTakeover(runId: string, patch: { ownerDeviceId: string; ownerDeviceName: string; ownershipEpoch: number; snapshotVersion: number; copilotAccountId: string; connectionGeneration: number; remoteBlobSha: string; intent: 'resume' | 'stop'; clearGuidance?: boolean; factoryManagedTransfer?: boolean }): RunRecord`
  - `stepDownToMirrored(runId: string, remote: HydratedRunBundle): RunRecord | undefined`
  - `collidingActiveRun(repoId: string, workItemKey: string, excludeRunId: string): RunRecord | undefined`

- [ ] **Step 1: Write failing tests for migration 32 and `run-store.ts` ownership/hydration methods**

In `src/server/persistence/migrations.test.ts`, assert migration 32:
- Adds `sync_mode`, `owner_device_id`, `owner_device_name`, `ownership_epoch`, `snapshot_version`, `remote_blob_sha` to `runs` (defaulting existing rows to `sync_mode = 'owned'`, `ownership_epoch = 1`, `snapshot_version = 1`).
- Updates `runs_due` to exclude `sync_mode = 'mirrored'`.
- **Review Focus #5:** Updates `one_active_run_per_issue` to `WHERE sync_mode = 'owned' AND state NOT IN ('stopping', 'completed', 'rejected', 'stopped', 'failed')` — verify SQLite permits simultaneously storing an active `owned` run and an active `mirrored` run (or a `stopping` owned run + active owned run) for the same `(repo_id, work_item_key)`, while still blocking two non-stopping `owned` active runs.
- Permits `kind = 'takeover'` in `run_requests`.

In `src/server/persistence/run-store.test.ts`, assert:
- `nextDue()` skips `sync_mode = 'mirrored'` runs even when `next_poll_at <= now`.
- `hydrateMirroredRun` inserts a full run + revisions + pieces + sessions + rounds + cost checkpoints + conflict stage/attempts + effects + activity in one transaction, ignores older `(epoch, snapshotVersion)`, and steps down a local `owned` run when `remote.ownershipEpoch > local.ownershipEpoch`.
- `claimTakeover` flips `sync_mode = 'owned'`, binds local `copilotAccountId` & `connectionGeneration`, converts any `in_flight` effects to `uncertain`, and handles `intent: 'stop'` and `clearGuidance: true`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/persistence/migrations.test.ts src/server/persistence/run-store.test.ts`
Expected: FAIL.

- [ ] **Step 3: Create migration 32, update `migrations.ts`, `types.ts`, and `run-store.ts`**

Rebuild `run_requests` table in migration 32 (matching the repository's existing `CREATE TABLE ..._next` pattern in `20261204204000-runs-conflict-stage.sql`) to widen `kind CHECK` to include `'takeover'`, and recreate `runs_due` and `one_active_run_per_issue` indexes with the new `WHERE` predicates.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/persistence/migrations.test.ts src/server/persistence/run-store.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/persistence/20261210120200-runs-cross-device-ownership.sql src/server/persistence/migrations.ts src/server/persistence/migrations.test.ts src/server/runs/types.ts src/server/persistence/run-store.ts src/server/persistence/run-store.test.ts
git commit -m "feat: add cross-device ownership, mirror mode, and takeover persistence for runs"
```

---

### Task 7: Run Snapshot Codec, Milestone Publisher Hooks, and Automatic Startup Backfill

**Files:**
- Create: `src/server/runs/snapshot-codec.ts`
- Test: `src/server/runs/snapshot-codec.test.ts`
- Modify: `src/server/runs/module.ts`
- Modify: `src/server/runs/engine.ts`
- Modify: `src/server/runs/commands.ts`
- Test: `src/server/runs/module.test.ts`

**Interfaces:**
- Consumes: `src/shared/branch-metadata.ts` (`RunBranchSnapshot`, `parseRunBranchSnapshot`, `RUN_SNAPSHOT_MAX_BYTES`, `RUN_SNAPSHOT_MAX_ACTIVITY`), `RunStore`, `RunEffects`, `FactoryInstanceIdentity`.
- Produces (`src/server/runs/snapshot-codec.ts`):
  - `serializeRunSnapshot(input: { run: RunRecord; revisions: RevisionRecord[]; pieces: PieceRecord[]; sessions: SessionRecord[]; rounds: RoundRecord[]; costCheckpoints: RunCostCheckpoint[]; conflictStage: ConflictStageRecord | null; conflictAttempts: ConflictAttemptRecord[]; effects: EffectRecord[]; activity: ActivityRecord[]; instance: FactoryInstanceIdentity; now: number }): { snapshot: RunBranchSnapshot; bytes: Buffer }`
  - Guarantees: allow-listed fields only (zero secrets, zero `userId`/`identityId`/`connectionId`/`copilotAccountId`), activity sliced to latest 100 entries, deterministic JSON serialization, trims older activity / non-essential details gracefully if approaching 512 KiB and enforces `bytes.length <= RUN_SNAPSHOT_MAX_BYTES`.
- Produces (on `createRuns` in `src/server/runs/module.ts`):
  - Optional `metadataSync` hook (`enqueueRunSnapshot(connectionId, userId, runId, snapshotVersion, { urgent })`) invoked after milestone transitions (start, plan revision/decision, run/piece state transitions, conflict attempts, owner actions, stop, merge) and throttled (60s) on routine usage/cost ticks; never triggered on no-op polls or mirrored runs. When a `work_item_metadata` row already exists for `run.workItemKey`, also refreshes its `runs[]` summary in the outbox (without creating new `work-items/` files for GitHub-native issues); when `phases/filing.ts` creates piece sub-issues on GitHub, records `origin: 'run_piece'` provenance.
  - `serializeRunForBranch(runId: string): { repositoryPath: string; bytes: Buffer; snapshotVersion: number } | null`
  - `enqueueStartupBackfill(): number` (enqueues all owned local runs with `remoteBlobSha === null` into `artifact_metadata_outbox`, called once on server startup after migrations).

- [ ] **Step 1: Write failing tests for `snapshot-codec.ts`, milestone enqueuing, and startup backfill**

In `src/server/runs/snapshot-codec.test.ts`, assert:
- Serialized JSON passes `parseRunBranchSnapshot`, preserves `customInstructions`, `pendingFeedback`, `retryGuidance`, `conflictAttempts`, `costCheckpoints`, and non-secret `effects`, and contains NONE of `requesterId`, `connectionId`, `identityId`, `copilotAccountId`, or `repoId`.
- Activity > 100 rows is truncated to the latest 100 entries in order.
- A round-trip through `parseRunBranchSnapshot` succeeds cleanly.

In `src/server/runs/module.test.ts`, assert:
- Starting a run, deciding a plan, transitioning run state, and completing a run enqueue urgent outbox updates; no-op poll ticks enqueue nothing; routine cost-only updates are coalesced to >= 60s.
- `enqueueStartupBackfill()` enqueues pre-existing local runs (`remoteBlobSha === null`) into the outbox and skips already-synced or mirrored runs.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/runs/snapshot-codec.test.ts src/server/runs/module.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `snapshot-codec.ts` and wire milestone hooks + `enqueueStartupBackfill` into `runs/module.ts`, `engine.ts`, and `commands.ts`**

Persist local SQLite transitions first (ADR 0005), bump `snapshot_version` on owned runs, and enqueue into `metadataSync` asynchronously.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/runs/snapshot-codec.test.ts src/server/runs/module.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/runs/snapshot-codec.ts src/server/runs/snapshot-codec.test.ts src/server/runs/module.ts src/server/runs/engine.ts src/server/runs/commands.ts src/server/runs/module.test.ts
git commit -m "feat: serialize run snapshots, publish milestones, and backfill existing runs on startup"
```

---

### Task 8: FK-Ordered Run Hydration, Mirrored Refresh, and Cross-Device Portal Views

**Files:**
- Create: `src/server/runs/snapshot-hydrator.ts`
- Test: `src/server/runs/snapshot-hydrator.test.ts`
- Modify: `src/server/runs/reads.ts`
- Modify: `src/server/runs/control-room.ts`
- Modify: `src/server/runs/commands.ts`
- Modify: `src/server/runs/module.ts`
- Modify: `src/server/identity/portal.ts`
- Test: `src/server/runs/reads.test.ts`
- Test: `src/server/identity/portal.test.ts`
- Modify: `src/web/runs/RunsPage.svelte`, `RunDetailPage.svelte`, `ActiveRuns.svelte`, `control-room-client.ts`
- Test: `src/web/runs/RunsPage.test.ts`, `RunDetailPage.test.ts`

**Interfaces:**
- Consumes: `parseRunBranchSnapshot`, `RunStore.hydrateMirroredRun`, `neutralizeGitHubText`, `MetadataSyncService`.
- Produces (`src/server/runs/snapshot-hydrator.ts`):
  - `hydrateRunBlob(input: { rawText: string; blobSha: string; connection: RepositoryAccess; requesterId: string; localInstanceId: string; store: RunStore }): 'inserted' | 'updated' | 'stepped_down' | 'ignored' | 'invalid'`
  - Re-binds local FKs (`requesterId`, `connection.id`, `connection.repoId`, `connection.identityId`, `connection.generation`, `copilotAccountId: ''`), neutralizes all free-text fields (`title`, `customInstructions`, `attentionNote`, `pendingFeedback`, `retryGuidance`, `feedback`, `activity.label`), maps any `in_flight` effect to `uncertain`, and delegates to `store.hydrateMirroredRun`.
- Produces (`src/server/runs/reads.ts` & `commands.ts` & `module.ts`):
  - `reads.list`, `reads.detail`, `reads.overview`, `insights` include hydrated `mirrored` runs alongside `owned` runs, exposing `ownership: { syncMode, deviceId, deviceName, epoch }` and `duplicateCollisionRunId`.
  - `commands` rejects mutating operations (`decide`, `act`, `stop`, `merge`) on `sync_mode = 'mirrored'` runs with `ApiFailure('RUN_MIRRORED')`.
  - `runs.refresh(requester, runId)` on a `mirrored` run invokes read-only `metadataSync.refreshConnection(requester, run.connectionId)` and returns updated `reads.detail` instead of calling `engine.refreshRun()`.
  - `capabilities` / `issueRows` recognizes active `mirrored` runs so Issues show the linked active run and block starting a duplicate run while a mirrored active run exists.

- [ ] **Step 1: Write failing tests for run hydration, mirrored refresh, read DTOs, and UI read-only indicators**

In `src/server/runs/snapshot-hydrator.test.ts`, assert:
- Valid `runs/<id>.json` hydrates all 10 tables with local FK re-binding, `syncMode: 'mirrored'`, neutralized strings, and `in_flight` effects mapped to `uncertain`.
- **Review Focus #4:** Oversized JSON, invalid schema, or wrong `repositoryId` returns `'invalid'` without touching SQLite.
- A newer remote `ownershipEpoch` on a locally owned run returns `'stepped_down'` and cancels pending local outbox work for that run.

In `src/server/runs/reads.test.ts` and `src/server/identity/portal.test.ts`, assert:
- Hydrated mirrored runs appear in Issues, Pull Requests, Runs, Run Detail, Overview, and Insights (including cost totals from hydrated `run_cost_checkpoints`).
- `POST /api/runs/:id/refresh` on a mirrored run refreshes from the artifact branch (read-only) without calling `engine.refreshRun()`.
- Mutating commands (`decide`, `act`, `stop`, `merge`) on a mirrored run return `409 RUN_MIRRORED`.

In `src/web/runs/RunsPage.test.ts` and `src/web/runs/RunDetailPage.test.ts`, assert mirrored active runs render the *"Active on `<deviceName>`"* badge and disable standard Approve/Retry/Merge/Stop controls.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/runs/snapshot-hydrator.test.ts src/server/runs/reads.test.ts && npx vitest run --config vitest.ui.config.ts src/web/runs/RunsPage.test.ts src/web/runs/RunDetailPage.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `snapshot-hydrator.ts`, wire `runSerializer`/`runHydrator` + startup backfill in `portal.ts`, update `reads.ts`/`commands.ts`/`module.ts`/`problems.ts`, and update Runs/Overview UI**

Add `RUN_MIRRORED: [409, 'Run is active on another device']`, `RUN_STATE_CHANGED: [409, 'Run state has changed on the artifact branch']`, and `TAKEOVER_UNAVAILABLE: [409, 'Run takeover is unavailable']` in `src/server/http/problems.ts`. Add a concise public-repo metadata visibility notice in the run-launch UI when the connected repository is public.

- [ ] **Step 4: Run tests and type-check**

Run: `npx vitest run src/server/runs/snapshot-hydrator.test.ts src/server/runs/reads.test.ts src/server/identity/portal.test.ts && npx vitest run --config vitest.ui.config.ts src/web/runs/RunsPage.test.ts src/web/runs/RunDetailPage.test.ts && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/runs/snapshot-hydrator.ts src/server/runs/snapshot-hydrator.test.ts src/server/runs/reads.ts src/server/runs/reads.test.ts src/server/runs/control-room.ts src/server/runs/commands.ts src/server/runs/module.ts src/server/http/problems.ts src/server/identity/portal.ts src/server/identity/portal.test.ts src/web/runs/RunsPage.svelte src/web/runs/RunDetailPage.svelte src/web/runs/ActiveRuns.svelte src/web/runs/control-room-client.ts src/web/runs/RunsPage.test.ts src/web/runs/RunDetailPage.test.ts
git commit -m "feat: hydrate cross-device run snapshots and surface mirrored runs across portal views"
```

---

## Phase 3 — Pre-Write ETag Guard, Explicit Run Takeover, Prior-Device Step-Down & Docs

### Task 9: Pre-Write ETag Guard and Automatic Prior-Device Step-Down

**Files:**
- Modify: `src/server/runs/engine.ts`
- Test: `src/server/runs/engine.test.ts`
- Modify: `src/server/runs/module.ts`
- Modify: `src/server/identity/portal.ts`
- Test: `src/server/identity/portal.test.ts`

**Interfaces:**
- Consumes: `ArtifactGitHubService.checkRefHead`, `MetadataSyncService.refreshConnection`.
- Produces (dependency on `createRunEngine` in `src/server/runs/engine.ts`):
  - Optional `verifyOwnershipBeforeWrite?: (run: RunRecord, signal?: AbortSignal) => Promise<'owned' | 'stepped_down'>`:
    - Runs conditional `If-None-Match` ref check when the run's connection has `artifact_branches.state === 'ready'`.
    - `304 Not Modified` → returns `'owned'` immediately (0 primary GitHub quota).
    - `200 OK` (moved) → calls `inspectBranchWithDelta` + `hydrateConnection`; if the run flipped to `sync_mode = 'mirrored'`, returns `'stepped_down'`.
    - Network/503/unavailable/drifted branch → logs bounded warning and returns `'owned'` (fail-open locally, preserving Anti-Goal #5).

- [ ] **Step 1: Write failing tests for pre-write ETag guard and step-down (Review Focus #3)**

In `src/server/runs/engine.test.ts`, add tests asserting:
- Before `engine.runNext()` executes a phase mutation (e.g., posting a comment or assigning Copilot) AND before `mergeRun()` executes `mergePull`, `verifyOwnershipBeforeWrite` is called.
- When `verifyOwnershipBeforeWrite` returns `'stepped_down'`, `engine.runNext()` aborts cleanly with **zero** GitHub mutations, and `mergeRun()` throws `ApiFailure('RUN_MIRRORED')` with **zero** merge calls.
- When the artifact branch endpoint returns 503/network error, the guard fails open and `engine.runNext()` / `mergeRun()` still proceeds normally.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/runs/engine.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `verifyOwnershipBeforeWrite` in `engine.ts` and wire in `module.ts` / `portal.ts`**

Call `verifyOwnershipBeforeWrite` right after opening run access in `runNext()` and at the start of `mergeRun()`. Ensure step-down also cancels any queued local outbox entry for that run.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/server/runs/engine.test.ts src/server/identity/portal.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/runs/engine.ts src/server/runs/engine.test.ts src/server/runs/module.ts src/server/identity/portal.ts src/server/identity/portal.test.ts
git commit -m "feat: add pre-write ETag ownership guard and automatic step-down on takeover"
```

---

### Task 10: Lazy Provenance Preview, Explicit Run Takeover (`resume` & `stop`), and Portal Takeover Modal

**Files:**
- Modify: `src/server/runs/commands.ts`
- Modify: `src/server/runs/module.ts`
- Modify: `src/server/http/portal-modules.ts`
- Modify: `src/server/http/routes.ts`
- Test: `src/server/http/routes.test.ts`
- Test: `src/server/runs/commands.test.ts`
- Test: `src/server/identity/portal.test.ts`
- Create: `src/web/runs/TakeoverDialog.svelte`
- Test: `src/web/runs/TakeoverDialog.test.ts`
- Modify: `src/web/runs/RunDetailPage.svelte`, `src/web/runs/run-api.ts`, `src/web/work/IssuesPage.svelte`
- Test: `src/web/runs/RunDetailPage.test.ts`

**Interfaces:**
- Consumes: `ArtifactGitHubService.inspectFileCommitProvenance`, `ArtifactGitHubService.putMetadataBatch`, `RunStore.claimTakeover`, `serializeRunSnapshot`, `parseRunBranchSnapshot`.
- Produces (HTTP routes in `src/server/http/routes.ts`):
  - `GET /api/runs/:id/takeover-preview` → `ApiDto<'takeoverPreview'>` (auth required; lazily reads latest remote `runs/<id>.json` + `inspectFileCommitProvenance` for `verified === true && author.id === ownerGithubId`; computes `liveDeviceWarning = (now - lastHeartbeatAt) < 5 * 60_000`; returns models + non-empty instructions/feedback/guidance for explicit review).
  - `POST /api/runs/:id/takeover` → `ApiDto<'runDetail'>` (auth + CSRF required; body `ApiDto<'takeoverRun'>`: `{ requestId, expectedEpoch, copilotAccountId, intent?: 'resume' | 'stop', clearGuidance?: boolean }`):
    1. Checks `run_requests` idempotency (`kind = 'takeover'`).
    2. Reads live remote `runs/<id>.json`; if terminal or `remote.ownership.epoch !== expectedEpoch`, hydrates latest and returns `409 RUN_STATE_CHANGED`.
    3. Commits updated `runs/<id>.json` via `createCommitOnBranch` CAS with `epoch = expectedEpoch + 1`, `owner = localInstance`, optional `clearGuidance`, and `state = 'stopping'` when `intent === 'stop'`.
    4. Atomically calls `store.claimTakeover(...)`, schedules immediate engine reconciliation tick, and returns updated `runDetail`.
    5. For `workMode === 'factory_managed'` with `intent === 'resume'`, retires remote local-session rows and transitions to `needs_attention` (`LOCAL_SESSION_TRANSFERRED`).
- Produces (`src/web/runs/TakeoverDialog.svelte`):
  - Confirmation modal triggered from `RunDetailPage.svelte` displaying: owning device name, current state/models, live-device warning banner (if `liveDeviceWarning`), tamper/unverified-provenance warning banner (if `!provenanceVerified`), all non-empty `customInstructions` / `pendingFeedback` / `retryGuidance` / conflict guidance with a *"Clear instructions and feedback on takeover"* checkbox, Copilot account selector, and **Take over run** confirm button.
  - Duplicate-run collision banner on `RunDetailPage.svelte` and `IssuesPage.svelte` offering **Stop local run** and **Stop remote run** (`intent: 'stop'`).

- [ ] **Step 1: Write failing tests for takeover preview, takeover execution, Review Focus #1 & #5, and `TakeoverDialog.svelte`**

In `src/server/runs/commands.test.ts` and `src/server/identity/portal.test.ts`, assert:
- **Review Focus #1 (Spoofed unsigned commit):** `GET /api/runs/:id/takeover-preview` returns `provenanceVerified: false, provenanceReason: 'unsigned_commit'` when `GET /commits?path=runs/<id>.json&per_page=1` has `verified: false` (even when `author.id === ownerGithubId`), and `provenanceVerified: true` when `verified: true && author.id === ownerGithubId`.
- `POST /api/runs/:id/takeover` bumps `ownershipEpoch`, commits via `createCommitOnBranch`, flips local `sync_mode = 'owned'`, replays idempotently on repeated `requestId`, returns `409 RUN_STATE_CHANGED` on stale `expectedEpoch`, clears guidance when `clearGuidance: true`, and transitions `factory_managed` runs to `needs_attention` (`LOCAL_SESSION_TRANSFERRED`).
- **Review Focus #5 (Non-deadlocking duplicate collision):** With active `owned` run `R2` and colliding active `mirrored` run `R1` on the same issue, `POST /api/runs/:r1/takeover` with `intent: 'stop'` succeeds without violating `one_active_run_per_issue`, leaving `R2` active and setting `R1` to `stopping` at `epoch + 1`.

In `src/web/runs/TakeoverDialog.test.ts`, assert the dialog displays `liveDeviceWarning`, `!provenanceVerified` warning, `customInstructions`/feedback preview, and sends `clearGuidance: true` when the checkbox is checked.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/runs/commands.test.ts src/server/http/routes.test.ts src/server/identity/portal.test.ts && npx vitest run --config vitest.ui.config.ts src/web/runs/TakeoverDialog.test.ts src/web/runs/RunDetailPage.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement takeover endpoints, service logic, `TakeoverDialog.svelte`, and collision banner**

Wire `takeoverPreview` and `takeover` through `PortalModules['runs']`, `routes.ts`, and `run-api.ts`.

- [ ] **Step 4: Run tests and type-check**

Run: `npx vitest run src/server/runs/commands.test.ts src/server/http/routes.test.ts src/server/identity/portal.test.ts && npx vitest run --config vitest.ui.config.ts src/web/runs/TakeoverDialog.test.ts src/web/runs/RunDetailPage.test.ts && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/runs/commands.ts src/server/runs/commands.test.ts src/server/runs/module.ts src/server/http/portal-modules.ts src/server/http/routes.ts src/server/http/routes.test.ts src/server/identity/portal.ts src/server/identity/portal.test.ts src/web/runs/TakeoverDialog.svelte src/web/runs/TakeoverDialog.test.ts src/web/runs/RunDetailPage.svelte src/web/runs/RunDetailPage.test.ts src/web/runs/run-api.ts src/web/work/IssuesPage.svelte
git commit -m "feat: add lazy provenance preview, explicit run takeover, and collision resolution UI"
```

---

### Task 11: `.containerignore`, Glossary, Architecture Docs, Diagrams, and Full Verification Gate

**Files:**
- Modify: `.containerignore`
- Modify: `GLOSSARY.md`
- Modify: `docs/architecture/README.md`
- Modify: `docs/architecture/data-model.md`
- Modify: `docs/architecture/threat-model.md`
- Modify: `docs/architecture/diagrams/c3a-factory-server-components.md`
- Modify: `docs/architecture/diagrams/s2-connect-a-repository-and-sync.md`
- Modify: `docs/architecture/diagrams/t1-trust-boundaries-and-data-flows.md`
- Modify: `src/web/AppShell.e2e.test.ts`

**Interfaces:**
- Consumes: All files added/modified in Tasks 1–10.
- Produces: Synchronized container allowlist, glossary terms (*device identity*, *mirrored run*, *run takeover*, *ownership epoch*), updated data model / threat model / Mermaid diagrams, and passing end-to-end verification.

- [ ] **Step 1: Add every new file under `src/` to `.containerignore` allowlist**

Verify every created file (`src/shared/branch-metadata.ts`, `src/server/management/instance.ts`, `src/server/repositories/metadata-store.ts`, `src/server/repositories/metadata-sync.ts`, `src/server/runs/snapshot-codec.ts`, `src/server/runs/snapshot-hydrator.ts`, `src/web/runs/TakeoverDialog.svelte`, migrations 30–32, and all new `.test.ts` files) has its `!path` entry in `.containerignore`.

- [ ] **Step 2: Update `GLOSSARY.md`, `docs/architecture/{README,data-model,threat-model}.md`, and Mermaid diagrams**

Document `factory_instance`, `work_item_metadata`, `synced_artifact_blobs`, `artifact_metadata_outbox`, `runs` cross-device columns, GraphQL `createCommitOnBranch` signed provenance, public-repo visibility, and safe-namespace fast-forward vs. strict drift boundary.

- [ ] **Step 3: Add Playwright E2E coverage in `src/web/AppShell.e2e.test.ts`**

Add an E2E test verifying the cross-device/reinstall flow: a hydrated Factory-created work item displays the *"Created in Factory"* badge, its hydrated mirrored active run displays *"Active on `<device>`"*, and clicking **Take over** opens the confirmation modal, submits `POST /api/runs/:id/takeover`, and transitions the run to owned locally.

- [ ] **Step 4: Run the full verification suite on Node 24.22.3**

Run:
1. `node -v` (confirm `v24.22.3`)
2. `npm run check`
3. `npm run coverage` (confirm >= 95% lines/statements/branches/functions on both server and UI)
4. `npm run build`
5. `npm run test:browser`

Expected: All commands exit 0 with zero warnings/errors and all coverage thresholds green.

- [ ] **Step 5: Commit**

```bash
git add .containerignore GLOSSARY.md docs/architecture/ src/web/AppShell.e2e.test.ts
git commit -m "docs: update containerignore, glossary, architecture docs, and E2E for branch metadata sync"
```
