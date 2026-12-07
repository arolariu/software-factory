import { createHash } from 'node:crypto';
import SQLite from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { ATTACHMENT_BRANCH, ATTACHMENT_MAX_BYTES } from '../../shared/attachments.js';
import { ApiFailure } from '../http/problems.js';
import { migrate } from '../persistence/migrations.js';
import { createAttachmentEffectStore } from './attachment-effects.js';
import { createAttachmentGitHubService } from './attachment-github.js';
import type { RepositoryAccess } from './provider.js';

vi.mock('node:timers/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  setTimeout: async () => undefined,
}));

const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const input = { requestId: 'request', batchId: 'batch', displayName: 'screen.png', mimeType: 'image/png' as const,
  contentBase64: image.toString('base64') };
const head = 'a'.repeat(40);
const commit = 'b'.repeat(40);
const blob = (bytes: Buffer) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const connection: RepositoryAccess = { id: 'conn', repoId: 'repo', generation: 1, grantId: 'grant',
  provider: 'github', repositoryId: '7', scope: 'org',
  target: { host: 'github.com', scope: 'org', name: 'repo', project: null } };
const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function fixture() {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys=ON');
  migrate(db);
  db.exec(`INSERT INTO users VALUES ('alice'),('bob');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','alice','github','github.com','1');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','org','7','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('conn','repo','alice','identity',1);`);
  const store = createAttachmentEffectStore(db);
  const requests: { method: string; url: string; body: Record<string, unknown> }[] = [];
  const files = new Map<string, Buffer>();
  const server = { branch: true, mode: 'ok' as 'ok' | 'timeout' | 'rejected' | 'bad-response' |
    'verification-missing' | 'verification-mismatch' | 'conflict-409' | 'conflict-422' | 'rate-limit', calls: 0 };
  const fetcher: typeof fetch = async (url, init) => {
    const parsed = new URL(String(url));
    const path = parsed.pathname.replace('/repos/org/repo', '');
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    requests.push({ method, url: String(url), body });
    const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
    if (path === '') return response({ id: 7, default_branch: 'main' });
    if (path === '/git/ref/heads/main') return response({ object: { sha: head } });
    if (path === `/git/ref/heads/${ATTACHMENT_BRANCH}`) return server.branch
      ? response({ object: { sha: files.size ? commit : head } }) : response({}, 404);
    if (path === '/git/refs' && method === 'POST') { server.branch = true; return response({ ref: body['ref'] }, 201); }
    if (path.startsWith('/contents/')) {
      const file = decodeURIComponent(path.slice('/contents/'.length));
      if (method === 'GET') {
        const bytes = files.get(file);
        if (!bytes) return response({}, 404);
        const object = new Headers(init?.headers).get('accept') === 'application/vnd.github.object+json';
        if (bytes.length > 1024 * 1024 && !object) return response({ message: 'Unsupported media type' }, 403);
        return response({ type: 'file', name: file.split('/').at(-1), path: file, sha: blob(bytes), size: bytes.length,
          encoding: bytes.length > 1024 * 1024 ? 'none' : 'base64',
          content: bytes.length > 1024 * 1024 ? '' : bytes.toString('base64') });
      }
      server.calls++;
      if (server.mode === 'rejected') return response({}, 403);
      if (server.mode === 'conflict-409') return response({}, 409);
      if (server.mode === 'conflict-422') return response({}, 422);
      if (server.mode === 'rate-limit') return new Response('{}', { status: 429, headers: { 'retry-after': '7' } });
      if (server.mode === 'timeout') throw new Error('network');
      const submitted = Buffer.from(String(body['content']), 'base64');
      if (server.mode !== 'verification-missing') {
        files.set(file, server.mode === 'verification-mismatch' ? Buffer.from('different') : submitted);
      }
      return response(server.mode === 'bad-response' ? {} : { content: { sha: blob(submitted) }, commit: { sha: commit } }, 201);
    }
    if (path.startsWith('/git/blobs/')) {
      const bytes = [...files.values()].find((item) => blob(item) === path.slice('/git/blobs/'.length));
      return bytes ? response({ sha: blob(bytes), size: bytes.length, encoding: 'base64', content: bytes.toString('base64') }) : response({}, 404);
    }
    return response({}, 404);
  };
  const resolve = async (requester: { id: string }, id: string) => {
    if (requester.id !== 'alice' || id !== 'conn') throw new Error('not found');
    return { connection, token: 'example' };
  };
  const service = createAttachmentGitHubService({ store, resolve, fetcher });
  return { db, store, requests, files, server, service, resolve, fetcher };
}
const alice = { id: 'alice' };

it('previews only the owned confirmed receipt at its pinned path and commit using the owner grant', async () => {
  const { service, requests, fetcher, store, resolve } = fixture();
  const result = await service.upload(alice, 'conn', input);
  const effect = store.get(result.id)!;
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const previewService = createAttachmentGitHubService({ store, resolve, fetcher: async (url, init) => {
    calls.push({ url: String(url), init });
    return fetcher(url, init);
  } });
  expect(await previewService.preview(alice, 'conn', result.id)).toEqual({ bytes: image, mimeType: 'image/png' });
  expect(calls.map(({ url }) => url)).toEqual([
    'https://api.github.com/repos/org/repo',
    `https://api.github.com/repos/org/repo/contents/${effect.repositoryPath}?ref=${commit}`,
    `https://api.github.com/repos/org/repo/git/blobs/${effect.blobSha}`,
  ]);
  expect(calls.every(({ init }) => init?.method === 'GET' && init.redirect === 'manual' &&
    new Headers(init.headers).get('authorization') === ['Bearer', 'example'].join(' '))).toBe(true);
  expect(calls.map(({ init }) => new Headers(init?.headers).get('accept'))).toEqual([
    'application/vnd.github+json', 'application/vnd.github.object+json', 'application/vnd.github+json',
  ]);
  expect(requests.some(({ method }) => method === 'PUT')).toBe(true);
});

function gifOfSize(size: number) {
  const gif = Buffer.alloc(size);
  const base = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAkQBADs=', 'base64');
  gif.set(base.subarray(0, -1), 0);
  let offset = base.length - 1;
  gif.set([0x21, 0xfe], offset);
  offset += 2;
  let remaining = gif.length - offset - 2;
  while (remaining >= 256) { gif[offset++] = 255; offset += 255; remaining -= 256; }
  if (remaining > 0) { gif[offset++] = remaining - 1; offset += remaining - 1; }
  gif[offset++] = 0;
  gif[offset] = 0x3b;
  return gif;
}

it('verifies and previews a large image using the pinned content object and exact blob', async () => {
  const { store, resolve, fetcher } = fixture();
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const service = createAttachmentGitHubService({ store, resolve, fetcher: async (url, init) => {
    calls.push({ url: String(url), init });
    return fetcher(url, init);
  } });
  const gif = gifOfSize(1024 * 1024 + 257);
  const result = await service.upload(alice, 'conn', {
    ...input, mimeType: 'image/gif', contentBase64: gif.toString('base64'),
  });
  const effect = store.get(result.id)!;
  expect(effect).toMatchObject({ state: 'confirmed', commitSha: commit, blobSha: blob(gif) });
  const pinned = `https://api.github.com/repos/org/repo/contents/${effect.repositoryPath}?ref=${commit}`;
  const blobUrl = `https://api.github.com/repos/org/repo/git/blobs/${blob(gif)}`;
  expect(await service.preview(alice, 'conn', result.id)).toEqual({ bytes: gif, mimeType: 'image/gif' });
  expect(calls.filter(({ url }) => url === pinned)).toHaveLength(2);
  expect(calls.filter(({ url }) => url === blobUrl)).toHaveLength(2);
  expect(calls.filter(({ url }) => url.includes('/contents/') && url.includes('?ref='))
    .every(({ init }) => new Headers(init?.headers).get('accept') === 'application/vnd.github.object+json')).toBe(true);
  expect(calls.every(({ url, init }) => new URL(url).origin === 'https://api.github.com' &&
    !url.includes('example') && init?.redirect === 'manual' &&
    new Headers(init.headers).get('authorization') === ['Bearer', 'example'].join(' '))).toBe(true);
  expect(JSON.stringify(result)).not.toContain('example');
});

it.each(['/contents/', '/git/blobs/'] as const)('does not follow a redirect from %s during preview', async (target) => {
  const { service, store, resolve, fetcher } = fixture();
  const result = await service.upload(alice, 'conn', input);
  const urls: string[] = [];
  const previewService = createAttachmentGitHubService({ store, resolve, fetcher: async (url, init) => {
    urls.push(String(url));
    if (String(url).includes(target)) {
      expect(init?.redirect).toBe('manual');
      return new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/image' } });
    }
    return fetcher(url, init);
  } });
  await expect(previewService.preview(alice, 'conn', result.id))
    .rejects.toMatchObject({ code: 'NOT_FOUND', message: 'NOT_FOUND' });
  expect(urls.every((url) => new URL(url).origin === 'https://api.github.com' && !url.includes('example'))).toBe(true);
  expect(urls.at(-1)).toContain(target);
});

it.each(['content-length', 'stream'] as const)('bounds content responses on preview and upload: %s', async (kind) => {
  const { service, store, resolve, fetcher, server } = fixture();
  const result = await service.upload(alice, 'conn', input);
  server.mode = 'bad-response';
  let uncertainId = '';
  try { await service.upload(alice, 'conn', { ...input, requestId: 'uncertain' }); } catch (error) {
    uncertainId = (error as ApiFailure).existingId ?? '';
  }
  expect(store.get(uncertainId)?.state).toBe('uncertain');
  let cancelled = false;
  const oversized: typeof fetch = async (url, init) => {
    if (init?.method === 'GET' && String(url).includes('/contents/')) {
      if (kind === 'content-length') return new Response('small', { headers: { 'content-length': '1000000' } });
      return new Response(new ReadableStream({
        pull(controller) { controller.enqueue(new Uint8Array(100_000)); },
        cancel() { cancelled = true; },
      }));
    }
    return fetcher(url, init);
  };
  const bounded = createAttachmentGitHubService({ store, resolve, fetcher: oversized });
  await expect(bounded.preview(alice, 'conn', result.id)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  await expect(bounded.upload(alice, 'conn', { ...input, requestId: 'another' }))
    .rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  await expect(bounded.recheck(alice, 'conn', uncertainId)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  if (kind === 'stream') expect(cancelled).toBe(true);
});

it('does not apply the preview response cap to other upload or recheck responses', async () => {
  const { store, resolve, fetcher, server } = fixture();
  const largeMetadata: typeof fetch = async (url, init) => new URL(String(url)).pathname === '/repos/org/repo'
    ? Response.json({ id: 7, default_branch: 'main', description: 'x'.repeat(100_000) })
    : fetcher(url, init);
  const service = createAttachmentGitHubService({ store, resolve, fetcher: largeMetadata });
  const confirmed = await service.upload(alice, 'conn', input);
  server.mode = 'bad-response';
  let id = '';
  try { await service.upload(alice, 'conn', { ...input, requestId: 'uncertain' }); } catch (error) {
    id = (error as ApiFailure).existingId ?? '';
  }
  expect(store.get(id)?.state).toBe('uncertain');
  expect((await service.recheck(alice, 'conn', id)).id).toBe(id);
  await expect(service.preview(alice, 'conn', confirmed.id)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
});

it('rejects unknown, foreign, unconfirmed, malformed, and inaccessible receipts before provider access', async () => {
  const { service, store, requests, fetcher, resolve } = fixture();
  const result = await service.upload(alice, 'conn', input);
  requests.length = 0;
  await expect(service.preview(alice, 'conn', 'unknown')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  const effect = store.get(result.id)!;
  for (const change of [
    { userId: 'bob' }, { connectionId: 'other' }, { host: 'tenant.ghe.com' }, { state: 'uncertain' },
    { repositoryPath: '../other' }, { blobSha: 'invalid' }, { commitSha: 'invalid' },
    { sizeBytes: ATTACHMENT_MAX_BYTES + 1 },
  ]) {
    const modified = { ...store, get: () => ({ ...effect, ...change }) } as typeof store;
    await expect(createAttachmentGitHubService({ store: modified, resolve, fetcher }).preview(alice, 'conn', result.id))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
  }
  await expect(service.preview({ id: 'bob' }, 'conn', result.id)).rejects.toThrow();
  await expect(service.preview(alice, 'other', result.id)).rejects.toThrow();
  expect(requests).toHaveLength(0);
});

it('accepts GitHub line-wrapped base64 but rejects a receipt with a mismatched declared image type', async () => {
  const { service, store, resolve, fetcher } = fixture();
  const result = await service.upload(alice, 'conn', input);
  const effect = store.get(result.id)!;
  const wrapped: typeof fetch = async (url, init) => String(url).includes('/git/blobs/')
    ? Response.json({ sha: effect.blobSha, size: image.length, encoding: 'base64',
      content: input.contentBase64.replace(/(.{20})/g, '$1\n') })
    : fetcher(url, init);
  expect(await createAttachmentGitHubService({ store, resolve, fetcher: wrapped }).preview(alice, 'conn', result.id))
    .toEqual({ bytes: image, mimeType: 'image/png' });
  const fakeStore = { ...store, get: () => ({ ...effect, mimeType: 'image/jpeg' as const,
    repositoryPath: effect.repositoryPath.replace(/\.png$/, '.jpg') }) };
  await expect(createAttachmentGitHubService({ store: fakeStore, resolve, fetcher: async (url, init) => {
    if (String(url).includes('/contents/')) return Response.json({ type: 'file', sha: effect.blobSha });
    return wrapped(url, init);
  } }).preview(alice, 'conn', result.id)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
});

it.each(['repo', 'path', 'blob-sha', 'provider-size', 'base64', 'size', 'digest', 'invalid-image', 'redirect', 'oversize'] as const)(
  'fails closed when preview provider evidence is invalid: %s', async (scenario) => {
    const { service, store, resolve, fetcher } = fixture();
    const result = await service.upload(alice, 'conn', input);
    const original = store.get(result.id)!;
    const badImage = Buffer.from('not an image');
    const modified = scenario === 'digest' ? { ...original, contentDigest: 'a'.repeat(64) }
      : scenario === 'size' ? { ...original, sizeBytes: original.sizeBytes + 1 }
      : scenario === 'invalid-image' ? { ...original, sizeBytes: badImage.length,
        contentDigest: createHash('sha256').update(badImage).digest('hex'), blobSha: blob(badImage) } : original;
    const fakeStore = { ...store, get: () => modified };
    const fakeFetch: typeof fetch = async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (scenario === 'redirect') return new Response(null, { status: 302, headers: { location: 'https://evil.example/' } });
      if (scenario === 'oversize') return new Response('x'.repeat(100_000));
      if (scenario === 'repo' && path.endsWith('/repos/org/repo')) return Response.json({ id: 8 });
      if (path.includes('/contents/')) {
        if (scenario === 'path') return Response.json({ type: 'file', sha: 'f'.repeat(40) });
        if (scenario === 'invalid-image') return Response.json({ type: 'file', sha: blob(badImage) });
      }
      if (path.includes('/git/blobs/')) {
        if (scenario === 'blob-sha') return Response.json({ sha: 'f'.repeat(40), size: image.length, encoding: 'base64', content: input.contentBase64 });
        if (scenario === 'provider-size') return Response.json({ sha: original.blobSha, size: image.length + 1,
          encoding: 'base64', content: input.contentBase64 });
        if (scenario === 'base64') return Response.json({ sha: original.blobSha, size: image.length, encoding: 'base64',
          content: input.contentBase64.slice(0, -2) + 'J=' });
        if (scenario === 'invalid-image') return Response.json({ sha: blob(badImage), size: badImage.length,
          encoding: 'base64', content: badImage.toString('base64') });
      }
      return fetcher(url, init);
    };
    const previewService = createAttachmentGitHubService({ store: fakeStore, resolve, fetcher: fakeFetch });
    await expect(previewService.preview(alice, 'conn', result.id)).rejects.toBeInstanceOf(ApiFailure);
  });

it('uploads and verifies a maximum-size image without overflowing the base64 parser', async () => {
  const { service } = fixture();
  const gif = gifOfSize(ATTACHMENT_MAX_BYTES);
  const result = await service.upload(alice, 'conn', {
    ...input, mimeType: 'image/gif', contentBase64: gif.toString('base64'),
  });
  expect(result.sizeBytes).toBe(ATTACHMENT_MAX_BYTES);
});

it('rejects noncanonical upload and provider base64 rather than accepting decoded aliases', async () => {
  const { service, store, resolve, fetcher } = fixture();
  const noncanonical = input.contentBase64.slice(0, -2) + 'J=';
  expect(Buffer.from(noncanonical, 'base64')).toEqual(image);
  await expect(service.upload(alice, 'conn', { ...input, contentBase64: noncanonical }))
    .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  const malformed: typeof fetch = async (url, init) => {
    if (String(url).includes('/git/blobs/')) {
      return Response.json({ encoding: 'base64', content: noncanonical });
    }
    return fetcher(url, init);
  };
  const other = createAttachmentGitHubService({ store, resolve, fetcher: malformed });
  await expect(other.upload(alice, 'conn', input)).rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });
});

it('creates a branch without resetting history, commits once, and returns pinned URLs', async () => {
  const { service, server, requests, store } = fixture();
  server.branch = false;
  const result = await service.upload(alice, 'conn', input);
  expect(result).toMatchObject({ url: expect.stringMatching(new RegExp(`/raw/${commit}/.*\\.png$`)),
    previewUrl: `/api/connections/conn/attachments/${result.id}/preview`, sizeBytes: image.length });
  expect(await service.upload(alice, 'conn', input)).toEqual(result);
  expect(requests.filter((r) => r.method === 'POST')).toEqual([expect.objectContaining({
    body: { ref: `refs/heads/${ATTACHMENT_BRANCH}`, sha: head },
  })]);
  expect(requests.filter((r) => r.method === 'PUT')).toHaveLength(1);
  const effect = store.get(result.id)!;
  expect(effect).toMatchObject({
    state: 'confirmed', repositoryPath: `.software-factory/attachments/${result.id}.png`,
    blobSha: blob(image), commitSha: commit,
    evidence: { kind: 'path_confirmed', path: effect.repositoryPath, blobSha: blob(image), commitSha: commit },
  });
  expect(requests.find((r) => r.method === 'PUT')).toMatchObject({
    url: `https://api.github.com/repos/org/repo/contents/${effect.repositoryPath}`,
    body: { branch: ATTACHMENT_BRANCH },
  });
  expect(requests.some((r) => r.method === 'GET' && r.url.includes(`/contents/`) && r.url.endsWith(`?ref=${commit}`))).toBe(true);
  expect(requests.some((r) => r.method === 'GET' && r.url.endsWith(`/git/blobs/${blob(image)}`))).toBe(true);
  expect(requests.some((r) => r.method === 'PATCH' || r.method === 'DELETE')).toBe(false);
});

it('uses the connected Enterprise host for API requests and the pinned image URL', async () => {
  const { store, fetcher, requests } = fixture();
  const enterprise = { ...connection, target: { ...connection.target, host: 'tenant.ghe.com' } };
  const service = createAttachmentGitHubService({ store, fetcher,
    resolve: async () => ({ connection: enterprise, token: 'example' }) });
  const result = await service.upload(alice, 'conn', input);
  expect(result.url).toBe(`https://tenant.ghe.com/org/repo/raw/${commit}/.software-factory/attachments/${result.id}.png`);
  expect(requests.every(({ url }) => new URL(url).origin === 'https://api.tenant.ghe.com')).toBe(true);
});

it('rejects spoofed images and MIME mismatches before making provider requests', async () => {
  const { service, requests } = fixture();
  await expect(service.upload(alice, 'conn', { ...input, mimeType: 'image/jpeg' }))
    .rejects.toMatchObject({ code: 'ATTACHMENT_TYPE_MISMATCH' });
  await expect(service.upload(alice, 'conn', {
    ...input, contentBase64: Buffer.from('<svg></svg>').toString('base64'),
  })).rejects.toMatchObject({ code: 'ATTACHMENT_INVALID_IMAGE' });
  expect(requests).toHaveLength(0);
});

it('rejects a denied connection before reserving or contacting the provider', async () => {
  const { store, fetcher, requests, db } = fixture();
  const service = createAttachmentGitHubService({ store, fetcher, resolve: async () => {
    throw new ApiFailure('ACCESS_DENIED');
  } });
  await expect(service.upload(alice, 'conn', input)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(requests).toHaveLength(0);
  expect(db.prepare('SELECT count(*) AS count FROM attachment_effects').get()).toEqual({ count: 0 });
});

it.each([
  ['verification-missing', 'ATTACHMENT_UNCERTAIN'],
  ['verification-mismatch', 'ATTACHMENT_CONFLICT'],
] as const)('does not confirm a PUT when exact committed content is %s', async (mode, code) => {
  const { service, server, store } = fixture();
  server.mode = mode;
  let id = '';
  try { await service.upload(alice, 'conn', input); } catch (error) {
    expect(error).toBeInstanceOf(ApiFailure);
    expect(error).toMatchObject({ code });
    id = (error as ApiFailure).existingId ?? '';
  }
  expect(id).not.toBe('');
  expect(store.get(id)?.state).toBe('uncertain');
  await expect(service.recheck(alice, 'conn', id)).rejects.toMatchObject({ code });
  expect(server.calls).toBe(1);
});

it('keeps a successful PUT uncertain if verification is unavailable', async () => {
  const { server, store, resolve, fetcher } = fixture();
  const unavailable: typeof fetch = async (url, init) => {
    if (init?.method === 'GET' && String(url).includes('/contents/') && String(url).endsWith(`?ref=${commit}`)) {
      return new Response('{}', { status: 503 });
    }
    return fetcher(url, init);
  };
  const service = createAttachmentGitHubService({ store, resolve, fetcher: unavailable });
  let id = '';
  try { await service.upload(alice, 'conn', input); } catch (error) {
    expect(error).toMatchObject({ code: 'PROVIDER_ERROR' });
    id = (error as ApiFailure).existingId ?? '';
  }
  expect(id).not.toBe('');
  expect(store.get(id)?.state).toBe('uncertain');
  await expect(service.recheck(alice, 'conn', id)).rejects.toMatchObject({ code: 'PROVIDER_ERROR', existingId: id });
  expect(server.calls).toBe(1);
});

it('keeps lost writes uncertain even after a missing path and reconciles late matching content', async () => {
  const { service, server, store, files } = fixture();
  server.mode = 'timeout';
  let id = '';
  try { await service.upload(alice, 'conn', input); } catch (error) {
    expect(error).toBeInstanceOf(ApiFailure);
    id = (error as ApiFailure).existingId ?? '';
  }
  expect(id).not.toBe('');
  await expect(service.recheck(alice, 'conn', id)).rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN', existingId: id });
  await expect(service.recheck(alice, 'conn', id)).rejects.toMatchObject({
    code: 'ATTACHMENT_UNCERTAIN', existingId: id,
  });
  await expect(service.recheck(alice, 'conn', id)).rejects.toBeInstanceOf(ApiFailure);
  await expect(service.upload(alice, 'conn', input)).rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN', existingId: id });
  expect(server.calls).toBe(1);
  const path = store.get(id)!.repositoryPath;
  files.set(path, Buffer.from('different'));
  await expect(service.recheck(alice, 'conn', id)).rejects.toMatchObject({ code: 'ATTACHMENT_CONFLICT' });
  expect(store.get(id)?.state).toBe('uncertain');
  files.set(path, image);
  expect(await service.recheck(alice, 'conn', id)).toMatchObject({ id, url: expect.stringContaining(`/raw/${commit}/`) });
  expect(server.calls).toBe(1);
});

it('treats a malformed success as uncertain and reconciles instead of repeating', async () => {
  const { service, server } = fixture();
  server.mode = 'bad-response';
  let id = '';
  try { await service.upload(alice, 'conn', input); } catch (error) { id = (error as ApiFailure).existingId ?? ''; }
  expect((await service.recheck(alice, 'conn', id)).id).toBe(id);
  expect(server.calls).toBe(1);
});

it('permits bounded retries only after a definitive rejection', async () => {
  const { service, server, store } = fixture();
  server.mode = 'rejected';
  let id = '';
  for (let n = 0; n < 3; n++) {
    try { await service.upload(alice, 'conn', input); } catch (error) {
      expect(error).toMatchObject({ code: 'ACCESS_DENIED' });
      id = (error as ApiFailure).existingId ?? '';
    }
  }
  expect(store.get(id)).toMatchObject({ state: 'failed', attempts: 3 });
  await expect(service.upload(alice, 'conn', input)).rejects.toMatchObject({ code: 'ATTACHMENT_CONFLICT' });
  expect(server.calls).toBe(3);
});

it.each(['conflict-409', 'conflict-422'] as const)('rechecks a rejected %s write before retrying', async (mode) => {
  const { service, server, store, requests, files } = fixture();
  server.mode = mode;
  let id = '';
  try { await service.upload(alice, 'conn', input); } catch (error) {
    expect(error).toMatchObject({ code: 'ATTACHMENT_CONFLICT' });
    id = (error as ApiFailure).existingId ?? '';
  }
  expect(id).not.toBe('');
  expect(store.get(id)).toMatchObject({ state: 'failed', attempts: 1, evidence: { providerRef: 'rejected:image_write' } });
  expect(requests.filter((r) => r.method === 'GET' && r.url.includes('/contents/'))).toHaveLength(1);
  files.set(store.get(id)!.repositoryPath, image);
  await expect(service.recheck(alice, 'conn', id)).rejects.toMatchObject({ code: 'ATTACHMENT_CONFLICT' });
  expect(store.get(id)?.state).toBe('failed');
  files.clear();
  await expect(service.recheck(alice, 'conn', id)).rejects.toMatchObject({ code: 'ATTACHMENT_RETRYABLE' });
  expect(server.calls).toBe(1);
  server.mode = 'ok';
  expect((await service.upload(alice, 'conn', input)).id).toBe(id);
  expect(server.calls).toBe(2);
});

it.each([
  ['rate-limit', 'RATE_LIMITED', 429],
  ['rejected', 'ACCESS_DENIED', 503],
] as const)('recovers a %s image write (%s) after an unavailable absence read (%i) and restart', async (mode, code, status) => {
  const { db, store, server, resolve, fetcher } = fixture();
  server.mode = mode;
  let blocked = true;
  const failingRead: typeof fetch = async (url, init) => {
    if (blocked && server.calls > 0 && init?.method === 'GET' && String(url).includes('/git/ref/')) {
      return new Response('{}', { status });
    }
    return fetcher(url, init);
  };
  const service = createAttachmentGitHubService({ store, resolve, fetcher: failingRead });
  let id = '';
  try { await service.upload(alice, 'conn', input); } catch (error) {
    expect(error).toMatchObject({ code });
    id = (error as ApiFailure).existingId ?? '';
  }
  expect(id).not.toBe('');
  expect(store.get(id)).toMatchObject({ state: 'failed', evidence: { providerRef: 'rejected:image_write' } });
  const recoveredStore = createAttachmentEffectStore(db);
  expect(recoveredStore.recoverInterrupted()).toBe(0);
  const recovered = createAttachmentGitHubService({ store: recoveredStore, resolve, fetcher: failingRead });
  await expect(recovered.recheck(alice, 'conn', id)).rejects.toMatchObject({
    code: status === 429 ? 'RATE_LIMITED' : 'PROVIDER_ERROR', existingId: id,
  });
  expect(server.calls).toBe(1);
  blocked = false;
  server.mode = 'ok';
  expect((await recovered.upload(alice, 'conn', input)).id).toBe(id);
  expect(server.calls).toBe(2);
});

it('retains a rejected image if the branch disappears or batch capacity is exhausted', async () => {
  const { service, server, store } = fixture();
  server.mode = 'conflict-409';
  let id = '';
  try { await service.upload(alice, 'conn', input); } catch (error) { id = (error as ApiFailure).existingId ?? ''; }
  server.branch = false;
  await expect(service.recheck(alice, 'conn', id)).rejects.toMatchObject({ code: 'ATTACHMENT_CONFLICT' });
  expect(server.calls).toBe(1);
  server.branch = true;
  const original = store.get(id)!;
  for (let n = 0; n < 10; n++) store.reserve({ ...original, requestId: `other-${n}` });
  await expect(service.recheck(alice, 'conn', id)).rejects.toMatchObject({ code: 'ATTACHMENT_COUNT_EXCEEDED', existingId: id });
  expect(store.get(id)?.state).toBe('failed');
  expect(server.calls).toBe(1);
});

it('does not release conflicts after the third image write attempt', async () => {
  const { service, server, store } = fixture();
  server.mode = 'conflict-422';
  let id = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try { await service.upload(alice, 'conn', input); } catch (error) {
      expect(error).toMatchObject({ code: 'ATTACHMENT_CONFLICT' });
      id = (error as ApiFailure).existingId ?? '';
    }
    await expect(service.recheck(alice, 'conn', id)).rejects.toMatchObject({
      code: attempt < 3 ? 'ATTACHMENT_RETRYABLE' : 'ATTACHMENT_CONFLICT',
    });
  }
  await expect(service.upload(alice, 'conn', input)).rejects.toMatchObject({ code: 'ATTACHMENT_CONFLICT' });
  expect(store.get(id)).toMatchObject({ state: 'failed', attempts: 3 });
  expect(server.calls).toBe(3);
});

it('does not fall back to branch head or retry when candidate commit content is missing', async () => {
  const { service, server, store, files } = fixture();
  server.mode = 'verification-missing';
  let id = '';
  try { await service.upload(alice, 'conn', input); } catch (error) { id = (error as ApiFailure).existingId ?? ''; }
  expect(store.get(id)?.evidence).toMatchObject({ providerRef: 'candidate:image_write', commitSha: commit });
  // The branch now has the image, but the original candidate commit remains unavailable.
  files.set(store.get(id)!.repositoryPath, image);
  const noCandidate: typeof fetch = async (url, init) => {
    if (init?.method === 'GET' && String(url).includes('/contents/') && String(url).endsWith(`?ref=${commit}`)) {
      return new Response('{}', { status: 404 });
    }
    throw new Error('unexpected branch read');
  };
  const recovered = createAttachmentGitHubService({ store, resolve: async () => ({ connection, token: 'example' }),
    fetcher: async (url, init) => String(url).endsWith('/repos/org/repo')
      ? Response.json({ id: 7 }) : noCandidate(url, init) });
  await expect(recovered.recheck(alice, 'conn', id)).rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });
  await expect(recovered.upload(alice, 'conn', input)).rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });
  expect(server.calls).toBe(1);
});

it('rejects a recheck when the verified blob differs from the persisted candidate SHA', async () => {
  const { service, store, files, server } = fixture();
  const effect = store.reserve({ userId: 'alice', connectionId: 'conn', uploadBatchId: input.batchId,
    requestId: input.requestId, displayName: input.displayName, mimeType: input.mimeType, sizeBytes: image.length,
    contentDigest: createHash('sha256').update(image).digest('hex'), host: 'github.com', issueUrl: null });
  store.begin(effect.id);
  store.recordCandidate(effect.id, 'd'.repeat(40), commit);
  store.uncertain(effect.id, { kind: 'provider_unavailable', providerRef: null, path: null,
    blobSha: null, commitSha: null, observedAt: Date.now() });
  files.set(effect.repositoryPath, image);
  await expect(service.recheck(alice, 'conn', effect.id)).rejects.toMatchObject({ code: 'ATTACHMENT_CONFLICT' });
  expect(store.get(effect.id)).toMatchObject({ state: 'uncertain', evidence: {
    providerRef: 'candidate:image_write', blobSha: 'd'.repeat(40), commitSha: commit,
  } });
  expect(server.calls).toBe(0);
});

it.each(['deleted', 'changed'] as const)('verifies a persisted candidate commit after restart when the branch is %s', async (change) => {
  const { db, store, server, resolve, fetcher, requests, files } = fixture();
  let blockVerification = true;
  const immutable: typeof fetch = async (url, init) => {
    const address = String(url);
    if (init?.method === 'GET' && address.includes('/contents/') && address.endsWith(`?ref=${commit}`)) {
      if (blockVerification) return new Response('{}', { status: 503 });
      return Response.json({ type: 'file', sha: blob(image) });
    }
    if (init?.method === 'GET' && address.endsWith(`/git/blobs/${blob(image)}`)) {
      return Response.json({ encoding: 'base64', content: image.toString('base64') });
    }
    return fetcher(url, init);
  };
  // Simulate process loss after candidate persistence and before the uncertainty transition.
  const interrupted = createAttachmentGitHubService({ store: { ...store, uncertain: () => undefined }, resolve, fetcher: immutable });
  let id = '';
  try { await interrupted.upload(alice, 'conn', input); } catch (error) { id = (error as ApiFailure).existingId ?? ''; }
  expect(id).not.toBe('');
  expect(store.get(id)).toMatchObject({ state: 'in_flight', evidence: {
    providerRef: 'candidate:image_write', blobSha: blob(image), commitSha: commit,
  } });
  if (change === 'deleted') server.branch = false;
  else files.set(store.get(id)!.repositoryPath, Buffer.from('different'));
  const recoveredStore = createAttachmentEffectStore(db);
  expect(recoveredStore.recoverInterrupted()).toBe(1);
  const recovered = createAttachmentGitHubService({ store: recoveredStore, resolve, fetcher: immutable });
  blockVerification = false;
  expect(await recovered.recheck(alice, 'conn', id)).toMatchObject({ id, url: expect.stringContaining(`/raw/${commit}/`) });
  expect(recoveredStore.get(id)).toMatchObject({ state: 'confirmed', commitSha: commit, blobSha: blob(image) });
  expect(server.calls).toBe(1);
  expect(requests.filter((r) => r.method === 'PUT')).toHaveLength(1);
});

it('preserves rate-limit errors and their retry time for a rejected write', async () => {
  const { service, server, store } = fixture();
  server.mode = 'rate-limit';
  let id = '';
  try { await service.upload(alice, 'conn', input); } catch (error) {
    expect(error).toBeInstanceOf(ApiFailure);
    expect(error).toMatchObject({ code: 'RATE_LIMITED', retryAfter: 7 });
    id = (error as ApiFailure).existingId ?? '';
  }
  expect(id).not.toBe('');
  expect(store.get(id)).toMatchObject({ state: 'reserved', attempts: 1,
    evidence: { kind: 'path_absent', path: store.get(id)?.repositoryPath } });
  server.mode = 'ok';
  expect((await service.upload(alice, 'conn', input)).id).toBe(id);
});

it('preserves typed read failures and never treats them as path absence', async () => {
  const { store, resolve, fetcher } = fixture();
  const rateLimited: typeof fetch = async (url, init) => {
    if (init?.method === 'GET' && String(url).includes('/git/ref/')) {
      return new Response('{}', { status: 429, headers: { 'retry-after': '5' } });
    }
    return fetcher(url, init);
  };
  const service = createAttachmentGitHubService({ store, resolve, fetcher: rateLimited });
  let id = '';
  try { await service.upload(alice, 'conn', input); } catch (error) {
    expect(error).toBeInstanceOf(ApiFailure);
    expect(error).toMatchObject({ code: 'RATE_LIMITED', retryAfter: 5 });
    id = (error as ApiFailure).existingId ?? '';
  }
  expect(id).not.toBe('');
  expect(store.get(id)).toMatchObject({ state: 'reserved', attempts: 0, evidence: null });
});

it('serializes multiple service instances and enforces batch count', async () => {
  const { service, store, resolve, fetcher, server } = fixture();
  const other = createAttachmentGitHubService({ store, resolve, fetcher });
  const results = await Promise.all(Array.from({ length: 10 }, (_, n) =>
    (n % 2 ? service : other).upload(alice, 'conn', { ...input, requestId: `request-${n}` })));
  expect(new Set(results.map((result) => result.id)).size).toBe(10);
  await expect(service.upload(alice, 'conn', { ...input, requestId: 'extra' })).rejects.toThrow('ATTACHMENT_COUNT_EXCEEDED');
  await expect(service.upload(alice, 'conn', { ...input, requestId: 'extra' })).rejects.toBeInstanceOf(ApiFailure);
  expect(server.calls).toBe(10);
});

it('binds recheck and cancel to the owner and connection and abandons uncertain work', async () => {
  const { service, server, store, fetcher } = fixture();
  server.mode = 'timeout';
  let id = '';
  try { await service.upload(alice, 'conn', input); } catch (error) { id = (error as ApiFailure).existingId ?? ''; }
  await expect(service.recheck({ id: 'bob' }, 'conn', id)).rejects.toThrow();
  await expect(service.cancel(alice, 'other', id)).rejects.toThrow();
  const permissive = createAttachmentGitHubService({ store, fetcher,
    resolve: async () => ({ connection, token: 'example' }) });
  await expect(permissive.recheck({ id: 'bob' }, 'conn', id)).rejects.toThrow('NOT_FOUND');
  await expect(permissive.cancel({ id: 'bob' }, 'conn', id)).rejects.toThrow('NOT_FOUND');
  await expect(service.cancel(alice, 'conn', id)).resolves.toBeUndefined();
  await expect(service.upload(alice, 'conn', input)).rejects.toMatchObject({ code: 'ATTACHMENT_ABANDONED' });
});

it('reconciles an indeterminate branch creation only after the branch exists', async () => {
  const { server, store, resolve, fetcher } = fixture();
  server.branch = false;
  let branchWrites = 0;
  const interrupted: typeof fetch = async (url, init) => {
    if (init?.method === 'POST' && String(url).endsWith('/git/refs')) {
      branchWrites++;
      throw new Error('connection lost');
    }
    return fetcher(url, init);
  };
  const service = createAttachmentGitHubService({ store, resolve, fetcher: interrupted });
  let id = '';
  try { await service.upload(alice, 'conn', input); } catch (error) { id = (error as ApiFailure).existingId ?? ''; }
  await expect(service.recheck(alice, 'conn', id)).rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });
  await expect(service.upload(alice, 'conn', input)).rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });
  expect(branchWrites).toBe(1);
  expect(server.calls).toBe(0);
  server.branch = true;
  await expect(service.recheck(alice, 'conn', id)).rejects.toMatchObject({ code: 'ATTACHMENT_RETRYABLE', existingId: id });
  expect((await service.upload(alice, 'conn', input)).id).toBe(id);
  expect(branchWrites).toBe(1);
  expect(server.calls).toBe(1);
});

it('recovers the branch-create phase across a restart without another branch write', async () => {
  const { db, server, store, resolve, fetcher } = fixture();
  server.branch = false;
  let branchWrites = 0;
  const interrupted: typeof fetch = async (url, init) => {
    if (init?.method === 'POST' && String(url).endsWith('/git/refs')) {
      branchWrites++;
      server.branch = true;
      throw new Error('connection lost');
    }
    return fetcher(url, init);
  };
  const crashedStore = { ...store, uncertain: () => undefined };
  const service = createAttachmentGitHubService({ store: crashedStore, resolve, fetcher: interrupted });
  let id = '';
  try { await service.upload(alice, 'conn', input); } catch (error) { id = (error as ApiFailure).existingId ?? ''; }
  expect(store.get(id)).toMatchObject({ state: 'in_flight', evidence: { providerRef: 'phase:branch_create' } });
  const recoveredStore = createAttachmentEffectStore(db);
  expect(recoveredStore.recoverInterrupted()).toBe(1);
  const recovered = createAttachmentGitHubService({ store: recoveredStore, resolve, fetcher: interrupted });
  await expect(recovered.recheck(alice, 'conn', id)).rejects.toMatchObject({ code: 'ATTACHMENT_RETRYABLE' });
  expect((await recovered.upload(alice, 'conn', input)).id).toBe(id);
  expect(branchWrites).toBe(1);
});

it('does not retry a recovered branch write if the observed branch disappears', async () => {
  const { server, store, resolve, fetcher } = fixture();
  server.branch = false;
  let branchWrites = 0;
  const interrupted: typeof fetch = async (url, init) => {
    if (init?.method === 'POST' && String(url).endsWith('/git/refs')) {
      branchWrites++;
      server.branch = true;
      throw new Error('connection lost');
    }
    return fetcher(url, init);
  };
  const service = createAttachmentGitHubService({ store, resolve, fetcher: interrupted });
  let id = '';
  try { await service.upload(alice, 'conn', input); } catch (error) { id = (error as ApiFailure).existingId ?? ''; }
  await expect(service.recheck(alice, 'conn', id)).rejects.toMatchObject({ code: 'ATTACHMENT_RETRYABLE' });
  server.branch = false;
  await expect(service.upload(alice, 'conn', input)).rejects.toMatchObject({ code: 'ATTACHMENT_CONFLICT' });
  expect(branchWrites).toBe(1);
});

it('treats an occupied path as conflict when reconciling branch creation', async () => {
  const { server, store, resolve, fetcher, files } = fixture();
  server.branch = false;
  const interrupted: typeof fetch = async (url, init) => {
    if (init?.method === 'POST' && String(url).endsWith('/git/refs')) {
      server.branch = true;
      throw new Error('connection lost');
    }
    return fetcher(url, init);
  };
  const service = createAttachmentGitHubService({ store, resolve, fetcher: interrupted });
  let id = '';
  try { await service.upload(alice, 'conn', input); } catch (error) { id = (error as ApiFailure).existingId ?? ''; }
  files.set(store.get(id)!.repositoryPath, image);
  await expect(service.recheck(alice, 'conn', id)).rejects.toMatchObject({ code: 'ATTACHMENT_CONFLICT' });
  expect(store.get(id)?.state).toBe('uncertain');
  expect(server.calls).toBe(0);
});

it('does not release an interrupted image PUT after restart merely because the path is absent', async () => {
  const { store, service, server } = fixture();
  const effect = store.reserve({ userId: 'alice', connectionId: 'conn', uploadBatchId: input.batchId,
    requestId: input.requestId, displayName: input.displayName, mimeType: input.mimeType, sizeBytes: image.length,
    contentDigest: createHash('sha256').update(image).digest('hex'), host: 'github.com', issueUrl: null });
  store.begin(effect.id, 'image_write');
  store.recoverInterrupted();
  await expect(service.recheck(alice, 'conn', effect.id)).rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });
  server.branch = false;
  await expect(service.recheck(alice, 'conn', effect.id)).rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });
  await expect(service.upload(alice, 'conn', input)).rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });
  expect(store.get(effect.id)).toMatchObject({ state: 'uncertain', attempts: 1 });
  expect(server.calls).toBe(0);
});

it.each([
  [429, 'RATE_LIMITED'],
  [403, 'ACCESS_DENIED'],
] as const)('allows an owner retry after a definitive %i branch-creation rejection', async (status, code) => {
  const { server, store, resolve, fetcher } = fixture();
  server.branch = false;
  let branchWrites = 0;
  const rejectFirst: typeof fetch = async (url, init) => {
    if (init?.method === 'POST' && String(url).endsWith('/git/refs')) {
      branchWrites++;
      if (branchWrites === 1) return new Response('{}', { status });
    }
    return fetcher(url, init);
  };
  const service = createAttachmentGitHubService({ store, resolve, fetcher: rejectFirst });
  let id = '';
  try { await service.upload(alice, 'conn', input); } catch (error) {
    expect(error).toMatchObject({ code });
    id = (error as ApiFailure).existingId ?? '';
  }
  expect(id).not.toBe('');
  expect(store.get(id)).toMatchObject({ state: 'reserved', attempts: 1 });
  await expect(service.recheck(alice, 'conn', id)).rejects.toMatchObject({ code: 'ATTACHMENT_RETRYABLE' });
  expect((await service.upload(alice, 'conn', input)).id).toBe(id);
  expect(branchWrites).toBe(2);
});

it('recovers a definitively rejected branch write after restart, within the attempt limit', async () => {
  const { db, server, store, resolve, fetcher } = fixture();
  server.branch = false;
  const denied: typeof fetch = async (url, init) => {
    if (init?.method === 'POST' && String(url).endsWith('/git/refs')) return new Response('{}', { status: 403 });
    return fetcher(url, init);
  };
  const crashingStore = { ...store, releaseRejectedBranch: () => undefined };
  const interrupted = createAttachmentGitHubService({ store: crashingStore, resolve, fetcher: denied });
  let id = '';
  try { await interrupted.upload(alice, 'conn', input); } catch (error) { id = (error as ApiFailure).existingId ?? ''; }
  expect(store.get(id)).toMatchObject({ state: 'failed', evidence: { providerRef: 'rejected:branch_create' } });
  const recoveredStore = createAttachmentEffectStore(db);
  const recovered = createAttachmentGitHubService({ store: recoveredStore, resolve, fetcher });
  await expect(recovered.recheck(alice, 'conn', id)).rejects.toMatchObject({ code: 'ATTACHMENT_RETRYABLE' });
  expect((await recovered.upload(alice, 'conn', input)).id).toBe(id);
});

it('limits definitively rejected branch writes to three owner attempts', async () => {
  const { server, store, resolve, fetcher } = fixture();
  server.branch = false;
  let writes = 0;
  const denied: typeof fetch = async (url, init) => {
    if (init?.method === 'POST' && String(url).endsWith('/git/refs')) { writes++; return new Response('{}', { status: 403 }); }
    return fetcher(url, init);
  };
  const service = createAttachmentGitHubService({ store, resolve, fetcher: denied });
  let id = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    try { await service.upload(alice, 'conn', input); } catch (error) {
      expect(error).toMatchObject({ code: 'ACCESS_DENIED' });
      id = (error as ApiFailure).existingId ?? '';
    }
  }
  expect(store.get(id)).toMatchObject({ state: 'failed', attempts: 3 });
  await expect(service.upload(alice, 'conn', input)).rejects.toMatchObject({ code: 'ATTACHMENT_CONFLICT' });
  expect(writes).toBe(3);
});

it('rejects invalid requests, request-id reuse, and mismatched repositories before a write', async () => {
  const { service, server, store, fetcher } = fixture();
  await expect(service.upload(alice, 'conn', { ...input, contentBase64: '%%%' })).rejects.toThrow('INVALID_REQUEST');
  await expect(service.upload(alice, 'conn', { ...input, contentBase64: Buffer.from('not an image').toString('base64') }))
    .rejects.toMatchObject({ code: 'ATTACHMENT_INVALID_IMAGE' });
  const uploaded = await service.upload(alice, 'conn', input);
  await expect(service.upload(alice, 'conn', { ...input, displayName: 'other.png' }))
    .rejects.toMatchObject({ code: 'REQUEST_ID_REUSED', existingId: uploaded.id });
  const changed = createAttachmentGitHubService({ store, fetcher, resolve: async () => ({
    connection: { ...connection, repositoryId: '8' }, token: 'example',
  }) });
  await expect(changed.upload(alice, 'conn', { ...input, requestId: 'different' }))
    .rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(server.calls).toBe(1);
});

it('serializes overlapping uploads across factory instances for the same repository', async () => {
  const { store, resolve, fetcher, server } = fixture();
  let release!: () => void;
  let started!: () => void;
  let waitingResolved!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  const firstStarted = new Promise<void>((done) => { started = done; });
  const waiting = new Promise<void>((done) => { waitingResolved = done; });
  let notifyNext = false;
  let inFlight = 0;
  let maxInFlight = 0;
  let writes = 0;
  const trackedResolve = async (requester: { id: string }, id: string) => {
    const result = await resolve(requester, id);
    if (notifyNext) { notifyNext = false; waitingResolved(); }
    return result;
  };
  const slow: typeof fetch = async (url, init) => {
    if (init?.method !== 'PUT') return fetcher(url, init);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      writes++;
      if (writes === 1) { started(); await gate; }
      return await fetcher(url, init);
    } finally { inFlight--; }
  };
  const first = createAttachmentGitHubService({ store, resolve: trackedResolve, fetcher: slow })
    .upload(alice, 'conn', { ...input, requestId: 'first' });
  await firstStarted;
  notifyNext = true;
  const second = createAttachmentGitHubService({ store, resolve: trackedResolve, fetcher: slow })
    .upload(alice, 'conn', { ...input, requestId: 'second' });
  await waiting;
  await new Promise((done) => setTimeout(done, 20));
  expect(server.calls).toBe(0);
  expect(inFlight).toBe(1);
  release();
  await Promise.all([first, second]);
  expect(server.calls).toBe(2);
  expect(maxInFlight).toBe(1);
});

it('re-resolves after waiting for the lock before returning an existing receipt', async () => {
  const { store, fetcher, server } = fixture();
  let release!: () => void;
  let writeStarted!: () => void;
  let waitingResolved!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  const started = new Promise<void>((done) => { writeStarted = done; });
  const waiting = new Promise<void>((done) => { waitingResolved = done; });
  let revoked = false;
  let notifyNext = false;
  const resolve = async () => {
    if (revoked) throw new ApiFailure('NOT_FOUND');
    if (notifyNext) { notifyNext = false; waitingResolved(); }
    return { connection, token: 'example' };
  };
  const slow: typeof fetch = async (url, init) => {
    if (init?.method === 'PUT') { writeStarted(); await gate; }
    return fetcher(url, init);
  };
  const service = createAttachmentGitHubService({ store, resolve, fetcher: slow });
  const first = service.upload(alice, 'conn', input);
  await started;
  notifyNext = true;
  const second = service.upload(alice, 'conn', input);
  await waiting;
  revoked = true;
  release();
  await first;
  await expect(second).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(server.calls).toBe(1);
});

it('checks the connection generation again immediately before dispatching a write', async () => {
  const { store, fetcher, server } = fixture();
  let generation = connection.generation;
  const resolve = async () => ({ connection: { ...connection, generation }, token: 'example' });
  const retire: typeof fetch = async (url, init) => {
    const response = await fetcher(url, init);
    if (init?.method === 'GET' && String(url).includes('/contents/')) generation++;
    return response;
  };
  const service = createAttachmentGitHubService({ store, resolve, fetcher: retire });
  await expect(service.upload(alice, 'conn', input)).rejects.toMatchObject({ code: 'ACCESS_UNVERIFIED' });
  expect(server.calls).toBe(0);
});
