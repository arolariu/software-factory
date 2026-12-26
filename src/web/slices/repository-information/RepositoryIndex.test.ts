import { mount, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { InformationStatusDto } from '../../../shared/slices/repository-information/schemas.js';
import RepositoryIndex from './RepositoryIndex.svelte';

const connection = {
  id: 'one', repoId: 'r1', name: 'Catalog', provider: 'github', host: 'github.com',
  repositoryUrl: 'https://github.com/org/catalog', accountLabel: 'Team', state: 'connected', access: 'checked',
  artifactBranch: null,
} as const;
const source = { ref: 'refs/heads/trunk', commit: 'a'.repeat(40) };
const status: InformationStatusDto = {
  generation: 1, source, state: 'stale', head: 'b'.repeat(40), reason: null, operationId: null,
  audit: { source: { ...source, commit: 'c'.repeat(40) }, lastIndexedAt: '2026-01-01T00:00:00.000Z', lastIndexedBy: { name: 'Fixture' } },
  phase: 'idle', done: 0, total: 0, counts: { sections: 1, symbols: 2, files: 3, references: 0, vectors: 3, skipped: 1 },
};

function render(confirm: () => Promise<boolean>) {
  const target = document.createElement('div');
  document.body.append(target);
  const app = mount(RepositoryIndex, { target, props: { connection, confirm, busy: false } });
  return async () => { await unmount(app); target.remove(); };
}

afterEach(() => vi.unstubAllGlobals());

it('ignores a late result after rebinding and sends the observed revision only after keyboard confirmation', async () => {
  const late = Promise.withResolvers<Response>();
  const posts: unknown[] = [];
  const ask = vi.fn(async () => true);
  let reads = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (init?.method === 'POST') {
      posts.push(JSON.parse(String(init.body)));
      return Response.json({ ...status, state: 'current' });
    }
    return ++reads === 1 ? late.promise : Response.json(status);
  });
  const retire = render(ask);
  await vi.waitFor(() => expect(reads).toBe(1));
  await retire();
  const dispose = render(ask);
  try {
    const button = page.getByRole('button', { name: 'Re-index repository' });
    await expect.element(button).toBeVisible();
    late.resolve(Response.json({ ...status, state: 'not_indexed' }));
    expect(posts).toEqual([]);
    button.element().closest('button')!.focus();
    await userEvent.keyboard('{Enter}');
    await expect.element(page.getByRole('status')).toMatchTextContent(/Current/);
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.stringContaining(source.commit) }));
    expect(posts).toMatchObject([{ generation: 1, action: 'reindex', expectedSource: source, expectedHead: status.head }]);
  } finally { await dispose(); }
});

it('recovers active work on open and sends a separate cancellation rather than another start', async () => {
  const writes: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (init?.method === 'POST') {
      writes.push(String(url));
      return Response.json({ ...status, reason: 'CANCELLED' });
    }
    return Response.json({ ...status, phase: 'embedding', operationId: 'running', done: 2, total: 3 });
  });
  const dispose = render(async () => false);
  try {
    await expect.element(page.getByRole('status')).toMatchTextContent(/Creating embeddings.*2\/3/);
    await page.getByRole('button', { name: 'Cancel indexing' }).click();
    await expect.element(page.getByRole('status')).toMatchTextContent(/Indexing cancelled/);
    expect(writes).toEqual(['/api/connections/one/repository-information/operations/running/cancel']);
  } finally { await dispose(); }
});

it('identifies the untrusted commit and author without writing if adoption is declined', async () => {
  const fetcher = vi.fn(async () => Response.json({ ...status, state: 'blocked', reason: 'ADOPTION_REQUIRED' }));
  vi.stubGlobal('fetch', fetcher);
  const ask = vi.fn(async () => false);
  const dispose = render(ask);
  try {
    await page.getByRole('button', { name: 'Verify and adopt' }).click();
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.stringContaining(status.head!) }));
    expect(document.body.textContent).toContain('Fixture');
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally { await dispose(); }
});
