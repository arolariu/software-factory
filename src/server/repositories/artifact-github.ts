import { trace, type Span } from '@opentelemetry/api';
import { createHash, randomUUID } from 'node:crypto';
import {
  ARTIFACT_MANIFEST_PATH,
  ARTIFACT_MANIFEST_SCHEMA_VERSION,
  artifactNamespaces,
  branchMetadataSchemaPaths,
  RUN_METADATA_SCHEMA_PATH,
  WORK_ITEM_METADATA_SCHEMA_PATH,
  assertArtifactPath,
  buildArtifactManifest,
  parseArtifactManifest,
  type ArtifactBranchStatus,
  type ArtifactManifest,
  type ArtifactNamespace,
} from '../../shared/artifacts.js';
import type { ArtifactBranchDriftFileDto, ArtifactBranchDriftResponse } from '../../shared/api/job-schemas.js';
import { ATTACHMENT_MAX_BYTES, AttachmentValidationError } from '../../shared/attachments.js';
import {
  parseRunBranchSnapshot,
  parseWorkItemBranchMetadata,
  getBranchMetadataSchemaArtifacts,
  parseBranchMetadataSchemaArtifact,
  compileBranchMetadataSchemaArtifact,
  RUN_SNAPSHOT_MAX_BYTES,
  WORK_ITEM_METADATA_MAX_BYTES,
} from '../../shared/branch-metadata.js';
import {
  classifyJobPath,
  JOB_RUN_YAML_MAX_BYTES,
  JOB_YAML_MAX_BYTES,
  parseAndValidateJobArtifactFile,
  validateJobArtifactFile,
  validateJobTreeIntegrity,
  type JobArtifactDocument,
  type JobYamlDocument,
} from '../../shared/jobs-schema.js';
import { formatLineDiff } from '../../shared/line-diff.js';
import { ApiFailure } from '../http/problems.js';
import type { Requester } from '../http/portal-modules.js';
import { isGitHubName } from '../slices/identity/github-hosts.js';
import { createGitHubRest } from '../runs/github/rest.js';
import { domainScope } from '../telemetry/domain.js';
import { recordSafeFailure } from '../telemetry/errors.js';
import { logEvent } from '../telemetry/logger.js';
import type { ArtifactBranchRecord, ArtifactBranchStore } from './artifact-branch-store.js';
import {
  ARTIFACT_CANDIDATE_REF,
  ArtifactRequestIdReuseError,
  AttachmentBatchEndedError,
  type ArtifactEffect,
  type ArtifactEffectNamespace,
  type ArtifactEffectStore,
  type ArtifactEvidence,
} from './artifact-effects.js';
import type { RepositoryAccess } from './provider.js';

export type ArtifactGitHubErrorCode =
  | 'ATTACHMENT_UNCERTAIN'
  | 'ATTACHMENT_RETRYABLE'
  | 'ATTACHMENT_CONFLICT'
  | 'ATTACHMENT_ABANDONED';

export class ArtifactStaleHeadError extends Error {
  readonly connectionId: string;
  readonly expectedHeadSha: string;
  readonly currentHeadSha: string;
  readonly effectId?: string;
  constructor(connectionId: string, expectedHeadSha: string, currentHeadSha: string, effectId?: string) {
    super('Artifact branch head advanced with owner-verified commits before write.');
    this.name = 'ArtifactStaleHeadError';
    this.connectionId = connectionId;
    this.expectedHeadSha = expectedHeadSha;
    this.currentHeadSha = currentHeadSha;
    if (effectId !== undefined) this.effectId = effectId;
  }
}

export interface ArtifactTreeEntry {
  path: string;
  sha: string;
  size: number;
}

export interface CommitArtifactFile {
  repositoryPath: string;
  displayName: string;
  mimeType: string;
  bytes: Buffer;
}

export interface CommitArtifactsInput {
  scopeId: string;
  namespace: ArtifactNamespace;
  requestId: string;
  primaryPath: string;
  files: readonly CommitArtifactFile[];
  commitMessage: string;
  expectedBaseSha?: string | null;
}

export interface ArtifactGitHubOptions {
  branches: ArtifactBranchStore;
  effects: ArtifactEffectStore;
  resolve(requester: Requester, connectionId: string): Promise<{ connection: RepositoryAccess; token: string; subject: string }>;
  resolveOwnerAlias(requester: Requester): Promise<{ ownerAlias: string }>;
  onFastForwardCommitted?: (requester: Requester, connectionId: string, headSha: string) => void;
  fetcher?: typeof fetch;
  now?: () => number;
}

export interface EnsureBranchOptions {
  requestId?: string;
  allowReinitAfterDelete?: boolean;
}

export interface DriftDiffOptions {
  offset?: number;
  limit?: number;
}

export interface VerifiedCommitRecord {
  parents: readonly unknown[];
  verification?: { verified?: boolean } | null;
  author?: { id?: string | number | null } | null;
  committer?: { id?: string | number | null; login?: string | null } | null;
}

export function isOwnerVerifiedCommit(
  commit: VerifiedCommitRecord,
  expectedSubject: string,
  options?: { requireSingleParent?: boolean },
): boolean {
  if (!/^[1-9][0-9]*$/.test(expectedSubject)) return false;
  if (!Array.isArray(commit.parents)) return false;
  if (options?.requireSingleParent ? commit.parents.length !== 1 : commit.parents.length > 1) {
    return false;
  }
  if (commit.verification?.verified !== true) return false;
  const authorId = commit.author?.id;
  if (authorId === undefined || authorId === null || String(authorId) !== expectedSubject) {
    return false;
  }
  const committerId = commit.committer?.id;
  const committerLogin = commit.committer?.login;
  const committerIsOwner = committerId !== undefined && committerId !== null && String(committerId) === expectedSubject;
  const committerIsWebFlow = committerLogin === 'web-flow';
  return committerIsOwner || committerIsWebFlow;
}

export interface PutArtifactInput {
  scopeId: string;
  namespace: ArtifactNamespace;
  requestId: string;
  repositoryPath: string;
  displayName: string;
  mimeType: string;
  bytes: Buffer;
  commitMessage: string;
  enforceAttachmentBatchLimit?: boolean;
}

export interface FastForwardDelta {
  previousHeadSha: string;
  newHeadSha: string;
  etag: string | null;
  changedPaths: string[];
  manifestVersion: number;
}

export interface PutMetadataFile {
  repositoryPath: string;
  bytes: Buffer;
}

export interface PutMetadataBatchInput {
  files: PutMetadataFile[];
  commitMessage: string;
  expectedHeadSha?: string;
  upgradeManifestIfV1?: boolean;
  onFastForward?: (delta: FastForwardDelta) => Promise<PutMetadataFile[] | null>;
}

export interface PutMetadataBatchResult {
  commitSha: string;
  headEtag: string | null;
  blobs: Array<{ repositoryPath: string; blobSha: string }>;
}

export interface MetadataTreeEntry {
  repositoryPath: string;
  blobSha: string;
  size: number;
}

export type RefHeadCheckResult =
  | { status: 'not_modified' }
  | { status: 'moved'; headSha: string; etag: string | null }
  | { status: 'missing' }
  | { status: 'unavailable' };

export type FileCommitProvenanceReason =
  | 'verified_owner'
  | 'unsigned_commit'
  | 'different_author'
  | 'not_found'
  | 'provider_error';

export interface FileCommitProvenance {
  verified: boolean;
  reason: FileCommitProvenanceReason;
  commitSha: string | null;
  authorLogin: string | null;
}

export interface InspectBranchDeltaResult {
  status: ArtifactBranchStatus;
  headChanged: boolean;
  fastForwarded: boolean;
  headSha: string | null;
}

export interface ArtifactGitHubService {
  getBranchStatus(requester: Requester, connectionId: string): ArtifactBranchStatus | null;
  ensureBranch(requester: Requester, connectionId: string, options?: EnsureBranchOptions): Promise<ArtifactBranchStatus>;
  inspectBranch(requester: Requester, connectionId: string): Promise<ArtifactBranchStatus>;
  inspectBranchWithDelta(requester: Requester, connectionId: string): Promise<InspectBranchDeltaResult>;
  syncBranch(requester: Requester, connectionId: string): Promise<ArtifactBranchStatus>;
  getDriftDiff(requester: Requester, connectionId: string, options?: DriftDiffOptions): Promise<ArtifactBranchDriftResponse>;
  acknowledgeDrift(requester: Requester, connectionId: string): Promise<ArtifactBranchStatus>;
  putArtifact(requester: Requester, connectionId: string, input: PutArtifactInput):
    Promise<{ effect: ArtifactEffect; branch: ArtifactBranchRecord; connection: RepositoryAccess }>;
  commitArtifacts(requester: Requester, connectionId: string, input: CommitArtifactsInput):
    Promise<{
      effect: ArtifactEffect;
      branch: ArtifactBranchRecord;
      connection: RepositoryAccess;
      commitSha: string;
      fileShas: Record<string, string>;
    }>;
  putMetadataBatch(requester: Requester, connectionId: string, input: PutMetadataBatchInput):
    Promise<PutMetadataBatchResult>;
  listNamespaceTree(
    requester: Requester,
    connectionId: string,
    namespace: ArtifactNamespace,
    commitSha?: string,
  ): Promise<{ commitSha: string; entries: ArtifactTreeEntry[] }>;
  listMetadataTree(requester: Requester, connectionId: string, commitSha: string): Promise<MetadataTreeEntry[]>;
  readBlobBySha(requester: Requester, connectionId: string, blobSha: string, maxBytes: number): Promise<Buffer | null>;
  checkRefHead(requester: Requester, connectionId: string): Promise<RefHeadCheckResult>;
  inspectFileCommitProvenance(
    requester: Requester,
    connectionId: string,
    repositoryPath: string,
    ownerGithubId: string,
    atCommitSha?: string,
  ): Promise<FileCommitProvenance>;
  readArtifactBlob(requester: Requester, connectionId: string, effect: ArtifactEffect): Promise<Buffer>;
  recheckEffect(requester: Requester, connectionId: string, effectId: string):
    Promise<{ effect: ArtifactEffect; connection: RepositoryAccess }>;
  abandonEffect(requester: Requester, connectionId: string, effectId: string): Promise<void>;
  abandonAttachmentBatch(requester: Requester, connectionId: string, batchId: string): Promise<void>;
}

const MANIFEST_MAX_BYTES = 64 * 1024;
const INSPECT_MAX_BYTES = Math.max(MANIFEST_MAX_BYTES, JOB_RUN_YAML_MAX_BYTES, RUN_SNAPSHOT_MAX_BYTES);
const MAX_FAST_FORWARD_COMMITS = 50;
const MAX_FAST_FORWARD_FILES = 300;
const MAX_COMPARE_COMMITS = 250;
const MAX_METADATA_BATCH_FILES = 25;
const MAX_METADATA_BATCH_BYTES = 4 * 1024 * 1024;
const MAX_CAS_ATTEMPTS = 3;
const SAFE_ATTACHMENT_PATH = /^attachments\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:png|jpg|gif|webp)$/u;
const MAX_DRIFT_DIFF_FILES = 50;
const MAX_SUBTREE_DEPTH = 8;
const MAX_SUBTREE_NODES = 500;
const MAX_SUBTREE_ENTRIES = 10_000;
const REPO_VERIFY_CACHE_TTL_MS = 15 * 60_000;
const MAX_VERIFIED_REPO_CACHE_ENTRIES = 256;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const locks = new Map<string, Promise<void>>();

async function locked<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => { release = resolve; });
  locks.set(key, next);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (locks.get(key) === next) locks.delete(key);
  }
}

async function withArtifactCasSpan<T>(
  operation: string,
  connectionId: string,
  work: (span: Span) => Promise<T>,
): Promise<T> {
  return trace.getTracer(domainScope).startActiveSpan(
    'artifact_branch.cas',
    {
      attributes: {
        'provider.name': 'github',
        'provider.operation': operation,
        'connection.id': connectionId,
      },
    },
    async (span) => {
      try {
        const result = await work(span);
        span.setAttribute('operation.outcome', 'success');
        return result;
      } catch (error) {
        if (error instanceof ArtifactStaleHeadError) {
          span.setAttribute('operation.outcome', 'retry');
          logEvent('warn', 'ARTIFACT_BRANCH_CAS_STALE_HEAD', {
            'provider.name': 'github',
            'provider.operation': operation,
            'connection.id': connectionId,
            'reason.code': 'ARTIFACT_BRANCH_CAS_STALE_HEAD',
          });
        } else {
          span.setAttribute('operation.outcome', 'failure');
          recordSafeFailure(error, 'error', {
            'provider.name': 'github',
            'provider.operation': operation,
            'connection.id': connectionId,
          });
        }
        throw error;
      } finally {
        span.end();
      }
    },
  );
}

const sha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const ALLOWED_ARTIFACT_ROOT_TREES = new Set(['attachments', 'work-items', 'runs', 'jobs', 'workers']);
const MAX_ORPHAN_WALK_DEPTH = 20;

function classifyMetadataPath(repositoryPath: string): { namespace: 'work-items' | 'runs'; key: string } | null {
  if (repositoryPath.startsWith('work-items/')) {
    try {
      assertArtifactPath('work-items', repositoryPath);
      return { namespace: 'work-items', key: repositoryPath.slice('work-items/'.length, -'.json'.length) };
    } catch {
      return null;
    }
  }
  if (repositoryPath.startsWith('runs/')) {
    try {
      assertArtifactPath('runs', repositoryPath);
      return { namespace: 'runs', key: repositoryPath.slice('runs/'.length, -'.json'.length) };
    } catch {
      return null;
    }
  }
  return null;
}

function validateMetadataFiles(files: PutMetadataFile[]): PutMetadataFile[] {
  if (!Array.isArray(files) || files.length === 0 || files.length > MAX_METADATA_BATCH_FILES) {
    throw new ApiFailure('INVALID_REQUEST');
  }
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const file of files) {
    const classified = classifyMetadataPath(file.repositoryPath);
    if (!classified
      || branchMetadataSchemaPaths.some((path) => path === file.repositoryPath)
      || seen.has(file.repositoryPath)) {
      throw new ApiFailure('INVALID_REQUEST');
    }
    const maxBytes = classified.namespace === 'work-items' ? WORK_ITEM_METADATA_MAX_BYTES : RUN_SNAPSHOT_MAX_BYTES;
    if (!Buffer.isBuffer(file.bytes) || file.bytes.length < 1 || file.bytes.length > maxBytes) {
      throw new ApiFailure('INVALID_REQUEST');
    }
    seen.add(file.repositoryPath);
    totalBytes += file.bytes.length;
    if (totalBytes > MAX_METADATA_BATCH_BYTES) {
      throw new ApiFailure('INVALID_REQUEST');
    }
  }
  return files;
}

function requireSha(value: unknown, label: string): string {
  if (!sha(value)) throw new Error(`Invalid GitHub ${label} response`);
  return value;
}
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const gitBlob = (bytes: Buffer) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const pathEncode = (path: string) => path.split('/').map(encodeURIComponent).join('/');
const normalizeEtag = (etag: string | null | undefined): string | null =>
  typeof etag === 'string' && etag.length > 0 && etag.length <= 512 ? etag : null;
const responseLimit = (size: number) => {
  const encoded = Math.ceil(Math.min(Math.max(size, 1), ATTACHMENT_MAX_BYTES) / 3) * 4;
  return encoded + Math.ceil(encoded / 60) * 2 + 65536;
};

const effectFailure = (code: ArtifactGitHubErrorCode, effectId: string) =>
  new ApiFailure(code, undefined, undefined, effectId);
const isEffectFailure = (error: unknown): error is ApiFailure =>
  error instanceof ApiFailure && error.existingId !== undefined &&
  ['ATTACHMENT_UNCERTAIN', 'ATTACHMENT_RETRYABLE', 'ATTACHMENT_CONFLICT', 'ATTACHMENT_ABANDONED'].includes(error.code);

class ProviderFailure extends Error {
  readonly status: number;
  readonly rulesetBlocked: boolean;
  readonly emptyRepository: boolean;
  constructor(status: number, data?: unknown) {
    super('GitHub request failed');
    this.status = status;
    const message = typeof object(data)['message'] === 'string' ? String(object(data)['message']) : '';
    this.rulesetBlocked = /\b(?:ruleset|rule violations?|protected branch)\b/i.test(message);
    this.emptyRepository = /\brepository is empty\b/i.test(message);
  }
}

class BeforeDispatchFailure extends Error {
  readonly failure: unknown;
  constructor(failure: unknown) {
    super('Artifact write was not dispatched');
    this.failure = failure;
  }
}

class ResponseTooLargeError extends Error {
  constructor() {
    super('GitHub response too large');
    this.name = 'ResponseTooLargeError';
  }
}

function providerFailure(error: unknown, effectId?: string): ApiFailure {
  if (error instanceof BeforeDispatchFailure) return providerFailure(error.failure, effectId);
  if (error instanceof ApiFailure) return new ApiFailure(error.code, error.retryAfter, undefined, effectId ?? error.existingId);
  if (error instanceof ProviderFailure) {
    const codes = {
      400: 'INVALID_REQUEST',
      401: 'AUTH_REQUIRED',
      403: 'ACCESS_DENIED',
      404: 'NOT_FOUND',
      409: 'ATTACHMENT_CONFLICT',
      422: 'ATTACHMENT_CONFLICT',
    } as const;
    const code = codes[error.status as keyof typeof codes] ?? 'PROVIDER_ERROR';
    return new ApiFailure(code, undefined, undefined, effectId);
  }
  return new ApiFailure('PROVIDER_ERROR', undefined, undefined, effectId);
}

function toStatus(record: ArtifactBranchRecord): ArtifactBranchStatus {
  const lastVerifiedAt = record.lastVerifiedAt === null ? null : new Date(record.lastVerifiedAt).toISOString();
  if (record.ownerAlias === null || record.branchName === null) {
    return {
      connectionId: record.connectionId,
      branchName: null,
      ownerAlias: null,
      state: 'needs_recovery',
      reasonCode: 'OWNER_ALIAS_UNAVAILABLE',
      rootCommitSha: null,
      lastFactoryCommitSha: null,
      observedHeadSha: null,
      lastVerifiedAt,
    };
  }
  return {
    connectionId: record.connectionId,
    branchName: record.branchName,
    ownerAlias: record.ownerAlias,
    state: record.state,
    reasonCode: record.reasonCode,
    rootCommitSha: record.rootCommitSha,
    lastFactoryCommitSha: record.lastFactoryCommitSha,
    observedHeadSha: record.observedHeadSha,
    lastVerifiedAt,
  };
}

type ResolvedAccess =
  | { kind: 'github'; connection: RepositoryAccess; token: string; subject: string }
  | { kind: 'unsupported'; connection: RepositoryAccess };

export function createArtifactGitHubService({
  branches,
  effects,
  resolve,
  resolveOwnerAlias,
  onFastForwardCommitted,
  fetcher = fetch,
  now = Date.now,
}: ArtifactGitHubOptions): ArtifactGitHubService {
  interface VerifiedRepoCacheEntry {
    pushAllowed: boolean | undefined;
    defaultBranch: string | null;
    nodeId: string | null;
    expiresAt: number;
  }

  const verifiedRepoCache = new Map<string, VerifiedRepoCacheEntry>();
  const verifiedRepoKey = (connection: RepositoryAccess) =>
    `${connection.id}:${connection.generation}:${connection.target.host}:${connection.repositoryId}`;

  function getCachedVerifiedRepo(connection: RepositoryAccess): VerifiedRepoCacheEntry | null {
    const key = verifiedRepoKey(connection);
    const entry = verifiedRepoCache.get(key);
    if (!entry) return null;
    if (now() >= entry.expiresAt) {
      verifiedRepoCache.delete(key);
      return null;
    }
    return entry;
  }

  function cacheVerifiedRepo(
    connection: RepositoryAccess,
    repo: { pushAllowed: boolean | undefined; defaultBranch: string | null; nodeId: string | null },
  ): void {
    const key = verifiedRepoKey(connection);
    if (!verifiedRepoCache.has(key) && verifiedRepoCache.size >= MAX_VERIFIED_REPO_CACHE_ENTRIES) {
      const oldestKey = verifiedRepoCache.keys().next().value;
      if (oldestKey !== undefined) verifiedRepoCache.delete(oldestKey);
    }
    verifiedRepoCache.set(key, {
      ...repo,
      expiresAt: now() + REPO_VERIFY_CACHE_TTL_MS,
    });
  }

  function invalidateVerifiedRepo(connection: RepositoryAccess): void {
    verifiedRepoCache.delete(verifiedRepoKey(connection));
  }

  async function resolveAccess(requester: Requester, connectionId: string): Promise<ResolvedAccess> {
    const { connection: c, token, subject } = await resolve(requester, connectionId);
    if (c.id !== connectionId) throw new ApiFailure('NOT_FOUND');
    if (c.provider !== 'github') return { kind: 'unsupported', connection: c };
    const { host, scope, name, project } = c.target;
    if (
      project !== null ||
      !/^(?:github\.com|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com)$/.test(host) ||
      !isGitHubName(scope) || !isGitHubName(name) ||
      scope === '.' || scope === '..' || name === '.' || name === '..' ||
      !/^[1-9][0-9]*$/.test(c.repositoryId) || !token
    ) {
      throw new ApiFailure('NOT_FOUND');
    }
    return { kind: 'github', connection: c, token, subject };
  }

  function sameConnection(first: RepositoryAccess, current: RepositoryAccess): boolean {
    return first.id === current.id && first.repoId === current.repoId &&
      first.repositoryId === current.repositoryId && first.generation === current.generation &&
      first.grantId === current.grantId && first.provider === current.provider &&
      first.target.host === current.target.host && first.target.scope === current.target.scope &&
      first.target.name === current.target.name && first.target.project === current.target.project;
  }

  async function withLockedAccess<T>(
    requester: Requester,
    connectionId: string,
    operation: (resolved: ResolvedAccess) => Promise<T>,
  ): Promise<T> {
    const first = (await resolveAccess(requester, connectionId)).connection;
    const original = { ...first, target: { ...first.target } };
    const lockKey = original.provider === 'github'
      ? `${original.target.host}\0${original.repositoryId}`
      : `${original.target.host}\0${original.id}`;
    return locked(lockKey, async () => {
      const current = await resolveAccess(requester, connectionId);
      if (!sameConnection(original, current.connection)) throw new ApiFailure('ACCESS_UNVERIFIED');
      const copy = { ...current.connection, target: { ...current.connection.target } };
      return operation(current.kind === 'github'
        ? { kind: 'github', connection: copy, token: current.token, subject: current.subject }
        : { kind: 'unsupported', connection: copy });
    });
  }

  async function withGitHubAccess<T>(
    requester: Requester,
    connectionId: string,
    operation: (resolved: { connection: RepositoryAccess; token: string; subject: string }) => Promise<T>,
  ): Promise<T> {
    return withLockedAccess(requester, connectionId, async (resolved) => {
      if (resolved.kind !== 'github') throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return operation({ connection: resolved.connection, token: resolved.token, subject: resolved.subject });
    });
  }

  function client(
    connection: RepositoryAccess,
    token: string,
    requester: Requester,
    connectionId: string,
    maxContentBytes: number,
    maxResponseBytes?: number,
    subject?: string,
  ) {
    const { host, scope, name } = connection.target;
    const origin = host === 'github.com' ? 'https://api.github.com' : `https://api.${host}`;
    const base = `/repos/${encodeURIComponent(scope)}/${encodeURIComponent(name)}`;
    let fetchFailure: BeforeDispatchFailure | ResponseTooLargeError | undefined;

    const guardedFetcher: typeof fetch = async (url, init) => {
      fetchFailure = undefined;
      if (init?.method !== 'GET') {
        try {
          const latest = await resolveAccess(requester, connectionId);
          if (
            latest.kind !== 'github'
            || !sameConnection(connection, latest.connection)
            || latest.token !== token
            || (subject !== undefined && latest.subject !== subject)
          ) {
            throw new ApiFailure('ACCESS_UNVERIFIED');
          }
        } catch (error) {
          fetchFailure = new BeforeDispatchFailure(error);
          throw fetchFailure;
        }
      }
      const response = await fetcher(url, init);
      const pathname = new URL(String(url)).pathname;
      const limit = maxResponseBytes ?? (init?.method === 'GET' &&
        (pathname.startsWith(`${base}/contents/`) || pathname.startsWith(`${base}/git/blobs/`))
        ? maxContentBytes
        : undefined);
      if (limit === undefined) return response;
      const length = response.headers.get('content-length');
      if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) {
        await response.body?.cancel();
        fetchFailure = new ResponseTooLargeError();
        throw fetchFailure;
      }
      if (!response.body) return response;
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > limit) {
            await reader.cancel();
            fetchFailure = new ResponseTooLargeError();
            throw fetchFailure;
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      return new Response(Buffer.concat(chunks, total), { status: response.status, headers: response.headers });
    };

    const rest = createGitHubRest({ token, fetcher: guardedFetcher, origin, now });

    async function requestWithMeta(
      path: string,
      method: 'GET' | 'POST' | 'PATCH' = 'GET',
      options?: { body?: unknown; accept?: string; ifNoneMatch?: string },
    ): Promise<{ status: number; data: unknown; etag: string | null }> {
      const acceptedStatuses = options?.ifNoneMatch !== undefined
        ? [304, 400, 401, 403, 404, 409, 422]
        : [400, 401, 403, 404, 409, 422];
      let response;
      try {
        response = await rest.request<unknown>(method, `${base}${path}`, {
          ...(options?.body === undefined ? {} : { body: options.body }),
          ...(options?.accept === undefined ? {} : { accept: options.accept }),
          ...(options?.ifNoneMatch === undefined ? {} : { ifNoneMatch: options.ifNoneMatch }),
          acceptedStatuses,
        });
      } catch (error) {
        if (fetchFailure) {
          const failure = fetchFailure;
          fetchFailure = undefined;
          throw failure;
        }
        throw error;
      }
      if (response.status === 304) return { status: 304, data: undefined, etag: response.etag };
      if (response.status < 200 || response.status >= 300) throw new ProviderFailure(response.status, response.data);
      return { status: response.status, data: response.data, etag: response.etag };
    }

    async function request(
      path: string,
      method: 'GET' | 'POST' | 'PATCH' = 'GET',
      body?: unknown,
      accept?: string,
    ): Promise<unknown> {
      return (await requestWithMeta(path, method, {
        ...(body === undefined ? {} : { body }),
        ...(accept === undefined ? {} : { accept }),
      })).data;
    }

    async function verifyRepository(): Promise<{
      pushAllowed: boolean | undefined;
      defaultBranch: string | null;
      nodeId: string | null;
    }> {
      const repo = object(await request(''));
      if (String(repo['id']) !== connection.repositoryId) throw new ApiFailure('NOT_FOUND');
      const permissions = repo['permissions'];
      const push = permissions !== null && typeof permissions === 'object' && !Array.isArray(permissions)
        ? (permissions as Record<string, unknown>)['push']
        : undefined;
      const defaultBranch = typeof repo['default_branch'] === 'string' && repo['default_branch'].trim()
        ? repo['default_branch'].trim()
        : null;
      const nodeId = typeof repo['node_id'] === 'string' && repo['node_id'].trim()
        ? repo['node_id'].trim()
        : null;
      return { pushAllowed: typeof push === 'boolean' ? push : undefined, defaultBranch, nodeId };
    }

    async function ref(
      branch: string,
      ifNoneMatch?: string | null,
    ): Promise<{ sha: string; etag: string | null } | 'not_modified' | null> {
      try {
        const res = await requestWithMeta(
          `/git/ref/heads/${pathEncode(branch)}`,
          'GET',
          ifNoneMatch ? { ifNoneMatch } : undefined,
        );
        if (res.status === 304) return 'not_modified';
        const value = object(object(res.data)['object'])['sha'];
        if (!sha(value)) throw new Error('Invalid GitHub ref');
        return { sha: value, etag: res.etag };
      } catch (error) {
        if (error instanceof ProviderFailure && error.status === 404) return null;
        throw error;
      }
    }

    async function pathBlob(
      repositoryPath: string,
      commit: string,
    ): Promise<{ kind: 'file'; sha: string } | { kind: 'other' } | null> {
      try {
        const data = object(await request(
          `/contents/${pathEncode(repositoryPath)}?ref=${commit}`,
          'GET',
          undefined,
          'application/vnd.github.object+json',
        ));
        if (data['type'] !== 'file') return { kind: 'other' };
        if (!sha(data['sha'])) throw new Error('Invalid GitHub content');
        return { kind: 'file', sha: data['sha'] };
      } catch (error) {
        if (error instanceof ProviderFailure && error.status === 404) return null;
        throw error;
      }
    }

    interface ParsedCommitProvenance {
      sha: string;
      parents: string[];
      author: { id: string } | null;
      committer: { id: string | null; login: string | null } | null;
      verification: { verified: boolean };
    }

    function parseCommitProvenance(raw: unknown): ParsedCommitProvenance | null {
      const entry = object(raw);
      const commitSha = entry['sha'];
      if (!sha(commitSha)) return null;
      const rawParents = entry['parents'];
      if (!Array.isArray(rawParents)) return null;
      const parents: string[] = [];
      for (const parent of rawParents) {
        const parentSha = object(parent)['sha'];
        if (!sha(parentSha)) return null;
        parents.push(parentSha);
      }
      const rawAuthor = entry['author'];
      const authorObj = rawAuthor !== null && typeof rawAuthor === 'object' && !Array.isArray(rawAuthor)
        ? rawAuthor as Record<string, unknown>
        : null;
      const authorId = authorObj?.['id'];
      const author = authorId !== undefined && authorId !== null ? { id: String(authorId) } : null;

      const rawCommitter = entry['committer'];
      const committerObj = rawCommitter !== null && typeof rawCommitter === 'object' && !Array.isArray(rawCommitter)
        ? rawCommitter as Record<string, unknown>
        : null;
      const committerId = committerObj?.['id'];
      const committerLogin = committerObj?.['login'];
      const committer = committerObj === null ? null : {
        id: committerId !== undefined && committerId !== null ? String(committerId) : null,
        login: typeof committerLogin === 'string' ? committerLogin : null,
      };

      const verification = {
        verified: object(object(entry['commit'])['verification'])['verified'] === true,
      };
      return { sha: commitSha, parents, author, committer, verification };
    }

    async function commit(commitSha: string): Promise<{ sha: string; treeSha: string; parents: string[] }> {
      const data = object(await request(`/git/commits/${commitSha}`));
      const treeSha = requireSha(object(data['tree'])['sha'], 'commit tree');
      const parents = data['parents'];
      if (!Array.isArray(parents)) throw new Error('Invalid GitHub commit');
      return {
        sha: commitSha,
        treeSha,
        parents: parents.map((entry) => requireSha(object(entry)['sha'], 'commit parent')),
      };
    }

    async function repoCommit(commitSha: string): Promise<ParsedCommitProvenance | null> {
      try {
        const data = await request(`/commits/${commitSha}`);
        const parsed = parseCommitProvenance(data);
        return parsed && parsed.sha === commitSha ? parsed : null;
      } catch (error) {
        if (error instanceof ProviderFailure && error.status === 404) return null;
        throw error;
      }
    }

    async function tree(
      treeOrCommitSha: string,
      recursive = false,
    ): Promise<{ truncated: boolean; entries: Array<{ path: string; type: string; sha: string; size: number }> }> {
      const data = object(await request(`/git/trees/${treeOrCommitSha}${recursive ? '?recursive=1' : ''}`));
      const rawEntries = data['tree'];
      if (!Array.isArray(rawEntries)) throw new Error('Invalid GitHub tree');
      const entries = rawEntries.map((entry) => {
        const rec = object(entry);
        if (typeof rec['path'] !== 'string' || typeof rec['type'] !== 'string') {
          throw new Error('Invalid GitHub tree entry');
        }
        const entrySha = typeof rec['sha'] === 'string' && sha(rec['sha']) ? rec['sha'] : '';
        if (rec['type'] === 'blob' && !entrySha) {
          throw new Error('Invalid GitHub tree blob sha');
        }
        const rawSize = rec['size'];
        const size = typeof rawSize === 'number' && Number.isSafeInteger(rawSize) && rawSize >= 0 ? rawSize : 0;
        return { path: rec['path'], type: rec['type'], sha: entrySha, size };
      });
      return { truncated: data['truncated'] === true, entries };
    }

    async function compare(
      baseRef: string,
      headRef: string,
    ): Promise<{
      status: string;
      baseCommitSha: string | null;
      aheadBy: number;
      totalCommits: number;
      commits: Array<ParsedCommitProvenance | null>;
      files: unknown[];
    } | null> {
      try {
        const data = object(await request(`/compare/${pathEncode(baseRef)}...${pathEncode(headRef)}`));
        const status = typeof data['status'] === 'string' ? data['status'] : '';
        const baseCommit = object(data['base_commit']);
        const baseCommitSha = sha(baseCommit['sha']) ? baseCommit['sha'] : null;
        const rawAheadBy = data['ahead_by'];
        const rawTotalCommits = data['total_commits'];
        const aheadBy = typeof rawAheadBy === 'number' && Number.isSafeInteger(rawAheadBy)
          ? rawAheadBy
          : (typeof rawTotalCommits === 'number' && Number.isSafeInteger(rawTotalCommits) ? rawTotalCommits : -1);
        const totalCommits = typeof rawTotalCommits === 'number' && Number.isSafeInteger(rawTotalCommits)
          ? rawTotalCommits
          : aheadBy;
        const commits = Array.isArray(data['commits']) ? data['commits'].map(parseCommitProvenance) : [];
        const files = Array.isArray(data['files']) ? data['files'] : [];
        return { status, baseCommitSha, aheadBy, totalCommits, commits, files };
      } catch (error) {
        if (error instanceof ProviderFailure && (error.status === 404 || error.status === 422)) return null;
        throw error;
      }
    }

    async function listFileCommits(branch: string, repositoryPath: string): Promise<unknown[] | null> {
      try {
        const query = `sha=${encodeURIComponent(branch)}&path=${encodeURIComponent(repositoryPath)}&per_page=1`;
        const data = await request(`/commits?${query}`);
        return Array.isArray(data) ? data : null;
      } catch (error) {
        if (error instanceof ProviderFailure && error.status === 404) return null;
        throw error;
      }
    }

    async function hasCommonAncestor(baseRef: string, headSha: string): Promise<boolean> {
      return (await compare(baseRef, headSha)) !== null;
    }

    async function createCommitOnBranch(params: {
      branch: string;
      expectedHeadOid: string;
      message: string;
      additions?: ReadonlyArray<{ path: string; contentsBase64: string }>;
      deletions?: ReadonlyArray<{ path: string }>;
    }): Promise<{ commitSha: string }> {
      const query = `mutation CreateArtifactCommit($input: CreateCommitOnBranchInput!) {
        createCommitOnBranch(input: $input) {
          commit {
            oid
          }
        }
      }`;
      const [headlineLine, ...restLines] = params.message.split(/\r?\n/);
      const headline = (headlineLine ?? '').trim() || 'Update Software Factory artifacts';
      const bodyText = restLines.join('\n').trim();
      const message = bodyText ? { headline, body: bodyText } : { headline };
      const fileChanges: {
        additions?: Array<{ path: string; contents: string }>;
        deletions?: Array<{ path: string }>;
      } = {};
      if (params.additions && params.additions.length > 0) {
        fileChanges.additions = params.additions.map((item) => ({
          path: item.path,
          contents: item.contentsBase64,
        }));
      }
      if (params.deletions && params.deletions.length > 0) {
        fileChanges.deletions = params.deletions.map((item) => ({ path: item.path }));
      }

      let response;
      try {
        response = await rest.request<unknown>('POST', '/graphql', {
          body: {
            query,
            variables: {
              input: {
                branch: {
                  repositoryNameWithOwner: `${scope}/${name}`,
                  branchName: params.branch,
                },
                expectedHeadOid: params.expectedHeadOid,
                message,
                fileChanges,
              },
            },
          },
          acceptedStatuses: [400, 401, 403, 404, 409, 422],
        });
      } catch (error) {
        if (fetchFailure) {
          const failure = fetchFailure;
          fetchFailure = undefined;
          throw failure;
        }
        throw error;
      }
      if (response.status < 200 || response.status >= 300) {
        throw new ProviderFailure(response.status, response.data);
      }
      const payload = object(response.data);
      const errors = payload['errors'];
      if (Array.isArray(errors) && errors.length > 0) {
        const entries = errors.map((entry) => object(entry));
        const messages = entries
          .map((entry) => typeof entry['message'] === 'string' ? entry['message'] : '')
          .filter(Boolean)
          .join('; ');
        if (entries.some((entry) => entry['type'] === 'FORBIDDEN' || /resource not accessible|permission|forbidden/i.test(String(entry['message'] ?? '')))) {
          throw new ProviderFailure(403, { message: messages });
        }
        if (entries.some((entry) => entry['type'] === 'NOT_FOUND' || /could not resolve to a branch|does not exist|not found/i.test(String(entry['message'] ?? '')))) {
          throw new ProviderFailure(404, { message: messages });
        }
        if (
          entries.some((entry) =>
            entry['type'] === 'UNPROCESSABLE'
            || /\b(?:expectedheadoid|expected head|beforeoid|not a fast forward|cannot be updated|ruleset|rule|protected|expected|mismatch|conflict|stale|out of date)\b/i.test(String(entry['message'] ?? '')))
        ) {
          throw new ProviderFailure(422, { message: messages });
        }
        throw new Error('GitHub GraphQL createCommitOnBranch failed');
      }
      const oid = object(object(object(payload['data'])['createCommitOnBranch'])['commit'])['oid'];
      return { commitSha: requireSha(oid, 'GraphQL createCommitOnBranch commit oid') };
    }

    return {
      request,
      requestWithMeta,
      verifyRepository,
      ref,
      pathBlob,
      commit,
      repoCommit,
      tree,
      compare,
      listFileCommits,
      hasCommonAncestor,
      createCommitOnBranch,
    };
  }

  type ApiClient = ReturnType<typeof client>;

  function owned(id: string, requester: Requester, connectionId: string, connection: RepositoryAccess): ArtifactEffect {
    const effect = effects.get(id);
    if (
      !effect ||
      effect.userId !== requester.id ||
      effect.connectionId !== connectionId ||
      effect.host !== connection.target.host
    ) {
      throw new ApiFailure('NOT_FOUND');
    }
    return effect;
  }

  function evidence(
    repositoryPath: string | null,
    branchName: string,
    kind: ArtifactEvidence['kind'],
  ): ArtifactEvidence {
    return {
      kind,
      providerRef: branchName,
      path: kind === 'path_absent' ? repositoryPath : null,
      blobSha: null,
      commitSha: null,
      observedAt: now(),
    };
  }

  function decodeVerifiedBlob(
    data: Record<string, unknown>,
    expectedSha: string,
    maxBytes: number,
    exactSize?: number,
  ): Buffer | null {
    if (
      (exactSize !== undefined && (data['sha'] !== expectedSha || data['size'] !== exactSize)) ||
      data['encoding'] !== 'base64' ||
      typeof data['content'] !== 'string' ||
      /[^A-Za-z0-9+/=\r\n]/.test(data['content'])
    ) {
      return null;
    }
    const encoded = data['content'].replace(/[\r\n]/g, '');
    const maxEncoded = Math.ceil(maxBytes / 3) * 4;
    if (encoded.length > maxEncoded || (exactSize !== undefined && encoded.length !== Math.ceil(exactSize / 3) * 4)) {
      return null;
    }
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded || bytes.length > maxBytes || gitBlob(bytes) !== expectedSha) {
      return null;
    }
    return bytes;
  }

  async function readManifestAt(
    api: ApiClient,
    commitSha: string,
    expected: { ownerAlias: string; repositoryId: string },
  ): Promise<{ blobSha: string; digest: string; manifest: ArtifactManifest } | null> {
    let entry: { kind: 'file'; sha: string } | { kind: 'other' } | null;
    let data: Record<string, unknown>;
    try {
      entry = await api.pathBlob(ARTIFACT_MANIFEST_PATH, commitSha);
      if (!entry || entry.kind !== 'file') return null;
      data = object(await api.request(`/git/blobs/${entry.sha}`));
    } catch (error) {
      if (error instanceof ResponseTooLargeError) return null;
      if (error instanceof ProviderFailure && error.status === 404) return null;
      throw error;
    }
    const bytes = decodeVerifiedBlob(data, entry.sha, MANIFEST_MAX_BYTES);
    if (!bytes) return null;
    const parsed = parseArtifactManifest(bytes.toString('utf8'), {
      ownerAlias: expected.ownerAlias,
      provider: 'github',
      repositoryId: expected.repositoryId,
    });
    return parsed ? { blobSha: entry.sha, digest: digest(bytes), manifest: parsed } : null;
  }

  function syncManifestVersion(
    connectionId: string,
    record: ArtifactBranchRecord,
    manifestVersion: number,
  ): ArtifactBranchRecord {
    if (record.state !== 'ready' || !record.lastFactoryCommitSha || record.manifestVersion === manifestVersion) {
      return record;
    }
    return branches.advanceHead(connectionId, {
      commitSha: record.lastFactoryCommitSha,
      etag: record.etag,
      manifestVersion,
    }) ?? record;
  }

  async function readVerifiedBlobAt(
    api: ApiClient,
    commitSha: string,
    repositoryPath: string,
    blobShaHint: string | null,
    maxBytes: number,
  ): Promise<Buffer | null> {
    let targetSha = blobShaHint;
    if (!targetSha) {
      const entry = await api.pathBlob(repositoryPath, commitSha);
      if (!entry || entry.kind !== 'file') return null;
      targetSha = entry.sha;
    }
    let data: Record<string, unknown>;
    try {
      data = object(await api.request(`/git/blobs/${targetSha}`));
    } catch (error) {
      if (error instanceof ResponseTooLargeError) return null;
      if (error instanceof ProviderFailure && error.status === 404) return null;
      throw error;
    }
    if (typeof data['size'] === 'number' && data['size'] > maxBytes) return null;
    return decodeVerifiedBlob(data, targetSha, maxBytes);
  }

  async function verifySafeTreeAt(
    api: ApiClient,
    commitSha: string,
  ): Promise<{ safe: boolean; commit: { sha: string; treeSha: string; parents: string[] } }> {
    const commitInfo = await api.commit(commitSha);
    const rootTree = await api.tree(commitInfo.treeSha);
    if (rootTree.truncated) return { safe: false, commit: commitInfo };
    let sawManifest = false;
    for (const entry of rootTree.entries) {
      if (entry.path === ARTIFACT_MANIFEST_PATH) {
        if (entry.type !== 'blob') return { safe: false, commit: commitInfo };
        sawManifest = true;
      } else if (ALLOWED_ARTIFACT_ROOT_TREES.has(entry.path)) {
        if (entry.type !== 'tree') return { safe: false, commit: commitInfo };
      } else {
        return { safe: false, commit: commitInfo };
      }
    }
    return { safe: sawManifest, commit: commitInfo };
  }

  async function verifyOrphanAncestry(
    api: ApiClient,
    startCommit: { sha: string; treeSha: string; parents: string[] },
    defaultBranch: string | null,
  ): Promise<boolean> {
    let current = startCommit;
    for (let depth = 0; depth <= MAX_ORPHAN_WALK_DEPTH; depth += 1) {
      if (current.parents.length === 0) {
        if (current.sha === startCommit.sha) return true;
        return (await verifySafeTreeAt(api, current.sha)).safe;
      }
      if (current.parents.length > 1) return false;
      if (depth === MAX_ORPHAN_WALK_DEPTH) break;
      current = await api.commit(current.parents[0]!);
    }
    if (!defaultBranch) return false;
    return !(await api.hasCommonAncestor(defaultBranch, startCommit.sha));
  }

  async function readBlobByShaWithApi(api: ApiClient, blobSha: string, maxBytes: number): Promise<Buffer | null> {
    let data: Record<string, unknown>;
    try {
      data = object(await api.request(`/git/blobs/${blobSha}`));
    } catch (error) {
      if (error instanceof ResponseTooLargeError) return null;
      throw error;
    }
    return decodeVerifiedBlob(data, blobSha, maxBytes);
  }

  async function listNamespaceTreeAt(
    api: ApiClient,
    commitSha: string,
    namespace: ArtifactNamespace,
  ): Promise<ArtifactTreeEntry[]> {
    const commitInfo = await api.commit(commitSha);
    const prefix = `${namespace}/`;
    const recursive = await api.tree(commitInfo.treeSha, true);
    if (!recursive.truncated) {
      return recursive.entries
        .filter((entry) => entry.type === 'blob' && entry.path.startsWith(prefix))
        .map((entry) => ({ path: entry.path, sha: entry.sha, size: entry.size }))
        .sort((a, b) => a.path.localeCompare(b.path));
    }

    // Fallback: bounded non-recursive walk of the requested namespace subtree.
    const rootTree = await api.tree(commitInfo.treeSha, false);
    if (rootTree.truncated) throw new Error('Artifact root tree is truncated');
    const nsRoot = rootTree.entries.find((entry) => entry.path === namespace && entry.type === 'tree');
    if (!nsRoot) return [];
    if (!sha(nsRoot.sha)) throw new Error('Invalid namespace tree sha');

    const results: ArtifactTreeEntry[] = [];
    const queue: Array<{ dirPath: string; dirSha: string; depth: number }> = [
      { dirPath: namespace, dirSha: nsRoot.sha, depth: 0 },
    ];
    let visitedNodes = 0;

    while (queue.length > 0) {
      const current = queue.shift()!;
      visitedNodes += 1;
      if (visitedNodes > MAX_SUBTREE_NODES || current.depth > MAX_SUBTREE_DEPTH) {
        throw new Error('Namespace tree exceeds bounded walk limits');
      }
      const sub = await api.tree(current.dirSha, false);
      if (sub.truncated) throw new Error('Namespace subtree is truncated');
      for (const entry of sub.entries) {
        const fullPath = `${current.dirPath}/${entry.path}`;
        if (entry.type === 'blob') {
          if (results.length >= MAX_SUBTREE_ENTRIES) {
            throw new Error('Namespace tree exceeds maximum entry limit');
          }
          results.push({ path: fullPath, sha: entry.sha, size: entry.size });
        } else if (entry.type === 'tree') {
          if (!sha(entry.sha)) throw new Error('Invalid subtree sha');
          queue.push({ dirPath: fullPath, dirSha: entry.sha, depth: current.depth + 1 });
        }
      }
    }

    return results.sort((a, b) => a.path.localeCompare(b.path));
  }

  async function metadataBatchTreeAt(api: ApiClient, commitSha: string) {
    const recursive = await api.tree(commitSha, true);
    if (!recursive.truncated) return recursive.entries;

    const root = await api.tree(commitSha);
    if (root.truncated) throw new Error('Truncated metadata root tree.');
    const entries: typeof root.entries = [];
    for (const dir of ['work-items', 'runs'] as const) {
      const namespace = root.entries.find((entry) => entry.path === dir);
      if (!namespace) continue;
      if (namespace.type !== 'tree' || !sha(namespace.sha)) throw new Error('Invalid metadata namespace tree entry.');
      const subtree = await api.tree(namespace.sha);
      if (subtree.truncated) throw new Error('Truncated metadata subtree.');
      entries.push(...subtree.entries.map((entry) => ({ ...entry, path: `${dir}/${entry.path}` })));
    }
    return entries;
  }

  async function validateAllJobsAt(
    api: ApiClient,
    commitSha: string,
  ): Promise<{ valid: true; hasJobs: boolean } | { valid: false; path: string; reason: string }> {
    const entries = await listNamespaceTreeAt(api, commitSha, 'jobs');
    const parsed = new Map<string, JobArtifactDocument>();
    for (const entry of entries) {
      const classified = classifyJobPath(entry.path);
      if (!classified) {
        return { valid: false, path: entry.path, reason: `Unrecognized or invalid job artifact path: "${entry.path}".` };
      }
      const maxBytes = classified.kind === 'run' ? JOB_RUN_YAML_MAX_BYTES : JOB_YAML_MAX_BYTES;
      if (entry.size > maxBytes) {
        return { valid: false, path: entry.path, reason: `Job YAML size ${entry.size} bytes exceeds maximum ${maxBytes} bytes.` };
      }
      const bytes = await readBlobByShaWithApi(api, entry.sha, maxBytes);
      if (!bytes) {
        return { valid: false, path: entry.path, reason: `Blob "${entry.path}" failed SHA-1 verification or exceeded byte cap.` };
      }
      const check = parseAndValidateJobArtifactFile(entry.path, bytes);
      if (!check.valid) {
        return { valid: false, path: entry.path, reason: check.reason };
      }
      parsed.set(entry.path, check.doc);
    }
    const integrity = validateJobTreeIntegrity(parsed);
    if (!integrity.valid) {
      return { valid: false, path: integrity.offendingPath, reason: integrity.reason };
    }
    return { valid: true, hasJobs: entries.length > 0 };
  }

  interface InspectedJobFile {
    entry: ArtifactTreeEntry;
    bytes: Buffer | null;
    valid: boolean;
    validationError: string | null;
  }

  async function inspectAllJobsAt(
    api: ApiClient,
    commitSha: string,
  ): Promise<{ entries: ArtifactTreeEntry[]; byPath: Map<string, InspectedJobFile>; valid: boolean }> {
    const entries = await listNamespaceTreeAt(api, commitSha, 'jobs');
    const byPath = new Map<string, InspectedJobFile>();
    const parsed = new Map<string, JobArtifactDocument>();
    let valid = true;

    for (const entry of entries) {
      const classified = classifyJobPath(entry.path);
      const maxBytes = classified?.kind === 'job' || classified?.kind === 'version'
        ? JOB_YAML_MAX_BYTES
        : JOB_RUN_YAML_MAX_BYTES;
      const bytes = entry.size <= maxBytes
        ? await readBlobByShaWithApi(api, entry.sha, maxBytes)
        : null;
      if (!bytes) {
        valid = false;
        byPath.set(entry.path, {
          entry,
          bytes: null,
          valid: false,
          validationError: 'File exceeds size cap or failed SHA-1 verification.',
        });
        continue;
      }
      const check = parseAndValidateJobArtifactFile(entry.path, bytes);
      if (check.valid) {
        parsed.set(entry.path, check.doc);
        byPath.set(entry.path, { entry, bytes, valid: true, validationError: null });
      } else {
        valid = false;
        byPath.set(entry.path, {
          entry,
          bytes,
          valid: false,
          validationError: check.reason.slice(0, 1000),
        });
      }
    }

    const integrity = validateJobTreeIntegrity(parsed);
    if (!integrity.valid) {
      valid = false;
      const target = byPath.get(integrity.offendingPath);
      const cls = classifyJobPath(integrity.offendingPath);
      let referencedPathExists = false;
      if (cls?.kind === 'job') {
        const doc = parsed.get(integrity.offendingPath);
        referencedPathExists = doc?.kind === 'software-factory-job'
          && byPath.has(`jobs/${doc.id}/versions/v${doc.currentVersion}.yaml`);
      } else if (cls !== null) {
        referencedPathExists = byPath.has(`jobs/${cls.jobId}/job.yaml`);
      }
      if (target && target.valid && !referencedPathExists) {
        target.valid = false;
        target.validationError = integrity.reason.slice(0, 1000);
      }
    }

    return { entries, byPath, valid };
  }

  async function verifyOwnerVerifiedLineage(
    api: ApiClient,
    headSha: string,
    subject: string,
  ): Promise<boolean> {
    if (!/^[1-9][0-9]*$/.test(subject)) return false;
    let cursor: string | null = headSha;
    const visited = new Set<string>();
    for (let step = 0; step < MAX_FAST_FORWARD_COMMITS && cursor !== null; step += 1) {
      if (visited.has(cursor)) return false;
      visited.add(cursor);
      const commit = await api.repoCommit(cursor);
      if (!commit || !isOwnerVerifiedCommit(commit, subject)) {
        return false;
      }
      if (commit.parents.length === 0) {
        return true;
      }
      cursor = commit.parents[0]!;
    }
    return false;
  }

  type AdoptionEvaluation =
    | { outcome: 'ready'; verified: { blobSha: string; digest: string; manifest: ArtifactManifest } }
    | { outcome: 'drifted'; reasonCode: 'EXTERNAL_COMMITS_DETECTED' | 'FOREIGN_BRANCH_CONTENT' };

  async function evaluateBranchAdoption(
    api: ApiClient,
    params: {
      headSha: string;
      ownerAlias: string;
      repositoryId: string;
      defaultBranch: string | null;
      subject: string;
    },
  ): Promise<AdoptionEvaluation> {
    const verified = await readManifestAt(api, params.headSha, {
      ownerAlias: params.ownerAlias,
      repositoryId: params.repositoryId,
    });
    if (!verified) return { outcome: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT' };
    const treeCheck = await verifySafeTreeAt(api, params.headSha);
    if (!treeCheck.safe) return { outcome: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT' };
    const orphanOk = await verifyOrphanAncestry(api, treeCheck.commit, params.defaultBranch);
    if (!orphanOk) return { outcome: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT' };
    const jobsCheck = await validateAllJobsAt(api, params.headSha);
    if (!jobsCheck.valid) return { outcome: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT' };
    if (jobsCheck.hasJobs) {
      const lineageOk = await verifyOwnerVerifiedLineage(api, params.headSha, params.subject);
      if (!lineageOk) {
        return { outcome: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED' };
      }
    }
    return { outcome: 'ready', verified };
  }

  type FastForwardOutcome =
    | {
      kind: 'fast_forwarded';
      etag: string | null;
      changedPaths: string[];
      manifestVersion: number;
      verified: { blobSha: string; digest: string; manifest: ArtifactManifest };
    }
    | {
      kind: 'drifted';
      reasonCode: 'EXTERNAL_COMMITS_DETECTED' | 'FOREIGN_BRANCH_CONTENT';
      etag: string | null;
    };

  async function isValidV1ToV2ManifestUpgrade(
    api: ApiClient,
    params: {
      baseSha: string;
      ownerAlias: string;
      repositoryId: string;
      fileStatus: string;
      headManifest: ArtifactManifest;
    },
  ): Promise<boolean> {
    if (params.fileStatus !== 'modified' || params.headManifest.schemaVersion !== 2) {
      return false;
    }
    const baseManifest = await readManifestAt(api, params.baseSha, {
      ownerAlias: params.ownerAlias,
      repositoryId: params.repositoryId,
    });
    return baseManifest !== null
      && baseManifest.manifest.schemaVersion === 1
      && baseManifest.manifest.createdAt === params.headManifest.createdAt;
  }

  async function validateMetadataFileChange(
    api: ApiClient,
    params: {
      headSha: string;
      repositoryId: string;
      filename: string;
      fileStatus: string;
      blobShaHint: string | null;
      schemas: Map<string, Promise<((rawText: string) => boolean) | null | false>>;
    },
  ): Promise<boolean> {
    if (branchMetadataSchemaPaths.some((path) => path === params.filename)) {
      if (params.fileStatus === 'removed') {
        return !getBranchMetadataSchemaArtifacts().some((schema) => schema.repositoryPath === params.filename);
      }
      if (params.fileStatus !== 'added' && params.fileStatus !== 'modified') return false;
      const maxBytes = params.filename.startsWith('work-items/')
        ? WORK_ITEM_METADATA_MAX_BYTES : RUN_SNAPSHOT_MAX_BYTES;
      const bytes = await readVerifiedBlobAt(api, params.headSha, params.filename, params.blobShaHint, maxBytes);
      if (!bytes) return false;
      try {
        parseBranchMetadataSchemaArtifact(params.filename, bytes);
        return true;
      } catch {
        return false;
      }
    }
    const classified = classifyMetadataPath(params.filename);
    if (!classified || (params.fileStatus !== 'added' && params.fileStatus !== 'modified')) {
      return false;
    }
    const maxBytes = classified.namespace === 'work-items'
      ? WORK_ITEM_METADATA_MAX_BYTES
      : RUN_SNAPSHOT_MAX_BYTES;
    const bytes = await readVerifiedBlobAt(api, params.headSha, params.filename, params.blobShaHint, maxBytes);
    if (!bytes) return false;
    const rawText = bytes.toString('utf8');
    const schemaPath = classified.namespace === 'work-items'
      ? WORK_ITEM_METADATA_SCHEMA_PATH : RUN_METADATA_SCHEMA_PATH;
    let schema = params.schemas.get(schemaPath);
    if (!schema) {
      schema = (async () => {
        let entry: Awaited<ReturnType<ApiClient['pathBlob']>>;
        try {
          entry = await api.pathBlob(schemaPath, params.headSha);
        } catch (error) {
          if (error instanceof ResponseTooLargeError) return false;
          throw error;
        }
        if (!entry) return null;
        if (entry.kind !== 'file') return false;
        const schemaBytes = await readVerifiedBlobAt(api, params.headSha, schemaPath, entry.sha, maxBytes);
        if (!schemaBytes) return false;
        try {
          return compileBranchMetadataSchemaArtifact(schemaPath, schemaBytes);
        } catch {
          return false;
        }
      })();
      params.schemas.set(schemaPath, schema);
    }
    const validator = await schema;
    if (validator === false || (validator && !validator(rawText))) return false;
    const parsed = classified.namespace === 'work-items'
      ? parseWorkItemBranchMetadata(rawText, {
        provider: 'github',
        repositoryId: params.repositoryId,
        workItemKey: classified.key,
      })
      : parseRunBranchSnapshot(rawText, {
        provider: 'github',
        repositoryId: params.repositoryId,
        runId: classified.key,
      });
    return parsed !== null;
  }

  async function tryFastForward(
    api: ApiClient,
    params: {
      connection: RepositoryAccess;
      ownerAlias: string;
      baseSha: string;
      headSha: string;
      subject: string;
      etag: string | null;
    },
  ): Promise<FastForwardOutcome> {
    const verified = await readManifestAt(api, params.headSha, {
      ownerAlias: params.ownerAlias,
      repositoryId: params.connection.repositoryId,
    });
    if (!verified) {
      return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
    }
    const treeCheck = await verifySafeTreeAt(api, params.headSha);
    if (!treeCheck.safe) {
      return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
    }

    const cmp = await api.compare(params.baseSha, params.headSha);
    if (!cmp || cmp.status !== 'ahead') {
      return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
    }
    if (cmp.baseCommitSha !== null && cmp.baseCommitSha !== params.baseSha) {
      return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
    }
    if (cmp.files.length < 1 || cmp.files.length >= MAX_FAST_FORWARD_FILES) {
      return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
    }

    const allOwnerVerified = /^[1-9][0-9]*$/.test(params.subject)
      && cmp.aheadBy >= 1
      && cmp.aheadBy <= MAX_FAST_FORWARD_COMMITS
      && cmp.commits.length === cmp.aheadBy
      && cmp.commits.every((commit) =>
        commit !== null && isOwnerVerifiedCommit(commit, params.subject, { requireSingleParent: true }));

    const schemas = new Map<string, Promise<((rawText: string) => boolean) | null | false>>();
    if (allOwnerVerified) {
      const changedPaths: string[] = [];
      let touchedJobs = false;
      const parsedChangedJobs = new Map<string, JobYamlDocument>();

      for (const rawFile of cmp.files) {
        const file = object(rawFile);
        const filename = typeof file['filename'] === 'string' ? file['filename'] : null;
        const fileStatus = typeof file['status'] === 'string' ? file['status'] : null;
        const fileSha = sha(file['sha']) ? file['sha'] : null;
        if (!filename || !fileStatus) {
          return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
        }
        if (filename === ARTIFACT_MANIFEST_PATH) {
          const validUpgrade = await isValidV1ToV2ManifestUpgrade(api, {
            baseSha: params.baseSha,
            ownerAlias: params.ownerAlias,
            repositoryId: params.connection.repositoryId,
            fileStatus,
            headManifest: verified.manifest,
          });
          if (!validUpgrade) {
            return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
          }
          changedPaths.push(filename);
          continue;
        }
        if (filename.startsWith('attachments/')) {
          if (fileStatus !== 'added') {
            return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
          }
          try {
            assertArtifactPath('attachments', filename);
          } catch {
            return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
          }
          changedPaths.push(filename);
          continue;
        }
        if (filename.startsWith('workers/')) {
          if (fileStatus !== 'added') {
            return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
          }
          try {
            assertArtifactPath('workers', filename);
          } catch {
            return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
          }
          changedPaths.push(filename);
          continue;
        }
        if (filename.startsWith('work-items/') || filename.startsWith('runs/')) {
          const validMeta = await validateMetadataFileChange(api, {
            headSha: params.headSha,
            repositoryId: params.connection.repositoryId,
            filename,
            fileStatus,
            blobShaHint: fileSha,
            schemas,
          });
          if (!validMeta) {
            return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
          }
          changedPaths.push(filename);
          continue;
        }
        if (filename.startsWith('jobs/')) {
          touchedJobs = true;
          if (fileStatus === 'removed' || fileStatus === 'renamed') {
            return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
          }
          const classified = classifyJobPath(filename);
          if (!classified) {
            return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
          }
          if (classified.kind === 'version' && fileStatus !== 'added') {
            return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
          }
          if ((classified.kind === 'job' || classified.kind === 'run') && fileStatus !== 'added' && fileStatus !== 'modified') {
            return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
          }
          const maxBytes = classified.kind === 'run' ? JOB_RUN_YAML_MAX_BYTES : JOB_YAML_MAX_BYTES;
          let pathEntry: { kind: 'file'; sha: string } | { kind: 'other' } | null;
          try {
            pathEntry = await api.pathBlob(filename, params.headSha);
          } catch (error) {
            if (error instanceof ResponseTooLargeError) {
              return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
            }
            throw error;
          }
          if (!pathEntry || pathEntry.kind !== 'file') {
            return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
          }
          if (fileSha && pathEntry.sha !== fileSha) {
            return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
          }
          const bytes = await readBlobByShaWithApi(api, pathEntry.sha, maxBytes);
          if (!bytes) {
            return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
          }
          const check = parseAndValidateJobArtifactFile(filename, bytes);
          if (!check.valid) {
            return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
          }
          if (check.doc.kind === 'software-factory-job') {
            parsedChangedJobs.set(filename, check.doc);
          }
          changedPaths.push(filename);
          continue;
        }
        return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
      }

      if (touchedJobs) {
        const headJobEntries = await listNamespaceTreeAt(api, params.headSha, 'jobs');
        const headJobPaths = new Set<string>();
        const headJobIds = new Set<string>();
        const headChildArtifacts: Array<{ jobId: string }> = [];
        const headJobYamlEntries: ArtifactTreeEntry[] = [];

        for (const entry of headJobEntries) {
          const classified = classifyJobPath(entry.path);
          if (!classified) {
            return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
          }
          headJobPaths.add(entry.path);
          if (classified.kind === 'job') {
            headJobIds.add(classified.jobId);
            headJobYamlEntries.push(entry);
          } else {
            headChildArtifacts.push({ jobId: classified.jobId });
          }
        }

        for (const child of headChildArtifacts) {
          if (!headJobIds.has(child.jobId)) {
            return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
          }
        }

        for (const entry of headJobYamlEntries) {
          let jobDoc = parsedChangedJobs.get(entry.path);
          if (!jobDoc) {
            const bytes = entry.size <= JOB_YAML_MAX_BYTES
              ? await readBlobByShaWithApi(api, entry.sha, JOB_YAML_MAX_BYTES)
              : null;
            const check = bytes ? parseAndValidateJobArtifactFile(entry.path, bytes) : null;
            if (!check?.valid || check.doc.kind !== 'software-factory-job') {
              return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
            }
            jobDoc = check.doc;
          }
          if (jobDoc.status !== 'deleted') {
            const expectedVersionPath = `jobs/${jobDoc.id}/versions/v${jobDoc.currentVersion}.yaml`;
            if (!headJobPaths.has(expectedVersionPath)) {
              return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
            }
          }
        }
      }

      return {
        kind: 'fast_forwarded',
        etag: params.etag,
        changedPaths,
        manifestVersion: verified.manifest.schemaVersion,
        verified,
      };
    }

    // Fallback: safe-namespace metadata fast-forward when commits are not all owner-verified.
    // Touches ONLY work-items/, runs/, add-only attachments/<uuid>.<ext>, or valid v1->v2 manifest.json.
    // Any jobs/ or workers/ commit without owner-verified lineage ALWAYS halts in EXTERNAL_COMMITS_DETECTED.
    const parsedFiles = cmp.files.map((rawFile) => {
      const file = object(rawFile);
      return {
        filename: typeof file['filename'] === 'string' ? file['filename'] : '',
        status: typeof file['status'] === 'string' ? file['status'] : '',
        sha: sha(file['sha']) ? file['sha'] : null,
      };
    });
    const metadataOnlyPaths = parsedFiles.every(({ filename }) =>
      filename === ARTIFACT_MANIFEST_PATH
      || filename.startsWith('attachments/')
      || filename.startsWith('work-items/')
      || filename.startsWith('runs/'));
    if (!metadataOnlyPaths) {
      return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
    }

    if (cmp.totalCommits < 1 || cmp.totalCommits > MAX_COMPARE_COMMITS) {
      return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
    }
    if (cmp.commits.some((commit) => commit !== null && commit.parents.length > 1)) {
      return { kind: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', etag: params.etag };
    }
    if (cmp.commits.length !== cmp.totalCommits) {
      return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
    }
    let expectedParentSha = params.baseSha;
    for (const commit of cmp.commits) {
      if (!commit || commit.parents.length !== 1 || commit.parents[0] !== expectedParentSha) {
        return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
      }
      expectedParentSha = commit.sha;
    }
    if (expectedParentSha !== params.headSha) {
      return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
    }

    const changedPaths: string[] = [];
    for (const file of parsedFiles) {
      const { filename, status: fileStatus, sha: fileSha } = file;
      if (!filename) {
        return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
      }
      if (filename === ARTIFACT_MANIFEST_PATH) {
        const validUpgrade = await isValidV1ToV2ManifestUpgrade(api, {
          baseSha: params.baseSha,
          ownerAlias: params.ownerAlias,
          repositoryId: params.connection.repositoryId,
          fileStatus,
          headManifest: verified.manifest,
        });
        if (!validUpgrade) {
          return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
        }
        changedPaths.push(filename);
        continue;
      }
      if (filename.startsWith('attachments/')) {
        if (fileStatus !== 'added' || !SAFE_ATTACHMENT_PATH.test(filename)) {
          return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
        }
        changedPaths.push(filename);
        continue;
      }
      const validMeta = await validateMetadataFileChange(api, {
        headSha: params.headSha,
        repositoryId: params.connection.repositoryId,
        filename,
        fileStatus,
        blobShaHint: fileSha,
        schemas,
      });
      if (!validMeta) {
        return { kind: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', etag: params.etag };
      }
      changedPaths.push(filename);
    }

    return {
      kind: 'fast_forwarded',
      etag: params.etag,
      changedPaths,
      manifestVersion: verified.manifest.schemaVersion,
      verified,
    };
  }

  function decodeUtf8OrNull(bytes: Buffer): string | null {
    try {
      return utf8Decoder.decode(bytes);
    } catch {
      return null;
    }
  }

  function reconcileUnsettledInitsWithRemote(
    connectionId: string,
    branchName: string,
    remoteSha: string,
    verified: { blobSha: string; digest: string },
  ): void {
    const unsettled = effects.listUnsettled(connectionId, 'init_branch');
    for (const effect of unsettled) {
      if (effect.contentDigest !== verified.digest) continue;
      if (
        effect.evidence?.providerRef === ARTIFACT_CANDIDATE_REF
        && (effect.evidence.commitSha !== remoteSha || effect.evidence.blobSha !== verified.blobSha)
      ) {
        continue;
      }
      effects.confirm(effect.id, {
        kind: 'path_confirmed',
        providerRef: branchName,
        path: ARTIFACT_MANIFEST_PATH,
        blobSha: verified.blobSha,
        commitSha: remoteSha,
        observedAt: now(),
      });
    }
  }

  function releaseUnsettledInitsOnAbsence(
    connectionId: string,
    branchName: string,
  ): { exhausted: ArtifactEffect | undefined } {
    const unsettled = effects.listUnsettled(connectionId, 'init_branch');
    let exhausted: ArtifactEffect | undefined;
    for (const effect of unsettled) {
      const released = effects.releaseAfterAbsence(
        effect.id,
        evidence(ARTIFACT_MANIFEST_PATH, branchName, 'path_absent'),
      );
      if (!released && !exhausted) exhausted = effect;
    }
    return { exhausted };
  }

  function isImmutableNamespace(namespace: ArtifactEffect['namespace']): boolean {
    return namespace === 'attachments' || namespace === 'manifest' || namespace === 'workers';
  }

  async function observeEffect(
    effect: ArtifactEffect,
    api: ApiClient,
    commitSha: string,
    options?: { candidateCommit?: boolean },
  ): Promise<ArtifactEvidence | null> {
    const allowMutableMismatch = !isImmutableNamespace(effect.namespace) && !options?.candidateCommit;
    try {
      const entry = await api.pathBlob(effect.repositoryPath, commitSha);
      if (!entry) return null;
      if (entry.kind !== 'file') throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
      const data = object(await api.request(`/git/blobs/${entry.sha}`));
      const bytes = decodeVerifiedBlob(data, entry.sha, ATTACHMENT_MAX_BYTES);
      if (!bytes) return null;
      if (bytes.length !== effect.sizeBytes || digest(bytes) !== effect.contentDigest) {
        if (allowMutableMismatch) return null;
        throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
      }
      return {
        kind: 'path_confirmed',
        providerRef: effect.branchName,
        path: effect.repositoryPath,
        blobSha: entry.sha,
        commitSha,
        observedAt: now(),
      };
    } catch (error) {
      if (allowMutableMismatch && error instanceof ResponseTooLargeError) return null;
      throw error;
    }
  }

  async function createGitCommit(
    api: ApiClient,
    params: {
      bytes: Buffer;
      expectedBlobSha: string;
      repositoryPath: string;
      message: string;
      baseCommitSha: string | null;
    },
  ): Promise<{ blobSha: string; commitSha: string }> {
    const blobResp = object(await api.request('/git/blobs', 'POST', {
      content: params.bytes.toString('base64'),
      encoding: 'base64',
    }));
    const blobSha = requireSha(blobResp['sha'], 'blob');
    if (blobSha !== params.expectedBlobSha) throw new Error('Invalid GitHub blob response');

    // Orphan branch omits base_tree; CAS update passes base_tree: baseCommitSha.
    const treeBody = params.baseCommitSha === null
      ? { tree: [{ path: params.repositoryPath, mode: '100644', type: 'blob', sha: blobSha }] }
      : { base_tree: params.baseCommitSha, tree: [{ path: params.repositoryPath, mode: '100644', type: 'blob', sha: blobSha }] };
    const treeSha = requireSha(object(await api.request('/git/trees', 'POST', treeBody))['sha'], 'tree');

    const commitSha = requireSha(object(await api.request('/git/commits', 'POST', {
      message: params.message,
      tree: treeSha,
      parents: params.baseCommitSha === null ? [] : [params.baseCommitSha],
    }))['sha'], 'commit');

    return { blobSha, commitSha };
  }

  async function classifyWriteForbidden(
    api: ApiClient,
    error: ProviderFailure,
  ): Promise<{ kind: 'unavailable'; reason: 'RULESET_BLOCKED' | 'MISSING_WRITE_PERMISSION' } | { kind: 'read_failed'; error: unknown }> {
    try {
      await api.verifyRepository();
    } catch (readError) {
      return { kind: 'read_failed', error: readError };
    }
    return { kind: 'unavailable', reason: error.rulesetBlocked ? 'RULESET_BLOCKED' : 'MISSING_WRITE_PERMISSION' };
  }

  async function ensureBoundRecord(
    requester: Requester,
    connection: RepositoryAccess,
  ): Promise<{ bound: true; record: ArtifactBranchRecord } | { bound: false; record: ArtifactBranchRecord }> {
    const existing = branches.getForUser(connection.id, requester.id);
    if (existing && existing.ownerAlias !== null && existing.branchName !== null) {
      return { bound: true, record: existing };
    }
    try {
      const { ownerAlias } = await resolveOwnerAlias(requester);
      const record = branches.ensureRecord({
        connectionId: connection.id,
        userId: requester.id,
        host: connection.target.host,
        ownerAlias,
      });
      return { bound: true, record };
    } catch {
      const record = branches.markAliasUnavailable({
        connectionId: connection.id,
        userId: requester.id,
        host: connection.target.host,
      });
      return { bound: false, record };
    }
  }

  async function ensureBranchLocked(
    requester: Requester,
    resolved: ResolvedAccess,
    options?: EnsureBranchOptions,
  ): Promise<ArtifactBranchStatus> {
    const { connection } = resolved;
    const boundResult = await ensureBoundRecord(requester, connection);
    if (!boundResult.bound) return toStatus(boundResult.record);
    const record = boundResult.record;

    if (resolved.kind === 'unsupported') {
      return toStatus(branches.markUnavailable(connection.id, 'PLATFORM_UNSUPPORTED')!);
    }

    const ownerAlias = record.ownerAlias!;
    const branchName = record.branchName!;

    if (record.state === 'ready') return toStatus(record);
    if (record.state === 'drifted') {
      if (record.reasonCode === 'EXTERNAL_COMMITS_DETECTED') return toStatus(record);
      if (record.reasonCode === 'BRANCH_DELETED' && !options?.allowReinitAfterDelete) return toStatus(record);
    }

    const api = client(connection, resolved.token, requester, connection.id, responseLimit(INSPECT_MAX_BYTES), undefined, resolved.subject);
    invalidateVerifiedRepo(connection);
    let repo: { pushAllowed: boolean | undefined; defaultBranch: string | null };
    let remote: { sha: string; etag: string | null } | null;
    try {
      repo = await api.verifyRepository();
      const refResult = await api.ref(branchName);
      remote = refResult === 'not_modified' ? null : refResult;
    } catch (error) {
      throw providerFailure(error);
    }

    if (remote !== null) {
      const etag = normalizeEtag(remote.etag);
      let readyVerified: { blobSha: string; digest: string; manifest: ArtifactManifest } | null = null;
      let driftReason: 'EXTERNAL_COMMITS_DETECTED' | 'FOREIGN_BRANCH_CONTENT' = 'FOREIGN_BRANCH_CONTENT';
      try {
        if (record.lastFactoryCommitSha === null) {
          const adoption = await evaluateBranchAdoption(api, {
            headSha: remote.sha,
            ownerAlias,
            repositoryId: connection.repositoryId,
            defaultBranch: repo.defaultBranch,
            subject: resolved.subject,
          });
          if (adoption.outcome === 'ready') {
            readyVerified = adoption.verified;
          } else {
            driftReason = adoption.reasonCode;
          }
        } else {
          const verified = await readManifestAt(api, remote.sha, { ownerAlias, repositoryId: connection.repositoryId });
          const treeCheck = verified ? await verifySafeTreeAt(api, remote.sha) : null;
          if (remote.sha !== record.lastFactoryCommitSha) {
            driftReason = verified && treeCheck?.safe ? 'EXTERNAL_COMMITS_DETECTED' : 'FOREIGN_BRANCH_CONTENT';
          } else if (verified !== null && treeCheck?.safe === true) {
            readyVerified = verified;
          }
        }
      } catch (error) {
        throw providerFailure(error);
      }

      if (readyVerified !== null) {
        reconcileUnsettledInitsWithRemote(connection.id, branchName, remote.sha, readyVerified);
        if (options?.requestId !== undefined) {
          const existingInit = effects.findByKey(
            requester.id,
            connection.id,
            connection.id,
            'init_branch',
            options.requestId,
          );
          if (
            existingInit &&
            (existingInit.state === 'uncertain' || existingInit.state === 'in_flight') &&
            existingInit.contentDigest === readyVerified.digest
          ) {
            effects.confirm(existingInit.id, {
              kind: 'path_confirmed',
              providerRef: branchName,
              path: ARTIFACT_MANIFEST_PATH,
              blobSha: readyVerified.blobSha,
              commitSha: remote.sha,
              observedAt: now(),
            });
          }
        }
        const ready = syncManifestVersion(
          connection.id,
          branches.markReady(connection.id, {
            rootCommitSha: record.rootCommitSha ?? remote.sha,
            lastFactoryCommitSha: remote.sha,
            observedHeadSha: remote.sha,
            etag,
          })!,
          readyVerified.manifest.schemaVersion,
        );
        return toStatus(ready);
      }
      const drifted = branches.markDrifted(connection.id, {
        reasonCode: driftReason,
        observedHeadSha: remote.sha,
        etag,
      })!;
      return toStatus(drifted);
    }

    const { exhausted } = releaseUnsettledInitsOnAbsence(connection.id, branchName);
    if (exhausted) {
      branches.markNeedsRecovery(connection.id, 'PROVISIONING_UNCERTAIN');
      throw effectFailure('ATTACHMENT_CONFLICT', exhausted.id);
    }

    if (repo.pushAllowed === false) {
      return toStatus(branches.markUnavailable(connection.id, 'MISSING_WRITE_PERMISSION')!);
    }

    const manifest = buildArtifactManifest({
      ownerAlias,
      provider: 'github',
      repositoryId: connection.repositoryId,
      createdAt: new Date(record.createdAt).toISOString(),
    });
    const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    const manifestDigest = digest(manifestBytes);
    const expectedBlobSha = gitBlob(manifestBytes);

    const reusableInit = options?.requestId === undefined
      ? effects.findLatestReusableInit(requester.id, connection.id)
      : undefined;
    const initRequestId = options?.requestId ?? reusableInit?.requestId ?? randomUUID();

    let initEffect: ArtifactEffect;
    try {
      initEffect = effects.reserve({
        userId: requester.id,
        connectionId: connection.id,
        scopeId: connection.id,
        namespace: 'manifest',
        operation: 'init_branch',
        requestId: initRequestId,
        branchName,
        repositoryPath: ARTIFACT_MANIFEST_PATH,
        displayName: ARTIFACT_MANIFEST_PATH,
        mimeType: 'application/json',
        sizeBytes: manifestBytes.length,
        contentDigest: manifestDigest,
        host: connection.target.host,
      });
    } catch (error) {
      if (error instanceof ArtifactRequestIdReuseError) {
        throw new ApiFailure('REQUEST_ID_REUSED', undefined, undefined, error.effectId);
      }
      throw error;
    }

    if (initEffect.state === 'abandoned') {
      throw effectFailure('ATTACHMENT_ABANDONED', initEffect.id);
    }
    if (initEffect.state === 'uncertain' || initEffect.state === 'in_flight') {
      branches.markNeedsRecovery(connection.id, 'PROVISIONING_UNCERTAIN');
      throw effectFailure('ATTACHMENT_UNCERTAIN', initEffect.id);
    }
    if (initEffect.state === 'confirmed') {
      throw effectFailure('ATTACHMENT_CONFLICT', initEffect.id);
    }
    if (initEffect.state === 'failed') {
      const released = effects.releaseForRetry(initEffect.id, evidence(ARTIFACT_MANIFEST_PATH, branchName, 'path_absent'));
      if (!released) throw effectFailure('ATTACHMENT_CONFLICT', initEffect.id);
      initEffect = released;
    }

    const started = effects.begin(initEffect.id, branchName);
    if (!started) throw effectFailure('ATTACHMENT_CONFLICT', initEffect.id);
    initEffect = started;
    branches.markProvisioning(connection.id);

    let verifying = false;
    let refDispatched = false;
    try {
      const { blobSha, commitSha } = await createGitCommit(api, {
        bytes: manifestBytes,
        expectedBlobSha,
        repositoryPath: ARTIFACT_MANIFEST_PATH,
        message: 'Initialize Software Factory artifact branch',
        baseCommitSha: null,
      });

      refDispatched = true;
      await api.request('/git/refs', 'POST', {
        ref: `refs/heads/${branchName}`,
        sha: commitSha,
      });
      verifying = true;

      effects.recordCandidate(initEffect.id, blobSha, commitSha);

      const refCheck = await api.ref(branchName);
      if (!refCheck || refCheck === 'not_modified' || refCheck.sha !== commitSha) {
        throw new Error('Unable to verify created artifact branch ref');
      }
      const verified = await readManifestAt(api, commitSha, { ownerAlias, repositoryId: connection.repositoryId });
      if (!verified || verified.blobSha !== blobSha || verified.digest !== manifestDigest) {
        throw new Error('Unable to verify created artifact manifest');
      }

      effects.confirm(initEffect.id, {
        kind: 'path_confirmed',
        providerRef: branchName,
        path: ARTIFACT_MANIFEST_PATH,
        blobSha,
        commitSha,
        observedAt: now(),
      });

      const ready = branches.markReady(connection.id, {
        rootCommitSha: commitSha,
        lastFactoryCommitSha: commitSha,
        observedHeadSha: commitSha,
        etag: normalizeEtag(refCheck.etag),
      })!;
      return toStatus(ready);
    } catch (error) {
      if (verifying) {
        effects.uncertain(initEffect.id, evidence(null, branchName, 'provider_unavailable'));
        return toStatus(branches.markNeedsRecovery(connection.id, 'PROVISIONING_UNCERTAIN')!);
      }
      if (error instanceof BeforeDispatchFailure) {
        effects.fail(initEffect.id, evidence(null, branchName, 'provider_unavailable'));
        branches.markNeedsRecovery(connection.id, 'PROVISIONING_UNCERTAIN');
        throw providerFailure(error, initEffect.id);
      }
      if (error instanceof ProviderFailure && error.status === 409) {
        effects.fail(initEffect.id, evidence(ARTIFACT_MANIFEST_PATH, branchName, 'path_absent'));
        return toStatus(branches.markUnavailable(connection.id, 'EMPTY_REPOSITORY')!);
      }
      if (error instanceof ProviderFailure && error.status === 403) {
        const classified = await classifyWriteForbidden(api, error);
        if (classified.kind === 'read_failed') {
          effects.fail(initEffect.id, evidence(null, branchName, 'provider_unavailable'));
          branches.markNeedsRecovery(connection.id, 'PROVISIONING_UNCERTAIN');
          throw providerFailure(classified.error, initEffect.id);
        }
        effects.fail(initEffect.id, evidence(ARTIFACT_MANIFEST_PATH, branchName, 'path_absent'));
        return toStatus(branches.markUnavailable(connection.id, classified.reason)!);
      }
      if (error instanceof ProviderFailure && error.status === 422) {
        if (error.rulesetBlocked) {
          effects.fail(initEffect.id, evidence(ARTIFACT_MANIFEST_PATH, branchName, 'path_absent'));
          return toStatus(branches.markUnavailable(connection.id, 'RULESET_BLOCKED')!);
        }
        try {
          const raced = await api.ref(branchName);
          if (raced && raced !== 'not_modified') {
            const adoption = await evaluateBranchAdoption(api, {
              headSha: raced.sha,
              ownerAlias,
              repositoryId: connection.repositoryId,
              defaultBranch: repo.defaultBranch,
              subject: resolved.subject,
            });
            effects.fail(initEffect.id, evidence(null, branchName, 'provider_unavailable'));
            if (adoption.outcome === 'ready') {
              const ready = syncManifestVersion(
                connection.id,
                branches.markReady(connection.id, {
                  rootCommitSha: record.rootCommitSha ?? raced.sha,
                  lastFactoryCommitSha: raced.sha,
                  observedHeadSha: raced.sha,
                  etag: normalizeEtag(raced.etag),
                })!,
                adoption.verified.manifest.schemaVersion,
              );
              return toStatus(ready);
            }
            const drifted = branches.markDrifted(connection.id, {
              reasonCode: adoption.reasonCode,
              observedHeadSha: raced.sha,
              etag: normalizeEtag(raced.etag),
            })!;
            return toStatus(drifted);
          }
          effects.fail(initEffect.id, evidence(ARTIFACT_MANIFEST_PATH, branchName, 'path_absent'));
          return toStatus(branches.markUnavailable(connection.id, 'RULESET_BLOCKED')!);
        } catch {
          // Fall through to uncertain recovery state.
        }
      }
      if (!refDispatched) {
        effects.fail(initEffect.id, evidence(ARTIFACT_MANIFEST_PATH, branchName, 'path_absent'));
        return toStatus(branches.markNeedsRecovery(connection.id, 'PROVISIONING_UNCERTAIN')!);
      }
      effects.uncertain(initEffect.id, evidence(null, branchName, 'provider_unavailable'));
      return toStatus(branches.markNeedsRecovery(connection.id, 'PROVISIONING_UNCERTAIN')!);
    }
  }

  async function inspectBranchWithDeltaLocked(
    requester: Requester,
    resolved: ResolvedAccess,
    options?: { bypassEtag?: boolean },
  ): Promise<InspectBranchDeltaResult> {
    const { connection } = resolved;
    const boundResult = await ensureBoundRecord(requester, connection);
    if (!boundResult.bound) {
      return { status: toStatus(boundResult.record), headChanged: false, fastForwarded: false, headSha: null };
    }
    const record = boundResult.record;

    if (resolved.kind === 'unsupported') {
      const status = toStatus(branches.markUnavailable(connection.id, 'PLATFORM_UNSUPPORTED')!);
      return { status, headChanged: false, fastForwarded: false, headSha: null };
    }

    const ownerAlias = record.ownerAlias!;
    const branchName = record.branchName!;
    const api = client(connection, resolved.token, requester, connection.id, responseLimit(INSPECT_MAX_BYTES), undefined, resolved.subject);

    const canUseCachedVerify = !options?.bypassEtag && record.state === 'ready' && record.etag !== null;
    const cachedRepo = canUseCachedVerify ? getCachedVerifiedRepo(connection) : null;
    let repo: { pushAllowed: boolean | undefined; defaultBranch: string | null; nodeId: string | null } | null = cachedRepo;
    let refCheck: { sha: string; etag: string | null } | 'not_modified' | null;
    try {
      if (repo === null) {
        repo = await api.verifyRepository();
      }
      refCheck = await api.ref(branchName, !options?.bypassEtag && record.state === 'ready' ? record.etag : null);
      if (cachedRepo !== null && refCheck !== 'not_modified') {
        invalidateVerifiedRepo(connection);
        repo = await api.verifyRepository();
      }
      if (refCheck !== null) {
        cacheVerifiedRepo(connection, repo);
      } else {
        invalidateVerifiedRepo(connection);
      }
    } catch (error) {
      if (
        cachedRepo !== null
        || (error instanceof ProviderFailure && (error.status === 401 || error.status === 403 || error.status === 404))
        || (error instanceof ApiFailure && (error.code === 'AUTH_REQUIRED' || error.code === 'ACCESS_DENIED' || error.code === 'NOT_FOUND'))
      ) {
        invalidateVerifiedRepo(connection);
      }
      throw providerFailure(error);
    }

    if (refCheck === 'not_modified') {
      const verified = branches.recordVerification(connection.id, {
        observedHeadSha: record.observedHeadSha ?? record.lastFactoryCommitSha!,
        etag: record.etag,
      })!;
      return {
        status: toStatus(verified),
        headChanged: false,
        fastForwarded: false,
        headSha: verified.observedHeadSha ?? verified.lastFactoryCommitSha,
      };
    }

    if (refCheck === null) {
      const { exhausted } = releaseUnsettledInitsOnAbsence(connection.id, branchName);
      if (record.state === 'ready' || record.lastFactoryCommitSha !== null ||
        (record.state === 'drifted' && record.reasonCode === 'BRANCH_DELETED')) {
        const drifted = branches.markDrifted(connection.id, {
          reasonCode: 'BRANCH_DELETED',
          observedHeadSha: null,
          etag: null,
        })!;
        return { status: toStatus(drifted), headChanged: false, fastForwarded: false, headSha: null };
      }
      if (exhausted) {
        const status = toStatus(branches.markNeedsRecovery(connection.id, 'PROVISIONING_UNCERTAIN')!);
        return { status, headChanged: false, fastForwarded: false, headSha: null };
      }
      if (record.state === 'needs_recovery' || (record.state === 'drifted' && record.reasonCode === 'FOREIGN_BRANCH_CONTENT')) {
        const status = toStatus(branches.markPending(connection.id) ?? record);
        return { status, headChanged: false, fastForwarded: false, headSha: null };
      }
      return { status: toStatus(record), headChanged: false, fastForwarded: false, headSha: null };
    }

    const headSha = refCheck.sha;
    const etag = normalizeEtag(refCheck.etag);

    if (record.lastFactoryCommitSha !== null) {
      const unsettledPuts = effects.listUnsettled(connection.id, 'put_artifact');
      for (const item of unsettledPuts) {
        await reconcileEffectLocked(item, connection, resolved.token, requester);
      }
      const afterPutReconcile = branches.getForUser(connection.id, requester.id) ?? record;
      if (afterPutReconcile.lastFactoryCommitSha === headSha) {
        const headMovedByReconcile = afterPutReconcile.lastFactoryCommitSha !== record.lastFactoryCommitSha;
        if (afterPutReconcile.state === 'ready') {
          const updated = branches.recordVerification(connection.id, { observedHeadSha: headSha, etag })!;
          return { status: toStatus(updated), headChanged: headMovedByReconcile, fastForwarded: false, headSha };
        }
        let verified: { blobSha: string; digest: string; manifest: ArtifactManifest } | null;
        let treeSafe = false;
        try {
          verified = await readManifestAt(api, headSha, { ownerAlias, repositoryId: connection.repositoryId });
          if (verified) treeSafe = (await verifySafeTreeAt(api, headSha)).safe;
        } catch (error) {
          throw providerFailure(error);
        }
        if (verified && treeSafe) {
          reconcileUnsettledInitsWithRemote(connection.id, branchName, headSha, verified);
          const ready = syncManifestVersion(
            connection.id,
            branches.markReady(connection.id, {
              lastFactoryCommitSha: headSha,
              observedHeadSha: headSha,
              etag,
            })!,
            verified.manifest.schemaVersion,
          );
          return { status: toStatus(ready), headChanged: true, fastForwarded: false, headSha };
        }
        const drifted = branches.markDrifted(connection.id, {
          reasonCode: 'FOREIGN_BRANCH_CONTENT',
          observedHeadSha: headSha,
          etag,
        })!;
        return { status: toStatus(drifted), headChanged: false, fastForwarded: false, headSha };
      }

      if (afterPutReconcile.lastFactoryCommitSha !== null) {
        let outcome: FastForwardOutcome;
        try {
          outcome = await tryFastForward(api, {
            connection,
            ownerAlias,
            baseSha: afterPutReconcile.lastFactoryCommitSha,
            headSha,
            subject: resolved.subject,
            etag,
          });
        } catch (error) {
          throw providerFailure(error);
        }
        if (outcome.kind === 'fast_forwarded') {
          reconcileUnsettledInitsWithRemote(connection.id, branchName, headSha, outcome.verified);
          const ready = syncManifestVersion(
            connection.id,
            branches.markReady(connection.id, {
              lastFactoryCommitSha: headSha,
              observedHeadSha: headSha,
              etag: outcome.etag,
            })!,
            outcome.manifestVersion,
          );
          return { status: toStatus(ready), headChanged: true, fastForwarded: true, headSha };
        }
        const drifted = branches.markDrifted(connection.id, {
          reasonCode: outcome.reasonCode,
          observedHeadSha: headSha,
          etag,
        })!;
        return { status: toStatus(drifted), headChanged: false, fastForwarded: false, headSha };
      }
    }

    let adoption: AdoptionEvaluation;
    try {
      adoption = await evaluateBranchAdoption(api, {
        headSha,
        ownerAlias,
        repositoryId: connection.repositoryId,
        defaultBranch: repo.defaultBranch,
        subject: resolved.subject,
      });
    } catch (error) {
      throw providerFailure(error);
    }
    if (adoption.outcome === 'ready') {
      reconcileUnsettledInitsWithRemote(connection.id, branchName, headSha, adoption.verified);
      const ready = syncManifestVersion(
        connection.id,
        branches.markReady(connection.id, {
          rootCommitSha: record.rootCommitSha ?? headSha,
          lastFactoryCommitSha: headSha,
          observedHeadSha: headSha,
          etag,
        })!,
        adoption.verified.manifest.schemaVersion,
      );
      return { status: toStatus(ready), headChanged: true, fastForwarded: false, headSha };
    }
    const drifted = branches.markDrifted(connection.id, {
      reasonCode: adoption.reasonCode,
      observedHeadSha: headSha,
      etag,
    })!;
    return { status: toStatus(drifted), headChanged: false, fastForwarded: false, headSha };
  }

  function advanceOrRecoverDriftedHead(
    branch: ArtifactBranchRecord | undefined,
    connectionId: string,
    commitSha: string,
    etag: string | null,
  ): void {
    if (
      branch?.state === 'drifted'
      && branch.reasonCode === 'EXTERNAL_COMMITS_DETECTED'
      && branch.observedHeadSha === commitSha
    ) {
      branches.markReady(connectionId, {
        lastFactoryCommitSha: commitSha,
        observedHeadSha: commitSha,
        etag,
      });
    } else {
      branches.advanceFactoryHead(connectionId, { commitSha, etag });
    }
  }

  async function reconcileEffectLocked(
    effect: ArtifactEffect,
    connection: RepositoryAccess,
    token: string,
    requester: Requester,
    options?: { releaseOnAbsence?: boolean },
  ): Promise<ArtifactEffect> {
    if (effect.state !== 'uncertain' && effect.state !== 'in_flight' && effect.state !== 'failed') {
      return effect;
    }
    const api = client(
      connection,
      token,
      requester,
      connection.id,
      responseLimit(Math.max(effect.sizeBytes, INSPECT_MAX_BYTES)),
    );
    try {
      await api.verifyRepository();
      if (effect.evidence?.providerRef === ARTIFACT_CANDIDATE_REF) {
        const candidate = effect.evidence;
        if (!candidate.commitSha || !candidate.blobSha) return effect;
        const found = await observeEffect(effect, api, candidate.commitSha, { candidateCommit: true });
        if (!found) return effect;
        if (found.blobSha !== candidate.blobSha) throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
        const confirmed = effects.confirm(effect.id, found)!;
        const remote = await api.ref(effect.branchName);
        if (remote && remote !== 'not_modified' && remote.sha === candidate.commitSha) {
          const branch = branches.getForUser(connection.id, requester.id);
          advanceOrRecoverDriftedHead(branch, connection.id, candidate.commitSha, normalizeEtag(remote.etag));
        }
        return confirmed;
      }

      const remote = await api.ref(effect.branchName);
      if (!remote || remote === 'not_modified') return effect;

      if (effect.state === 'failed') {
        if (isImmutableNamespace(effect.namespace)) {
          const existing = await api.pathBlob(effect.repositoryPath, remote.sha);
          if (existing) throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
        } else {
          const matched = await observeEffect(effect, api, remote.sha);
          if (matched) throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
        }
        return effects.releaseForRetry(effect.id, {
          kind: 'path_absent',
          providerRef: `${effect.branchName}@${remote.sha}`,
          path: effect.repositoryPath,
          blobSha: null,
          commitSha: null,
          observedAt: now(),
        }) ?? effect;
      }

      const found = await observeEffect(effect, api, remote.sha);
      if (!found) {
        if (options?.releaseOnAbsence) {
          const existing = await api.pathBlob(effect.repositoryPath, remote.sha);
          if (existing === null) {
            return effects.releaseAfterAbsence(effect.id, {
              kind: 'path_absent',
              providerRef: `${effect.branchName}@${remote.sha}`,
              path: effect.repositoryPath,
              blobSha: null,
              commitSha: null,
              observedAt: now(),
            }) ?? effect;
          }
        }
        return effect;
      }

      const branch = branches.getForUser(connection.id, requester.id);
      if (!branch || branch.ownerAlias === null) return effect;

      const etag = normalizeEtag(remote.etag);
      const manifestOk = await readManifestAt(api, remote.sha, {
        ownerAlias: branch.ownerAlias,
        repositoryId: connection.repositoryId,
      });
      const treeCheck = manifestOk ? await verifySafeTreeAt(api, remote.sha) : null;
      if (!manifestOk || !treeCheck?.safe) {
        branches.markDrifted(connection.id, {
          reasonCode: 'FOREIGN_BRANCH_CONTENT',
          observedHeadSha: remote.sha,
          etag,
        });
        return effect;
      }

      const parents = remote.sha === branch.lastFactoryCommitSha ? null : treeCheck.commit.parents;
      const confirmed = effects.confirm(effect.id, found)!;
      if (branch.lastFactoryCommitSha !== null) {
        if (parents === null || (parents.length === 1 && parents[0] === branch.lastFactoryCommitSha)) {
          advanceOrRecoverDriftedHead(branch, connection.id, remote.sha, etag);
        } else {
          branches.markDrifted(connection.id, {
            reasonCode: 'EXTERNAL_COMMITS_DETECTED',
            observedHeadSha: remote.sha,
            etag,
          });
        }
      } else if (effect.operation === 'init_branch' && parents?.length === 0) {
        branches.markReady(connection.id, {
          rootCommitSha: branch.rootCommitSha ?? remote.sha,
          lastFactoryCommitSha: remote.sha,
          observedHeadSha: remote.sha,
          etag,
        });
      } else {
        branches.markDrifted(connection.id, {
          reasonCode: 'EXTERNAL_COMMITS_DETECTED',
          observedHeadSha: remote.sha,
          etag,
        });
      }
      return confirmed;
    } catch (error) {
      if (isEffectFailure(error)) throw error;
      if (error instanceof AttachmentValidationError) throw new ApiFailure(error.code, undefined, undefined, effect.id);
      throw providerFailure(error, effect.id);
    }
  }

  async function ensureReadyBranchForWrite(
    requester: Requester,
    connection: RepositoryAccess,
    token: string,
    subject: string,
  ): Promise<ArtifactBranchRecord & { branchName: string; ownerAlias: string; lastFactoryCommitSha: string }> {
    let branch = branches.getForUser(connection.id, requester.id);
    if (!branch || branch.state === 'pending') {
      await ensureBranchLocked(requester, { kind: 'github', connection, token, subject });
      branch = branches.getForUser(connection.id, requester.id);
    } else if (branch.state === 'needs_recovery' && branch.lastFactoryCommitSha === null) {
      await inspectBranchWithDeltaLocked(requester, { kind: 'github', connection, token, subject });
      branch = branches.getForUser(connection.id, requester.id);
    }

    if (!branch || branch.state === 'needs_recovery') {
      throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY');
    }
    if (branch.state === 'drifted') {
      throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
    }
    if (branch.state === 'unavailable') {
      throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    }
    if (branch.state !== 'ready' || !branch.branchName || !branch.ownerAlias || !branch.lastFactoryCommitSha) {
      throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY');
    }
    return branch as ArtifactBranchRecord & {
      branchName: string;
      ownerAlias: string;
      lastFactoryCommitSha: string;
    };
  }

  async function reconcilePriorUnsettled(
    requester: Requester,
    connection: RepositoryAccess,
    token: string,
    excludeEffectId?: string,
    targetNamespace?: ArtifactEffectNamespace,
    targetScopeId?: string,
  ): Promise<void> {
    const blocksTarget = (item: ArtifactEffect): boolean => {
      if (targetNamespace === 'workers') return false;
      if (item.namespace === 'workers') return false;
      if (targetNamespace === 'attachments' || targetNamespace === 'manifest') {
        return item.namespace === 'manifest' || item.namespace === 'attachments';
      }
      return true;
    };

    const prior = effects
      .listUnsettled(connection.id)
      .filter((item) => item.id !== excludeEffectId);

    for (const item of prior) {
      let reconciled: ArtifactEffect = item;
      let conflicted = false;
      try {
        reconciled = await reconcileEffectLocked(item, connection, token, requester);
      } catch (error) {
        if (error instanceof ApiFailure && error.code === 'ATTACHMENT_CONFLICT' && !blocksTarget(item)) {
          conflicted = true;
        } else {
          throw error;
        }
      }
      if (
        targetNamespace === 'workers'
        && item.namespace === 'workers'
        && targetScopeId !== undefined
        && item.scopeId === targetScopeId
        && (conflicted || reconciled.state === 'in_flight' || reconciled.state === 'uncertain')
      ) {
        effects.abandon(item.id);
      }
    }

    if (targetNamespace === 'workers') return;

    const remaining = effects
      .listUnsettled(connection.id)
      .filter((item) => item.id !== excludeEffectId && blocksTarget(item));
    if (remaining.length > 0) {
      throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY', undefined, undefined, remaining[0]!.id);
    }
  }

  type NormalizedCommitFile = {
    repositoryPath: string;
    displayName: string;
    mimeType: string;
    bytes: Buffer;
    expectedBlobSha: string;
  };

  async function commitFiles(
    requester: Requester,
    connectionId: string,
    params: {
      scopeId: string;
      namespace: ArtifactNamespace;
      requestId: string;
      primaryPath: string;
      files: readonly CommitArtifactFile[];
      commitMessage: string;
      expectedBaseSha?: string | null;
      throwStaleHeadError: boolean;
    },
  ): Promise<{
    effect: ArtifactEffect;
    branch: ArtifactBranchRecord;
    connection: RepositoryAccess;
    commitSha: string;
    fileShas: Record<string, string>;
  }> {
    if (params.files.length < 1) {
      throw new ApiFailure('INVALID_REQUEST');
    }
    let primaryPath: string;
    try {
      primaryPath = assertArtifactPath(params.namespace, params.primaryPath);
    } catch {
      throw new ApiFailure('INVALID_REQUEST');
    }

    const seenPaths = new Set<string>();
    const normalizedFiles: NormalizedCommitFile[] = [];
    let maxFileBytes = 0;
    for (const file of params.files) {
      if (file.bytes.length < 1 || file.bytes.length > ATTACHMENT_MAX_BYTES) {
        throw new ApiFailure('ATTACHMENT_TOO_LARGE');
      }
      let normalizedPath: string;
      try {
        normalizedPath = assertArtifactPath(params.namespace, file.repositoryPath);
      } catch {
        throw new ApiFailure('INVALID_REQUEST');
      }
      if (seenPaths.has(normalizedPath)) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      seenPaths.add(normalizedPath);
      maxFileBytes = Math.max(maxFileBytes, file.bytes.length);
      normalizedFiles.push({
        repositoryPath: normalizedPath,
        displayName: file.displayName,
        mimeType: file.mimeType,
        bytes: file.bytes,
        expectedBlobSha: gitBlob(file.bytes),
      });
    }

    const primaryFile = normalizedFiles.find((file) => file.repositoryPath === primaryPath);
    if (!primaryFile) {
      throw new ApiFailure('INVALID_REQUEST');
    }

    const contentDigest = digest(primaryFile.bytes);
    const fileShas: Record<string, string> = {};
    for (const file of normalizedFiles) {
      fileShas[file.repositoryPath] = file.expectedBlobSha;
    }

    let fastForwardedHeadSha: string | null = null;
    let committedHeadSha: string | null = null;

    try {
      return await withArtifactCasSpan('commit_artifacts', connectionId, (casSpan) =>
        withGitHubAccess(requester, connectionId, async ({ connection, token, subject }) => {
        const existingSelf = effects.findByKey(
          requester.id,
          connectionId,
          params.scopeId,
          'put_artifact',
          params.requestId,
        );
        await reconcilePriorUnsettled(
          requester,
          connection,
          token,
          existingSelf?.id,
          params.namespace,
          params.scopeId,
        );

        let branch = branches.getForUser(connectionId, requester.id);
        if (!branch || branch.state === 'pending') {
          await ensureBranchLocked(requester, { kind: 'github', connection, token, subject });
          branch = branches.getForUser(connectionId, requester.id);
        } else if (branch.state === 'needs_recovery' && branch.lastFactoryCommitSha === null) {
          await inspectBranchWithDeltaLocked(requester, { kind: 'github', connection, token, subject });
          branch = branches.getForUser(connectionId, requester.id);
        }

        if (!branch || branch.state === 'needs_recovery') {
          throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY');
        }
        if (branch.state === 'drifted') {
          throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
        }
        if (branch.state === 'unavailable') {
          throw new ApiFailure('CAPABILITY_UNAVAILABLE');
        }
        if (branch.state !== 'ready' || !branch.branchName || !branch.ownerAlias || !branch.lastFactoryCommitSha) {
          throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY');
        }

        const replayExistingSelf = existingSelf !== undefined
          && (existingSelf.state === 'confirmed'
            || existingSelf.state === 'uncertain'
            || existingSelf.state === 'in_flight');

        if (
          !replayExistingSelf
          && params.throwStaleHeadError
          && params.expectedBaseSha !== undefined
          && params.expectedBaseSha !== null
          && branch.lastFactoryCommitSha !== params.expectedBaseSha
        ) {
          throw new ArtifactStaleHeadError(connectionId, params.expectedBaseSha, branch.lastFactoryCommitSha);
        }

        const branchName = branch.branchName;
        const ownerAlias = branch.ownerAlias;
        const baseCommitSha = branch.lastFactoryCommitSha;

        let effect: ArtifactEffect;
        try {
          effect = effects.reserve({
            userId: requester.id,
            connectionId,
            scopeId: params.scopeId,
            namespace: params.namespace,
            operation: 'put_artifact',
            requestId: params.requestId,
            branchName,
            repositoryPath: primaryFile.repositoryPath,
            displayName: primaryFile.displayName,
            mimeType: primaryFile.mimeType,
            sizeBytes: primaryFile.bytes.length,
            contentDigest,
            host: connection.target.host,
          });
        } catch (error) {
          if (error instanceof ArtifactRequestIdReuseError) {
            throw new ApiFailure('REQUEST_ID_REUSED', undefined, undefined, error.effectId);
          }
          if (error instanceof AttachmentBatchEndedError) {
            throw new ApiFailure('INVALID_REQUEST');
          }
          if (error instanceof AttachmentValidationError) {
            throw new ApiFailure(error.code);
          }
          throw error;
        }

        if (effect.state === 'confirmed') {
          return { effect, branch, connection, commitSha: effect.commitSha!, fileShas };
        }
        if (effect.state === 'abandoned') throw effectFailure('ATTACHMENT_ABANDONED', effect.id);
        if (params.namespace === 'workers') {
          if (effect.state === 'failed' || effect.state === 'uncertain' || effect.state === 'in_flight') {
            effect = await reconcileEffectLocked(effect, connection, token, requester, { releaseOnAbsence: true });
            if (effect.state === 'confirmed') {
              return {
                effect,
                branch: branches.getForUser(connectionId, requester.id) ?? branch,
                connection,
                commitSha: effect.commitSha!,
                fileShas,
              };
            }
            if (effect.state !== 'reserved') {
              throw effectFailure(effect.state === 'failed' ? 'ATTACHMENT_CONFLICT' : 'ATTACHMENT_UNCERTAIN', effect.id);
            }
          }
        } else {
          if (effect.state === 'uncertain' || effect.state === 'in_flight') {
            effect = await reconcileEffectLocked(effect, connection, token, requester);
            if (effect.state === 'confirmed') {
              return {
                effect,
                branch: branches.getForUser(connectionId, requester.id) ?? branch,
                connection,
                commitSha: effect.commitSha!,
                fileShas,
              };
            }
            throw effectFailure(effect.state === 'failed' ? 'ATTACHMENT_CONFLICT' : 'ATTACHMENT_UNCERTAIN', effect.id);
          }
          if (effect.state === 'failed') throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
        }

        const api = client(
          connection,
          token,
          requester,
          connectionId,
          responseLimit(Math.max(maxFileBytes, INSPECT_MAX_BYTES)),
          undefined,
          subject,
        );
        invalidateVerifiedRepo(connection);
        let existingWorkerBlobSha: string | null = null;
        try {
          const repo = await api.verifyRepository();
          if (repo.pushAllowed === false) {
            branches.markUnavailable(connectionId, 'MISSING_WRITE_PERMISSION');
            throw new ApiFailure('CAPABILITY_UNAVAILABLE', undefined, undefined, effect.id);
          }
          if (params.namespace === 'attachments') {
            for (const file of normalizedFiles) {
              const existing = await api.pathBlob(file.repositoryPath, baseCommitSha);
              if (existing) throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
            }
          } else if (params.namespace === 'workers') {
            const existing = await api.pathBlob(primaryFile.repositoryPath, baseCommitSha);
            if (existing) {
              if (existing.kind === 'file' && existing.sha === primaryFile.expectedBlobSha) {
                existingWorkerBlobSha = existing.sha;
              } else {
                effects.begin(effect.id, branchName);
                effects.fail(effect.id, {
                  kind: 'provider_unavailable',
                  providerRef: branchName,
                  path: effect.repositoryPath,
                  blobSha: existing.kind === 'file' ? existing.sha : null,
                  commitSha: baseCommitSha,
                  observedAt: now(),
                });
                throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
              }
            }
          }
        } catch (error) {
          if (error instanceof ApiFailure) throw error;
          throw providerFailure(error, effect.id);
        }

        effect = effects.begin(effect.id, branchName)!;
        if (existingWorkerBlobSha !== null) {
          const confirmed = effects.confirm(effect.id, {
            kind: 'path_confirmed',
            providerRef: branchName,
            path: effect.repositoryPath,
            blobSha: existingWorkerBlobSha,
            commitSha: baseCommitSha,
            observedAt: now(),
          })!;
          return { effect: confirmed, branch, connection, commitSha: baseCommitSha, fileShas };
        }

        let verifying = false;
        let writeDispatched = false;
        let effectSettled = false;
        let currentBaseSha = baseCommitSha;
        try {
          for (let attempt = 1; ; attempt += 1) {
            casSpan.setAttribute('attempts', attempt);
            verifying = false;
            writeDispatched = true;
            let commitSha: string;
            try {
              const created = await api.createCommitOnBranch({
                branch: branchName,
                expectedHeadOid: currentBaseSha,
                message: params.commitMessage,
                additions: normalizedFiles.map((file) => ({
                  path: file.repositoryPath,
                  contentsBase64: file.bytes.toString('base64'),
                })),
              });
              commitSha = created.commitSha;
            } catch (casError) {
              if (casError instanceof ProviderFailure && casError.status === 422) {
                writeDispatched = false;
                if (casError.rulesetBlocked) {
                  effects.fail(effect.id, evidence(effect.repositoryPath, branchName, 'path_absent'));
                  effectSettled = true;
                  branches.markUnavailable(connectionId, 'RULESET_BLOCKED');
                  throw new ApiFailure('CAPABILITY_UNAVAILABLE', undefined, undefined, effect.id);
                }
                const remote = await api.ref(branchName);
                if (remote === null) {
                  effects.fail(effect.id, evidence(effect.repositoryPath, branchName, 'path_absent'));
                  effectSettled = true;
                  branches.markDrifted(connectionId, {
                    reasonCode: 'BRANCH_DELETED',
                    observedHeadSha: null,
                    etag: null,
                  });
                  throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED', undefined, undefined, effect.id);
                }
                if (remote !== 'not_modified' && remote.sha !== currentBaseSha) {
                  const etag = normalizeEtag(remote.etag);
                  const ff = await tryFastForward(api, {
                    connection,
                    ownerAlias,
                    baseSha: currentBaseSha,
                    headSha: remote.sha,
                    subject,
                    etag,
                  });
                  if (ff.kind !== 'fast_forwarded') {
                    effects.fail(effect.id, evidence(effect.repositoryPath, branchName, 'path_absent'));
                    effectSettled = true;
                    branches.markDrifted(connectionId, {
                      reasonCode: ff.reasonCode,
                      observedHeadSha: remote.sha,
                      etag,
                    });
                    throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED', undefined, undefined, effect.id);
                  }
                  branches.advanceHead(connectionId, {
                    commitSha: remote.sha,
                    etag: ff.etag,
                    manifestVersion: ff.manifestVersion,
                  });
                  fastForwardedHeadSha = remote.sha;
                  if (params.throwStaleHeadError) {
                    effects.fail(effect.id, evidence(effect.repositoryPath, branchName, 'path_absent'));
                    effects.releaseForRetry(effect.id, evidence(effect.repositoryPath, branchName, 'path_absent'));
                    effectSettled = true;
                    throw new ArtifactStaleHeadError(connectionId, currentBaseSha, remote.sha, effect.id);
                  }
                  currentBaseSha = remote.sha;
                  if (params.namespace === 'attachments') {
                    for (const file of normalizedFiles) {
                      const existing = await api.pathBlob(file.repositoryPath, currentBaseSha);
                      if (existing) {
                        effects.fail(effect.id, evidence(null, branchName, 'provider_unavailable'));
                        effectSettled = true;
                        throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
                      }
                    }
                  } else if (params.namespace === 'workers') {
                    const existing = await api.pathBlob(primaryFile.repositoryPath, currentBaseSha);
                    if (existing) {
                      if (existing.kind === 'file' && existing.sha === primaryFile.expectedBlobSha) {
                        const confirmed = effects.confirm(effect.id, {
                          kind: 'path_confirmed',
                          providerRef: branchName,
                          path: effect.repositoryPath,
                          blobSha: existing.sha,
                          commitSha: currentBaseSha,
                          observedAt: now(),
                        })!;
                        const currentBranch = branches.getForUser(connectionId, requester.id) ?? branch;
                        committedHeadSha = currentBaseSha;
                        return {
                          effect: confirmed,
                          branch: currentBranch,
                          connection,
                          commitSha: currentBaseSha,
                          fileShas,
                        };
                      }
                      effects.fail(effect.id, evidence(null, branchName, 'provider_unavailable'));
                      effectSettled = true;
                      throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
                    }
                  }
                  if (attempt < MAX_CAS_ATTEMPTS) continue;
                  effects.fail(effect.id, evidence(effect.repositoryPath, branchName, 'path_absent'));
                  effectSettled = true;
                  throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
                }
                effects.fail(effect.id, evidence(effect.repositoryPath, branchName, 'path_absent'));
                effectSettled = true;
                branches.markDrifted(connectionId, {
                  reasonCode: 'EXTERNAL_COMMITS_DETECTED',
                  observedHeadSha: remote !== 'not_modified' ? remote.sha : branch.observedHeadSha,
                  etag: remote !== 'not_modified' ? normalizeEtag(remote.etag) : null,
                });
                throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED', undefined, undefined, effect.id);
              }
              throw casError;
            }
            verifying = true;

            effect = effects.recordCandidate(effect.id, primaryFile.expectedBlobSha, commitSha)!;

            const refCheck = await api.ref(branchName);
            const found = await observeEffect(effect, api, commitSha, { candidateCommit: true });
            if (!found || found.blobSha !== primaryFile.expectedBlobSha) {
              throw new Error('Artifact write could not be verified');
            }
            for (const file of normalizedFiles) {
              if (file.repositoryPath === primaryFile.repositoryPath) continue;
              const entry = await api.pathBlob(file.repositoryPath, commitSha);
              if (!entry || entry.kind !== 'file' || entry.sha !== file.expectedBlobSha) {
                throw new Error('Artifact multi-file write could not be verified');
              }
            }

            const confirmed = effects.confirm(effect.id, found)!;
            const updatedBranch = branches.advanceFactoryHead(connectionId, {
              commitSha,
              etag: refCheck && refCheck !== 'not_modified' && refCheck.sha === commitSha
                ? normalizeEtag(refCheck.etag)
                : null,
            })!;
            committedHeadSha = commitSha;

            return { effect: confirmed, branch: updatedBranch, connection, commitSha, fileShas };
          }
        } catch (error) {
          if (effectSettled) throw error;
          if (isEffectFailure(error)) {
            effects.uncertain(effect.id, evidence(null, branchName, 'provider_unavailable'));
            throw error;
          }
          if (verifying) {
            effects.uncertain(effect.id, evidence(null, branchName, 'provider_unavailable'));
            if (error instanceof ApiFailure || error instanceof ProviderFailure) throw providerFailure(error, effect.id);
            throw effectFailure('ATTACHMENT_UNCERTAIN', effect.id);
          }
          if (error instanceof BeforeDispatchFailure) {
            effects.fail(effect.id, evidence(effect.repositoryPath, branchName, 'path_absent'));
            throw providerFailure(error, effect.id);
          }
          if (error instanceof ProviderFailure && error.status === 403) {
            const classified = await classifyWriteForbidden(api, error);
            effects.fail(effect.id, evidence(effect.repositoryPath, branchName, 'path_absent'));
            if (classified.kind === 'read_failed') throw providerFailure(classified.error, effect.id);
            branches.markUnavailable(connectionId, classified.reason);
            throw new ApiFailure('CAPABILITY_UNAVAILABLE', undefined, undefined, effect.id);
          }
          if (error instanceof ProviderFailure && error.status === 404) {
            effects.fail(effect.id, evidence(effect.repositoryPath, branchName, 'path_absent'));
            branches.markDrifted(connectionId, { reasonCode: 'BRANCH_DELETED', observedHeadSha: null, etag: null });
            throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED', undefined, undefined, effect.id);
          }
          if (
            (error instanceof ProviderFailure && [400, 401, 409].includes(error.status)) ||
            (error instanceof ApiFailure && error.code === 'RATE_LIMITED')
          ) {
            effects.fail(effect.id, evidence(effect.repositoryPath, branchName, 'path_absent'));
            if (error instanceof ProviderFailure && error.status === 409 && error.emptyRepository) {
              branches.markUnavailable(connectionId, 'EMPTY_REPOSITORY');
              throw new ApiFailure('CAPABILITY_UNAVAILABLE', undefined, undefined, effect.id);
            }
            throw providerFailure(error, effect.id);
          }
          if (!writeDispatched) {
            effects.fail(effect.id, evidence(effect.repositoryPath, branchName, 'path_absent'));
            throw providerFailure(error, effect.id);
          }
          effects.uncertain(effect.id, evidence(null, branchName, 'provider_unavailable'));
          throw effectFailure('ATTACHMENT_UNCERTAIN', effect.id);
        }
      }));
    } finally {
      if (fastForwardedHeadSha !== null) {
        onFastForwardCommitted?.(requester, connectionId, committedHeadSha ?? fastForwardedHeadSha);
      }
    }
  }

  return {
    getBranchStatus(requester, connectionId) {
      const record = branches.getForUser(connectionId, requester.id);
      return record ? toStatus(record) : null;
    },

    async ensureBranch(requester, connectionId, options) {
      return withLockedAccess(requester, connectionId, (resolved) =>
        ensureBranchLocked(requester, resolved, options));
    },

    async inspectBranch(requester, connectionId) {
      return (await withLockedAccess(requester, connectionId, (resolved) =>
        inspectBranchWithDeltaLocked(requester, resolved))).status;
    },

    async inspectBranchWithDelta(requester, connectionId) {
      return withLockedAccess(requester, connectionId, (resolved) =>
        inspectBranchWithDeltaLocked(requester, resolved));
    },

    async syncBranch(requester, connectionId) {
      return (await withLockedAccess(requester, connectionId, (resolved) =>
        inspectBranchWithDeltaLocked(requester, resolved))).status;
    },

    async getDriftDiff(requester, connectionId, options) {
      const offset = options?.offset ?? 0;
      const limit = options?.limit ?? MAX_DRIFT_DIFF_FILES;
      if (
        !Number.isSafeInteger(offset) || offset < 0
        || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_DRIFT_DIFF_FILES
      ) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      return withGitHubAccess(requester, connectionId, async ({ connection, token, subject }) => {
        const record = branches.getForUser(connectionId, requester.id);
        if (!record || record.ownerAlias === null || record.branchName === null) {
          throw new ApiFailure('NOT_FOUND');
        }
        const baseSha = record.lastFactoryCommitSha;
        const headSha = record.observedHeadSha;
        if (headSha === null) {
          return {
            baseSha,
            headSha: null,
            files: [],
            valid: false,
            totalFiles: 0,
            offset,
            limit,
            hasMore: false,
            truncated: false,
            omittedCount: 0,
          };
        }
        if (baseSha !== null && baseSha === headSha) {
          return {
            baseSha,
            headSha,
            files: [],
            valid: true,
            totalFiles: 0,
            offset,
            limit,
            hasMore: false,
            truncated: false,
            omittedCount: 0,
          };
        }

        const api = client(
          connection,
          token,
          requester,
          connectionId,
          responseLimit(INSPECT_MAX_BYTES),
          undefined,
          subject,
        );
        try {
          await api.verifyRepository();
          const headJobs = await inspectAllJobsAt(api, headSha);
          const diffFiles: ArtifactBranchDriftFileDto[] = [];

          const readOptionalBlob = async (filePath: string, commitRef: string): Promise<Buffer | null> => {
            let entry: { kind: 'file'; sha: string } | { kind: 'other' } | null;
            try {
              entry = await api.pathBlob(filePath, commitRef);
            } catch (error) {
              if (error instanceof ResponseTooLargeError) return null;
              throw error;
            }
            if (!entry || entry.kind !== 'file') return null;
            try {
              return await readBlobByShaWithApi(api, entry.sha, JOB_RUN_YAML_MAX_BYTES);
            } catch (error) {
              if (error instanceof ProviderFailure && error.status === 404) return null;
              throw error;
            }
          };

          const buildDriftFileDto = (
            filePath: string,
            status: ArtifactBranchDriftFileDto['status'],
            beforeBytes: Buffer | null,
            afterBytes: Buffer | null,
            valid: boolean,
            validationError: string | null,
          ): ArtifactBranchDriftFileDto => {
            const beforeText = status === 'added' ? '' : (beforeBytes ? decodeUtf8OrNull(beforeBytes) : null);
            const afterText = status === 'removed' ? '' : (afterBytes ? decodeUtf8OrNull(afterBytes) : null);
            const patch = beforeText !== null && afterText !== null
              ? formatLineDiff(beforeText, afterText, { maxLines: 2000, maxChars: 65_536 })
              : null;
            return {
              path: filePath.slice(0, 512),
              status,
              patch,
              valid,
              validationError,
            };
          };

          const cmp = baseSha === null ? null : await api.compare(baseSha, headSha);
          const compareTruncated = cmp !== null && cmp.files.length >= MAX_FAST_FORWARD_FILES;
          let totalFiles = 0;
          let overallValid = headJobs.valid;

          if (!cmp || compareTruncated) {
            totalFiles = headJobs.entries.length;
            const pageEntries = headJobs.entries.slice(offset, offset + limit);
            for (const entry of pageEntries) {
              const info = headJobs.byPath.get(entry.path)!;
              diffFiles.push(buildDriftFileDto(
                entry.path,
                'added',
                null,
                info.bytes,
                info.valid,
                info.validationError,
              ));
            }
          } else {
            const allJobChanges = cmp.files
              .map((raw) => object(raw))
              .filter((file) => {
                const name = typeof file['filename'] === 'string' ? file['filename'] : '';
                const prev = typeof file['previous_filename'] === 'string' ? file['previous_filename'] : '';
                return name.startsWith('jobs/') || prev.startsWith('jobs/');
              });

            const hasInvalidNonHeadChange = allJobChanges.some((file) => {
              const rawStatus = typeof file['status'] === 'string' ? file['status'] : 'modified';
              const filename = typeof file['filename'] === 'string' ? file['filename'] : '';
              return rawStatus !== 'removed' && !headJobs.byPath.has(filename);
            });
            if (hasInvalidNonHeadChange) overallValid = false;

            totalFiles = allJobChanges.length;
            const pageChanges = allJobChanges.slice(offset, offset + limit);

            for (const file of pageChanges) {
              const filename = typeof file['filename'] === 'string' ? file['filename'] : '';
              const previousFilename = typeof file['previous_filename'] === 'string' ? file['previous_filename'] : null;
              const rawStatus = typeof file['status'] === 'string' ? file['status'] : 'modified';
              const status: ArtifactBranchDriftFileDto['status'] =
                rawStatus === 'added' || rawStatus === 'modified' || rawStatus === 'removed' || rawStatus === 'renamed'
                  ? rawStatus
                  : 'modified';
              const beforeBytes = status === 'added' ? null : await readOptionalBlob(previousFilename ?? filename, baseSha!);
              if (status === 'removed') {
                diffFiles.push(buildDriftFileDto(filename, status, beforeBytes, null, true, null));
                continue;
              }
              const headInfo = headJobs.byPath.get(filename);
              if (headInfo) {
                diffFiles.push(buildDriftFileDto(
                  filename,
                  status,
                  beforeBytes,
                  headInfo.bytes,
                  headInfo.valid,
                  headInfo.validationError,
                ));
              } else {
                const afterBytes = await readOptionalBlob(filename, headSha);
                let fileValid = false;
                let validationError: string | null = 'File exceeds size cap or failed SHA-1 verification.';
                if (afterBytes) {
                  const check = validateJobArtifactFile(filename, afterBytes);
                  fileValid = check.valid;
                  validationError = check.valid ? null : check.reason.slice(0, 1000);
                }
                if (!fileValid) overallValid = false;
                diffFiles.push(buildDriftFileDto(filename, status, beforeBytes, afterBytes, fileValid, validationError));
              }
            }
          }

          const hasMore = offset + diffFiles.length < totalFiles;
          const omittedCount = Math.max(0, totalFiles - (offset + diffFiles.length));

          return {
            baseSha,
            headSha,
            files: diffFiles,
            valid: overallValid,
            totalFiles,
            offset,
            limit,
            hasMore,
            truncated: compareTruncated || hasMore,
            omittedCount,
          };
        } catch (error) {
          throw providerFailure(error);
        }
      });
    },

    async acknowledgeDrift(requester, connectionId) {
      return withGitHubAccess(requester, connectionId, async ({ connection, token, subject }) => {
        await reconcilePriorUnsettled(requester, connection, token, undefined, 'attachments');
        const record = branches.getForUser(connectionId, requester.id);
        if (!record || record.ownerAlias === null || record.branchName === null) {
          throw new ApiFailure('NOT_FOUND');
        }
        if (record.state === 'ready') return toStatus(record);
        if (record.state === 'unavailable') throw new ApiFailure('CAPABILITY_UNAVAILABLE');
        if (record.state === 'needs_recovery') throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY');
        if (record.state !== 'drifted' || record.reasonCode !== 'EXTERNAL_COMMITS_DETECTED') {
          throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
        }

        const api = client(
          connection,
          token,
          requester,
          connectionId,
          responseLimit(INSPECT_MAX_BYTES),
          undefined,
          subject,
        );
        invalidateVerifiedRepo(connection);
        let remote: { sha: string; etag: string | null } | null;
        try {
          await api.verifyRepository();
          const refResult = await api.ref(record.branchName);
          remote = refResult === 'not_modified' ? null : refResult;
        } catch (error) {
          throw providerFailure(error);
        }

        if (remote === null) {
          branches.markDrifted(connectionId, {
            reasonCode: 'BRANCH_DELETED',
            observedHeadSha: null,
            etag: null,
          });
          throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
        }

        let verified: { blobSha: string; digest: string; manifest: ArtifactManifest } | null;
        let treeSafe = false;
        let jobsCheck: { valid: true } | { valid: false; path: string; reason: string } = { valid: true };
        try {
          verified = await readManifestAt(api, remote.sha, {
            ownerAlias: record.ownerAlias,
            repositoryId: connection.repositoryId,
          });
          if (verified) {
            treeSafe = (await verifySafeTreeAt(api, remote.sha)).safe;
            if (treeSafe) {
              jobsCheck = await validateAllJobsAt(api, remote.sha);
            }
          }
        } catch (error) {
          throw providerFailure(error);
        }

        const etag = normalizeEtag(remote.etag);
        if (!verified || !treeSafe) {
          branches.markDrifted(connectionId, {
            reasonCode: 'FOREIGN_BRANCH_CONTENT',
            observedHeadSha: remote.sha,
            etag,
          });
          throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
        }

        if (record.observedHeadSha !== null && remote.sha !== record.observedHeadSha) {
          branches.markDrifted(connectionId, {
            reasonCode: 'EXTERNAL_COMMITS_DETECTED',
            observedHeadSha: remote.sha,
            etag,
          });
          throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
        }

        if (!jobsCheck.valid) {
          throw new ApiFailure('JOB_INVALID_YAML');
        }

        const ready = syncManifestVersion(
          connectionId,
          branches.markReady(connectionId, {
            rootCommitSha: record.rootCommitSha ?? remote.sha,
            lastFactoryCommitSha: remote.sha,
            observedHeadSha: remote.sha,
            etag,
          })!,
          verified.manifest.schemaVersion,
        );
        return toStatus(ready);
      });
    },

    async putArtifact(requester, connectionId, input) {
      const result = await commitFiles(requester, connectionId, {
        scopeId: input.scopeId,
        namespace: input.namespace,
        requestId: input.requestId,
        primaryPath: input.repositoryPath,
        files: [{
          repositoryPath: input.repositoryPath,
          displayName: input.displayName,
          mimeType: input.mimeType,
          bytes: input.bytes,
        }],
        commitMessage: input.commitMessage,
        throwStaleHeadError: false,
      });
      return { effect: result.effect, branch: result.branch, connection: result.connection };
    },

    async commitArtifacts(requester, connectionId, input) {
      return commitFiles(requester, connectionId, {
        scopeId: input.scopeId,
        namespace: input.namespace,
        requestId: input.requestId,
        primaryPath: input.primaryPath,
        files: input.files,
        commitMessage: input.commitMessage,
        ...(input.expectedBaseSha === undefined ? {} : { expectedBaseSha: input.expectedBaseSha }),
        throwStaleHeadError: true,
      });
    },

    async listNamespaceTree(requester, connectionId, namespace, commitSha) {
      if (!artifactNamespaces.includes(namespace)) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      if (commitSha !== undefined && !sha(commitSha)) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      return withGitHubAccess(requester, connectionId, async ({ connection, token, subject }) => {
        let targetSha = commitSha;
        if (targetSha === undefined) {
          const branch = branches.getForUser(connectionId, requester.id);
          if (!branch || !branch.lastFactoryCommitSha) {
            throw new ApiFailure('NOT_FOUND');
          }
          targetSha = branch.lastFactoryCommitSha;
        }
        const api = client(
          connection,
          token,
          requester,
          connectionId,
          responseLimit(INSPECT_MAX_BYTES),
          undefined,
          subject,
        );
        try {
          await api.verifyRepository();
          const entries = await listNamespaceTreeAt(api, targetSha, namespace);
          return { commitSha: targetSha, entries };
        } catch (error) {
          throw providerFailure(error);
        }
      });
    },

    async putMetadataBatch(requester, connectionId, input) {
      if (typeof input.commitMessage !== 'string' || !input.commitMessage.trim()) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      if (input.expectedHeadSha !== undefined && !sha(input.expectedHeadSha)) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      validateMetadataFiles(input.files);
      const schemas = getBranchMetadataSchemaArtifacts();
      const schemaPaths = new Set(schemas.map((schema) => schema.repositoryPath));
      if (schemaPaths.size !== schemas.length
        || schemas.some((schema) => !branchMetadataSchemaPaths.some((path) => path === schema.repositoryPath))) {
        throw new Error('Invalid metadata schema catalog.');
      }
      for (const schema of schemas) parseBranchMetadataSchemaArtifact(schema.repositoryPath, schema.bytes);

      return withArtifactCasSpan('put_metadata_batch', connectionId, (casSpan) =>
        withGitHubAccess(requester, connectionId, async ({ connection, token, subject }) => {
        await reconcilePriorUnsettled(requester, connection, token);
        let currentBranch: ArtifactBranchRecord = await ensureReadyBranchForWrite(requester, connection, token, subject);
        if (input.expectedHeadSha && currentBranch.lastFactoryCommitSha !== input.expectedHeadSha) {
          throw new ApiFailure('RUN_STATE_CHANGED');
        }

        const api = client(connection, token, requester, connectionId, responseLimit(INSPECT_MAX_BYTES), undefined, subject);
        try {
          const repo = await api.verifyRepository();
          if (repo.pushAllowed === false) {
            branches.markUnavailable(connectionId, 'MISSING_WRITE_PERMISSION');
            throw new ApiFailure('CAPABILITY_UNAVAILABLE');
          }
        } catch (error) {
          if (error instanceof ApiFailure) throw error;
          throw providerFailure(error);
        }

        let activeFiles = [...input.files];

        for (let attempt = 1; ; attempt += 1) {
          casSpan.setAttribute('attempts', attempt);
          const branchName = currentBranch.branchName!;
          const ownerAlias = currentBranch.ownerAlias!;
          const expectedHeadOid = currentBranch.lastFactoryCommitSha!;

          let tree: Awaited<ReturnType<typeof metadataBatchTreeAt>>;
          try {
            tree = await metadataBatchTreeAt(api, expectedHeadOid);
          } catch (error) {
            throw providerFailure(error);
          }
          const entries = new Map(tree.map((entry) => [entry.path, entry]));
          let additions: PutMetadataFile[] = [];
          for (const file of activeFiles) {
            const existing = entries.get(file.repositoryPath);
            if (!existing || existing.type !== 'blob' || existing.sha !== gitBlob(file.bytes)) additions.push(file);
          }
          const deletions: Array<{ path: string }> = [];
          for (const path of branchMetadataSchemaPaths) {
            const existing = entries.get(path);
            if (existing && existing.type !== 'blob') {
              branches.markDrifted(connectionId, {
                reasonCode: 'FOREIGN_BRANCH_CONTENT',
                observedHeadSha: expectedHeadOid,
                etag: currentBranch.etag,
              });
              throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
            }
            const desired = schemas.find((schema) => schema.repositoryPath === path);
            if (desired) {
              const bytes = Buffer.from(desired.bytes);
              if (!existing || existing.sha !== gitBlob(bytes)) additions.push({ repositoryPath: path, bytes });
            } else if (existing) {
              deletions.push({ path });
            }
          }
          if (additions.some((file) => !activeFiles.some((active) => active.repositoryPath === file.repositoryPath))
            || deletions.length > 0) {
            additions = [
              ...activeFiles,
              ...additions.filter((file) => !activeFiles.some((active) => active.repositoryPath === file.repositoryPath)),
            ];
          }
          let upgradedManifestVersion: number | undefined;
          if (input.upgradeManifestIfV1 && currentBranch.manifestVersion === 1) {
            let existingManifest: { blobSha: string; digest: string; manifest: ArtifactManifest } | null;
            try {
              existingManifest = await readManifestAt(api, expectedHeadOid, {
                ownerAlias,
                repositoryId: connection.repositoryId,
              });
            } catch (error) {
              throw providerFailure(error);
            }
            if (!existingManifest) {
              branches.markDrifted(connectionId, {
                reasonCode: 'FOREIGN_BRANCH_CONTENT',
                observedHeadSha: expectedHeadOid,
                etag: currentBranch.etag,
              });
              throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
            }
            if (existingManifest.manifest.schemaVersion === 1) {
              const upgraded = buildArtifactManifest({
                ownerAlias,
                provider: 'github',
                repositoryId: connection.repositoryId,
                createdAt: existingManifest.manifest.createdAt,
              });
              const manifestBytes = Buffer.from(`${JSON.stringify(upgraded, null, 2)}\n`, 'utf8');
              additions = [{ repositoryPath: ARTIFACT_MANIFEST_PATH, bytes: manifestBytes }, ...additions];
            }
            upgradedManifestVersion = ARTIFACT_MANIFEST_SCHEMA_VERSION;
          }

          const totalAdditionBytes = additions.reduce((sum, file) => sum + file.bytes.length, 0);
          if (additions.length + deletions.length > MAX_METADATA_BATCH_FILES || totalAdditionBytes > MAX_METADATA_BATCH_BYTES) {
            throw new ApiFailure('INVALID_REQUEST');
          }

          try {
            if (additions.length === 0 && deletions.length === 0) {
              const remote = await api.ref(branchName);
              if (!remote) {
                branches.markDrifted(connectionId, {
                  reasonCode: 'BRANCH_DELETED',
                  observedHeadSha: null,
                  etag: null,
                });
                throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
              }
              if (remote === 'not_modified' || remote.sha !== expectedHeadOid) throw new ProviderFailure(422);
              return {
                commitSha: expectedHeadOid,
                headEtag: normalizeEtag(remote.etag),
                blobs: activeFiles.map((file) => ({ repositoryPath: file.repositoryPath, blobSha: gitBlob(file.bytes) })),
              };
            }
            const { commitSha } = await api.createCommitOnBranch({
              branch: branchName,
              expectedHeadOid,
              message: input.commitMessage,
              additions: additions.map((file) => ({
                path: file.repositoryPath,
                contentsBase64: file.bytes.toString('base64'),
              })),
              deletions,
            });
            let headEtag: string | null = null;
            try {
              const refCheck = await api.ref(branchName);
              if (refCheck && refCheck !== 'not_modified' && refCheck.sha === commitSha) {
                headEtag = normalizeEtag(refCheck.etag);
              }
            } catch {
              // Keep best-effort null ETag; commit already succeeded on GitHub.
            }
            branches.advanceHead(connectionId, {
              commitSha,
              etag: headEtag,
              ...(upgradedManifestVersion !== undefined ? { manifestVersion: upgradedManifestVersion } : {}),
            });
            return {
              commitSha,
              headEtag,
              blobs: [...activeFiles, ...additions.filter((file) =>
                !activeFiles.some((active) => active.repositoryPath === file.repositoryPath))].map((file) => ({
                repositoryPath: file.repositoryPath,
                blobSha: gitBlob(file.bytes),
              })),
            };
          } catch (error) {
            if (error instanceof BeforeDispatchFailure) {
              throw providerFailure(error);
            }
            if (error instanceof ProviderFailure && error.status === 403) {
              const classified = await classifyWriteForbidden(api, error);
              if (classified.kind === 'read_failed') throw providerFailure(classified.error);
              branches.markUnavailable(connectionId, classified.reason);
              throw new ApiFailure('CAPABILITY_UNAVAILABLE');
            }
            if (error instanceof ProviderFailure && error.status === 404) {
              branches.markDrifted(connectionId, {
                reasonCode: 'BRANCH_DELETED',
                observedHeadSha: null,
                etag: null,
              });
              throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
            }
            if (error instanceof ProviderFailure && error.status === 422) {
              if (error.rulesetBlocked) {
                branches.markUnavailable(connectionId, 'RULESET_BLOCKED');
                throw new ApiFailure('CAPABILITY_UNAVAILABLE');
              }
              let remote: { sha: string; etag: string | null } | 'not_modified' | null;
              try {
                remote = await api.ref(branchName);
              } catch (refError) {
                throw providerFailure(refError);
              }
              if (remote === null) {
                branches.markDrifted(connectionId, {
                  reasonCode: 'BRANCH_DELETED',
                  observedHeadSha: null,
                  etag: null,
                });
                throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
              }
              if (remote !== 'not_modified' && remote.sha !== expectedHeadOid) {
                const etag = normalizeEtag(remote.etag);
                let ff: FastForwardOutcome;
                try {
                  ff = await tryFastForward(api, {
                    connection,
                    ownerAlias,
                    baseSha: expectedHeadOid,
                    headSha: remote.sha,
                    subject,
                    etag,
                  });
                } catch (ffError) {
                  throw providerFailure(ffError);
                }
                if (ff.kind !== 'fast_forwarded') {
                  branches.markDrifted(connectionId, {
                    reasonCode: ff.reasonCode,
                    observedHeadSha: remote.sha,
                    etag,
                  });
                  throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
                }
                const advanced = branches.advanceHead(connectionId, {
                  commitSha: remote.sha,
                  etag: ff.etag,
                  manifestVersion: ff.manifestVersion,
                })!;
                const delta: FastForwardDelta = {
                  previousHeadSha: expectedHeadOid,
                  newHeadSha: remote.sha,
                  etag: ff.etag,
                  changedPaths: ff.changedPaths,
                  manifestVersion: ff.manifestVersion,
                };
                currentBranch = advanced;
                if (input.onFastForward) {
                  const nextFiles = await input.onFastForward(delta);
                  if (!nextFiles || nextFiles.length === 0) {
                    return {
                      commitSha: advanced.lastFactoryCommitSha!,
                      headEtag: advanced.etag,
                      blobs: [],
                    };
                  }
                  validateMetadataFiles(nextFiles);
                  activeFiles = [...nextFiles];
                }
                if (attempt < MAX_CAS_ATTEMPTS) continue;
                throw new ApiFailure('ATTACHMENT_CONFLICT');
              }
              throw providerFailure(error);
            }
            throw providerFailure(error);
          }
        }
      }));
    },

    async listMetadataTree(requester, connectionId, commitSha) {
      if (!sha(commitSha)) throw new ApiFailure('INVALID_REQUEST');
      return withGitHubAccess(requester, connectionId, async ({ connection, token, subject }) => {
        const api = client(connection, token, requester, connectionId, responseLimit(INSPECT_MAX_BYTES), undefined, subject);
        try {
          await api.verifyRepository();
          const recursiveTree = await api.tree(commitSha, true);
          const results: MetadataTreeEntry[] = [];
          if (!recursiveTree.truncated) {
            for (const entry of recursiveTree.entries) {
              if (branchMetadataSchemaPaths.some((path) => path === entry.path) && (entry.type !== 'blob' || !entry.sha)) {
                throw new Error('Invalid metadata schema tree entry.');
              }
              if (entry.type !== 'blob' || !entry.sha) continue;
              if (!classifyMetadataPath(entry.path) && !branchMetadataSchemaPaths.some((path) => path === entry.path)) continue;
              results.push({
                repositoryPath: entry.path,
                blobSha: entry.sha,
                size: entry.size,
              });
            }
          } else {
            const rootTree = await api.tree(commitSha, false);
            if (rootTree.truncated) throw new Error('Truncated metadata root tree.');
            for (const dir of ['work-items', 'runs'] as const) {
              if (rootTree.entries.some((entry) => entry.path === dir && (entry.type !== 'tree' || !entry.sha))) {
                throw new Error('Invalid metadata namespace tree entry.');
              }
              const subtreeEntry = rootTree.entries.find((e) => e.path === dir && e.type === 'tree' && e.sha);
              if (!subtreeEntry?.sha) continue;
              const subTree = await api.tree(subtreeEntry.sha, false);
              if (subTree.truncated) throw new Error('Truncated metadata subtree.');
              for (const entry of subTree.entries) {
                const fullPath = `${dir}/${entry.path}`;
                if (branchMetadataSchemaPaths.some((path) => path === fullPath) && (entry.type !== 'blob' || !entry.sha)) {
                  throw new Error('Invalid metadata schema tree entry.');
                }
                if (entry.type !== 'blob' || !entry.sha) continue;
                if (!classifyMetadataPath(fullPath) && !branchMetadataSchemaPaths.some((path) => path === fullPath)) continue;
                results.push({
                  repositoryPath: fullPath,
                  blobSha: entry.sha,
                  size: entry.size,
                });
              }
            }
          }
          results.sort((a, b) => a.repositoryPath.localeCompare(b.repositoryPath));
          return results;
        } catch (error) {
          throw providerFailure(error);
        }
      });
    },

    async readBlobBySha(requester, connectionId, blobSha, maxBytes) {
      if (!sha(blobSha) || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > ATTACHMENT_MAX_BYTES) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      return withGitHubAccess(requester, connectionId, async ({ connection, token, subject }) => {
        const limit = responseLimit(maxBytes);
        const api = client(connection, token, requester, connectionId, limit, limit, subject);
        try {
          await api.verifyRepository();
          let data: Record<string, unknown>;
          try {
            data = object(await api.request(`/git/blobs/${blobSha}`));
          } catch (error) {
            if (error instanceof ResponseTooLargeError) return null;
            if (error instanceof ProviderFailure && error.status === 404) return null;
            throw error;
          }
          if (typeof data['size'] === 'number' && data['size'] > maxBytes) return null;
          return decodeVerifiedBlob(data, blobSha, maxBytes);
        } catch (error) {
          throw providerFailure(error);
        }
      });
    },

    async checkRefHead(requester, connectionId) {
      return withLockedAccess(requester, connectionId, async (resolved) => {
        if (resolved.kind !== 'github') return { status: 'unavailable' };
        const record = branches.getForUser(connectionId, requester.id);
        if (!record || record.state !== 'ready' || !record.branchName || !record.lastFactoryCommitSha) {
          return { status: 'unavailable' };
        }
        const api = client(
          resolved.connection,
          resolved.token,
          requester,
          connectionId,
          responseLimit(MANIFEST_MAX_BYTES),
          undefined,
          resolved.subject,
        );
        try {
          const refCheck = await api.ref(record.branchName, record.etag);
          if (refCheck === 'not_modified') {
            branches.recordVerification(connectionId, {
              observedHeadSha: record.observedHeadSha ?? record.lastFactoryCommitSha,
              etag: record.etag,
            });
            return { status: 'not_modified' };
          }
          if (refCheck === null) return { status: 'missing' };
          const normEtag = normalizeEtag(refCheck.etag);
          if (refCheck.sha === record.lastFactoryCommitSha) {
            branches.recordVerification(connectionId, {
              observedHeadSha: refCheck.sha,
              etag: normEtag,
            });
            return { status: 'not_modified' };
          }
          return { status: 'moved', headSha: refCheck.sha, etag: normEtag };
        } catch {
          return { status: 'unavailable' };
        }
      });
    },

    async inspectFileCommitProvenance(requester, connectionId, repositoryPath, ownerGithubId, atCommitSha) {
      if (!ownerGithubId || typeof ownerGithubId !== 'string') {
        throw new ApiFailure('INVALID_REQUEST');
      }
      if (atCommitSha !== undefined && !sha(atCommitSha)) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      const isMetadata = classifyMetadataPath(repositoryPath) !== null;
      const isAttachment = SAFE_ATTACHMENT_PATH.test(repositoryPath);
      if (!isMetadata && !isAttachment) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      return withGitHubAccess(requester, connectionId, async ({ connection, token, subject }) => {
        const record = branches.getForUser(connectionId, requester.id);
        if (!record?.branchName) {
          return { verified: false, reason: 'not_found', commitSha: null, authorLogin: null };
        }
        const api = client(connection, token, requester, connectionId, responseLimit(MANIFEST_MAX_BYTES), undefined, subject);
        let commits: unknown[] | null;
        try {
          await api.verifyRepository();
          commits = await api.listFileCommits(atCommitSha ?? record.branchName, repositoryPath);
        } catch {
          return { verified: false, reason: 'provider_error', commitSha: null, authorLogin: null };
        }
        if (!commits || commits.length === 0) {
          return { verified: false, reason: 'not_found', commitSha: null, authorLogin: null };
        }
        const latest = object(commits[0]);
        const commitSha = sha(latest['sha']) ? latest['sha'] : null;
        const author = object(latest['author']);
        const authorId = author['id'] !== undefined && author['id'] !== null ? String(author['id']) : null;
        const authorLogin = typeof author['login'] === 'string' && author['login'].length > 0
          ? author['login']
          : null;
        const committer = object(latest['committer']);
        const committerId = committer['id'] !== undefined && committer['id'] !== null ? String(committer['id']) : null;
        const committerLogin = typeof committer['login'] === 'string' && committer['login'].length > 0
          ? committer['login']
          : null;
        const verification = object(object(latest['commit'])['verification']);
        if (verification['verified'] !== true) {
          return { verified: false, reason: 'unsigned_commit', commitSha, authorLogin };
        }
        const committerMatches = committerId === ownerGithubId || committerLogin === 'web-flow';
        if (authorId !== ownerGithubId || !committerMatches) {
          return { verified: false, reason: 'different_author', commitSha, authorLogin };
        }
        return { verified: true, reason: 'verified_owner', commitSha, authorLogin };
      });
    },

    async readArtifactBlob(requester, connectionId, effect) {
      return withGitHubAccess(requester, connectionId, async ({ connection, token }) => {
        let validPath = false;
        try {
          validPath = effect.namespace === 'manifest'
            ? effect.repositoryPath === ARTIFACT_MANIFEST_PATH
            : assertArtifactPath(effect.namespace, effect.repositoryPath) === effect.repositoryPath;
        } catch {
          validPath = false;
        }
        if (
          effect.userId !== requester.id ||
          effect.connectionId !== connectionId ||
          effect.host !== connection.target.host ||
          effect.state !== 'confirmed' ||
          !validPath ||
          !sha(effect.commitSha) ||
          !sha(effect.blobSha) ||
          !Number.isSafeInteger(effect.sizeBytes) ||
          effect.sizeBytes < 1 ||
          effect.sizeBytes > ATTACHMENT_MAX_BYTES ||
          !/^[a-f0-9]{64}$/.test(effect.contentDigest)
        ) {
          throw new ApiFailure('NOT_FOUND');
        }

        const limit = responseLimit(effect.sizeBytes);
        const api = client(connection, token, requester, connectionId, limit, limit);
        try {
          await api.verifyRepository();
          const entry = await api.pathBlob(effect.repositoryPath, effect.commitSha);
          if (!entry || entry.kind !== 'file' || entry.sha !== effect.blobSha) {
            throw new ApiFailure('PROVIDER_ERROR');
          }
          const data = object(await api.request(`/git/blobs/${effect.blobSha}`));
          const bytes = decodeVerifiedBlob(data, effect.blobSha, effect.sizeBytes, effect.sizeBytes);
          if (!bytes || bytes.length !== effect.sizeBytes || digest(bytes) !== effect.contentDigest) {
            throw new ApiFailure('PROVIDER_ERROR');
          }
          return bytes;
        } catch (error) {
          throw providerFailure(error, effect.id);
        }
      });
    },

    async recheckEffect(requester, connectionId, effectId) {
      return withGitHubAccess(requester, connectionId, async ({ connection, token }) => {
        const current = owned(effectId, requester, connectionId, connection);
        const effect = await reconcileEffectLocked(current, connection, token, requester);
        if (effect.state === 'confirmed') return { effect, connection };
        if (effect.state === 'abandoned') throw effectFailure('ATTACHMENT_ABANDONED', effect.id);
        if (effect.state === 'reserved') throw effectFailure('ATTACHMENT_RETRYABLE', effect.id);
        if (effect.state === 'failed') throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
        throw effectFailure('ATTACHMENT_UNCERTAIN', effect.id);
      });
    },

    async abandonEffect(requester, connectionId, effectId) {
      return withGitHubAccess(requester, connectionId, async ({ connection }) => {
        const effect = owned(effectId, requester, connectionId, connection);
        const wasUnsettled = effect.state === 'in_flight' || effect.state === 'uncertain';
        effects.abandon(effect.id);
        if (wasUnsettled) {
          branches.markNeedsRecovery(connectionId, 'PROVISIONING_UNCERTAIN');
        }
      });
    },

    async abandonAttachmentBatch(requester, connectionId, batchId) {
      return withLockedAccess(requester, connectionId, async () => {
        const unsettledInBatch = effects.listUnsettled(connectionId, 'put_artifact')
          .filter((item) => item.userId === requester.id && item.scopeId === batchId && item.namespace === 'attachments');
        effects.abandonAttachmentBatch(requester.id, connectionId, batchId);
        for (const item of unsettledInBatch) {
          effects.abandon(item.id);
        }
        if (unsettledInBatch.length > 0) {
          branches.markNeedsRecovery(connectionId, 'PROVISIONING_UNCERTAIN');
        }
      });
    },
  };
}
