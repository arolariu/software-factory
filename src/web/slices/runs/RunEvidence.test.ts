import { readDetailPage } from './page-reads.js';
import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { shellContext } from '../../shell/context.js';
import { preferences } from '../../shell/ui/preferences.svelte.js';
import type { RunDetail } from './control-room-client.js';
import RunDetailPage from './RunDetailPage.svelte';
import '../../portal.css';

import { ok, off, makeRunDetail, resetRunDetail } from './run-detail.test-helper.js';

let target: HTMLDivElement;

let instance: ReturnType<typeof mount> | undefined;

const originalUrl = location.href;
let sampleDetail: RunDetail;

beforeEach(() => {
  sampleDetail = makeRunDetail();
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (instance) await unmount(instance);
  instance = undefined;
  await resetRunDetail(target, originalUrl);
});

it('offers recheck for an invalid pull head', async () => {
  const detail: RunDetail = {
    ...sampleDetail,
    run: { ...sampleDetail.run, state: 'needs_attention' },
    attention: { code: 'PULL_HEAD_INVALID', note: 'Invalid head.' },
    actions: { ...sampleDetail.actions, recheck: ok, retryConflicts: off },
    pendingItems: [{
      id: 'conflict-recheck', kind: 'action', type: 'recheck', label: 'Conflict resolution needs attention',
      detail: 'Invalid head.', pieceId: null, pieceOrdinal: null, since: '2026-12-03T12:00:00.000Z',
      actionLabel: 'Recheck', externalUrl: null,
    }],
  };
  const posts: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/runs/run-43/pull') return Response.json({});
    if (init?.method === 'POST') {
      posts.push(JSON.parse(String(init.body)));
      return Response.json({ operationId: 'op-1' }, { status: 202 });
    }
    return Response.json(detail);
  }));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('button', { name: 'Recheck' }).click();
  await vi.waitFor(() => expect(posts).toEqual([{ requestId: expect.any(String), action: 'recheck' }]));
  expect(target.textContent).not.toContain('Re-launch with instructions');
});

it('shows Visual evidence needed with Recheck and Retry with Copilot buttons', async () => {
  const detail: RunDetail = {
    ...sampleDetail,
    run: { ...sampleDetail.run, state: 'needs_attention' },
    attention: { code: 'VISUAL_EVIDENCE_INVALID', note: 'Frontend work must include a "## Before and after" section.' },
    actions: { ...sampleDetail.actions, recheck: ok, retryVisualEvidence: ok },
    pendingItems: [{
      id: 'visual-evidence', kind: 'action', type: 'recheck', label: 'Visual evidence needed',
      detail: 'Frontend work must include a "## Before and after" section.', pieceId: null, pieceOrdinal: null,
      since: '2026-12-03T12:00:00.000Z', actionLabel: 'Recheck', externalUrl: null,
    }],
  };
  const posts: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/runs/run-43/pull') return Response.json({});
    if (init?.method === 'POST') {
      posts.push(JSON.parse(String(init.body)));
      return Response.json({ operationId: 'op-ve' }, { status: 202 });
    }
    return Response.json(detail);
  }));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByText('Visual evidence needed')).toBeVisible();
  expect(target.textContent).not.toContain('reason not recognized');
  await expect.element(page.getByRole('button', { name: 'Recheck' })).toBeVisible();
  await page.getByRole('button', { name: 'Retry with Copilot' }).click();
  await vi.waitFor(() => expect(posts).toEqual([{ requestId: expect.any(String), action: 'retry_visual_evidence' }]));
  await expect.element(page.getByText('Requesting Copilot to add visual evidence.')).toBeVisible();
});

it('pages a long source locally, reports failed and mismatched reads, and forgets a removed selection', async () => {
  history.replaceState(null, '', '/runs/run-43');
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
  const headSha = 'a'.repeat(40);
  const files = ['src/long.ts', 'logo.png', 'archive', 'notes.md'].map((path, i) => ({
    path, previousPath: null, fileId: String(i + 1).repeat(64), fileProof: String(i + 5).repeat(64),
  }));
  let current = files;
  let attempts = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'token' });
    if (url.endsWith('/pull')) return Response.json({ pull: {
      ...sampleDetail.pull, title: 'Import changes', headSha, headRef: 'change', baseRef: 'main', baseSnapshot: 'c'.repeat(64), filesComplete: true,
      files: current, checks: { items: [], passed: 0, pending: 0, failed: 0, total: 0 }, documents: { plan: null, adr: null },
    } });
    if (!url.includes('/pull/file?')) return Response.json(sampleDetail);
    const fileId = new URL(url, location.origin).searchParams.get('fileId')!;
    const index = files.findIndex((row) => row.fileId === fileId);
    if (index === 0) {
      attempts++;
      if (attempts === 1) return Response.json({ code: 'TEMPORARILY_UNAVAILABLE' }, { status: 503 });
      if (attempts === 2) return Response.json({ code: 'SNAPSHOT_CHANGED' }, { status: 409 });
      if (attempts === 3) return Response.json({ headSha, fileId: files[1]!.fileId, source: { state: 'text', text: 'Wrong file' } });
      return Response.json({ headSha, fileId,
        source: { state: 'text', text: Array.from({ length: 501 }, (_, i) => `Record ${i + 1}`).join('\n') },
        diff: { state: 'text', text: '+addition\n-old' } });
    }
    return Response.json({ headSha, fileId, source: { state: ['text', 'binary', 'too_large', 'unavailable'][index] },
      diff: { state: 'text', text: '' } });
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('button', { name: 'Browse files' }).click();
  const explorer = page.getByRole('region', { name: 'Changed files' });
  const retry = explorer.getByRole('button', { name: 'Retry' });
  const check = page.getByRole('button', { name: 'Check GitHub status' });
  await expect.element(explorer.getByRole('alert')).toMatchTextContent('File preview unavailable');
  await retry.click();
  await expect.element(page.getByRole('alert')).toMatchTextContent('revision changed');
  await expect.element(explorer.getByText(/No file list available/)).toBeVisible();
  await check.click();
  await vi.waitFor(() => expect(attempts).toBe(3));
  await expect.element(page.getByRole('alert')).toMatchTextContent('revision changed');
  await expect.element(explorer.getByText(/No file list available/)).toBeVisible();
  expect(target.textContent).not.toContain('Wrong file');
  await check.click();
  const preview = explorer.getByRole('region', { name: 'Read-only file preview' });
  await expect.element(preview.getByText('+addition')).toBeVisible();
  expect(location.hash).toBe('#files');
  await explorer.getByRole('button', { name: 'Copy patch' }).click();
  expect(write).toHaveBeenCalledWith('+addition\n-old');
  await explorer.getByRole('button', { name: 'Copy path' }).click();
  expect(write).toHaveBeenCalledWith('src/long.ts');
  const filter = explorer.getByRole('searchbox', { name: 'Filter changed files' });
  await filter.fill('nothing here');
  await expect.element(explorer.getByText('No files match.')).toBeVisible();
  await userEvent.keyboard(']');
  await expect.element(filter).toHaveValue('nothing here]');
  await expect.element(preview.getByText('+addition')).toBeVisible();
  await filter.fill('logo');
  await expect.element(explorer.getByRole('button', { name: 'src/long.ts' })).not.toBeInTheDocument();
  await filter.fill('');
  expect(JSON.stringify([location.href, history.state, localStorage, sessionStorage])).not.toContain('src/long.ts');
  await explorer.getByRole('button', { name: 'Source', exact: true }).click();
  await expect.element(preview.getByText('Record 500', { exact: true })).toBeVisible();
  await expect.element(preview.getByText('Record 501')).not.toBeInTheDocument();
  await explorer.getByRole('button', { name: 'Next lines' }).click();
  await expect.element(preview).toHaveTextContent('Record 501');
  await explorer.getByRole('button', { name: 'Previous lines' }).click();
  await explorer.getByRole('button', { name: 'Diff', exact: true }).click();
  await expect.element(preview.getByText('+addition')).toBeVisible();
  expect(attempts).toBe(4);
  await userEvent.keyboard('[[a');
  expect(attempts).toBe(4);
  await userEvent.keyboard(']');
  await expect.element(explorer.getByText('Empty patch.')).toBeVisible();
  await userEvent.keyboard('[[');
  await expect.element(preview.getByText('+addition')).toBeVisible();
  await explorer.getByRole('button', { name: 'logo.png' }).click();
  await explorer.getByRole('button', { name: 'Source', exact: true }).click();
  await expect.element(explorer.getByText(/Binary or non-UTF/)).toBeVisible();
  await explorer.getByRole('button', { name: 'archive' }).click();
  await expect.element(explorer.getByText(/256 KiB/)).toBeVisible();
  await explorer.getByRole('button', { name: 'notes.md' }).click();
  await expect.element(explorer.getByText(/Source unavailable/)).toBeVisible();
  await explorer.getByRole('button', { name: 'List' }).click();
  await explorer.getByRole('button', { name: 'Tree' }).click();
  current = files.slice(0, 1);
  await check.click();
  await expect.element(explorer.getByText(/file is no longer listed/)).toBeVisible();
  current = [];
  await check.click();
  await expect.element(explorer.getByText('No changed files.')).toBeVisible();
});

it.each([
  ['detail', 503, 'same', true], ['pull', 503, 'same', true],
  ['detail', 403, 'same', false], ['pull', 403, 'same', false],
  ['detail', 503, 'head', false], ['pull', 503, 'base', false], ['pull', 503, 'file', false],
] as const)('restores viewed marks only for verified files after %s returns %i then %s', async (source, status, change, kept) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let phase: 'initial' | 'failed' | 'restored' = 'initial';
  vi.stubGlobal('fetch', async (url: string) => {
    const headSha = (phase === 'restored' && change === 'head' ? 'd' : 'a').repeat(40);
    const fileId = (phase === 'restored' && change === 'file' ? 'e' : 'b').repeat(64);
    if (url.includes('/pull/file?')) return Response.json({
      headSha, fileId, source: { state: 'text', text: 'ok' }, diff: { state: 'text', text: '+ok' },
    });
    if (phase === 'failed' && url.endsWith('/pull') === (source === 'pull')) return new Response(null, { status });
    if (!url.endsWith('/pull')) return Response.json(sampleDetail);
    return Response.json({ pull: {
      ...sampleDetail.pull, headSha, baseRef: 'main', baseSnapshot: (phase === 'restored' && change === 'base' ? 'f' : 'c').repeat(64),
      files: [{ path: 'source.ts', fileId, fileProof: 'a'.repeat(64) }], filesComplete: true, checks: { items: [], total: 0 }, documents: {},
    } });
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('tab', { name: 'Files' }).click();
  const mark = page.getByRole('checkbox', { name: 'Viewed this revision' });
  await mark.click();
  await expect.element(mark).toBeChecked();
  phase = 'failed';
  await vi.advanceTimersByTimeAsync(8_000);
  await expect.element(mark).not.toBeInTheDocument();
  phase = 'restored';
  await vi.advanceTimersByTimeAsync(8_000);
  await expect.element(mark).toBeVisible();
  expect((mark.element() as HTMLInputElement).checked).toBe(kept);
  expect(target.textContent).toContain(`${kept ? 1 : 0} viewed`);
});

it('follows line 801 between views and keeps explicit marks only within the same verified revision', async () => {
  const headSha = 'a'.repeat(40), fileProof = 'b'.repeat(64);
  let baseSnapshot = 'c'.repeat(64);
  const files = ['src/a.ts', 'logo.png', 'src/b.ts'].map((path, i) => ({ path, fileProof, fileId: String(i + 1).repeat(64) }));
  const writes: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method && init.method !== 'GET') writes.push(url);
    if (url.endsWith('/pull')) return Response.json({ pull: { ...sampleDetail.pull, headSha, baseSnapshot, files, filesComplete: false,
      headRef: 'change', baseRef: 'main', checks: { items: [], total: 0 }, documents: {} } });
    if (url.includes('/pull/file?')) {
      const fileId = new URL(url, location.origin).searchParams.get('fileId');
      const patch = fileId === files[0]!.fileId ? '@@ -0,0 +801 @@\n+Located' : '@@ -1 +0,0 @@\n-Deleted';
      return Response.json({ headSha, fileId, source: { state: 'text', text: `${'row\n'.repeat(800)}Located\n${'tail\n'.repeat(100)}` },
        diff: { state: 'text', text: patch } });
    }
    return Response.json(sampleDetail);
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  const filesTab = page.getByRole('tab', { name: 'Files' });
  await filesTab.click();
  const panel = page.getByRole('region', { name: 'Changed files' });
  const action = (name: string) => panel.getByRole('button', { name, exact: true });
  const mark = panel.getByRole('checkbox', { name: 'Viewed this revision' });
  await expect.element(panel.getByText('+Located')).toBeVisible();
  await action('Wrap lines').click();
  await action('Source').click();
  const located = panel.getByText('Located', { exact: true });
  await expect.element(located).toHaveFocus();
  const top = located.element().closest('pre')!.getBoundingClientRect().top;
  expect(located.element().previousElementSibling!.getBoundingClientRect().bottom - top).toBeLessThanOrEqual(0);
  await action('Diff').click();
  await expect.element(panel.getByText('+Located')).toHaveFocus();
  await expect.element(mark).not.toBeChecked();
  await mark.click();
  await mark.click();
  expect(panel.element().textContent).toContain('0 viewed');
  await mark.click();
  await page.getByRole('tab', { name: 'Plan', exact: false }).click();
  await filesTab.click();
  await expect.element(mark).toBeChecked();
  await panel.getByRole('searchbox', { name: 'Filter changed files' }).fill('src/');
  await action('Next unviewed').click();
  await expect.element(panel.getByText('-Deleted')).toBeVisible();
  await action('Source').click();
  await expect.element(panel.getByText(/deleted line/i)).toBeVisible();
  await expect.element(mark).not.toBeChecked();
  expect(panel.element().textContent).toContain('1 viewed');
  expect(writes).toEqual([]);
  baseSnapshot = 'e'.repeat(64);
  await page.getByRole('button', { name: 'Check GitHub status' }).click();
  await expect.element(panel.getByText(/0 viewed/)).toBeVisible();
  expect(writes).toEqual(['/api/runs/run-43/refresh']);
  expect(JSON.stringify([history.state, location.href, sessionStorage, localStorage])).not.toContain('src/b.ts');
});

it('navigates patch sections and literal matches across 500-line pages without fetching again', async () => {
  const headSha = 'a'.repeat(40), fileId = 'b'.repeat(64);
  const patch = `@@ -1 +1 @@ first\n+[x]\n${' context\n'.repeat(798)}@@ -90 +92 @@ check\n+[x]`;
  let reads = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/pull')) return Response.json({ pull: { ...sampleDetail.pull, headSha, baseSnapshot: 'c'.repeat(64),
      files: [{ path: 'source.ts', fileId, fileProof: 'd'.repeat(64) }], filesComplete: true,
      headRef: 'change', baseRef: 'main', checks: { items: [], total: 0 }, documents: {} } });
    if (url.includes('/pull/file?')) {
      reads++;
      return Response.json({ headSha, fileId, source: { state: 'text', text: 'Source text' }, diff: { state: 'text', text: patch } });
    }
    return Response.json(sampleDetail);
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('tab', { name: 'Files' }).click();
  const panel = page.getByRole('region', { name: 'Changed files' });
  const action = (name: string) => panel.getByRole('button', { name, exact: true });
  const preview = panel.getByRole('region', { name: 'Read-only file preview' });
  await expect.element(preview).toBeVisible();
  expect(preview.element().children.length).toBe(500);
  expect(panel.element().textContent).toContain('File 1 of 1');
  await action('Next change').click();
  await expect.element(action('Previous change')).toBeDisabled();
  await action('Next change').click();
  await expect.element(preview.getByText('@@ -90 +92 @@ check')).toHaveFocus();
  await expect.element(action('Next change')).toBeDisabled();
  expect(panel.element().textContent).toContain('Change 2 of 2 · check');
  await action('Previous change').click();
  const find = panel.getByRole('searchbox', { name: 'Find in file' });
  await find.fill('[x]');
  await action('Next match').click();
  await expect.element(preview.getByText('[x]', { exact: true })).toBeVisible();
  expect(panel.element().textContent).toContain('Match 2 of 2');
  await action('Previous match').click();
  expect(panel.element().textContent).toContain('Match 1 of 2');
  await find.fill('not found');
  await expect.element(panel.getByText(/No matches in the loaded patch/)).toBeVisible();
  await panel.getByLabelText('Filter changed files').fill('other');
  await expect.element(panel.getByText('Current file outside filter')).toBeVisible();
  await action('Reveal').click();
  await action('Source').click();
  await expect.element(action('Next change')).not.toBeInTheDocument();
  await expect.element(preview).toMatchTextContent('Source text');
  await find.fill('text');
  await expect.element(panel.getByText('Match 1 of 1 in loaded source')).toBeVisible();
  await action('Source').click();
  await expect.element(find).toHaveValue('text');
  await find.fill('absent');
  await expect.element(panel.getByText(/No matches in the loaded source/)).toBeVisible();
  expect(reads).toBe(1);
});

it('jumps only to proven finding coordinates and retires a mark when the file loses its proof', async () => {
  const headSha = 'a'.repeat(40), fileId = 'b'.repeat(64), fileProof = 'c'.repeat(64);
  const detail = structuredClone(sampleDetail);
  const piece = detail.pieces[0]!;
  piece.pr = { number: 84, url: sampleDetail.pull!.url, headSha };
  const finding = piece.review!.findings[0]!;
  piece.review!.findings.push({ severity: 'low', path: finding.path, summary: 'Review the file' },
    { ...finding, line: 61 }, { ...finding, path: 'hidden.ts' });
  let authorized = true;
  const reads: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/pull')) return Response.json({ pull: { ...detail.pull, headSha, baseSnapshot: 'd'.repeat(64),
      files: [{ path: finding.path, fileId, fileProof: authorized ? fileProof : null }, { path: 'hidden.ts' }],
      filesComplete: false, headRef: 'change', baseRef: 'main', checks: { items: [], total: 0 }, documents: {} } });
    if (url.includes('/pull/file?')) {
      reads.push(url);
      return Response.json({ headSha, fileId, source: { state: 'binary' }, diff: { state: 'text', text: '@@ -0,0 +12 @@\n+Target' } });
    }
    return Response.json(detail);
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  const pieces = page.getByRole('tab', { name: 'Pieces' });
  const action = (name: string) => page.getByRole('button', { name, exact: true });
  await pieces.click();
  await action('Stable retry scheduling').click();
  await expect.element(page.getByText('A verified preview is unavailable.')).toBeVisible();
  await action('Open src/retry.ts:12').click();
  await expect.element(page.getByText('+Target')).toHaveFocus();
  await expect.element(action('Next change')).toBeDisabled();
  await expect.element(page.getByText('Change 1 of 1', { exact: true })).toBeVisible();
  await pieces.click();
  await action('Open src/retry.ts:61').click();
  await expect.element(page.getByText(/Line 61 is not available/)).toBeVisible();
  await pieces.click();
  await action('Open src/retry.ts').click();
  await expect.element(page.getByText('+Target')).toBeVisible();
  expect(target.textContent).not.toContain('Line 61');
  await page.getByLabelText('Viewed this revision').click();
  authorized = false;
  await action('Check GitHub status').click();
  await expect.element(page.getByText('Preview unavailable at this revision.')).toBeVisible();
  expect(target.textContent).toContain('0 viewed');
  expect(reads).toHaveLength(3);
});

it('offers current-file inspection instead of linking an earlier finding to a different head', async () => {
  const detail = structuredClone(sampleDetail);
  detail.pieces[0]!.pr = { number: 84, url: sampleDetail.pull!.url, headSha: 'a'.repeat(40) };
  const headSha = 'b'.repeat(40), fileId = 'c'.repeat(64);
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/pull')) return Response.json({ pull: { ...detail.pull, headSha, baseSnapshot: 'd'.repeat(64),
      files: [{ path: 'src/retry.ts', fileId, fileProof: 'e'.repeat(64) }], filesComplete: true, baseRef: 'main',
      headRef: 'change', checks: { items: [], total: 0 }, documents: {} } });
    if (url.includes('/pull/file?')) return Response.json({ headSha, fileId, source: { state: 'text', text: 'Current source' }, diff: { state: 'unavailable' } });
    return Response.json(detail);
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('tab', { name: 'Pieces' }).click();
  await page.getByRole('button', { name: 'Stable retry scheduling' }).click();
  await expect.element(page.getByText(/head does not match this comparison/)).toBeVisible();
  await page.getByRole('button', { name: 'Inspect current file' }).click();
  await expect.element(page.getByText('Current source')).toBeVisible();
  expect(target.textContent).not.toContain('Line 12');
});

it('locates a verified finding in source when the patch is partial without sending a path or saving a preference', async () => {
  const headSha = 'a'.repeat(40), fileId = 'b'.repeat(64), fileProof = 'c'.repeat(64), baseSnapshot = 'd'.repeat(64);
  const detail = structuredClone(sampleDetail);
  const piece = detail.pieces[0]!;
  piece.pr = { number: 84, url: sampleDetail.pull!.url, headSha };
  piece.review!.findings[0]!.line = 801;
  piece.review!.findings.push({ severity: 'low', path: 'old/retry.ts', line: 5, summary: 'Not the current path' });
  const files = [{ path: 'src/retry.ts', previousPath: 'old/retry.ts', fileId, fileProof }];
  const requests: URL[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/pull')) return Response.json({ pull: { ...detail.pull, headSha, baseSnapshot, files, filesComplete: true,
      headRef: 'change', baseRef: 'main', checks: { items: [], total: 0 }, documents: {} } });
    if (url.includes('/pull/file?')) {
      requests.push(new URL(url, location.origin));
      return Response.json({ headSha, fileId, source: { state: 'text', text: '\n'.repeat(800) + 'Located line' },
        diff: { state: 'text', text: '@@ -1 +1 @@\n+Partial' } });
    }
    return Response.json(detail);
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('tab', { name: 'Pieces' }).click();
  await page.getByRole('button', { name: 'Stable retry scheduling' }).click();
  await page.getByRole('button', { name: 'Open src/retry.ts:801' }).click();
  await expect.element(page.getByText('Located line', { exact: true })).toHaveFocus();
  expect(requests).toHaveLength(1);
  expect(Object.fromEntries(requests[0]!.searchParams)).toEqual({ headSha, fileId, fileProof, baseSnapshot });
  expect(location.hash).toBe('#files');
  expect(preferences.runFiles.diff).toBe(true);
  await page.getByRole('tab', { name: 'Pieces' }).click();
  await expect.element(page.getByText(/not listed at its exact path/)).toBeVisible();
  expect(page.getByRole('button', { name: /Open old\/retry/ }).query()).toBeNull();
});

it('keeps the other evidence tabs usable when the pull cannot be read', async () => {
  vi.stubGlobal('fetch', async (url: string) => url.endsWith('/pull')
    ? new Response(null, { status: 503 }) : Response.json(sampleDetail));
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await page.getByRole('tab', { name: /Files/ }).click();
  await expect.element(page.getByText(/No file list available/)).toBeVisible();
  await page.getByRole('tab', { name: 'Overview' }).click();
  const delivery = page.getByRole('region', { name: 'Scope and delivery' });
  await delivery.getByRole('button', { name: 'Review plan' }).click();
  await expect.element(page.getByRole('region', { name: 'Plan revisions' })).toBeVisible();
  await page.getByRole('tab', { name: 'Overview' }).click();
  await delivery.getByRole('button', { name: 'Timeout telemetry' }).click();
  await expect.element(page.getByRole('button', { name: 'Timeout telemetry' })).toHaveAttribute('aria-expanded', 'true');
  await page.getByRole('tab', { name: 'Overview' }).click();
  await page.getByRole('button', { name: 'View pieces' }).click();
  await expect.element(page.getByRole('tab', { name: /Pieces/, selected: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Overview' }).click();
  await page.getByRole('button', { name: 'Cost details' }).click();
  await expect.element(page.getByRole('tab', { name: 'Cost', selected: true })).toBeVisible();
});

it('opens the exact file and rejects late evidence on selection and head changes', async () => {
  const old = Promise.withResolvers<Response>();
  const delayed = Promise.withResolvers<Response>();
  const signals: AbortSignal[] = [];
  let headSha = 'a'.repeat(40);
  const fileA = '1'.repeat(64);
  const fileB = '2'.repeat(64);
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/pull')) return Response.json({ pull: {
      ...sampleDetail.pull, title: 'Import changes', headSha, headRef: 'change', baseRef: 'main', baseSnapshot: 'c'.repeat(64), filesComplete: false,
      files: [{ path: 'a/item.ts', previousPath: null, fileId: fileA, fileProof: '3'.repeat(64) },
        { path: 'b/item.ts', previousPath: 'old.ts', fileId: fileB, fileProof: '4'.repeat(64) },
        { path: 'unknown', previousPath: null }],
      checks: { items: [], passed: 0, pending: 0, failed: 0, total: 0 }, documents: { plan: null, adr: null },
    } });
    if (url.includes('/pull/file?')) {
      signals.push(init!.signal!);
      const fileId = new URL(url, location.origin).searchParams.get('fileId');
      if (signals.length === 1) { expect(fileId).toBe(fileB); return old.promise; }
      if (signals.length === 2) return delayed.promise;
      return Response.json({ headSha, fileId, source: fileId === fileA ? { state: 'text', text: '' } : { state: 'removed' },
        diff: fileId === fileA ? { state: 'unavailable' } : { state: 'text', text: '-<em>removed</em>' } });
    }
    return Response.json(sampleDetail);
  });
  instance = mount(RunDetailPage, { target, props: { read: readDetailPage('run-43'), runId: 'run-43' }, context: shellContext({}) });
  await expect.element(page.getByText('b/item.ts')).toBeVisible();
  await expect.element(page.getByText('Head aaaaaaaa', { exact: true })).toBeVisible();
  expect(signals).toHaveLength(0);
  await page.getByRole('button', { name: 'b/item.ts' }).click();
  await expect.element(page.getByText(/Renamed from old.ts/)).toBeVisible();
  const divider = page.getByRole('separator', { name: 'File tree width' });
  await page.viewport(1300, 800);
  await expect.element(divider).toBeVisible();
  await page.viewport(390, 740);
  await expect.element(divider).not.toBeInTheDocument();
  await page.viewport(1280, 720);
  await expect.element(page.getByText(/Partial file list/)).toBeVisible();
  await page.getByRole('button', { name: 'Previous file' }).click();
  await vi.waitFor(() => expect(signals).toHaveLength(2));
  expect(signals[0]!.aborted).toBe(true);
  const stale = { headSha, source: { state: 'text', text: 'stale text' }, diff: { state: 'unavailable' } };
  headSha = 'f'.repeat(40);
  await page.getByRole('button', { name: 'Check GitHub status' }).click();
  await vi.waitFor(() => expect(signals[1]!.aborted).toBe(true));
  old.resolve(Response.json({ ...stale, fileId: fileB }));
  delayed.resolve(Response.json({ code: 'SNAPSHOT_CHANGED' }, { status: 409 }));
  await expect.element(page.getByText('Empty file.')).toBeVisible();
  await expect.element(page.getByText('Head ffffffff', { exact: true })).toBeVisible();
  await expect.element(page.getByText(/revision changed/)).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Diff', exact: true }).click();
  await expect.element(page.getByText(/Patch unavailable/)).toBeVisible();
  await page.getByRole('button', { name: 'Next file' }).click();
  await expect.element(page.getByText('-<em>removed</em>')).toBeVisible();
  await page.getByRole('button', { name: 'Wrap lines' }).click();
  await page.getByRole('button', { name: 'Line numbers' }).click();
  await page.getByRole('button', { name: 'Source', exact: true }).click();
  await expect.element(page.getByText(/File removed/)).toBeVisible();
  await page.getByRole('button', { name: 'List', exact: true }).click();
  await page.getByRole('button', { name: 'unknown', exact: true }).click();
  await expect.element(page.getByText(/Preview unavailable/)).toBeVisible();
  expect(signals).toHaveLength(4);
  expect(target.textContent).not.toContain('stale text');
  expect(target.querySelector('[role="tabpanel"] textarea, [contenteditable="true"]')).toBeNull();
});
