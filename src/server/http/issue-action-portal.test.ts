import { afterEach, expect, it, vi } from 'vitest';
import { PortalReadError } from '../../web/portal-read.js';
import { issueAction } from '../../web/work/issue-action-api.js';

afterEach(() => vi.unstubAllGlobals());

const issue = {
  key: '42', title: 'Sample', url: 'https://github.com/org/repo/issues/42', state: 'open',
  author: null, createdAt: '2026-12-01T00:00:00Z', assignees: [], revision: 'head-2',
  taskId: null, linkedPr: null, launch: { available: true },
  workflowStatus: 'todo', triage: { available: true },
} as const;

it('posts all seven typed issue actions through a fresh CSRF token and returns the updated row', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push(init ? { url, init } : { url });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-one' });
    return Response.json({ issue });
  }));
  const base = { requestId: 'action-1', expectedRevision: 'head-1' };
  const actions = [
    { action: 'backlog' }, { action: 'todo' }, { action: 'in-review' },
    { action: 'done' }, { action: 'not-planned' }, { action: 'duplicate' },
    { action: 'duplicate-of', duplicateOf: '#51' },
  ] as const;
  for (const action of actions) {
    await expect(issueAction('conn:1', '42', { ...base, ...action }, new AbortController().signal))
      .resolves.toEqual({ issue });
  }
  const writes = calls.filter(({ init }) => init?.method === 'POST');
  expect(writes).toHaveLength(7);
  expect(writes.every(({ url }) => url === '/api/connections/conn%3A1/issues/42/actions')).toBe(true);
  expect(writes.map(({ init }) => JSON.parse(String(init?.body)))).toEqual(
    actions.map((action) => ({ ...base, ...action })),
  );
  expect(writes.every(({ init }) => (init?.headers as Record<string, string>)['X-CSRF-Token'] === 'csrf-one')).toBe(true);
});

it('does not write before CSRF succeeds and preserves safe authorization and idempotency problems', async () => {
  const fetch = vi.fn(async (url: string) => url === '/api/auth/csrf'
    ? Response.json({ type: 'about:blank', title: 'Denied', status: 403, code: 'CSRF_INVALID', requestId: 'r' }, { status: 403 })
    : Response.json({ issue }));
  vi.stubGlobal('fetch', fetch);
  const input = { requestId: 'action-1', expectedRevision: 'head-1', action: 'todo' as const };
  await expect(issueAction('c', '42', input, new AbortController().signal))
    .rejects.toMatchObject<Partial<PortalReadError>>({ code: 'CSRF_INVALID', status: 403 });
  expect(fetch).toHaveBeenCalledTimes(1);

  fetch.mockImplementation(async (url: string) => url === '/api/auth/csrf'
    ? Response.json({ csrfToken: 'csrf-one' })
    : Response.json({ type: 'about:blank', title: 'Reused', status: 409, code: 'REQUEST_ID_REUSED', requestId: 'r' },
      { status: 409 }));
  await expect(issueAction('c', '42', input, new AbortController().signal))
    .rejects.toMatchObject<Partial<PortalReadError>>({ code: 'REQUEST_ID_REUSED', status: 409 });
});
