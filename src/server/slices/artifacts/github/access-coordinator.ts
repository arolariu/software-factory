import { trace, type Span } from '@opentelemetry/api';
import type { Requester } from '../../../../shared/core/types.js';
import type { ArtifactBranchStatus } from '../../../../shared/slices/artifacts/schemas.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { DOMAIN_TELEMETRY_SCOPE } from '../../../core/telemetry/domain.js';
import { recordSafeFailure } from '../../../core/telemetry/errors.js';
import { logEvent } from '../../../core/telemetry/logger.js';
import { isGitHubName } from '../../identity/module.js';
import type { ArtifactBranchRecord, ArtifactRepositoryAccess } from '../types.js';
import {
  GITHUB_ARTIFACT_HOST_PATTERN,
  MAX_VERIFIED_REPO_CACHE_ENTRIES,
  REPO_VERIFY_CACHE_TTL_MS,
} from './constants.js';
import { createGitDataClient } from './git-data-client.js';
import {
  ArtifactStaleHeadError,
  type ArtifactGitHubOptions,
  type GitDataApiClient,
  type ResolvedAccess,
  type ResolvedGitHubAccess,
  type VerifiedRepoInfo,
} from './types.js';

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

/** Wraps an artifact-branch CAS write inside an OpenTelemetry `artifact_branch.cas` span. */
export async function withArtifactCasSpan<T>(
  operation: string,
  connectionId: string,
  work: (span: Span) => Promise<T>,
): Promise<T> {
  return trace.getTracer(DOMAIN_TELEMETRY_SCOPE).startActiveSpan(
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

/** Converts a persisted `ArtifactBranchRecord` into its wire `ArtifactBranchStatus` representation. */
export function toBranchStatus(record: ArtifactBranchRecord): ArtifactBranchStatus {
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

/** Access coordinator managing per-repository mutexes, verified-repo caching, and guarded Git Data clients. */
export interface GitHubAccessCoordinator {
  resolveAccess(requester: Requester, connectionId: string): Promise<ResolvedAccess>;
  withLockedAccess<T>(
    requester: Requester,
    connectionId: string,
    operation: (resolved: ResolvedAccess) => Promise<T>,
  ): Promise<T>;
  withGitHubAccess<T>(
    requester: Requester,
    connectionId: string,
    operation: (resolved: ResolvedGitHubAccess) => Promise<T>,
  ): Promise<T>;
  getCachedVerifiedRepo(connection: ArtifactRepositoryAccess): VerifiedRepoInfo | null;
  cacheVerifiedRepo(connection: ArtifactRepositoryAccess, repo: VerifiedRepoInfo): void;
  invalidateVerifiedRepo(connection: ArtifactRepositoryAccess): void;
  client(
    connection: ArtifactRepositoryAccess,
    token: string,
    requester: Requester,
    connectionId: string,
    maxContentBytes: number,
    maxResponseBytes?: number,
    subject?: string,
  ): GitDataApiClient;
}

/** Creates the access coordinator and Git Data REST/GraphQL client factory for `ArtifactGitHubService`. */
export function createGitHubAccessCoordinator(options: {
  resolve: ArtifactGitHubOptions['resolve'];
  fetcher: typeof fetch;
  now: () => number;
}): GitHubAccessCoordinator {
  const { resolve, fetcher, now } = options;

  interface VerifiedRepoCacheEntry extends VerifiedRepoInfo {
    expiresAt: number;
  }

  const verifiedRepoCache = new Map<string, VerifiedRepoCacheEntry>();
  const verifiedRepoKey = (connection: ArtifactRepositoryAccess) =>
    `${connection.id}:${connection.generation}:${connection.target.host}:${connection.repositoryId}`;

  function getCachedVerifiedRepo(connection: ArtifactRepositoryAccess): VerifiedRepoInfo | null {
    const key = verifiedRepoKey(connection);
    const entry = verifiedRepoCache.get(key);
    if (!entry) return null;
    if (now() >= entry.expiresAt) {
      verifiedRepoCache.delete(key);
      return null;
    }
    return entry;
  }

  function cacheVerifiedRepo(connection: ArtifactRepositoryAccess, repo: VerifiedRepoInfo): void {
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

  function invalidateVerifiedRepo(connection: ArtifactRepositoryAccess): void {
    verifiedRepoCache.delete(verifiedRepoKey(connection));
  }

  async function resolveAccess(requester: Requester, connectionId: string): Promise<ResolvedAccess> {
    const { connection: c, token, subject } = await resolve(requester, connectionId);
    if (c.id !== connectionId) throw new ApiFailure('NOT_FOUND');
    if (c.provider !== 'github') return { kind: 'unsupported', connection: c };
    const { host, scope, name, project } = c.target;
    if (
      project !== null ||
      !GITHUB_ARTIFACT_HOST_PATTERN.test(host) ||
      !isGitHubName(scope) || !isGitHubName(name) ||
      scope === '.' || scope === '..' || name === '.' || name === '..' ||
      !/^[1-9][0-9]*$/.test(c.repositoryId) || !token
    ) {
      throw new ApiFailure('NOT_FOUND');
    }
    return { kind: 'github', connection: c, token, subject };
  }

  function sameConnection(first: ArtifactRepositoryAccess, current: ArtifactRepositoryAccess): boolean {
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
    operation: (resolved: ResolvedGitHubAccess) => Promise<T>,
  ): Promise<T> {
    return withLockedAccess(requester, connectionId, async (resolved) => {
      if (resolved.kind !== 'github') throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return operation({ connection: resolved.connection, token: resolved.token, subject: resolved.subject });
    });
  }

  return {
    resolveAccess,
    withLockedAccess,
    withGitHubAccess,
    getCachedVerifiedRepo,
    cacheVerifiedRepo,
    invalidateVerifiedRepo,
    client(connection, token, requester, connectionId, maxContentBytes, maxResponseBytes, subject) {
      return createGitDataClient({
        connection,
        token,
        requester,
        connectionId,
        maxContentBytes,
        maxResponseBytes,
        subject,
        fetcher,
        now,
        resolveAccess,
        sameConnection,
      });
    },
  };
}
