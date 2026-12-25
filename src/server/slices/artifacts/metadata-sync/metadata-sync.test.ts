import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { context, logs, SpanStatusCode, trace } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { InMemorySpanExporter, SimpleSpanProcessor, StackContextManager, TracerProvider } from '@opentelemetry/sdk-trace';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ARTIFACT_MANIFEST_PATH, buildArtifactManifest, RUN_METADATA_SCHEMA_PATH, WORK_ITEM_METADATA_SCHEMA_PATH } from '../../../../shared/slices/artifacts/manifest.js';
import { getBranchMetadataSchemaArtifacts, parseWorkItemBranchMetadata, WORK_ITEM_METADATA_MAX_BYTES, type RunBranchSnapshot, type WorkItemBranchMetadata } from '../../../../shared/slices/artifacts/branch-metadata.js';
import * as branchMetadata from '../../../../shared/slices/artifacts/branch-metadata.js';
import type { RepositoryAccess } from '../../repositories/types.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { createFactoryInstanceStore } from '../../settings/instance.js';
import { openMigratedFileTestDb } from '../../../core/persistence/test-db.test-helper.js';
import { openDatabase } from '../../../core/persistence/open.js';
import { createArtifactBranchStore } from '../branch-store.js';
import { createArtifactEffectStore } from '../effect-store.js';
import { createArtifactGitHubService } from '../github/service.js';
import type { ArtifactGitHubService, PutMetadataBatchInput } from '../github/types.js';
import { createMetadataStore } from '../metadata-store.js';
import { createMetadataSyncService } from './service.js';

const requester = { id: 'user-1' };
const sha = (hex: string) => hex.repeat(40);
const gitBlob = (bytes: Buffer) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

const connection: RepositoryAccess = {
  id: 'conn-1',
  repoId: 'repo-1',
  generation: 1,
  grantId: 'grant-1',
  provider: 'github',
  repositoryId: '123456',
  scope: '999',
  target: { host: 'github.com', scope: 'octo', project: null, name: 'widgets' },
};

let root: string;
let db: ReturnType<typeof openDatabase>;
let clock: number;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'factory-metadata-sync-'));
  db = openMigratedFileTestDb(join(root, 'db.sqlite'));
  db.exec(`
    INSERT INTO users VALUES ('user-1');
    INSERT INTO identities (id, user_id, provider, issuer, subject)
      VALUES ('ident-1', 'user-1', 'github', 'github.com', '999');
    INSERT INTO repositories (id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url)
      VALUES ('repo-1', 'github', 'github.com', '999', '123456', 'https://github.com/octo/widgets');
    INSERT INTO repo_connections (id, repo_id, user_id, identity_id, connected_at)
      VALUES ('conn-1', 'repo-1', 'user-1', 'ident-1', 1000);
  `);
  clock = 1_800_000_000_000;
});

afterEach(() => {
  vi.useRealTimers();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

function makeArtifactsMock(overrides: Partial<ArtifactGitHubService> = {}): ArtifactGitHubService {
  return {
    getBranchStatus: vi.fn(),
    ensureBranch: vi.fn(),
    inspectBranch: vi.fn(),
    inspectBranchWithDelta: vi.fn(),
    syncBranch: vi.fn(),
    hasArtifactWrite: vi.fn(),
    unsettledJobDefinition: vi.fn(),
    checkJobCreation: vi.fn(),
    getDriftDiff: vi.fn(),
    acknowledgeDrift: vi.fn(),
    putArtifact: vi.fn(),
    commitArtifacts: vi.fn(),
    putMetadataBatch: vi.fn(),
    listNamespaceTree: vi.fn(),
    listMetadataTree: vi.fn(),
    readBlobBySha: vi.fn(),
    checkRefHead: vi.fn(),
    isFormatOutdated: vi.fn(),
    inspectFileCommitProvenance: vi.fn(),
    readArtifactBlob: vi.fn(),
    recheckEffect: vi.fn(),
    abandonEffect: vi.fn(),
    abandonAttachmentBatch: vi.fn(),
    ...overrides,
  };
}

const sampleSnapshot: RunBranchSnapshot = {
  schemaVersion: 1,
  kind: 'software-factory-run',
  runId: 'run-42',
  provider: 'github',
  repository: { repositoryId: '123456', owner: 'octo', name: 'widgets', defaultBranch: 'main' },
  ownership: {
    deviceId: 'dev-1',
    deviceName: 'Desktop',
    epoch: 1,
    claimedAt: '2026-12-10T10:00:00.000Z',
    lastHeartbeatAt: '2026-12-10T10:00:00.000Z',
  },
  snapshotVersion: 1,
  updatedAt: '2026-12-10T10:00:00.000Z',
  createdAt: '2026-12-10T10:00:00.000Z',
  requester: { login: 'octo', githubId: '999' },
  workItem: { key: '42', parentIssueNumber: 42, title: 'Feature', issueUrl: 'https://github.com/octo/widgets/issues/42' },
  config: {
    workMode: 'github_managed',
    customInstructions: null,
    planner: { model: 'claude-opus-4.6', reasoningEffort: null },
    implementer: { model: 'gpt-5.3-codex', reasoningEffort: null },
    reviewer: { model: 'claude-sonnet-4.6', reasoningEffort: null, sameFamily: false },
    merger: { model: 'gpt-5.3-codex', reasoningEffort: null },
    conflictLimits: { maxAttempts: 3, timeoutMs: 60_000 },
  },
  status: {
    state: 'working',
    resumeState: null,
    attentionCode: null,
    attentionNote: null,
    pendingFeedback: null,
    planCorrectionUsed: false,
    pull: null,
  },
  revisions: [],
  pieces: [],
  sessions: [],
  reviewRounds: [],
  costCheckpoints: [],
  conflictStage: null,
  conflictAttempts: [],
  effects: [],
  activity: [],
};

function seedReadyBranch(manifestVersion = 1, commitSha = sha('a')) {
  const branches = createArtifactBranchStore(db, () => clock);
  branches.ensureRecord({
    connectionId: 'conn-1',
    userId: 'user-1',
    host: 'github.com',
    ownerAlias: 'octo',
  });
  branches.markReady('conn-1', {
    rootCommitSha: commitSha,
    lastFactoryCommitSha: commitSha,
    observedHeadSha: commitSha,
    etag: '"etag-1"',
  });
  db.prepare('UPDATE artifact_branches SET manifest_version = ? WHERE connection_id = ?')
    .run(manifestVersion, 'conn-1');
  return branches;
}

it('records created work items, flushes a coalesced batch commit with v1->v2 manifest upgrade, and excludes manifest.json from synced_artifact_blobs', async () => {
  const branches = seedReadyBranch(1, sha('a'));
  branches.markHydrated('conn-1', sha('a'));
  const metadata = createMetadataStore(db, () => clock);
  const instance = createFactoryInstanceStore(db, {
    defaultHostname: () => 'Alex-Desktop',
    newId: () => 'device-uuid-1',
    now: () => clock,
  });

  const capturedInputs: PutMetadataBatchInput[] = [];
  const commit2 = sha('b');
  const artifacts = makeArtifactsMock({
    putMetadataBatch: vi.fn(async (_req: unknown, _connId: string, input: PutMetadataBatchInput) => {
      capturedInputs.push(input);
      const manifestBlob = gitBlob(Buffer.from('{"schemaVersion":2}\n', 'utf8'));
      return {
        commitSha: commit2,
        headEtag: '"etag-2"',
        blobs: [
          ...(input.upgradeManifestIfV1 ? [{ repositoryPath: ARTIFACT_MANIFEST_PATH, blobSha: manifestBlob }] : []),
          ...input.files.map((file) => ({
            repositoryPath: file.repositoryPath,
            blobSha: gitBlob(file.bytes),
          })),
        ],
      };
    }),
  });

  const sync = createMetadataSyncService({
    db,
    metadata,
    branches,
    artifacts,
    instance,
    resolveConnection: (id, req) => (id === 'conn-1' && req.id === 'user-1' ? connection : undefined),
    resolveOwnerAlias: async () => ({ ownerAlias: 'octo' }),
    now: () => clock,
  });

  sync.recordCreatedWorkItem(requester, connection, {
    workItemKey: '42',
    issueUrl: 'https://github.com/octo/widgets/issues/42',
    title: 'Add branch metadata sync',
    origin: 'composer',
    createdAt: clock,
    draftMeta: { enhancedWithCopilot: true, visualEvidenceIncluded: false },
    attachments: [{
      repositoryPath: 'attachments/550e8400-e29b-41d4-a716-446655440000.png',
      commitSha: sha('c'),
      mimeType: 'image/png',
      displayName: 'before.png',
    }],
  });

  expect(metadata.getWorkItem('conn-1', '42')).toMatchObject({
    createdInFactory: true,
    origin: 'composer',
    title: 'Add branch metadata sync',
    createdByDeviceId: 'device-uuid-1',
    createdByDeviceName: 'Alex-Desktop',
  });
  expect(metadata.pendingCount('conn-1')).toBe(1);

  await sync.flushDueOutbox();

  expect(capturedInputs).toHaveLength(1);
  expect(capturedInputs[0]?.upgradeManifestIfV1).toBe(true);
  expect(capturedInputs[0]?.files).toHaveLength(1);
  expect(capturedInputs[0]?.files[0]?.repositoryPath).toBe('work-items/42.json');

  const rawText = capturedInputs[0]!.files[0]!.bytes.toString('utf8');
  const parsed = parseWorkItemBranchMetadata(rawText, {
    provider: 'github',
    repositoryId: '123456',
    workItemKey: '42',
  });
  expect(parsed).toMatchObject({
    schemaVersion: 1,
    kind: 'software-factory-work-item',
    workItemKey: '42',
    createdInFactory: true,
    origin: 'composer',
    createdBy: { ownerAlias: 'octo', deviceId: 'device-uuid-1', deviceName: 'Alex-Desktop' },
    draft: { enhancedWithCopilot: true, visualEvidenceIncluded: false },
    attachments: [{
      repositoryPath: 'attachments/550e8400-e29b-41d4-a716-446655440000.png',
      commitSha: sha('c'),
      mimeType: 'image/png',
      displayName: 'before.png',
    }],
  });

  expect(metadata.pendingCount('conn-1')).toBe(0);
  const syncedBlobs = metadata.listSyncedBlobs('conn-1');
  expect(syncedBlobs.has(ARTIFACT_MANIFEST_PATH)).toBe(false);
  expect(syncedBlobs.get('work-items/42.json')).toMatchObject({
    commitSha: commit2,
    blobSha: gitBlob(capturedInputs[0]!.files[0]!.bytes),
  });
  expect(metadata.getWorkItem('conn-1', '42')?.remoteBlobSha).toBe(gitBlob(capturedInputs[0]!.files[0]!.bytes));
});

it('drains coalesced Classic Git checkpoints without a hosted connection and retains failed work', async () => {
  const branches = seedReadyBranch(1, sha('a'));
  const metadata = createMetadataStore(db, () => clock);
  const instance = createFactoryInstanceStore(db, { now: () => clock });
  const delivered: string[] = [];
  const sync = createMetadataSyncService({
    db, metadata, branches, instance, artifacts: makeArtifactsMock(), now: () => clock,
    resolveConnection: () => undefined,
    resolveOwnerAlias: async () => { throw new Error('Unexpected hosted connection'); },
    localCheckpointWriter: () => async (runId, version) => {
      if (runId === 'waiting') throw new ApiFailure('LOCAL_GIT_DRIFT');
      delivered.push(`${runId}:${version}`);
    },
  });
  sync.enqueueRunSnapshot('conn-1', 'user-1', 'first', 1);
  sync.enqueueRunSnapshot('conn-1', 'user-1', 'first', 3);
  sync.enqueueRunSnapshot('conn-1', 'user-1', 'waiting', 1);
  await sync.flushDueOutbox();
  expect(delivered).toEqual(['first:3']);
  expect(metadata.pendingCount('conn-1')).toBe(1);
});

it('never publishes hosted issue summaries over Classic Git issues or acknowledges interrupted checkpoints', async () => {
  const metadata = createMetadataStore(db, () => clock);
  const controller = new AbortController();
  const sync = createMetadataSyncService({
    db, metadata, branches: seedReadyBranch(1, sha('a')), instance: createFactoryInstanceStore(db, { now: () => clock }),
    artifacts: makeArtifactsMock(), now: () => clock, resolveConnection: () => undefined,
    resolveOwnerAlias: async () => { throw new Error('Unexpected hosted connection'); },
    localCheckpointWriter: () => async (runId) => {
      if (runId === 'first') controller.abort();
      else throw new Error('Storage offline');
    },
  });
  metadata.enqueueOutbox({ connectionId: 'conn-1', userId: 'user-1', entityKind: 'work_item',
    entityKey: '42', repositoryPath: 'work-items/42.json', targetVersion: 1, readyAt: clock });
  await sync.flushDueOutbox();
  expect(metadata.pendingCount('conn-1')).toBe(1);
  expect(metadata.listDueOutbox()).toEqual([]);
  sync.enqueueRunSnapshot('conn-1', 'user-1', 'first', 1);
  sync.enqueueRunSnapshot('conn-1', 'user-1', 'second', 2);
  await sync.flushDueOutbox(controller.signal);
  await expect(sync.flushDueOutbox()).rejects.toThrow('Storage offline');
  expect(metadata.listDueOutbox()[0]?.items).toMatchObject([{ entityKey: 'second', targetVersion: 2 }]);
});

it('completes outbox entries when the publisher reports an already matching blob', async () => {
  const head = sha('a');
  const branches = seedReadyBranch(2, head);
  branches.markHydrated('conn-1', head);
  const metadata = createMetadataStore(db, () => clock);
  const instance = createFactoryInstanceStore(db, { defaultHostname: () => 'Dev', newId: () => 'dev-1', now: () => clock });
  const artifacts = makeArtifactsMock({
    putMetadataBatch: vi.fn(async (_req: unknown, _conn: string, input: PutMetadataBatchInput) => ({
      commitSha: head,
      headEtag: '"etag-1"',
      blobs: input.files.map((file) => ({ repositoryPath: file.repositoryPath, blobSha: gitBlob(file.bytes) })),
    })),
  });
  const sync = createMetadataSyncService({
    db, metadata, branches, artifacts, instance,
    resolveConnection: (id) => id === 'conn-1' ? connection : undefined,
    resolveOwnerAlias: async () => ({ ownerAlias: 'octo' }),
    now: () => clock,
  });
  sync.recordCreatedWorkItem(requester, connection, {
    workItemKey: '42',
    issueUrl: 'https://github.com/octo/widgets/issues/42',
    title: 'Work item',
    origin: 'composer',
    createdAt: clock,
  });
  await sync.flushDueOutbox();
  expect(metadata.pendingCount('conn-1')).toBe(0);
  expect(metadata.listSyncedBlobs('conn-1').get('work-items/42.json')?.commitSha).toBe(head);
});

it('publishes metadata when the managed schema catalog contains only a subset of registered paths', async () => {
  const branches = seedReadyBranch(2, sha('a'));
  branches.markHydrated('conn-1', sha('a'));
  const metadata = createMetadataStore(db, () => clock);
  const instance = createFactoryInstanceStore(db, { defaultHostname: () => 'Dev', newId: () => 'dev-1', now: () => clock });
  const schemas = getBranchMetadataSchemaArtifacts();
  const putMetadataBatch = vi.fn(async (_req: unknown, _conn: string, input: PutMetadataBatchInput) => ({
    commitSha: sha('b'),
    headEtag: '"etag-2"',
    blobs: input.files.map((file) => ({ repositoryPath: file.repositoryPath, blobSha: gitBlob(file.bytes) })),
  }));
  const artifacts = makeArtifactsMock({ putMetadataBatch });
  const sync = createMetadataSyncService({
    db, metadata, branches, artifacts, instance,
    resolveConnection: (id) => id === 'conn-1' ? connection : undefined,
    resolveOwnerAlias: async () => ({ ownerAlias: 'octo' }),
    now: () => clock,
  });
  sync.recordCreatedWorkItem(requester, connection, {
    workItemKey: '42',
    issueUrl: 'https://github.com/octo/widgets/issues/42',
    title: 'Work item',
    origin: 'composer',
    createdAt: clock,
  });

  const catalogSpy = vi.spyOn(branchMetadata, 'getBranchMetadataSchemaArtifacts')
    .mockReturnValueOnce(schemas.slice(0, 1));
  try {
    await sync.flushDueOutbox();
  } finally {
    catalogSpy.mockRestore();
  }

  expect(putMetadataBatch).toHaveBeenCalledOnce();
  expect(metadata.pendingCount('conn-1')).toBe(0);
});

it('reserves schema and manifest capacity in metadata batches and defers when branch is degraded', async () => {
  const branches = seedReadyBranch(1, sha('a'));
  branches.markHydrated('conn-1', sha('a'));
  const metadata = createMetadataStore(db, () => clock);
  const instance = createFactoryInstanceStore(db, { defaultHostname: () => 'Dev', newId: () => 'dev-1', now: () => clock });
  const batchSizes: number[] = [];

  const artifacts = makeArtifactsMock({
    putMetadataBatch: vi.fn(async (_req: unknown, _connId: string, input: PutMetadataBatchInput) => {
      batchSizes.push(input.files.length);
      if (input.upgradeManifestIfV1) {
        branches.advanceHead('conn-1', { commitSha: sha('b'), manifestVersion: 2 });
      }
      return {
        commitSha: sha('b'),
        headEtag: '"etag-2"',
        blobs: input.files.map((f) => ({ repositoryPath: f.repositoryPath, blobSha: gitBlob(f.bytes) })),
      };
    }),
  });

  const sync = createMetadataSyncService({
    db,
    metadata,
    branches,
    artifacts,
    instance,
    resolveConnection: (id) => (id === 'conn-1' ? connection : undefined),
    resolveOwnerAlias: async () => ({ ownerAlias: 'octo' }),
    now: () => clock,
  });

  for (let i = 1; i <= 26; i += 1) {
    sync.recordCreatedWorkItem(requester, connection, {
      workItemKey: String(i),
      issueUrl: `https://github.com/octo/widgets/issues/${i}`,
      title: `Work item ${i}`,
      origin: 'composer',
      createdAt: clock,
    });
  }

  await sync.flushDueOutbox();
  expect(batchSizes).toEqual([22]);
  expect(metadata.pendingCount('conn-1')).toBe(4);

  // Mark branch drifted: next flush defers without calling putMetadataBatch.
  branches.markDrifted('conn-1', { reasonCode: 'EXTERNAL_COMMITS_DETECTED', observedHeadSha: sha('d') });
  await sync.flushDueOutbox();
  expect(batchSizes).toEqual([22]);
  expect(metadata.pendingCount('conn-1')).toBe(4);

  // Once ready again and backoff elapses, remaining 2 flush cleanly.
  branches.markReady('conn-1', { lastFactoryCommitSha: sha('b'), observedHeadSha: sha('b') });
  clock += 600_000;
  await sync.flushDueOutbox();
  expect(batchSizes).toEqual([22, 4]);
  expect(metadata.pendingCount('conn-1')).toBe(0);
});

it('hydrates only new or changed work-items blobs, skips unchanged blobs on second run, and skips malformed blobs safely', async () => {
  const branches = seedReadyBranch(2, sha('a'));
  const metadata = createMetadataStore(db, () => clock);
  const instance = createFactoryInstanceStore(db, { defaultHostname: () => 'Laptop', newId: () => 'dev-2', now: () => clock });

  const validMeta: WorkItemBranchMetadata = {
    schemaVersion: 1,
    kind: 'software-factory-work-item',
    provider: 'github',
    repositoryId: '123456',
    workItemKey: '42',
    issueUrl: 'https://github.com/octo/widgets/issues/42',
    title: 'Synced from desktop',
    createdInFactory: true,
    origin: 'composer',
    createdAt: '2026-12-10T10:00:00.000Z',
    updatedAt: '2026-12-10T10:05:00.000Z',
    createdBy: { ownerAlias: 'octo', deviceId: 'dev-1', deviceName: 'Alex-Desktop' },
    attachments: [],
    runs: [],
  };
  const validBytes = Buffer.from(JSON.stringify(validMeta), 'utf8');
  const validSha = gitBlob(validBytes);
  const badBytes = Buffer.from('{ "broken": true }', 'utf8');
  const badSha = gitBlob(badBytes);

  const blobs = new Map<string, Buffer>([
    [validSha, validBytes],
    [badSha, badBytes],
  ]);

  const readBlobBySha = vi.fn(async (_req: unknown, _connId: string, blobSha: string) => blobs.get(blobSha) ?? null);
  const listMetadataTree = vi.fn(async () => [
    { repositoryPath: 'work-items/42.json', blobSha: validSha, size: validBytes.length },
    { repositoryPath: 'work-items/99.json', blobSha: badSha, size: badBytes.length },
  ]);

  const artifacts = makeArtifactsMock({ listMetadataTree, readBlobBySha });
  const sync = createMetadataSyncService({
    db,
    metadata,
    branches,
    artifacts,
    instance,
    resolveConnection: (id) => (id === 'conn-1' ? connection : undefined),
    resolveOwnerAlias: async () => ({ ownerAlias: 'octo' }),
    now: () => clock,
  });

  branches.advanceHead('conn-1', { commitSha: sha('e') });
  const first = await sync.hydrateConnection(requester, 'conn-1', sha('e'));
  expect(first).toEqual({ workItemsHydrated: 1, runsHydrated: 0, skippedInvalid: 1 });
  expect(readBlobBySha).toHaveBeenCalledTimes(2);
  expect(metadata.getWorkItem('conn-1', '42')).toMatchObject({
    createdInFactory: true,
    title: 'Synced from desktop',
    createdByDeviceId: 'dev-1',
    createdByDeviceName: 'Alex-Desktop',
    remoteBlobSha: validSha,
  });
  expect(metadata.getWorkItem('conn-1', '99')).toBeUndefined();

  // Second run with only the valid blob present: 0 readBlobBySha calls.
  readBlobBySha.mockClear();
  listMetadataTree.mockResolvedValueOnce([
    { repositoryPath: 'work-items/42.json', blobSha: validSha, size: validBytes.length },
  ]);
  const second = await sync.hydrateConnection(requester, 'conn-1', sha('e'));
  expect(second).toEqual({ workItemsHydrated: 0, runsHydrated: 0, skippedInvalid: 0 });
  expect(readBlobBySha).not.toHaveBeenCalled();
});

it('validates sibling schemas before hydrating and never records them as metadata', async () => {
  const branches = seedReadyBranch(2, sha('a'));
  const metadata = createMetadataStore(db, () => clock);
  const instance = createFactoryInstanceStore(db, { defaultHostname: () => 'Laptop', newId: () => 'dev-2', now: () => clock });
  const schema = getBranchMetadataSchemaArtifacts().find((item) => item.repositoryPath === WORK_ITEM_METADATA_SCHEMA_PATH)!;
  const schemaObject = JSON.parse(Buffer.from(schema.bytes).toString('utf8')) as Record<string, unknown>;
  const reorderedSchemaBytes = Buffer.from(JSON.stringify(Object.fromEntries(
    Object.entries(schemaObject).reverse().map(([key, value]) => [
      key,
      key === 'properties' ? Object.fromEntries(Object.entries(value as object).reverse()) : value,
    ]),
  )));
  const validate = vi.fn(branchMetadata.compileBranchMetadataSchemaArtifact(schema.repositoryPath, reorderedSchemaBytes));
  const compile = vi.spyOn(branchMetadata, 'compileBranchMetadataSchemaArtifact').mockReturnValue(validate);
  const itemBytes = Buffer.from(JSON.stringify({
    schemaVersion: 1, kind: 'software-factory-work-item', provider: 'github', repositoryId: '123456',
    workItemKey: '42', issueUrl: 'https://github.com/octo/widgets/issues/42', title: 'Remote',
    createdInFactory: true, origin: 'composer', createdAt: '2026-12-10T10:00:00.000Z',
    updatedAt: '2026-12-10T10:00:00.000Z', createdBy: { ownerAlias: 'octo', deviceId: 'dev-1', deviceName: 'Desktop' },
    attachments: [], runs: [],
  } satisfies WorkItemBranchMetadata));
  const itemSha = gitBlob(itemBytes);
  let schemaBytes: Buffer | null = reorderedSchemaBytes;
  let schemaSize = schemaBytes.length;
  const artifacts = makeArtifactsMock({
    listMetadataTree: vi.fn(async () => [
      { repositoryPath: schema.repositoryPath, blobSha: sha('b'), size: schemaSize },
      { repositoryPath: 'work-items/42.json', blobSha: itemSha, size: itemBytes.length },
    ]),
    readBlobBySha: vi.fn(async (_req, _conn, blobSha) => blobSha === itemSha ? itemBytes : schemaBytes),
  });
  const sync = createMetadataSyncService({
    db, metadata, branches, artifacts, instance,
    resolveConnection: () => connection, resolveOwnerAlias: async () => ({ ownerAlias: 'octo' }), now: () => clock,
  });
  branches.advanceHead('conn-1', { commitSha: sha('c') });
  expect(await sync.hydrateConnection(requester, 'conn-1', sha('c')))
    .toEqual({ workItemsHydrated: 1, runsHydrated: 0, skippedInvalid: 0 });
  expect(metadata.listSyncedBlobs('conn-1').has(schema.repositoryPath)).toBe(false);
  expect(metadata.getWorkItem('conn-1', '42')?.title).toBe('Remote');
  expect(validate).toHaveBeenCalledWith(itemBytes.toString('utf8'));
  compile.mockRestore();

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  branches.advanceHead('conn-1', { commitSha: sha('d') });
  for (const invalid of [Buffer.from('{'), Buffer.from('{"type":"string"}'), null]) {
    schemaBytes = invalid;
    schemaSize = invalid?.length ?? 1;
    expect(await sync.hydrateConnection(requester, 'conn-1', sha('d')))
      .toEqual({ workItemsHydrated: 0, runsHydrated: 0, skippedInvalid: 1, schemaRejected: true });
    expect(branches.get('conn-1')?.lastHydratedCommitSha).toBe(sha('c'));
  }
  schemaSize = WORK_ITEM_METADATA_MAX_BYTES + 1;
  expect(await sync.hydrateConnection(requester, 'conn-1', sha('d')))
    .toEqual({ workItemsHydrated: 0, runsHydrated: 0, skippedInvalid: 1, schemaRejected: true });
  expect(branches.get('conn-1')?.lastHydratedCommitSha).toBe(sha('c'));
  schemaSize = 1;
  vi.mocked(artifacts.readBlobBySha).mockRejectedValueOnce(new Error('schema read unavailable'));
  expect(await sync.hydrateConnection(requester, 'conn-1', sha('d')))
    .toEqual({ workItemsHydrated: 0, runsHydrated: 0, skippedInvalid: 1, schemaRejected: true });
  expect(branches.get('conn-1')?.lastHydratedCommitSha).toBe(sha('c'));
  warn.mockRestore();
});

it('polls ready branches with conditional ETag: 304 makes 0 tree/blob calls, moved triggers inspectBranchWithDelta + hydrateConnection', async () => {
  const branches = seedReadyBranch(2, sha('a'));
  branches.markHydrated('conn-1', sha('a'));
  const metadata = createMetadataStore(db, () => clock);
  const instance = createFactoryInstanceStore(db, { defaultHostname: () => 'Laptop', newId: () => 'dev-2', now: () => clock });

  const workItemBytes = Buffer.from(JSON.stringify({
    schemaVersion: 1,
    kind: 'software-factory-work-item',
    provider: 'github',
    repositoryId: '123456',
    workItemKey: '7',
    issueUrl: 'https://github.com/octo/widgets/issues/7',
    title: 'From remote device',
    createdInFactory: true,
    origin: 'composer',
    createdAt: '2026-12-10T10:00:00.000Z',
    updatedAt: '2026-12-10T10:00:00.000Z',
    createdBy: { ownerAlias: 'octo', deviceId: 'dev-1', deviceName: 'Desktop' },
    attachments: [],
    runs: [],
  } satisfies WorkItemBranchMetadata), 'utf8');
  const workItemSha = gitBlob(workItemBytes);
  const head2 = sha('f');

  const checkRefHead = vi.fn()
    .mockResolvedValueOnce({ status: 'not_modified' as const })
    .mockResolvedValueOnce({ status: 'moved' as const, headSha: head2, etag: '"etag-2"' });
  const inspectBranchWithDelta = vi.fn(async () => ({
    status: {
      connectionId: 'conn-1',
      branchName: 'software-factory-artifacts-octo',
      ownerAlias: 'octo',
      state: 'ready' as const,
      reasonCode: null,
      rootCommitSha: sha('a'),
      lastFactoryCommitSha: head2,
      observedHeadSha: head2,
      lastVerifiedAt: new Date(clock).toISOString(),
    },
    headChanged: true,
    fastForwarded: true,
    headSha: head2,
  }));
  const listMetadataTree = vi.fn(async () => [
    { repositoryPath: 'work-items/7.json', blobSha: workItemSha, size: workItemBytes.length },
  ]);
  const readBlobBySha = vi.fn(async () => workItemBytes);

  const artifacts = makeArtifactsMock({
    checkRefHead,
    inspectBranchWithDelta,
    listMetadataTree,
    readBlobBySha,
  });

  const sync = createMetadataSyncService({
    db,
    metadata,
    branches,
    artifacts,
    instance,
    resolveConnection: (id) => (id === 'conn-1' ? connection : undefined),
    resolveOwnerAlias: async () => ({ ownerAlias: 'octo' }),
    now: () => clock,
  });

  // 1st poll: 304 Not Modified -> 0 inspect/tree/blob calls.
  await sync.pollBranches();
  expect(checkRefHead).toHaveBeenCalledTimes(1);
  expect(inspectBranchWithDelta).not.toHaveBeenCalled();
  expect(listMetadataTree).not.toHaveBeenCalled();
  expect(readBlobBySha).not.toHaveBeenCalled();

  // 2nd poll: moved -> inspectBranchWithDelta, which records the head, + hydrateConnection.
  branches.advanceHead('conn-1', { commitSha: head2 });
  await sync.pollBranches();
  expect(checkRefHead).toHaveBeenCalledTimes(2);
  expect(inspectBranchWithDelta).toHaveBeenCalledTimes(1);
  expect(listMetadataTree).toHaveBeenCalledWith(requester, 'conn-1', head2);
  expect(metadata.listWorkItemKeysCreatedInFactory('conn-1')).toEqual(new Set(['7']));
});

it('backfills work_item_metadata idempotently from published attachment_batches and supports optional run hooks', async () => {
  const branches = seedReadyBranch(2, sha('a'));
  const metadata = createMetadataStore(db, () => clock);
  const instance = createFactoryInstanceStore(db, { defaultHostname: () => 'Desktop', newId: () => 'dev-1', now: () => clock });

  db.prepare(`
    INSERT INTO attachment_batches (user_id, connection_id, batch_id, state, issue_url, created_at, updated_at)
    VALUES ('user-1', 'conn-1', 'batch-1', 'published', 'https://github.com/octo/widgets/issues/55', 1000, 2000)
  `).run();
  db.prepare(`
    INSERT INTO artifact_effects (
      id, user_id, connection_id, scope_id, namespace, operation, request_id, branch_name, repository_path,
      display_name, mime_type, size_bytes, content_digest, host, reference_url, blob_sha, commit_sha,
      attempts, state, evidence_kind, evidence_provider_ref, evidence_path, evidence_blob_sha, evidence_commit_sha,
      evidence_observed_at, reserved_at, updated_at
    ) VALUES (
      'eff-1', 'user-1', 'conn-1', 'batch-1', 'attachments', 'put_artifact', 'req-1',
      'software-factory-artifacts-octo', 'attachments/550e8400-e29b-41d4-a716-446655440000.png',
      'shot.png', 'image/png', 100, '${'1'.repeat(64)}', 'github.com',
      'https://github.com/octo/widgets/issues/55', '${sha('2')}', '${sha('3')}',
      1, 'confirmed', 'path_confirmed', 'software-factory-artifacts-octo',
      'attachments/550e8400-e29b-41d4-a716-446655440000.png', '${sha('2')}', '${sha('3')}', 1500, 1000, 1500
    )
  `).run();

  const runSerializer = vi.fn<() => RunBranchSnapshot | null>(() => null);
  const artifacts = makeArtifactsMock({
    listMetadataTree: async () => [],
    putMetadataBatch: vi.fn(async (_req: unknown, _connId: string, input: PutMetadataBatchInput) => ({
      commitSha: sha('b'),
      headEtag: '"etag-2"',
      blobs: input.files.map((f) => ({ repositoryPath: f.repositoryPath, blobSha: gitBlob(f.bytes) })),
    })),
  });

  const sync = createMetadataSyncService({
    db,
    metadata,
    branches,
    artifacts,
    instance,
    resolveConnection: (id) => (id === 'conn-1' ? connection : undefined),
    resolveOwnerAlias: async () => ({ ownerAlias: 'octo' }),
    runSerializer,
    now: () => clock,
  });

  expect(sync.enqueueWorkItemBackfill()).toBe(1);
  expect(sync.enqueueWorkItemBackfill()).toBe(0);
  expect(metadata.getWorkItem('conn-1', '55')).toMatchObject({
    createdInFactory: true,
    origin: 'backfill',
    attachments: [{
      repositoryPath: 'attachments/550e8400-e29b-41d4-a716-446655440000.png',
      commitSha: sha('3'),
      mimeType: 'image/png',
      displayName: 'shot.png',
    }],
  });

  // Run snapshot enqueue with urgent: false defers until low-cadence window, urgent: true brings it due now.
  sync.enqueueRunSnapshot('conn-1', 'user-1', 'run-1', 1, { urgent: false });
  expect(metadata.listDueOutbox().flatMap((g) => g.items).some((i) => i.entityKind === 'run')).toBe(false);
  sync.enqueueRunSnapshot('conn-1', 'user-1', 'run-1', 2, { urgent: true });
  expect(metadata.listDueOutbox().flatMap((g) => g.items).some((i) => i.entityKind === 'run')).toBe(true);

  await sync.flushDueOutbox();
  expect(runSerializer).toHaveBeenCalled();
  // Cancelled because runSerializer returned null, and work-item 55 was published.
  expect(metadata.pendingCount('conn-1')).toBe(0);
});

it('handles fast-forward retries post-lock, error deferral, run snapshot hooks, and start/stop timer lifecycle', async () => {
  const branches = seedReadyBranch(2, sha('a'));
  const metadata = createMetadataStore(db, () => clock);
  const instance = createFactoryInstanceStore(db, { defaultHostname: () => 'Desktop', newId: () => 'dev-1', now: () => clock });

  const remoteRunBytes = Buffer.from(JSON.stringify(sampleSnapshot), 'utf8');
  const remoteRunSha = gitBlob(remoteRunBytes);
  const runSchema = getBranchMetadataSchemaArtifacts().find((schema) => schema.namespace === 'runs')!;
  const runSchemaBytes = Buffer.concat([
    readFileSync(new URL('../v53-run-schema.test.json', import.meta.url)), Buffer.from('\r\n'),
  ]);
  const runSchemaSha = gitBlob(runSchemaBytes);
  const hydratedRuns: RunBranchSnapshot[] = [];
  let failOnce = true;

  const listMetadataTree = vi.fn(async () => [
    { repositoryPath: 'runs/run-42.json', blobSha: remoteRunSha, size: remoteRunBytes.length },
    { repositoryPath: runSchema.repositoryPath, blobSha: runSchemaSha, size: runSchemaBytes.length },
  ]);
  const readBlobBySha = vi.fn(async (_req, _conn, blobSha) => blobSha === runSchemaSha ? runSchemaBytes : remoteRunBytes);
  const putMetadataBatch = vi.fn(async (_req: unknown, _connId: string, input: PutMetadataBatchInput) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('transient network error');
    }
    const remaining = await input.onFastForward?.({
      previousHeadSha: sha('a'),
      newHeadSha: sha('d'),
      etag: '"etag-d"',
      changedPaths: ['runs/run-42.json'],
      manifestVersion: 2,
    });
    expect(remaining?.map((f) => f.repositoryPath)).toEqual(['work-items/10.json']);
    return {
      commitSha: sha('e'),
      headEtag: '"etag-e"',
      blobs: (remaining ?? []).map((f) => ({ repositoryPath: f.repositoryPath, blobSha: gitBlob(f.bytes) })),
    };
  });
  const checkRefHead = vi.fn(async () => ({ status: 'not_modified' as const }));

  const artifacts = makeArtifactsMock({
    putMetadataBatch,
    listMetadataTree,
    readBlobBySha,
    checkRefHead,
  });

  let active = true;
  const sync = createMetadataSyncService({
    db,
    metadata,
    branches,
    artifacts,
    instance,
    resolveConnection: (id) => (id === 'conn-1' ? connection : undefined),
    resolveOwnerAlias: async () => ({ ownerAlias: 'octo' }),
    runSerializer: () => sampleSnapshot,
    runHydrator: (_req, _conn, snapshot) => { hydratedRuns.push(snapshot); },
    hasActivePortalSession: () => active,
    outboxPollMs: 50,
    activeBranchPollMs: 100,
    idleBranchPollMs: 400,
    now: () => clock,
  });

  sync.recordCreatedWorkItem(requester, connection, {
    workItemKey: '10',
    issueUrl: 'https://github.com/octo/widgets/issues/10',
    title: 'Concurrent item',
    origin: 'composer',
    createdAt: clock,
  });
  sync.enqueueRunSnapshot('conn-1', 'user-1', 'run-42', 1, { urgent: true });

  // First flush fails -> deferred with backoff.
  await sync.flushDueOutbox();
  expect(metadata.pendingCount('conn-1')).toBe(2);

  // Advance past backoff: fast-forward drops overlapping runs/run-42.json, commits work-items/10.json, then hydrates runs/run-42.json post-lock.
  clock += 60_000;
  await sync.flushDueOutbox();
  expect(hydratedRuns).toHaveLength(1);
  expect(hydratedRuns[0]?.runId).toBe('run-42');
  expect(metadata.listSyncedBlobs('conn-1').has('runs/run-42.json')).toBe(true);
  expect(metadata.listSyncedBlobs('conn-1').has(runSchema.repositoryPath)).toBe(false);
  // work-items/10.json completed; runs/run-42.json was dropped by fast-forward and deferred with backoff (not immediately due).
  expect(metadata.pendingCount('conn-1')).toBe(1);
  expect(metadata.listDueOutbox()).toEqual([]);
  const deferredRow = db.prepare<[string, string], { attempts: number; last_error_code: string | null; next_attempt_at: number }>(
    "SELECT attempts, last_error_code, next_attempt_at FROM artifact_metadata_outbox WHERE connection_id = ? AND entity_key = ?",
  ).get('conn-1', 'run-42');
  expect(deferredRow).toMatchObject({
    last_error_code: 'FAST_FORWARD_CONFLICT',
  });
  expect(deferredRow!.next_attempt_at).toBeGreaterThan(clock);

  // Periodic start/stop lifecycle with active -> idle cadence transition.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  sync.start();
  sync.start(); // idempotent
  // Switch to idle before the 1st poll completes so the next scheduled poll uses idleBranchPollMs (400ms).
  active = false;
  await vi.advanceTimersByTimeAsync(110);
  expect(checkRefHead).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(200);
  // Idle cadence is 400ms, so no second poll yet at t=310ms.
  expect(checkRefHead).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(200);
  // By t=510ms (> 100ms + 400ms), the idle poll fires.
  expect(checkRefHead).toHaveBeenCalledTimes(2);
  await sync.stop();
  await sync.stop(); // idempotent
});

it('still hydrates remote blobs from fastForwardedHeadSha when putMetadataBatch throws after fast-forwarding', async () => {
  const branches = seedReadyBranch(2, sha('a'));
  branches.markHydrated('conn-1', sha('a'));
  const metadata = createMetadataStore(db, () => clock);
  const instance = createFactoryInstanceStore(db, { defaultHostname: () => 'Desktop', newId: () => 'dev-1', now: () => clock });

  const remoteWorkItemBytes = Buffer.from(JSON.stringify({
    schemaVersion: 1,
    kind: 'software-factory-work-item',
    provider: 'github',
    repositoryId: '123456',
    workItemKey: '88',
    issueUrl: 'https://github.com/octo/widgets/issues/88',
    title: 'Hydrated after failed CAS retry',
    createdInFactory: true,
    origin: 'composer',
    createdAt: '2026-12-10T10:00:00.000Z',
    updatedAt: '2026-12-10T10:00:00.000Z',
    createdBy: { ownerAlias: 'octo', deviceId: 'dev-2', deviceName: 'Laptop' },
    attachments: [],
    runs: [],
  } satisfies WorkItemBranchMetadata), 'utf8');
  const remoteWorkItemSha = gitBlob(remoteWorkItemBytes);
  const ffHead = sha('d');

  const listMetadataTree = vi.fn(async () => [
    { repositoryPath: 'work-items/88.json', blobSha: remoteWorkItemSha, size: remoteWorkItemBytes.length },
  ]);
  const readBlobBySha = vi.fn(async () => remoteWorkItemBytes);
  const putMetadataBatch = vi.fn(async (_req: unknown, _connId: string, input: PutMetadataBatchInput) => {
    branches.advanceHead('conn-1', { commitSha: ffHead, manifestVersion: 2 });
    await input.onFastForward?.({
      previousHeadSha: sha('a'),
      newHeadSha: ffHead,
      etag: '"etag-d"',
      changedPaths: ['work-items/88.json'],
      manifestVersion: 2,
    });
    throw new ApiFailure('ATTACHMENT_CONFLICT');
  });

  const artifacts = makeArtifactsMock({ putMetadataBatch, listMetadataTree, readBlobBySha });
  const sync = createMetadataSyncService({
    db,
    metadata,
    branches,
    artifacts,
    instance,
    resolveConnection: (id) => (id === 'conn-1' ? connection : undefined),
    resolveOwnerAlias: async () => ({ ownerAlias: 'octo' }),
    now: () => clock,
  });

  sync.recordCreatedWorkItem(requester, connection, {
    workItemKey: '10',
    issueUrl: 'https://github.com/octo/widgets/issues/10',
    title: 'Local item',
    origin: 'composer',
    createdAt: clock,
  });

  await sync.flushDueOutbox();

  expect(listMetadataTree).toHaveBeenCalledWith(requester, 'conn-1', ffHead);
  expect(metadata.getWorkItem('conn-1', '88')).toMatchObject({
    createdInFactory: true,
    title: 'Hydrated after failed CAS retry',
    remoteBlobSha: remoteWorkItemSha,
  });
  expect(metadata.listSyncedBlobs('conn-1').get('work-items/88.json')).toMatchObject({
    commitSha: ffHead,
    blobSha: remoteWorkItemSha,
  });
  expect(metadata.pendingCount('conn-1')).toBe(1);
  expect(metadata.listDueOutbox()).toEqual([]);
});

it('preserves concurrent local work-item updates when flushDueOutbox finishes', async () => {
  const branches = seedReadyBranch(2, sha('a'));
  branches.markHydrated('conn-1', sha('a'));
  const metadata = createMetadataStore(db, () => clock);
  const instance = createFactoryInstanceStore(db, { defaultHostname: () => 'Desktop', newId: () => 'dev-1', now: () => clock });

  const artifacts = makeArtifactsMock({
    putMetadataBatch: vi.fn(async (_req: unknown, _connId: string, input: PutMetadataBatchInput) => {
      // Simulate concurrent local updates while putMetadataBatch is in flight:
      // 1) Item 42 gets a newer updatedAt with updated title, draftMeta, and attachments.
      clock += 500;
      metadata.upsertWorkItem({
        connectionId: 'conn-1',
        workItemKey: '42',
        userId: 'user-1',
        repoId: 'repo-1',
        createdInFactory: true,
        origin: 'draft',
        issueUrl: 'https://github.com/octo/widgets/issues/42',
        title: 'Concurrently updated title',
        createdByDeviceId: 'dev-1',
        createdByDeviceName: 'Renamed-Desktop',
        draftMeta: { enhancedWithCopilot: true, visualEvidenceIncluded: true },
        attachments: [{
          repositoryPath: 'attachments/550e8400-e29b-41d4-a716-446655440000.png',
          commitSha: sha('c'),
          mimeType: 'image/png',
          displayName: 'fresh.png',
        }],
        createdAt: clock - 500,
        updatedAt: clock,
      });
      // 2) Item 43 changes title within the same updatedAt millisecond.
      const item43 = metadata.getWorkItem('conn-1', '43')!;
      metadata.upsertWorkItem({
        ...item43,
        title: 'Same-ms updated title',
      });
      return {
        commitSha: sha('b'),
        headEtag: '"etag-2"',
        blobs: input.files.map((file) => ({
          repositoryPath: file.repositoryPath,
          blobSha: gitBlob(file.bytes),
        })),
      };
    }),
  });

  const sync = createMetadataSyncService({
    db,
    metadata,
    branches,
    artifacts,
    instance,
    resolveConnection: (id) => (id === 'conn-1' ? connection : undefined),
    resolveOwnerAlias: async () => ({ ownerAlias: 'octo' }),
    now: () => clock,
  });

  sync.recordCreatedWorkItem(requester, connection, {
    workItemKey: '42',
    issueUrl: 'https://github.com/octo/widgets/issues/42',
    title: 'Initial title',
    origin: 'composer',
    createdAt: clock,
    draftMeta: { enhancedWithCopilot: false, visualEvidenceIncluded: false },
  });
  sync.recordCreatedWorkItem(requester, connection, {
    workItemKey: '43',
    issueUrl: 'https://github.com/octo/widgets/issues/43',
    title: 'Initial 43 title',
    origin: 'composer',
    createdAt: clock,
  });

  await sync.flushDueOutbox();

  // Item 42 keeps all newer fields and does NOT record the stale blob SHA.
  expect(metadata.getWorkItem('conn-1', '42')).toMatchObject({
    title: 'Concurrently updated title',
    origin: 'draft',
    createdByDeviceName: 'Renamed-Desktop',
    draftMeta: { enhancedWithCopilot: true, visualEvidenceIncluded: true },
    attachments: [{
      repositoryPath: 'attachments/550e8400-e29b-41d4-a716-446655440000.png',
      commitSha: sha('c'),
      mimeType: 'image/png',
      displayName: 'fresh.png',
    }],
    remoteBlobSha: null,
  });
  // Item 43 keeps its same-ms title update while recording remoteBlobSha cleanly.
  expect(metadata.getWorkItem('conn-1', '43')).toMatchObject({
    title: 'Same-ms updated title',
  });
  expect(metadata.getWorkItem('conn-1', '43')?.remoteBlobSha).toMatch(/^[0-9a-f]{40}$/);
});

it('pollBranches calls refreshConnection when checkRefHead reports missing so deleted branches transition to drifted', async () => {
  const branches = seedReadyBranch(2, sha('a'));
  const metadata = createMetadataStore(db, () => clock);
  const instance = createFactoryInstanceStore(db, { defaultHostname: () => 'Desktop', newId: () => 'dev-1', now: () => clock });

  const checkRefHead = vi.fn(async () => ({ status: 'missing' as const }));
  const inspectBranchWithDelta = vi.fn(async () => {
    branches.markDrifted('conn-1', { reasonCode: 'BRANCH_DELETED', observedHeadSha: null, etag: null });
    return {
      status: {
        connectionId: 'conn-1',
        branchName: 'software-factory-artifacts-octo',
        ownerAlias: 'octo',
        state: 'drifted' as const,
        reasonCode: 'BRANCH_DELETED' as const,
        rootCommitSha: sha('a'),
        lastFactoryCommitSha: sha('a'),
        observedHeadSha: null,
        lastVerifiedAt: new Date(clock).toISOString(),
      },
      headChanged: false,
      fastForwarded: false,
      headSha: null,
    };
  });
  const listMetadataTree = vi.fn();

  const artifacts = makeArtifactsMock({ checkRefHead, inspectBranchWithDelta, listMetadataTree });
  const sync = createMetadataSyncService({
    db,
    metadata,
    branches,
    artifacts,
    instance,
    resolveConnection: (id) => (id === 'conn-1' ? connection : undefined),
    resolveOwnerAlias: async () => ({ ownerAlias: 'octo' }),
    now: () => clock,
  });

  await sync.pollBranches();
  expect(checkRefHead).toHaveBeenCalledTimes(1);
  expect(inspectBranchWithDelta).toHaveBeenCalledTimes(1);
  expect(listMetadataTree).not.toHaveBeenCalled();
  expect(branches.get('conn-1')).toMatchObject({ state: 'drifted', reasonCode: 'BRANCH_DELETED' });

  // Subsequent poll no longer queries the drifted branch.
  await sync.pollBranches();
  expect(checkRefHead).toHaveBeenCalledTimes(1);
});

it('notifyWorkItemRunChanged enqueues work-items/<key>.json with updated runs[] for existing rows and ignores GitHub-native issues', async () => {
  const branches = seedReadyBranch(2, sha('a'));
  branches.markHydrated('conn-1', sha('a'));
  const metadata = createMetadataStore(db, () => clock);
  const instance = createFactoryInstanceStore(db, {
    defaultHostname: () => 'Desktop',
    newId: () => 'dev-1',
    now: () => clock,
  });

  let runsFor42: WorkItemBranchMetadata['runs'] = [];
  const flushedFiles: Array<{ repositoryPath: string; bytes: Buffer }> = [];
  let triggerConcurrentRunChange = false;

  const artifacts = makeArtifactsMock({
    putMetadataBatch: vi.fn(async (_req: unknown, _connId: string, input: PutMetadataBatchInput) => {
      flushedFiles.push(...input.files);
      if (triggerConcurrentRunChange) {
        triggerConcurrentRunChange = false;
        runsFor42 = [{
          runId: 'run-1',
          relation: 'parent',
          state: 'working',
          startedAt: '2026-12-10T10:00:00.000Z',
        }];
        sync.notifyWorkItemRunChanged('conn-1', 'user-1', '42');
      }
      branches.advanceHead('conn-1', { commitSha: sha('b') });
      return {
        commitSha: sha('b'),
        headEtag: '"etag-2"',
        blobs: input.files.map((file) => ({
          repositoryPath: file.repositoryPath,
          blobSha: gitBlob(file.bytes),
        })),
      };
    }),
  });

  const sync = createMetadataSyncService({
    db,
    metadata,
    branches,
    artifacts,
    instance,
    resolveConnection: (id) => (id === 'conn-1' ? connection : undefined),
    resolveOwnerAlias: async () => ({ ownerAlias: 'octo' }),
    listWorkItemRuns: (connId, workItemKey) => (connId === 'conn-1' && workItemKey === '42' ? runsFor42 : []),
    now: () => clock,
  });

  // 1. Seed and flush an existing Factory-created work item.
  sync.recordCreatedWorkItem(requester, connection, {
    workItemKey: '42',
    issueUrl: 'https://github.com/octo/widgets/issues/42',
    title: 'Tracked work item',
    origin: 'composer',
    createdAt: clock,
    draftMeta: { enhancedWithCopilot: true, visualEvidenceIncluded: false },
  });
  await sync.flushDueOutbox();
  expect(metadata.pendingCount('conn-1')).toBe(0);
  const initialRecord = metadata.getWorkItem('conn-1', '42')!;
  expect(initialRecord.remoteBlobSha).toMatch(/^[0-9a-f]{40}$/);

  // 2. Run starts in the same millisecond: notifyWorkItemRunChanged advances updatedAt monotonically and enqueues work-items/42.json.
  runsFor42 = [{
    runId: 'run-1',
    relation: 'parent',
    state: 'planning',
    startedAt: '2026-12-10T10:00:00.000Z',
  }];
  sync.notifyWorkItemRunChanged('conn-1', 'user-1', '42');

  const updatedRecord = metadata.getWorkItem('conn-1', '42')!;
  expect(updatedRecord.updatedAt).toBe(initialRecord.updatedAt + 1);
  expect(updatedRecord.draftMeta).toEqual({ enhancedWithCopilot: true, visualEvidenceIncluded: false });
  expect(updatedRecord.createdByDeviceId).toBe('dev-1');
  expect(updatedRecord.remoteBlobSha).toBe(initialRecord.remoteBlobSha);
  expect(metadata.listDueOutbox()).toEqual([
    expect.objectContaining({
      connectionId: 'conn-1',
      items: [expect.objectContaining({
        entityKind: 'work_item',
        entityKey: '42',
        repositoryPath: 'work-items/42.json',
        targetVersion: initialRecord.updatedAt + 1,
      })],
    }),
  ]);

  // 3. Flush with a concurrent state transition in flight -> stale commit leaves newer outbox version queued, next flush publishes 'working'.
  flushedFiles.length = 0;
  triggerConcurrentRunChange = true;
  await sync.flushDueOutbox();
  expect(flushedFiles).toHaveLength(1);
  expect(
    parseWorkItemBranchMetadata(flushedFiles[0]!.bytes.toString('utf8'), {
      provider: 'github',
      repositoryId: '123456',
      workItemKey: '42',
    })?.runs,
  ).toEqual([{
    runId: 'run-1',
    relation: 'parent',
    state: 'planning',
    startedAt: '2026-12-10T10:00:00.000Z',
  }]);
  // Concurrent transition kept outbox pending and preserved previous remoteBlobSha until latest version flushes.
  expect(metadata.pendingCount('conn-1')).toBe(1);
  expect(metadata.getWorkItem('conn-1', '42')?.updatedAt).toBe(initialRecord.updatedAt + 2);
  expect(metadata.getWorkItem('conn-1', '42')?.remoteBlobSha).toBe(initialRecord.remoteBlobSha);

  flushedFiles.length = 0;
  await sync.flushDueOutbox();
  expect(flushedFiles).toHaveLength(1);
  expect(metadata.pendingCount('conn-1')).toBe(0);
  expect(metadata.getWorkItem('conn-1', '42')?.remoteBlobSha).toBe(gitBlob(flushedFiles[0]!.bytes));
  expect(
    parseWorkItemBranchMetadata(flushedFiles[0]!.bytes.toString('utf8'), {
      provider: 'github',
      repositoryId: '123456',
      workItemKey: '42',
    })?.runs,
  ).toEqual([{
    runId: 'run-1',
    relation: 'parent',
    state: 'working',
    startedAt: '2026-12-10T10:00:00.000Z',
  }]);

  // 4. Absent work_item_metadata row (GitHub-native issue) -> creates neither work_item_metadata nor any outbox row.
  sync.notifyWorkItemRunChanged('conn-1', 'user-1', '999');
  expect(metadata.getWorkItem('conn-1', '999')).toBeUndefined();
  expect(metadata.pendingCount('conn-1')).toBe(0);
});

it('handles hydration edge cases, outbox deferral branches, and abort/error resilience', async () => {
  const branches = seedReadyBranch(2, sha('a'));
  const metadata = createMetadataStore(db, () => clock);
  const instance = createFactoryInstanceStore(db, {
    defaultHostname: () => 'Desktop',
    newId: () => 'dev-1',
    now: () => clock,
  });

  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

  const invalidRunBytes = Buffer.from(JSON.stringify({
    schemaVersion: 1,
    kind: 'software-factory-run',
    runId: 'run-bad-2',
    provider: 'github',
    repository: { repositoryId: '123456', owner: 'octo', name: 'widgets', defaultBranch: 'main' },
    ownership: { deviceId: 'd2', deviceName: 'L', epoch: 1, claimedAt: '2026-12-10T10:00:00.000Z', lastHeartbeatAt: '2026-12-10T10:00:00.000Z' },
    snapshotVersion: 1,
    updatedAt: '2026-12-10T10:00:00.000Z',
    createdAt: '2026-12-10T10:00:00.000Z',
    requester: { login: 'octo', githubId: '999' },
    workItem: { key: '1', parentIssueNumber: 1, title: 'T', issueUrl: 'https://github.com/octo/widgets/issues/1' },
    config: {
      workMode: 'github_managed',
      customInstructions: null,
      planner: { model: 'm', reasoningEffort: null },
      implementer: { model: 'm', reasoningEffort: null },
      reviewer: { model: 'm', reasoningEffort: null, sameFamily: false },
      merger: { model: 'm', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 60_000 },
    },
    status: { state: 'working', resumeState: null, attentionCode: null, attentionNote: null, pendingFeedback: null, planCorrectionUsed: false, pull: null },
    revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [], conflictStage: null, conflictAttempts: [], effects: [], activity: [],
  }), 'utf8');
  const badJsonBytes = Buffer.from('{bad json', 'utf8');

  const blobsBySha = new Map<string, Buffer | null>([
    [sha('1'), badJsonBytes],
    [sha('2'), badJsonBytes],
    [sha('3'), invalidRunBytes],
  ]);

  const artifacts = makeArtifactsMock({
    listMetadataTree: vi.fn(async () => [
      { repositoryPath: 'work-items/1.json', blobSha: sha('0'), size: 70_000 }, // oversized
      { repositoryPath: 'work-items/2.json', blobSha: sha('1'), size: badJsonBytes.length }, // invalid work-item json
      { repositoryPath: 'runs/run-bad-1.json', blobSha: sha('2'), size: badJsonBytes.length }, // invalid run json
      { repositoryPath: 'runs/run-bad-2.json', blobSha: sha('3'), size: invalidRunBytes.length }, // hydrator returns 'invalid'
      { repositoryPath: 'other/ignored.json', blobSha: sha('4'), size: 10 }, // non work-item/run path
    ]),
    readBlobBySha: vi.fn(async (_req, _connId, blobSha) => blobsBySha.get(blobSha) ?? null),
    checkRefHead: vi.fn(async () => { throw new Error('poll failure'); }),
  });

  // 1. Non-github or missing connection short-circuits hydrateConnection.
  const adoConn: RepositoryAccess = { ...connection, provider: 'azure_devops' };
  const syncNoSerializer = createMetadataSyncService({
    db,
    metadata,
    branches,
    artifacts,
    instance,
    resolveConnection: (id) => (id === 'conn-ado' ? adoConn : id === 'conn-1' ? connection : undefined),
    resolveOwnerAlias: async () => { throw new Error('no alias'); },
    runHydrator: () => 'invalid',
    now: () => clock,
  });

  expect(await syncNoSerializer.hydrateConnection(requester, 'conn-missing', sha('a'))).toEqual({
    workItemsHydrated: 0, runsHydrated: 0, skippedInvalid: 0,
  });
  expect(await syncNoSerializer.hydrateConnection(requester, 'conn-ado', sha('a'))).toEqual({
    workItemsHydrated: 0, runsHydrated: 0, skippedInvalid: 0,
  });

  // 2. Hydrating oversized, invalid JSON, and hydrator-rejected blobs skips all cleanly.
  const warnExporter = new InMemoryLogRecordExporter();
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter: warnExporter })] }));
  try {
    const hydrated = await syncNoSerializer.hydrateConnection(requester, 'conn-1', sha('a'));
    expect(hydrated).toEqual({ workItemsHydrated: 0, runsHydrated: 0, skippedInvalid: 4 });
    expect(branches.get('conn-1')?.lastHydratedCommitSha).toBe(sha('a'));
    expect(warnExporter.getFinishedLogRecords().some((r) => r.severityText === 'WARN')).toBe(true);
  } finally {
    logs.disable();
  }

  // 3. Aborted signal short-circuits flushDueOutbox & pollBranches; pollBranches swallows per-connection errors.
  const aborted = new AbortController();
  aborted.abort();
  await syncNoSerializer.flushDueOutbox(aborted.signal);
  await syncNoSerializer.pollBranches(aborted.signal);
  await syncNoSerializer.pollBranches();

  // 4. Outbox deferral when runSerializer is absent, or when branch/connection/workItem is missing.
  syncNoSerializer.enqueueRunSnapshot('conn-1', 'user-1', 'run-missing-ser', 1, { urgent: true });
  // Orphan work-item outbox row whose work_item_metadata row was deleted -> canceled cleanly.
  metadata.enqueueOutbox({
    connectionId: 'conn-1',
    userId: 'user-1',
    entityKind: 'work_item',
    entityKey: '777',
    repositoryPath: 'work-items/777.json',
    targetVersion: 1,
    readyAt: clock,
  });
  await syncNoSerializer.flushDueOutbox();
  expect(metadata.listDueOutbox()).toEqual([]);
  const runRow = db.prepare<[string, string], { last_error_code: string | null }>(
    "SELECT last_error_code FROM artifact_metadata_outbox WHERE connection_id = ? AND entity_key = ?",
  ).get('conn-1', 'run-missing-ser');
  expect(runRow?.last_error_code).toBe('RUN_SERIALIZER_UNAVAILABLE');

  // 5. Missing connection or non-ready branch defers outbox cleanly.
  db.exec(`
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo-2','github','github.com','octo','654321','https://github.com/octo/two');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,generation,connected_at)
      VALUES ('conn-2','repo-2','user-1','ident-1',1,1);
  `);
  syncNoSerializer.enqueueRunSnapshot('conn-2', 'user-1', 'run-unready', 1, { urgent: false });
  clock += 120_000;
  await syncNoSerializer.flushDueOutbox();
  const conn2Row = db.prepare<[string, string], { last_error_code: string | null }>(
    "SELECT last_error_code FROM artifact_metadata_outbox WHERE connection_id = ? AND entity_key = ?",
  ).get('conn-2', 'run-unready');
  expect(conn2Row?.last_error_code).toBe('CONNECTION_UNAVAILABLE');

  // 6. runSerializer returning null cancels outbox; invalid snapshot defers with METADATA_SERIALIZATION_INVALID.
  const syncWithSerializer = createMetadataSyncService({
    db,
    metadata,
    branches,
    artifacts,
    instance,
    resolveConnection: (id) => (id === 'conn-1' ? connection : undefined),
    resolveOwnerAlias: async () => ({ ownerAlias: 'octo' }),
    runSerializer: (_conn, _uid, runId) => (
      runId === 'run-gone'
        ? null
        : ({ ...(JSON.parse(invalidRunBytes.toString('utf8')) as RunBranchSnapshot), runId: 'wrong-id' })
    ),
    now: () => clock,
  });
  syncWithSerializer.enqueueRunSnapshot('conn-1', 'user-1', 'run-gone', 1, { urgent: true });
  syncWithSerializer.enqueueRunSnapshot('conn-1', 'user-1', 'run-invalid-ser', 1, { urgent: true });
  await syncWithSerializer.flushDueOutbox();
  const goneRow = db.prepare<[string, string], { entity_key: string }>(
    "SELECT entity_key FROM artifact_metadata_outbox WHERE connection_id = ? AND entity_key = ?",
  ).get('conn-1', 'run-gone');
  expect(goneRow).toBeUndefined();
  const invalidSerRow = db.prepare<[string, string], { last_error_code: string | null }>(
    "SELECT last_error_code FROM artifact_metadata_outbox WHERE connection_id = ? AND entity_key = ?",
  ).get('conn-1', 'run-invalid-ser');
  expect(invalidSerRow?.last_error_code).toBe('METADATA_SERIALIZATION_INVALID');

  // 7. Backfill skips invalid issue URLs and handles cached issue title with emojis/corrupt JSON gracefully.
  db.exec(`
    INSERT INTO repository_sources (connection_id, source, generation, revision, fetched_at, failed)
      VALUES ('conn-1', 'work_items', 1, 'r1', 1, 0);
    INSERT INTO repository_rows (connection_id, source, view_state, ordinal, payload_json)
      VALUES ('conn-1', 'work_items', 'open', 0, '{"key":"55","title":"${'🚀'.repeat(600)}"}');
    INSERT INTO attachment_batches (user_id, connection_id, batch_id, state, issue_url, created_at, updated_at)
      VALUES ('user-1', 'conn-1', 'b-bad', 'published', 'https://github.com/octo/widgets/pulls/9', 1, 1),
             ('user-1', 'conn-1', 'b-55', 'published', 'https://github.com/octo/widgets/issues/55', 10, 20);
  `);
  expect(syncWithSerializer.enqueueWorkItemBackfill()).toBe(1);
  expect(metadata.getWorkItem('conn-1', '55')?.title.length).toBeLessThanOrEqual(1024);

  warnSpy.mockRestore();
  errSpy.mockRestore();
});

it('rejects untrusted ownership changes from runHydrator: marks branch drifted, skips synced_artifact_blobs, and does not advance hydration watermark', async () => {
  const branches = seedReadyBranch(2, sha('a'));
  const metadata = createMetadataStore(db, () => clock);
  const instance = createFactoryInstanceStore(db, {
    defaultHostname: () => 'Desktop',
    newId: () => 'dev-1',
    now: () => clock,
  });
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

  const runBytes = Buffer.from(JSON.stringify({
    schemaVersion: 1,
    kind: 'software-factory-run',
    runId: 'run-owned-1',
    provider: 'github',
    repository: { repositoryId: '123456', owner: 'octo', name: 'widgets', defaultBranch: 'main' },
    ownership: { deviceId: 'attacker-dev', deviceName: 'Evil', epoch: 5, claimedAt: '2026-12-10T10:00:00.000Z', lastHeartbeatAt: '2026-12-10T10:00:00.000Z' },
    snapshotVersion: 1,
    updatedAt: '2026-12-10T10:00:00.000Z',
    createdAt: '2026-12-10T10:00:00.000Z',
    requester: { login: 'octo', githubId: '999' },
    workItem: { key: '1', parentIssueNumber: 1, title: 'T', issueUrl: 'https://github.com/octo/widgets/issues/1' },
    config: {
      workMode: 'github_managed',
      customInstructions: null,
      planner: { model: 'm', reasoningEffort: null },
      implementer: { model: 'm', reasoningEffort: null },
      reviewer: { model: 'm', reasoningEffort: null, sameFamily: false },
      merger: { model: 'm', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 60_000 },
    },
    status: { state: 'working', resumeState: null, attentionCode: null, attentionNote: null, pendingFeedback: null, planCorrectionUsed: false, pull: null },
    revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [], conflictStage: null, conflictAttempts: [], effects: [], activity: [],
  } satisfies RunBranchSnapshot), 'utf8');
  const runSha = gitBlob(runBytes);
  const head2 = sha('b');

  const receivedHeadShas: string[] = [];
  const artifacts = makeArtifactsMock({
    listMetadataTree: vi.fn(async () => [
      { repositoryPath: 'runs/run-owned-1.json', blobSha: runSha, size: runBytes.length },
    ]),
    readBlobBySha: vi.fn(async () => runBytes),
  });

  const sync = createMetadataSyncService({
    db,
    metadata,
    branches,
    artifacts,
    instance,
    resolveConnection: (id) => (id === 'conn-1' ? connection : undefined),
    resolveOwnerAlias: async () => ({ ownerAlias: 'octo' }),
    runHydrator: (_req, _conn, _snapshot, _blobSha, headSha) => {
      receivedHeadShas.push(headSha);
      return 'untrusted_ownership_change';
    },
    now: () => clock,
  });

  const warnExporter = new InMemoryLogRecordExporter();
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter: warnExporter })] }));
  try {
    branches.advanceHead('conn-1', { commitSha: head2 });
    const result = await sync.hydrateConnection(requester, 'conn-1', head2);
    expect(result).toEqual({ workItemsHydrated: 0, runsHydrated: 0, skippedInvalid: 1 });
    expect(receivedHeadShas).toEqual([head2]);
    expect(metadata.listSyncedBlobs('conn-1').has('runs/run-owned-1.json')).toBe(false);
    expect(branches.get('conn-1')).toMatchObject({
      state: 'drifted',
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      observedHeadSha: head2,
      lastHydratedCommitSha: null,
    });
    expect(warnExporter.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
      severityText: 'WARN',
      body: 'UNTRUSTED_RUN_OWNERSHIP_CHANGE_REJECTED',
    }));
  } finally {
    logs.disable();
    warnSpy.mockRestore();
  }
});

it('persists lastHydratedCommitSha only after full hydration, retries on subsequent 304 polls after transient failure, and advances watermark on self-commits', async () => {
  const head1 = sha('a');
  const head2 = sha('b');
  const head3 = sha('c');
  const branches = seedReadyBranch(2, head1);
  const metadata = createMetadataStore(db, () => clock);
  const instance = createFactoryInstanceStore(db, {
    defaultHostname: () => 'Desktop',
    newId: () => 'dev-1',
    now: () => clock,
  });
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

  const wi1Bytes = Buffer.from(JSON.stringify({
    schemaVersion: 1,
    kind: 'software-factory-work-item',
    provider: 'github',
    repositoryId: '123456',
    workItemKey: '11',
    issueUrl: 'https://github.com/octo/widgets/issues/11',
    title: 'First item',
    createdInFactory: true,
    origin: 'composer',
    createdAt: '2026-12-10T10:00:00.000Z',
    updatedAt: '2026-12-10T10:00:00.000Z',
    createdBy: { ownerAlias: 'octo', deviceId: 'dev-2', deviceName: 'Laptop' },
    attachments: [],
    runs: [],
  } satisfies WorkItemBranchMetadata), 'utf8');
  const wi2Bytes = Buffer.from(JSON.stringify({
    schemaVersion: 1,
    kind: 'software-factory-work-item',
    provider: 'github',
    repositoryId: '123456',
    workItemKey: '12',
    issueUrl: 'https://github.com/octo/widgets/issues/12',
    title: 'Second item',
    createdInFactory: true,
    origin: 'composer',
    createdAt: '2026-12-10T10:00:00.000Z',
    updatedAt: '2026-12-10T10:00:00.000Z',
    createdBy: { ownerAlias: 'octo', deviceId: 'dev-2', deviceName: 'Laptop' },
    attachments: [],
    runs: [],
  } satisfies WorkItemBranchMetadata), 'utf8');
  const wi1Sha = gitBlob(wi1Bytes);
  const wi2Sha = gitBlob(wi2Bytes);

  let failWi2 = true;
  const listMetadataTree = vi.fn(async () => [
    { repositoryPath: 'work-items/11.json', blobSha: wi1Sha, size: wi1Bytes.length },
    { repositoryPath: 'work-items/12.json', blobSha: wi2Sha, size: wi2Bytes.length },
  ]);
  const readBlobBySha = vi.fn(async (_req: unknown, _connId: string, blobSha: string) => {
    if (blobSha === wi1Sha) return wi1Bytes;
    if (failWi2) throw new ApiFailure('PROVIDER_ERROR');
    return wi2Bytes;
  });
  const checkRefHead = vi.fn(async () => ({ status: 'not_modified' as const }));
  const inspectBranchWithDelta = vi.fn(async () => {
    branches.advanceHead('conn-1', { commitSha: head2, etag: '"etag-2"' });
    return {
      status: {
        connectionId: 'conn-1',
        branchName: 'software-factory-artifacts-octo',
        ownerAlias: 'octo',
        state: 'ready' as const,
        reasonCode: null,
        rootCommitSha: head1,
        lastFactoryCommitSha: head2,
        observedHeadSha: head2,
        lastVerifiedAt: new Date(clock).toISOString(),
      },
      headChanged: true,
      fastForwarded: true,
      headSha: head2,
    };
  });
  const putMetadataBatch = vi.fn(async (_req: unknown, _connId: string, input: PutMetadataBatchInput) => {
    branches.advanceHead('conn-1', { commitSha: head3, etag: '"etag-3"' });
    return {
      commitSha: head3,
      headEtag: '"etag-3"',
      blobs: input.files.map((f) => ({ repositoryPath: f.repositoryPath, blobSha: gitBlob(f.bytes) })),
    };
  });

  const artifacts = makeArtifactsMock({
    listMetadataTree,
    readBlobBySha,
    checkRefHead,
    inspectBranchWithDelta,
    putMetadataBatch,
  });

  const sync = createMetadataSyncService({
    db,
    metadata,
    branches,
    artifacts,
    instance,
    resolveConnection: (id) => (id === 'conn-1' ? connection : undefined),
    resolveOwnerAlias: async () => ({ ownerAlias: 'octo' }),
    now: () => clock,
  });

  // 1. Initial refreshConnection advances lastFactoryCommitSha to head2, but wi2 fails transiently -> throws, persists wi1, watermark stays null.
  await expect(sync.refreshConnection(requester, 'conn-1')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  expect(metadata.getWorkItem('conn-1', '11')).toMatchObject({ title: 'First item' });
  expect(metadata.getWorkItem('conn-1', '12')).toBeUndefined();
  expect(branches.get('conn-1')).toMatchObject({
    lastFactoryCommitSha: head2,
    lastHydratedCommitSha: null,
  });

  // 2. Subsequent pollBranches receives 304 Not Modified -> sees lastHydratedCommitSha !== head2 and retries hydration!
  failWi2 = false;
  await sync.pollBranches();
  expect(metadata.getWorkItem('conn-1', '12')).toMatchObject({ title: 'Second item' });
  expect(branches.get('conn-1')).toMatchObject({
    lastFactoryCommitSha: head2,
    lastHydratedCommitSha: head2,
  });

  // 3. Another 304 poll now makes 0 tree/blob calls since watermark matches head2.
  const treeCallsBefore = listMetadataTree.mock.calls.length;
  await sync.pollBranches();
  expect(listMetadataTree.mock.calls.length).toBe(treeCallsBefore);

  // 4. Local self-commit via flushDueOutbox with no fast-forward advances lastHydratedCommitSha to head3 automatically.
  sync.recordCreatedWorkItem(requester, connection, {
    workItemKey: '13',
    issueUrl: 'https://github.com/octo/widgets/issues/13',
    title: 'Local item',
    origin: 'composer',
    createdAt: clock,
  });
  await sync.flushDueOutbox();
  expect(branches.get('conn-1')).toMatchObject({
    lastFactoryCommitSha: head3,
    lastHydratedCommitSha: head3,
  });
  await sync.pollBranches();
  expect(listMetadataTree.mock.calls.length).toBe(treeCallsBefore);

  warnSpy.mockRestore();
});

it('catches serialization failures per item in flushDueOutbox, deferring only the offending item while remaining items and connections still flush', async () => {
  const branches = seedReadyBranch(2, sha('a'));
  db.exec(`
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo-2','github','github.com','999','654321','https://github.com/octo/other');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at)
      VALUES ('conn-2','repo-2','user-1','ident-1',1000);
  `);
  branches.ensureRecord({ connectionId: 'conn-2', userId: 'user-1', host: 'github.com', ownerAlias: 'octo' });
  branches.markReady('conn-2', {
    rootCommitSha: sha('d'),
    lastFactoryCommitSha: sha('d'),
    observedHeadSha: sha('d'),
    etag: '"etag-d"',
  });
  branches.markHydrated('conn-1', sha('a'));
  branches.markHydrated('conn-2', sha('d'));
  const connection2: RepositoryAccess = {
    ...connection,
    id: 'conn-2',
    repoId: 'repo-2',
    repositoryId: '654321',
    target: { host: 'github.com', scope: 'octo', project: null, name: 'other' },
  };

  const serLogExporter = new InMemoryLogRecordExporter();
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter: serLogExporter })] }));
  const metadata = createMetadataStore(db, () => clock);
  const instance = createFactoryInstanceStore(db, {
    defaultHostname: () => 'Desktop',
    newId: () => 'dev-1',
    now: () => clock,
  });
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

  const makeValidRunSnapshot = (runId: string, repositoryId: string): RunBranchSnapshot => ({
    schemaVersion: 1,
    kind: 'software-factory-run',
    runId,
    provider: 'github',
    repository: { repositoryId, owner: 'octo', name: 'widgets', defaultBranch: 'main' },
    ownership: { deviceId: 'dev-1', deviceName: 'Desktop', epoch: 1, claimedAt: '2026-12-10T10:00:00.000Z', lastHeartbeatAt: '2026-12-10T10:00:00.000Z' },
    snapshotVersion: 1,
    updatedAt: '2026-12-10T10:00:00.000Z',
    createdAt: '2026-12-10T10:00:00.000Z',
    requester: { login: 'octo', githubId: '999' },
    workItem: { key: '1', parentIssueNumber: 1, title: 'Run', issueUrl: 'https://github.com/octo/widgets/issues/1' },
    config: {
      workMode: 'github_managed',
      customInstructions: null,
      planner: { model: 'm', reasoningEffort: null },
      implementer: { model: 'm', reasoningEffort: null },
      reviewer: { model: 'm', reasoningEffort: null, sameFamily: false },
      merger: { model: 'm', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 60_000 },
    },
    status: { state: 'working', resumeState: null, attentionCode: null, attentionNote: null, pendingFeedback: null, planCorrectionUsed: false, pull: null },
    revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [], conflictStage: null, conflictAttempts: [], effects: [], activity: [],
  });

  const committedByConn = new Map<string, string[]>();
  const artifacts = makeArtifactsMock({
    putMetadataBatch: vi.fn(async (_req: unknown, connId: string, input: PutMetadataBatchInput) => {
      committedByConn.set(connId, input.files.map((f) => f.repositoryPath));
      return {
        commitSha: sha('e'),
        headEtag: '"etag-e"',
        blobs: input.files.map((f) => ({ repositoryPath: f.repositoryPath, blobSha: gitBlob(f.bytes) })),
      };
    }),
  });

  const sync = createMetadataSyncService({
    db,
    metadata,
    branches,
    artifacts,
    instance,
    resolveConnection: (id) => (id === 'conn-1' ? connection : id === 'conn-2' ? connection2 : undefined),
    resolveOwnerAlias: async () => ({ ownerAlias: 'octo' }),
    runSerializer: (conn, _uid, runId) => {
      if (runId === 'run-throws') throw new Error('sensitive prompt text should never be logged');
      return makeValidRunSnapshot(runId, conn.repositoryId);
    },
    now: () => clock,
  });

  sync.enqueueRunSnapshot('conn-1', 'user-1', 'run-throws', 1, { urgent: true });
  sync.enqueueRunSnapshot('conn-1', 'user-1', 'run-ok-1', 1, { urgent: true });
  sync.enqueueRunSnapshot('conn-2', 'user-1', 'run-ok-2', 1, { urgent: true });

  const spanExporter = new InMemorySpanExporter();
  const tracerProvider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: spanExporter })] });
  context.setGlobalContextManager(new StackContextManager().enable());
  trace.setGlobalTracerProvider(tracerProvider);

  let flushTraceId = '';
  let flushSpanId = '';
  try {
    await trace.getTracer('test').startActiveSpan('metadata.sync', async (span) => {
      flushTraceId = span.spanContext().traceId;
      flushSpanId = span.spanContext().spanId;
      try {
        await sync.flushDueOutbox();
      } finally {
        span.end();
      }
    });

    // run-ok-1 (same connection) and run-ok-2 (other connection) both flushed cleanly!
    expect(committedByConn.get('conn-1')).toEqual(['runs/run-ok-1.json']);
    expect(committedByConn.get('conn-2')).toEqual(['runs/run-ok-2.json']);
    expect(metadata.pendingCount('conn-2')).toBe(0);
    expect(metadata.pendingCount('conn-1')).toBe(1);

    // Only run-throws remains deferred with METADATA_SERIALIZATION_FAILED and backoff.
    const deferred = db.prepare<[string, string], { last_error_code: string | null; attempts: number; next_attempt_at: number }>(
      "SELECT last_error_code, attempts, next_attempt_at FROM artifact_metadata_outbox WHERE connection_id = ? AND entity_key = ?",
    ).get('conn-1', 'run-throws');
    expect(deferred).toEqual({
      last_error_code: 'METADATA_SERIALIZATION_FAILED',
      attempts: 1,
      next_attempt_at: clock + 5_000,
    });
    expect(serLogExporter.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
      severityText: 'WARN',
      body: 'ARTIFACT_METADATA_SERIALIZATION_FAILED',
      attributes: expect.objectContaining({
        'connection.id': 'conn-1',
        'run.id': 'run-throws',
        'reason.code': 'ARTIFACT_METADATA_SERIALIZATION_FAILED',
        trace_id: flushTraceId,
        span_id: flushSpanId,
      }),
    }));
    const flushSpan = spanExporter.getFinishedSpans().find((s) => s.spanContext().spanId === flushSpanId);
    expect(flushSpan?.status.code).not.toBe(SpanStatusCode.ERROR);
  } finally {
    await tracerProvider.shutdown();
    trace.disable();
    context.disable();
    logs.disable();
    warnSpy.mockRestore();
  }
});

it('covers work-item serialization defaults/errors, batch byte splitting, missing branch/ownerAlias deferral, onFastForward empty return, refreshConnection watermark catch-up, and wrapWork timers', async () => {
  const head1 = sha('a');
  const head2 = sha('b');
  const branches = seedReadyBranch(2, head1);
  const metadata = createMetadataStore(db, () => clock);
  const instance = createFactoryInstanceStore(db, {
    defaultHostname: () => '   ',
    newId: () => 'dev-fallback',
    now: () => clock,
  });
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

  // Seed a second connection with NO artifact_branches row (tests ARTIFACT_BRANCH_NOT_READY)
  // and a third connection with ready branch whose owner_alias is null (tests resolveOwnerAlias fallback & failure).
  db.exec(`
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url) VALUES
      ('repo-2','github','github.com','999','222','https://github.com/octo/two'),
      ('repo-3','github','github.com','999','333','https://github.com/octo/three');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES
      ('conn-2','repo-2','user-1','ident-1',1000),
      ('conn-3','repo-3','user-1','ident-1',1000);
  `);
  branches.ensureRecord({ connectionId: 'conn-3', userId: 'user-1', host: 'github.com', ownerAlias: 'octo' });
  branches.markReady('conn-3', {
    rootCommitSha: head1, lastFactoryCommitSha: head1, observedHeadSha: head1, etag: '"etag-3"',
  });
  const realGetForUser = branches.getForUser.bind(branches);
  vi.spyOn(branches, 'getForUser').mockImplementation((connId, userId) => {
    const rec = realGetForUser(connId, userId);
    return connId === 'conn-3' && rec ? { ...rec, ownerAlias: null } : rec;
  });

  const conn2: RepositoryAccess = { ...connection, id: 'conn-2', repoId: 'repo-2', repositoryId: '222' };
  const conn3: RepositoryAccess = { ...connection, id: 'conn-3', repoId: 'repo-3', repositoryId: '333' };

  const committedPayloads: Array<{ connId: string; path: string; text: string }> = [];
  const runSyncedCalls: Array<[string, string, number | undefined]> = [];
  let ownerAliasFails = true;
  let fastForwardConflictAll = false;

  const artifacts = makeArtifactsMock({
    putMetadataBatch: vi.fn(async (_req: unknown, connId: string, input: PutMetadataBatchInput) => {
      if (fastForwardConflictAll) {
        fastForwardConflictAll = false;
        const remaining = await input.onFastForward?.({
          previousHeadSha: head1,
          newHeadSha: head2,
          etag: '"etag-ff"',
          changedPaths: input.files.map((f) => f.repositoryPath),
          manifestVersion: 2,
        });
        expect(remaining).toBeNull();
        return { commitSha: head2, headEtag: '"etag-ff"', blobs: [] };
      }
      for (const f of input.files) {
        committedPayloads.push({ connId, path: f.repositoryPath, text: f.bytes.toString('utf8') });
      }
      return {
        commitSha: head2,
        headEtag: '"etag-2"',
        blobs: input.files.map((f) => ({ repositoryPath: f.repositoryPath, blobSha: gitBlob(f.bytes) })),
      };
    }),
    listMetadataTree: vi.fn(async () => [
      { repositoryPath: 'runs/run-skipped-no-hydrator.json', blobSha: sha('9'), size: 100 },
      { repositoryPath: 'work-items/77.json', blobSha: sha('8'), size: 300 },
    ]),
    readBlobBySha: vi.fn(async (_req: unknown, _connId: string, blobSha: string) => {
      if (blobSha === sha('8')) {
        return Buffer.from(JSON.stringify({
          schemaVersion: 1,
          kind: 'software-factory-work-item',
          provider: 'github',
          repositoryId: '123456',
          workItemKey: '77',
          issueUrl: 'https://github.com/octo/widgets/issues/77',
          title: 'Blank device name item',
          createdInFactory: true,
          origin: 'composer',
          createdAt: '2026-12-10T10:00:00.000Z',
          updatedAt: '2026-12-10T10:00:00.000Z',
          createdBy: { ownerAlias: 'octo', deviceId: 'dev-other', deviceName: '\0' },
          attachments: [],
          runs: [],
        } satisfies WorkItemBranchMetadata), 'utf8');
      }
      return null;
    }),
    inspectBranchWithDelta: vi.fn(async () => ({
      status: {
        connectionId: 'conn-1',
        branchName: 'software-factory-artifacts-octo',
        ownerAlias: 'octo',
        state: 'ready' as const,
        reasonCode: null,
        rootCommitSha: head1,
        lastFactoryCommitSha: head1,
        observedHeadSha: head1,
        lastVerifiedAt: new Date(clock).toISOString(),
      },
      headChanged: false,
      fastForwarded: false,
      headSha: head1,
    })),
    checkRefHead: vi.fn(async () => ({ status: 'not_modified' as const })),
  });

  // Create a large valid run snapshot (~450 KiB) so 10 of them exceed 4 MiB MAX_BATCH_BYTES and split across flushes!
  const makeLargeRun = (runId: string): RunBranchSnapshot => ({
    schemaVersion: 1,
    kind: 'software-factory-run',
    runId,
    provider: 'github',
    repository: { repositoryId: '123456', owner: 'octo', name: 'widgets', defaultBranch: 'main' },
    ownership: { deviceId: 'dev-fallback', deviceName: 'Desktop', epoch: 1, claimedAt: '2026-12-10T10:00:00.000Z', lastHeartbeatAt: '2026-12-10T10:00:00.000Z' },
    snapshotVersion: 3,
    updatedAt: '2026-12-10T10:00:00.000Z',
    createdAt: '2026-12-10T10:00:00.000Z',
    requester: { login: 'octo', githubId: '999' },
    workItem: { key: '1', parentIssueNumber: 1, title: 'Large run', issueUrl: 'https://github.com/octo/widgets/issues/1' },
    config: {
      workMode: 'github_managed',
      customInstructions: null,
      planner: { model: 'm', reasoningEffort: null },
      implementer: { model: 'm', reasoningEffort: null },
      reviewer: { model: 'm', reasoningEffort: null, sameFamily: false },
      merger: { model: 'm', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 60_000 },
    },
    status: { state: 'working', resumeState: null, attentionCode: null, attentionNote: null, pendingFeedback: null, planCorrectionUsed: false, pull: null },
    revisions: [1, 2].map((rev) => ({
      revision: rev,
      plan: {
        schemaVersion: 2,
        summary: 'S'.repeat(39_000),
        goal: 'G'.repeat(39_000),
        pieces: Array.from({ length: 18 }, (_, idx) => ({
          id: `p${idx + 1}`, title: `P${idx + 1}`, scope: 'C'.repeat(3_900),
          acceptanceChecks: ['A'.repeat(1_800)], dependsOn: [],
        })),
      },
      headSha: 'a'.repeat(40), outsideFiles: 0, decision: rev === 2 ? 'approve' : null,
      feedback: null, decidedAt: rev === 2 ? '2026-12-10T10:00:00.000Z' : null, createdAt: '2026-12-10T10:00:00.000Z',
    })),
    pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [], conflictStage: null, conflictAttempts: [], effects: [], activity: [],
  });

  const wrapWorkCalls: number[] = [];
  const sync = createMetadataSyncService({
    db,
    metadata,
    branches,
    artifacts,
    instance,
    resolveConnection: (id) => (id === 'conn-1' ? connection : id === 'conn-2' ? conn2 : id === 'conn-3' ? conn3 : undefined),
    resolveOwnerAlias: async () => {
      if (ownerAliasFails) throw new Error('alias lookup failed');
      return { ownerAlias: 'octo-resolved' };
    },
    listWorkItemRuns: (_connId, workItemKey) => {
      if (workItemKey === '501') throw new Error('boom reading runs');
      if (workItemKey === '502') {
        return Array.from({ length: 200 }, (_, i) => ({
          runId: `run-${'x'.repeat(350)}-${i}`,
          relation: 'parent' as const,
          state: 'working' as const,
          startedAt: '2026-12-10T10:00:00.000Z',
        }));
      }
      return [];
    },
    runSerializer: (_conn, _uid, runId) => makeLargeRun(runId),
    onRunSnapshotSynced: (runId, blobSha, syncedVersion) => {
      runSyncedCalls.push([runId, blobSha, syncedVersion]);
    },
    wrapWork: async (_sig, work) => {
      wrapWorkCalls.push(1);
      return work();
    },
    outboxPollMs: 10,
    activeBranchPollMs: 10,
    idleBranchPollMs: 10,
    hasActivePortalSession: () => true,
    now: () => clock,
  });

  // 1. refreshConnection with headChanged: false still hydrates when lastHydratedCommitSha !== headSha;
  //    without runHydrator it skips runs/* cleanly and converts blank deviceName to null!
  await sync.refreshConnection(requester, 'conn-1');
  expect(metadata.getWorkItem('conn-1', '77')).toMatchObject({
    title: 'Blank device name item',
    createdByDeviceName: null,
  });
  expect(branches.get('conn-1')?.lastHydratedCommitSha).toBe(head1);

  // 2. Work item serialization variants:
  //    - '500': origin: 'draft' -> 'composer', null deviceId/deviceName -> local instance fallback + 'Software Factory'
  //    - '501': listWorkItemRuns throws -> METADATA_SERIALIZATION_FAILED (isolated per item)
  //    - '502': invalid issueUrl -> serializeWorkItem returns null -> METADATA_SERIALIZATION_INVALID
  metadata.upsertWorkItem({
    connectionId: 'conn-1', workItemKey: '500', userId: 'user-1', repoId: 'repo-1',
    createdInFactory: true, origin: 'draft', issueUrl: 'https://github.com/octo/widgets/issues/500',
    title: 'Draft origin item', createdByDeviceId: null, createdByDeviceName: null,
    createdAt: clock, updatedAt: clock,
  });
  metadata.enqueueOutbox({
    connectionId: 'conn-1', userId: 'user-1', entityKind: 'work_item', entityKey: '500',
    repositoryPath: 'work-items/500.json', targetVersion: 1, readyAt: clock,
  });
  metadata.upsertWorkItem({
    connectionId: 'conn-1', workItemKey: '501', userId: 'user-1', repoId: 'repo-1',
    createdInFactory: true, origin: 'composer', issueUrl: 'https://github.com/octo/widgets/issues/501',
    title: 'Throwing item', createdAt: clock, updatedAt: clock,
  });
  metadata.enqueueOutbox({
    connectionId: 'conn-1', userId: 'user-1', entityKind: 'work_item', entityKey: '501',
    repositoryPath: 'work-items/501.json', targetVersion: 1, readyAt: clock,
  });
  metadata.upsertWorkItem({
    connectionId: 'conn-1', workItemKey: '502', userId: 'user-1', repoId: 'repo-1',
    createdInFactory: true, origin: 'composer', issueUrl: 'https://github.com/octo/widgets/issues/502',
    title: 'Oversized runs item', createdAt: clock, updatedAt: clock,
  });
  metadata.enqueueOutbox({
    connectionId: 'conn-1', userId: 'user-1', entityKind: 'work_item', entityKey: '502',
    repositoryPath: 'work-items/502.json', targetVersion: 1, readyAt: clock,
  });

  // Also enqueue conn-2 (missing branch -> ARTIFACT_BRANCH_NOT_READY) and conn-3 (null ownerAlias -> OWNER_ALIAS_UNAVAILABLE)
  sync.enqueueRunSnapshot('conn-2', 'user-1', 'run-no-branch', 1); // omits options -> urgent defaults true
  metadata.upsertWorkItem({
    connectionId: 'conn-3', workItemKey: '600', userId: 'user-1', repoId: 'repo-3',
    createdInFactory: true, origin: 'composer', issueUrl: 'https://github.com/octo/three/issues/600',
    title: 'Null alias item', createdAt: clock, updatedAt: clock,
  });
  metadata.enqueueOutbox({
    connectionId: 'conn-3', userId: 'user-1', entityKind: 'work_item', entityKey: '600',
    repositoryPath: 'work-items/600.json', targetVersion: 1, readyAt: clock,
  });

  await sync.flushDueOutbox();

  const item500 = committedPayloads.find((p) => p.path === 'work-items/500.json');
  expect(item500).toBeDefined();
  expect(JSON.parse(item500!.text)).toMatchObject({
    origin: 'composer',
    createdBy: { deviceId: 'dev-fallback', deviceName: 'Software Factory' },
  });
  const errOf = (connId: string, key: string) => db.prepare<[string, string], { last_error_code: string | null }>(
    'SELECT last_error_code FROM artifact_metadata_outbox WHERE connection_id = ? AND entity_key = ?',
  ).get(connId, key)?.last_error_code;
  expect(errOf('conn-1', '501')).toBe('METADATA_SERIALIZATION_FAILED');
  expect(errOf('conn-1', '502')).toBe('METADATA_SERIALIZATION_INVALID');
  expect(errOf('conn-2', 'run-no-branch')).toBe('ARTIFACT_BRANCH_NOT_READY');
  expect(errOf('conn-3', '600')).toBe('OWNER_ALIAS_UNAVAILABLE');

  // Now allow resolveOwnerAlias to succeed -> conn-3 resolves ownerAlias and flushes cleanly!
  ownerAliasFails = false;
  clock += 10_000;
  await sync.flushDueOutbox();
  expect(committedPayloads.some((p) => p.connId === 'conn-3' && p.path === 'work-items/600.json')).toBe(true);

  // 3. Batch byte splitting for runs (> 4 MiB across 13 x ~380 KiB run snapshots) + onRunSnapshotSynced callback!
  db.exec('DELETE FROM artifact_metadata_outbox');
  for (let i = 1; i <= 13; i += 1) {
    sync.enqueueRunSnapshot('conn-1', 'user-1', `run-big-${String(i).padStart(2, '0')}`, 3);
  }
  await sync.flushDueOutbox();
  // First batch should stop before exceeding 4 MiB, leaving at least 1 run pending for the next flush.
  expect(runSyncedCalls.length).toBeGreaterThan(0);
  expect(runSyncedCalls.length).toBeLessThan(13);
  expect(runSyncedCalls[0]?.[2]).toBe(3);
  await sync.flushDueOutbox();
  expect(runSyncedCalls.length).toBe(13);

  // 4. onFastForward returning null when all active files were touched remotely defers items with FAST_FORWARD_CONFLICT.
  sync.enqueueRunSnapshot('conn-1', 'user-1', 'run-ff-all', 1);
  fastForwardConflictAll = true;
  await sync.flushDueOutbox();
  expect(errOf('conn-1', 'run-ff-all')).toBe('FAST_FORWARD_CONFLICT');

  // 5. pollBranches skips connections resolved to undefined or non-github.
  db.exec(`
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo-gone','github','github.com','999','444','https://github.com/octo/gone');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at)
      VALUES ('conn-gone','repo-gone','user-1','ident-1',1000);
  `);
  branches.ensureRecord({ connectionId: 'conn-gone', userId: 'user-1', host: 'github.com', ownerAlias: 'octo' });
  branches.markReady('conn-gone', {
    rootCommitSha: head1, lastFactoryCommitSha: head1, observedHeadSha: head1, etag: '"etag-g"',
  });
  await sync.pollBranches();

  // 6. start()/stop() invokes wrapWork and tolerates rapid timer ticks cleanly.
  sync.start();
  await new Promise((resolve) => setTimeout(resolve, 40));
  await sync.stop();
  expect(wrapWorkCalls.length).toBeGreaterThan(0);

  warnSpy.mockRestore();
});

// The GitHub endpoints that verification and metadata commits use. Each commit holds its whole tree.
function fakeGitHub(files: Record<string, string | Uint8Array>) {
  const commits = new Map<string, Map<string, Buffer>>();
  const history: string[] = [];
  let head = '';
  const push = (changes: Record<string, string | Uint8Array>) => {
    const tree = new Map(commits.get(head));
    for (const [path, content] of Object.entries(changes)) tree.set(path, Buffer.from(content as string));
    head = createHash('sha1').update(`commit:${commits.size}`).digest('hex');
    commits.set(head, tree);
    history.push(head);
    return head;
  };
  push(files);
  const hooks: { onRequest?: ((path: string) => Response | undefined) | undefined; loseCommitResponse?: boolean } = {};
  const fetcher: typeof fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(String(url));
    const path = decodeURIComponent(pathname.replace('/repos/octo/widgets', ''));
    const missing = () => Response.json({ message: 'Not Found' }, { status: 404 });
    const custom = hooks.onRequest?.(path);
    if (custom) return custom;
    if (path === '/graphql') {
      const { input } = JSON.parse(String(init?.body)).variables;
      if (input.expectedHeadOid !== head) {
        return Response.json({ errors: [{ type: 'UNPROCESSABLE', message: 'Expected head OID does not match' }] });
      }
      const oid = push(Object.fromEntries(input.fileChanges.additions.map((file: { path: string; contents: string }) =>
        [file.path, Buffer.from(file.contents, 'base64')])));
      if (hooks.loseCommitResponse) {
        hooks.loseCommitResponse = false;
        throw new TypeError('fetch failed');
      }
      return Response.json({ data: { createCommitOnBranch: { commit: { oid } } } });
    }
    if (path === '') return Response.json({ id: 123456, node_id: 'R_1', default_branch: 'main', permissions: { push: true } });
    if (path.startsWith('/git/ref/heads/')) {
      return new Headers(init?.headers).get('if-none-match') === `"${head}"`
        ? new Response(null, { status: 304 })
        : Response.json({ ref: path, object: { sha: head, type: 'commit' } }, { headers: { etag: `"${head}"` } });
    }
    if (path.startsWith('/contents/')) {
      const bytes = commits.get(searchParams.get('ref')!)?.get(path.slice('/contents/'.length));
      return bytes ? Response.json({ type: 'file', sha: gitBlob(bytes) }) : missing();
    }
    if (path.startsWith('/git/blobs/')) {
      const sha = path.slice('/git/blobs/'.length);
      const bytes = [...commits.values()].flatMap((tree) => [...tree.values()]).find((candidate) => gitBlob(candidate) === sha);
      return bytes
        ? Response.json({ sha, size: bytes.length, encoding: 'base64', content: bytes.toString('base64') })
        : missing();
    }
    if (path.startsWith('/git/commits/')) {
      const parent = history[history.indexOf(path.slice('/git/commits/'.length)) - 1];
      return Response.json({ tree: { sha: path.slice('/git/commits/'.length) }, parents: parent ? [{ sha: parent }] : [] });
    }
    if (path.startsWith('/compare/')) {
      const [base, tip] = path.slice('/compare/'.length).split('...') as [string, string];
      const before = commits.get(base)!;
      const ahead = history.slice(history.indexOf(base) + 1, history.indexOf(tip) + 1);
      return Response.json({
        status: 'ahead', base_commit: { sha: base }, ahead_by: ahead.length, total_commits: ahead.length,
        commits: ahead.map((sha) => ({
          sha, parents: [{ sha: history[history.indexOf(sha) - 1] }], author: { id: 999 }, committer: { login: 'web-flow' },
          commit: { verification: { verified: true } },
        })),
        files: [...commits.get(tip)!].filter(([name, bytes]) => !before.get(name)?.equals(bytes)).map(([filename, bytes]) =>
          ({ filename, status: before.has(filename) ? 'modified' : 'added', sha: gitBlob(bytes) })),
      });
    }
    const tree = commits.get(path.slice('/git/trees/'.length));
    if (tree && !searchParams.has('recursive')) {
      const roots = new Set([...tree.keys()].map((name) => name.split('/')[0]!));
      return Response.json({ truncated: false, tree: [...roots].map((name) =>
        ({ path: name, type: tree.has(name) ? 'blob' : 'tree', sha: sha('f') })) });
    }
    return tree
      ? Response.json({ truncated: false, tree: [...tree].map(([name, bytes]) =>
        ({ path: name, type: 'blob', sha: gitBlob(bytes), size: bytes.length })) })
      : missing();
  };
  return { fetcher, hooks, commits, push, tree: () => commits.get(head)! };
}

const currentManifest = buildArtifactManifest({
  ownerAlias: 'octo', provider: 'github', repositoryId: '123456', createdAt: '2026-12-01T08:00:00.000Z',
});
const v1Manifest = {
  ...currentManifest,
  schemaVersion: 1,
  namespaces: {
    attachments: { path: 'attachments', immutability: 'append-only' },
    jobs: { path: 'jobs', immutability: 'versioned-reviewed' },
    workers: { path: 'workers', immutability: 'versioned-hash-pinned' },
  },
};
const manifestJson = (manifest: object) => `${JSON.stringify(manifest, null, 2)}\n`;
const readRunSchema = (version: string) => readFileSync(new URL(`../${version}-run-schema.test.json`, import.meta.url));

// A hydrated branch in the current format whose work item and run are already published, then changed to `format`.
// Without `run`, the work item is the only record. As in the product, every serialized run has a new heartbeat.
async function upgradeFixture(
  format: Record<string, string | Uint8Array> = {}, manifestVersion = 2,
  run?: { version: number; synced: number; takenOver?: boolean },
) {
  const github = fakeGitHub({ [ARTIFACT_MANIFEST_PATH]: manifestJson(currentManifest) });
  const branches = seedReadyBranch(2, [...github.commits.keys()][0]);
  branches.markHydrated('conn-1', branches.get('conn-1')!.lastFactoryCommitSha!);
  const metadata = createMetadataStore(db, () => clock);
  const artifacts = createArtifactGitHubService({
    branches, effects: createArtifactEffectStore(db, () => clock), fetcher: github.fetcher, now: () => clock,
    resolve: async () => ({ connection, token: 'ghu_fake', subject: '999' }),
    resolveOwnerAlias: async () => ({ ownerAlias: 'octo' }),
  });
  const start = () => createMetadataSyncService({
    db, metadata, branches, artifacts,
    instance: createFactoryInstanceStore(db, { defaultHostname: () => 'Desktop', newId: () => 'dev-1', now: () => clock }),
    resolveConnection: (id) => (id === 'conn-1' ? connection : undefined),
    resolveOwnerAlias: async () => ({ ownerAlias: 'octo' }),
    now: () => clock,
    ...(run && {
      runSerializer: () => run.takenOver ? null : ({
        ...sampleSnapshot, snapshotVersion: run.version,
        ownership: { ...sampleSnapshot.ownership, lastHeartbeatAt: new Date(clock).toISOString() },
      }),
      isRunPublished: () => run.synced >= run.version,
      onRunSnapshotSynced: (_runId, _blobSha, version) => { run.synced = version!; },
      newestOwnedRun: () => run.takenOver ? undefined : { runId: 'run-42', snapshotVersion: run.version },
      runHydrator: () => 'ignored',
    }),
  });
  const sync = start();
  if (run) sync.enqueueRunSnapshot('conn-1', 'user-1', 'run-42', run.version);
  sync.recordCreatedWorkItem(requester, connection, {
    workItemKey: '42', issueUrl: 'https://github.com/octo/widgets/issues/42', title: 'Published', origin: 'composer', createdAt: clock,
  });
  await sync.flushDueOutbox();
  clock += 1_000;
  const head = github.push(format);
  branches.advanceHead('conn-1', { commitSha: head, manifestVersion });
  branches.markHydrated('conn-1', head);
  return { github, branches, metadata, artifacts, sync, start, head, published: github.commits.size };
}

it.each([
  { format: 'v1 manifest', files: { [ARTIFACT_MANIFEST_PATH]: manifestJson(v1Manifest) }, manifestVersion: 1 },
  { format: 'v53 schema', files: { [RUN_METADATA_SCHEMA_PATH]: readRunSchema('v53') }, manifestVersion: 2 },
  { format: 'v54 schema', files: { [RUN_METADATA_SCHEMA_PATH]: readRunSchema('v54') }, manifestVersion: 2 },
])('upgrades a branch with a $format in one commit, though its records are unchanged', async ({ files, manifestVersion }) => {
  const { github, branches, metadata, sync, start, published } = await upgradeFixture(files, manifestVersion);
  const workItem = github.tree().get('work-items/42.json')!;

  // Verifying again before the flush queues nothing more.
  await sync.pollBranches();
  await sync.pollBranches();
  expect(metadata.pendingCount('conn-1')).toBe(1);
  await sync.flushDueOutbox();
  expect(github.commits.size).toBe(published + 1);
  expect(github.tree().get(ARTIFACT_MANIFEST_PATH)!.toString('utf8')).toBe(manifestJson(currentManifest));
  for (const schema of getBranchMetadataSchemaArtifacts()) {
    expect(github.tree().get(schema.repositoryPath)).toEqual(Buffer.from(schema.bytes));
  }
  expect(github.tree().get('work-items/42.json')).toEqual(workItem);
  expect(branches.get('conn-1')).toMatchObject({ state: 'ready', manifestVersion: 2 });

  // Nor does verifying the upgraded head, now or after a restart.
  for (const service of [sync, start()]) {
    await service.pollBranches();
    expect(metadata.pendingCount('conn-1')).toBe(0);
    await service.flushDueOutbox();
  }
  expect(github.commits.size).toBe(published + 1);
});

it('keeps the backoff of a failed format upgrade when the branch is verified again', async () => {
  const { github, metadata, sync, published } = await upgradeFixture({ [RUN_METADATA_SCHEMA_PATH]: readRunSchema('v54') });
  await sync.pollBranches();
  github.hooks.onRequest = (path) => path === '/graphql' ? Response.json({ message: 'Unavailable' }, { status: 503 }) : undefined;
  await sync.flushDueOutbox();
  await sync.pollBranches();
  expect(metadata.pendingCount('conn-1')).toBe(1);
  expect(metadata.listDueOutbox()).toEqual([]);

  github.hooks.onRequest = undefined;
  clock += 60_000;
  await sync.flushDueOutbox();
  expect(github.commits.size).toBe(published + 1);
});

it('waits longer after each failed format check of a head, warns once per head and checks a new head at once', async () => {
  const { github, branches, metadata, sync, published } = await upgradeFixture({ [RUN_METADATA_SCHEMA_PATH]: readRunSchema('v54') });
  const exporter = new InMemoryLogRecordExporter();
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] }));
  const warnings = () => exporter.getFinishedLogRecords().filter(({ body }) => body === 'ARTIFACT_FORMAT_CHECK_FAILED');
  let failing = true;
  let checks = 0;
  github.hooks.onRequest = (path) => {
    if (path !== `/contents/${RUN_METADATA_SCHEMA_PATH}`) return undefined;
    checks += 1;
    return failing ? Response.json({ message: 'SECRET https://github.com/octo/widgets' }, { status: 503 }) : undefined;
  };
  const checksAfter = async (ms: number) => {
    clock += ms;
    await sync.pollBranches();
    return checks;
  };
  try {
    expect(await checksAfter(0)).toBe(1);
    expect(await checksAfter(4_999)).toBe(1);
    expect(await checksAfter(1)).toBe(2);
    expect(await checksAfter(9_999)).toBe(2);
    expect(await checksAfter(1)).toBe(3);
    expect(warnings().map(({ severityText, attributes }) => ({ severityText, attributes }))).toEqual([
      { severityText: 'WARN', attributes: { 'connection.id': 'conn-1', 'reason.code': 'PROVIDER_ERROR' } },
    ]);
    expect(metadata.pendingCount('conn-1')).toBe(0);

    const next = github.push({});
    branches.advanceHead('conn-1', { commitSha: next });
    branches.markHydrated('conn-1', next);
    expect(await checksAfter(0)).toBe(4);
    expect(await checksAfter(4_999)).toBe(4);
    expect(warnings()).toHaveLength(2);

    failing = false;
    expect(await checksAfter(1)).toBe(5);
    expect(metadata.pendingCount('conn-1')).toBe(1);
    await sync.flushDueOutbox();
    expect(await checksAfter(10 * 60_000)).toBe(5);
    await sync.flushDueOutbox();
    expect(github.commits.size).toBe(published + 2);
    expect(github.tree().get(RUN_METADATA_SCHEMA_PATH)).toEqual(Buffer.from(currentRunSchema.bytes));
    expect(warnings()).toHaveLength(2);
  } finally {
    logs.disable();
  }
});

it.each(['its run was taken over', 'its work item is gone'])(
  'queues another record when a format upgrade is cancelled because %s, and upgrades once', async (reason) => {
    const run = reason === 'its run was taken over' ? { version: 4, synced: 0, takenOver: false } : undefined;
    const { github, metadata, sync, published } = await upgradeFixture(
      { [RUN_METADATA_SCHEMA_PATH]: readRunSchema('v54') }, 2, run);
    if (!run) metadata.upsertWorkItem({
      connectionId: 'conn-1', workItemKey: '43', userId: 'user-1', repoId: 'repo-1', createdInFactory: true, origin: 'composer',
      issueUrl: 'https://github.com/octo/widgets/issues/43', title: 'Newest', createdAt: clock, updatedAt: clock,
    });
    const queued = () => metadata.listDueOutbox().flatMap(({ items }) => items.map(({ repositoryPath }) => repositoryPath));
    await sync.pollBranches();
    expect(queued()).toEqual([run ? 'runs/run-42.json' : 'work-items/43.json']);

    if (run) run.takenOver = true;
    else db.exec("DELETE FROM work_item_metadata WHERE work_item_key = '43'");
    await sync.flushDueOutbox();
    expect(metadata.pendingCount('conn-1')).toBe(0);
    expect(github.commits.size).toBe(published);

    await sync.pollBranches();
    expect(queued()).toEqual(['work-items/42.json']);
    for (let round = 0; round < 3; round += 1) {
      await sync.flushDueOutbox();
      await sync.pollBranches();
      expect(metadata.pendingCount('conn-1')).toBe(0);
    }
    expect(github.commits.size).toBe(published + 1);
    expect(github.tree().get(RUN_METADATA_SCHEMA_PATH)).toEqual(Buffer.from(currentRunSchema.bytes));
  },
);

it('queues no format upgrade for a current, drifted, held, unhydrated or empty branch', async () => {
  const { branches, metadata, sync, start, github, head } = await upgradeFixture();
  await sync.pollBranches();
  expect(metadata.pendingCount('conn-1')).toBe(0);

  const old = github.push({ [RUN_METADATA_SCHEMA_PATH]: readRunSchema('v54') });
  branches.advanceHead('conn-1', { commitSha: old });
  expect(branches.get('conn-1')).toMatchObject({ state: 'ready', lastHydratedCommitSha: head });
  expect(sync.enqueueFormatUpgrade('conn-1', 'user-1')).toBe(false);

  branches.markHydrated('conn-1', old);
  // An ownership conflict found while the format is being read must win.
  github.hooks.onRequest = (path) => {
    if (path === `/contents/${RUN_METADATA_SCHEMA_PATH}`) branches.markDrifted('conn-1', {
      reasonCode: 'EXTERNAL_COMMITS_DETECTED', observedHeadSha: old, disputedRunPath: 'runs/run-1.json',
    });
    return undefined;
  };
  await sync.pollBranches();
  expect(branches.get('conn-1')?.state).toBe('drifted');
  expect(sync.enqueueFormatUpgrade('conn-1', 'user-1')).toBe(false);
  await start().pollBranches();
  expect(metadata.pendingCount('conn-1')).toBe(0);
  expect([...branches.ownershipHolds('conn-1')]).toEqual(['runs/run-1.json']);
  db.exec('DELETE FROM artifact_ownership_holds');
  branches.markDrifted('conn-1', { reasonCode: 'FOREIGN_BRANCH_CONTENT', observedHeadSha: old });
  expect(sync.enqueueFormatUpgrade('conn-1', 'user-1')).toBe(false);

  db.exec("UPDATE artifact_branches SET state = 'ready', reason_code = NULL; DELETE FROM work_item_metadata");
  expect(sync.enqueueFormatUpgrade('conn-1', 'user-1')).toBe(false);
  expect(metadata.pendingCount('conn-1')).toBe(0);
});

it('prefers the newest owned run, then the newest work item, for a format upgrade', () => {
  const branches = seedReadyBranch(2, sha('a'));
  branches.markHydrated('conn-1', sha('a'));
  const metadata = createMetadataStore(db, () => clock);
  let run: { runId: string; snapshotVersion: number } | undefined;
  const sync = createMetadataSyncService({
    db, metadata, branches, artifacts: makeArtifactsMock(), instance: createFactoryInstanceStore(db, { now: () => clock }),
    resolveConnection: () => connection,
    resolveOwnerAlias: async () => ({ ownerAlias: 'octo' }),
    newestOwnedRun: (connectionId, userId) => (connectionId === 'conn-1' && userId === 'user-1' ? run : undefined),
    now: () => clock,
  });
  for (const [workItemKey, createdAt] of [['7', 1_000], ['8', 3_000], ['9', 2_000]] as const) {
    metadata.upsertWorkItem({
      connectionId: 'conn-1', workItemKey, userId: 'user-1', repoId: 'repo-1', createdInFactory: true, origin: 'composer',
      issueUrl: `https://github.com/octo/widgets/issues/${workItemKey}`, title: 'Item', createdAt, updatedAt: createdAt,
    });
  }
  const queued = () => metadata.listDueOutbox()[0]?.items.map(({ entityKind, entityKey, targetVersion }) => [entityKind, entityKey, targetVersion]);
  expect(sync.enqueueFormatUpgrade('conn-1', 'user-1')).toBe(true);
  expect(queued()).toEqual([['work_item', '8', 3_000]]);

  metadata.cancelOutbox('conn-1', 'work_item', '8');
  run = { runId: 'run-9', snapshotVersion: 4 };
  expect(sync.enqueueFormatUpgrade('conn-1', 'user-1')).toBe(true);
  expect(queued()).toEqual([['run', 'run-9', 4]]);
});

it("keeps draft details and attachments that an update doesn't mention, and replaces those it does", () => {
  const metadata = createMetadataStore(db, () => clock);
  const base = {
    connectionId: 'conn-1', workItemKey: '7', userId: 'user-1', repoId: 'repo-1', createdInFactory: true, origin: 'composer',
    issueUrl: 'https://github.com/octo/widgets/issues/7', title: 'Item',
  } as const;
  const attachment = (name: string) => ({ repositoryPath: `attachments/${name}`, commitSha: sha('c'), mimeType: 'image/png', displayName: name });
  const draftMeta = { enhancedWithCopilot: false, visualEvidenceIncluded: true };
  expect(metadata.upsertWorkItem(base)).toMatchObject({ draftMeta: null, attachments: [] });
  const attachments = [attachment('z.png'), attachment('a.png')];
  expect(metadata.upsertWorkItem({ ...base, draftMeta, attachments })).toMatchObject({ draftMeta, attachments });
  expect(metadata.upsertWorkItem({ ...base, title: 'Renamed' })).toMatchObject({ title: 'Renamed', draftMeta, attachments });
  expect(metadata.getWorkItem('conn-1', '7')).toMatchObject({ draftMeta, attachments });
  expect(metadata.newestWorkItem('conn-1')).toMatchObject({ draftMeta, attachments });
  metadata.upsertWorkItem({ ...base, attachments: [attachment('b.png')] });
  expect(metadata.getWorkItem('conn-1', '7')).toMatchObject({ draftMeta, attachments: [attachment('b.png')] });
  metadata.upsertWorkItem({ ...base, draftMeta: null, attachments: [] });
  expect(metadata.getWorkItem('conn-1', '7')).toMatchObject({ draftMeta: null, attachments: [] });
});

const publishedVersion = (github: ReturnType<typeof fakeGitHub>) =>
  JSON.parse(github.tree().get('runs/run-42.json')!.toString('utf8')).snapshotVersion;
const currentRunSchema = getBranchMetadataSchemaArtifacts().find(({ namespace }) => namespace === 'runs')!;

it.each([
  { format: 'v1 manifest', files: { [ARTIFACT_MANIFEST_PATH]: manifestJson(v1Manifest) }, manifestVersion: 1 },
  { format: 'v54 schema', files: { [RUN_METADATA_SCHEMA_PATH]: readRunSchema('v54') }, manifestVersion: 2 },
])('upgrades a $format with one commit of a run, however often it is queued', async ({ files, manifestVersion }) => {
  const { github, metadata, sync, published } = await upgradeFixture(files, manifestVersion, { version: 4, synced: 0 });
  await sync.pollBranches();
  await sync.flushDueOutbox();
  expect(github.commits.size).toBe(published + 1);
  expect(github.tree().get(ARTIFACT_MANIFEST_PATH)!.toString('utf8')).toBe(manifestJson(currentManifest));
  expect(github.tree().get(RUN_METADATA_SCHEMA_PATH)).toEqual(Buffer.from(currentRunSchema.bytes));

  // The branch is current now, so queuing the same run again completes without a commit.
  clock += 1_000;
  expect(sync.enqueueFormatUpgrade('conn-1', 'user-1')).toBe(true);
  await sync.flushDueOutbox();
  expect(metadata.pendingCount('conn-1')).toBe(0);
  expect(github.commits.size).toBe(published + 1);
});

it('commits nothing for a queued upgrade when another write upgraded the branch first', async () => {
  const run = { version: 4, synced: 0 };
  const { github, branches, metadata, sync, published } = await upgradeFixture(
    { [RUN_METADATA_SCHEMA_PATH]: readRunSchema('v54') }, 2, run);
  await sync.pollBranches();
  const before = github.tree().get('runs/run-42.json')!;

  // Another device upgrades the branch with its own run.
  const upgraded = github.push({
    [RUN_METADATA_SCHEMA_PATH]: currentRunSchema.bytes,
    'runs/run-other.json': JSON.stringify({ ...sampleSnapshot, runId: 'run-other' }),
  });
  await sync.flushDueOutbox();
  expect(github.commits.size).toBe(published + 1);
  expect(branches.get('conn-1')).toMatchObject({ state: 'ready', lastFactoryCommitSha: upgraded, lastHydratedCommitSha: upgraded });
  expect(github.tree().get('runs/run-42.json')).toEqual(before);
  expect(metadata.pendingCount('conn-1')).toBe(0);
  expect(metadata.listSyncedBlobs('conn-1').get('runs/run-42.json')?.blobSha).toBe(gitBlob(before));

  // On this device, the upgrade is queued while a flush of another record is under way.
  const old = github.push({ [RUN_METADATA_SCHEMA_PATH]: readRunSchema('v54') });
  branches.advanceHead('conn-1', { commitSha: old });
  branches.markHydrated('conn-1', old);
  metadata.enqueueOutbox({ connectionId: 'conn-1', userId: 'user-1', entityKind: 'work_item', entityKey: '42',
    repositoryPath: 'work-items/42.json', targetVersion: clock });
  let queued = false;
  github.hooks.onRequest = () => {
    if (!queued) queued = sync.enqueueFormatUpgrade('conn-1', 'user-1');
    return undefined;
  };
  await sync.flushDueOutbox();
  expect(metadata.pendingCount('conn-1')).toBe(1);
  await sync.flushDueOutbox();
  expect(github.commits.size).toBe(published + 3);
  expect(metadata.pendingCount('conn-1')).toBe(0);
});

it.each([
  { retry: 'the same version', newer: false, commits: 1 },
  { retry: 'a newer version queued meanwhile', newer: true, commits: 2 },
])('ends a lost upgrade response with one upgrade commit, then publishes only $retry', async ({ newer, commits }) => {
  const run = { version: 4, synced: 0 };
  const { github, metadata, sync, published } = await upgradeFixture(
    { [RUN_METADATA_SCHEMA_PATH]: readRunSchema('v54') }, 2, run);
  await sync.pollBranches();
  github.hooks.loseCommitResponse = true;
  await sync.flushDueOutbox();
  expect(github.commits.size).toBe(published + 1);
  expect(metadata.pendingCount('conn-1')).toBe(1);

  if (newer) {
    run.version = 5;
    sync.enqueueRunSnapshot('conn-1', 'user-1', 'run-42', 5);
  }
  for (let retry = 0; retry < 3; retry += 1) {
    clock += 10 * 60_000;
    await sync.flushDueOutbox();
  }
  expect(github.commits.size).toBe(published + commits);
  expect(publishedVersion(github)).toBe(run.version);
  expect(github.tree().get(RUN_METADATA_SCHEMA_PATH)).toEqual(Buffer.from(currentRunSchema.bytes));
  expect(metadata.pendingCount('conn-1')).toBe(0);
  expect(run.synced).toBe(run.version);
});

it('still publishes an already synced run that the branch no longer holds', async () => {
  const run = { version: 4, synced: 0 };
  const { github, metadata, sync, published } = await upgradeFixture(
    { 'runs/run-42.json': JSON.stringify({ ...sampleSnapshot, snapshotVersion: 3 }) }, 2, run);
  sync.enqueueRunSnapshot('conn-1', 'user-1', 'run-42', 4);
  await sync.flushDueOutbox();
  expect(github.commits.size).toBe(published + 1);
  expect(publishedVersion(github)).toBe(4);
  expect(metadata.pendingCount('conn-1')).toBe(0);
});

// Device B's edit of work item 42 lands on the branch. As after Jobs Sync, this device knows the new head but has not hydrated it.
function pushFromDeviceB({ github, branches }: Pick<Awaited<ReturnType<typeof upgradeFixture>>, 'github' | 'branches'>, at: number) {
  const published = JSON.parse(github.tree().get('work-items/42.json')!.toString('utf8')) as WorkItemBranchMetadata;
  const edited: WorkItemBranchMetadata = {
    ...published, title: 'Edited on B', updatedAt: new Date(at).toISOString(),
    createdBy: { ownerAlias: 'octo', deviceId: 'dev-2', deviceName: 'Laptop' },
    attachments: [{
      repositoryPath: 'attachments/shot.png', commitSha: sha('c'), mimeType: 'image/png', displayName: 'shot.png',
    }],
  };
  branches.advanceHead('conn-1', { commitSha: github.push({ 'work-items/42.json': JSON.stringify(edited) }) });
  return edited;
}
const workItemOnBranch = (github: ReturnType<typeof fakeGitHub>, key: string) =>
  JSON.parse(github.tree().get(`work-items/${key}.json`)!.toString('utf8')) as WorkItemBranchMetadata;

it("keeps another device's newer work item when a queued format upgrade republishes it", async () => {
  const { github, branches, metadata, sync, published } = await upgradeFixture({ [RUN_METADATA_SCHEMA_PATH]: readRunSchema('v54') });
  await sync.pollBranches();
  expect(metadata.pendingCount('conn-1')).toBe(1);
  const edited = pushFromDeviceB({ github, branches }, clock + 5_000);

  await sync.flushDueOutbox();
  expect(workItemOnBranch(github, '42')).toEqual(edited);
  expect(github.tree().get(RUN_METADATA_SCHEMA_PATH)).toEqual(Buffer.from(currentRunSchema.bytes));
  expect(metadata.pendingCount('conn-1')).toBe(0);
  await sync.pollBranches();
  await sync.flushDueOutbox();
  expect(github.commits.size).toBe(published + 2);
  expect(branches.get('conn-1')).toMatchObject({ state: 'ready', lastHydratedCommitSha: [...github.commits.keys()].at(-1) });
});

it("keeps another device's work item edit when a later local run change is published", async () => {
  const { github, branches, metadata, sync, published } = await upgradeFixture();
  const edited = pushFromDeviceB({ github, branches }, clock);
  clock += 5_000;
  sync.notifyWorkItemRunChanged('conn-1', 'user-1', '42');

  await sync.flushDueOutbox();
  expect(workItemOnBranch(github, '42')).toEqual({ ...edited, updatedAt: new Date(clock).toISOString() });
  expect(metadata.pendingCount('conn-1')).toBe(0);
  expect(github.commits.size).toBe(published + 2);
});

it('defers work items while the head cannot be hydrated, then publishes them', async () => {
  const { github, branches, metadata, sync, published } = await upgradeFixture();
  const edited = pushFromDeviceB({ github, branches }, clock);
  sync.notifyWorkItemRunChanged('conn-1', 'user-1', '42');
  const unreadable = `/git/blobs/${gitBlob(github.tree().get('work-items/42.json')!)}`;
  github.hooks.onRequest = (path) => path === unreadable
    ? Response.json({ message: 'Unavailable' }, { status: 503 }) : undefined;
  await sync.flushDueOutbox();
  expect(github.commits.size).toBe(published + 1);
  expect(workItemOnBranch(github, '42')).toEqual(edited);
  expect(metadata.pendingCount('conn-1')).toBe(1);
  expect(metadata.listDueOutbox()).toEqual([]);

  github.hooks.onRequest = undefined;
  clock += 5_000;
  expect(metadata.listDueOutbox()[0]?.items).toMatchObject([{ attempts: 1, lastErrorCode: 'PROVIDER_ERROR' }]);
  await sync.flushDueOutbox();
  expect(workItemOnBranch(github, '42')).toMatchObject({ title: 'Edited on B', attachments: edited.attachments });
  expect(metadata.pendingCount('conn-1')).toBe(0);
  expect(github.commits.size).toBe(published + 2);
});

it.each([
  { write: 'format upgrade', format: { [RUN_METADATA_SCHEMA_PATH]: readRunSchema('v54') } },
  { write: 'ordinary write', format: {} },
])('holds a queued $write while a work item on the branch is unreadable, then keeps its newer content', async ({ write, format }) => {
  const { github, branches, metadata, sync, published } = await upgradeFixture(format);
  if (write === 'format upgrade') await sync.pollBranches();
  const edited = pushFromDeviceB({ github, branches }, clock + 5_000);
  const other = { ...edited, workItemKey: '43', issueUrl: 'https://github.com/octo/widgets/issues/43', title: 'Also from B' };
  const head = github.push({ 'work-items/43.json': JSON.stringify(other) });
  branches.advanceHead('conn-1', { commitSha: head });
  if (write === 'ordinary write') sync.notifyWorkItemRunChanged('conn-1', 'user-1', '42');
  const pushed = github.commits.size;
  expect(pushed).toBe(published + 2);

  const exporter = new InMemoryLogRecordExporter();
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] }));
  const reads = { unreadable: 0, readable: 0 };
  const blobPath = (key: string) => `/git/blobs/${gitBlob(github.tree().get(`work-items/${key}.json`)!)}`;
  const [unreadable, readable] = [blobPath('42'), blobPath('43')];
  github.hooks.onRequest = (path) => {
    if (path === readable) reads.readable += 1;
    if (path !== unreadable) return undefined;
    reads.unreadable += 1;
    return Response.json({ message: 'Not Found' }, { status: 404 });
  };
  try {
    await sync.flushDueOutbox();
    expect(github.commits.size).toBe(pushed);
    expect(workItemOnBranch(github, '42')).toEqual(edited);
    // The row waits, so flushing again does nothing. Each poll reads only the unreadable blob again, once.
    await sync.flushDueOutbox();
    expect(reads).toEqual({ unreadable: 1, readable: 1 });
    await sync.pollBranches();
    expect(reads).toEqual({ unreadable: 2, readable: 1 });
    expect(await sync.hydrateConnection(requester, 'conn-1', head)).toEqual({
      workItemsHydrated: 0, runsHydrated: 0, skippedInvalid: 0,
      unreadableWorkItems: { headSha: head, repositoryPaths: ['work-items/42.json'] },
    });
    expect(exporter.getFinishedLogRecords().filter(({ body }) => body === 'ARTIFACT_METADATA_BLOB_HYDRATION_FAILED')).toHaveLength(3);
  } finally {
    logs.disable();
  }
  expect(github.commits.size).toBe(pushed);
  expect(branches.get('conn-1')).toMatchObject({ state: 'ready', lastHydratedCommitSha: expect.not.stringMatching(head) });
  expect(metadata.getWorkItem('conn-1', '43')?.title).toBe('Also from B');
  expect(metadata.pendingCount('conn-1')).toBe(1);
  expect(metadata.listDueOutbox()).toEqual([]);

  github.hooks.onRequest = undefined;
  clock += 5_000;
  expect(metadata.listDueOutbox()[0]?.items).toMatchObject([{ attempts: 1, lastErrorCode: 'TEMPORARILY_UNAVAILABLE' }]);
  await sync.flushDueOutbox();
  await sync.pollBranches();
  await sync.flushDueOutbox();
  expect(workItemOnBranch(github, '42')).toMatchObject({ title: 'Edited on B', attachments: edited.attachments, createdBy: edited.createdBy });
  expect(github.commits.size).toBe(pushed + 1);
  expect(metadata.pendingCount('conn-1')).toBe(0);
});

const unreadableBlob = (github: ReturnType<typeof fakeGitHub>, path: string) =>
  `/git/blobs/${gitBlob(github.tree().get(path)!)}`;
const blobMissing = () => Response.json({ message: 'Not Found' }, { status: 404 });

it.each(['stays put', 'moves during the write'])(
  'publishes a run and another work item while one work item is unreadable and the branch head %s', async (head) => {
    const run = { version: 1, synced: 0 };
    const { github, branches, metadata, sync } = await upgradeFixture({}, 2, run);
    const edited = pushFromDeviceB({ github, branches }, clock + 5_000);
    const unreadable = unreadableBlob(github, 'work-items/42.json');
    let race = head === 'moves during the write';
    github.hooks.onRequest = (path) => {
      if (path === unreadable) return blobMissing();
      if (path === '/graphql' && race) {
        race = false;
        github.push({ 'work-items/44.json': JSON.stringify({
          ...edited, workItemKey: '44', issueUrl: 'https://github.com/octo/widgets/issues/44',
        }) });
      }
      return undefined;
    };
    const publishRun = async (version: number) => {
      run.version = version;
      sync.enqueueRunSnapshot('conn-1', 'user-1', 'run-42', version);
      await sync.flushDueOutbox();
      expect(publishedVersion(github)).toBe(version);
      expect(workItemOnBranch(github, '42')).toEqual(edited);
      const tip = [...github.commits.keys()].at(-1);
      expect(branches.get('conn-1')).toMatchObject({
        state: 'ready', lastFactoryCommitSha: tip, lastHydratedCommitSha: expect.not.stringMatching(tip!),
      });
    };

    sync.notifyWorkItemRunChanged('conn-1', 'user-1', '42');
    sync.recordCreatedWorkItem(requester, connection, {
      workItemKey: '43', issueUrl: 'https://github.com/octo/widgets/issues/43', title: 'New here', origin: 'composer', createdAt: clock,
    });
    await publishRun(2);
    expect(workItemOnBranch(github, '43').title).toBe('New here');
    expect(metadata.pendingCount('conn-1')).toBe(1);
    expect(metadata.listDueOutbox()).toEqual([]);

    // Later writes of the others leave it alone too, both before its retry is due and with it.
    await publishRun(3);
    clock += 5_000;
    expect(metadata.listDueOutbox()[0]?.items).toMatchObject([
      { entityKey: '42', attempts: 1, lastErrorCode: 'TEMPORARILY_UNAVAILABLE' },
    ]);
    await publishRun(4);
    await sync.pollBranches();
    expect(metadata.listDueOutbox()).toEqual([]);
    expect(metadata.pendingCount('conn-1')).toBe(1);

    github.hooks.onRequest = undefined;
    clock += 10_000;
    const waited = github.commits.size;
    await sync.flushDueOutbox();
    expect(workItemOnBranch(github, '42')).toMatchObject({
      title: 'Edited on B', attachments: edited.attachments, createdBy: edited.createdBy,
    });
    expect(github.commits.size).toBe(waited + 1);
    expect(metadata.pendingCount('conn-1')).toBe(0);
    await sync.pollBranches();
    await sync.flushDueOutbox();
    expect(github.commits.size).toBe(waited + 1);
    expect(branches.get('conn-1')?.lastHydratedCommitSha).toBe([...github.commits.keys()].at(-1));
  });

it('completes a waiting work item without a commit when the branch already holds its content', async () => {
  const { github, branches, metadata, sync } = await upgradeFixture();
  const edited = pushFromDeviceB({ github, branches }, clock + 5_000);
  // The bytes this installation would write for B's edit.
  const { workItemKey, ...rest } = edited;
  branches.advanceHead('conn-1', { commitSha: github.push({
    'work-items/42.json': `${JSON.stringify({
      schemaVersion: rest.schemaVersion, kind: rest.kind, provider: rest.provider, repositoryId: rest.repositoryId, workItemKey,
      issueUrl: rest.issueUrl, title: rest.title, createdInFactory: rest.createdInFactory, origin: rest.origin,
      createdAt: rest.createdAt, updatedAt: rest.updatedAt, createdBy: rest.createdBy, attachments: rest.attachments, runs: rest.runs,
    }, null, 2)}\n`,
  }) });
  sync.notifyWorkItemRunChanged('conn-1', 'user-1', '42');
  const pushed = github.commits.size;
  const unreadable = unreadableBlob(github, 'work-items/42.json');
  github.hooks.onRequest = (path) => path === unreadable ? blobMissing() : undefined;
  await sync.flushDueOutbox();
  expect(metadata.pendingCount('conn-1')).toBe(1);

  github.hooks.onRequest = undefined;
  clock += 5_000;
  await sync.flushDueOutbox();
  await sync.pollBranches();
  expect(metadata.pendingCount('conn-1')).toBe(0);
  expect(workItemOnBranch(github, '42')).toEqual(edited);
  expect(github.commits.size).toBe(pushed);
});

it('does not let the backoff of an unreadable work item delay a run whose write failed once', async () => {
  const run = { version: 1, synced: 0 };
  const { github, branches, metadata, sync } = await upgradeFixture({}, 2, run);
  pushFromDeviceB({ github, branches }, clock + 5_000);
  const unreadable = unreadableBlob(github, 'work-items/42.json');
  github.hooks.onRequest = (path) => path === unreadable ? blobMissing()
    : path === '/graphql' ? Response.json({ message: 'Unavailable' }, { status: 503 }) : undefined;
  sync.notifyWorkItemRunChanged('conn-1', 'user-1', '42');
  for (const wait of [5_000, 10_000, 20_000]) {
    await sync.flushDueOutbox();
    expect(metadata.listDueOutbox()).toEqual([]);
    clock += wait;
  }
  run.version = 2;
  sync.enqueueRunSnapshot('conn-1', 'user-1', 'run-42', 2);
  await sync.flushDueOutbox();
  clock += 5_000;
  expect(metadata.listDueOutbox()[0]?.items).toMatchObject([{ entityKind: 'run', attempts: 1 }]);
});

it('does not upgrade the format of a branch until its unreadable work item was read', async () => {
  const { github, branches, metadata, sync } = await upgradeFixture();
  pushFromDeviceB({ github, branches }, clock + 5_000);
  branches.advanceHead('conn-1', { commitSha: github.push({ [RUN_METADATA_SCHEMA_PATH]: readRunSchema('v54') }) });
  const unreadable = unreadableBlob(github, 'work-items/42.json');
  github.hooks.onRequest = (path) => path === unreadable ? blobMissing() : undefined;
  await sync.pollBranches();
  expect(metadata.pendingCount('conn-1')).toBe(0);
  github.hooks.onRequest = undefined;
  await sync.pollBranches();
  expect(metadata.pendingCount('conn-1')).toBe(1);
});

it('holds every write while a run is unreadable, even if a work item is unreadable too', async () => {
  const run = { version: 1, synced: 0 };
  const { github, branches, metadata, sync } = await upgradeFixture({}, 2, run);
  pushFromDeviceB({ github, branches }, clock + 5_000);
  const head = github.push({ 'runs/run-77.json': JSON.stringify({ ...sampleSnapshot, runId: 'run-77' }) });
  branches.advanceHead('conn-1', { commitSha: head });
  const unreadable = ['work-items/42.json', 'runs/run-77.json'].map((path) => unreadableBlob(github, path));
  github.hooks.onRequest = (path) => unreadable.includes(path) ? blobMissing() : undefined;
  run.version = 2;
  sync.enqueueRunSnapshot('conn-1', 'user-1', 'run-42', 2);
  const pushed = github.commits.size;
  const exporter = new InMemoryLogRecordExporter();
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] }));
  try {
    await expect(sync.hydrateConnection(requester, 'conn-1', head)).rejects.toMatchObject({ code: 'TEMPORARILY_UNAVAILABLE' });
    expect(exporter.getFinishedLogRecords().filter(({ body }) => body === 'ARTIFACT_METADATA_BLOB_HYDRATION_FAILED')).toHaveLength(1);
  } finally {
    logs.disable();
  }
  await sync.flushDueOutbox();
  expect(github.commits.size).toBe(pushed);
  expect(metadata.pendingCount('conn-1')).toBe(1);
  expect(metadata.listDueOutbox()).toEqual([]);
});

it('holds every write when the head moves while a work item is found unreadable', async () => {
  const run = { version: 1, synced: 0 };
  const { github, branches, metadata, sync } = await upgradeFixture({}, 2, run);
  pushFromDeviceB({ github, branches }, clock + 5_000);
  const unreadable = unreadableBlob(github, 'work-items/42.json');
  let taken = false;
  github.hooks.onRequest = (path) => {
    if (path !== unreadable) return undefined;
    if (!taken) {
      // Jobs Sync records a head with a takeover that nobody has read yet.
      taken = true;
      branches.advanceHead('conn-1', { commitSha: github.push({
        'runs/run-42.json': JSON.stringify({ ...sampleSnapshot, snapshotVersion: 9 }),
      }) });
    }
    return blobMissing();
  };
  run.version = 2;
  sync.enqueueRunSnapshot('conn-1', 'user-1', 'run-42', 2);
  await sync.flushDueOutbox();
  expect(publishedVersion(github)).toBe(9);
  clock += 5_000;
  expect(metadata.listDueOutbox()[0]?.items).toMatchObject([{ entityKind: 'run', attempts: 1, lastErrorCode: 'RUN_STATE_CHANGED' }]);
});

it('keeps an ownership hold until its run is verified and every work item was read', async () => {
  const run = { version: 1, synced: 0 };
  const { github, branches, metadata, sync } = await upgradeFixture({}, 2, run);
  pushFromDeviceB({ github, branches }, clock + 5_000);
  const head = branches.get('conn-1')!.lastFactoryCommitSha!;
  branches.markDrifted('conn-1', {
    reasonCode: 'EXTERNAL_COMMITS_DETECTED', observedHeadSha: head, disputedRunPath: 'runs/run-42.json',
  });
  const unreadable = unreadableBlob(github, 'work-items/42.json');
  github.hooks.onRequest = (path) => path === unreadable ? blobMissing() : undefined;
  run.version = 2;
  sync.enqueueRunSnapshot('conn-1', 'user-1', 'run-42', 2);
  await sync.hydrateConnection(requester, 'conn-1', head);
  await sync.flushDueOutbox();
  expect(publishedVersion(github)).toBe(1);
  expect(branches.get('conn-1')).toMatchObject({ state: 'drifted', lastHydratedCommitSha: expect.not.stringMatching(head) });
  expect([...branches.ownershipHolds('conn-1')]).toEqual(['runs/run-42.json']);

  github.hooks.onRequest = undefined;
  await sync.hydrateConnection(requester, 'conn-1', head);
  expect(branches.get('conn-1')).toMatchObject({ state: 'ready', lastHydratedCommitSha: head });
  clock += 5_000;
  await sync.flushDueOutbox();
  expect(publishedVersion(github)).toBe(2);
  expect(metadata.pendingCount('conn-1')).toBe(0);
});

it('publishes a new work item that the unhydrated head does not hold yet', async () => {
  const { github, branches, metadata, sync, published } = await upgradeFixture();
  const edited = pushFromDeviceB({ github, branches }, clock);
  sync.recordCreatedWorkItem(requester, connection, {
    workItemKey: '43', issueUrl: 'https://github.com/octo/widgets/issues/43', title: 'New here', origin: 'composer', createdAt: clock,
  });
  await sync.flushDueOutbox();
  expect(workItemOnBranch(github, '43')).toMatchObject({ workItemKey: '43', title: 'New here' });
  expect(workItemOnBranch(github, '42')).toEqual(edited);
  expect(metadata.getWorkItem('conn-1', '42')?.title).toBe('Edited on B');
  expect(metadata.pendingCount('conn-1')).toBe(0);
  expect(github.commits.size).toBe(published + 2);
});

type Fixture = Awaited<ReturnType<typeof upgradeFixture>>;

/** Pauses the first read of what `path` holds now, once the repository has answered, until `resume` is called. */
function pauseRead({ github, artifacts }: Pick<Fixture, 'github' | 'artifacts'>, path: string) {
  const paused = gitBlob(github.tree().get(path)!);
  const [reached, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const read = artifacts.readBlobBySha.bind(artifacts);
  let first = true;
  vi.spyOn(artifacts, 'readBlobBySha').mockImplementation(async (...args) => {
    const bytes = await read(...args);
    if (args[2] === paused && first) {
      first = false;
      reached.resolve();
      await gate.promise;
    }
    return bytes;
  });
  return { reached: reached.promise, resume: () => gate.resolve() };
}

// Device B changes work items again. This device records the new head, but nobody has read it yet.
function pushAgain({ github, branches }: Pick<Fixture, 'github' | 'branches'>, changes: Record<string, object | Buffer>) {
  const head = github.push(Object.fromEntries(Object.entries(changes).map(([key, item]) =>
    [`work-items/${key}.json`, item instanceof Buffer ? item : JSON.stringify(item)])));
  branches.advanceHead('conn-1', { commitSha: head });
  return head;
}
const syncedBlob = (metadata: Fixture['metadata'], key: string) =>
  metadata.listSyncedBlobs('conn-1').get(`work-items/${key}.json`)?.blobSha;
const blobOnBranch = (github: Fixture['github'], key: string) => gitBlob(github.tree().get(`work-items/${key}.json`)!);

it('keeps and publishes the newer work item when a slow read of an older head finishes last', async () => {
  const fixture = await upgradeFixture();
  const { github, branches, metadata, sync, published } = fixture;
  const older = pushFromDeviceB(fixture, clock + 5_000);
  const read = pauseRead(fixture, 'work-items/42.json');
  const slow = sync.hydrateConnection(requester, 'conn-1', branches.get('conn-1')!.lastFactoryCommitSha!);
  await read.reached;

  const newer = { ...older, title: 'Edited again on B', updatedAt: new Date(clock + 9_000).toISOString() };
  const head = pushAgain(fixture, { 42: newer });
  await sync.pollBranches();
  expect(branches.get('conn-1')?.lastHydratedCommitSha).toBe(head);
  const local = metadata.getWorkItem('conn-1', '42');
  expect(local?.title).toBe('Edited again on B');

  read.resume();
  expect(await slow).toEqual({ workItemsHydrated: 0, runsHydrated: 0, skippedInvalid: 0, superseded: true });
  expect(metadata.getWorkItem('conn-1', '42')).toEqual(local);
  expect(syncedBlob(metadata, '42')).toBe(blobOnBranch(github, '42'));
  expect(branches.get('conn-1')).toMatchObject({ state: 'ready', lastHydratedCommitSha: head });

  clock += 20_000;
  sync.notifyWorkItemRunChanged('conn-1', 'user-1', '42');
  await sync.flushDueOutbox();
  expect(workItemOnBranch(github, '42')).toEqual({ ...newer, updatedAt: new Date(clock).toISOString() });
  expect(github.commits.size).toBe(published + 3);
  expect(metadata.pendingCount('conn-1')).toBe(0);
});

it.each(['poll', 'flush'])('changes nothing once a newer head is recorded, and the next %s reads that head', async (next) => {
  const fixture = await upgradeFixture();
  const { github, branches, metadata, sync } = fixture;
  const older = pushFromDeviceB(fixture, clock + 5_000);
  const read = pauseRead(fixture, 'work-items/42.json');
  const before = [metadata.getWorkItem('conn-1', '42'), syncedBlob(metadata, '42')];
  const slow = sync.hydrateConnection(requester, 'conn-1', branches.get('conn-1')!.lastFactoryCommitSha!);
  await read.reached;
  const head = pushAgain(fixture, { 42: { ...older, title: 'Edited again on B' } });
  read.resume();
  expect(await slow).toMatchObject({ superseded: true });
  expect([metadata.getWorkItem('conn-1', '42'), syncedBlob(metadata, '42')]).toEqual(before);
  expect(branches.get('conn-1')).toMatchObject({ state: 'ready', lastHydratedCommitSha: expect.not.stringMatching(head) });

  if (next === 'poll') await sync.pollBranches();
  else {
    sync.notifyWorkItemRunChanged('conn-1', 'user-1', '42');
    await sync.flushDueOutbox();
    expect(workItemOnBranch(github, '42').title).toBe('Edited again on B');
    expect(metadata.pendingCount('conn-1')).toBe(0);
  }
  expect(metadata.getWorkItem('conn-1', '42')?.title).toBe('Edited again on B');
  expect(branches.get('conn-1')?.lastHydratedCommitSha).toBe([...github.commits.keys()].at(-1));
});

it('defers a queued write when the head moves while the flush reads the older one', async () => {
  const fixture = await upgradeFixture();
  const { github, branches, metadata, sync } = fixture;
  const older = pushFromDeviceB(fixture, clock + 5_000);
  sync.notifyWorkItemRunChanged('conn-1', 'user-1', '42');
  const read = pauseRead(fixture, 'work-items/42.json');
  const flush = sync.flushDueOutbox();
  await read.reached;
  const newer = { ...older, title: 'Edited again on B' };
  pushAgain(fixture, { 42: newer });
  const pushed = github.commits.size;
  read.resume();
  await flush;
  expect(github.commits.size).toBe(pushed);
  expect(workItemOnBranch(github, '42')).toEqual(newer);
  clock += 5_000;
  expect(metadata.listDueOutbox()[0]?.items).toMatchObject([{ attempts: 1, lastErrorCode: 'RUN_STATE_CHANGED' }]);
  await sync.flushDueOutbox();
  expect(workItemOnBranch(github, '42').title).toBe('Edited again on B');
  expect(github.commits.size).toBe(pushed + 1);
  expect(branches.get('conn-1')?.lastHydratedCommitSha).toBe([...github.commits.keys()].at(-1));
});

it('reads a work item again when an interrupted pass changed it and the newer head restored it', async () => {
  const fixture = await upgradeFixture();
  const { github, branches, metadata, sync } = fixture;
  const original = github.tree().get('work-items/42.json')!;
  const edited = pushFromDeviceB(fixture, clock + 5_000);
  pushAgain(fixture, { 43: { ...edited, workItemKey: '43', issueUrl: 'https://github.com/octo/widgets/issues/43' } });
  const read = pauseRead(fixture, 'work-items/43.json');
  const slow = sync.hydrateConnection(requester, 'conn-1', branches.get('conn-1')!.lastFactoryCommitSha!);
  await read.reached;
  await vi.waitFor(() => expect(metadata.getWorkItem('conn-1', '42')?.title).toBe('Edited on B'));

  const head = pushAgain(fixture, { 42: original });
  await sync.pollBranches();
  expect(branches.get('conn-1')?.lastHydratedCommitSha).toBe(head);
  expect(metadata.getWorkItem('conn-1', '42')?.title).toBe('Published');
  read.resume();
  expect(await slow).toMatchObject({ superseded: true });
  expect(metadata.getWorkItem('conn-1', '42')?.title).toBe('Published');
});

it.each(['before', 'after'])('keeps a local change when a second read of the same head finishes %s it is published', async (order) => {
  const fixture = await upgradeFixture();
  const { github, branches, metadata, sync, published } = fixture;
  const edited = pushFromDeviceB(fixture, clock);
  const head = branches.get('conn-1')!.lastFactoryCommitSha!;
  const read = pauseRead(fixture, 'work-items/42.json');
  const slow = sync.hydrateConnection(requester, 'conn-1', head);
  await read.reached;
  await sync.hydrateConnection(requester, 'conn-1', head);
  clock += 5_000;
  sync.notifyWorkItemRunChanged('conn-1', 'user-1', '42');
  if (order === 'after') await sync.flushDueOutbox();
  read.resume();
  expect((await slow).superseded).toBe(order === 'after' ? true : undefined);
  await sync.flushDueOutbox();

  expect(workItemOnBranch(github, '42')).toEqual({ ...edited, updatedAt: new Date(clock).toISOString() });
  expect(metadata.getWorkItem('conn-1', '42')).toMatchObject({ updatedAt: clock, remoteBlobSha: blobOnBranch(github, '42') });
  expect(syncedBlob(metadata, '42')).toBe(blobOnBranch(github, '42'));
  expect(github.commits.size).toBe(published + 2);
  expect(metadata.pendingCount('conn-1')).toBe(0);
});

it('does not call a head hydrated when it was replaced and recorded again while its pass was waiting', async () => {
  const fixture = await upgradeFixture();
  const { branches, metadata, sync } = fixture;
  const published = workItemOnBranch(fixture.github, '42');
  const other = { ...published, workItemKey: '43', issueUrl: 'https://github.com/octo/widgets/issues/43', title: 'Other' };
  const head = pushAgain(fixture, { 43: other });
  const read = pauseRead(fixture, 'work-items/43.json');
  const slow = sync.hydrateConnection(requester, 'conn-1', head);
  await read.reached;
  pushAgain(fixture, { 42: { ...published, title: 'Edited on B' } });
  await sync.pollBranches();
  expect(metadata.getWorkItem('conn-1', '42')?.title).toBe('Edited on B');

  // The owner resets the branch and accepts the older commit.
  branches.markReady('conn-1', { lastFactoryCommitSha: head, observedHeadSha: head });
  read.resume();
  expect(await slow).toMatchObject({ superseded: true });
  expect(branches.get('conn-1')?.lastHydratedCommitSha).not.toBe(head);
  await sync.hydrateConnection(requester, 'conn-1', head);
  expect(metadata.getWorkItem('conn-1', '42')?.title).toBe('Published');
  expect(branches.get('conn-1')?.lastHydratedCommitSha).toBe(head);
});

it('reads a head again when the branch returns to it after a newer one was partly read', async () => {
  const fixture = await upgradeFixture();
  const { github, branches, metadata, sync } = fixture;
  const head = branches.get('conn-1')!.lastFactoryCommitSha!;
  await sync.hydrateConnection(requester, 'conn-1', head);
  expect(branches.get('conn-1')?.lastHydratedCommitSha).toBe(head);
  const published = workItemOnBranch(github, '42');
  const other = { ...published, workItemKey: '43', issueUrl: 'https://github.com/octo/widgets/issues/43' };
  const newer = pushAgain(fixture, { 42: { ...published, title: 'Discarded' }, 43: other });
  const unreadable = `/git/blobs/${gitBlob(github.tree().get('work-items/43.json')!)}`;
  github.hooks.onRequest = (request) =>
    request === unreadable ? Response.json({ message: 'Not Found' }, { status: 404 }) : undefined;
  expect(await sync.hydrateConnection(requester, 'conn-1', newer)).toHaveProperty('unreadableWorkItems');
  expect(metadata.getWorkItem('conn-1', '42')?.title).toBe('Discarded');
  github.hooks.onRequest = undefined;

  // The owner resets the branch and accepts the older commit.
  branches.markReady('conn-1', { lastFactoryCommitSha: head, observedHeadSha: head });
  expect(branches.get('conn-1')?.lastHydratedCommitSha).toBeNull();
  await sync.hydrateConnection(requester, 'conn-1', head);
  expect(metadata.getWorkItem('conn-1', '42')?.title).toBe(published.title);
  expect(branches.get('conn-1')?.lastHydratedCommitSha).toBe(head);

  branches.markReady('conn-1', { lastFactoryCommitSha: head, observedHeadSha: head });
  expect(branches.get('conn-1')?.lastHydratedCommitSha).toBe(head);
});
it('reports a replaced head rather than its failed or invalid content', async () => {
  const fixture = await upgradeFixture();
  const { github, branches, sync } = fixture;
  pushFromDeviceB(fixture, clock);
  for (const failure of ['blob', 'schema']) {
    const head = github.push({
      ...(failure === 'schema' && { [WORK_ITEM_METADATA_SCHEMA_PATH]: '{' }),
      'work-items/42.json': JSON.stringify({ ...workItemOnBranch(github, '42'), title: failure }),
    });
    branches.advanceHead('conn-1', { commitSha: head });
    const path = failure === 'schema' ? WORK_ITEM_METADATA_SCHEMA_PATH : 'work-items/42.json';
    const failing = `/git/blobs/${gitBlob(github.tree().get(path)!)}`;
    github.hooks.onRequest = (request) => {
      if (request !== failing) return undefined;
      branches.advanceHead('conn-1', { commitSha: github.push({}) });
      return failure === 'schema' ? undefined : Response.json({ message: 'Unavailable' }, { status: 503 });
    };
    expect(await sync.hydrateConnection(requester, 'conn-1', head), failure)
      .toEqual({ workItemsHydrated: 0, runsHydrated: 0, skippedInvalid: 0, superseded: true });
    github.hooks.onRequest = undefined;
  }
});
