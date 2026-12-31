import { mount, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import Portal from '../../routes/Portal.test-helper.svelte';
import '../../portal.css';
import { configuration, defaults, discovery, fullCatalog, indexStatus, plan, repositories, storage } from './information.test-helper.js';

const original = location.href;
const button = (name: string) => page.getByRole('button', { name, exact: true });
const checkbox = (name: string) => page.getByRole('checkbox', { name, exact: true });
const numeric = (name: string) => page.getByRole('spinbutton', { name, exact: true });
const picker = page.getByRole('combobox', { name: 'Repository', exact: true });
const review = button('Review folders and formats');
const save = button('Save settings');
let app: ReturnType<typeof mount>;
let root: HTMLDivElement;
afterEach(async () => {
  await unmount(app);
  root.remove();
  sessionStorage.removeItem('factory.scope');
  history.replaceState(null, '', original);
  vi.unstubAllGlobals();
});

function show(respond?: (url: string, body: unknown, init?: RequestInit) => Response | Promise<Response> | undefined,
  path = '/repositories?connection=one#information') {
  history.replaceState(null, '', path);
  root = document.createElement('div');
  document.body.append(root);
  const writes: { url: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const body: unknown = init?.body && JSON.parse(String(init.body));
    if (url.includes('repository-information') && body) writes.push({ url, body });
    const override = respond?.(url, body, init);
    if (override) return override;
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (url === '/api/setup/status') return Response.json({ state: 'claimed', signInAvailable: true });
    if (url === '/api/authorization/flows') return Response.json({ flow: null });
    if (url === '/api/settings/instance') return Response.json({ repositoryEnabled: true, copilotEnabled: true,
      teamRuns: 'off', visualEvidenceEnabled: false, deviceLabel: 'Host' });
    if (url === '/api/connections' || url === '/api/access-checks') return Response.json({ items: repositories });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    if (url.endsWith('/configuration')) return Response.json({ ...configuration, connectionId: url.split('/')[3] });
    if (url.endsWith('/repository-information')) return Response.json(indexStatus);
    if (url.endsWith('/defaults')) return Response.json(defaults);
    if (url.endsWith('/packs')) return Response.json(storage);
    if (url.endsWith('/discover')) return Response.json(discovery);
    if (url.endsWith('/plan')) return Response.json(plan);
    return Response.json({ items: [], defaultAccountId: null });
  });
  app = mount(Portal, { target: root });
  return writes;
}

it('does not turn a language checkbox into a source approval', async () => {
  const formats = ['markdown', 'typescript'];
  let checks = 0;
  const writes = show((url, _, init) => {
    if (url.endsWith('/repository-information')) return Response.json({ ...indexStatus, state: ++checks === 1 ? 'current' : 'stale' });
    if (url.endsWith('/configuration') && init?.method === 'PUT') {
      return Response.json({ ...configuration, revision: 3, effective: { ...defaults.settings, formats }, override: { formats } });
    }
    return undefined;
  });
  await checkbox('C#').click();
  await expect.element(review).toBeDisabled();
  expect(root.textContent).toContain('Re-index');
  await save.click();
  await expect.element(page.getByText('Out of date', { exact: true })).toBeVisible();
  expect(checks).toBe(2);
  await expect.element(review).toBeEnabled();
  expect(writes).toEqual([{ url: '/api/connections/one/repository-information/configuration',
    body: { version: 1, override: { formats }, binding: configuration.binding, defaultsRevision: 8,
      expectedRevision: 2, requestId: expect.any(String) } }]);
  await button('Use default for Languages and documents').click();
  await expect.element(checkbox('C#')).toBeChecked();
  await button('Discard changes').click();
  await expect.element(checkbox('C#')).not.toBeChecked();
});

it('retires a pending retry on a query-only save without fetching index status or a new review', async () => {
  const waiting = Promise.withResolvers<Response>();
  let retry: AbortSignal | undefined;
  let current = configuration;
  const requests: string[] = [];
  show((url, _, init) => {
    if (url.includes('repository-information')) requests.push(`${init?.method ?? 'GET'} ${url}`);
    if (url.endsWith('/repository-information')) return Response.json({ ...indexStatus, reason: 'PACK_MISSING' });
    if (url.endsWith('/recheck')) {
      if (retry) return Response.json(indexStatus);
      retry = init?.signal ?? undefined;
      return waiting.promise;
    }
    if (url.endsWith('/configuration')) {
      if (init?.method === 'PUT') current = { ...configuration, revision: 3, override: { ranking: { limit: 9 } },
        effective: { ...defaults.settings, ranking: { ...defaults.settings.ranking, limit: 9 } } };
      return Response.json(current);
    }
    return undefined;
  });
  await button('Retry review').click();
  await vi.waitFor(() => expect(retry?.aborted).toBe(false));
  await page.getByText('Ranking', { exact: true }).click();
  await numeric('Result limit').fill('9');
  requests.length = 0;
  await save.click();
  await expect.element(page.getByText('Settings saved.', { exact: true })).toBeVisible();
  waiting.resolve(Response.json(indexStatus));
  await new Promise(requestAnimationFrame);
  expect(requests).toEqual(['PUT /api/connections/one/repository-information/configuration']);
  expect(retry?.aborted).toBe(true);
  await expect.element(button('Retry review')).toBeEnabled();
  await button('Retry review').click();
  await button('Select this page').click();
  await expect.element(button('Download and index')).toBeEnabled();
});

it('discards a late review after switching repositories', async () => {
  const late = Promise.withResolvers<Response>();
  const writes = show(url => url.endsWith('/discover') ? late.promise : undefined);
  await expect.element(checkbox('C#')).toBeVisible();
  await review.click();
  await expect.element(button('Cancel review')).toBeVisible();
  await picker.selectOptions('two');
  await expect.element(page.getByRole('group', { name: 'Repository index for Maps' })).toBeVisible();
  late.resolve(Response.json(discovery));
  await new Promise(requestAnimationFrame);
  expect(root.textContent).not.toContain('./lib');
  expect(writes).toHaveLength(1);
});

it('shows model costs without starting a download', async () => {
  const writes = show();
  const models = page.getByRole('combobox', { name: 'Embedding model' });
  await expect.element(models).toHaveValue('granite');
  const held = models.element().querySelector('option[value="bekko8"]');
  expect(held).toHaveProperty('disabled', true);
  expect(held?.textContent).toContain('164.5 MB');
  const selected = models.element().querySelector('option:checked');
  expect(selected?.textContent).not.toMatch(/Ready|Installed/i);
  const description = document.getElementById(models.element().getAttribute('aria-describedby')!);
  expect(description?.textContent).toMatch(/123\.6 MB.*disabled models.*unsupported queries/i);
  button('Override Embedding model').element().focus();
  await userEvent.tab();
  await expect.element(models).toHaveFocus();
  await userEvent.keyboard('{ArrowDown}');
  await expect.element(models).toHaveValue('granite');
  await expect.element(save).toBeDisabled();
  await expect.element(page.getByText('123.6 MB', { exact: true }).first()).toBeVisible();
  await expect.element(page.getByText(/Fast drafting/)).toBeVisible();
  expect(writes).toEqual([]);
});

it('saves sparse search edits and validates the model floors without approving files', async () => {
  const writes = show();
  await page.getByText('Retrieval', { exact: true }).click();
  await checkbox('Semantic').click();
  await numeric('Candidates per channel').fill('12');
  await page.getByText('Ranking', { exact: true }).click();
  await numeric('Result limit').fill('11');
  await numeric('Semantic threshold').fill('0.7');
  await expect.element(save).toBeDisabled();
  await button('Use default for Semantic threshold').click();
  await numeric('Exact weight').fill('1.5');
  await expect.element(page.getByText(/next search.*no re-index/i)).toBeVisible();
  await save.click();
  await expect.element(save).toBeDisabled();
  expect(writes).toHaveLength(1);
  expect(writes[0]?.body).toMatchObject({ override: { retrieval: { semantic: false, perChannel: 12 },
    ranking: { weights: { semantic: 0, exact: 1.5 }, limit: 11 } } });
});

it('guards picker, tab, connect, defaults and route changes and restores keyboard focus', async () => {
  await page.viewport(1080, 720);
  show();
  await checkbox('TypeScript').click();
  await picker.selectOptions('two');
  await button('Keep editing').click();
  await expect.element(picker).toHaveValue('one');
  const tab = page.getByRole('tab', { name: 'Information' });
  await tab.click();
  await userEvent.keyboard('{Home}');
  await button('Keep editing').click();
  await expect.element(tab).toHaveFocus();
  for (const action of [button('Connect repository'), button('Factory defaults'),
    page.getByRole('navigation', { name: 'Factory' }).getByRole('link', { name: 'Settings', exact: true })]) {
    await action.click();
    await button('Keep editing').click();
    await expect.element(checkbox('TypeScript')).not.toBeChecked();
  }
  await picker.selectOptions('two');
  await page.getByRole('dialog').getByRole('button', { name: 'Discard changes' }).click();
  await expect.element(picker).toHaveValue('two');
  await expect.element(checkbox('TypeScript')).toBeChecked();
});

it('guards same-query editor links and Back without losing the previous entry or trapping the skip link', async () => {
  show();
  const path = '/repositories?connection=one';
  const link = document.createElement('a');
  link.href = `${path}#defaults`;
  root.append(link);
  await checkbox('C#').click();
  link.click();
  await button('Keep editing').click();
  expect(location.hash).toBe('#information');
  await expect.element(checkbox('C#')).not.toBeChecked();
  (root.querySelector('a[href="#workspace"]') as HTMLAnchorElement).click();
  await expect.element(page.getByRole('main')).toHaveFocus();
  await expect.element(checkbox('C#')).not.toBeChecked();
  link.click();
  const discard = page.getByRole('dialog').getByRole('button', { name: 'Discard changes' });
  await discard.click();
  await expect.element(button('Back to repositories')).toBeVisible();
  await checkbox('Markdown').click();
  history.back();
  await button('Keep editing').click();
  await expect.poll(() => location.hash).toBe('#defaults');
  await expect.element(checkbox('Markdown')).not.toBeChecked();
  history.back();
  await discard.click();
  await expect.element(review).toBeEnabled();
  expect(location.hash).toBe('#information');
  await checkbox('TypeScript').click();
  history.forward();
  await button('Keep editing').click();
  await expect.poll(() => location.hash).toBe('#information');
  await expect.element(checkbox('TypeScript')).not.toBeChecked();
});

it('requires a new Factory impact preview for every change and saves its exact digest', async () => {
  const digest = 'e'.repeat(64);
  const writes = show(url => url.endsWith('/preview') ? Response.json({ version: 1, digest, affected: [
    { connectionId: 'one', rebuild: true }, { connectionId: 'two', rebuild: false },
  ] }) : undefined);
  await button('Factory defaults').click();
  await checkbox('TypeScript').click();
  await button('Review impact').click();
  const affected = page.getByRole('region', { name: 'Affected repositories' });
  await expect.element(affected).toMatchTextContent(/atlas\/navigator: Re-index required/);
  await expect.element(affected).toMatchTextContent(/Maps: Applies to the next search/);
  await checkbox('C#').click();
  expect(button('Save Factory defaults').query()).toBeNull();
  await button('Review impact').click();
  await button('Save Factory defaults').click();
  await expect.element(button('Review impact')).toBeDisabled();
  expect(writes.map(write => write.url)).toEqual(['/api/repository-information/defaults/preview',
    '/api/repository-information/defaults/preview', '/api/repository-information/defaults']);
  expect(writes[2]?.body).toEqual({ version: 1, expectedRevision: 8, requestId: expect.any(String), previewDigest: digest,
    settings: { ...defaults.settings, formats: ['markdown'] } });
});

const rebound = { ...repositories[1], generation: 2, name: 'Replacement', repoId: 'new' };

it.each(['owner account', 'instance settings', 'repository connections'] as const)('keeps edits when retrying a transient %s failure', async part => {
  const endpoint = { 'owner account': '/api/me', 'instance settings': '/api/settings/instance',
    'repository connections': '/api/connections' }[part];
  let retrying = false;
  show(url => {
    if (url === '/api/authorization/flows' && !retrying) return new Response(null, { status: 503 });
    if (url === endpoint && retrying) return new Response(null, { status: 503 });
    return undefined;
  });
  await checkbox('TypeScript').click();
  retrying = true;
  await button('Retry repositories').click();
  await expect.element(page.getByText(`Could not load ${part}.`)).toBeVisible();
  await expect.element(checkbox('TypeScript')).not.toBeChecked();
  await expect.element(save).toBeEnabled();
});

it.each(['unchanged', 'verified', 'rebound', 'denied'])('pins an implicit Classic Git selection when GitHub appears first (%s)', async change => {
  const access = Promise.withResolvers<Response>();
  const reads: string[] = [];
  sessionStorage.setItem('factory.scope', 'other');
  let generation = 1;
  const writes = show(url => {
    if (url === '/api/connections') return Response.json({ items: [
      change === 'verified' ? { ...repositories[1], access: 'unchecked' } : repositories[1],
    ] });
    if (url === '/api/access-checks') return access.promise;
    if (url.endsWith('/configuration')) {
      reads.push(url);
      return Response.json({ ...configuration, connectionId: url.split('/')[3], generation });
    }
    if (url.endsWith('/repository-information')) return Response.json({ ...indexStatus, generation });
    return undefined;
  }, '/repositories#information');
  await checkbox('TypeScript').click();
  await expect.element(save).toBeEnabled();
  if (change === 'rebound') generation = 2;
  const next = change === 'rebound' ? rebound : change === 'denied' ? { ...repositories[1], access: 'denied' } : repositories[1];
  access.resolve(Response.json({ items: [repositories[0], next] }));
  await vi.waitFor(() => expect(picker.element().querySelector('option[value="one"]')).not.toBeNull());
  expect(picker.element()).toHaveProperty('value', 'two');
  if (change === 'unchanged' || change === 'verified') {
    await expect.element(checkbox('TypeScript')).not.toBeChecked();
    await expect.element(save).toBeEnabled();
    expect(sessionStorage.getItem('factory.scope')).toBe('other');
    expect(reads).toHaveLength(1);
    await picker.selectOptions('one');
    await page.getByRole('dialog').getByRole('button', { name: 'Discard changes' }).click();
    await expect.element(picker).toHaveValue('one');
    expect(location.search).toBe('?connection=one');
    expect(sessionStorage.getItem('factory.scope')).toBe('other');
  } else if (change === 'rebound') {
    await expect.element(page.getByRole('group', { name: 'Repository index for Replacement' })).toBeVisible();
    await expect.element(checkbox('TypeScript')).toBeChecked();
    await expect.element(save).toBeDisabled();
  } else {
    await expect.element(page.getByText('Access denied', { exact: true })).toBeVisible();
    expect(save.query()).toBeNull();
    expect(reads).toHaveLength(1);
  }
  expect(writes).toEqual([]);
});

it.each(['visible', 'pending'])('retires a %s Factory preview on rebinding without discarding the draft', async stage => {
  const access = Promise.withResolvers<Response>();
  const late = Promise.withResolvers<Response>();
  const result = () => Response.json({ version: 1, digest: plan.digest, affected: [{ connectionId: 'two', rebuild: true }] });
  let previews = 0;
  const writes = show(url => {
    if (url === '/api/access-checks') return access.promise;
    if (url.endsWith('/preview')) return ++previews === 1 && stage === 'pending' ? late.promise : result();
    return undefined;
  }, '/repositories#defaults');
  await checkbox('TypeScript').click();
  await button('Review impact').click();
  await vi.waitFor(() => expect(previews).toBe(1));
  const affected = page.getByRole('region', { name: 'Affected repositories' });
  if (stage === 'visible') await expect.element(affected).toMatchTextContent(/Maps: Re-index/);
  access.resolve(Response.json({ items: [repositories[0], rebound] }));
  await expect.element(button('Review impact')).toBeEnabled();
  late.resolve(result());
  await new Promise(requestAnimationFrame);
  expect(button('Save Factory defaults').query()).toBeNull();
  await expect.element(checkbox('TypeScript')).not.toBeChecked();
  expect(writes).toHaveLength(1);
  await button('Review impact').click();
  await expect.element(affected).toMatchTextContent(/Replacement: Re-index/);
});

it.each(['visible', 'pending'])('retires a %s pack review and reinspects affected IDs on rebinding', async stage => {
  const access = Promise.withResolvers<Response>();
  const late = Promise.withResolvers<Response>();
  const result = () => Response.json({ version: 1, digest: plan.digest, action: 'download', packId: 'granite', plan,
    affected: ['two'], sharedWith: [], expiresAt: Date.now() + 60_000 });
  let plans = 0;
  let reads = 0;
  const writes = show(url => {
    if (url === '/api/access-checks') return access.promise;
    if (url.endsWith('/packs') && ++reads > 1) return Response.json({ ...storage,
      packs: storage.packs.map(pack => ({ ...pack, affected: [] })) });
    if (url.endsWith('/plan')) return ++plans === 1 && stage === 'pending' ? late.promise : result();
    return undefined;
  }, '/repositories#defaults');
  await page.getByText('Pack storage', { exact: true }).click();
  const download = button('Review download for Granite 97M Multilingual R2');
  await download.click();
  await vi.waitFor(() => expect(plans).toBe(1));
  if (stage === 'visible') await expect.element(button('Download missing files')).toBeEnabled();
  access.resolve(Response.json({ items: [repositories[0], rebound] }));
  await expect.element(download).toBeEnabled();
  late.resolve(result());
  await new Promise(requestAnimationFrame);
  expect(button('Download missing files').query()).toBeNull();
  expect(page.getByText(/Affected repositories: .*Replacement/).query()).toBeNull();
  expect(reads).toBe(2);
  expect(writes).toHaveLength(1);
  await download.click();
  await expect.element(page.getByText(/Affected repositories: Replacement/)).toBeVisible();
});

it.each(['cancel', 'sign out', 'completion'])('protects access to a running download across navigation until %s', async action => {
  await page.viewport(1080, 720);
  const operation = Promise.withResolvers<Response>();
  const access = Promise.withResolvers<Response>();
  let signal: AbortSignal | null | undefined;
  let signedOut = false;
  const writes = show((url, _, init) => {
    if (url === '/api/access-checks') return access.promise;
    if (url.endsWith('/plan')) return Response.json({ version: 1, digest: plan.digest, action: 'download',
      packId: 'granite', plan, affected: ['two'], sharedWith: [], expiresAt: Date.now() + 60_000 });
    if (url.endsWith('/operations')) { signal = init?.signal; return operation.promise; }
    if (url.endsWith('/cancel')) { operation.resolve(Response.json({ reason: 'CANCELLED' })); return Response.json({}); }
    if (url === '/api/auth/logout') { signedOut = true; return new Response(null, { status: 204 }); }
    if (signedOut && url === '/api/me') return new Response(null, { status: 401 });
    return undefined;
  }, '/repositories?connection=two#defaults');
  await page.getByText('Pack storage', { exact: true }).click();
  await button('Review download for Granite 97M Multilingual R2').click();
  await button('Download missing files').click();
  await vi.waitFor(() => expect(signal?.aborted).toBe(false));
  const cancel = button('Cancel download');
  const settings = page.getByRole('navigation', { name: 'Factory' }).getByRole('link', { name: 'Settings', exact: true });
  access.resolve(Response.json({ items: [repositories[0], rebound] }));
  await expect.element(cancel).toBeEnabled();
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
  for (const leave of [button('Back to repositories'), settings]) {
    await leave.click();
    await expect.element(page.getByRole('dialog')).toMatchTextContent(/progress.*cancel/i);
    await button('Stay here').click();
    await expect.element(cancel).toBeEnabled();
    expect(signal?.aborted).toBe(false);
  }
  const { requestId } = writes[1]!.body as { requestId: string };
  if (action === 'completion') {
    await settings.click();
    await expect.element(button('Stay here')).toBeVisible();
    operation.resolve(Response.json({ version: 1, requestId, state: 'confirmed', done: 1, total: 1 }));
    await expect.element(page.getByText(/Download complete/)).toBeVisible();
    expect(page.getByRole('dialog').query()).toBeNull();
    await settings.click();
    await expect.poll(() => location.pathname).toBe('/settings');
  } else if (action === 'cancel') {
    await cancel.click();
    await expect.element(page.getByText(/Download cancelled/)).toBeVisible();
    expect(writes.at(-1)?.url).toBe(`/api/repository-information/packs/operations/${requestId}/cancel`);
    await button('Back to repositories').click();
    await expect.element(picker).toHaveValue('two');
  } else {
    await page.getByRole('button', { name: 'Account: Owner' }).click();
    await button('Sign out').click();
    await button('Leave anyway').click();
    await expect.poll(() => location.pathname).toBe('/settings');
    expect(signedOut).toBe(true);
    expect(signal?.aborted).toBe(true);
    operation.resolve(Response.json({ reason: 'CANCELLED' }));
    await new Promise(requestAnimationFrame);
    expect(cancel.query()).toBeNull();
    expect(writes).toHaveLength(2);
  }
});

it('preserves a conflicting Classic Git draft until a confirmed reload and clears sparse groups on reset', async () => {
  let conflict = true;
  const writes = show((url, _, init) => {
    if (!url.endsWith('/configuration')) return;
    if (init?.method === 'PUT' && conflict) return Response.json({ code: 'ACTION_UNAVAILABLE' }, { status: 409 });
    return Response.json({ ...configuration, connectionId: 'two', generation: 1,
      override: { model: 'granite', retrieval: { graph: false }, ranking: { weights: { lexical: 2 } } },
      revision: conflict ? 2 : 3 });
  }, '/repositories?connection=two#information');
  await button('Use default for Embedding model').click();
  await page.getByText('Retrieval', { exact: true }).click();
  await button('Use default for Verified links').click();
  await page.getByText('Ranking', { exact: true }).click();
  await button('Use default for Lexical weight').click();
  await checkbox('Markdown').click();
  await save.click();
  await expect.element(button('Reload settings')).toBeEnabled();
  await expect.element(save).toBeDisabled();
  await expect.element(checkbox('Markdown')).not.toBeChecked();
  await button('Reload settings').click();
  await button('Keep editing').click();
  await expect.element(checkbox('Markdown')).not.toBeChecked();
  conflict = false;
  await button('Reload settings').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Discard changes' }).click();
  await expect.element(checkbox('Markdown')).toBeChecked();
  await button('Reset all to Factory defaults').click();
  await save.click();
  await expect.element(save).toBeDisabled();
  expect(writes).toMatchObject([{ body: { expectedRevision: 2 } }, { body: { expectedRevision: 3 } }]);
  expect(writes.map(item => (item.body as { override: object }).override)).toEqual([{ formats: ['csharp', 'typescript'] }, {}]);
  expect(writes[0]?.url).toContain('/two/');
});

it('saves explicit automatic detection over narrowed defaults and pins individual inherited settings', async () => {
  const narrow = { ...defaults.settings, formats: ['markdown'] };
  const writes = show(url => url.endsWith('/configuration') ? Response.json({ ...configuration, defaults: narrow, effective: narrow }) : undefined);
  await button('Use automatic detection').click();
  await expect.element(checkbox('C#')).toBeChecked();
  await button('Override Embedding model').click();
  await page.getByText('Retrieval', { exact: true }).click();
  await button('Override Exact').click();
  await checkbox('Verified links').click();
  await page.getByText('Ranking', { exact: true }).click();
  await button('Override Result limit').click();
  await numeric('Corroboration score').fill('0.77');
  await save.click();
  await expect.element(save).toBeDisabled();
  expect(writes[0]?.body).toMatchObject({ override: { formats: null, model: 'granite', retrieval: { exact: true, graph: false },
    ranking: { limit: 8, corroboration: 0.77 } } });
});

it('does not send impossible channel, weight, range or format combinations', async () => {
  const writes = show();
  await checkbox('TypeScript').click();
  await checkbox('C#').click();
  await checkbox('Markdown').click();
  await expect.element(save).toBeDisabled();
  await checkbox('Markdown').click();
  await page.getByText('Retrieval', { exact: true }).click();
  for (const name of ['Exact', 'Lexical', 'Semantic']) await checkbox(name).click();
  await expect.element(save).toBeDisabled();
  await checkbox('Exact').click();
  await numeric('Link seeds').fill('9');
  await expect.element(save).toBeDisabled();
  await button('Use default for Link seeds').click();
  await page.getByText('Ranking', { exact: true }).click();
  await numeric('Lexical weight').fill('0.7');
  await expect.element(save).toBeDisabled();
  await numeric('Lexical weight').fill('0');
  await numeric('Exact weight').fill('0');
  await expect.element(save).toBeDisabled();
  await button('Use default for Exact weight').click();
  await expect.element(save).toBeEnabled();
  await numeric('Corroboration score').fill('0.98');
  await expect.element(save).toBeDisabled();
  expect(writes).toHaveLength(0);
});

it.each([400, 403, 503, 204])('does not discard edits on an invalid or unconfirmed save (%i)', async status => {
  show((url, _, init) => url.endsWith('/configuration') && init?.method === 'PUT' ? new Response(null, { status }) : undefined);
  await checkbox('TypeScript').click();
  await save.click();
  await expect.element(button('Reload settings')).toBeVisible();
  await expect.element(checkbox('TypeScript')).not.toBeChecked();
  await expect.element(review).toBeDisabled();
});

it('rechecks the binding and settings before folder discovery and before dispatch', async () => {
  let revision = 3;
  let reads = 0;
  const writes = show(url => url.endsWith('/configuration')
    ? Response.json({ ...configuration, revision: ++reads === 1 ? 2 : revision }) : undefined);
  await review.click();
  await expect.element(button('Reload settings')).toBeEnabled();
  expect(writes).toEqual([]);
  await button('Reload settings').click();
  await review.click();
  await button('Select this page').click();
  await button('Download and index').click();
  revision++;
  await page.getByRole('dialog').getByRole('button', { name: 'Download and index' }).click();
  await expect.element(button('Reload settings')).toBeVisible();
  expect(writes.map(item => item.url.split('/').at(-1))).toEqual(['discover', 'plan']);
});

it('handles a stale connection and a missing catalog without opening folder review', async () => {
  let reads = 0;
  show(url => url.endsWith('/configuration') ? Response.json(++reads === 1 ? { ...configuration, generation: 5 } :
    reads === 2 ? { ...configuration, catalog: null } : configuration) : undefined);
  await expect.element(review).toBeDisabled();
  await button('Reload settings').click();
  await expect.element(page.getByText(/Could not confirm Information settings/)).toBeVisible();
  await button('Reload settings').click();
  await expect.element(review).toBeEnabled();
});

it('allows factory provisioning before connecting and guards a changed default on return', async () => {
  const writes = show(url => {
    if (url === '/api/connections' || url === '/api/access-checks') return Response.json({ items: [] });
    if (url.endsWith('/defaults')) return Response.json({ ...defaults, settings: { ...defaults.settings, formats: ['typescript'] } });
    if (url.endsWith('/preview')) return Response.json({ version: 1, digest: plan.digest, affected: [] });
    if (url.endsWith('/packs')) return Response.json({ reason: 'PACK_STORAGE_FAILED' });
    return undefined;
  }, '/repositories');
  await button('Factory defaults').click();
  await button('Reset to release defaults').click();
  await button('Review impact').click();
  await expect.element(page.getByText(/No existing repository changes/)).toBeVisible();
  await button('Back to repositories').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Discard changes' }).click();
  await expect.element(page.getByText(/No repositories connected/)).toBeVisible();
  expect(writes).toHaveLength(1);
});

it('keeps the estimate to the right or immediately before actions at narrow widths and text zoom', async () => {
  show(url => url.endsWith('/configuration') ? Response.json({ ...configuration, catalog: fullCatalog }) : undefined);
  const costs = page.getByRole('complementary', { name: 'Information costs' });
  const fields = page.getByRole('group', { name: 'Repository settings' });
  const viewport = [innerWidth, innerHeight] as const;
  try {
    for (const width of [1440, 1080, 616, 390, 320]) {
      await page.viewport(width, 720);
      await expect.element(costs).toBeVisible();
      const a = fields.element().getBoundingClientRect(), b = costs.element().getBoundingClientRect();
      if (width === 320) {
        const model = page.getByRole('combobox', { name: 'Embedding model' }).element() as HTMLSelectElement;
        const style = getComputedStyle(model);
        const context = document.createElement('canvas').getContext('2d')!;
        context.font = style.font;
        const text = model.selectedOptions[0]!.text;
        const available = model.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 20;
        expect(text).toContain('Granite 97M Multilingual R2');
        expect(context.measureText(text).width).toBeLessThanOrEqual(available);
      }
      if (width >= 1080) {
        expect(b.left).toBeGreaterThanOrEqual(a.right - 1);
        expect(review.element().getBoundingClientRect().bottom, `${width}px wide`).toBeLessThanOrEqual(720);
      } else {
        expect(b.top).toBeGreaterThanOrEqual(a.bottom);
        expect(review.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(b.bottom);
      }
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    }
    await page.viewport(1080, 720);
    document.documentElement.style.fontSize = '200%';
    await page.getByText('Ranking', { exact: true }).click();
    await expect.element(numeric('Result limit')).toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(innerWidth);
  } finally {
    document.documentElement.style.removeProperty('font-size');
    await page.viewport(...viewport);
  }
});

it('adapts to new ready model recipes and validates their own thresholds before saving', async () => {
  const catalog = { ...defaults.catalog, models: [...defaults.catalog.models, { ...defaults.catalog.models[0]!,
    id: 'other', label: 'Other', bytes: 42000, minimumThreshold: 0.9, minimumCorroboration: 0.8 }] };
  const writes = show(url => url.endsWith('/configuration') ? Response.json({ ...configuration, catalog }) : undefined);
  await page.getByRole('combobox', { name: 'Embedding model' }).selectOptions('other');
  await expect.element(save).toBeDisabled();
  await page.getByText('Ranking', { exact: true }).click();
  await numeric('Semantic threshold').fill('0.91');
  await numeric('Corroboration score').fill('0.8');
  await save.click();
  await expect.element(save).toBeDisabled();
  expect(writes[0]?.body).toMatchObject({ override: { model: 'other', ranking: { threshold: 0.91, corroboration: 0.8 } } });
});

it('sends only the reviewed plan digest with an explicit folder command', async () => {
  const writes = show(url => {
    if (url.endsWith('/plan')) return Response.json({ ...plan,
      packs: [...plan.packs, { id: 'typescript', label: 'TypeScript', version: 1 }],
      files: [...plan.files, { ...plan.files[0], packIds: ['typescript'], name: 'syntax.wasm', bytes: 1, installed: true }],
    });
    if (url.endsWith('/operations')) return Response.json({ ...indexStatus, state: 'current' });
    return undefined;
  });
  await review.click();
  await button('Select this page').click();
  const reviewed = page.getByRole('complementary', { name: 'Reviewed files' });
  await expect.element(reviewed).toBeVisible();
  expect(reviewed.getByText('model.onnx', { exact: true }).element().parentElement?.textContent).toContain('Granite 97M');
  expect(reviewed.getByText('syntax.wasm', { exact: true }).element().parentElement?.textContent).toMatch(/TypeScript.*1 byte ·/);
  await button('Download and index').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Download and index' }).click();
  await expect.element(review).toBeEnabled();
  expect(writes.at(-1)?.body).toEqual({ action: 'index', planDigest: plan.digest, selected: [0], requestId: expect.any(String),
    generation: 1, expectedSource: indexStatus.source, expectedHead: null, discovery: discovery.fingerprint });
});

it('rejects a late save bound to a different connection, preserving the owner’s original draft', async () => {
  show((url, _, init) => url.endsWith('/configuration') && init?.method === 'PUT'
    ? Response.json({ ...configuration, binding: 'a'.repeat(64), override: { formats: ['markdown'] } }) : undefined);
  await button('Override Languages and documents').click();
  await save.click();
  await expect.element(button('Reload settings')).toBeEnabled();
  await checkbox('TypeScript').click();
  await expect.element(checkbox('C#')).toBeChecked();
  await expect.element(save).toBeDisabled();
});

it.each(['load', 'preview', 'save'])('retires a pending %s on navigation', async stage => {
  const waiting = Promise.withResolvers<Response>();
  let request: AbortSignal | undefined;
  show((url, _, init) => {
    if (stage === 'preview' ? url.endsWith('/preview') :
      url.endsWith('/configuration') && (stage === 'save' ? init?.method === 'PUT' : !request)) {
      request = init?.signal ?? undefined;
      return waiting.promise;
    }
    return undefined;
  });
  if (stage === 'preview') await button('Factory defaults').click();
  if (stage !== 'load') {
    await checkbox('Markdown').click();
    await (stage === 'preview' ? button('Review impact') : save).click();
  }
  await vi.waitFor(() => expect(request?.aborted).toBe(false));
  if (stage === 'preview') await button('Back to repositories').click();
  else await picker.selectOptions('two');
  if (stage !== 'load') await page.getByRole('dialog').getByRole('button', { name: 'Discard changes' }).click();
  await vi.waitFor(() => expect(request?.aborted).toBe(true));
  if (stage === 'preview') waiting.resolve(Response.json({ version: 1, digest: plan.digest, affected: [] }));
  else waiting.reject(new Error('Retired request'));
  await new Promise(requestAnimationFrame);
  await expect.element(checkbox('Markdown')).toBeChecked();
  expect(button('Reload settings').query()).toBeNull();
});

it('blocks adoption until an explicit selection of a ready model and the matching original scope', async () => {
  show(url => {
    if (url.endsWith('/configuration')) return Response.json({ ...configuration, override: { model: 'bekko8' } });
    if (url.endsWith('/repository-information')) return Response.json({ ...indexStatus, state: 'blocked', reason: 'ADOPTION_REQUIRED' });
    return undefined;
  });
  await expect.element(page.getByText('Verification', { exact: true })).toBeVisible();
  await expect.element(review).toBeDisabled();
  await page.getByRole('combobox', { name: 'Embedding model' }).selectOptions('granite');
  await expect.element(save).toBeEnabled();
});

it('does not submit an index command after losing access during final verification', async () => {
  let fail = false;
  const writes = show(url => fail && url.endsWith('/configuration') ? new Response(null, { status: 403 }) : undefined);
  await review.click();
  await button('Select this page').click();
  await button('Download and index').click();
  fail = true;
  await page.getByRole('dialog').getByRole('button', { name: 'Download and index' }).click();
  await expect.element(page.getByText(/Check repository permissions/)).toBeVisible();
  expect(writes).toHaveLength(2);
});

it('dismisses the index confirmation when its connection is replaced', async () => {
  const access = Promise.withResolvers<Response>();
  const writes = show(url => url === '/api/access-checks' ? access.promise : undefined, '/repositories?connection=two#information');
  await review.click();
  await button('Select this page').click();
  await button('Download and index').click();
  const dialog = page.getByRole('dialog');
  await expect.element(dialog).toMatchTextContent(/Maps:/);
  access.resolve(Response.json({ items: [repositories[0], rebound] }));
  await expect.element(page.getByRole('group', { name: 'Repository index for Replacement' })).toBeVisible();
  expect(dialog.query()).toBeNull();
  expect(writes.map(item => item.url.split('/').at(-1))).toEqual(['discover', 'plan']);
});

it('keeps a newer folder review when a cancelled final verification arrives late', async () => {
  const waiting = Promise.withResolvers<Response>();
  let reads = 0;
  const writes = show(url => url.endsWith('/configuration') && ++reads === 3 ? waiting.promise : undefined);
  await review.click();
  await button('Select this page').click();
  await button('Download and index').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Download and index' }).click();
  await vi.waitFor(() => expect(reads).toBe(3));
  await button('Cancel review').click();
  await review.click();
  await expect.element(button('Select this page')).toBeVisible();
  waiting.reject(new Error('Retired verification'));
  await new Promise(requestAnimationFrame);
  await expect.element(button('Select this page')).toBeVisible();
  expect(writes).toHaveLength(3);
});

it.each([false, true])('summarizes exact costs beside the folders and before the action on narrow screens (warm: %s)', async warm => {
  const writes = show(url => url.endsWith('/plan') && warm ? Response.json({ ...plan, missingBytes: 0, storageBytes: 0,
    files: plan.files.map(item => ({ ...item, installed: true })) }) : undefined);
  const viewport = [innerWidth, innerHeight] as const;
  try {
    await page.viewport(1080, 720);
    await review.click();
    await expect.element(page.getByText(/Detected.*TypeScript: 17.*C#: 2/)).toBeVisible();
    await button('Select this page').click();
    const costs = page.getByRole('complementary', { name: 'Reviewed files' });
    const group = page.getByRole('group', { name: 'Discovered folders and formats' });
    const action = button(warm ? 'Index repository' : 'Download and index');
    await expect.element(action).toBeEnabled();
    await expect.element(costs).toMatchTextContent(warm ? /No download needed/ : /98,247,878 bytes to download/);
    expect(costs.element().getBoundingClientRect().left).toBeGreaterThanOrEqual(group.element().getBoundingClientRect().right);
    for (const width of [616, 390, 320]) {
      await page.viewport(width, 720);
      expect(costs.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(group.element().getBoundingClientRect().bottom);
      expect(action.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(costs.element().getBoundingClientRect().bottom);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    }
    await button('Clear this page').click();
    expect(costs.query()).toBeNull();
    await expect.element(button('Index repository')).toBeDisabled();
    expect(writes).toHaveLength(2);
  } finally { await page.viewport(...viewport); }
});
