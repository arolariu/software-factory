import { createHash } from 'node:crypto';
import Value from 'typebox/value';
import {
  ATTACHMENT_BRANCH, ATTACHMENT_MAX_BYTES, AttachmentUploadRequest, AttachmentValidationError, createAttachmentPath,
  type AttachmentMimeType, type AttachmentUploadRequest as UploadInput, type AttachmentUploadResponse,
} from '../../shared/attachments.js';
import { ApiFailure } from '../http/problems.js';
import type { Requester } from '../http/portal-modules.js';
import { isGitHubName } from '../identity/github-hosts.js';
import { createGitHubRest, type ContentMediaType } from '../runs/github/rest.js';
import { validateAttachmentImage } from './attachment-image-validation.js';
import { ATTACHMENT_BRANCH_CREATE_PHASE, ATTACHMENT_BRANCH_READY, ATTACHMENT_CANDIDATE_IMAGE, ATTACHMENT_REJECTED_IMAGE,
  AttachmentRequestIdReuseError, type AttachmentEffect, type AttachmentEffectStore,
  type AttachmentEvidence } from './attachment-effects.js';
import type { RepositoryAccess } from './provider.js';

export type AttachmentGitHubErrorCode = 'ATTACHMENT_UNCERTAIN' | 'ATTACHMENT_RETRYABLE' |
  'ATTACHMENT_CONFLICT' | 'ATTACHMENT_ABANDONED';

const effectFailure = (code: AttachmentGitHubErrorCode, effectId: string) =>
  new ApiFailure(code, undefined, undefined, effectId);
const isEffectFailure = (error: unknown): error is ApiFailure =>
  error instanceof ApiFailure && error.existingId !== undefined &&
  ['ATTACHMENT_UNCERTAIN', 'ATTACHMENT_RETRYABLE', 'ATTACHMENT_CONFLICT', 'ATTACHMENT_ABANDONED'].includes(error.code);

export interface AttachmentGitHubOptions {
  store: AttachmentEffectStore;
  resolve(requester: Requester, connectionId: string): Promise<{ connection: RepositoryAccess; token: string }>;
  fetcher?: typeof fetch;
}

const locks = new Map<string, Promise<void>>();
async function locked<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => { release = resolve; });
  locks.set(key, next);
  await previous;
  try { return await operation(); } finally {
    release();
    if (locks.get(key) === next) locks.delete(key);
  }
}

const sha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const gitBlob = (bytes: Buffer) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const pathEncode = (path: string) => path.split('/').map(encodeURIComponent).join('/');
const responseLimit = (size: number) => {
  const encoded = Math.ceil(Math.min(Math.max(size, 1), ATTACHMENT_MAX_BYTES) / 3) * 4;
  return encoded + Math.ceil(encoded / 60) * 2 + 65536;
};

class ProviderFailure extends Error {
  readonly status: number;
  constructor(status: number) { super('GitHub request failed'); this.status = status; }
}
class BeforeDispatchFailure extends Error {
  readonly failure: unknown;
  constructor(failure: unknown) { super('Attachment write was not dispatched'); this.failure = failure; }
}
const rejected = (error: unknown) =>
  error instanceof ProviderFailure && [400, 401, 403, 404, 409, 422].includes(error.status) ||
  error instanceof ApiFailure && error.code === 'RATE_LIMITED' || error instanceof BeforeDispatchFailure;

function providerFailure(error: unknown, effectId: string): ApiFailure {
  if (error instanceof BeforeDispatchFailure) return providerFailure(error.failure, effectId);
  if (error instanceof ApiFailure) return new ApiFailure(error.code, error.retryAfter, undefined, effectId);
  if (error instanceof ProviderFailure) {
    const codes = { 400: 'INVALID_REQUEST', 401: 'AUTH_REQUIRED', 403: 'ACCESS_DENIED',
      404: 'NOT_FOUND', 409: 'ATTACHMENT_CONFLICT', 422: 'ATTACHMENT_CONFLICT' } as const;
    const code = codes[error.status as keyof typeof codes] ?? 'PROVIDER_ERROR';
    return new ApiFailure(code, undefined, undefined, effectId);
  }
  return new ApiFailure('PROVIDER_ERROR', undefined, undefined, effectId);
}

function evidence(effect: AttachmentEffect, kind: AttachmentEvidence['kind']): AttachmentEvidence {
  return { kind, providerRef: ATTACHMENT_BRANCH, path: kind === 'path_absent' ? effect.repositoryPath : null,
    blobSha: null, commitSha: null, observedAt: Date.now() };
}

export function createAttachmentGitHubService({ store, resolve, fetcher = fetch }: AttachmentGitHubOptions) {
  async function access(requester: Requester, connectionId: string) {
    const result = await resolve(requester, connectionId);
    const { connection: c, token } = result;
    const { host, scope, name, project } = c.target;
    if (c.id !== connectionId || c.provider !== 'github' || project !== null ||
      !/^(?:github\.com|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com)$/.test(host) ||
      !isGitHubName(scope) || !isGitHubName(name) || scope === '.' || scope === '..' || name === '.' || name === '..' ||
      !/^[1-9][0-9]*$/.test(c.repositoryId) || !token) throw new ApiFailure('NOT_FOUND');
    return result;
  }

  function sameConnection(first: RepositoryAccess, current: RepositoryAccess) {
    return first.id === current.id && first.repoId === current.repoId && first.repositoryId === current.repositoryId &&
      first.generation === current.generation && first.grantId === current.grantId && first.provider === current.provider &&
      first.target.host === current.target.host && first.target.scope === current.target.scope &&
      first.target.name === current.target.name && first.target.project === current.target.project;
  }

  async function withAccess<T>(requester: Requester, connectionId: string,
    operation: (result: { connection: RepositoryAccess; token: string }) => Promise<T>): Promise<T> {
    const first = (await access(requester, connectionId)).connection;
    const original = { ...first, target: { ...first.target } };
    return locked(`${original.target.host}\0${original.repositoryId}`, async () => {
      const current = await access(requester, connectionId);
      if (!sameConnection(original, current.connection)) throw new ApiFailure('ACCESS_UNVERIFIED');
      return operation({ ...current, connection: { ...current.connection, target: { ...current.connection.target } } });
    });
  }

  function client(connection: RepositoryAccess, token: string, requester: Requester, connectionId: string,
    maxContentBytes: number, maxResponseBytes?: number) {
    const { host, scope, name } = connection.target;
    const origin = host === 'github.com' ? 'https://api.github.com' : `https://api.${host}`;
    const base = `/repos/${encodeURIComponent(scope)}/${encodeURIComponent(name)}`;
    let guardFailure: BeforeDispatchFailure | undefined;
    const guardedFetcher: typeof fetch = async (url, init) => {
      if (init?.method !== 'GET') {
        try {
          const latest = await access(requester, connectionId);
          if (!sameConnection(connection, latest.connection) || latest.token !== token) throw new ApiFailure('ACCESS_UNVERIFIED');
        } catch (error) {
          guardFailure = new BeforeDispatchFailure(error);
          throw guardFailure;
        }
      }
      const response = await fetcher(url, init);
      const limit = maxResponseBytes ?? (init?.method === 'GET' &&
        new URL(String(url)).pathname.startsWith(`${base}/contents/`) ? maxContentBytes : undefined);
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
    const rest = createGitHubRest({ token, fetcher: guardedFetcher, origin });
    async function request(path: string, method = 'GET', body?: unknown, accept?: ContentMediaType): Promise<unknown> {
      if (method !== 'GET' && method !== 'POST' && method !== 'PUT') throw new Error('Unsupported method');
      let response;
      try {
        response = await rest.request<unknown>(method, `${base}${path}`, {
          ...(body === undefined ? {} : { body }),
          ...(accept === undefined ? {} : { accept }),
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
      if (response.status < 200 || response.status >= 300) throw new ProviderFailure(response.status);
      return response.data;
    }
    async function verifyRepository() {
      const repo = object(await request(''));
      if (String(repo['id']) !== connection.repositoryId) throw new ApiFailure('NOT_FOUND');
      return repo;
    }
    async function ref(branch: string): Promise<string | null> {
      try {
        const data = object(await request(`/git/ref/heads/${pathEncode(branch)}`));
        const value = object(data['object'])['sha'];
        if (!sha(value)) throw new Error('Invalid GitHub ref');
        return value;
      } catch (error) {
        if (error instanceof ProviderFailure && error.status === 404) return null;
        throw error;
      }
    }
    async function pathBlob(effect: AttachmentEffect, commit: string): Promise<string | null> {
      try {
        const data = object(await request(`/contents/${pathEncode(effect.repositoryPath)}?ref=${commit}`,
          'GET', undefined, 'application/vnd.github.object+json'));
        if (data['type'] !== 'file') throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
        if (!sha(data['sha'])) throw new Error('Invalid GitHub content');
        return data['sha'];
      } catch (error) {
        if (error instanceof ProviderFailure && error.status === 404) return null;
        throw error;
      }
    }
    return { request, verifyRepository, ref, pathBlob };
  }

  function receipt(effect: AttachmentEffect, connection: RepositoryAccess): AttachmentUploadResponse {
    if (!effect.commitSha || !sha(effect.commitSha)) throw new Error('Invalid attachment receipt');
    const { host, scope, name } = connection.target;
    return {
      id: effect.id, url: `https://${host}/${encodeURIComponent(scope)}/${encodeURIComponent(name)}/raw/${effect.commitSha}/${pathEncode(effect.repositoryPath)}`,
      previewUrl: `/api/connections/${encodeURIComponent(effect.connectionId)}/attachments/${encodeURIComponent(effect.id)}/preview`,
      mimeType: effect.mimeType, sizeBytes: effect.sizeBytes, displayName: effect.displayName,
    };
  }

  function owned(id: string, requester: Requester, connectionId: string, connection: RepositoryAccess) {
    const effect = store.get(id);
    if (!effect || effect.userId !== requester.id || effect.connectionId !== connectionId ||
      effect.host !== connection.target.host) throw new ApiFailure('NOT_FOUND');
    return effect;
  }

  async function observe(effect: AttachmentEffect, api: ReturnType<typeof client>, commit: string): Promise<AttachmentEvidence | null> {
    const blob = await api.pathBlob(effect, commit);
    if (!blob) return null;
    const data = object(await api.request(`/git/blobs/${blob}`));
    if (data['encoding'] !== 'base64' || typeof data['content'] !== 'string' ||
      data['content'].length > Math.ceil(effect.sizeBytes / 3) * 4 + 1024 * 1024) return null;
    const encoded = data['content'].replace(/\s/g, '');
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded) return null;
    if (gitBlob(bytes) !== blob) return null;
    if (bytes.length !== effect.sizeBytes || digest(bytes) !== effect.contentDigest) {
      throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
    }
    return { kind: 'path_confirmed', providerRef: ATTACHMENT_BRANCH,
      path: effect.repositoryPath, blobSha: blob, commitSha: commit, observedAt: Date.now() };
  }

  async function reconcile(effect: AttachmentEffect, connection: RepositoryAccess, token: string,
    requester: Requester, connectionId: string): Promise<AttachmentEffect> {
    const rejectedImage = effect.state === 'failed' && effect.evidence?.providerRef === ATTACHMENT_REJECTED_IMAGE;
    if (effect.state !== 'uncertain' && effect.state !== 'in_flight' && !rejectedImage) return effect;
    const api = client(connection, token, requester, connectionId, responseLimit(effect.sizeBytes));
    try {
      await api.verifyRepository();
      if (effect.evidence?.providerRef === ATTACHMENT_CANDIDATE_IMAGE) {
        const candidate = effect.evidence;
        if (!candidate.commitSha || !candidate.blobSha) return effect;
        const found = await observe(effect, api, candidate.commitSha);
        if (!found) return effect;
        if (found.blobSha !== candidate.blobSha) throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
        return store.confirm(effect.id, found) ?? effect;
      }
      const head = await api.ref(ATTACHMENT_BRANCH);
      if (!head) return effect;
      if (rejectedImage) {
        if (await api.pathBlob(effect, head)) throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
        return store.releaseAfterAbsence(effect.id, {
          ...evidence(effect, 'path_absent'), providerRef: `${ATTACHMENT_BRANCH}@${head}`,
        }) ?? effect;
      }
      if (effect.evidence?.providerRef === ATTACHMENT_BRANCH_CREATE_PHASE) {
        if (await api.pathBlob(effect, head)) throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
        return store.releaseAfterBranchReady(effect.id, {
          ...evidence(effect, 'path_absent'), providerRef: `${ATTACHMENT_BRANCH_READY}${head}`,
        }) ?? effect;
      }
      const found = await observe(effect, api, head);
      return found ? store.confirm(effect.id, found) ?? effect : effect;
    } catch (error) {
      if (isEffectFailure(error)) throw error;
      if (error instanceof AttachmentValidationError) throw new ApiFailure(error.code, undefined, undefined, effect.id);
      throw providerFailure(error, effect.id);
    }
  }

  function retryRejectedBranch(effect: AttachmentEffect): AttachmentEffect {
    if (effect.state !== 'failed' || effect.evidence?.providerRef !== 'rejected:branch_create') return effect;
    try {
      return store.releaseRejectedBranch(effect.id) ?? effect;
    } catch (error) {
      if (error instanceof AttachmentValidationError) throw new ApiFailure(error.code, undefined, undefined, effect.id);
      throw error;
    }
  }

  async function uploadImpl(requester: Requester, connectionId: string, input: UploadInput): Promise<AttachmentUploadResponse> {
    if (!Value.Check(AttachmentUploadRequest, input)) throw new ApiFailure('INVALID_REQUEST');
    const bytes = Buffer.from(input.contentBase64, 'base64');
    if (bytes.toString('base64') !== input.contentBase64) throw new ApiFailure('INVALID_REQUEST');
    const valid = await validateAttachmentImage(bytes, input.mimeType);
    return withAccess(requester, connectionId, async ({ connection, token }) => {
      let effect = store.reserve({ userId: requester.id, connectionId, uploadBatchId: input.batchId, requestId: input.requestId,
        displayName: input.displayName, ...valid, host: connection.target.host, issueUrl: null });
      effect = retryRejectedBranch(effect);
      if (effect.state === 'confirmed') return receipt(effect, connection);
      if (effect.state === 'abandoned') throw effectFailure('ATTACHMENT_ABANDONED', effect.id);
      if (effect.state === 'uncertain' || effect.state === 'in_flight' ||
        effect.state === 'failed' && effect.evidence?.providerRef === ATTACHMENT_REJECTED_IMAGE) {
        effect = await reconcile(effect, connection, token, requester, connectionId);
        if (effect.state === 'confirmed') return receipt(effect, connection);
        if (effect.state !== 'reserved') throw effectFailure(effect.state === 'failed' ? 'ATTACHMENT_CONFLICT' : 'ATTACHMENT_UNCERTAIN', effect.id);
      }
      if (effect.state === 'failed') throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
      const api = client(connection, token, requester, connectionId, responseLimit(effect.sizeBytes));
      let head: string | null;
      let defaultHead: string | null = null;
      try {
        const repo = await api.verifyRepository();
        head = await api.ref(ATTACHMENT_BRANCH);
        if (!head) {
          if (effect.evidence?.providerRef?.startsWith(ATTACHMENT_BRANCH_READY)) {
            throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
          }
          if (typeof repo['default_branch'] !== 'string' || !repo['default_branch'] ||
            repo['default_branch'].split('/').some((part) => !part || part === '.' || part === '..')) throw new Error('Invalid default branch');
          defaultHead = await api.ref(repo['default_branch']);
          if (!defaultHead) throw new Error('Missing default ref');
        } else if (await api.pathBlob(effect, head)) {
          throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
        }
      } catch (error) {
        if (isEffectFailure(error)) throw error;
        throw providerFailure(error, effect.id);
      }
      effect = store.begin(effect.id, head ? 'image_write' : 'branch_create') ?? effect;
      if (effect.state !== 'in_flight') throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
      let pending = false;
      let verifying = false;
      try {
        if (!head) {
          pending = true;
          try {
            await api.request('/git/refs', 'POST', { ref: `refs/heads/${ATTACHMENT_BRANCH}`, sha: defaultHead });
          } catch (error) {
            if (!(error instanceof ProviderFailure && error.status === 422)) throw error;
          }
          pending = false;
          head = await api.ref(ATTACHMENT_BRANCH);
          if (!head) {
            store.fail(effect.id, evidence(effect, 'provider_unavailable'));
            throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
          }
          if (await api.pathBlob(effect, head)) {
            store.fail(effect.id, evidence(effect, 'provider_unavailable'));
            throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
          }
          effect = store.markImageWrite(effect.id) ?? effect;
          if (effect.evidence?.providerRef === ATTACHMENT_BRANCH_CREATE_PHASE) {
            throw new Error('Unable to record attachment write phase');
          }
        }
        pending = true;
        const result = object(await api.request(`/contents/${pathEncode(effect.repositoryPath)}`, 'PUT', {
          message: 'Add work-item attachment', content: input.contentBase64, branch: ATTACHMENT_BRANCH,
        }));
        verifying = true;
        const blob = object(result['content'])['sha'];
        const commit = object(result['commit'])['sha'];
        if (!sha(blob) || blob !== gitBlob(bytes) || !sha(commit)) throw new Error('Invalid GitHub write response');
        const candidate = store.recordCandidate(effect.id, blob, commit);
        if (!candidate) throw new Error('Unable to record attachment candidate');
        effect = candidate;
        const found = await observe(effect, api, commit);
        if (!found || found.blobSha !== blob) throw new Error('Attachment write could not be verified');
        const confirmed = store.confirm(effect.id, found);
        if (!confirmed) throw new Error('Unable to confirm attachment');
        return receipt(confirmed, connection);
      } catch (error) {
        if (isEffectFailure(error)) {
          store.uncertain(effect.id, evidence(effect, 'provider_unavailable'));
          throw error;
        }
        if (verifying) {
          store.uncertain(effect.id, evidence(effect, 'provider_unavailable'));
          if (error instanceof ApiFailure || error instanceof ProviderFailure) throw providerFailure(error, effect.id);
          throw effectFailure('ATTACHMENT_UNCERTAIN', effect.id);
        }
        if (pending && effect.evidence?.providerRef === ATTACHMENT_BRANCH_CREATE_PHASE && rejected(error)) {
          if (!store.rejectBranch(effect.id)) throw effectFailure('ATTACHMENT_UNCERTAIN', effect.id);
          store.releaseRejectedBranch(effect.id);
          throw providerFailure(error, effect.id);
        }
        if (pending && rejected(error)) {
          if (!store.rejectImage(effect.id)) throw effectFailure('ATTACHMENT_UNCERTAIN', effect.id);
          if (error instanceof ProviderFailure && (error.status === 409 || error.status === 422)) {
            throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
          }
          try {
            const failed = store.get(effect.id);
            if (failed) await reconcile(failed, connection, token, requester, connectionId);
          } catch (releaseError) {
            if (isEffectFailure(releaseError)) throw releaseError;
          }
          throw providerFailure(error, effect.id);
        }
        store.uncertain(effect.id, evidence(effect, 'provider_unavailable'));
        throw effectFailure('ATTACHMENT_UNCERTAIN', effect.id);
      }
    });
  }

  async function upload(requester: Requester, connectionId: string, input: UploadInput): Promise<AttachmentUploadResponse> {
    try {
      return await uploadImpl(requester, connectionId, input);
    } catch (error) {
      if (error instanceof AttachmentValidationError) throw new ApiFailure(error.code);
      if (error instanceof AttachmentRequestIdReuseError) throw new ApiFailure('REQUEST_ID_REUSED', undefined, undefined, error.effectId);
      throw error;
    }
  }

  async function recheck(requester: Requester, connectionId: string, effectId: string): Promise<AttachmentUploadResponse> {
    return withAccess(requester, connectionId, async ({ connection, token }) => {
      const current = retryRejectedBranch(owned(effectId, requester, connectionId, connection));
      const effect = await reconcile(current, connection, token, requester, connectionId);
      if (effect.state === 'confirmed') return receipt(effect, connection);
      if (effect.state === 'abandoned') throw effectFailure('ATTACHMENT_ABANDONED', effect.id);
      if (effect.state === 'reserved') throw effectFailure('ATTACHMENT_RETRYABLE', effect.id);
      if (effect.state === 'failed') throw effectFailure('ATTACHMENT_CONFLICT', effect.id);
      throw effectFailure('ATTACHMENT_UNCERTAIN', effect.id);
    });
  }

  async function cancel(requester: Requester, connectionId: string, effectId: string): Promise<void> {
    return withAccess(requester, connectionId, async ({ connection }) => {
      const effect = owned(effectId, requester, connectionId, connection);
      store.abandon(effect.id);
    });
  }

  async function preview(requester: Requester, connectionId: string, effectId: string):
    Promise<{ bytes: Buffer; mimeType: AttachmentMimeType }> {
    return withAccess(requester, connectionId, async ({ connection, token }) => {
      const effect = owned(effectId, requester, connectionId, connection);
      let validPath = false;
      try { validPath = effect.repositoryPath === createAttachmentPath(effect.id, effect.mimeType); } catch { /* Invalid receipt. */ }
      if (effect.state !== 'confirmed' || !validPath || !sha(effect.commitSha) || !sha(effect.blobSha) ||
        !Number.isSafeInteger(effect.sizeBytes) || effect.sizeBytes < 1 || effect.sizeBytes > ATTACHMENT_MAX_BYTES ||
        !/^[a-f0-9]{64}$/.test(effect.contentDigest)) throw new ApiFailure('NOT_FOUND');
      const encodedLength = Math.ceil(effect.sizeBytes / 3) * 4;
      const limit = responseLimit(effect.sizeBytes);
      const api = client(connection, token, requester, connectionId, limit, limit);
      try {
        await api.verifyRepository();
        const pathSha = await api.pathBlob(effect, effect.commitSha);
        if (pathSha !== effect.blobSha) throw new ApiFailure('PROVIDER_ERROR');
        const data = object(await api.request(`/git/blobs/${effect.blobSha}`));
        if (data['sha'] !== effect.blobSha || data['size'] !== effect.sizeBytes ||
          data['encoding'] !== 'base64' || typeof data['content'] !== 'string' ||
          /[^A-Za-z0-9+/=\r\n]/.test(data['content'])) throw new ApiFailure('PROVIDER_ERROR');
        const encoded = data['content'].replace(/[\r\n]/g, '');
        if (encoded.length !== encodedLength) throw new ApiFailure('PROVIDER_ERROR');
        const bytes = Buffer.from(encoded, 'base64');
        if (bytes.toString('base64') !== encoded || bytes.length !== effect.sizeBytes ||
          gitBlob(bytes) !== effect.blobSha || digest(bytes) !== effect.contentDigest) throw new ApiFailure('PROVIDER_ERROR');
        const valid = await validateAttachmentImage(bytes, effect.mimeType);
        return { bytes, mimeType: valid.mimeType };
      } catch (error) {
        if (error instanceof AttachmentValidationError) throw new ApiFailure('PROVIDER_ERROR');
        throw providerFailure(error, effect.id);
      }
    });
  }
  return { upload, recheck, cancel, preview };
}
