import { tick } from 'svelte';
import { expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { shortcuts } from './ui/preferences.svelte.js';

import {
revision, builtAt, runUrl, rail, railLink, catalog, portal, connected, where, picker, useShellFixture
} from './app-shell.test-helper.js';

const shellView = useShellFixture();
const { show, unmountShell, main, reads, scopeLabel } = shellView;

function editableSession(path: string, refreshedOwner?: () => Response | Promise<Response>, build?: Response) {
  let selected = false;
  let loggedOut = false;
  return show(path, build, (url, init) => {
    if (url === '/api/setup/status') return Response.json({ state: 'claimed', paired: true });
    if (loggedOut) return new Response(null, { status: 401 });
    if (url === '/api/me') return selected && refreshedOwner
      ? refreshedOwner()
      : Response.json({ user: { id: 'u1', displayName: 'Owner', avatarUrl: null }, accounts: [] });
    if (url === '/api/settings/instance') return Response.json({
      version: 3, repositoryEnabled: true, copilotEnabled: true, teamRuns: 'off', visualEvidenceEnabled: false, deviceLabel: 'Host',
    });
    if (url === '/api/copilot/run-defaults') return new Response(null, { status: 409 });
    if (url === '/api/copilot/accounts') return Response.json({
      items: [{ id: 'work', host: 'github.com', accountLabel: 'work', state: 'connected', entitlement: 'verified' }],
      defaultAccountId: selected ? 'work' : null,
    });
    if (url === '/api/copilot/accounts/default') {
      selected = true;
      return new Response(null, { status: 204 });
    }
    if (url === '/api/auth/logout') {
      loggedOut = true;
      return new Response(null, { status: 204 });
    }
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    if (url === '/api/access-checks') return Response.json({ items: [catalog] });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    return connected([catalog])(url, init);
  });
}

async function factoryDevice() {
  await page.getByRole('tab', { name: 'Managed Runtimes' }).click();
  await page.getByRole('tab', { name: 'Factory', exact: true }).click();
  return page.getByLabelText('Device name');
}

async function offerBuild(wire: ReturnType<typeof show>) {
  const reply = wire.getMockImplementation()!;
  wire.mockImplementation((url, init) => url === '/api/build'
    ? Promise.resolve(Response.json({ revision: 'd'.repeat(40), builtAt, runUrl })) : reply(url, init));
  document.dispatchEvent(new Event('visibilitychange'));
  const trigger = page.getByRole('button', { name: 'Reload when ready' });
  await expect.element(trigger).toBeVisible();
  return trigger;
}

it('keeps the toast host outside the route tree while navigating', async () => {
  show('/active-sessions');
  await expect.element(page.getByRole('region', { name: 'Notifications' })).toBeInTheDocument();
  const host = shellView.target.querySelector('[aria-label="Notifications"]');
  expect(host?.parentElement).toBe(shellView.target.querySelector('.shell'));
  expect(main()?.contains(host ?? null)).toBe(false);
  await railLink('Insights').click();
  await expect.element(page.getByRole('heading', { name: 'Insights', exact: true })).toBeVisible();
  expect(shellView.target.querySelector('[aria-label="Notifications"]')).toBe(host);
});

it('guards a live issue when the initial account check failed without exposing a parked draft', async () => {
  const wire = show('/issues?repo=ra&new=1', Response.json({ revision, builtAt, runUrl }), (url) => {
    if (url === '/api/me') return new Response(null, { status: 503 });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    return connected([catalog])(url);
  });
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('Unsaved issue');
  const trigger = await offerBuild(wire);
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Review drafts' });
  await expect.element(dialog.getByRole('button', { name: 'Stay' })).toHaveFocus();
  expect(dialog.element().textContent).not.toContain('Unsaved issue');
  expect(dialog.getByRole('link').elements()).toHaveLength(0);
  await userEvent.keyboard('{Escape}');
  await railLink('Settings').click();
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await expect.element(title).toHaveValue('Unsaved issue');
  await title.fill('');
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
});

it('returns from review to a parked issue and exempts only the explicit build reload from native unload', async () => {
  const wire = editableSession('/issues?repo=ra&new=1', undefined, Response.json({ revision, builtAt, runUrl }));
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('Unpublished change');
  const trigger = await offerBuild(wire);
  const dialog = page.getByRole('dialog', { name: 'Review drafts' });
  const issues = dialog.getByRole('link', { name: 'Issues' });
  const mayUnload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  expect(mayUnload()).toBe(false);
  await trigger.click();
  await expect.element(dialog.getByRole('button', { name: 'Stay' })).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(trigger).toHaveFocus();
  const discard = page.getByRole('button', { name: 'Discard draft', exact: true }).element() as HTMLButtonElement;
  const reload = trigger.element() as HTMLButtonElement;
  discard.click();
  await expect.element(page.getByRole('dialog', { name: 'Discard draft?' })).toBeVisible();
  reload.click();
  await expect.element(dialog).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await trigger.click();
  discard.click();
  await expect.element(page.getByRole('dialog', { name: 'Discard draft?' })).not.toBeInTheDocument();
  await issues.click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(title).toHaveValue('Unpublished change');
  expect(reads(wire, '/api/build')).toBe(2);
  await railLink('Settings').click();
  await expect.element(page.getByRole('tab', { name: 'Connections' })).toBeVisible();
  expect(mayUnload()).toBe(false);
  const device = await factoryDevice();
  await device.fill('Unsaved host');
  await trigger.click();
  await expect.element(dialog.getByRole('button', { name: 'Issues' })).toBeDisabled();
  await expect.element(issues).not.toBeInTheDocument();
  expect(dialog.element().textContent).not.toMatch(/Unpublished change|Unsaved host/);
  await dialog.getByRole('button', { name: 'Stay' }).click();
  await expect.element(device).toHaveValue('Unsaved host');
  await device.fill('Host');
  await trigger.click();
  await expect.element(issues).toHaveAttribute('href', '/issues?repo=ra');
  await issues.click();
  await expect.element(title).toHaveValue('Unpublished change');
  await expect.element(trigger).toBeVisible();

  await trigger.click();
  const accept = dialog.getByRole('button', { name: 'Reload and lose drafts' });
  await expect.element(accept).toBeVisible();
  const reloads: boolean[] = [];
  // Cancel the navigation itself so Chromium keeps this test document alive.
  window.navigation!.addEventListener('navigate', (event) => {
    event.preventDefault();
    reloads.push(mayUnload());
  }, { once: true });
  await accept.click();
  expect(reloads).toEqual([true]);
  expect(mayUnload()).toBe(false);
});

it.each(['owner', 'connection'])('closes the build review immediately on %s retirement', async (change) => {
  const deferred = Promise.withResolvers<Response>();
  const refreshOwner = vi.fn(() => deferred.promise);
  const build = Response.json({ revision, builtAt, runUrl });
  const path = '/issues?new=1';
  const wire = change === 'owner' ? editableSession(path, refreshOwner, build) : show(path, build, (url) => {
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (url === '/api/setup/status') return Response.json({ state: 'claimed', paired: true });
    if (url === '/api/settings/instance') return Response.json({
      version: 1, repositoryEnabled: true, teamRuns: 'all', visualEvidenceEnabled: false, deviceLabel: 'Host',
    });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    if (url === '/api/access-checks') return deferred.promise;
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    return connected([catalog])(url);
  });
  await page.getByLabelText('Title', { exact: true }).fill('Pending issue');
  await railLink('Settings').click();
  if (change === 'owner') {
    await page.getByRole('tab', { name: 'Connections' }).click();
    await page.getByRole('button', { name: 'Use work as default' }).click();
    await vi.waitFor(() => expect(refreshOwner).toHaveBeenCalled());
  }
  const trigger = await offerBuild(wire);
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Review drafts' });
  await expect.element(dialog).toBeVisible();
  deferred.resolve(Response.json(change === 'owner'
    ? { user: { id: 'u2', displayName: 'Other' }, accounts: [] } : { items: [] }));
  await expect.element(dialog).not.toBeInTheDocument();
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
  await expect.element(trigger).toBeVisible();
});

it.each([
  ['unavailable', () => new Response(null, { status: 503 })],
  ['missing an owner ID', () => Response.json({ user: { displayName: 'Unknown' }, accounts: [] })],
  ['missing a display name', () => Response.json({ user: { id: 'other' }, accounts: [] })],
] as const)('keeps active and parked edits when an owner refresh is %s', async (_, reply) => {
  const refresh = vi.fn(reply);
  editableSession('/issues?repo=ra&new=1', refresh);
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('Unpublished change');
  await railLink('Settings').click();
  const device = await factoryDevice();
  await device.fill('Unsaved host');
  await page.getByRole('tab', { name: 'Connections' }).click();
  await page.getByRole('button', { name: 'Use work as default' }).click();
  await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
  await expect.element(await factoryDevice()).toHaveValue('Unsaved host');
  await expect.element(page.getByRole('button', { name: 'Account: Owner' })).toBeVisible();
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
  await device.fill('Host');
  await railLink('Issues').click();
  await expect.element(title).toHaveValue('Unpublished change');
});

it('retires editor state on a confirmed unauthenticated owner refresh', async () => {
  editableSession('/settings', () => new Response(null, { status: 401 }));
  await (await factoryDevice()).fill('Unsaved host');
  await page.getByRole('tab', { name: 'Connections' }).click();
  await page.getByRole('button', { name: 'Use work as default' }).click();
  await expect.element(page.getByRole('link', { name: 'Sign in', exact: true })).toBeVisible();
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
});

it('holds a notification behind the command palette but retires it on owner change', async () => {
  const owner = Promise.withResolvers<Response>();
  const refresh = vi.fn(() => owner.promise);
  editableSession('/settings', refresh);
  await page.getByRole('tab', { name: 'Managed Runtimes' }).click();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  await page.getByRole('button', { name: 'Save team runs' }).click();
  await expect.element(page.getByText('Settings saved.')).toBeVisible();
  await page.getByRole('tab', { name: 'Connections' }).click();
  await page.getByRole('button', { name: 'Use work as default' }).click();
  await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
  await userEvent.keyboard('{Control>}k{/Control}');
  await expect.element(page.getByRole('dialog', { name: 'Command palette' })).toBeVisible();
  const notifications = shellView.target.querySelector('[aria-label="Notifications"]')!;
  expect(notifications.textContent).toContain('Settings saved.');
  await vi.advanceTimersByTimeAsync(10_000);
  expect(notifications.textContent).toContain('Settings saved.');
  owner.resolve(Response.json({ user: { id: 'u2', displayName: 'Other' }, accounts: [] }));
  await vi.waitFor(() => expect(shellView.target.querySelector('[data-toast]')).toBeNull());
  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByRole('button', { name: 'Account: Other' })).toBeVisible();
  expect(shellView.target.querySelector('[data-toast]')).toBeNull();
});

it('shows freshness in the top bar for Active Sessions, marks Stale on failed refresh, and omits it on Settings', async () => {
  let reads = 0;
  show('/active-sessions', undefined, (url) => {
    if (url === '/api/active-sessions') {
      return reads++ === 0 ? Response.json({ repositories: [], unchecked: [], sessions: [] }) : new Response(null, { status: 503 });
    }
    return new Response(null, { status: 401 });
  });
  const header = page.getByRole('banner');
  await expect.element(header.getByText('Read at', { exact: true })).toBeVisible();
  const time = shellView.target.querySelector('header time');
  expect(time?.getAttribute('title')).toMatch(/ UTC$/);
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect.element(header.getByText('Stale since', { exact: true })).toBeVisible();
  await railLink('Settings').click();
  await expect.element(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  expect(shellView.target.querySelector('header .freshness')).toBeNull();
});

it('opens and closes the command palette on Ctrl+K and the search button, and runs page, scope, and check-access commands', async () => {
  const checked: string[] = [];
  const uncheckedCatalog = { ...catalog, access: 'unchecked' };
  show('/settings/skills', undefined, (url, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [uncheckedCatalog, portal] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/access-checks') {
      const body = String(init?.body ?? '');
      checked.push(body);
      return Response.json({ items: body === '{}' ? [uncheckedCatalog, portal] : [catalog, portal] });
    }
    return new Response(null, { status: 401 });
  });
  await vi.waitFor(() => expect(checked).toEqual(['{}']));
  const dialog = page.getByRole('dialog', { name: 'Command palette' });
  await userEvent.keyboard('{Control>}k{/Control}');
  await expect.element(dialog).toBeVisible();
  await userEvent.keyboard('{Control>}k{/Control}');
  await expect.element(dialog).not.toBeInTheDocument();

  await page.getByRole('button', { name: /Go to a page or repository/ }).click();
  await expect.element(dialog).toBeVisible();
  await dialog.getByRole('option', { name: 'contoso/web-portal' }).click();
  await expect.poll(scopeLabel).toBe('contoso/web-portal');

  await userEvent.keyboard('{Control>}k{/Control}');
  await dialog.getByRole('option', { name: 'Check access to contoso/catalog-api' }).click();
  await vi.waitFor(() => expect(checked).toEqual(['{}', '{"connectionId":"a"}']));

  await userEvent.keyboard('{Control>}k{/Control}');
  await dialog.getByRole('option', { name: 'Insights' }).click();
  await expect.poll(where).toBe('/insights?repo=rb');
});

it('advertises search scopes and resets the palette only on reopening or editing', async () => {
  show('/information');
  const trigger = page.getByRole('button', { name: 'Go to a page or repository', exact: true });
  await expect.element(trigger).toHaveAttribute('aria-keyshortcuts', 'Control+K Meta+K');
  await expect.element(trigger).toHaveAccessibleDescription(/pages.*runs.*repositories.*actions/i);
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Command palette' });
  const input = dialog.getByRole('combobox', { name: 'Go to a page or repository', exact: true });
  await expect.element(input).toHaveAccessibleDescription(/run:.*repo:.*>/);
  for (const [width, height, zoom] of [[1080, 720, 1], [1440, 900, 1], [616, 720, 1], [390, 844, 1], [320, 640, 1], [1080, 720, 2]] as const) {
    await page.viewport(width, height);
    shellView.target.style.zoom = String(zoom);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(innerWidth);
    expect(dialog.element().scrollWidth).toBeLessThanOrEqual(dialog.element().clientWidth);
  }
  shellView.target.style.zoom = '';
  await input.fill('> keyboard');
  await expect.element(dialog.getByRole('option', { name: 'Keyboard shortcuts' })).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{Escape}');
  await expect.element(trigger).toHaveFocus();
  await trigger.click();
  await expect.element(input).toHaveValue('');
  await expect.element(dialog.getByRole('option', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
});

it('changes the shortcut mode from the signed-out footer and restores focus', async () => {
  show('/issues');
  const trigger = page.getByRole('button', { name: 'Keyboard shortcuts', exact: true });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await expect.element(dialog.getByText('Open the command palette')).toBeVisible();
  expect(dialog.element().textContent).not.toMatch(/On this page|Choose repositories|New work item|Sync issues|Move between rows/);
  await dialog.getByRole('radio', { name: /^Require Alt/ }).click();
  expect(shortcuts.mode).toBe('modifier');
  await expect.element(dialog.getByText('Alt ?', { exact: true })).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(trigger).toHaveFocus();
});

it('opens legacy shortcut links without requiring a settings account', async () => {
  show('/settings#keyboard-shortcuts');
  await expect.element(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible();
});

it('cancels pending chord destinations on shortcut policy, dialog and route changes', async () => {
  show('/information', undefined, connected());
  await expect.element(page.getByRole('heading', { name: 'Information', exact: true })).toBeVisible();
  const guide = page.getByRole('status').getByText('Go to a page', { exact: true });
  await userEvent.keyboard('g');
  await expect.element(guide).toBeVisible();
  shortcuts.set('modifier');
  await expect.element(guide).not.toBeInTheDocument();
  await userEvent.keyboard('{Alt>}i{/Alt}');
  expect(where()).toBe('/information');
  shortcuts.set('on');
  await userEvent.keyboard('g');
  await page.getByRole('button', { name: 'Keyboard shortcuts' }).click();
  const shortcutsDialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await expect.element(shortcutsDialog).toBeVisible();
  await expect.element(guide).not.toBeInTheDocument();
  await userEvent.keyboard('{Escape}');
  await expect.element(shortcutsDialog).not.toBeInTheDocument();
  await userEvent.keyboard('i');
  expect(where()).toBe('/information');
  await userEvent.keyboard('g');
  await railLink('Overview').click();
  await expect.element(guide).not.toBeInTheDocument();
  await userEvent.keyboard('i');
  expect(where()).toBe('/overview');
});

it('supports R, G then I, ?, palette typing isolation, Off mode, and Require Alt mode', async () => {
  show('/settings/skills', undefined, connected());
  await expect.poll(scopeLabel).toBe('All repositories');

  // R opens the scope picker.
  await userEvent.keyboard('r');
  await expect.element(picker()).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(picker()).not.toBeInTheDocument();

  // ? lists the shortcuts.
  await userEvent.keyboard('?');
  const shortcutsDialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await expect.element(shortcutsDialog).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(shortcutsDialog).not.toBeInTheDocument();

  // Typing in the palette doesn't navigate.
  await userEvent.keyboard('/');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await expect.element(palette).toBeVisible();
  await userEvent.keyboard('gi');
  expect(where()).toBe('/settings/skills');
  await userEvent.keyboard('{Escape}');
  await expect.element(palette).not.toBeInTheDocument();

  // G then I goes to Issues.
  const guide = page.getByRole('status').getByText('Go to a page', { exact: true });
  await userEvent.keyboard('g');
  await expect.element(guide).toBeVisible();
  expect(guide.element().closest('dialog')).toBeNull();
  expect(guide.element().parentElement?.textContent).toContain('Issues');
  await userEvent.keyboard('{Escape}i');
  await expect.element(guide).not.toBeInTheDocument();
  expect(where()).toBe('/settings/skills');
  await userEvent.keyboard('g');
  (page.getByRole('searchbox', { name: 'Search skills' }).element() as HTMLInputElement).focus();
  await expect.element(guide).not.toBeInTheDocument();
  (document.activeElement as HTMLElement).blur();
  await userEvent.keyboard('g');
  document.dispatchEvent(new CompositionEvent('compositionstart'));
  await expect.element(guide).not.toBeInTheDocument();
  await userEvent.keyboard('gi');
  await expect.poll(where).toBe('/issues');
  await expect.element(guide).not.toBeInTheDocument();

  // Turning single keys off still leaves Ctrl K.
  shortcuts.set('off');
  await userEvent.keyboard('gr');
  await expect.element(guide).not.toBeInTheDocument();
  await expect.element(picker()).not.toBeInTheDocument();
  await userEvent.keyboard('{Control>}k{/Control}');
  await expect.element(palette).toBeVisible();
  await userEvent.keyboard('{Escape}');

  // Requiring Alt ignores R alone, and opens on Alt+R.
  shortcuts.set('modifier');
  await userEvent.keyboard('{Alt>}g{/Alt}');
  await expect.element(guide).toBeVisible();
  expect(guide.element().parentElement?.textContent).toMatch(/Alt I|⌥I/);
  await expect.element(guide).not.toBeInTheDocument();
  await userEvent.keyboard('r');
  await expect.element(picker()).not.toBeInTheDocument();
  await userEvent.keyboard('{Alt>}r{/Alt}');
  await expect.element(picker()).toBeVisible();
});

it('keeps an issue draft on Escape, cancel or competing confirmation and returns focus on discard', async () => {
  show('/issues?new=1', undefined, (url) => {
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'test' });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [], hasMore: false });
    if (url.endsWith('/issues/draft')) return Response.json({ title: 'Suggested', body: 'Details', labels: [] });
    return connected([catalog])(url);
  });
  const title = page.getByLabelText('Title', { exact: true });
  const discard = page.getByRole('main').getByRole('button', { name: 'Discard draft', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Discard draft?' });
  const keep = dialog.getByRole('button', { name: 'Keep editing' });
  await title.fill('Kept');
  await discard.click();
  await expect.element(keep).toHaveFocus();
  expect(dialog.element().textContent).toContain(catalog.name);
  await userEvent.keyboard('{Escape}');
  await expect.element(discard).toHaveFocus();
  await discard.click();
  await keep.click();
  await expect.element(discard).toHaveFocus();
  await expect.element(title).toHaveValue('Kept');

  await page.getByRole('button', { name: 'Enhance with AI' }).click();
  await expect.element(title).toHaveValue('Suggested');
  await title.fill('Edited');
  const trigger = discard.element() as HTMLButtonElement;
  await page.getByRole('button', { name: 'Undo AI edit' }).click();
  trigger.click();
  await page.getByRole('dialog', { name: 'Undo AI changes?' }).getByRole('button', { name: 'Discard changes' }).click();
  await expect.element(title).toHaveValue('Kept');
  await discard.click();
  await dialog.getByRole('button', { name: 'Discard draft', exact: true }).click();
  const open = page.getByRole('button', { name: 'New work item', exact: true });
  await expect.element(open).toHaveFocus();
  await open.click();
  await expect.element(title).toHaveValue('');
});

it('restores only the original issue draft, never an enhancement or a signed-out owner’s draft', async () => {
  const response = Promise.withResolvers<Response>();
  let owner = 'owner-a';
  let signal: AbortSignal | null | undefined;
  show('/issues?new=1', undefined, (url, init) => {
    if (url === '/api/me') return Response.json({ user: { id: owner, displayName: 'Owner', avatarUrl: null }, accounts: [] });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: ['bug'], hasMore: false });
    if (url.endsWith('/brainstorms/options')) return Response.json({
      availability: { available: false, reasonCode: 'COPILOT_REAUTH_REQUIRED' },
      accountId: null, models: [], available: 0, total: 3,
    });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/issues/draft')) {
      signal = init?.signal;
      return response.promise;
    }
    if (url === '/api/auth/logout') {
      owner = 'owner-b';
      return new Response(null, { status: 204 });
    }
    return connected([catalog])(url);
  });
  const title = page.getByLabelText('Title', { exact: true });
  const body = page.getByLabelText('Description (Markdown)');
  const bug = page.getByRole('checkbox', { name: 'bug' });
  await title.fill('Unpublished change');
  await body.fill('Original description');
  await bug.click();
  await page.getByRole('button', { name: 'Brainstorm with AI' }).click();
  const setup = page.getByRole('dialog', { name: 'Brainstorm with AI' });
  await expect.element(setup.getByRole('alert')).toMatchTextContent(/Copilot account/);
  await setup.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(title).toHaveValue('Unpublished change');
  await page.getByRole('button', { name: /Enhance with AI/ }).click();
  await vi.waitFor(() => expect(signal?.aborted).toBe(false));
  await railLink('Information').click();
  await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  response.resolve(Response.json({ title: 'Late', body: 'Late', labels: [] }));
  await railLink('Issues').click();
  await expect.element(title).toHaveValue('Unpublished change');
  await expect.element(body).toHaveValue('Original description');
  await expect.element(bug).toBeChecked();
  expect(JSON.stringify(history.state)).not.toMatch(/Unpublished|Original|receipt/i);
  await page.getByRole('button', { name: 'Account: Owner' }).click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect.poll(where).toBe('/settings');
  await railLink('Issues').click();
  await page.getByRole('button', { name: /New work item/ }).click();
  await expect.element(title).toHaveValue('');
  await expect.element(body).toHaveValue('');
  await expect.element(bug).not.toBeChecked();
});

it.each(['the account menu', 'Settings'])('checks the leave guard before signing out from %s and prompts only once', async (source) => {
  const wire = editableSession('/settings');
  const signOut = async () => {
    if (source === 'Settings') await page.getByRole('tab', { name: 'Connections' }).click();
    else await page.getByRole('button', { name: 'Account: Owner' }).click();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  };
  await (await factoryDevice()).fill('Unsaved host');
  await signOut();
  await page.getByRole('button', { name: 'Keep editing' }).click();
  expect(reads(wire, '/api/auth/logout')).toBe(0);
  await expect.element(await factoryDevice()).toHaveValue('Unsaved host');
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
  await signOut();
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await expect.element(page.getByRole('link', { name: 'Sign in', exact: true })).toBeVisible();
  expect(reads(wire, '/api/auth/logout')).toBe(1);
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
  expect(location.pathname + location.hash).toBe('/settings');
});

it('switches density on the live workspace and expands the rail from the palette', async () => {
  const reply = connected([catalog]);
  show('/information', undefined, (url) => url === '/api/me'
    ? Response.json({ user: { id: 'owner', displayName: 'Owner', avatarUrl: null }, accounts: [] }) : reply(url));
  const account = page.getByRole('button', { name: /^Account:/ });
  await account.click();
  const density = page.getByRole('combobox', { name: 'List density' });
  const shell = shellView.target.querySelector('.shell')!;
  await density.selectOptions('comfortable');
  expect(shell.getAttribute('data-density')).toBe('comfortable');
  await density.selectOptions('compact');
  expect(shell.getAttribute('data-density')).toBe('compact');
  await userEvent.keyboard('{Escape}');
  for (const state of [true, false]) {
    await userEvent.keyboard('{Control>}k{/Control}');
    await page.getByRole('combobox', { name: 'Go to a page or repository' }).fill('sidebar');
    await userEvent.keyboard('{Enter}');
    await expect.poll(() => shell.classList.contains('collapsed')).toBe(state);
  }
  expect(location.pathname).toBe('/information');
});

it('discovers and retires new decisions while hidden through the same summary timer', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let decisions = 0;
  const wire = show('/settings', undefined, (url) => {
    if (url === '/api/connections') return Response.json({ items: [catalog] });
    if (url === '/api/run-pulse') return Response.json({ runs: [], repositories: [], uncheckedIds: ['other'], uncheckedCount: 1, summary: {
      runsInFlight: 2, needsYouRuns: decisions, needsYouHasDecision: decisions > 0,
      credits: { measured: null, unmeasuredSessions: 0 },
    } });
    return new Response(null, { status: 401 });
  });
  await vi.waitFor(() => expect(reads(wire, '/api/run-pulse')).toBe(1));
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  try {
    document.dispatchEvent(new Event('visibilitychange'));
    decisions = 2;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reads(wire, '/api/run-pulse')).toBe(2);
    expect(reads(wire, '/api/runs?range=7d')).toBe(0);
    await expect.poll(() => document.title).toBe('(≥2) Settings · Software Factory');
    expect(document.head.querySelector('link[rel=icon][href^="data:image/svg+xml"]')).not.toBeNull();
    decisions = 0;
    await vi.advanceTimersByTimeAsync(30_000);
    await expect.poll(() => document.title).toBe('Settings · Software Factory');
    expect(reads(wire, '/api/run-pulse')).toBe(3);
  } finally { visibility.mockRestore(); hidden.mockRestore(); }
});

it('shows top-bar needs-you and weekly credits pills plus rail counts, and clears scope when opening needs-you', async () => {
  show('/overview?repo=rb', undefined, (url) => {
    if (url === '/api/connections') return Response.json({ items: [catalog, portal] });
    if (url === '/api/settings/skills?archived=false') return Response.json({ items: Array(20).fill({}), nextCursor: 'more' });
    if (url === '/api/settings/plugins?archived=false') return Response.json({
      items: [{ needsSecret: false }, { needsSecret: true }, { needsSecret: true }], nextCursor: 'more',
    });
    if (url === '/api/settings/mcp-servers?archived=false') return Response.json({ items: [{ name: 'm1' }], nextCursor: null });
    if (url === '/api/run-pulse') return Response.json({ repositories: [], uncheckedIds: [], uncheckedCount: 0, runs: [], summary: {
      runsInFlight: 3, needsYouRuns: 2, needsYouHasDecision: true, credits: { measured: 46.2, unmeasuredSessions: 1 },
    } });
    if (url.startsWith('/api/runs')) {
      return Response.json({
        days: 7, repositories: [], unchecked: [], runs: [],
        summary: {
          runsInFlight: 3, activeSessions: 1, needsYouRuns: 2, needsYouHasDecision: true, oldestWaitAt: null,
          prsOpened: 2, prsMerged: 1, prsClosedUnmerged: 0,
          credits: { measured: 46.2, unmeasuredSessions: 1, premiumRequests: 2 },
          medianCreditsPerMergedPr: { value: null, sampleSize: 0 },
          dailyCredits: [], dailyRunsInFlight: [], models: [],
          friction: { usedAllReviewRounds: 0, failedChecks: 0, agentQuestions: 0, planRevisionsRequested: 0, strayChanges: 0, retries: 0 },
        },
      });
    }
    return new Response(null, { status: 401 });
  });
  const pill = page.getByRole('button', { name: '2 need you', exact: true });
  await expect.element(pill).toBeVisible();
  await expect.element(rail().getByRole('link', { name: /Plugins.*2\+ needing secret/ })).toBeVisible();
  await expect.element(pill).toHaveAttribute('data-decision', 'true');
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  await expect.poll(() => document.title).toBe('(2) Overview · Software Factory');
  const badge = 'link[rel=icon][href^="data:image/svg+xml"]';
  expect(document.head.querySelector(badge)).not.toBeNull();
  hidden.mockRestore();
  document.dispatchEvent(new Event('visibilitychange'));
  await expect.poll(() => document.title).toBe('Overview · Software Factory');
  expect(document.head.querySelector(badge)).toBeNull();
  const creditsLink = page.getByRole('link', { name: '≥ 46.2 AI credits this week', exact: true });
  const tooltipText = 'Estimated ≈ $0.46 USD (1 AI credit = $0.01)';
  await expect.element(creditsLink).toBeVisible();
  await expect.element(creditsLink).toHaveAttribute('href', '/insights?repo=rb');
  await expect.element(creditsLink).toHaveAccessibleDescription(tooltipText);
  (creditsLink.element() as HTMLElement).focus();
  await expect.element(page.getByRole('tooltip')).toBeVisible();
  await expect.element(page.getByRole('tooltip')).toHaveTextContent(tooltipText);
  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument();
  expect(document.activeElement).toBe(creditsLink.element());
  (creditsLink.element() as HTMLElement).blur();
  await creditsLink.hover();
  await expect.element(page.getByRole('tooltip')).toBeVisible();
  await page.getByRole('tooltip').hover();
  await expect.element(page.getByRole('tooltip')).toBeVisible();
  await userEvent.keyboard('{Escape}');
  const details = page.getByRole('button', { name: 'Weekly credit details' });
  await details.click();
  const panel = page.getByRole('dialog', { name: 'Weekly credit details' });
  await expect.element(panel).toMatchTextContent(tooltipText);
  await expect.element(panel).toMatchTextContent('Unmeasured sessions: 1');
  await userEvent.keyboard('{Tab}');
  await expect.element(panel.getByRole('link', { name: 'Open Insights' })).toHaveFocus();
  await expect.element(panel.getByRole('link')).toHaveAttribute('href', '/insights?repo=rb');
  await details.click();
  await expect.element(panel).not.toBeInTheDocument();
  await details.click();
  (creditsLink.element() as HTMLElement).focus();
  await expect.element(panel).not.toBeInTheDocument();
  await expect.element(rail().getByText('2', { exact: true }).first()).toBeVisible();
  await expect.element(railLink('Skills 20+')).toBeVisible();
  await expect.element(railLink('MCP servers 1')).toBeVisible();
  await page.viewport(390, 844);
  expect(shellView.target.querySelector('header')!.getBoundingClientRect().height).toBeLessThanOrEqual(84);
  await pill.click();
  await expect.poll(where).toBe('/runs?needs=1');
  await expect.poll(scopeLabel).toBe('All repositories');
  await unmountShell();

  // Action-only needs-you pill with unchecked repos, then calm in-flight muted rail count
  await page.viewport(1080, 720);
  show('/overview', undefined, (url) => {
    if (url === '/api/connections') return Response.json({ items: [catalog] });
    if (url === '/api/run-pulse') return Response.json({ repositories: [], uncheckedIds: ['other'], uncheckedCount: 1, runs: [], summary: {
      runsInFlight: 1, needsYouRuns: 1, needsYouHasDecision: false, credits: { measured: null, unmeasuredSessions: 1 },
    } });
    if (url.startsWith('/api/runs')) {
      return Response.json({
        days: 7, repositories: [], unchecked: [{ id: 'ru', connectionId: 'cu', name: 'unchecked', provider: 'github' }], runs: [],
        summary: {
          runsInFlight: 1, activeSessions: 0, needsYouRuns: 1, needsYouHasDecision: false, oldestWaitAt: null,
          prsOpened: 0, prsMerged: 0, prsClosedUnmerged: 0,
          credits: { measured: null, unmeasuredSessions: 1, premiumRequests: null },
          medianCreditsPerMergedPr: { value: null, sampleSize: 0 },
          dailyCredits: [], dailyRunsInFlight: [], models: [],
          friction: { usedAllReviewRounds: 0, failedChecks: 0, agentQuestions: 0, planRevisionsRequested: 0, strayChanges: 0, retries: 0 },
        },
      });
    }
    return new Response(null, { status: 401 });
  });
  await expect.element(page.getByRole('button', { name: '≥ 1 needs you', exact: true })).toHaveAttribute('data-decision', 'false');
  await expect.element(page.getByRole('link', { name: '— AI credits this week', exact: true })).toBeVisible();
  expect(shellView.target.querySelector('[role="tooltip"]')).toBeNull();
  await unmountShell();

  show('/overview', undefined, (url) => {
    if (url === '/api/connections') return Response.json({ items: [catalog] });
    if (url === '/api/run-pulse') return Response.json({ repositories: [], uncheckedIds: [], uncheckedCount: 0, runs: [], summary: {
      runsInFlight: 3, needsYouRuns: 0, needsYouHasDecision: false, credits: { measured: null, unmeasuredSessions: 0 },
    } });
    if (url.startsWith('/api/runs')) {
      return Response.json({
        days: 7, repositories: [], unchecked: [], runs: [],
        summary: {
          runsInFlight: 3, activeSessions: 1, needsYouRuns: 0, needsYouHasDecision: false, oldestWaitAt: null,
          prsOpened: 0, prsMerged: 0, prsClosedUnmerged: 0,
          credits: { measured: null, unmeasuredSessions: 0, premiumRequests: null },
          medianCreditsPerMergedPr: { value: null, sampleSize: 0 },
          dailyCredits: [], dailyRunsInFlight: [], models: [],
          friction: { usedAllReviewRounds: 0, failedChecks: 0, agentQuestions: 0, planRevisionsRequested: 0, strayChanges: 0, retries: 0 },
        },
      });
    }
    return new Response(null, { status: 401 });
  });
  await expect.element(rail().getByText('3', { exact: true })).toBeVisible();
});

it.each([['j', '/jobs'], ['k', '/settings/skills']] as const)('finishes G %s before moving a focused queue row', async (key, destination) => {
  show('/pull-requests', undefined, (url) => {
    if (url === '/api/connections') return Response.json({ items: [catalog] });
    if (url.includes('/pull-requests?')) return Response.json({
      freshness: 'current', fetchedAt: builtAt, nextCursor: null,
      items: [{ key: '84', title: 'Linked PR', url: 'https://github.com/contoso/catalog-api/pull/84',
        sourceBranch: 'change', targetBranch: 'main', state: 'active', draft: false, author: null, origin: 'factory', session: null }],
    });
    return new Response(null, { status: 401 });
  });
  const row = page.getByRole('button', { name: 'Linked PR' });
  await expect.element(row).toBeVisible();
  (row.element() as HTMLButtonElement).focus();
  await userEvent.keyboard(`g${key}`);
  await expect.poll(() => location.pathname).toBe(destination);
});

it('opens the newest pull request run with the keyboard and updates shortcut help for Files', async () => {
  const pullUrl = 'https://github.com/contoso/catalog-api/pull/84';
  const connection = {
    id: 'c1', repoId: 'r1', name: 'contoso/catalog-api', provider: 'github', host: 'github.com',
    repositoryUrl: 'https://github.com/contoso/catalog-api', accountLabel: 'owner', state: 'connected', access: 'checked',
  };
  const unavailable = { available: false, reasonCode: 'NOT_NEEDED' };
  const detail = {
    run: {
      runId: 'new:run', workItemKey: '42', title: 'Newest run detail',
      issueUrl: 'https://github.com/contoso/catalog-api/issues/42', state: 'completed', workMode: 'github_managed',
      pieceCounts: {}, liveSessions: 0, usage: { measured: null, unmeasuredSessions: 0 }, updatedAt: builtAt,
    },
    pull: null, planner: { model: 'model', reasoningEffort: null }, implementer: { model: 'model', reasoningEffort: null },
    reviewer: { model: 'model', reasoningEffort: null, sameFamily: false }, attention: null, plan: null, previousPlan: null,
    revisionsLeft: 0, pieces: [], sessions: [], activity: [], observedAt: null,
    actions: { approve: unavailable, requestChanges: unavailable, reject: unavailable, retryPlanning: unavailable, recheck: unavailable, stop: unavailable },
  };
  const wire = show('/pull-requests', undefined, (url) => {
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (url === '/api/connections') return Response.json({ items: [connection] });
    if (url === '/api/runs?range=10y') return Response.json({ runs: [
      { runId: 'old', connectionId: 'c1', pull: { number: 84, url: pullUrl }, createdAt: '2026-12-01', updatedAt: '2026-12-01' },
      { runId: 'new:run', connectionId: 'c1', pull: { number: 84, url: pullUrl }, createdAt: '2026-12-02', updatedAt: '2026-12-02' },
    ] });
    if (url === '/api/connections/c1/pull-requests?state=active') return Response.json({
      freshness: 'current', fetchedAt: builtAt, nextCursor: null,
      items: [{ key: '84', title: 'Linked PR', url: pullUrl, sourceBranch: 'change', targetBranch: 'main', state: 'active', draft: false, author: null, origin: 'factory', session: null }],
    });
    if (url === '/api/runs/new%3Arun') return Response.json(detail);
    return new Response(null, { status: 404 });
  });
  const link = page.getByRole('link', { name: 'Open run for PR contoso/catalog-api#84' });
  await expect.element(link).toHaveAttribute('href', '/runs/new%3Arun');
  (link.element() as HTMLAnchorElement).focus();
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByRole('heading', { name: /Newest run detail/ })).toBeVisible();
  expect(location.pathname).toBe('/runs/new%3Arun');
  expect(reads(wire, '/api/runs/new%3Arun')).toBe(1);
  const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await page.getByRole('tab', { name: 'Files' }).click();
  await userEvent.keyboard('?');
  await expect.element(dialog).toBeVisible();
  expect(dialog.element().textContent).toContain('Previous or next changed file');
  await userEvent.keyboard('{Escape}');
  await page.getByRole('tab', { name: 'Overview' }).click();
  await userEvent.keyboard('?');
  await expect.element(dialog).toBeVisible();
  expect(dialog.element().textContent).not.toContain('Previous or next changed file');
});

it('shows a muted online count badge on the Runners rail entry when online runners exist', async () => {
  show('/overview', undefined, (url) => {
    if (url === '/api/connections') return Response.json({ items: [catalog] });
    if (url === '/api/runners') {
      return Response.json({
        gateway: { state: 'ready', reason: null, endpointId: 'ab12cd34ef56', directAddresses: [], relayUrl: null },
        settings: { version: 1, relayMode: 'none', relayUrl: null, accountSessionLimit: 3 },
        runners: [
          { id: '11111111-1111-4111-8111-111111111111', online: true },
          { id: '22222222-2222-4222-8222-222222222222', online: true },
          { id: '33333333-3333-4333-8333-333333333333', online: false },
        ],
      });
    }
    return new Response(null, { status: 401 });
  });
  const runnersNavLink = shellView.target.querySelector('#rail a[href="/settings/runners"]');
  await vi.waitFor(() => {
    const badge = runnersNavLink?.querySelector('.badge');
    expect(badge?.getAttribute('data-tone')).toBe('muted');
    expect(badge?.textContent?.trim()).toBe('2');
  });
  await unmountShell();

  show('/overview', undefined, (url) => {
    if (url === '/api/connections') return Response.json({ items: [catalog] });
    if (url === '/api/runners') {
      return Response.json({
        gateway: { state: 'ready', reason: null, endpointId: null, directAddresses: [], relayUrl: null },
        settings: { version: 1, relayMode: 'none', relayUrl: null, accountSessionLimit: 3 },
        runners: [{ id: '33333333-3333-4333-8333-333333333333', online: false }],
      });
    }
    return new Response(null, { status: 401 });
  });
  await tick();
  await vi.waitFor(() => expect(shellView.target.querySelector('#rail a[href="/settings/runners"] .badge')).toBeNull());
});

it('periodically refreshes the Runners rail badge even with zero connected repositories, pauses while hidden, and clears on 401, sign-out, and unmount', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let hidden = false;
  const originalHidden = Object.getOwnPropertyDescriptor(document, 'hidden');
  Object.defineProperty(document, 'hidden', { get: () => hidden, configurable: true });
  try {
    let runnersResponse: () => Response = () => Response.json({
      gateway: { state: 'ready', reason: null, endpointId: null, directAddresses: [], relayUrl: null },
      settings: { version: 1, relayMode: 'none', relayUrl: null, accountSessionLimit: 3 },
      runners: [{ id: '11111111-1111-4111-8111-111111111111', online: false }],
    });

    const wire = show('/information', undefined, (url, init?: RequestInit) => {
      if (url === '/api/me') return Response.json({ user: { id: 'u1', displayName: 'Test User', avatarUrl: null }, accounts: [] });
      if (url === '/api/connections') return Response.json({ items: [] });
      if (url === '/api/runners') return runnersResponse();
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok-signout' });
      if (url === '/api/auth/logout' && init?.method === 'POST') return new Response(null, { status: 204 });
      return new Response(null, { status: 401 });
    });

    await vi.waitFor(() => expect(reads(wire, '/api/runners')).toBe(1));
    expect(reads(wire, '/api/run-pulse')).toBe(0);
    expect(shellView.target.querySelector('#rail a[href="/settings/runners"] .badge')).toBeNull();

    // Runner transitions offline -> online on next 30s poll even with zero connected repositories
    runnersResponse = () => Response.json({
      gateway: { state: 'ready', reason: null, endpointId: 'ab12cd34ef56', directAddresses: [], relayUrl: null },
      settings: { version: 1, relayMode: 'none', relayUrl: null, accountSessionLimit: 3 },
      runners: [{ id: '11111111-1111-4111-8111-111111111111', online: true }],
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => {
      const badge = shellView.target.querySelector('#rail a[href="/settings/runners"] .badge');
      expect(badge?.getAttribute('data-tone')).toBe('muted');
      expect(badge?.textContent?.trim()).toBe('1');
    });
    expect(reads(wire, '/api/runners')).toBe(2);

    // Pauses while document.hidden is true
    hidden = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reads(wire, '/api/runners')).toBe(2);

    // Resumes when visible; transient 503 preserves badge and keeps polling
    hidden = false;
    runnersResponse = () => new Response(null, { status: 503 });
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(reads(wire, '/api/runners')).toBe(3));
    expect(shellView.target.querySelector('#rail a[href="/settings/runners"] .badge')?.textContent?.trim()).toBe('1');

    // Sign-out clears badge and stops the periodic timer
    await page.getByRole('button', { name: 'Account: Test User', exact: true }).click();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await vi.waitFor(() => expect(shellView.target.querySelector('#rail a[href="/settings/runners"] .badge')).toBeNull());
    const callsAfterSignOut = reads(wire, '/api/runners');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reads(wire, '/api/runners')).toBe(callsAfterSignOut);
    await unmountShell();

    // 401 from /api/runners clears badge and stops periodic polling
    let status401 = false;
    const wire401 = show('/overview', undefined, (url) => {
      if (url === '/api/connections') return Response.json({ items: [] });
      if (url === '/api/runners') {
        if (status401) return new Response(null, { status: 401 });
        return Response.json({
          gateway: { state: 'ready', reason: null, endpointId: null, directAddresses: [], relayUrl: null },
          settings: { version: 1, relayMode: 'none', relayUrl: null, accountSessionLimit: 3 },
          runners: [{ id: '11111111-1111-4111-8111-111111111111', online: true }],
        });
      }
      return new Response(null, { status: 401 });
    });
    await vi.waitFor(() => {
      expect(shellView.target.querySelector('#rail a[href="/settings/runners"] .badge')?.textContent?.trim()).toBe('1');
    });
    status401 = true;
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(shellView.target.querySelector('#rail a[href="/settings/runners"] .badge')).toBeNull());
    const callsAfter401 = reads(wire401, '/api/runners');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reads(wire401, '/api/runners')).toBe(callsAfter401);
    await unmountShell();

    // Unmount clears the periodic timer
    const wireUnmount = show('/overview', undefined, (url) => {
      if (url === '/api/connections') return Response.json({ items: [] });
      if (url === '/api/runners') {
        return Response.json({
          gateway: { state: 'ready', reason: null, endpointId: null, directAddresses: [], relayUrl: null },
          settings: { version: 1, relayMode: 'none', relayUrl: null, accountSessionLimit: 3 },
          runners: [{ id: '11111111-1111-4111-8111-111111111111', online: true }],
        });
      }
      return new Response(null, { status: 401 });
    });
    await vi.waitFor(() => expect(reads(wireUnmount, '/api/runners')).toBe(1));
    await unmountShell();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reads(wireUnmount, '/api/runners')).toBe(1);
  } finally {
    if (originalHidden) Object.defineProperty(document, 'hidden', originalHidden);
    else delete (document as { hidden?: boolean }).hidden;
  }
});
