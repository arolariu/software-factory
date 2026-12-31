import { mount, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
import type { InformationDiscoveryDto, InformationStatusDto } from '../../../shared/slices/repository-information/schemas.js';
import '../../portal.css';
import RepositoryIndex from './RepositoryIndex.svelte';

const connection = {
  id: 'one', repoId: 'r1', generation: 1, name: 'Catalog', provider: 'github', host: 'github.com',
  repositoryUrl: 'https://github.com/org/catalog', accountLabel: 'Team', state: 'connected', access: 'checked',
  artifactBranch: null,
} as const;
const source = { ref: 'refs/heads/trunk', commit: 'a'.repeat(40) };
const status: InformationStatusDto = {
  generation: 1, source, state: 'stale', head: 'b'.repeat(40), reason: null, operationId: null,
  audit: { source: { ...source, commit: 'c'.repeat(40) }, lastIndexedAt: '2026-01-01T00:00:00.000Z', lastIndexedBy: { name: 'Fixture' } },
  phase: 'idle', done: 0, total: 0, counts: { sections: 1, symbols: 2, files: 3, references: 7, skipped: 1,
    vectors: { sections: 3, symbols: 2 },
    coverage: { resolved: 2, missing: 1, ambiguous: 1, unsupported: 3, malformed: 1 } },
};

function render(confirm: () => Promise<boolean>, item: ConnectionItemDto = connection, width?: number) {
  const target = document.createElement('div');
  if (width) target.style.width = `${width}px`;
  document.body.append(target);
  const app = mount(RepositoryIndex, { target, props: { connection: item, confirm, busy: false } });
  return async () => { await unmount(app); target.remove(); };
}

afterEach(() => vi.unstubAllGlobals());

const recheck = () => page.getByRole('button', { name: 'Recheck repository index for Catalog' }).click();
const discovery: InformationDiscoveryDto = {
  source, generation: 1, head: status.head, fingerprint: 'f'.repeat(64), nextOffset: null, skipped: 7,
  groups: [{ position: 0, directory: '.', format: 'markdown', label: 'Markdown', requiresPack: false, files: 2, bytes: 48, approved: false }],
};
const review = () => page.getByRole('button', { name: 'Review folders and formats' });
const bulk = () => page.getByRole('button', { name: 'Select this page' });
const submit = () => page.getByRole('button', { name: 'Re-index repository' });
async function selectPage() {
  await review().click();
  await bulk().click();
}

const code = { ...discovery.groups[0]!, label: 'Fixture code', requiresPack: true, format: 'fixture' };
const pack = {
  digest: 'a'.repeat(64), packs: [{ label: 'Fixture code', version: 7, id: 'fixture' }],
  files: [
    { name: 'grammar.wasm', packIds: ['fixture'], license: 'MIT', bytes: 900, host: 'cdn.example',
      source: 'Grammar', revision: '0.3.1', installed: false },
    { name: 'rules.json', packIds: ['fixture'], license: 'UNLICENSED', bytes: 200,
      source: 'Factory', host: 'rules.example', revision: '1'.repeat(40), installed: true },
  ], missingBytes: 900, storageBytes: 900,
};

it.each(['index', 'adopt'])('shows transfer costs and requires fresh confirmation to download and %s', async action => {
  const initial = action === 'index' ? { ...status, state: 'not_indexed', head: null, audit: null } :
    { ...status, state: 'blocked', reason: 'ADOPTION_REQUIRED' };
  const commands: unknown[] = [];
  const plans: unknown[] = [];
  const ask = vi.fn(async () => true).mockResolvedValueOnce(false);
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.endsWith('/discover')) return Response.json({ ...discovery, head: initial.head, groups: [code] });
    if (url.endsWith('/plan')) {
      plans.push(JSON.parse(String(init?.body)));
      return Response.json({ ...pack, redirectHosts: ['model-cdn.example'] });
    }
    if (url.endsWith('/operations')) {
      commands.push(JSON.parse(String(init?.body)));
      return Response.json({ ...initial, reason: 'PACK_DOWNLOAD_FAILED' });
    }
    return Response.json(initial);
  });
  const dispose = render(ask, connection, 300);
  try {
    await selectPage();
    await expect.element(page.getByRole('checkbox', { name: /Fixture code/ })).toBeChecked();
    const button = page.getByRole('button', { name: action === 'index' ? 'Download and index' : 'Download, verify and adopt' });
    await expect.element(button).toBeEnabled();
    expect(plans).toMatchObject([{ discovery: discovery.fingerprint, selected: [0], action }]);
    const panel = page.getByRole('group', { name: 'Repository index for Catalog' }).element();
    for (const text of ['Fixture code v7', '900 bytes', 'grammar.wasm', 'MIT', '0.3.1', 'rules.json', 'UNLICENSED',
      '200 bytes', 'Verified', '64 MiB', 'cdn.example', 'model-cdn.example', 'Factory', 'rules.example', '1'.repeat(40)]) expect(panel.textContent).toContain(text);
    expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
    await button.click();
    await expect.element(button).toHaveFocus();
    expect(commands).toEqual([]);
    await button.click();
    await expect.element(page.getByRole('status')).toMatchTextContent(/connection.*offline/i);
    expect(commands).toMatchObject([{ action, planDigest: pack.digest, selected: [0] }]);
    await page.getByRole('button', { name: /Retry/ }).click();
    await expect.element(bulk()).toBeVisible();
    expect(commands).toHaveLength(1);
  } finally { await dispose(); }
});

it('does not retry or reopen a failed adoption when the connection is no longer available', async () => {
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    requests.push(url);
    return Response.json({ ...status, state: 'blocked', reason: url.endsWith('/recheck') ? 'ACCESS_DENIED' : 'INVALID_PACK' });
  });
  const dispose = render(async () => true);
  try {
    await page.getByRole('button', { name: 'Retry review' }).click();
    await expect.element(page.getByRole('status')).toMatchTextContent('Check repository permissions');
    expect(requests).toHaveLength(2);
    expect(page.getByRole('checkbox').query()).toBeNull();
  } finally { await dispose(); }
});

it('checks a mixed selection only after it fits, and cancels pending file acquisition from a Classic Git review', async () => {
  const done = Promise.withResolvers<Response>();
  const plans: unknown[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.endsWith('/discover')) return Response.json({ ...discovery, groups:
      [code, { ...code, directory: 'extra', position: 1, files: 5000 }] });
    if (url.endsWith('/plan')) {
      plans.push(JSON.parse(String(init?.body)));
      return Response.json({ ...pack, files: [pack.files[0]] });
    }
    if (url.endsWith('/operations')) return done.promise;
    if (url.endsWith('/cancel')) done.resolve(Response.json({ ...status, reason: 'CANCELLED' }));
    if (plans.length) return Response.json({ ...status, operationId: 'first', phase: 'downloading', done: 1, total: 2 });
    return Response.json(status);
  });
  const dispose = render(async () => true, { ...connection, provider: 'local_git', host: 'local' });
  try {
    await selectPage();
    await expect.element(page.getByRole('status')).toMatchTextContent('Choose fewer groups');
    expect(plans).toEqual([]);
    await page.getByRole('checkbox', { name: /extra/ }).click();
    await page.getByRole('button', { name: 'Download and index' }).click();
    await expect.element(page.getByRole('status')).toMatchTextContent(/Downloading.*1\/2/);
    await page.getByRole('button', { name: 'Cancel indexing' }).click();
    await expect.element(page.getByRole('status')).toMatchTextContent('Indexing cancelled');
    expect(plans).toMatchObject([{ action: 'reindex', selected: [0] }]);
  } finally { await dispose(); }
});

it('does not apply a delayed plan or confirmation to changed groups', async () => {
  const waiting = Promise.withResolvers<Response>();
  const accepted = Promise.withResolvers<boolean>();
  const ask = vi.fn(() => accepted.promise);
  let plans = 0, commands = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.endsWith('/discover')) return Response.json({ ...discovery, groups: [code, { ...code, directory: 'extra', position: 1 }] });
    if (url.endsWith('/plan')) return ++plans === 1 ? waiting.promise :
      Response.json({ ...pack, files: pack.files.map(file => ({ ...file, installed: true })), missingBytes: 0, storageBytes: 0 });
    if (url.endsWith('/operations')) commands++;
    return Response.json(status);
  });
  const dispose = render(ask);
  try {
    await selectPage();
    await vi.waitFor(() => expect(plans).toBe(1));
    await expect.element(submit()).toBeDisabled();
    await page.getByRole('checkbox', { name: /extra/ }).click();
    await expect.element(submit()).toBeEnabled();
    waiting.resolve(Response.json(pack));
    await submit().click();
    await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce());
    await bulk().click();
    accepted.resolve(true);
    await vi.waitFor(() => expect(plans).toBe(3));
    expect(commands).toBe(0);
    expect(document.body.textContent).not.toContain('Download and index');
  } finally { await dispose(); }
});

it.each(['expired', 'missing', 'late'] as const)('retires a failed pack preview without submitting: %s', async scenario => {
  const waiting = Promise.withResolvers<Response>();
  let attempts = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.endsWith('/discover')) return Response.json({ ...discovery, groups: [{ ...code, approved: true }] });
    if (url.endsWith('/plan')) {
      attempts++;
      if (attempts === 1) return Response.json({ reason: 'PACK_FULL' });
      if (scenario === 'late') return waiting.promise;
      return scenario === 'missing' ? new Response(null, { status: 204 }) : Response.json({ code: 'ACTION_UNAVAILABLE' }, { status: 409 });
    }
    return Response.json(status);
  });
  const dispose = render(async () => true);
  try {
    await review().click();
    const live = page.getByRole('status');
    await expect.element(live).toMatchTextContent('Free space');
    await page.getByRole('button', { name: 'Retry pack review' }).click();
    if (scenario === 'late') {
      await vi.waitFor(() => expect(attempts).toBe(2));
      await page.getByRole('button', { name: 'Cancel review' }).click();
      waiting.reject(new DOMException('Interrupted', 'AbortError'));
      await expect.element(review()).toHaveFocus();
    } else await expect.element(live).toMatchTextContent(scenario === 'missing' ? 'Could not check' : 'review expired');
    expect(page.getByRole('checkbox').query()).toBeNull();
  } finally { await dispose(); }
});

it('checks only locally approved groups once per page and preserves explicit changes when paging back', async () => {
  const approved = { ...discovery.groups[0]!, approved: true };
  const commands: unknown[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.endsWith('/discover')) {
      const later = JSON.parse(String(init?.body)).offset;
      return Response.json(later ? { ...discovery, groups: [{ ...approved, position: 100, directory: 'notes' }] } :
        { ...discovery, nextOffset: 100, groups: [approved, { ...approved, position: 1, format: 'tsx', label: 'TSX', approved: false }] });
    }
    if (url.endsWith('/operations')) commands.push(JSON.parse(String(init?.body)));
    return Response.json(status);
  });
  const dispose = render(async () => true);
  try {
    await review().click();
    const first = page.getByRole('checkbox', { name: /^Repository root.*Markdown/ });
    await expect.element(first).toBeChecked();
    await expect.element(page.getByRole('checkbox', { name: /TSX/ })).not.toBeChecked();
    await first.click();
    await page.getByRole('button', { name: 'Next page' }).click();
    await expect.element(page.getByRole('checkbox', { name: /notes/ })).toBeChecked();
    await page.getByRole('button', { name: 'Previous page' }).click();
    await expect.element(first).not.toBeChecked();
    await submit().click();
    await expect.element(review()).toBeVisible();
    expect(commands).toMatchObject([{ selected: [100] }]);
    await review().click();
    await expect.element(first).toBeChecked();
  } finally { await dispose(); }
});

it.each(['github', 'local_git'])('reviews current groups with the keyboard on %s before confirming', async provider => {
  await page.viewport(provider === 'github' ? 320 : 1080, 720);
  const item = provider === 'github' ? connection : { ...connection, provider: 'local_git', host: 'local',
    repositoryUrl: '/issues?repo=one' } as const;
  const path = `資料/${'Überprüfung'.repeat(24)}`;
  const commands: unknown[] = [];
  const pages: unknown[] = [];
  const ask = vi.fn(async () => true).mockResolvedValueOnce(false);
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.endsWith('/discover')) {
      const body = JSON.parse(String(init?.body));
      pages.push(body);
      const group = discovery.groups[0]!;
      return Response.json(body.offset ? { ...discovery, groups: [{ ...group, position: 100, directory: path }] } :
        { ...discovery, nextOffset: 100, groups: Array.from({ length: 100 }, (_, position) =>
          ({ ...group, position, directory: ['.', 'Repository root'][position] ?? `folder-${position}` })) });
    }
    if (url.endsWith('/operations')) commands.push(JSON.parse(String(init?.body)));
    return Response.json(commands.length ? { ...status, state: 'current' } : status);
  });
  const dispose = render(ask, item, provider === 'github' ? 300 : 720);
  try {
    await expect.element(page.getByRole('status')).toMatchTextContent('Out of date');
    expect(pages).toEqual([]);
    await expect.element(review()).toBeVisible();
    review().element().focus();
    await userEvent.keyboard('{Enter}');
    await expect.element(bulk()).toHaveFocus();
    await expect.element(submit()).toBeDisabled();
    await userEvent.keyboard('{Enter}');
    const first = page.getByRole('checkbox', { name: /^Repository root.*Markdown/ });
    await expect.element(first).toBeChecked();
    first.element().focus();
    await userEvent.keyboard(' ');
    await expect.element(first).not.toBeChecked();
    await expect.element(page.getByRole('checkbox', { name: /^\.\/Repository root.*Markdown/ })).toBeChecked();
    page.getByRole('button', { name: 'Next page' }).element().focus();
    await userEvent.keyboard('{Enter}');
    const last = page.getByRole('checkbox', { name: /^\.\/資料.*Markdown/ });
    await expect.element(last).not.toBeChecked();
    expect(pages).toEqual([{}, { fingerprint: discovery.fingerprint, offset: 100 }]);
    const panel = page.getByRole('group', { name: 'Repository index for Catalog' }).element();
    expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
    expect(panel.querySelector('fieldset')!.scrollWidth).toBeLessThanOrEqual(panel.querySelector('fieldset')!.clientWidth);
    expect(panel.textContent).toContain('Git history');
    expect(panel.textContent).toContain('7 skipped');
    last.element().focus();
    await userEvent.keyboard(' ');
    await page.getByRole('button', { name: 'Previous page' }).click();
    await expect.element(first).not.toBeChecked();
    expect(pages[2]).toEqual({ fingerprint: discovery.fingerprint, offset: 0 });
    expect(commands).toEqual([]);
    submit().element().focus();
    await userEvent.keyboard('{Enter}');
    await expect.element(submit()).toHaveFocus();
    expect(ask).toHaveBeenCalledOnce();
    expect(commands).toEqual([]);
    await userEvent.keyboard('{Enter}');
    await expect.element(page.getByRole('status')).toMatchTextContent('Current');
    expect(commands).toMatchObject([{ discovery: discovery.fingerprint, selected: Array.from({ length: 100 }, (_, i) => i + 1) }]);
  } finally { await dispose(); }
});

it('keeps Enter on Cancel review when discovery finishes after the owner focuses it', async () => {
  const wait = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.endsWith('/discover')) return wait.promise;
    return Response.json(status);
  });
  const dispose = render(async () => true);
  try {
    await review().click();
    const cancel = page.getByRole('button', { name: 'Cancel review' });
    await expect.element(cancel).toBeVisible();
    cancel.element().focus();
    wait.resolve(Response.json(discovery));
    await expect.element(bulk()).toBeVisible();
    expect(document.activeElement).toBe(cancel.element());
    await userEvent.keyboard('{Enter}');
    await expect.element(review()).toHaveFocus();
    expect(page.getByRole('checkbox').query()).toBeNull();
  } finally { await dispose(); }
});

it.each(['late page', 'abort error'])('returns focus and ignores a cancelled discovery: %s', async outcome => {
  let pending: AbortSignal | null | undefined;
  const wait = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.endsWith('/discover')) { pending = init?.signal; return wait.promise; }
    return Response.json(status);
  });
  const dispose = render(async () => true);
  try {
    await review().click();
    await vi.waitFor(() => expect(pending).toBeDefined());
    await page.getByRole('button', { name: 'Cancel review' }).click();
    expect(pending?.aborted).toBe(true);
    if (outcome === 'late page') wait.resolve(Response.json(discovery));
    else wait.reject(new DOMException('Interrupted', 'AbortError'));
    await expect.element(review()).toHaveFocus();
    await expect.element(page.getByRole('status')).toMatchTextContent('Out of date');
    expect(page.getByRole('checkbox').query()).toBeNull();
  } finally { await dispose(); }
});

it.each([
  [{ ...discovery, generation: 2 }, 'changed'],
  [{ ...discovery, groups: [] }, 'No eligible folders'],
  [{ reason: 'CACHE_UNAVAILABLE' }, 'Refresh the local copy'],
  [{ reason: 'LIMIT_EXCEEDED', limit: { resource: 'Ignore files', unit: 'items', actual: 257, maximum: 256 } }, '257'],
])('explains why a review cannot proceed %#', async (answer, message) => {
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('/discover') ? answer : status));
  const dispose = render(async () => true);
  try {
    await review().click();
    await expect.element(page.getByRole('status')).toMatchTextContent(message);
    expect(document.querySelector('[aria-haspopup="dialog"]')).toBeNull();
  } finally { await dispose(); }
});

it.each([
  ['changed', () => Response.json({ ...discovery, fingerprint: 'e'.repeat(64) })],
  ['review expired', () => Response.json({ code: 'ACTION_UNAVAILABLE' }, { status: 409 })],
  ['permissions', () => Response.json({ code: 'ACCESS_DENIED' }, { status: 403 })],
  ['Could not check', () => new Response(null, { status: 204 })],
] as const)('retires the folder list and selections after a failed next page: %s', async (text, reply) => {
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (!url.endsWith('/discover')) return Response.json(status);
    if (!JSON.parse(String(init?.body)).offset) return Response.json({ ...discovery, nextOffset: 100 });
    return reply();
  });
  const dispose = render(async () => true);
  try {
    await selectPage();
    await page.getByRole('button', { name: 'Next page' }).click();
    await expect.element(page.getByRole('status')).toMatchTextContent(text);
    await expect.element(page.getByText('Repository index', { exact: true })).toHaveFocus();
    expect(page.getByRole('checkbox').query()).toBeNull();
    expect(submit().query()).toBeNull();
    expect(review().query()).toBeNull();
    await recheck();
    await review().click();
    await expect.element(page.getByRole('checkbox')).not.toBeChecked();
    await expect.element(submit()).toBeDisabled();
  } finally { await dispose(); }
});

it.each([1, 2])('shows %i oversized files and byte limits without blocking the remaining groups', async count => {
  const oversized = { count, largestBytes: 800_001, maximumBytes: 524_288 };
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('/discover') ? { ...discovery, oversized } : status));
  const dispose = render(async () => true);
  try {
    await selectPage();
    await expect.element(submit()).toBeEnabled();
    const panel = page.getByRole('group', { name: 'Repository index for Catalog' }).element();
    expect(panel.textContent).toMatch(count === 1 ? /1 oversized file\./ : /2 oversized files\./);
    expect(panel.textContent).toContain(`${oversized.largestBytes.toLocaleString()} bytes`);
    expect(panel.textContent).toContain(`${oversized.maximumBytes.toLocaleString()} bytes`);
  } finally { await dispose(); }
});

it.each([
  { files: 5000, bytes: 5000 }, { files: 128, bytes: 67_108_864 },
])('lets the owner narrow an oversized page to the exact limit: %s', async limit => {
  const groups = [{ ...discovery.groups[0]!, ...limit },
    { ...discovery.groups[0]!, position: 1, directory: 'extra', files: 1, bytes: 1 }];
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('/discover') ? { ...discovery, groups } : status));
  const dispose = render(async () => true);
  try {
    await selectPage();
    await expect.element(submit()).toBeDisabled();
    await expect.element(page.getByRole('status')).toMatchTextContent('5,000 files and 64 MiB');
    const extra = page.getByRole('checkbox', { name: /extra.*1 file, 1 byte\b/ });
    await expect.element(extra).toBeChecked();
    extra.element().focus();
    await userEvent.keyboard(' ');
    await expect.element(submit()).toBeEnabled();
    await page.getByRole('button', { name: 'Clear this page' }).click();
    await expect.element(page.getByRole('checkbox', { name: /Repository root/ })).not.toBeChecked();
    await expect.element(submit()).toBeDisabled();
  } finally { await dispose(); }
});

it('offers a fresh review after local encoding fails without publishing', async () => {
  let reads = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.endsWith('/discover')) return Response.json(discovery);
    return Response.json(++reads === 1 ? { ...status, operationId: 'running', phase: 'embedding', done: 1, total: 3 } :
      { ...status, reason: 'MODEL_UNAVAILABLE' });
  });
  const dispose = render(async () => true);
  try {
    const live = page.getByRole('status');
    await expect.element(live).toMatchTextContent(/Encoding evidence locally.*1\/3/);
    await expect.element(page.getByRole('button', { name: 'Cancel indexing' })).toBeEnabled();
    await expect.element(live).toMatchTextContent(/offline model is unavailable.*Nothing was published.*reinstall/i);
    await expect.element(live).toMatchTextContent(/Windows.*Visual C\+\+.*x64.*restart/i);
    await selectPage();
    await expect.element(submit()).toBeEnabled();
  } finally { await dispose(); }
});

it('shows the measured index size and limit after a failed re-index', async () => {
  const limit = { resource: 'Index', unit: 'bytes', actual: 67_108_865, maximum: 67_108_864 };
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.endsWith('/discover')) return Response.json(discovery);
    return Response.json(url.endsWith('/operations') ? { ...status, reason: 'LIMIT_EXCEEDED', limit } : status);
  });
  const dispose = render(async () => true);
  try {
    await selectPage();
    await submit().click();
    const live = page.getByRole('status');
    await expect.element(live).toMatchTextContent(`Index: ${limit.actual.toLocaleString()} bytes`);
    expect(live.element().textContent).toContain(`limit of ${limit.maximum.toLocaleString()}`);
    expect(live.element().textContent).not.toContain(source.ref);
  } finally { await dispose(); }
});

it.each([
  ['PUSH_REFUSED', 'branch rules, signing requirements and write access'],
  ['CACHE_UNAVAILABLE', 'Refresh the local copy'],
  ['INCOMPATIBLE', 'original installation or a compatible'],
  ['FOREIGN_BRANCH', 'select the exact original groups'],
])('reports the remedy for %s', async (reason, remedy) => {
  vi.stubGlobal('fetch', async () => Response.json({ ...status, reason }));
  const dispose = render(async () => false);
  try {
    await expect.element(page.getByRole('status')).toMatchTextContent('Out of date');
    expect(page.getByRole('status').element().textContent).toContain(remedy);
  } finally { await dispose(); }
});

it('explains an exact indexing limit and the previous ref before a branch change', async () => {
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('/discover') ?
    { ...discovery, source: { ...source, ref: 'refs/heads/new' } } : { ...status, source: { ...source, ref: 'refs/heads/new' },
    reason: 'LIMIT_EXCEEDED', limit: { resource: 'Ignore files', actual: 257, maximum: 256, unit: 'items' } }));
  const confirm = vi.fn(async () => false);
  const dispose = render(confirm);
  try {
    await expect.element(page.getByRole('status')).toMatchTextContent(/Ignore files: 257 items exceeds the limit of 256/);
    await selectPage();
    await submit().click();
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      detail: expect.stringContaining('Previous source: refs/heads/trunk'),
      message: expect.stringContaining('unsigned Git commits'),
    }));
  } finally { await dispose(); }
});

it.each([true, false])('withholds actions and audit details after a generation change (listed: %s)', async listed => {
  const { generation: _, ...legacy } = connection;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (listed || url.endsWith('/recheck')) return Response.json({ ...status, generation: 2 });
    return Response.json({ ...status, counts: { sections: 1, symbols: 2, files: 3, references: 7, skipped: 1 } });
  });
  const dispose = render(async () => true, listed ? connection : legacy);
  try {
    if (!listed) {
      await expect.element(review()).toBeVisible();
      expect(document.body.textContent).toMatch(/7 links,\s*1 skipped/);
      expect(document.body.textContent).not.toContain('resolved');
      await recheck();
    }
    await expect.element(page.getByRole('status')).toMatchTextContent('Reload Repositories');
    expect(document.body.textContent).not.toContain('Fixture');
    expect(review().query()).toBeNull();
  } finally { await dispose(); }
});

it.each(['read', 'start', 'cancel'])('aborts a pending %s when the owner leaves the connection', async stage => {
  const waiting = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<AbortSignal | null | undefined>();
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.endsWith('/discover')) return Response.json(discovery);
    if (stage === 'read' || url.endsWith('/operations') || url.endsWith('/cancel')) {
      started.resolve(init?.signal);
      return waiting.promise;
    }
    return Response.json(stage === 'cancel' ? { ...status, phase: 'reading', operationId: 'one' } : status);
  });
  const dispose = render(async () => true);
  if (stage !== 'read') {
    if (stage === 'start') await selectPage();
    await page.getByRole('button', { name: stage === 'start' ? 'Re-index repository' : 'Cancel indexing' }).click();
  }
  const signal = await started.promise;
  expect(signal?.aborted).toBe(false);
  await dispose();
  waiting.reject(new DOMException('Interrupted', 'AbortError'));
  expect(signal?.aborted).toBe(true);
});

it.each([200, 403])('discards a delayed cancellation reply (%i) after the worker reports completion', async code => {
  const waiting = Promise.withResolvers<Response>();
  let polls = 0;
  const active = { ...status, phase: 'reading', operationId: 'one' };
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.endsWith('/cancel')) return waiting.promise;
    return Response.json(++polls === 1 ? active : { ...status, state: 'current' });
  });
  const dispose = render(async () => true);
  try {
    await page.getByRole('button', { name: 'Cancel indexing' }).click();
    const live = page.getByRole('status');
    await expect.element(live).toMatchTextContent(/Current/);
    const response = Response.json(active, { status: code });
    waiting.resolve(response);
    await vi.waitFor(() => expect(response.bodyUsed).toBe(true));
    await expect.element(live).toMatchTextContent(/Current/);
  } finally { await dispose(); }
});

it('shows cancellation until the worker stops and allows cancelling a later operation', async () => {
  let reads = 0;
  let cancels = 0;
  const running = { ...status, operationId: 'first', phase: 'extracting', total: 4 };
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.endsWith('/cancel')) {
      cancels++;
      return Response.json(running);
    }
    if (url.endsWith('/recheck')) return Response.json({ ...running, operationId: 'second' });
    return Response.json(++reads === 1 ? running : { ...status, reason: 'CANCELLED' });
  });
  const dispose = render(async () => true);
  try {
    const cancel = page.getByRole('button', { name: 'Cancel indexing' });
    await cancel.click();
    await expect.element(page.getByRole('status')).toMatchTextContent(/Cancelling/);
    await expect.element(page.getByRole('status')).toMatchTextContent(/Indexing cancelled/);
    await recheck();
    await expect.element(cancel).toBeEnabled();
    expect(cancels).toBe(1);
  } finally { await dispose(); }
});

it('does not offer an index action for a missing source or while publication is being reconciled', async () => {
  let reads = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    return Response.json(++reads === 1 ? { ...status, source: null, head: null, audit: null, counts: null,
      state: 'blocked', reason: 'ACCESS_DENIED' } : { ...status, phase: 'reconciling', operationId: 'uncertain' });
  });
  const dispose = render(async () => true);
  try {
    await expect.element(page.getByRole('status')).toMatchTextContent(/permissions/);
    expect(document.querySelector('[aria-haspopup="dialog"]')).toBeNull();
    await recheck();
    await expect.element(page.getByRole('status')).toMatchTextContent(/Cancellation is no longer possible/);
    expect(document.querySelector('.actions button')).toBeNull();
  } finally { await dispose(); }
});

it('does not keep polling a closed panel when a start reply arrives after dismissal', async () => {
  const waiting = Promise.withResolvers<Response>();
  const fetcher = vi.fn(async (url: string) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.endsWith('/discover')) return Response.json(discovery);
    return url.endsWith('/operations') ? waiting.promise : Response.json(status);
  });
  vi.stubGlobal('fetch', fetcher);
  const dispose = render(async () => true);
  await selectPage();
  await submit().click();
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledWith(expect.stringMatching(/\/operations$/), expect.anything()));
  await dispose();
  waiting.resolve(Response.json({ ...status, phase: 'reading', operationId: 'late' }));
  await waiting.promise;
  expect(document.body.textContent).not.toContain('Reading repository');
});

it('rechecks an uncertain response and never retries the initial write automatically', async () => {
  let starts = 0;
  let checks = 0;
  const empty = { ...status, state: 'not_indexed', head: null, audit: null, counts: null };
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.endsWith('/discover')) return Response.json({ ...discovery, head: null });
    if (url.endsWith('/operations')) {
      starts++;
      return new Response(null, { status: 204 });
    }
    if (url.endsWith('/recheck')) {
      checks++;
      return Response.json(checks === 1 ? { ...empty, state: 'blocked', reason: 'UNVERIFIED' } : status);
    }
    return Response.json(empty);
  });
  const ask = vi.fn(async () => true);
  const dispose = render(ask);
  try {
    await selectPage();
    await page.getByRole('button', { name: 'Index repository', exact: true }).click();
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('Git history') }));
    await expect.element(page.getByRole('status')).toMatchTextContent(/Could not check/);
    await recheck();
    await expect.element(page.getByRole('status')).toMatchTextContent(/unconfirmed/);
    await recheck();
    await expect.element(page.getByRole('status')).toMatchTextContent(/Out of date/);
    expect(document.body.textContent).toMatch(/7 links.*2 resolved.*1 missing.*1 ambiguous.*3 unsupported.*1 malformed/su);
    expect(document.body.textContent).toContain('3 passage vectors, 2 declaration vectors');
    expect(starts).toBe(1);
  } finally { await dispose(); }
});

it('explains denied access, reports cancellation failure and follows publication through completion', async () => {
  let reads = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.endsWith('/cancel')) return new Response(null, { status: 409 });
    reads++;
    if (reads === 1) return new Response(null, { status: 403 });
    if (reads === 2) return Response.json({ ...status, operationId: 'op', phase: 'reading' });
    if (reads === 3) return Response.json({ ...status, operationId: 'op', phase: 'publishing' });
    return Response.json({ ...status, state: 'current', reason: 'ACCESS_DENIED' });
  });
  const dispose = render(async () => false);
  try {
    const live = page.getByRole('status');
    await expect.element(live).toMatchTextContent(/permissions/);
    await recheck();
    await page.getByRole('button', { name: 'Cancel indexing' }).click();
    await expect.element(live).toMatchTextContent(/Could not check/);
    await recheck();
    await expect.element(live).toMatchTextContent(/Cancellation is no longer possible/);
    await expect.element(live).toMatchTextContent(/Current.*permissions/);
    expect(document.querySelector('[aria-haspopup="dialog"]')).toBeNull();
  } finally { await dispose(); }
});

it('retires an accepted confirmation when the connection closes', async () => {
  const accepted = Promise.withResolvers<boolean>();
  const fetcher = vi.fn(async (url: string) => Response.json(url.endsWith('/discover') ? discovery : status));
  vi.stubGlobal('fetch', fetcher);
  const dispose = render(() => accepted.promise);
  await selectPage();
  await submit().click();
  await dispose();
  accepted.resolve(true);
  await accepted.promise;
  expect(fetcher.mock.calls.some(([url]) => url.endsWith('/operations'))).toBe(false);
});

it('does not display late progress after the command finishes', async () => {
  const finish = Promise.withResolvers<Response>();
  const poll = Promise.withResolvers<Response>();
  let reads = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.endsWith('/discover')) return Response.json(discovery);
    if (url.endsWith('/operations')) return finish.promise;
    return ++reads === 1 ? Response.json(status) : poll.promise;
  });
  const dispose = render(async () => true);
  try {
    await selectPage();
    await submit().click();
    await expect.element(page.getByRole('status')).toMatchTextContent(/Starting indexing/);
    await vi.waitFor(() => expect(reads).toBe(2), { timeout: 4000 });
    finish.resolve(Response.json({ ...status, state: 'current' }));
    const live = page.getByRole('status');
    await expect.element(live).toMatchTextContent(/Current/);
    poll.resolve(Response.json({ ...status, operationId: 'last', phase: 'extracting' }));
    await poll.promise;
    await expect.element(live).toMatchTextContent(/Current/);
  } finally { await dispose(); }
});

it('ignores a late result after rebinding and sends the observed revision only after keyboard confirmation', async () => {
  const late = Promise.withResolvers<Response>();
  const posts: unknown[] = [];
  const ask = vi.fn(async () => true);
  let reads = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.endsWith('/discover')) return Response.json(discovery);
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
    await selectPage();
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
    return Response.json({ ...status, phase: 'extracting', operationId: 'running', done: 2, total: 3 });
  });
  const dispose = render(async () => false);
  try {
    await expect.element(page.getByRole('status')).toMatchTextContent(/Indexing files.*2\/3/);
    await page.getByRole('button', { name: 'Cancel indexing' }).click();
    await expect.element(page.getByRole('status')).toMatchTextContent(/Indexing cancelled/);
    expect(writes).toEqual(['/api/connections/one/repository-information/operations/running/cancel']);
  } finally { await dispose(); }
});

it('reviews a single file before read-only adoption and sends nothing until confirmation', async () => {
  const commands: unknown[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.endsWith('/discover')) return Response.json({ ...discovery, groups: [{ ...discovery.groups[0]!, files: 1 }] });
    if (url.endsWith('/operations')) commands.push(JSON.parse(String(init?.body)));
    return Response.json({ ...status, audit: { ...status.audit, source }, state: commands.length ? 'current' : 'blocked',
      reason: commands.length ? 'ACCESS_DENIED' : 'ADOPTION_REQUIRED',
      counts: { files: 1, sections: 1, symbols: 0, references: 1, skipped: 0,
        coverage: { resolved: 1, missing: 0, ambiguous: 0, unsupported: 0, malformed: 0 } } });
  });
  const ask = vi.fn(async () => true).mockResolvedValueOnce(false);
  const dispose = render(ask);
  try {
    await selectPage();
    const live = page.getByRole('status');
    await expect.element(live).toMatchTextContent('1 group selected, 1 file, 48 bytes');
    const adopt = page.getByRole('button', { name: 'Verify and adopt' });
    await adopt.click();
    await expect.element(adopt).toHaveFocus();
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.stringContaining('1 group, 1 file.') }));
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.stringContaining(status.head!),
      message: expect.stringMatching(/exact.*groups.*skipped.*does not change Git history/iu) }));
    expect(document.body.textContent).toContain('Fixture');
    expect(commands).toEqual([]);
    await userEvent.keyboard('{Enter}');
    await expect.element(live).toMatchTextContent(/Current.*permissions/);
    expect(commands).toMatchObject([{ action: 'adopt', expectedHead: status.head, selected: [0] }]);
    expect(review().query()).toBeNull();
    expect(document.body.textContent).toMatch(/1 file, 1 section, 0 declarations,\s*1 link \(1 resolved.*0 skipped \(0 malformed\)/su);
  } finally { await dispose(); }
});
