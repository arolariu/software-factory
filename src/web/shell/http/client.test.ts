import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  accessProblem,
  PortalReadError,
  problemCode,
  problemFields,
  readCopilotCatalog,
  readOwner,
  readPortal,
  requestVersion,
} from './client.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('PortalReadError and problem classifiers', () => {
  it('extracts problem code, validation fields, existingId, and X-Effect-State from failed responses', async () => {
    const failed = await PortalReadError.from(new Response(
      JSON.stringify({
        code: 'CONFLICT_EXISTS',
        fields: [{ field: 'name', code: 'DUPLICATE' }],
        existingId: 'conn-1',
      }),
      { status: 409, headers: { 'Content-Type': 'application/json', 'X-Effect-State': 'failed' } },
    ));
    expect(failed).toBeInstanceOf(PortalReadError);
    expect(failed.code).toBe('CONFLICT_EXISTS');
    expect(failed.status).toBe(409);
    expect(failed.fields).toEqual([{ field: 'name', code: 'DUPLICATE' }]);
    expect(failed.existingId).toBe('conn-1');
    expect(failed.effectFailed).toBe(true);
    expect(problemCode(failed)).toBe('CONFLICT_EXISTS');
    expect(problemFields(failed)).toEqual([{ field: 'name', code: 'DUPLICATE' }]);

    const nonJson = await PortalReadError.from(new Response('bad gateway', { status: 502 }));
    expect(nonJson.code).toBe('');
    expect(nonJson.status).toBe(502);
    expect(nonJson.fields).toEqual([]);
    expect(nonJson.effectFailed).toBe(false);

    expect(problemCode(new Error('plain'))).toBeUndefined();
    expect(problemFields(new Error('plain'))).toEqual([]);
  });

  it('classifies auth and access problems while excluding CSRF_INVALID and unrelated errors', () => {
    expect(accessProblem(new Error('network'))).toBeUndefined();
    expect(accessProblem(new PortalReadError('', 401))).toBe('AUTH_REQUIRED');
    expect(accessProblem(new PortalReadError('AUTH_REQUIRED', 403))).toBe('AUTH_REQUIRED');
    expect(accessProblem(new PortalReadError('ACCESS_UNVERIFIED', 403))).toBe('ACCESS_UNVERIFIED');
    expect(accessProblem(new PortalReadError('CSRF_INVALID', 403))).toBeUndefined();
    expect(accessProblem(new PortalReadError('', 403))).toBe('ACCESS_DENIED');
    expect(accessProblem(new PortalReadError('ACCESS_DENIED', 400))).toBe('ACCESS_DENIED');
    expect(accessProblem(new PortalReadError('INVALID_REQUEST', 400))).toBeUndefined();
  });

  it('tracks monotonically increasing request tickets', () => {
    const version = requestVersion();
    const first = version.next();
    expect(version.current(first)).toBe(true);
    const second = version.next();
    expect(version.current(first)).toBe(false);
    expect(version.current(second)).toBe(true);
  });
});

describe('readPortal, readOwner, and readCopilotCatalog', () => {
  it('shares simultaneous owner reads without handing both consumers the same response body', async () => {
    const owner = { user: { id: 'one', displayName: 'Owner', avatarUrl: null }, accounts: [] };
    const transport = vi.fn(async () => Response.json(owner));
    vi.stubGlobal('fetch', transport);
    const result = await Promise.all([readOwner(new AbortController().signal), readOwner(new AbortController().signal)]);
    expect(result).toEqual([owner, owner]);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('reads JSON payloads and throws PortalReadError on non-OK HTTP statuses', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      url === '/api/ok'
        ? Response.json({ value: 42 })
        : Response.json({ code: 'NOT_FOUND' }, { status: 404 })));

    const signal = new AbortController().signal;
    await expect(readPortal<{ value: number }>('/api/ok', signal)).resolves.toEqual({ value: 42 });
    await expect(readPortal('/api/missing', signal)).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });

  it('returns validated owner on 200, null on 401, rethrows 5xx, and rejects malformed owner payloads', async () => {
    const signal = new AbortController().signal;

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      user: { id: 'owner-1', displayName: 'Alex', avatarUrl: null },
      accounts: [],
    })));
    await expect(readOwner(signal)).resolves.toEqual({
      user: { id: 'owner-1', displayName: 'Alex', avatarUrl: null },
      accounts: [],
    });

    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401 })));
    await expect(readOwner(signal)).resolves.toBeNull();

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ code: 'TEMPORARILY_UNAVAILABLE' }, { status: 503 })));
    await expect(readOwner(signal)).rejects.toMatchObject({ status: 503 });

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      user: { id: 'bad/id', displayName: 'Alex', avatarUrl: null },
      accounts: [],
    })));
    await expect(readOwner(signal)).rejects.toThrow('Invalid account response');
  });

  it('deduplicates concurrent readCopilotCatalog calls and aborts only once every caller aborts', async () => {
    const catalogGate = Promise.withResolvers<Response>();
    let catalogAborted = false;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok-cat' });
      if (url === '/api/copilot/accounts/acct%3A1/catalog') {
        init?.signal?.addEventListener('abort', () => { catalogAborted = true; }, { once: true });
        return catalogGate.promise;
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const first = new AbortController();
    const second = new AbortController();
    const p1 = readCopilotCatalog('acct:1', first.signal);
    const p2 = readCopilotCatalog('acct:1', first.signal); // duplicate signal registration is idempotent
    const p3 = readCopilotCatalog('acct:1', second.signal);
    expect(p1).toBe(p2);
    expect(p1).toBe(p3);

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/copilot/accounts/acct%3A1/catalog',
        expect.objectContaining({ method: 'POST' }),
      );
    });

    // Aborting only the first caller keeps the shared request alive for the second caller
    first.abort();
    expect(catalogAborted).toBe(false);

    const payload = {
      accountId: 'acct:1',
      models: [],
      credits: null,
    };
    catalogGate.resolve(Response.json(payload));
    await expect(p3).resolves.toEqual(payload);

    // Pre-aborted caller aborts a fresh catalog read immediately
    const preAborted = new AbortController();
    preAborted.abort();
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      init?.signal?.throwIfAborted();
      return Response.json({ csrfToken: 'unused' });
    }));
    await expect(readCopilotCatalog('acct:2', preAborted.signal)).rejects.toThrow();
  });
});
