import { createHash, randomUUID } from 'node:crypto';
import {
  ARTIFACT_MANIFEST_PATH,
  assertArtifactPath,
  buildArtifactManifest,
  parseArtifactManifest,
  type ArtifactBranchStatus,
  type ArtifactNamespace,
} from '../../shared/artifacts.js';
import { ATTACHMENT_MAX_BYTES, AttachmentValidationError } from '../../shared/attachments.js';
import { ApiFailure } from '../http/problems.js';
import type { Requester } from '../http/portal-modules.js';
import { isGitHubName } from '../identity/github-hosts.js';
import { createGitHubRest } from '../runs/github/rest.js';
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

export interface ArtifactGitHubOptions {
  branches: ArtifactBranchStore;
  effects: ArtifactEffectStore;
  resolve(requester: Requester, connectionId: string): Promise<{ connection: RepositoryAccess; token: string }>;
  resolveOwnerAlias(requester: Requester): Promise<{ ownerAlias: string }>;
  fetcher?: typeof fetch;
  now?: () => number;
}

export interface EnsureBranchOptions {
  requestId?: string;
  allowReinitAfterDelete?: boolean;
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

export interface ArtifactGitHubService {
  getBranchStatus(requester: Requester, connectionId: string): ArtifactBranchStatus | null;
  ensureBranch(requester: Requester, connectionId: string, options?: EnsureBranchOptions): Promise<ArtifactBranchStatus>;
  inspectBranch(requester: Requester, connectionId: string): Promise<ArtifactBranchStatus>;
  acknowledgeDrift(requester: Requester, connectionId: string): Promise<ArtifactBranchStatus>;
  putArtifact(requester: Requester, connectionId: string, input: PutArtifactInput):
    Promise<{ effect: ArtifactEffect; branch: ArtifactBranchRecord; connection: RepositoryAccess }>;
  readArtifactBlob(requester: Requester, connectionId: string, effect: ArtifactEffect): Promise<Buffer>;
  recheckEffect(requester: Requester, connectionId: string, effectId: string):
    Promise<{ effect: ArtifactEffect; connection: RepositoryAccess }>;
  abandonEffect(requester: Requester, connectionId: string, effectId: string): Promise<void>;
  abandonAttachmentBatch(requester: Requester, connectionId: string, batchId: string): Promise<void>;
}

const MANIFEST_MAX_BYTES = 64 * 1024;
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

const sha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const ALLOWED_ARTIFACT_ROOT_TREES = new Set(['attachments', 'jobs', 'workers']);
const MAX_ORPHAN_WALK_DEPTH = 20;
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
  constructor(status: number, data?: unknown) {
    super('GitHub request failed');
    this.status = status;
    const message = typeof object(data)['message'] === 'string' ? String(object(data)['message']) : '';
    this.rulesetBlocked = /\b(?:ruleset|rule violations?|protected branch)\b/i.test(message);
  }
}

class BeforeDispatchFailure extends Error {
  readonly failure: unknown;
  constructor(failure: unknown) {
    super('Artifact write was not dispatched');
    this.failure = failure;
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
  | { kind: 'github'; connection: RepositoryAccess; token: string }
  | { kind: 'unsupported'; connection: RepositoryAccess };

export function createArtifactGitHubService({
  branches,
  effects,
  resolve,
  resolveOwnerAlias,
  fetcher = fetch,
  now = Date.now,
}: ArtifactGitHubOptions): ArtifactGitHubService {
  async function resolveAccess(requester: Requester, connectionId: string): Promise<ResolvedAccess> {
    const { connection: c, token } = await resolve(requester, connectionId);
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
    return { kind: 'github', connection: c, token };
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
        ? { kind: 'github', connection: copy, token: current.token }
        : { kind: 'unsupported', connection: copy });
    });
  }

  async function withGitHubAccess<T>(
    requester: Requester,
    connectionId: string,
    operation: (resolved: { connection: RepositoryAccess; token: string }) => Promise<T>,
  ): Promise<T> {
    return withLockedAccess(requester, connectionId, async (resolved) => {
      if (resolved.kind !== 'github') throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return operation({ connection: resolved.connection, token: resolved.token });
    });
  }

  function client(
    connection: RepositoryAccess,
    token: string,
    requester: Requester,
    connectionId: string,
    maxContentBytes: number,
    maxResponseBytes?: number,
  ) {
    const { host, scope, name } = connection.target;
    const origin = host === 'github.com' ? 'https://api.github.com' : `https://api.${host}`;
    const base = `/repos/${encodeURIComponent(scope)}/${encodeURIComponent(name)}`;
    let guardFailure: BeforeDispatchFailure | undefined;

    const guardedFetcher: typeof fetch = async (url, init) => {
      if (init?.method !== 'GET') {
        try {
          const latest = await resolveAccess(requester, connectionId);
          if (latest.kind !== 'github' || !sameConnection(connection, latest.connection) || latest.token !== token) {
            throw new ApiFailure('ACCESS_UNVERIFIED');
          }
        } catch (error) {
          guardFailure = new BeforeDispatchFailure(error);
          throw guardFailure;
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
        throw new Error('GitHub response too large');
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
            throw new Error('GitHub response too large');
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
        if (guardFailure) {
          const failure = guardFailure;
          guardFailure = undefined;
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

    async function commitParents(commitSha: string): Promise<string[]> {
      return (await commit(commitSha)).parents;
    }

    async function tree(treeSha: string): Promise<{ truncated: boolean; entries: Array<{ path: string; type: string }> }> {
      const data = object(await request(`/git/trees/${treeSha}`));
      const rawEntries = data['tree'];
      if (!Array.isArray(rawEntries)) throw new Error('Invalid GitHub tree');
      const entries = rawEntries.map((entry) => {
        const rec = object(entry);
        if (typeof rec['path'] !== 'string' || typeof rec['type'] !== 'string') {
          throw new Error('Invalid GitHub tree entry');
        }
        return { path: rec['path'], type: rec['type'] };
      });
      return { truncated: data['truncated'] === true, entries };
    }

    async function hasCommonAncestor(baseRef: string, headSha: string): Promise<boolean> {
      try {
        await request(`/compare/${pathEncode(baseRef)}...${headSha}`);
        return true;
      } catch (error) {
        if (error instanceof ProviderFailure && error.status === 404) return false;
        throw error;
      }
    }

    async function updateRefCas(
      repositoryNodeId: string,
      branch: string,
      beforeOid: string,
      afterOid: string,
    ): Promise<void> {
      const query = `mutation UpdateArtifactRef($repositoryId: ID!, $refName: String!, $beforeOid: GitObjectID!, $afterOid: GitObjectID!) {
        updateRefs(input: {
          repositoryId: $repositoryId,
          refUpdates: [{ name: $refName, beforeOid: $beforeOid, afterOid: $afterOid, force: false }]
        }) {
          clientMutationId
        }
      }`;
      let response;
      try {
        response = await rest.request<unknown>('POST', '/graphql', {
          body: {
            query,
            variables: {
              repositoryId: repositoryNodeId,
              refName: `refs/heads/${branch}`,
              beforeOid,
              afterOid,
            },
          },
          acceptedStatuses: [400, 401, 403, 404, 409, 422],
        });
      } catch (error) {
        if (guardFailure) {
          const failure = guardFailure;
          guardFailure = undefined;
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
        if (entries.some((entry) => entry['type'] === 'RATE_LIMITED' || /secondary rate limit/i.test(String(entry['message'] ?? '')))) {
          throw new ApiFailure('RATE_LIMITED', response.retryAfter);
        }
        if (entries.some((entry) => entry['type'] === 'FORBIDDEN' || /resource not accessible|permission/i.test(String(entry['message'] ?? '')))) {
          throw new ProviderFailure(403, { message: messages });
        }
        if (entries.some((entry) => entry['type'] === 'NOT_FOUND' || /does not exist|not found/i.test(String(entry['message'] ?? '')))) {
          throw new ProviderFailure(404, { message: messages });
        }
        if (
          entries.some((entry) =>
            entry['type'] === 'UNPROCESSABLE'
            || /beforeoid|not a fast forward|cannot be updated|ruleset|rule|protected|expected|mismatch|conflict/i.test(String(entry['message'] ?? '')))
        ) {
          throw new ProviderFailure(422, { message: messages });
        }
        throw new Error('GitHub GraphQL updateRefs failed');
      }
      if (object(payload['data'])['updateRefs'] === undefined) {
        throw new Error('Invalid GitHub GraphQL updateRefs response');
      }
    }

    return {
      request, requestWithMeta, verifyRepository, ref, pathBlob, commit, commitParents, tree, hasCommonAncestor, updateRefCas,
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
  ): Promise<{ blobSha: string; digest: string } | null> {
    const entry = await api.pathBlob(ARTIFACT_MANIFEST_PATH, commitSha);
    if (!entry || entry.kind !== 'file') return null;
    const data = object(await api.request(`/git/blobs/${entry.sha}`));
    const bytes = decodeVerifiedBlob(data, entry.sha, MANIFEST_MAX_BYTES);
    if (!bytes) return null;
    const parsed = parseArtifactManifest(bytes.toString('utf8'), {
      ownerAlias: expected.ownerAlias,
      provider: 'github',
      repositoryId: expected.repositoryId,
    });
    return parsed ? { blobSha: entry.sha, digest: digest(bytes) } : null;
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

  async function observeEffect(effect: ArtifactEffect, api: ApiClient, commitSha: string): Promise<ArtifactEvidence | null> {
    const entry = await api.pathBlob(effect.repositoryPath, commitSha);
    if (!entry) return null;
    if (entry.kind !== 'file') throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
    const data = object(await api.request(`/git/blobs/${entry.sha}`));
    const bytes = decodeVerifiedBlob(data, entry.sha, ATTACHMENT_MAX_BYTES);
    if (!bytes) return null;
    if (bytes.length !== effect.sizeBytes || digest(bytes) !== effect.contentDigest) {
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

    const api = client(connection, resolved.token, requester, connection.id, responseLimit(MANIFEST_MAX_BYTES));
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
      let verified: { blobSha: string; digest: string } | null;
      let treeCheck: { safe: boolean; commit: { sha: string; treeSha: string; parents: string[] } } | null = null;
      let orphanOk = false;
      try {
        verified = await readManifestAt(api, remote.sha, { ownerAlias, repositoryId: connection.repositoryId });
        if (verified) {
          treeCheck = await verifySafeTreeAt(api, remote.sha);
          if (treeCheck.safe && record.lastFactoryCommitSha === null) {
            orphanOk = await verifyOrphanAncestry(api, treeCheck.commit, repo.defaultBranch);
          }
        }
      } catch (error) {
        throw providerFailure(error);
      }
      const etag = normalizeEtag(remote.etag);
      if (record.lastFactoryCommitSha !== null && remote.sha !== record.lastFactoryCommitSha) {
        const drifted = branches.markDrifted(connection.id, {
          reasonCode: verified && treeCheck?.safe ? 'EXTERNAL_COMMITS_DETECTED' : 'FOREIGN_BRANCH_CONTENT',
          observedHeadSha: remote.sha,
          etag,
        })!;
        return toStatus(drifted);
      }
      if (verified !== null && treeCheck?.safe === true && (record.lastFactoryCommitSha !== null || orphanOk)) {
        reconcileUnsettledInitsWithRemote(connection.id, branchName, remote.sha, verified);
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
            existingInit.contentDigest === verified.digest
          ) {
            effects.confirm(existingInit.id, {
              kind: 'path_confirmed',
              providerRef: branchName,
              path: ARTIFACT_MANIFEST_PATH,
              blobSha: verified.blobSha,
              commitSha: remote.sha,
              observedAt: now(),
            });
          }
        }
        const ready = branches.markReady(connection.id, {
          rootCommitSha: record.rootCommitSha ?? remote.sha,
          lastFactoryCommitSha: remote.sha,
          observedHeadSha: remote.sha,
          etag,
        })!;
        return toStatus(ready);
      }
      const drifted = branches.markDrifted(connection.id, {
        reasonCode: 'FOREIGN_BRANCH_CONTENT',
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
            const verified = await readManifestAt(api, raced.sha, { ownerAlias, repositoryId: connection.repositoryId });
            const treeCheck = verified ? await verifySafeTreeAt(api, raced.sha) : null;
            const orphanOk = verified && treeCheck?.safe
              ? await verifyOrphanAncestry(api, treeCheck.commit, repo.defaultBranch)
              : false;
            effects.fail(initEffect.id, evidence(null, branchName, 'provider_unavailable'));
            if (verified && treeCheck?.safe && orphanOk) {
              const ready = branches.markReady(connection.id, {
                rootCommitSha: record.rootCommitSha ?? raced.sha,
                lastFactoryCommitSha: raced.sha,
                observedHeadSha: raced.sha,
                etag: normalizeEtag(raced.etag),
              })!;
              return toStatus(ready);
            }
            const drifted = branches.markDrifted(connection.id, {
              reasonCode: 'FOREIGN_BRANCH_CONTENT',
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

  async function inspectBranchLocked(
    requester: Requester,
    resolved: ResolvedAccess,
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
    const api = client(connection, resolved.token, requester, connection.id, responseLimit(MANIFEST_MAX_BYTES));

    let repo: { pushAllowed: boolean | undefined; defaultBranch: string | null };
    let refCheck: { sha: string; etag: string | null } | 'not_modified' | null;
    try {
      repo = await api.verifyRepository();
      refCheck = await api.ref(branchName, record.state === 'ready' ? record.etag : null);
    } catch (error) {
      throw providerFailure(error);
    }

    if (refCheck === 'not_modified') {
      const verified = branches.recordVerification(connection.id, {
        observedHeadSha: record.observedHeadSha ?? record.lastFactoryCommitSha!,
        etag: record.etag,
      })!;
      return toStatus(verified);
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
        return toStatus(drifted);
      }
      if (exhausted) {
        return toStatus(branches.markNeedsRecovery(connection.id, 'PROVISIONING_UNCERTAIN')!);
      }
      if (record.state === 'needs_recovery' || (record.state === 'drifted' && record.reasonCode === 'FOREIGN_BRANCH_CONTENT')) {
        return toStatus(branches.markPending(connection.id) ?? record);
      }
      return toStatus(record);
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
        if (afterPutReconcile.state === 'ready') {
          return toStatus(branches.recordVerification(connection.id, { observedHeadSha: headSha, etag })!);
        }
        let verified: { blobSha: string; digest: string } | null;
        let treeSafe = false;
        try {
          verified = await readManifestAt(api, headSha, { ownerAlias, repositoryId: connection.repositoryId });
          if (verified) treeSafe = (await verifySafeTreeAt(api, headSha)).safe;
        } catch (error) {
          throw providerFailure(error);
        }
        if (verified && treeSafe) {
          reconcileUnsettledInitsWithRemote(connection.id, branchName, headSha, verified);
          return toStatus(branches.markReady(connection.id, {
            lastFactoryCommitSha: headSha,
            observedHeadSha: headSha,
            etag,
          })!);
        }
        return toStatus(branches.markDrifted(connection.id, {
          reasonCode: 'FOREIGN_BRANCH_CONTENT',
          observedHeadSha: headSha,
          etag,
        })!);
      }
    }

    let verified: { blobSha: string; digest: string } | null;
    let treeCheck: { safe: boolean; commit: { sha: string; treeSha: string; parents: string[] } } | null = null;
    let orphanOk = false;
    try {
      verified = await readManifestAt(api, headSha, { ownerAlias, repositoryId: connection.repositoryId });
      if (verified) {
        treeCheck = await verifySafeTreeAt(api, headSha);
        if (treeCheck.safe && record.lastFactoryCommitSha === null) {
          orphanOk = await verifyOrphanAncestry(api, treeCheck.commit, repo.defaultBranch);
        }
      }
    } catch (error) {
      throw providerFailure(error);
    }

    if (record.lastFactoryCommitSha === null) {
      if (verified && treeCheck?.safe && orphanOk) {
        reconcileUnsettledInitsWithRemote(connection.id, branchName, headSha, verified);
        return toStatus(branches.markReady(connection.id, {
          rootCommitSha: record.rootCommitSha ?? headSha,
          lastFactoryCommitSha: headSha,
          observedHeadSha: headSha,
          etag,
        })!);
      }
      return toStatus(branches.markDrifted(connection.id, {
        reasonCode: 'FOREIGN_BRANCH_CONTENT',
        observedHeadSha: headSha,
        etag,
      })!);
    }

    return toStatus(branches.markDrifted(connection.id, {
      reasonCode: verified && treeCheck?.safe ? 'EXTERNAL_COMMITS_DETECTED' : 'FOREIGN_BRANCH_CONTENT',
      observedHeadSha: headSha,
      etag,
    })!);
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
      responseLimit(Math.max(effect.sizeBytes, MANIFEST_MAX_BYTES)),
    );
    try {
      await api.verifyRepository();
      if (effect.evidence?.providerRef === ARTIFACT_CANDIDATE_REF) {
        const candidate = effect.evidence;
        if (!candidate.commitSha || !candidate.blobSha) return effect;
        const found = await observeEffect(effect, api, candidate.commitSha);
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
        const existing = await api.pathBlob(effect.repositoryPath, remote.sha);
        if (existing) throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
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
      return withLockedAccess(requester, connectionId, (resolved) =>
        inspectBranchLocked(requester, resolved));
    },

    async acknowledgeDrift(requester, connectionId) {
      return withGitHubAccess(requester, connectionId, async ({ connection, token }) => {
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

        const api = client(connection, token, requester, connectionId, responseLimit(MANIFEST_MAX_BYTES));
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

        let verified: { blobSha: string; digest: string } | null;
        let treeSafe = false;
        try {
          verified = await readManifestAt(api, remote.sha, {
            ownerAlias: record.ownerAlias,
            repositoryId: connection.repositoryId,
          });
          if (verified) treeSafe = (await verifySafeTreeAt(api, remote.sha)).safe;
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

        const ready = branches.markReady(connectionId, {
          lastFactoryCommitSha: remote.sha,
          observedHeadSha: remote.sha,
          etag,
        })!;
        return toStatus(ready);
      });
    },

    async putArtifact(requester, connectionId, input) {
      if (input.bytes.length < 1 || input.bytes.length > ATTACHMENT_MAX_BYTES) {
        throw new ApiFailure('ATTACHMENT_TOO_LARGE');
      }
      let repositoryPath: string;
      try {
        repositoryPath = assertArtifactPath(input.namespace, input.repositoryPath);
      } catch {
        throw new ApiFailure('INVALID_REQUEST');
      }
      const contentDigest = digest(input.bytes);
      const expectedBlobSha = gitBlob(input.bytes);

      return withGitHubAccess(requester, connectionId, async ({ connection, token }) => {
        const existingSelf = effects.findByKey(
          requester.id,
          connectionId,
          input.scopeId,
          'put_artifact',
          input.requestId,
        );
        await reconcilePriorUnsettled(
          requester,
          connection,
          token,
          existingSelf?.id,
          input.namespace,
          input.scopeId,
        );

        let branch = branches.getForUser(connectionId, requester.id);
        if (!branch || branch.state === 'pending') {
          await ensureBranchLocked(requester, { kind: 'github', connection, token });
          branch = branches.getForUser(connectionId, requester.id);
        } else if (branch.state === 'needs_recovery' && branch.lastFactoryCommitSha === null) {
          await inspectBranchLocked(requester, { kind: 'github', connection, token });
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
        if (branch.state !== 'ready' || !branch.branchName || !branch.lastFactoryCommitSha) {
          throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY');
        }

        const branchName = branch.branchName;
        const baseCommitSha = branch.lastFactoryCommitSha;

        let effect: ArtifactEffect;
        try {
          effect = effects.reserve({
            userId: requester.id,
            connectionId,
            scopeId: input.scopeId,
            namespace: input.namespace,
            operation: 'put_artifact',
            requestId: input.requestId,
            branchName,
            repositoryPath,
            displayName: input.displayName,
            mimeType: input.mimeType,
            sizeBytes: input.bytes.length,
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

        if (effect.state === 'confirmed') return { effect, branch, connection };
        if (effect.state === 'abandoned') throw effectFailure('ATTACHMENT_ABANDONED', effect.id);
        if (input.namespace === 'workers') {
          if (effect.state === 'failed' || effect.state === 'uncertain' || effect.state === 'in_flight') {
            effect = await reconcileEffectLocked(effect, connection, token, requester, { releaseOnAbsence: true });
            if (effect.state === 'confirmed') {
              return { effect, branch: branches.getForUser(connectionId, requester.id) ?? branch, connection };
            }
            if (effect.state !== 'reserved') {
              throw effectFailure(effect.state === 'failed' ? 'ATTACHMENT_CONFLICT' : 'ATTACHMENT_UNCERTAIN', effect.id);
            }
          }
        } else {
          if (effect.state === 'uncertain' || effect.state === 'in_flight') {
            effect = await reconcileEffectLocked(effect, connection, token, requester);
            if (effect.state === 'confirmed') {
              return { effect, branch: branches.getForUser(connectionId, requester.id) ?? branch, connection };
            }
            throw effectFailure(effect.state === 'failed' ? 'ATTACHMENT_CONFLICT' : 'ATTACHMENT_UNCERTAIN', effect.id);
          }
          if (effect.state === 'failed') throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
        }

        const api = client(connection, token, requester, connectionId, responseLimit(effect.sizeBytes));
        let repoNodeId: string | null = null;
        let existingWorkerBlobSha: string | null = null;
        try {
          const repo = await api.verifyRepository();
          if (repo.pushAllowed === false) {
            branches.markUnavailable(connectionId, 'MISSING_WRITE_PERMISSION');
            throw new ApiFailure('CAPABILITY_UNAVAILABLE', undefined, undefined, effect.id);
          }
          repoNodeId = repo.nodeId;
          if (!repoNodeId) throw new Error('Missing GitHub repository node_id');
          if (input.namespace === 'attachments') {
            const existing = await api.pathBlob(effect.repositoryPath, baseCommitSha);
            if (existing) throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
          } else if (input.namespace === 'workers') {
            const existing = await api.pathBlob(effect.repositoryPath, baseCommitSha);
            if (existing) {
              if (existing.kind === 'file' && existing.sha === expectedBlobSha) {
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
          return { effect: confirmed, branch, connection };
        }

        let verifying = false;
        let patchDispatched = false;
        try {
          const { blobSha, commitSha } = await createGitCommit(api, {
            bytes: input.bytes,
            expectedBlobSha,
            repositoryPath: effect.repositoryPath,
            message: input.commitMessage,
            baseCommitSha,
          });

          patchDispatched = true;
          await api.updateRefCas(repoNodeId, branchName, baseCommitSha, commitSha);
          verifying = true;

          effect = effects.recordCandidate(effect.id, blobSha, commitSha)!;

          const refCheck = await api.ref(branchName);
          const found = await observeEffect(effect, api, commitSha);
          if (!found || found.blobSha !== blobSha) throw new Error('Artifact write could not be verified');

          const confirmed = effects.confirm(effect.id, found)!;
          const updatedBranch = branches.advanceFactoryHead(connectionId, {
            commitSha,
            etag: refCheck && refCheck !== 'not_modified' ? normalizeEtag(refCheck.etag) : null,
          })!;

          return { effect: confirmed, branch: updatedBranch, connection };
        } catch (error) {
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
          if (patchDispatched && error instanceof ProviderFailure && error.status === 422) {
            effects.fail(effect.id, evidence(effect.repositoryPath, branchName, 'path_absent'));
            if (error.rulesetBlocked) {
              branches.markUnavailable(connectionId, 'RULESET_BLOCKED');
              throw new ApiFailure('CAPABILITY_UNAVAILABLE', undefined, undefined, effect.id);
            }
            let observedHeadSha: string | null = branch.observedHeadSha;
            let etag: string | null = null;
            let reasonCode: 'EXTERNAL_COMMITS_DETECTED' | 'FOREIGN_BRANCH_CONTENT' | 'BRANCH_DELETED' =
              'EXTERNAL_COMMITS_DETECTED';
            try {
              const remote = await api.ref(branchName);
              if (remote === null) {
                reasonCode = 'BRANCH_DELETED';
                observedHeadSha = null;
              } else if (remote !== 'not_modified') {
                observedHeadSha = remote.sha;
                etag = normalizeEtag(remote.etag);
                const manifestOk = branch.ownerAlias
                  ? await readManifestAt(api, remote.sha, {
                    ownerAlias: branch.ownerAlias,
                    repositoryId: connection.repositoryId,
                  })
                  : null;
                reasonCode = manifestOk ? 'EXTERNAL_COMMITS_DETECTED' : 'FOREIGN_BRANCH_CONTENT';
              }
            } catch {
              // Keep best-effort EXTERNAL_COMMITS_DETECTED drift state.
            }
            branches.markDrifted(connectionId, { reasonCode, observedHeadSha, etag });
            throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED', undefined, undefined, effect.id);
          }
          if (patchDispatched && error instanceof ProviderFailure && error.status === 404) {
            effects.fail(effect.id, evidence(effect.repositoryPath, branchName, 'path_absent'));
            branches.markDrifted(connectionId, { reasonCode: 'BRANCH_DELETED', observedHeadSha: null, etag: null });
            throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED', undefined, undefined, effect.id);
          }
          if (
            (error instanceof ProviderFailure && [400, 401, 404, 409, 422].includes(error.status)) ||
            (error instanceof ApiFailure && error.code === 'RATE_LIMITED')
          ) {
            effects.fail(effect.id, evidence(effect.repositoryPath, branchName, 'path_absent'));
            if (!patchDispatched && error instanceof ProviderFailure && error.status === 409) {
              branches.markUnavailable(connectionId, 'EMPTY_REPOSITORY');
              throw new ApiFailure('CAPABILITY_UNAVAILABLE', undefined, undefined, effect.id);
            }
            throw providerFailure(error, effect.id);
          }
          if (!patchDispatched) {
            effects.fail(effect.id, evidence(effect.repositoryPath, branchName, 'path_absent'));
            throw providerFailure(error, effect.id);
          }
          effects.uncertain(effect.id, evidence(null, branchName, 'provider_unavailable'));
          throw effectFailure('ATTACHMENT_UNCERTAIN', effect.id);
        }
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
