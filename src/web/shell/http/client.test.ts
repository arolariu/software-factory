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
  sendStore,
} from './client.js';
import { trackAction } from '../telemetry/actions.js';
import { initBrowserTelemetry, type BrowserTelemetryHandle } from '../telemetry/bootstrap/bootstrap.js';

afterEach(async () => {
  const telemetry = activeTelemetry;
  activeTelemetry = null;
  if (telemetry) await telemetry.shutdown();
  vi.unstubAllGlobals();
});

let activeTelemetry: BrowserTelemetryHandle | null = null;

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

describe('sendStore', () => {
  it('sends a CSRF-protected JSON mutation and parses its JSON response', async () => {
    const signal = new AbortController().signal;
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-fixture' });
      return Response.json({ id: 'item-fixture', enabled: true }, { status: 201 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(sendStore<{ id: string; enabled: boolean }>(
      '/api/settings/items',
      'POST',
      { name: 'synthetic item', enabled: true },
      signal,
    )).resolves.toEqual({ id: 'item-fixture', enabled: true });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/auth/csrf');
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ signal });
    const [, mutationInit] = fetchMock.mock.calls[1]!;
    expect(mutationInit).toMatchObject({ method: 'POST', signal });
    expect(new Headers(mutationInit?.headers).get('X-CSRF-Token')).toBe('csrf-fixture');
    expect(new Headers(mutationInit?.headers).get('Content-Type')).toBe('application/json');
    expect(mutationInit?.body).toBe(JSON.stringify({ name: 'synthetic item', enabled: true }));
  });

  it('surfaces CSRF-read errors without sending the mutation', async () => {
    const fetchMock = vi.fn(async () => Response.json(
      { code: 'AUTH_REQUIRED' },
      { status: 401 },
    ));
    vi.stubGlobal('fetch', fetchMock);

    await expect(sendStore('/api/settings/items', 'PUT', { enabled: false }, new AbortController().signal))
      .rejects.toMatchObject({ status: 401, code: 'AUTH_REQUIRED' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('preserves mutation problem details and effect failure state', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => url === '/api/auth/csrf'
      ? Response.json({ csrfToken: 'csrf-fixture' })
      : Response.json(
        { code: 'CONFLICT_EXISTS', fields: [{ field: 'name', code: 'DUPLICATE' }] },
        { status: 409, headers: { 'X-Effect-State': 'failed' } },
      ));
    vi.stubGlobal('fetch', fetchMock);

    await expect(sendStore('/api/settings/items', 'PUT', { name: 'synthetic item' }, new AbortController().signal))
      .rejects.toMatchObject({
        status: 409,
        code: 'CONFLICT_EXISTS',
        fields: [{ field: 'name', code: 'DUPLICATE' }],
        effectFailed: true,
      });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('sends bodyless DELETE requests and resolves 204 with undefined', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => url === '/api/auth/csrf'
      ? Response.json({ csrfToken: 'csrf-fixture' })
      : new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(sendStore('/api/settings/items/item-fixture', 'DELETE', undefined, new AbortController().signal))
      .resolves.toBeUndefined();

    const [, mutationInit] = fetchMock.mock.calls[1]!;
    expect(mutationInit?.method).toBe('DELETE');
    expect(new Headers(mutationInit?.headers).get('X-CSRF-Token')).toBe('csrf-fixture');
    expect(new Headers(mutationInit?.headers).has('Content-Type')).toBe(false);
    expect(mutationInit?.body).toBeUndefined();
  });

  it('forwards an explicit action trace context to the CSRF read and mutation', async () => {
    const traceparentByUrl = new Map<string, string | null>();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') {
        return Response.json({
          enabled: true,
          serviceName: 'software-factory-web',
          serviceVersion: 'test',
          deploymentEnvironment: 'test',
          samplingRatio: 1,
          ingestPath: '/api/telemetry/ingest',
          flushIntervalMs: 60_000,
        });
      }
      if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
      traceparentByUrl.set(url, new Headers(init?.headers).get('traceparent'));
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-trace' });
      return Response.json({ saved: true });
    });
    vi.stubGlobal('fetch', fetchMock);

    const telemetry = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    activeTelemetry = telemetry;
    await telemetry.ready;
    const actionContext = await trackAction('ui.store.update', { 'ui.component': 'Test' }, (ctx) => ctx);

    await expect(sendStore('/api/settings/items', 'PUT', { enabled: true }, new AbortController().signal, actionContext))
      .resolves.toEqual({ saved: true });
    await telemetry.flush();

    const actionSpan = fetchMock.mock.calls
      .filter(([url, init]) => String(url) === '/api/telemetry/ingest' && init?.method === 'POST')
      .flatMap(([, init]) => {
        const payload = JSON.parse(String(init?.body)) as {
          records?: { signal: string; name: string; traceId: string }[];
        };
        return payload.records ?? [];
      })
      .find((record) => record.signal === 'trace' && record.name === 'ui.action.store.update');
    expect(actionSpan).toBeDefined();
    expect(traceparentByUrl.get('/api/auth/csrf')).toMatch(
      new RegExp(`^00-${actionSpan?.traceId}-[0-9a-f]{16}-01$`),
    );
    expect(traceparentByUrl.get('/api/settings/items')).toMatch(
      new RegExp(`^00-${actionSpan?.traceId}-[0-9a-f]{16}-01$`),
    );
  });
});
