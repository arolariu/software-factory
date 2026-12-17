import { createHash } from 'node:crypto';
import type { Requester } from '../../../../shared/core/types.js';
import { ATTACHMENT_MAX_BYTES } from '../../../../shared/slices/artifacts/attachments.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { createGitHubRest } from '../../../core/provider/github-rest.js';
import { GIT_SHA_40_PATTERN } from '../constants.js';
import type { ArtifactRepositoryAccess } from '../types.js';
import {
  DEFAULT_COMMIT_HEADLINE,
  MAX_ETAG_LENGTH,
} from './constants.js';
import type {
  ArtifactGitHubErrorCode,
  GitDataApiClient,
  ParsedCommitProvenance,
  ResolvedAccess,
  VerifiedRepoInfo,
} from './types.js';

/** Type guard returning `true` when `value` is a 40-character lowercase SHA-1 hex string. */
export const isSha40 = (value: unknown): value is string =>
  typeof value === 'string' && GIT_SHA_40_PATTERN.test(value);

/** Asserts that `value` is a 40-character lowercase SHA-1 hex string or throws an `Error`. */
export function requireSha(value: unknown, label: string): string {
  if (!isSha40(value)) throw new Error(`Invalid GitHub ${label} response`);
  return value;
}

/** Coerces a non-null non-array object to `Record<string, unknown>`, or `{}` otherwise. */
export const asObject = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** Computes the canonical Git `blob <size>\0` SHA-1 hex digest of `bytes`. */
export const gitBlobSha = (bytes: Buffer): string =>
  createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

/** Computes the SHA-256 hex digest of `bytes`. */
export const sha256Digest = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** Percent-encodes each `/`-delimited segment of `path`. */
export const pathEncode = (path: string): string => path.split('/').map(encodeURIComponent).join('/');

/** Normalizes an optional HTTP `ETag` header string within bounded length. */
export const normalizeEtag = (etag: string | null | undefined): string | null =>
  typeof etag === 'string' && etag.length > 0 && etag.length <= MAX_ETAG_LENGTH ? etag : null;

/** Computes the maximum framed JSON base64 response byte limit for a blob of `size` bytes. */
export const responseLimit = (size: number): number => {
  const encoded = Math.ceil(Math.min(Math.max(size, 1), ATTACHMENT_MAX_BYTES) / 3) * 4;
  return encoded + Math.ceil(encoded / 60) * 2 + 65536;
};

/** Builds an effect-scoped `ApiFailure` carrying `effectId` as `existingId`. */
export const effectFailure = (code: ArtifactGitHubErrorCode, effectId: string): ApiFailure =>
  new ApiFailure(code, undefined, undefined, effectId);

/** Type guard matching effect-scoped attachment `ApiFailure` instances. */
export const isEffectFailure = (error: unknown): error is ApiFailure =>
  error instanceof ApiFailure && error.existingId !== undefined &&
  ['ATTACHMENT_UNCERTAIN', 'ATTACHMENT_RETRYABLE', 'ATTACHMENT_CONFLICT', 'ATTACHMENT_ABANDONED'].includes(error.code);

/** Internal error representing a non-2xx GitHub REST or GraphQL response. */
export class ProviderFailure extends Error {
  readonly status: number;
  readonly rulesetBlocked: boolean;
  readonly emptyRepository: boolean;
  constructor(status: number, data?: unknown) {
    super('GitHub request failed');
    this.status = status;
    const message = typeof asObject(data)['message'] === 'string' ? String(asObject(data)['message']) : '';
    this.rulesetBlocked = /\b(?:ruleset|rule violations?|protected branch)\b/i.test(message);
    this.emptyRepository = /\brepository is empty\b/i.test(message);
  }
}

/** Internal error indicating a write was aborted by the pre-dispatch connection/grant guard before reaching GitHub. */
export class BeforeDispatchFailure extends Error {
  readonly failure: unknown;
  constructor(failure: unknown) {
    super('Artifact write was not dispatched');
    this.failure = failure;
  }
}

/** Internal error indicating a GitHub blob/contents response exceeded the caller's byte cap. */
export class ResponseTooLargeError extends Error {
  constructor() {
    super('GitHub response too large');
    this.name = 'ResponseTooLargeError';
  }
}

/** Maps a `ProviderFailure`, `BeforeDispatchFailure`, or `ApiFailure` into the canonical `ApiFailure` surface. */
export function providerFailure(error: unknown, effectId?: string): ApiFailure {
  if (error instanceof BeforeDispatchFailure) return providerFailure(error.failure, effectId);
  if (error instanceof ApiFailure) {
    return new ApiFailure(error.code, error.retryAfter, undefined, effectId ?? error.existingId);
  }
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

/** Disambiguates a `403` write failure into repository-level `read_failed`, `RULESET_BLOCKED`, or `MISSING_WRITE_PERMISSION`. */
export async function classifyWriteForbidden(
  api: GitDataApiClient,
  error: ProviderFailure,
): Promise<
  | { kind: 'unavailable'; reason: 'RULESET_BLOCKED' | 'MISSING_WRITE_PERMISSION' }
  | { kind: 'read_failed'; error: unknown }
> {
  try {
    await api.verifyRepository();
  } catch (readError) {
    return { kind: 'read_failed', error: readError };
  }
  return { kind: 'unavailable', reason: error.rulesetBlocked ? 'RULESET_BLOCKED' : 'MISSING_WRITE_PERMISSION' };
}

function parseCommitProvenance(raw: unknown): ParsedCommitProvenance | null {
  const entry = asObject(raw);
  const commitSha = entry['sha'];
  if (!isSha40(commitSha)) return null;
  const rawParents = entry['parents'];
  if (!Array.isArray(rawParents)) return null;
  const parents: string[] = [];
  for (const parent of rawParents) {
    const parentSha = asObject(parent)['sha'];
    if (!isSha40(parentSha)) return null;
    parents.push(parentSha);
  }
  const rawAuthor = entry['author'];
  const authorObj = rawAuthor !== null && typeof rawAuthor === 'object' && !Array.isArray(rawAuthor)
    ? (rawAuthor as Record<string, unknown>)
    : null;
  const authorId = authorObj?.['id'];
  const author = authorId !== undefined && authorId !== null ? { id: String(authorId) } : null;

  const rawCommitter = entry['committer'];
  const committerObj = rawCommitter !== null && typeof rawCommitter === 'object' && !Array.isArray(rawCommitter)
    ? (rawCommitter as Record<string, unknown>)
    : null;
  const committerId = committerObj?.['id'];
  const committerLogin = committerObj?.['login'];
  const committer = committerObj === null ? null : {
    id: committerId !== undefined && committerId !== null ? String(committerId) : null,
    login: typeof committerLogin === 'string' ? committerLogin : null,
  };

  const verification = {
    verified: asObject(asObject(entry['commit'])['verification'])['verified'] === true,
  };
  return { sha: commitSha, parents, author, committer, verification };
}

/** Creates a guarded Git Data REST and GraphQL client bound to `connection`. */
export function createGitDataClient(params: {
  connection: ArtifactRepositoryAccess;
  token: string;
  requester: Requester;
  connectionId: string;
  maxContentBytes: number;
  maxResponseBytes?: number | undefined;
  subject?: string | undefined;
  fetcher: typeof fetch;
  now: () => number;
  resolveAccess: (requester: Requester, connectionId: string) => Promise<ResolvedAccess>;
  sameConnection: (first: ArtifactRepositoryAccess, current: ArtifactRepositoryAccess) => boolean;
}): GitDataApiClient {
  const {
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
  } = params;
  {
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
      reqOptions?: { body?: unknown; accept?: string; ifNoneMatch?: string },
    ): Promise<{ status: number; data: unknown; etag: string | null }> {
      const acceptedStatuses = reqOptions?.ifNoneMatch !== undefined
        ? [304, 400, 401, 403, 404, 409, 422]
        : [400, 401, 403, 404, 409, 422];
      let response;
      try {
        response = await rest.request<unknown>(method, `${base}${path}`, {
          ...(reqOptions?.body === undefined ? {} : { body: reqOptions.body }),
          ...(reqOptions?.accept === undefined ? {} : { accept: reqOptions.accept }),
          ...(reqOptions?.ifNoneMatch === undefined ? {} : { ifNoneMatch: reqOptions.ifNoneMatch }),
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

    async function verifyRepository(): Promise<VerifiedRepoInfo> {
      const repo = asObject(await request(''));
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
        const value = asObject(asObject(res.data)['object'])['sha'];
        if (!isSha40(value)) throw new Error('Invalid GitHub ref');
        return { sha: value, etag: res.etag };
      } catch (error) {
        if (error instanceof ProviderFailure && error.status === 404) return null;
        throw error;
      }
    }

    async function pathBlob(
      repositoryPath: string,
      commitSha: string,
    ): Promise<{ kind: 'file'; sha: string } | { kind: 'other' } | null> {
      try {
        const data = asObject(await request(
          `/contents/${pathEncode(repositoryPath)}?ref=${commitSha}`,
          'GET',
          undefined,
          'application/vnd.github.object+json',
        ));
        if (data['type'] !== 'file') return { kind: 'other' };
        if (!isSha40(data['sha'])) throw new Error('Invalid GitHub content');
        return { kind: 'file', sha: data['sha'] };
      } catch (error) {
        if (error instanceof ProviderFailure && error.status === 404) return null;
        throw error;
      }
    }

    async function commit(commitSha: string): Promise<{ sha: string; treeSha: string; parents: string[] }> {
      const data = asObject(await request(`/git/commits/${commitSha}`));
      const treeSha = requireSha(asObject(data['tree'])['sha'], 'commit tree');
      const parents = data['parents'];
      if (!Array.isArray(parents)) throw new Error('Invalid GitHub commit');
      return {
        sha: commitSha,
        treeSha,
        parents: parents.map((entry) => requireSha(asObject(entry)['sha'], 'commit parent')),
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
      const data = asObject(await request(`/git/trees/${treeOrCommitSha}${recursive ? '?recursive=1' : ''}`));
      const rawEntries = data['tree'];
      if (!Array.isArray(rawEntries)) throw new Error('Invalid GitHub tree');
      const entries = rawEntries.map((entry) => {
        const rec = asObject(entry);
        if (typeof rec['path'] !== 'string' || typeof rec['type'] !== 'string') {
          throw new Error('Invalid GitHub tree entry');
        }
        const entrySha = typeof rec['sha'] === 'string' && isSha40(rec['sha']) ? rec['sha'] : '';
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
        const data = asObject(await request(`/compare/${pathEncode(baseRef)}...${pathEncode(headRef)}`));
        const status = typeof data['status'] === 'string' ? data['status'] : '';
        const baseCommit = asObject(data['base_commit']);
        const baseCommitSha = isSha40(baseCommit['sha']) ? baseCommit['sha'] : null;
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
      const headline = (headlineLine ?? '').trim() || DEFAULT_COMMIT_HEADLINE;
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
      const payload = asObject(response.data);
      const errors = payload['errors'];
      if (Array.isArray(errors) && errors.length > 0) {
        const entries = errors.map((entry) => asObject(entry));
        const messages = entries
          .map((entry) => (typeof entry['message'] === 'string' ? entry['message'] : ''))
          .filter(Boolean)
          .join('; ');
        if (
          entries.some(
            (entry) =>
              entry['type'] === 'FORBIDDEN' ||
              /resource not accessible|permission|forbidden/i.test(String(entry['message'] ?? '')),
          )
        ) {
          throw new ProviderFailure(403, { message: messages });
        }
        if (
          entries.some(
            (entry) =>
              entry['type'] === 'NOT_FOUND' ||
              /could not resolve to a branch|does not exist|not found/i.test(String(entry['message'] ?? '')),
          )
        ) {
          throw new ProviderFailure(404, { message: messages });
        }
        if (
          entries.some(
            (entry) =>
              entry['type'] === 'UNPROCESSABLE' ||
              /\b(?:expectedheadoid|expected head|beforeoid|not a fast forward|cannot be updated|ruleset|rule|protected|expected|mismatch|conflict|stale|out of date)\b/i.test(
                String(entry['message'] ?? ''),
              ),
          )
        ) {
          throw new ProviderFailure(422, { message: messages });
        }
        throw new Error('GitHub GraphQL createCommitOnBranch failed');
      }
      const oid = asObject(asObject(asObject(payload['data'])['createCommitOnBranch'])['commit'])['oid'];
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
}
