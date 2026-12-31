import { mount, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import Portal from '../../routes/Portal.test-helper.svelte';
import '../../portal.css';

const hosted = {
  id: 'one', repoId: 'work', name: 'Navigator', provider: 'github', host: 'github.com', generation: 1,
  repositoryUrl: 'https://github.com/atlas/navigator', accountLabel: 'Team', state: 'connected', access: 'checked',
};
const local = {
  ...hosted, id: 'two', repoId: 'other', name: 'Maps', provider: 'local_git', host: 'local',
  repositoryUrl: '/issues?repo=other', accountLabel: 'Classic Git', targetBranch: 'stable',
};
const rail = (name: string) => page.getByRole('navigation', { name: 'Factory' }).getByRole('link', { name, exact: true });
const picker = page.getByRole('combobox', { name: 'Repository', exact: true });
const tab = (name: string) => page.getByRole('tab', { name, exact: true });
const original = location.href;
let app: ReturnType<typeof mount>;
let root: HTMLDivElement;
afterEach(async () => {
  await unmount(app);
  root.remove();
  sessionStorage.removeItem('factory.scope');
  history.replaceState(null, '', original);
  vi.unstubAllGlobals();
});

function show(path: string, respond?: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined) {
  history.replaceState(null, '', path);
  root = document.createElement('div');
  document.body.append(root);
  const wire = vi.fn(async (url: string, init?: RequestInit) => {
    const override = respond?.(url, init);
    if (override) return override;
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (url === '/api/setup/status') return Response.json({ state: 'claimed', signInAvailable: true });
    if (url === '/api/authorization/flows') return Response.json({ flow: null });
    if (url === '/api/settings/instance') return Response.json({
      repositoryEnabled: true, copilotEnabled: true, teamRuns: 'off', visualEvidenceEnabled: false, deviceLabel: 'Host',
    });
    if (url === '/api/copilot/run-defaults') return Response.json({ workMode: null, plannerModel: null,
      implementerModel: null, reviewerModel: null, mergerModel: null });
    if (url === '/api/connections' || url === '/api/access-checks') return Response.json({ items: [hosted, local] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    return Response.json({ items: [], defaultAccountId: null });
  });
  vi.stubGlobal('fetch', wire);
  app = mount(Portal, { target: root });
  return wire;
}

it('opens repository management from the Factory rail and legacy URL without changing work scope', async () => {
  await page.viewport(1080, 720);
  sessionStorage.setItem('factory.scope', 'work');
  show('/settings/repository?connection=two#artifact-branch');
  await expect.element(rail('Repositories')).toHaveAttribute('aria-current', 'page');
  await expect.element(picker).toHaveValue('two');
  await expect.element(tab('Artifact branch')).toHaveAttribute('aria-selected', 'true');
  expect(location.pathname).toBe('/settings/repository');
  await rail('Settings').click();
  await expect.element(page.getByRole('heading', { name: 'Account' })).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'Copilot access' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Disable repository authorization' })).toBeVisible();
  expect(page.getByRole('button', { name: /Disconnect Maps/ }).query()).toBeNull();
  await rail('Repositories').click();
  await expect.element(picker).toHaveValue('one');
  await tab('Connection').click();
  await userEvent.keyboard('{End}');
  await expect.element(tab('Information')).toHaveFocus();
  await expect.element(page.getByRole('group', { name: 'Repository index for Navigator' })).toBeVisible();
  await picker.selectOptions('two');
  await expect.element(page.getByRole('group', { name: 'Repository index for Maps' })).toBeVisible();
  expect(tab('Local copy').query()).toBeNull();
  expect(location.pathname + location.search + location.hash).toBe('/repositories?connection=two#information');
  await expect.element(rail('Runs')).toHaveAttribute('href', '/runs?repo=work');
  expect(sessionStorage.getItem('factory.scope')).toBe('work');
});

it('discards the URL only after confirming Back within Repositories', async () => {
  show('/repositories');
  await expect.element(picker).toBeVisible();
  const link = document.createElement('a');
  link.href = '/repositories#connect';
  root.append(link);
  link.click();
  const input = page.getByLabelText('GitHub repository URL');
  await input.fill(hosted.repositoryUrl);
  history.back();
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await expect.element(input).toHaveValue(hosted.repositoryUrl);
  history.back();
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await expect.element(picker).toBeVisible();
  history.forward();
  await expect.element(input).toHaveValue('');
});

it('guards a draft URL, preserves it on cancelled approval and restores focus', async () => {
  await page.viewport(1080, 720);
  show('/repositories', (url, init) => {
    if (url === '/api/authorization/flows' && init?.method === 'POST') {
      return Response.json({ flowId: 'approval', target: { purpose: 'repository', repository: 'atlas/maps' }, browserInstructions: { userCode: 'TEST-CODE' } });
    }
    if (url === '/api/authorization/flows/approval' && init?.method === 'DELETE') return new Response(null, { status: 204 });
    return undefined;
  });
  const connect = page.getByRole('button', { name: 'Connect repository' });
  const url = page.getByLabelText('GitHub repository URL');
  await connect.click();
  await expect.element(url).toHaveFocus();
  await url.fill('https://github.com/atlas/maps');
  await rail('Settings').click();
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await page.getByRole('button', { name: 'Connect GitHub' }).click();
  await expect.element(page.getByText('Connect atlas/maps', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel authorization' }).click();
  await expect.element(url).toHaveValue('https://github.com/atlas/maps');
  await expect.element(url).toHaveFocus();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect.element(connect).toHaveFocus();
});

it.each([
  { target: { purpose: 'copilot' }, label: 'Link GitHub Copilot', href: '/settings#connections' },
  { target: { purpose: 'repository', repository: 'atlas/charts' }, label: 'Connect atlas/charts', href: '/repositories#connect' },
  { target: { purpose: 'repository', repository: 'atlas/navigator', existing: { id: 'one', generation: 1 } },
    label: 'Connect atlas/navigator', href: '/repositories#connect' },
  { target: { purpose: 'repository', repository: 'atlas/navigator', reconnect: { id: 'one', generation: 1 } },
    label: 'Reconnect atlas/navigator', href: '/repositories?connection=one' },
])('only resumes $label at its own destination', async ({ target, label, href }) => {
  const wire = show('/settings/repository?connection=two', url => url === '/api/authorization/flows'
    ? Response.json({ flow: { flowId: 'pending', target, browserInstructions: { userCode: 'TEST-CODE' } } }) : undefined);
  await expect.element(picker).toHaveValue('two');
  const resume = page.getByRole('link', { name: label, exact: true });
  await expect.element(resume).toHaveAttribute('href', href);
  expect(root.textContent).not.toContain('TEST-CODE');
  expect(page.getByRole('button', { name: 'Check approval' }).query()).toBeNull();
  expect(page.getByRole('button', { name: 'Cancel authorization' }).query()).toBeNull();
  await resume.click();
  await expect.element(page.getByText('TEST-CODE')).toBeVisible();
  await expect.element(page.getByText(label, { exact: true })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Check approval' })).toBeEnabled();
  expect(wire.mock.calls.some(([url, init]) => url.startsWith('/api/authorization/flows') && init?.method)).toBe(false);
});

it.each(['reconnect', 'existing'])('only offers cancellation when a resumed %s approval lost its reviewed generation', async kind => {
  const adding = kind === 'existing';
  show(adding ? '/repositories#connect' : '/repositories?connection=one', url => url === '/api/authorization/flows' ? Response.json({ flow: {
    flowId: 'old', target: { purpose: 'repository', repository: 'atlas/navigator', [kind]: { id: 'one', generation: 2 } },
    browserInstructions: { userCode: 'TEST-CODE' },
  } }) : undefined);
  await expect.element(page.getByText(/connection changed/i)).toBeVisible();
  expect(root.textContent).not.toContain('TEST-CODE');
  expect(page.getByRole('button', { name: 'Check approval' }).query()).toBeNull();
  await page.getByRole('button', { name: 'Cancel authorization' }).click();
  if (adding) await expect.element(page.getByLabelText('GitHub repository URL')).toHaveFocus();
  else await expect.element(picker).toHaveValue('one');
});

it('keeps a superseded URL approval cancellable when the local connection list is stale', async () => {
  show('/repositories#connect', (url, init) => url === '/api/authorization/flows' && init?.method === 'POST'
    ? Response.json({ flowId: 'old', target: { purpose: 'repository', repository: 'atlas/navigator',
      existing: { id: 'one', generation: 1 } }, browserInstructions: null }) : undefined);
  const input = page.getByLabelText('GitHub repository URL');
  await input.fill(hosted.repositoryUrl);
  await page.getByRole('button', { name: 'Connect GitHub' }).click();
  await expect.element(page.getByText(/connection changed/i)).toBeVisible();
  expect(page.getByRole('button', { name: 'Check approval' }).query()).toBeNull();
  await page.getByRole('button', { name: 'Cancel authorization' }).click();
  await expect.element(input).toHaveValue(hosted.repositoryUrl);
});

it.each(['status', 'CSRF'])('retires a URL approval that loses its binding while completion waits for %s', async step => {
  const access = Promise.withResolvers<Response>();
  const held = Promise.withResolvers<Response>();
  const status = '/api/authorization/flows/old';
  const waiting = step === 'status' ? status : '/api/auth/csrf';
  let checking = false;
  const wire = show('/repositories#connect', url => {
    if (url === '/api/access-checks') return access.promise;
    if (url === '/api/authorization/flows') return Response.json({ flow: {
      flowId: 'old', target: { purpose: 'repository', repository: 'atlas/navigator', existing: { id: 'one', generation: 1 } },
      browserInstructions: { userCode: 'TEST-CODE' },
    } });
    if (checking && url === waiting) return held.promise;
    if (url === status) return Response.json({ state: 'ready' });
    return undefined;
  });
  await expect.element(page.getByText('TEST-CODE')).toBeVisible();
  checking = true;
  const before = wire.mock.calls.length;
  await page.getByRole('button', { name: 'Check approval' }).click();
  await vi.waitFor(() => expect(wire.mock.calls.slice(before).some(([url]) => url === waiting)).toBe(true));
  access.resolve(Response.json({ items: [{ ...hosted, generation: 2 }] }));
  await expect.element(page.getByText(/connection changed/i)).toBeVisible();
  held.resolve(Response.json(step === 'status' ? { state: 'ready' } : { csrfToken: 'fixture' }));
  await expect.element(page.getByRole('button', { name: 'Cancel authorization' })).toBeEnabled();
  if (step === 'status') expect(wire.mock.calls.slice(before).some(([url]) => url === '/api/auth/csrf')).toBe(false);
  expect(wire.mock.calls.some(([url]) => url.endsWith('/complete'))).toBe(false);
  expect(root.textContent).not.toContain('TEST-CODE');
  expect(page.getByRole('button', { name: 'Check approval' }).query()).toBeNull();
});

it('redirects a pending repository approval from Settings without showing its code', async () => {
  show('/settings', url => url === '/api/authorization/flows' ? Response.json({ flow: {
    flowId: 'pending', target: { purpose: 'repository', repository: 'atlas/navigator', reconnect: { id: 'one', generation: 1 } },
    browserInstructions: { userCode: 'TEST-CODE' },
  } }) : undefined);
  await expect.element(page.getByRole('link', { name: 'Reconnect atlas/navigator' })).toHaveAttribute('href', '/repositories?connection=one');
  expect(root.textContent).not.toContain('TEST-CODE');
  expect(page.getByRole('button', { name: 'Cancel authorization' }).query()).toBeNull();
});

it.each([true, false])('never guesses the repository when a URL reuses a non-first ID (confirmed: %s)', async confirmed => {
  const existing = { ...hosted, id: 'existing', name: 'Charts', repoId: 'charts', repositoryUrl: 'https://github.com/atlas/charts' };
  let completed = false;
  show('/repositories#connect', (url, init) => {
    if (url === '/api/connections' || url === '/api/access-checks') {
      return Response.json({ items: completed ? [hosted, { ...existing, generation: 2 }, local] : [hosted, existing] });
    }
    if (url === '/api/authorization/flows' && init?.method === 'POST') {
      return Response.json({ flowId: 'approval', target: { purpose: 'repository', repository: 'atlas/charts',
        existing: { id: 'existing', generation: 1 } }, browserInstructions: { userCode: 'TEST-CODE' } });
    }
    if (url === '/api/authorization/flows/approval') return Response.json({ state: 'ready' });
    if (url === '/api/authorization/flows/approval/complete') {
      completed = true;
      return confirmed ? Response.json({ connectionId: 'existing' }) : new Response(null, { status: 204 });
    }
    return undefined;
  });
  await page.getByLabelText('GitHub repository URL').fill(existing.repositoryUrl);
  await page.getByRole('button', { name: 'Connect GitHub' }).click();
  await page.getByRole('button', { name: 'Check approval' }).click();
  if (confirmed) {
    await expect.element(picker).toHaveValue('existing');
    expect(location.search).toBe('?connection=existing');
  } else {
    await expect.element(page.getByText(/could not identify the connected repository/i)).toBeVisible();
    expect(picker.query()).toBeNull();
  }
});

it('cancels stale information reads when choosing another connection', async () => {
  const pending = Promise.withResolvers<Response>();
  let first: AbortSignal | undefined;
  show('/repositories?connection=one#information', (url, init) => {
    if (url === '/api/connections/one/repository-information') {
      first = init?.signal ?? undefined;
      return pending.promise;
    }
    if (url.endsWith('/repository-information')) return Response.json({ generation: 1, state: 'not_indexed', phase: 'idle' });
    return undefined;
  });
  await vi.waitFor(() => expect(first?.aborted).toBe(false));
  await picker.selectOptions('two');
  await expect.element(page.getByText('Not indexed', { exact: true })).toBeVisible();
  expect(first?.aborted).toBe(true);
  pending.resolve(Response.json({ generation: 1, state: 'blocked', phase: 'idle', reason: 'ACCESS_DENIED' }));
  await new Promise(requestAnimationFrame);
  expect(root.textContent).not.toContain('Check repository permissions');
});

it('retires a live index view on rebind even if the picker id does not change', async () => {
  const check = Promise.withResolvers<Response>();
  const pending = Promise.withResolvers<Response>();
  let previous: AbortSignal | undefined;
  show('/repositories?connection=one#information', (url, init) => {
    if (url === '/api/access-checks') return check.promise;
    if (!url.endsWith('/repository-information')) return undefined;
    if (previous) return Response.json({ generation: 2, state: 'not_indexed', phase: 'idle' });
    previous = init?.signal ?? undefined;
    return pending.promise;
  });
  await vi.waitFor(() => expect(previous?.aborted).toBe(false));
  check.resolve(Response.json({ items: [{ ...hosted, generation: 2 }] }));
  await expect.element(page.getByText('Not indexed', { exact: true })).toBeVisible();
  expect(previous?.aborted).toBe(true);
  pending.resolve(Response.json({ generation: 1, state: 'blocked', phase: 'idle', reason: 'ACCESS_DENIED' }));
  await new Promise(requestAnimationFrame);
  expect(root.textContent).not.toContain('Check repository permissions');
});

it('does not read a sibling index for an unknown connection or denied binding', async () => {
  const wire = show('/repositories?connection=missing#information', (url) =>
    url === '/api/connections' || url === '/api/access-checks'
      ? Response.json({ items: [hosted, { ...local, access: 'denied' }] }) : undefined);
  await expect.element(page.getByText(/connection is no longer available/i)).toBeVisible();
  await picker.selectOptions('two');
  await expect.element(page.getByText('Access denied', { exact: true })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Reconnect Maps' })).toBeEnabled();
  await expect.element(page.getByRole('button', { name: 'Disconnect Maps' })).toBeDisabled();
  expect(wire.mock.calls.some(([url]) => url.includes('repository-information'))).toBe(false);
});

it('keeps an access loss observed during a slow setup read ahead of its bootstrap snapshot', async () => {
  const setup = Promise.withResolvers<Response>();
  const wire = show('/repositories?connection=one#information', (url) => {
    if (url === '/api/setup/status') return setup.promise;
    if (url === '/api/access-checks') return Response.json({ items: [{ ...hosted, state: 'needs_auth', access: 'denied' }] });
    return undefined;
  });
  await expect.element(page.getByText('Loading repositories…')).toBeVisible();
  await vi.waitFor(() => expect(wire.mock.calls.some(([url]) => url === '/api/access-checks')).toBe(true));
  await new Promise(requestAnimationFrame);
  setup.resolve(Response.json({ state: 'claimed', signInAvailable: true }));
  await expect.element(page.getByText('Access denied', { exact: true })).toBeVisible();
  expect(wire.mock.calls.some(([url]) => url.includes('repository-information'))).toBe(false);
});

it('uses the current shell binding rather than a settled bootstrap when first entering from another page', async () => {
  await page.viewport(1080, 720);
  const wire = show('/information', url => url === '/api/access-checks'
    ? Response.json({ items: [{ ...hosted, access: 'denied' }] }) : undefined);
  await vi.waitFor(() => expect(wire.mock.calls.some(([url]) => url === '/api/access-checks')).toBe(true));
  await rail('Repositories').click();
  await expect.element(page.getByText('Access denied', { exact: true })).toBeVisible();
  expect(tab('Information').query()).toBeNull();
});

it('checks unverified access and retries a failed read rather than presenting an empty list', async () => {
  let failed = true, verified = false;
  show('/repositories', (url, init) => {
    if (url !== '/api/connections' && url !== '/api/access-checks') return;
    if (failed) return new Response(null, { status: 503 });
    if (url === '/api/access-checks' && JSON.parse(String(init?.body)).connectionId === 'one') verified = true;
    return Response.json({ items: [{ ...hosted, access: verified ? 'checked' : 'unchecked' }] });
  });
  await expect.element(page.getByText('Could not load repository connections.')).toBeVisible();
  expect(page.getByText(/No repositories connected/).query()).toBeNull();
  failed = false;
  await page.getByRole('button', { name: 'Retry repositories' }).click();
  await expect.element(page.getByText('Access unchecked')).toBeVisible();
  await page.getByRole('button', { name: 'Check access', exact: true }).click();
  await expect.element(page.getByText('Repository access verified.')).toBeVisible();
});

it.each(['same', 'replaced'])('reconciles checked shell access with an unchecked management read on the %s binding', async binding => {
  await page.viewport(1080, 720);
  let reads = 0;
  const checks: string[] = [];
  show('/settings', (url, init) => {
    if (url === '/api/connections') {
      reads++;
      const generation = binding === 'replaced' && reads > 2 ? 2 : 1;
      return Response.json({ items: [{ ...hosted, generation, access: reads === 1 || checks.length ? 'checked' : 'unchecked' }] });
    }
    if (url === '/api/access-checks') {
      const { connectionId } = JSON.parse(String(init?.body));
      if (connectionId) checks.push(connectionId);
      return Response.json({ items: [hosted] });
    }
    return undefined;
  });
  await expect.element(page.getByRole('heading', { name: 'Account' })).toBeVisible();
  await rail('Repositories').click();
  await page.getByRole('button', { name: 'Check access', exact: true }).click();
  if (binding === 'same') {
    await expect.element(page.getByText('Repository access verified.')).toBeVisible();
    expect(checks).toEqual(['one']);
  } else {
    await expect.element(page.getByText(/connection changed.*check access/i)).toBeVisible();
    expect(checks).toEqual([]);
  }
});

it('wraps a long Classic Git name and branch at narrow zoom widths', async () => {
  const name = 'catalog'.repeat(16);
  show('/repositories', (url) => url === '/api/connections' || url === '/api/access-checks'
    ? Response.json({ items: [{ ...local, name, targetBranch: name }] }) : undefined);
  const viewport = [innerWidth, innerHeight] as const;
  try {
    for (const width of [1440, 1080, 616, 390, 320]) {
      await page.viewport(width, 720);
      await expect.element(page.getByRole('button', { name: `Reconnect ${name}` })).toBeVisible();
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    }
  } finally { await page.viewport(...viewport); }
});

it('keeps setup and repository data behind the owner check', async () => {
  const wire = show('/repositories', (url) => url === '/api/me' ? new Response(null, { status: 401 }) : undefined);
  await expect.element(page.getByRole('link', { name: 'Sign in in Settings' })).toHaveAttribute('href', '/settings');
  expect(picker.query()).toBeNull();
  expect(wire.mock.calls.some(([url]) => url === '/api/settings/instance')).toBe(false);
});
