import { mount, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { PackReviewDto } from '../../../shared/slices/repository-information/schemas.js';
import '../../portal.css';
import InformationSettings from './InformationSettings.svelte';
import { defaults, plan, storage } from './information.test-helper.js';

const button = (name: string) => page.getByRole('button', { name, exact: true });
const model = 'Granite 97M Multilingual R2';
const download = button(`Review download for ${model}`);
const remove = button('Review removal for TypeScript');
const review: PackReviewDto = { version: 1, digest: 'a'.repeat(64), packId: 'granite', action: 'download', plan,
  affected: ['one', 'two'], sharedWith: ['bekko8'], expiresAt: Date.now() + 300_000 };
const confirmed = { version: 1, state: 'confirmed', done: 0, total: 0 };
const progress = { version: 1, state: 'downloading', done: 1, total: 2 };
let root: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;
afterEach(async () => {
  if (app) await unmount(app);
  root.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function show(respond?: (url: string, body: Record<string, string>) => Response | Promise<Response> | undefined) {
  root = document.createElement('div');
  document.body.append(root);
  const calls: { url: string; body: Record<string, string> }[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    calls.push({ url, body });
    const override = respond?.(url, body);
    if (override) return override;
    if (url.endsWith('/defaults')) return Response.json(defaults);
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.endsWith('/packs')) return Response.json(storage);
    if (url.endsWith('/plan')) return Response.json(review);
    if (url.endsWith('/operations')) return Response.json({ ...confirmed, requestId: body['requestId'] });
    return Response.json({ ...progress, requestId: url.split('/').at(-1) });
  });
  const one = { id: 'one', repoId: 'work', generation: 1, name: 'Navigator', provider: 'github', host: 'github.com',
    repositoryUrl: 'https://github.com/atlas/navigator', accountLabel: 'Team', state: 'connected', access: 'checked', artifactBranch: null } as const;
  app = mount(InformationSettings, { target: root, props: { connections: [one], confirm: undefined, busy: false } });
  await page.getByText('Pack storage', { exact: true }).click();
  return calls;
}

it('shows the physical store total and affected repositories without offering a held model or a busy removal', async () => {
  const calls = await show(url => url.endsWith('/packs') ? Response.json({ ...storage, packs: [
    { ...storage.packs[0], busy: true }, ...storage.packs.slice(1), { id: 'other', installedBytes: 42000,
      state: 'invalid', busy: false, affected: [] },
  ] }) : undefined);
  await expect.element(download).toBeEnabled();
  await expect.element(remove).toBeDisabled();
  await expect.element(button('Review removal for other')).toBeEnabled();
  expect(button('Review download for Bekko A8M').query()).toBeNull();
  expect(root.textContent).toContain('1,415,624');
  expect(root.textContent).toContain('atlas/navigator, two');
  expect(calls.map(call => call.url)).toEqual(['/api/repository-information/defaults', '/api/repository-information/packs']);
});

it('reviews missing and reused files, cancels a transfer and retries with fresh consent and a new ID', async () => {
  const outstanding = Promise.withResolvers<Response>();
  let started = false;
  const calls = await show((url, body) => {
    if (url.endsWith('/operations')) {
      if (started) return Response.json({ ...confirmed, requestId: body['requestId'] });
      started = true;
      return outstanding.promise;
    }
    if (url.endsWith('/cancel')) {
      outstanding.resolve(Response.json({ reason: 'CANCELLED' }));
      return Response.json({ ...progress, requestId: url.split('/').at(-2) });
    }
    if (url.endsWith('/plan') && started) return Response.json({ ...review, digest: 'b'.repeat(64) });
    return undefined;
  });
  await download.click();
  const summary = page.getByRole('region', { name: 'Review pack download' });
  await expect.element(summary).toMatchTextContent(/atlas\/navigator, two/);
  for (const text of ['Bekko A8M', '98,247,878', '25,301,672', 'model.onnx', 'tokenizer.json', 'Apache-2.0',
    'huggingface.co', 'cdn-lfs.hf.co', 'Verified, reuse', 'Expires']) expect(summary.element().textContent).toContain(text);
  expect(calls.at(-1)?.body).toEqual({ version: 1, action: 'download', packId: 'granite' });
  await button('Download missing files').click();
  await expect.element(page.getByText(/Downloading.*1\/2/)).toBeVisible();
  await button('Cancel download').click();
  await expect.element(page.getByText(/Download cancelled/)).toBeVisible();
  await button('Retry pack review').click();
  await button('Download missing files').click();
  await expect.element(page.getByText(/Download complete/)).toBeVisible();
  const commands = calls.filter(item => item.url.endsWith('/operations'));
  expect(commands.map(item => item.body)).toEqual([
    { version: 1, requestId: expect.any(String), digest: review.digest },
    { version: 1, requestId: expect.any(String), digest: 'b'.repeat(64) },
  ]);
  const firstId = commands[0]!.body['requestId'];
  expect(firstId).not.toBe(commands[1]!.body['requestId']);
  expect(calls.find(item => item.url.endsWith('/cancel'))?.url).toBe(`/api/repository-information/packs/operations/${firstId}/cancel`);
  expect(calls.filter(item => item.url.endsWith('/packs'))).toHaveLength(3);
});

it.each(['conflict', 'interruption'])('reviews shared files again after a partial removal due to %s', async cause => {
  const removal = { ...review, action: 'remove', packId: 'typescript',
    plan: { ...plan, packs: [{ id: 'typescript', label: 'TypeScript', version: 1 }],
      files: plan.files.map((item, i) => ({ ...item, packIds: ['typescript'], name: i ? 'rules.json' : 'missing.wasm' })) } };
  let attempted = false;
  const calls = await show(url => {
    if (url.endsWith('/plan')) return Response.json(attempted ? { ...removal, digest: 'b'.repeat(64) } : removal);
    if (url.endsWith('/operations') && !attempted) {
      attempted = true;
      if (cause === 'interruption') return Response.json({ reason: 'CANCELLED' });
      return Response.json({ code: 'ACTION_UNAVAILABLE' }, { status: 409 });
    }
    if (attempted && url.endsWith('/packs')) return Response.json({ ...storage, packs: [{ ...storage.packs[0], state: 'partial' }] });
    return undefined;
  });
  await remove.click();
  const summary = page.getByRole('region', { name: 'Review pack removal' });
  await expect.element(summary).toMatchTextContent(/rules.json/);
  expect(summary.element().textContent).not.toContain('missing.wasm');
  expect(summary.element().textContent).toContain('Bekko A8M');
  expect(calls.at(-1)?.body).toEqual({ version: 1, action: 'remove', packId: 'typescript' });
  await button('Cancel pack review').click();
  await expect.element(remove).toHaveFocus();
  await remove.click();
  await button('Remove installed files').click();
  await expect.element(page.getByText(/Partial/)).toBeVisible();
  if (cause === 'interruption') {
    await expect.element(page.getByRole('status')).toMatchTextContent(/Removal interrupted.*deleted.*storage.*review/i);
    expect(root.textContent).not.toContain('Download cancelled');
  }
  expect(button('Remove installed files').query()).toBeNull();
  await button('Retry pack review').click();
  expect(calls.filter(item => item.url.endsWith('/operations'))).toHaveLength(1);
  await button('Remove installed files').click();
  await expect.element(page.getByText(/Removal complete/)).toBeVisible();
  expect(calls.filter(item => item.url.endsWith('/operations')).map(item => item.body['digest'])).toEqual([review.digest, 'b'.repeat(64)]);
});

it.each(['expired', 'changed', 'problem', 'interrupted'])('requires a fresh plan after a %s review', async scenario => {
  let attempts = 0;
  const calls = await show(url => {
    if (!url.endsWith('/plan') || attempts++) return;
    if (scenario === 'expired') return Response.json({ ...review, expiresAt: Date.now() + 80 });
    if (scenario === 'changed') return Response.json({ ...review, action: 'remove' });
    if (scenario === 'problem') return Response.json({ reason: 'PACK_BUSY' });
    return new Response(null, { status: 503 });
  });
  await download.click();
  await button('Retry pack review').click();
  await expect.element(button('Download missing files')).toBeEnabled();
  expect(attempts).toBe(2);
  expect(calls.filter(item => item.url.endsWith('/operations'))).toEqual([]);
});

it('checks expiry at the point of consent even if the expiry timer has not run', async () => {
  const calls = await show();
  await download.click();
  await expect.element(button('Download missing files')).toBeVisible();
  vi.spyOn(Date, 'now').mockReturnValue(review.expiresAt);
  await button('Download missing files').click();
  await expect.element(button('Retry pack review')).toBeVisible();
  expect(calls.some(item => item.url.endsWith('/operations'))).toBe(false);
});

it('does not submit a zero-byte install when the pack arrived during review', async () => {
  await show(url => url.endsWith('/plan') ? Response.json({ ...review, sharedWith: [], affected: [],
    plan: { ...plan, missingBytes: 0, storageBytes: 0, files: plan.files.map(item => ({ ...item, installed: true })) } }) : undefined);
  await download.click();
  await expect.element(page.getByText(/No download needed/)).toBeVisible();
  expect(button('Download missing files').query()).toBeNull();
  await button('Cancel pack review').click();
  await expect.element(download).toHaveFocus();
});

it('does not retry a removal when a refreshed inventory shows that all files are gone', async () => {
  let attempted = false;
  const calls = await show(url => {
    if (url.endsWith('/plan')) return Response.json({ ...review, action: 'remove', packId: 'typescript',
      plan: { ...plan, packs: [{ id: 'typescript', version: 1, label: 'TypeScript' }] } });
    if (url.endsWith('/operations')) {
      attempted = true;
      return new Response(null, { status: 403 });
    }
    if (attempted && url.endsWith('/packs')) return Response.json({ ...storage, packs: [
      { ...storage.packs[0], state: 'missing', installedBytes: 0 },
    ] });
    return undefined;
  });
  await remove.click();
  await button('Remove installed files').click();
  await expect.element(button('Review download for TypeScript')).toBeVisible();
  expect(button('Retry pack review').query()).toBeNull();
  expect(calls.filter(item => item.url.endsWith('/operations'))).toHaveLength(1);
});

it('keeps an active transfer visible through poll and cancel errors until the command resolves', async () => {
  const outstanding = Promise.withResolvers<Response>();
  const late = Promise.withResolvers<Response>();
  let polls = 0;
  const calls = await show(url => {
    if (url.endsWith('/operations')) return outstanding.promise;
    if (url.endsWith('/cancel')) return new Response(null, { status: 409 });
    if (url.includes('/operations/')) return ++polls === 1 ? new Response(null, { status: 409 }) : late.promise;
    return undefined;
  });
  await download.click();
  await button('Download missing files').click();
  await button('Cancel download').click();
  await expect.element(page.getByText(/Could not confirm cancellation/)).toBeVisible();
  await vi.waitFor(() => expect(polls).toBe(2), { timeout: 4500 });
  outstanding.resolve(Response.json({ reason: 'PACK_DOWNLOAD_FAILED' }));
  await expect.element(page.getByText(/Pack download failed/)).toBeVisible();
  late.resolve(Response.json({ ...progress, requestId: calls.find(item => item.url.endsWith('/operations'))!.body['requestId'] }));
  await new Promise(requestAnimationFrame);
  expect(button('Cancel download').query()).toBeNull();
  await expect.element(button('Retry pack review')).toBeEnabled();
});

it('does not show success for an unrelated operation result or treat a cancelled plan as consent', async () => {
  let reviewed = false;
  const calls = await show(url => {
    if (!reviewed && url.endsWith('/plan')) {
      reviewed = true;
      return Response.json({ reason: 'CANCELLED' });
    }
    if (url.endsWith('/operations')) return Response.json({ ...confirmed, requestId: 'unrelated' });
    return undefined;
  });
  await download.click();
  await button('Retry pack review').click();
  await button('Download missing files').click();
  await expect.element(button('Retry pack review')).toBeEnabled();
  expect(root.textContent).not.toContain('Download complete');
  expect(calls.filter(item => item.url.endsWith('/operations'))).toHaveLength(1);
});

it('refreshes storage after a failed local read and allows a new inspection', async () => {
  let reads = 0;
  await show(url => url.endsWith('/packs') && ++reads === 1 ? new Response(null, { status: 503 }) : undefined);
  await expect.element(page.getByText(/Cannot check storage/)).toBeVisible();
  await button('Refresh storage').click();
  await expect.element(download).toBeEnabled();
  expect(reads).toBe(2);
});

it.each(['review', 'operation', 'review error', 'operation error'])('discards a late %s after the editor is retired', async stage => {
  const late = Promise.withResolvers<Response>();
  const operation = stage.startsWith('operation');
  const calls = await show(url => url.endsWith(operation ? '/operations' : '/plan') ? late.promise : undefined);
  await download.click();
  if (operation) await button('Download missing files').click();
  await vi.waitFor(() => expect(calls.at(-1)?.url).toMatch(operation ? /operations$/ : /plan$/));
  await unmount(app!);
  app = undefined;
  if (stage.endsWith('error')) late.reject(new Error('Retired'));
  else late.resolve(Response.json(operation ? { ...confirmed, requestId: calls.at(-1)?.body['requestId'] } : review));
  await new Promise(requestAnimationFrame);
  expect(calls.filter(item => item.url.endsWith('/packs'))).toHaveLength(1);
  expect(calls.filter(item => item.url.endsWith('/operations'))).toHaveLength(operation ? 1 : 0);
});
