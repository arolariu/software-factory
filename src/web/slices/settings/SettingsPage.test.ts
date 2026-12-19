import { mount, tick, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { CopilotAccountsDto, CopilotCatalogDto } from '../../../shared/slices/identity/schemas.js';
import type { ConnectionsDto } from '../../../shared/slices/repositories/schemas.js';
import Portal from '../../routes/Portal.test-helper.svelte';
import { createDrafts, shellContext } from '../../shell/context.js';
import { beginRead } from '../../shell/http/pending.js';
import { startSessionReads } from '../../shell/session.js';
import { getBrowserTelemetry, initBrowserTelemetry } from '../../shell/telemetry/bootstrap/bootstrap.js';
import { checkDeviceFlowAction, readSettings } from './api.js';
import SettingsPage from './SettingsPage.svelte';
import '../../portal.css';

type Accounts = CopilotAccountsDto;
type CatalogModel = NonNullable<CopilotCatalogDto['models']>[number];

let cleanup: (() => Promise<void>) | undefined;

async function enableTelemetryLogSpy() {
  const handle = initBrowserTelemetry({
    flushIntervalMs: 60_000,
    fetchFn: vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/telemetry/config') {
        return Response.json({
          enabled: true,
          serviceName: 'software-factory-web',
          serviceVersion: '0.1.0',
          deploymentEnvironment: 'test',
          samplingRatio: 1,
          ingestPath: '/api/telemetry/ingest',
          flushIntervalMs: 60_000,
        });
      }
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
      return new Response(null, { status: 204 });
    }),
  });
  await handle.ready;
  return vi.spyOn(handle, 'recordLog');
}

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  await getBrowserTelemetry()?.shutdown();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mountSetup() {
  const root = document.createElement('div');
  document.body.append(root);
  const previous = location.href;
  history.replaceState(null, '', '/setup');
  try {
    const app = mount(Portal, { target: root });
    cleanup = async () => { await unmount(app); root.remove(); };
  } finally {
    history.replaceState(null, '', previous);
  }
  return root;
}

const json = (value: unknown) => Response.json(value);
const ownerResponse = (displayName = 'Owner') => json({ user: { id: 'owner', displayName, avatarUrl: null }, accounts: [] });
const noContent = () => new Response(null, { status: 204 });
// The default loadouts section loads with the instance settings: the initial defaults, with nothing to choose from yet.
const emptyRole = { skills: [], tools: [] };
const readyRole = { ready: true, toolCount: 0, warnings: [], skills: [], tools: [], secrets: [], problems: [] };
const emptyRunners = {
  gateway: { state: 'unavailable', reason: null, endpointId: null, directAddresses: [], relayUrl: null },
  settings: { version: 0, relayMode: 'none', relayUrl: null, accountSessionLimit: 3 },
  runners: [],
};
const loadoutReads: Record<string, unknown> = {
  '/api/copilot/default-loadouts': { version: 0, roles: { planner: emptyRole, implementer: emptyRole, reviewer: emptyRole } },
  '/api/copilot/default-loadouts/preview': { roles: { planner: readyRole, implementer: readyRole, reviewer: readyRole } },
  '/api/settings/skills': { items: [], nextCursor: null },
  '/api/settings/plugins': { items: [], nextCursor: null },
  '/api/settings/mcp-servers': { items: [], nextCursor: null },
  '/api/runners': emptyRunners,
};
const openTab = (name: string) => page.getByRole('tab', { name, exact: true }).click();
const optionNames = (select: Element) => [...select.querySelectorAll('option')].map((option) => option.textContent);
const copilotAccount = (id: string, state: Accounts['items'][number]['state'] = 'connected') =>
  ({ id, accountLabel: id, state, host: 'github.com', entitlement: 'unverified' }) as const;
const catalogModel = (id: string, name: string, policy: CatalogModel['policy'] = 'enabled'): CatalogModel =>
  ({ id, name, policy, reasoning: [], defaultReasoning: null });
async function click(root: HTMLElement, text: string) {
  await vi.waitFor(() => {
    const button = [...root.querySelectorAll('button')].find((b) => b.textContent === text);
    expect(button).toBeDefined();
    expect(button?.disabled, text).toBe(false);
    button?.click();
  });
}

function signedInOwner(runDefaults?: (init?: RequestInit) => Response | Promise<Response>, copilot?: {
  accounts: Accounts; catalog: (accountId: string) => Response | Promise<Response>;
}) {
  let settings: object = {
    version: 3, repositoryEnabled: true, githubClientId: 'app', teamRuns: 'off', visualEvidenceEnabled: false,
    instanceId: '11111111-1111-4111-8111-111111111111', deviceLabel: 'Test-Workstation',
    ...(runDefaults && { copilotEnabled: true }),
  };
  let accounts: Accounts = copilot?.accounts ?? { items: [], defaultAccountId: null };
  const wire = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    const catalog = /^\/api\/copilot\/accounts\/([^/]+)\/catalog$/.exec(path)?.[1];
    if (path === '/api/setup/status') return json({ state: 'claimed', signInAvailable: true });
    if (path === '/api/authorization/flows') return json({ flow: null });
    if (path === '/api/me') return ownerResponse();
    if (path === '/api/connections') return json({ items: [] });
    if (path === '/api/auth/csrf') return json({ csrfToken: 'fixture' });
    if (path === '/api/copilot/accounts') return json(accounts);
    if (path === '/api/copilot/accounts/default' && init?.method === 'PUT') {
      const { accountId } = JSON.parse(String(init.body)) as { accountId: string | null };
      accounts = { ...accounts, defaultAccountId: accountId };
      return noContent();
    }
    if (catalog && copilot && init?.method === 'POST') return copilot.catalog(decodeURIComponent(catalog));
    if (path === '/api/copilot/run-defaults' && runDefaults) return runDefaults(init);
    if (path === '/api/settings/instance' && init?.method === 'PUT') {
      const { version, ...update } = JSON.parse(String(init.body)) as { version: number };
      settings = { ...settings, ...update, version: version + 1 };
    }
    if (path === '/api/settings/instance') return json(settings);
    if (path in loadoutReads) return json(loadoutReads[path]);
    return json({ revision: null, builtAt: null, runUrl: null });
  });
  vi.stubGlobal('fetch', wire);
  return wire;
}

it('expires a Classic Git review and ignores a late inspection until a new registration is inspected', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const wire = signedInOwner();
  const other = wire.getMockImplementation()!;
  const held = Promise.withResolvers<Response>();
  const result = () => json({ label: 'catalog', branches: ['main'], suggestedBranch: 'main', targetSha: 'a'.repeat(40),
    bare: false, artifactBranch: null, artifactHead: null });
  let generation = 0, inspections = 0, writes = 0;
  wire.mockImplementation(async (input, init) => {
    const path = String(input);
    if (path.endsWith('/local/selections')) return json({ native: false,
      items: [{ id: `ticket-${++generation}`, label: 'catalog', expiresAt: Date.now() + 600_000 }] });
    if (path.endsWith('/local/inspect')) return ++inspections === 2 ? held.promise : result();
    if (path.endsWith('/local/connect')) { writes++; return json({ connectionId: 'local' }); }
    return other(input, init);
  });
  const root = mountSetup();
  await page.getByRole('button', { name: 'Classic Git', exact: true }).click();
  const repo = page.getByRole('combobox', { name: 'Registered repository' });
  const confirm = page.getByRole('button', { name: 'Connect Classic Git' });
  const refresh = page.getByRole('button', { name: 'Refresh list' });
  await repo.selectOptions('ticket-1');
  await expect.element(confirm).toBeVisible();
  vi.setSystemTime(Date.now() + 598_000);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(root.textContent).toContain('1s remaining');
  await vi.advanceTimersByTimeAsync(1_000);
  expect(confirm.query()).toBeNull();
  await expect.element(page.getByText(/registration expired/i)).toBeVisible();
  await refresh.click();
  await repo.selectOptions('ticket-2');
  await expect.poll(() => inspections).toBe(2);
  vi.setSystemTime(Date.now() + 599_000);
  await vi.advanceTimersByTimeAsync(1_000);
  held.resolve(result());
  await expect.element(refresh).toBeEnabled();
  expect(confirm.query()).toBeNull();
  expect(writes).toBe(0);
  await refresh.click();
  await repo.selectOptions('ticket-3');
  await confirm.click();
  expect(inspections).toBe(3);
  await expect.poll(() => writes).toBe(1);
});

it.each(['before confirmation', 'during CSRF'])('uses the selected deadline even between clock ticks: %s', async (when) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const now = Date.now();
  const wire = signedInOwner();
  const other = wire.getMockImplementation()!;
  const csrf = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  let checked = false, connects = 0;
  wire.mockImplementation(async (input, init) => {
    const path = String(input);
    if (path.endsWith('/local/selections')) return json({ native: false, items: [
      { id: 'long', label: 'Newer', expiresAt: now + 120_000 }, { id: 'short', label: 'Older', expiresAt: now + 10_000 },
    ] });
    if (path.endsWith('/local/inspect')) {
      checked = true;
      return json({ label: 'Older', branches: ['main'], suggestedBranch: 'main', targetSha: 'a'.repeat(40),
        bare: false, artifactBranch: null, artifactHead: null });
    }
    if (checked && path.endsWith('/csrf')) { started.resolve(); return csrf.promise; }
    if (path.endsWith('/local/connect')) connects++;
    return other(input, init);
  });
  mountSetup();
  await page.getByRole('button', { name: 'Classic Git', exact: true }).click();
  const repo = page.getByRole('combobox', { name: 'Registered repository' });
  await repo.selectOptions('short');
  const confirm = page.getByRole('button', { name: 'Connect Classic Git' });
  await expect.element(confirm).toBeEnabled();
  if (when === 'before confirmation') vi.setSystemTime(now + 10_000);
  await confirm.click();
  if (when === 'during CSRF') {
    await started.promise;
    vi.setSystemTime(now + 10_000);
    csrf.resolve(json({ csrfToken: 'fixture' }));
  }
  await expect.element(page.getByText(/expired.*(register|choose)/i).first()).toBeVisible();
  await vi.advanceTimersByTimeAsync(1_000);
  await expect.element(confirm).not.toBeInTheDocument();
  expect((repo.element() as HTMLSelectElement).selectedOptions[0]?.disabled).toBe(true);
  expect(connects).toBe(0);
});

it('inspects a host selection before confirming Classic Git, then reconnects without sending a path or opening OAuth', async () => {
  const wire = signedInOwner();
  const other = wire.getMockImplementation()!;
  const connections: ConnectionsDto['items'] = [];
  const posts: object[] = [];
  wire.mockImplementation(async (input, init) => {
    const path = String(input);
    if (path === '/api/connections') return json({ items: connections });
    if (path === '/api/connectors/local/selections') return json({ native: false,
      items: [{ id: 'ticket', label: 'catalog', expiresAt: Date.now() + 600_000 }] });
    if (path === '/api/connectors/local/inspect') {
      const request = JSON.parse(String(init?.body));
      posts.push(request);
      return json({ label: 'catalog', branches: ['main', 'stable'], suggestedBranch: request.targetBranch ?? 'main',
        artifactBranch: 'software-factory-artifacts-owner',
        targetSha: (request.targetBranch ? 'b' : 'a').repeat(40), bare: false, artifactHead: connections.length ? 'c'.repeat(40) : null });
    }
    if (path === '/api/connectors/local/connect') {
      posts.push(JSON.parse(String(init?.body)));
      connections[0] = { id: 'local', repoId: 'project', name: 'catalog', provider: 'local_git', host: 'local',
        state: 'connected', access: 'checked', targetBranch: 'stable', repositoryUrl: '/issues?repo=project',
        accountLabel: 'Classic Git', artifactBranch: null };
      return json({ connectionId: 'local' });
    }
    return other(input, init);
  });
  mountSetup();
  const project = page.getByRole('combobox', { name: 'Registered repository' });
  await page.getByRole('button', { name: 'Classic Git', exact: true }).click();
  await project.selectOptions('ticket');
  await page.getByRole('combobox', { name: 'Target branch' }).selectOptions('stable');
  await expect.element(page.getByText('bbbbbbbb', { exact: true })).toBeVisible();
  await expect.element(page.getByText('software-factory-artifacts-owner', { exact: true })).toBeVisible();
  expect(posts).toEqual([{ selectionId: 'ticket' }, { selectionId: 'ticket', targetBranch: 'stable' }]);
  await page.getByRole('button', { name: 'Connect Classic Git' }).click();
  await page.getByRole('button', { name: 'Reconnect catalog' }).click();
  await project.selectOptions('ticket');
  await page.getByRole('button', { name: 'Adopt tracker and reconnect' }).click();
  await expect.element(page.getByRole('button', { name: 'Classic Git', exact: true })).toHaveAttribute('aria-expanded', 'false');
  expect(posts).toHaveLength(5);
  expect(posts[2]).toEqual({ requestId: expect.any(String), selectionId: 'ticket', targetBranch: 'stable',
    expectedTargetSha: 'b'.repeat(40), expectedArtifactHead: null, confirmed: true });
  expect(posts[4]).toMatchObject({ connectionId: 'local', expectedArtifactHead: 'c'.repeat(40), confirmed: true });
  expect(wire.mock.calls.some(([url, init]) => String(url).includes('authorization') && init?.method === 'POST')).toBe(false);
});

it('does not let a late Classic Git connection retire the next portal session', async () => {
  const connected = Promise.withResolvers<Response>();
  const wire = signedInOwner();
  const base = wire.getMockImplementation()!;
  wire.mockImplementation(async (input, init) => {
    const path = String(input);
    if (path.endsWith('/local/selections')) return json({ native: false,
      items: [{ id: 'ticket', label: 'Local', expiresAt: Date.now() + 600_000 }] });
    if (path.endsWith('/local/inspect')) return json({
      label: 'Local', branches: ['main'], suggestedBranch: 'main', targetSha: 'a'.repeat(40), artifactHead: null,
    });
    if (path.endsWith('/local/connect')) return connected.promise;
    return base(input, init);
  });
  mountSetup();
  await page.getByRole('button', { name: 'Classic Git', exact: true }).click();
  await page.getByRole('combobox', { name: 'Registered repository' }).selectOptions('ticket');
  await page.getByRole('button', { name: 'Connect Classic Git' }).click();
  await vi.waitFor(() => expect(wire.mock.calls.some(([url]) => String(url).endsWith('/local/connect'))).toBe(true));
  await cleanup?.();

  const owner = Promise.withResolvers<Response>();
  const next = signedInOwner();
  const reply = next.getMockImplementation()!;
  next.mockImplementation((url, init) => url === '/api/me' ? owner.promise : reply(url, init));
  mountSetup();
  const reads = () => next.mock.calls.filter(([url]) => url === '/api/me');
  await vi.waitFor(() => expect(reads()).toHaveLength(1));
  connected.resolve(json({ connectionId: 'local' }));
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  owner.resolve(ownerResponse('Current'));
  expect(reads()).toHaveLength(1);
  await expect.element(page.getByRole('button', { name: 'Account: Current' })).toBeVisible();
});

it('treats native picker cancellation as a no-op and explains an invalid selection', async () => {
  const wire = signedInOwner();
  const other = wire.getMockImplementation()!;
  let picked = false;
  wire.mockImplementation(async (input, init) => {
    const path = String(input);
    if (path.endsWith('/local/selections')) return json({ native: true, items: [] });
    if (path.endsWith('/local/pick')) {
      if (picked) return Response.json({ code: 'LOCAL_GIT_NOT_ROOT' }, { status: 422 });
      picked = true;
      return noContent();
    }
    return other(input, init);
  });
  mountSetup();
  await page.getByRole('button', { name: 'Classic Git', exact: true }).click();
  const pick = page.getByRole('button', { name: 'Choose folder' });
  await pick.click();
  await expect.element(pick).toBeEnabled();
  expect(wire.mock.calls.some(([url]) => String(url).endsWith('/local/connect'))).toBe(false);
  await pick.click();
  await expect.element(page.getByText(/Choose the root folder/)).toBeVisible();
});

it.each(['listing', 'inspection'])('requires a fresh folder selection when the native registration expires during %s', async (phase) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const wire = signedInOwner(), other = wire.getMockImplementation()!;
  const deadline = Date.now() + 1_000;
  let picked = false, inspected = 0;
  wire.mockImplementation(async (input, init) => {
    const path = String(input);
    if (path.endsWith('/local/pick')) { picked = true; return json({ selectionId: 'local' }); }
    if (path.endsWith('/local/selections')) {
      if (picked && phase === 'listing') vi.setSystemTime(deadline);
      return json({ native: true, items: picked ? [{ id: 'local', label: 'Catalog', expiresAt: deadline }] : [] });
    }
    if (path.endsWith('/local/inspect')) {
      inspected++;
      vi.setSystemTime(deadline);
      return json({ label: 'Catalog', branches: ['main'], suggestedBranch: 'main', targetSha: 'a'.repeat(40), bare: false });
    }
    return other(input, init);
  });
  mountSetup();
  await page.getByRole('button', { name: 'Classic Git', exact: true }).click();
  await page.getByRole('button', { name: 'Choose folder' }).click();
  await expect.element(page.getByRole('button', { name: 'Refresh list' })).toBeEnabled();
  await vi.advanceTimersByTimeAsync(1_000);
  await expect.element(page.getByText(/Registration expired.*Choose the folder again/)).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Connect Classic Git' })).not.toBeInTheDocument();
  expect(inspected).toBe(phase === 'inspection' ? 1 : 0);
});

it('inspects a native Classic Git selection and reuses the same confirmation after a lost response', async () => {
  const wire = signedInOwner();
  const other = wire.getMockImplementation()!;
  const receipts: string[] = [];
  let selected = false;
  wire.mockImplementation(async (input, init) => {
    const path = String(input);
    if (path.endsWith('/local/selections')) return json({ native: true,
      items: selected ? [{ id: 'picked', label: 'Local', expiresAt: Date.now() + 30_000 }] : [] });
    if (path.endsWith('/local/pick')) {
      selected = true;
      return json({ selectionId: 'picked' });
    }
    if (path.endsWith('/local/inspect')) return json({ label: 'Local', branches: ['release'], bare: true,
      targetSha: '9'.repeat(40), suggestedBranch: 'release', artifactHead: '6'.repeat(40), artifactBranch: 'tracker' });
    if (path.endsWith('/local/connect')) {
      receipts.push(JSON.parse(String(init?.body)).requestId);
      if (receipts.length === 1) throw new TypeError('Lost response');
      return json({ connectionId: 'new' });
    }
    return other(input, init);
  });
  mountSetup();
  const open = page.getByRole('button', { name: 'Classic Git', exact: true });
  await open.click();
  await page.getByRole('button', { name: 'Choose folder' }).click();
  await expect.element(page.getByText('Bare repository')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect.element(open).toHaveFocus();
  await open.click();
  await page.getByRole('button', { name: 'Refresh list' }).click();
  await page.getByRole('combobox', { name: 'Registered repository' }).selectOptions('picked');
  const confirm = page.getByRole('button', { name: 'Adopt tracker and connect' });
  await confirm.click();
  await expect.element(page.getByText(/Check Connections before retrying/)).toBeVisible();
  await confirm.click();
  await expect.element(page.getByText('Local connected on release.')).toBeVisible();
  expect(receipts).toEqual([expect.any(String), receipts[0]]);
});

it('requires an explicit target for a detached repository and invalidates the preview on selection changes', async () => {
  const wire = signedInOwner();
  const other = wire.getMockImplementation()!;
  let registered = false, connected = false;
  wire.mockImplementation(async (url, init) => {
    const path = String(url);
    if (path.endsWith('/local/selections')) return json({ native: false, items:
      registered ? [{ id: 'ticket', label: 'Reports', expiresAt: Date.now() + 60_000 }] : [] });
    if (path.endsWith('/local/inspect')) {
      const { targetBranch } = JSON.parse(String(init?.body));
      return json({ label: 'Reports', bare: true, branches: ['work'], suggestedBranch: targetBranch ?? null,
        targetSha: targetBranch ? 'a'.repeat(40) : null, artifactBranch: null, artifactHead: null });
    }
    if (path.endsWith('/local/connect')) { connected = true; return json({ connectionId: 'local' }); }
    if (path === '/api/connections' && connected) return new Response(null, { status: 503 });
    return other(url, init);
  });
  mountSetup();
  const toggle = page.getByRole('button', { name: 'Classic Git', exact: true });
  await toggle.click();
  await expect.element(page.getByText('No registered repositories.')).toBeVisible();
  registered = true;
  await page.getByRole('button', { name: 'Refresh list' }).click();
  const repository = page.getByRole('combobox', { name: 'Registered repository' });
  await repository.selectOptions('ticket');
  const confirm = page.getByRole('button', { name: 'Connect Classic Git' });
  await expect.element(confirm).toBeDisabled();
  await repository.selectOptions('');
  await expect.element(confirm).not.toBeInTheDocument();
  await repository.selectOptions('ticket');
  await page.getByRole('combobox', { name: 'Target branch' }).selectOptions('work');
  await confirm.click();
  await expect.element(page.getByText(/Connected, but the repository list could not refresh/)).toBeVisible();
  await expect.element(confirm).not.toBeInTheDocument();
  await toggle.click();
  await expect.element(toggle).toHaveAttribute('aria-expanded', 'false');
});

it('titles the page Settings, and says what it holds', async () => {
  signedInOwner();
  mountSetup();
  await expect.element(page.getByRole('heading', { level: 1 })).toHaveTextContent('Settings');
  await expect.element(page.getByText('Accounts, repositories and run configuration', { exact: true })).toBeVisible();
});

it('links Copilot separately and shows models and account quota in their reported units', async () => {
  let linked = false;
  let samples = 0;
  let defaultAccountId: string | null = null;
  const wire = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    if (path === '/api/build') return json({ revision: null, builtAt: null, runUrl: null });
    if (path === '/api/setup/status') return json({ state: 'claimed', signInAvailable: true });
    if (path === '/api/me') return ownerResponse();
    if (path === '/api/connections') return json({ items: [] });
    if (path === '/api/settings/instance') return json({
      version: 0, repositoryEnabled: true, githubClientId: 'app', copilotEnabled: true, teamRuns: 'off',
      visualEvidenceEnabled: false, instanceId: '11111111-1111-4111-8111-111111111111', deviceLabel: 'Test-Workstation',
    });
    if (path === '/api/auth/csrf') return json({ csrfToken: 'fixture' });
    if (path === '/api/authorization/flows') {
      if (init?.method !== 'POST') return json({ flow: null });
      expect(init.body).toBe(JSON.stringify({ intent: 'link_copilot', hostId: 'github.com' }));
      return json({ flowId: 'flow', browserInstructions: { userCode: 'ABCD-EFGH' } });
    }
    if (path === '/api/authorization/flows/flow') return json({ state: 'ready' });
    if (path === '/api/authorization/flows/flow/complete') { linked = true; return noContent(); }
    if (path === '/api/copilot/accounts') return json({ items: linked ? [
      { id: 'grant', accountLabel: 'owner-copilot', state: 'connected', host: 'github.com' },
      { id: 'expired', accountLabel: 'former', state: 'needs_auth', host: 'github.com' },
    ] : [], defaultAccountId });
    if (path === '/api/copilot/run-defaults') return Response.json({ code: 'CAPABILITY_UNAVAILABLE' }, { status: 409 });
    if (path === '/api/copilot/accounts/default') {
      expect(init).toMatchObject({ method: 'PUT', headers: { 'X-CSRF-Token': 'fixture' } });
      ({ accountId: defaultAccountId } = JSON.parse(String(init?.body)) as { accountId: string | null });
      return noContent();
    }
    if (path === '/api/copilot/accounts/grant/catalog') {
      samples++;
      if (samples === 5) return json({ models: null, quota: [] });
      if (samples === 6) return json({ models: [], quota: null });
      return json({
        models: [{
          id: 'a', name: 'Model Alpha', policy: 'disabled', reasoning: ['low', 'high'], defaultReasoning: 'high',
          tokenPricing: { unit: 'ai_credits', batchSize: 1_000, inputPrice: 3, outputPrice: 0 },
        }, {
          id: 'b', name: 'Model Beta', policy: 'enabled', reasoning: [], defaultReasoning: null,
          tokenPricing: { unit: 'nano_aiu', batchSize: 100, inputPrice: null, outputPrice: 12 },
        }],
        quota: [
          { kind: 'premium_interactions', unit: 'requests', used: 12, limit: 100, unlimited: false, resetsAt: null },
          { kind: 'chat', unit: 'requests', used: 0, limit: null, unlimited: true, resetsAt: '2026-12-01T00:00:00.000Z' },
        ],
      });
    }
    if (path in loadoutReads) return json(loadoutReads[path]);
    throw new Error('Unexpected management request');
  });
  vi.stubGlobal('fetch', wire);
  const writeText = vi.spyOn(navigator.clipboard, 'writeText')
    .mockRejectedValueOnce(new Error('denied'))
    .mockResolvedValueOnce(undefined);
  const root = mountSetup();
  await click(root, 'Link GitHub Copilot');
  await page.getByRole('button', { name: 'Copy code' }).click();
  await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('ABCD-EFGH'));
  await expect.element(page.getByText(/Could not copy to clipboard/)).toBeVisible();
  await page.getByRole('button', { name: 'Copy code' }).click();
  await vi.waitFor(() => expect(root.textContent).toContain('Copied'));
  writeText.mockRestore();
  await click(root, 'Check approval');
  await click(root, 'Use owner-copilot as default');
  await vi.waitFor(() => {
    expect(defaultAccountId).toBe('grant');
    expect(root.textContent).toContain('Default for new tasks');
    expect(root.textContent).not.toContain('Use former as default');
  });
  await click(root, 'Clear default');
  await vi.waitFor(() => expect(defaultAccountId).toBeNull());
  await click(root, 'Check Copilot catalog for owner-copilot');
  await vi.waitFor(() => {
    expect(root.textContent).toContain('Model Alpha');
    expect(root.textContent).toContain('12 / 100 requests used');
    expect(root.textContent).toContain('disabled');
    expect(root.textContent).toContain('low, high');
    expect(root.textContent).toContain('Input 3, output 0 AI credits per 1000 tokens');
    expect(root.textContent).toContain('Input not reported, output 12 nano-AI units per 100 tokens');
    expect(root.textContent).toContain('Reconnect Copilot for former');
    expect(root.textContent).toContain('Unlimited');
    expect(root.querySelector('time')?.dateTime).toBe('2026-12-01T00:00:00.000Z');
    expect(root.querySelector('time')?.title).toBe('2026-12-01 00:00:00 UTC');
  });
  expect(wire.mock.calls.find(([path]) => path === '/api/copilot/accounts/grant/catalog')?.[1])
    .toMatchObject({ method: 'POST', headers: { 'X-CSRF-Token': 'fixture' } });
  await click(root, 'Check Copilot catalog for owner-copilot');
  await vi.waitFor(() => {
    expect(root.textContent).toContain('Models could not be read');
    expect(root.textContent).toContain('No quota reported');
    expect(root.textContent).not.toContain('Model Alpha');
  });
  await click(root, 'Check Copilot catalog for owner-copilot');
  await vi.waitFor(() => {
    expect(root.textContent).toContain('No models reported');
    expect(root.textContent).toContain('Account quota could not be read');
  });
});

it('says how long ago a quota reset passed, and gives a reset still ahead its date', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now: Date.parse('2026-11-28T12:52:00.000Z') });
  signedInOwner(() => Response.json({ code: 'CAPABILITY_UNAVAILABLE' }, { status: 409 }), {
    accounts: { items: [copilotAccount('work')], defaultAccountId: null },
    catalog: () => json({ models: [], quota: [
      { kind: 'chat', unit: 'requests', used: 0, limit: null, unlimited: true, resetsAt: '2026-11-28T09:52:00.000Z' },
      { kind: 'premium_interactions', unit: 'requests', used: 12, limit: 100, unlimited: false, resetsAt: '2026-12-01T00:00:00.000Z' },
    ] }),
  });
  const root = mountSetup();
  await vi.waitFor(() => expect([...root.querySelectorAll('button')].some((b) => b.textContent === 'Check Copilot catalog for work')).toBe(true));
  const timers = vi.getTimerCount();
  await click(root, 'Check Copilot catalog for work');
  await vi.waitFor(() => expect([...root.querySelectorAll('time')].map((time) => time.parentElement?.textContent))
    .toEqual(['Resets 3 h ago', expect.stringMatching(/^Resets [A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}$/)]));
  // The snapshot sits inside aria-live="polite", so its Resets time stays at the check time instead of ticking.
  const before = [...root.querySelectorAll('time')].map((time) => time.textContent);
  expect(vi.getTimerCount()).toBe(timers);
  await vi.advanceTimersByTimeAsync(120_000);
  expect([...root.querySelectorAll('time')].map((time) => time.textContent)).toEqual(before);
});

const hosted = {
  id: 'c1', repoId: 'r1', name: 'Catalog', provider: 'github', host: 'github.com',
  repositoryUrl: 'https://github.com/org/catalog', accountLabel: 'Team', state: 'connected', access: 'checked',
} as const;
const local = {
  ...hosted, provider: 'local_git', host: 'local', repositoryUrl: '/issues?repo=r1',
  accountLabel: 'Classic Git', repositoryId: 'catalog', targetBranch: 'main',
} as const;

function disconnectFixture(items: ConnectionsDto['items'], readOwner?: () => Response, readCsrf?: () => Promise<Response>) {
  const wire = signedInOwner();
  const base = wire.getMockImplementation()!;
  const writes: string[] = [];
  wire.mockImplementation(async (url, init) => {
    if (url === '/api/me' && readOwner) return readOwner();
    if (url === '/api/connections' || url === '/api/access-checks') return json({ items });
    if (init?.method && init.method !== 'GET') writes.push(`${init.method} ${url}`);
    if (url === '/api/auth/csrf' && readCsrf) return readCsrf();
    if (url === '/api/connections/c1/authorization' && init?.method === 'DELETE') {
      items.splice(items.findIndex((item) => item.id === 'c1'), 1);
      return noContent();
    }
    return base(url, init);
  });
  return writes;
}

function mountConnections(context: ReturnType<typeof shellContext>) {
  const root = document.createElement('div');
  document.body.append(root);
  const session = startSessionReads();
  const read = beginRead((signal) => readSettings(session, signal));
  const app = mount(SettingsPage, { target: root, context, props: { read, initialHash: '#connections', onSignOut: async () => {} } });
  cleanup = async () => { await unmount(app); session.cancel(); root.remove(); };
}

it('disconnect checks the reviewed binding', async () => {
  const items: ConnectionsDto['items'] = [hosted];
  const writes = disconnectFixture(items);
  const answer = Promise.withResolvers<boolean>();
  const ask = vi.fn().mockResolvedValueOnce(false).mockReturnValueOnce(answer.promise).mockResolvedValue(true);
  mountConnections(shellContext({ confirm: ask }));
  const trigger = page.getByRole('button', { name: 'Disconnect Catalog' });
  await trigger.click();
  expect(writes).toEqual([]);
  await trigger.click();
  expect(ask).toHaveBeenCalledTimes(2);
  items[0] = { ...hosted, accountLabel: 'Replacement' };
  answer.resolve(true);
  await expect.element(page.getByRole('alert')).toMatchTextContent(/changed.*review/i);
  expect(writes).toEqual([]);

  await trigger.click();
  await expect.element(page.getByText('No repositories connected yet.')).toBeVisible();
  expect(writes).toEqual(['DELETE /api/connections/c1/authorization']);
});

it('rejects a Classic Git binding that changed and came back during review', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const watcher = {
    ...hosted, id: 'c2', repoId: 'r2', name: 'Reports',
    artifactBranch: {
      connectionId: 'c2', branchName: 'tracker', ownerAlias: 'team', state: 'provisioning', reasonCode: null,
      rootCommitSha: null, lastFactoryCommitSha: null, observedHeadSha: null, lastVerifiedAt: null,
    },
  } as const;
  const items: ConnectionsDto['items'] = [local, watcher];
  const writes = disconnectFixture(items);
  const answer = Promise.withResolvers<boolean>();
  mountConnections(shellContext({ confirm: () => answer.promise }));
  await page.getByRole('button', { name: 'Disconnect Catalog' }).click();
  items[0] = { ...local, repositoryId: 'replacement' };
  await vi.advanceTimersByTimeAsync(1_500);
  items[0] = local;
  items.pop();
  await vi.advanceTimersByTimeAsync(1_500);
  await expect.element(page.getByRole('button', { name: 'Disconnect Reports' })).not.toBeInTheDocument();
  answer.resolve(true);
  await expect.element(page.getByRole('alert')).toMatchTextContent(/review/i);
  expect(writes).toEqual([]);
});

it.each(['missing confirmation', 'access loss', 'remount'])('never disconnects after %s', async (change) => {
  const writes = disconnectFixture([local]);
  const drafts = createDrafts();
  const answer = Promise.withResolvers<boolean>();
  const context = shellContext({ drafts, ...(change !== 'missing confirmation' && { confirm: () => answer.promise }) });
  mountConnections(context);
  const trigger = page.getByRole('button', { name: 'Disconnect Catalog' });
  await trigger.click();
  if (change === 'access loss') drafts.retireConnection('c1');
  if (change === 'remount') {
    await cleanup?.();
    mountConnections(context);
    await expect.element(trigger).toBeEnabled();
  }
  answer.resolve(true);
  await tick();
  if (change === 'access loss') await expect.element(page.getByRole('alert')).toMatchTextContent(/review/i);
  expect(writes).toEqual([]);
});

it.each(['owner', 'connections', 'retired', 'malformed'])('requires current evidence throughout disconnect revalidation: %s', async (phase) => {
  const drafts = createDrafts();
  const wire = signedInOwner(), other = wire.getMockImplementation()!;
  const started = Promise.withResolvers<void>(), held = Promise.withResolvers<Response>();
  let confirmed = false;
  wire.mockImplementation(async (path, init) => {
    if (confirmed && path === (phase === 'owner' ? '/api/me' : '/api/connections')) {
      started.resolve();
      return held.promise;
    }
    if (path === '/api/connections') return json({ items: [hosted] });
    return other(path, init);
  });
  mountConnections(shellContext({ drafts, confirm: async () => { confirmed = true; return true; } }));
  await page.getByRole('button', { name: 'Disconnect Catalog' }).click();
  await started.promise;
  if (phase === 'owner' || phase === 'connections') {
    await cleanup!();
    cleanup = undefined;
  } else if (phase === 'retired') drafts.retireConnection(hosted.id);
  held.resolve(phase === 'owner' ? ownerResponse() : json(phase === 'malformed' ? {} : { items: [hosted] }));
  if (cleanup) await expect.element(page.getByRole('alert')).toBeVisible();
  else await new Promise(requestAnimationFrame);
  expect(wire.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
});

it('does not disconnect when access retires while waiting for CSRF', async () => {
  const drafts = createDrafts();
  const csrf = Promise.withResolvers<Response>();
  const readCsrf = vi.fn(() => csrf.promise);
  const writes = disconnectFixture([hosted], undefined, readCsrf);
  mountConnections(shellContext({ drafts, confirm: async () => true }));
  await page.getByRole('button', { name: 'Disconnect Catalog' }).click();
  await vi.waitFor(() => expect(readCsrf).toHaveBeenCalledOnce());
  drafts.retireConnection('c1');
  csrf.resolve(json({ csrfToken: 'fixture' }));
  await expect.element(page.getByRole('button', { name: 'Disable repository authorization' })).toBeEnabled();
  expect(writes).toEqual([]);
  await expect.element(page.getByRole('alert')).toMatchTextContent(/changed.*review/i);
});

it('retires the old owner view instead of disconnecting under a replacement session', async () => {
  let owner = 'Original';
  const writes = disconnectFixture([hosted], () => json({ user: { id: owner, displayName: owner, avatarUrl: null }, accounts: [] }));
  mountSetup();
  await page.getByRole('button', { name: 'Disconnect Catalog' }).click();
  owner = 'Replacement';
  await page.getByRole('dialog').getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect.element(page.getByRole('main').getByText('Signed in as Replacement')).toBeVisible();
  expect(writes).toEqual([]);
});

it('retires only the disconnected repository drafts even when the post-revoke read fails', async () => {
  const drafts = createDrafts();
  drafts.forConnection('c1').put('edit', true);
  drafts.forConnection('c2').put('edit', true);
  const writes = disconnectFixture([local], (): Response => writes.length ? new Response(null, { status: 503 }) : ownerResponse());
  mountConnections(shellContext({ drafts, confirm: async () => true }));
  const trigger = page.getByRole('button', { name: 'Disconnect Catalog' });
  await trigger.click();
  await expect.element(page.getByRole('alert')).toBeVisible();
  expect(writes).toEqual(['DELETE /api/connections/c1/authorization']);
  expect(drafts.forConnection('c1').hasAny()).toBe(false);
  expect(drafts.forConnection('c2').hasAny()).toBe(true);
});

it('keeps disconnect cancel-first and restores focus without sharing consent with another repository', async () => {
  const writes = disconnectFixture([local, { ...hosted, id: 'c2', repoId: 'r2', name: 'Reports' }]);
  mountSetup();
  const trigger = page.getByRole('button', { name: 'Disconnect Catalog' });
  const other = page.getByRole('button', { name: 'Disconnect Reports' });
  const dialog = page.getByRole('dialog', { name: 'Disconnect repository?' });
  const keep = dialog.getByRole('button', { name: 'Keep connected' });
  const disconnect = dialog.getByRole('button', { name: 'Disconnect', exact: true });
  await trigger.click();
  await expect.element(keep).toHaveFocus();
  await expect.element(dialog).toMatchTextContent(/access.*Catalog.*unsaved drafts/i);
  await expect.element(disconnect).toHaveClass('danger-solid');
  const viewport = [innerWidth, innerHeight] as const;
  try {
    for (const [width, height] of [[1440, 900], [1080, 720], [616, 720], [390, 720], [320, 720], [540, 360]] as const) {
      await page.viewport(width, height);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(innerWidth);
      expect(disconnect.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(innerHeight);
    }
  } finally { await page.viewport(...viewport); }
  await userEvent.keyboard('{Escape}');
  await expect.element(trigger).toHaveFocus();
  await trigger.click();
  await keep.click();
  await expect.element(trigger).toHaveFocus();
  expect(writes).toEqual([]);
  const competing = other.element() as HTMLButtonElement;
  await trigger.click();
  competing.click();
  await disconnect.click();
  await expect.element(page.getByRole('heading', { name: 'Repository connections' })).toHaveFocus();
  await expect.element(other).toBeEnabled();
  expect(writes).toEqual(['DELETE /api/connections/c1/authorization']);
});

it('pairs, completes GitHub sign-in, toggles settings and manages repository authorization', async () => {
  let signed = false;
  let claimed = false;
  let allowed = true;
  let ready = false;
  let connection = 'connected';
  let flowNumber = 0;
  const wire = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    const method = init?.method ?? 'GET';
    if (path === '/api/build') return json({ revision: null, builtAt: null, runUrl: null });
    if (path === '/api/setup/status') return json({ state: claimed ? 'claimed' : 'unclaimed', pairingAvailable: true, signInAvailable: true });
    if (path === '/api/me') return signed ? ownerResponse() : new Response(null, { status: 401 });
    if (path === '/api/auth/csrf') return json({ csrfToken: 'fixture' });
    if (path === '/api/setup/pair') return noContent();
    if (path === '/api/authorization/flows' && method === 'GET') return json({ flow: null });
    if (path === '/api/authorization/flows') {
      flowNumber++;
      return json({ flowId: `flow-${flowNumber}`, browserInstructions: { userCode: 'ABCD-EFGH' } });
    }
    if (path.startsWith('/api/authorization/flows/')) {
      if (path.endsWith('/complete')) { signed = true; claimed = true; return noContent(); }
      if (method === 'DELETE') return noContent();
      return json({ state: ready ? 'ready' : 'pending' });
    }
    if (path === '/api/settings/instance') {
      if (method === 'PUT') allowed = !allowed;
      return json({
        version: allowed ? 0 : 1, repositoryEnabled: allowed, githubClientId: 'factory-client', teamRuns: 'off',
        visualEvidenceEnabled: false, instanceId: '11111111-1111-4111-8111-111111111111', deviceLabel: 'Test-Workstation',
      });
    }
    if (path === '/api/connections') return json({ items: [{ ...hosted, id: 'connection', name: 'Sample',
      state: connection, access: connection === 'connected' ? 'checked' : 'denied' }] });
    if (path === '/api/connections/connection/authorization') { connection = 'needs_auth'; return noContent(); }
    if (path === '/api/auth/logout') { signed = false; return noContent(); }
    if (path in loadoutReads) return json(loadoutReads[path]);
    throw new Error('Unexpected management request');
  });
  vi.stubGlobal('fetch', wire);
  const root = mountSetup();
  await page.getByLabelText('Host pairing code').fill('pairing-code');
  await click(root, 'Pair this browser');
  await click(root, 'Sign in with GitHub');
  await click(root, 'Check approval');
  expect(root.textContent).toContain('ABCD-EFGH');
  ready = true;
  await click(root, 'Check approval');
  await vi.waitFor(() => expect(root.textContent).toContain('GitHub App Client ID: factory-client'));
  await click(root, 'Disable repository authorization');
  await page.getByLabelText('GitHub repository URL').fill('https://github.com/org/repo');
  await expect.element(page.getByRole('button', { name: 'Connect repository' })).toBeDisabled();
  await click(root, 'Enable repository authorization');
  await click(root, 'Connect repository');
  await click(root, 'Cancel authorization');
  await click(root, 'Reconnect Sample');
  await click(root, 'Check approval');
  await click(root, 'Disconnect Sample');
  await click(root, 'Disconnect');
  await vi.waitFor(() => expect(root.textContent).toContain('needs_auth'));
  await click(root, 'Sign out');
  await vi.waitFor(() => expect(root.textContent).toContain('Sign in with GitHub'));
  const pair = wire.mock.calls.find(([url]) => url === '/api/setup/pair');
  expect(pair?.[1]?.headers).toMatchObject({ 'X-CSRF-Token': 'fixture' });
});

it('links the owner to the skill and MCP server stores', async () => {
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (path === '/api/setup/status') return json({ state: 'claimed', pairingAvailable: false, signInAvailable: false });
    if (path === '/api/me') return ownerResponse();
    if (path === '/api/settings/instance') return json({
      version: 0, repositoryEnabled: true, githubClientId: 'app', copilotEnabled: false, teamRuns: 'all',
      visualEvidenceEnabled: false, instanceId: '11111111-1111-4111-8111-111111111111', deviceLabel: 'Test-Workstation',
    });
    if (path === '/api/connections') return json({ items: [] });
    if (path in loadoutReads) return json(loadoutReads[path]);
    return json({ revision: null, builtAt: null, runUrl: null });
  }));
  const root = mountSetup();
  await vi.waitFor(() => expect(root.textContent).toContain('Signed in as Owner'));
  await openTab('Agentic Runs');
  const section = [...root.querySelectorAll('h2')].find((heading) => heading.textContent === 'Agent capabilities')?.closest('.band');
  expect(section?.querySelector('a[href="/settings/skills"]')?.textContent).toContain('Skills');
  expect(section?.querySelector('a[href="/settings/mcp-servers"]')?.textContent).toContain('MCP servers');
  await openTab('Managed Runtimes');
  await openTab('BYOC');
  const runnersSection = [...root.querySelectorAll('h2')].find((heading) => heading.textContent === 'BYOC Setup')?.closest('.band');
  expect(runnersSection?.querySelector('a[href="/settings/runners"]')?.textContent).toBe('Manage runners');
  expect(runnersSection?.textContent).toContain('iroh QUIC');
  expect(runnersSection?.textContent).not.toContain('Pairing does not enable BYOC execution.');
});

it('retries a failed BYOC read and saves the account limit separately from unsaved host settings', async () => {
  const wire = signedInOwner();
  const base = wire.getMockImplementation()!;
  const writes: unknown[] = [];
  let available = false;
  wire.mockImplementation(async (url, init) => {
    if (String(url) === '/api/runners' && !available) return new Response(null, { status: 503 });
    if (String(url) === '/api/settings/byoc' && init?.method === 'PATCH') {
      writes.push(JSON.parse(String(init.body)));
      return json({ version: 1, relayMode: 'none', relayUrl: null, accountSessionLimit: 8 });
    }
    return base(url, init);
  });
  mountSetup();
  await openTab('Managed Runtimes');
  await openTab('Factory');
  await page.getByLabelText('Max concurrent local sessions (1–8)').fill('6');
  await openTab('BYOC');
  await expect.element(page.getByText('Runner status unavailable')).toBeVisible();
  available = true;
  await page.getByRole('button', { name: 'Retry BYOC setup' }).click();
  const form = page.getByRole('form', { name: 'Relay settings' });
  await form.getByLabelText('Account session limit').fill('8');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect.element(page.getByText('0 runners paired · session limit 8')).toBeVisible();
  expect(writes).toEqual([{ version: 0, relayMode: 'none', relayUrl: null, accountSessionLimit: 8 }]);
  await openTab('Factory');
  await expect.element(page.getByLabelText('Max concurrent local sessions (1–8)')).toHaveValue(6);
});

it('keeps fresh owner and account requests alive when a disconnect resolves first', async () => {
  const wire = signedInOwner(() => json({ workMode: null }));
  const base = wire.getMockImplementation()!;
  const release = Promise.withResolvers<void>();
  const signals: (AbortSignal | null | undefined)[] = [];
  let disconnected = false;
  wire.mockImplementation(async (url, init) => {
    if (url === '/api/connections/sample/authorization' && init?.method === 'DELETE') {
      disconnected = true;
      return noContent();
    }
    if (url === '/api/connections') return json({ items: [{
      id: 'sample', repoId: 'repo', name: 'Sample', provider: 'github', host: 'github.com',
      repositoryUrl: 'https://github.com/org/sample', accountLabel: 'Owner',
      state: disconnected ? 'needs_auth' : 'connected', access: disconnected ? 'denied' : 'checked',
    }] });
    if (disconnected && (url === '/api/me' || url === '/api/copilot/accounts')) {
      signals.push(init?.signal);
      await release.promise;
    }
    return base(url, init);
  });
  mountSetup();
  await page.getByRole('button', { name: 'Disconnect Sample' }).click();
  await page.getByRole('dialog', { name: 'Disconnect repository?' }).getByRole('button', { name: 'Disconnect', exact: true }).click();
  await vi.waitFor(() => expect(signals).toHaveLength(2));
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  release.resolve();
  expect(signals.map((signal) => signal?.aborted)).toEqual([false, false]);
  await expect.element(page.getByText('needs_auth', { exact: true })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Reconnect Sample' })).toBeEnabled();
});

it.each([200, 503, 401, 'incomplete owner'] as const)('scopes relay edits to the signed-in owner when disconnecting a repository refreshes BYOC (%s)', async (status) => {
  const wire = signedInOwner();
  const base = wire.getMockImplementation()!;
  let disconnected = false;
  let retry = false;
  wire.mockImplementation(async (url, init) => {
    if (url === '/api/connections') return json({ items: [{
      id: 'sample', repoId: 'repo', name: 'Sample', provider: 'github', host: 'github.com',
      repositoryUrl: 'https://github.com/org/sample', accountLabel: 'Owner',
      state: disconnected ? 'needs_auth' : 'connected', access: disconnected ? 'denied' : 'checked',
    }] });
    if (url === '/api/connections/sample/authorization' && init?.method === 'DELETE') {
      disconnected = true;
      return noContent();
    }
    if (url === '/api/me' && disconnected && status === 'incomplete owner') {
      return json({ user: { displayName: 'Unknown' }, accounts: [] });
    }
    if (url === '/api/runners' && disconnected && typeof status === 'number') {
      if (status !== 200 && !retry) return new Response(null, { status });
      return json({ ...emptyRunners, settings: { ...emptyRunners.settings, version: 1, accountSessionLimit: 6 } });
    }
    return base(url, init);
  });
  mountSetup();
  const guarded = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  const limit = page.getByLabelText('Account session limit');
  const save = page.getByRole('form', { name: 'Relay settings' }).getByRole('button', { name: 'Save' });
  await openTab('Managed Runtimes');
  await openTab('BYOC');
  await limit.fill('9');
  await openTab('Connections');
  expect(guarded()).toBe(true);
  await page.getByRole('button', { name: 'Disconnect Sample' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Disconnect', exact: true }).click();
  if (status === 'incomplete owner') {
    await expect.element(page.getByRole('alert')).toBeVisible();
    await openTab('Managed Runtimes');
    await expect.element(limit).toHaveValue(9);
    expect(guarded()).toBe(true);
    return;
  }
  await expect.element(page.getByText('needs_auth', { exact: true })).toBeVisible();
  await openTab('Managed Runtimes');
  if (status !== 200) {
    await expect.element(page.getByText('Runner status unavailable')).toBeVisible();
    if (status === 401) {
      expect(guarded()).toBe(false);
      await expect.element(limit).not.toBeInTheDocument();
      return;
    }
    expect(guarded()).toBe(true);
    await expect.element(limit).toHaveValue(9);
    await expect.element(save).toBeDisabled();
    retry = true;
    await page.getByRole('button', { name: 'Retry BYOC setup' }).click();
  }
  await expect.element(page.getByText('0 runners paired · session limit 6')).toBeVisible();
  expect(guarded()).toBe(true);
  await expect.element(limit).toHaveValue(9);
  await expect.element(save).toBeEnabled();
  await page.getByRole('button', { name: 'Revert relay changes' }).click();
  await expect.element(limit).toHaveValue(6);
  expect(guarded()).toBe(false);
});

it.each(['/api/authorization/flows', '/api/me'])('keeps setup usable and retries a failed %s read without starting a flow', async (failed) => {
  let unavailable = true;
  const wire = vi.fn(async (path: string, _init?: RequestInit) => {
    if (path === failed && unavailable) return new Response(null, { status: 503 });
    if (path === '/api/setup/status') return json({ state: 'claimed', paired: true, signInAvailable: true });
    if (path === '/api/authorization/flows') return json({ flow: {
      flowId: 'existing', browserInstructions: { userCode: 'TEST-CODE' },
    } });
    return new Response(null, { status: 401 });
  });
  vi.stubGlobal('fetch', wire);
  mountSetup();
  const approval = page.getByRole('button', { name: 'Check approval' });
  if (failed === '/api/me') await expect.element(approval).toBeEnabled();
  else await expect.element(page.getByRole('button', { name: 'Sign in with GitHub' })).toBeEnabled();
  unavailable = false;
  await page.getByRole('button', { name: 'Retry settings' }).click();
  await expect.element(approval).toBeEnabled();
  await expect.element(page.getByRole('button', { name: 'Retry settings' })).not.toBeInTheDocument();
  expect(wire.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
});

it.each(['/api/connections', '/api/copilot/accounts'])('keeps other settings and edits usable while %s recovers', async (failed) => {
  const wire = signedInOwner(() => new Response(null, { status: 409 }));
  const base = wire.getMockImplementation()!;
  let unavailable = true;
  wire.mockImplementation((url, init) => url === failed && unavailable
    ? Promise.resolve(new Response(null, { status: 503 })) : base(url, init));
  const root = mountSetup();
  await openTab('Managed Runtimes');
  await openTab('Factory');
  const name = page.getByLabelText('Device name');
  await name.fill('Pending edit');
  expect(root.textContent).not.toContain(failed === '/api/connections' ? 'No repositories connected yet' : 'No Copilot account linked yet');
  unavailable = false;
  await page.getByRole('button', { name: 'Retry settings' }).click();
  await expect.element(page.getByRole('button', { name: 'Retry settings' })).not.toBeInTheDocument();
  await expect.element(name).toHaveValue('Pending edit');
  expect(wire.mock.calls.filter(([url]) => url === failed)).toHaveLength(2);
});

it('makes an unavailable setup visible without exposing the response body', async () => {
  vi.stubGlobal('fetch', vi.fn(async (path) => path === '/api/build'
    ? json({ revision: null, builtAt: null, runUrl: null }) : new Response('private detail', { status: 503 })));
  const root = mountSetup();
  await vi.waitFor(() => expect(root.querySelector('[role=alert]')).not.toBeNull());
  expect(root.textContent).not.toContain('private detail');
});

it('reports when public sign-in is not configured', async () => {
  vi.stubGlobal('fetch', vi.fn(async (path) => {
    if (path === '/api/setup/status') return json({ state: 'claimed', pairingAvailable: false, signInAvailable: false });
    if (path === '/api/me') return new Response(null, { status: 401 });
    return json({ revision: null, builtAt: null, runUrl: null });
  }));
  const root = mountSetup();
  await vi.waitFor(() => expect(root.textContent).toContain('Public GitHub sign-in is not configured'));
});

it('offers a useful recovery path after repository device approval fails', async () => {
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (path === '/api/setup/status') return json({ state: 'claimed', pairingAvailable: false, signInAvailable: true });
    if (path === '/api/authorization/flows') return json({ flow: {
      flowId: 'recovered', browserInstructions: { userCode: 'ABCD-EFGH' },
    } });
    if (path === '/api/authorization/flows/recovered') return json({ state: 'failed' });
    if (path === '/api/me') return new Response(null, { status: 401 });
    return json({ revision: null, builtAt: null, runUrl: null });
  }));
  const root = mountSetup();
  await click(root, 'Check approval');
  await vi.waitFor(() => expect(root.textContent).toContain('Check the GitHub App installation'));
  expect(root.textContent).not.toContain('ABCD-EFGH');
  expect(root.textContent).toContain('Cancel authorization');
});

it('resumes the paired browser flow after reloading without showing the pairing input again', async () => {
  vi.stubGlobal('fetch', vi.fn(async (path) => {
    if (path === '/api/setup/status') return json({ state: 'unclaimed', pairingAvailable: true, paired: true, signInAvailable: true });
    if (path === '/api/authorization/flows') return json({ flow: { flowId: 'recovered', browserInstructions: { userCode: 'ABCD-EFGH' } } });
    if (path === '/api/me') return new Response(null, { status: 401 });
    return json({ revision: null, builtAt: null, runUrl: null });
  }));
  const root = mountSetup();
  await vi.waitFor(() => expect(root.textContent).toContain('ABCD-EFGH'));
  expect(root.querySelector('input[type=password]')).toBeNull();
});

it('allows entering a fresh host code after cancelling an expired pairing', async () => {
  let paired = true;
  const active = { flowId: 'original', browserInstructions: { userCode: 'ABCD-EFGH' } };
  vi.stubGlobal('fetch', vi.fn(async (path, init?: RequestInit) => {
    if (path === '/api/setup/status') return json({ state: 'unclaimed', pairingAvailable: true, paired, signInAvailable: true });
    if (path === '/api/me') return new Response(null, { status: 401 });
    if (path === '/api/auth/csrf') return json({ csrfToken: 'fixture' });
    if (path === '/api/authorization/flows/original' && init?.method === 'DELETE') { paired = false; return noContent(); }
    if (path === '/api/setup/pair') { paired = true; return noContent(); }
    if (path === '/api/authorization/flows') {
      return init?.method === 'POST'
        ? json({ flowId: 'new', browserInstructions: { userCode: 'WXYZ-ABCD' } })
        : json({ flow: paired ? active : null });
    }
    return json({ revision: null, builtAt: null, runUrl: null });
  }));
  const root = mountSetup();
  await click(root, 'Cancel authorization');
  await page.getByLabelText('Host pairing code').fill('fresh-code', { timeout: 2_000 });
  await click(root, 'Pair this browser');
  await click(root, 'Sign in with GitHub');
  await vi.waitFor(() => expect(root.textContent).toContain('WXYZ-ABCD'));
});

it.each([
  ['Device name', '', 'Build host'],
  ['Max concurrent local sessions (1–8)', '9', '3'],
])('reveals and focuses an invalid Factory %s when saving from GitHub', async (label, invalid, valid) => {
  const wire = signedInOwner();
  mountSetup();
  await openTab('Managed Runtimes');
  await openTab('Factory');
  const input = page.getByLabelText(label);
  await input.fill(invalid);
  await openTab('GitHub');
  const save = page.getByRole('button', { name: 'Save team runs' });
  await save.click();
  await expect.element(page.getByRole('tab', { name: 'Factory', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect.element(input).toBeVisible();
  await expect.element(input).toHaveFocus();
  expect(wire.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  await input.fill(valid);
  await save.click();
  await expect.element(page.getByText('Settings saved.')).toBeVisible();
});

it('saves the team runs mode and visual evidence toggle without a repository list', async () => {
  const wire = signedInOwner();
  const root = mountSetup();
  await openTab('Managed Runtimes');
  const teamGroup = page.getByRole('group', { name: 'Team runs' });
  const offLane = teamGroup.getByRole('radio', { name: /^Off\b/ });
  const factoryLane = teamGroup.getByRole('radio', { name: /Factory-managed only/ });
  const visualEvidence = page.getByRole('checkbox', { name: 'Require before/after visual evidence for frontend runs' });
  await expect.element(offLane).toBeChecked();
  await expect.element(visualEvidence).not.toBeChecked();
  expect(root.querySelector('textarea')).toBeNull();
  expect(root.textContent).not.toContain('Repositories allowed for team runs');
  await factoryLane.click();
  await visualEvidence.click();
  await expect.element(visualEvidence).toBeChecked();
  await expect.element(page.getByRole('button', { name: 'Save team runs' })).toBeEnabled();
  const save = [...root.querySelectorAll('button')].find((button) => button.textContent === 'Save team runs');
  const saves = () => wire.mock.calls.filter(([, init]) => init?.method === 'PUT');
  // A second click while the first save is pending must not send the same version again.
  save?.click();
  save?.click();
  await vi.waitFor(() => expect(saves()).toHaveLength(1));
  await expect.element(page.getByRole('button', { name: 'Save team runs' })).toBeEnabled();
  expect(saves()).toHaveLength(1);
  expect(saves()[0]?.[1]?.headers).toMatchObject({ 'X-CSRF-Token': 'fixture' });
  expect(JSON.parse(String(saves()[0]?.[1]?.body))).toEqual({
    version: 3, repositoryEnabled: true, teamRuns: 'factory_managed', visualEvidenceEnabled: true,
    factoryManagedMaxConcurrent: 2,
  });
  await expect.element(factoryLane).toBeChecked();
  await expect.element(visualEvidence).toBeChecked();
  await vi.waitFor(() => expect(root.querySelector('.toast[role="status"]')?.textContent).toContain('Settings saved.'));
});

it('reviews only the changed phase defaults, resets, then saves a runtime without saving loadouts', async () => {
  const saved = { workMode: 'github_managed', plannerModel: 'gpt-5', implementerModel: 'gpt-5', reviewerModel: null, mergerModel: 'unavailable' };
  const wire = signedInOwner((init) => json(init?.method === 'PUT' ? JSON.parse(String(init.body)) : saved), {
    accounts: { items: [copilotAccount('work')], defaultAccountId: 'work' },
    catalog: () => json({ models: [catalogModel('gpt-5', 'GPT-5')], quota: [] }),
  });
  const root = mountSetup();
  await click(root, 'Check Copilot catalog for work');
  await page.getByRole('button', { name: 'Use for all phases' }).click();
  const changes = () => [...root.querySelectorAll('[data-default-change]')].map((row) => row.textContent);
  expect(changes()).toHaveLength(2);
  expect(changes().join(' ')).toMatch(/Reviewer.*No default.*GPT-5.*Merger.*unavailable.*GPT-5/);
  await page.getByRole('button', { name: 'Reset', exact: true }).click();
  expect(changes()).toEqual([]);
  await page.getByRole('combobox', { name: 'Work mode' }).selectOptions('factory_managed');
  expect(changes()).toHaveLength(1);
  expect(changes()[0]).toMatch(/GitHub-managed.*Factory-managed/);
  await page.getByRole('button', { name: 'Save defaults' }).click();
  await expect.poll(changes).toEqual([]);
  expect(wire.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([url]) => url)).toEqual(['/api/copilot/run-defaults']);
});

it('saves a previously unset runtime without resetting or sending the staged loadout', async () => {
  const wire = signedInOwner((init) => json(init?.method === 'PUT' ? JSON.parse(String(init.body)) : {
    workMode: null, plannerModel: null, implementerModel: null, reviewerModel: null, mergerModel: null,
  }));
  const other = wire.getMockImplementation()!;
  wire.mockImplementation(async (url, init) => url === '/api/settings/skills'
    ? json({ items: [{ id: 's', name: 'check-style', origin: 'owner', latestVersion: 1, hiddenCharacters: 0 }], nextCursor: null })
    : other(url, init));
  mountSetup();
  await openTab('Agentic Runs');
  const skill = page.getByRole('checkbox', { name: /check-style/ });
  await skill.click();
  const mode = page.getByRole('combobox', { name: 'Work mode' });
  await mode.selectOptions('factory_managed');
  await expect.element(page.getByText('Save loadout changes separately.')).toBeVisible();
  await expect.element(page.getByRole('list', { name: 'Changes to run defaults' })).toMatchTextContent(/No default.*Factory-managed/);
  await page.getByRole('button', { name: 'Reset', exact: true }).click();
  await expect.element(skill).toBeChecked();
  await mode.selectOptions('factory_managed');
  await page.getByRole('button', { name: 'Save defaults' }).click();
  await expect.element(page.getByRole('button', { name: 'Save defaults' })).not.toBeInTheDocument();
  await expect.element(skill).toBeChecked();
  expect(wire.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([url]) => url)).toEqual(['/api/copilot/run-defaults']);
});

it("lists enabled models in run defaults and saves each role independently", async () => {
  let defaults: object = {
    workMode: 'github_managed', plannerModel: 'gpt-5', implementerModel: 'retired-model', reviewerModel: null,
    mergerModel: 'retired-merger',
  };
  const catalog = Promise.withResolvers<Response>();
  const wire = signedInOwner((init) => {
    if (init?.method === 'PUT') defaults = JSON.parse(String(init.body)) as object;
    return json(defaults);
  }, {
    accounts: { items: [copilotAccount('personal'), copilotAccount('work')], defaultAccountId: 'work' },
    catalog: () => catalog.promise.then((response) => response.clone()),
  });
  let root = mountSetup();
  await expect.element(page.getByRole('heading', { level: 2, name: 'Account', exact: true })).toBeVisible();
  await openTab('Agentic Runs');
  const mode = page.getByRole('combobox', { name: 'Work mode' });
  const planner = page.getByLabelText('Planner model');
  const implementer = page.getByLabelText('Implementer model');
  const reviewer = page.getByLabelText('Reviewer model');
  const merger = page.getByLabelText('Merger model');
  // The models load in the background, so the rest of Settings stays usable meanwhile.
  await expect.element(planner).toHaveAccessibleDescription('Loading models...');
  await openTab('Merger');
  await expect.element(merger).toHaveAccessibleDescription('Loading models...');
  await openTab('Planner');
  await expect.element(page.getByRole('heading', { level: 2, name: 'Run defaults' })).toBeVisible();
  await expect.element(mode).toHaveValue('github_managed');
  await expect.element(planner).toHaveValue('gpt-5');
  catalog.resolve(json({
    models: [
      catalogModel('gpt-5', 'GPT-5'), catalogModel('o3', 'o3', 'disabled'), catalogModel('claude-sonnet-4.5', 'Claude Sonnet 4.5'),
      catalogModel('preview', 'Preview model', 'unconfigured'),
    ],
    quota: null,
  }));
  const listed = ['No default', 'GPT-5', 'Claude Sonnet 4.5'];
  await vi.waitFor(() => expect(optionNames(planner.element())).toEqual(listed));
  expect(optionNames(reviewer.element())).toEqual(listed);
  expect(optionNames(merger.element())).toEqual([...listed, 'retired-merger (not available)']);
  expect(optionNames(implementer.element())).toEqual([...listed, 'retired-model (not available)']);
  await expect.element(planner).toHaveValue('gpt-5');
  await expect.element(implementer).toHaveValue('retired-model');
  await expect.element(reviewer).toHaveValue('');
  await expect.element(merger).toHaveValue('retired-merger');
  expect(page.getByText('Loading models...').query()).toBeNull();
  expect(wire.mock.calls.filter(([path]) => String(path).endsWith('/catalog'))).toEqual([
    ['/api/copilot/accounts/work/catalog', expect.objectContaining({ method: 'POST', headers: { 'X-CSRF-Token': 'fixture' } })],
  ]);
  const saves = () => wire.mock.calls.filter(([path, init]) => path === '/api/copilot/run-defaults' && init?.method === 'PUT');
  const mayLeave = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  await planner.selectOptions('Claude Sonnet 4.5');
  const bar = page.getByRole('group', { name: 'Unsaved default model changes' });
  await expect.element(bar).toBeVisible();
  expect(getComputedStyle(bar.element()).position).toBe('sticky');
  expect(mayLeave()).toBe(false);
  await bar.getByRole('button', { name: 'Reset' }).click();
  await expect.element(planner).toHaveValue('gpt-5');
  await expect.element(bar).not.toBeInTheDocument();
  expect(mayLeave()).toBe(true);
  expect(saves()).toHaveLength(0);
  await mode.selectOptions('Factory-managed');
  await planner.selectOptions('Claude Sonnet 4.5');
  await openTab('Reviewer');
  await reviewer.selectOptions('GPT-5');
  await openTab('Merger');
  await merger.selectOptions('Claude Sonnet 4.5');
  await click(root, 'Save');
  await vi.waitFor(() => expect(saves()).toHaveLength(1));
  await expect.element(page.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
  await vi.waitFor(() => expect(root.querySelector('.toast[role="status"]')?.textContent).toContain('Settings saved.'));
  await cleanup?.();
  cleanup = undefined;
  root = mountSetup();
  await openTab('Agentic Runs');
  const reloadedMerger = page.getByLabelText('Merger model');
  await expect.element(reloadedMerger).toHaveValue('claude-sonnet-4.5');
  await page.getByRole('combobox', { name: 'Work mode' }).selectOptions('No default');
  for (const phase of ['Planner', 'Implementer', 'Reviewer', 'Merger']) {
    await openTab(phase);
    await page.getByLabelText(`${phase} model`).selectOptions('No default');
  }
  await click(root, 'Save');
  await vi.waitFor(() => expect(saves()).toHaveLength(2));
  expect(saves().map(([, init]) => init?.headers)).toEqual([
    { 'X-CSRF-Token': 'fixture', 'Content-Type': 'application/json' },
    { 'X-CSRF-Token': 'fixture', 'Content-Type': 'application/json' },
  ]);
  expect(saves().map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    {
      workMode: 'factory_managed', plannerModel: 'claude-sonnet-4.5', implementerModel: 'retired-model', reviewerModel: 'gpt-5',
      mergerModel: 'claude-sonnet-4.5',
    },
    { workMode: null, plannerModel: null, implementerModel: null, reviewerModel: null, mergerModel: null },
  ]);
  await expect.element(page.getByLabelText('Planner model')).toHaveValue('');
  await vi.waitFor(() => expect(optionNames(page.getByLabelText('Implementer model').element())).toEqual(listed));
});

it('reports a team-runs error response without showing save success', async () => {
  const recordLog = await enableTelemetryLogSpy();
  const wire = signedInOwner();
  const original = wire.getMockImplementation()!;
  wire.mockImplementation(async (url, init) => {
    if (url === '/api/settings/instance' && init?.method === 'PUT') return new Response(null, { status: 503 });
    return original(url, init);
  });
  const root = mountSetup();
  await openTab('Managed Runtimes');
  await expect.element(page.getByRole('button', { name: 'Save team runs' })).toBeEnabled();
  await click(root, 'Save team runs');
  await vi.waitFor(() => expect(root.querySelector('.toast[role="alert"]')?.textContent)
    .toContain('That action could not be completed. Check your session or try again.'));
  expect(root.querySelector('.toast[role="status"]')).toBeNull();
  expect(recordLog).toHaveBeenCalledWith(expect.objectContaining({
    level: 'error',
    event: 'UI_SETTINGS_SAVE_FAILED',
    attrs: { 'ui.component': 'Management' },
  }));
  await expect.element(page.getByRole('button', { name: 'Save team runs' })).toBeEnabled();
});

it('reports a rejected team-runs save without showing save success', async () => {
  const recordLog = await enableTelemetryLogSpy();
  const wire = signedInOwner();
  const original = wire.getMockImplementation()!;
  wire.mockImplementation(async (url, init) => {
    if (url === '/api/settings/instance' && init?.method === 'PUT') throw new Error('offline');
    return original(url, init);
  });
  const root = mountSetup();
  await openTab('Managed Runtimes');
  await expect.element(page.getByRole('button', { name: 'Save team runs' })).toBeEnabled();
  await click(root, 'Save team runs');
  await vi.waitFor(() => expect(root.querySelector('.toast[role="alert"]')?.textContent)
    .toContain('That action could not be completed. Check your session or try again.'));
  expect(root.querySelector('.toast[role="status"]')).toBeNull();
  expect(recordLog).toHaveBeenCalledWith(expect.objectContaining({
    level: 'error',
    event: 'UI_SETTINGS_SAVE_FAILED',
    attrs: { 'ui.component': 'Management' },
  }));
  await expect.element(page.getByRole('button', { name: 'Save team runs' })).toBeEnabled();
});

it('ignores a repeated run-default save while the PUT is pending and reports rejection', async () => {
  const pending = Promise.withResolvers<Response>();
  const recordLog = await enableTelemetryLogSpy();
  const wire = signedInOwner((init) => init?.method === 'PUT' ? pending.promise : json({
    workMode: null, plannerModel: null, implementerModel: null, reviewerModel: null,
  }), {
    accounts: { items: [], defaultAccountId: null },
    catalog: () => json({ models: [], quota: null }),
  });
  const root = mountSetup();
  await openTab('Agentic Runs');
  const button = page.getByRole('button', { name: 'Save', exact: true });
  await expect.element(button).toBeEnabled();
  (button.element() as HTMLButtonElement).click();
  (button.element() as HTMLButtonElement).click();
  await expect.element(button).toBeDisabled();
  await vi.waitFor(() => expect(wire.mock.calls.filter(([url, init]) =>
    url === '/api/copilot/run-defaults' && init?.method === 'PUT')).toHaveLength(1));
  pending.reject(new Error('offline'));
  await vi.waitFor(() => expect(root.querySelector('.toast[role="alert"]')?.textContent)
    .toContain('That action could not be completed. Check your session or try again.'));
  expect(root.querySelector('.toast[role="status"]')).toBeNull();
  expect(recordLog).toHaveBeenCalledWith(expect.objectContaining({
    level: 'error',
    event: 'UI_SETTINGS_SAVE_FAILED',
    attrs: { 'ui.component': 'Management' },
  }));
  await expect.element(button).toBeEnabled();
});

it('reports a run-default error response without showing save success', async () => {
  const recordLog = await enableTelemetryLogSpy();
  signedInOwner((init) => init?.method === 'PUT' ? new Response(null, { status: 503 }) : json({
    workMode: null, plannerModel: null, implementerModel: null, reviewerModel: null,
  }), {
    accounts: { items: [], defaultAccountId: null },
    catalog: () => json({ models: [], quota: null }),
  });
  const root = mountSetup();
  await openTab('Agentic Runs');
  const button = page.getByRole('button', { name: 'Save', exact: true });
  await expect.element(button).toBeEnabled();
  await click(root, 'Save');
  await vi.waitFor(() => expect(root.querySelector('.toast[role="alert"]')?.textContent)
    .toContain('That action could not be completed. Check your session or try again.'));
  expect(root.querySelector('.toast[role="status"]')).toBeNull();
  expect(recordLog).toHaveBeenCalledWith(expect.objectContaining({
    level: 'error',
    event: 'UI_SETTINGS_SAVE_FAILED',
    attrs: { 'ui.component': 'Management' },
  }));
  await expect.element(button).toBeEnabled();
});

it.each([
  ['fails', () => new Response(null, { status: 502 })],
  ['reports no models', () => json({ models: null, quota: null })],
])('keeps the saved run defaults when the catalog %s', async (_outcome, catalog) => {
  const saved = { workMode: null, plannerModel: 'gpt-5', implementerModel: null, reviewerModel: 'claude-sonnet-4.5' };
  const wire = signedInOwner((init) => json(init?.method === 'PUT' ? JSON.parse(String(init.body)) : saved), {
    accounts: { items: [copilotAccount('work')], defaultAccountId: 'work' }, catalog,
  });
  const root = mountSetup();
  await openTab('Agentic Runs');
  const planner = page.getByLabelText('Planner model');
  await expect.element(planner).toHaveAccessibleDescription("Models couldn't be loaded. Reload this page to try again.");
  await openTab('Merger');
  await expect.element(page.getByLabelText('Merger model')).toHaveAccessibleDescription("Models couldn't be loaded. Reload this page to try again.");
  expect(optionNames(planner.element())).toEqual(['No default', 'gpt-5']);
  await expect.element(planner).toHaveValue('gpt-5');
  await expect.element(page.getByLabelText('Reviewer model')).toHaveValue('claude-sonnet-4.5');
  expect(root.querySelector('[role=alert]')).toBeNull();
  await click(root, 'Save');
  const saves = () => wire.mock.calls.filter(([path, init]) => path === '/api/copilot/run-defaults' && init?.method === 'PUT');
  await vi.waitFor(() => expect(saves()).toHaveLength(1));
  expect(JSON.parse(String(saves()[0]?.[1]?.body))).toEqual({ ...saved, mergerModel: null });
});

it("lists the first usable account's models without a default, and reloads them when the default changes", async () => {
  const first = Promise.withResolvers<Response>();
  const replies: Record<string, (Response | Promise<Response>)[]> = {
    personal: [first.promise, json({ models: [catalogModel('personal-model', 'Personal model')], quota: null })],
    work: [json({ models: [catalogModel('work-model', 'Work model')], quota: null })],
  };
  const wire = signedInOwner(() => json({ workMode: null, plannerModel: null, implementerModel: null, reviewerModel: null }), {
    accounts: { items: [copilotAccount('former', 'needs_auth'), copilotAccount('personal'), copilotAccount('work')], defaultAccountId: null },
    catalog: (accountId) => replies[accountId]?.shift() ?? new Response(null, { status: 500 }),
  });
  const root = mountSetup();
  await openTab('Agentic Runs');
  const planner = page.getByLabelText('Planner model');
  await expect.element(planner).toHaveAccessibleDescription('Loading models...');
  await openTab('Connections');
  await click(root, 'Use work as default');
  await openTab('Agentic Runs');
  await vi.waitFor(() => expect(optionNames(planner.element())).toEqual(['No default', 'Work model']));
  // The first account's late reply doesn't replace the new default's models.
  const late = json({ models: [catalogModel('late-model', 'Late model')], quota: null });
  const parsed = Promise.withResolvers<void>();
  const body = late.json.bind(late);
  vi.spyOn(late, 'json').mockImplementation(async () => {
    const value: unknown = await body();
    parsed.resolve();
    return value;
  });
  first.resolve(late);
  await parsed.promise;
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(optionNames(planner.element())).toEqual(['No default', 'Work model']);
  await openTab('Connections');
  await click(root, 'Clear default');
  await openTab('Agentic Runs');
  await vi.waitFor(() => expect(optionNames(planner.element())).toEqual(['No default', 'Personal model']));
  expect(wire.mock.calls.filter(([path]) => String(path).endsWith('/catalog')).map(([path]) => path)).toEqual([
    '/api/copilot/accounts/personal/catalog', '/api/copilot/accounts/work/catalog', '/api/copilot/accounts/personal/catalog',
  ]);
});

it.each([
  ['no account is linked', [], null, 'Link GitHub Copilot to list models.'],
  ['the only account needs reauthorization', [copilotAccount('former', 'needs_auth')], null, 'Reconnect GitHub Copilot to list models.'],
  ['the default account needs reauthorization', [copilotAccount('former', 'needs_auth'), copilotAccount('personal')], 'former',
    'Reconnect GitHub Copilot to list models.'],
] as const)('explains why no models are listed when %s', async (_case, items, defaultAccountId, note) => {
  const wire = signedInOwner(() => json({ workMode: null, plannerModel: 'gpt-5', implementerModel: null, reviewerModel: null }), {
    accounts: { items: [...items], defaultAccountId }, catalog: () => json({ models: [], quota: null }),
  });
  mountSetup();
  await openTab('Agentic Runs');
  const planner = page.getByLabelText('Planner model');
  await expect.element(planner).toHaveAccessibleDescription(note);
  expect(optionNames(planner.element())).toEqual(['No default', 'gpt-5']);
  await expect.element(planner).toHaveValue('gpt-5');
  expect(wire.mock.calls.some(([path]) => String(path).endsWith('/catalog'))).toBe(false);
});

it('hides run defaults when runs are unavailable', async () => {
  const wire = signedInOwner(() => Response.json({ code: 'CAPABILITY_UNAVAILABLE' }, { status: 409 }));
  const root = mountSetup();
  // Settings finish loading, run defaults included, before Link GitHub Copilot is enabled.
  await expect.element(page.getByRole('button', { name: 'Link GitHub Copilot' })).toBeEnabled();
  expect(wire.mock.calls.filter(([path]) => path === '/api/copilot/run-defaults')).toHaveLength(1);
  await openTab('Agentic Runs');
  await expect.element(page.getByRole('heading', { name: 'Run defaults' })).not.toBeInTheDocument();
  await expect.element(page.getByRole('combobox', { name: 'Work mode' })).not.toBeInTheDocument();
  expect(root.querySelector('[role=alert]')).toBeNull();
});

it('explains when run defaults cannot be read', async () => {
  signedInOwner(() => new Response(null, { status: 503 }));
  const root = mountSetup();
  await openTab('Agentic Runs');
  await expect.element(page.getByRole('alert')).toHaveTextContent('Run defaults could not be read. Reload this page to try again.');
  await openTab('Managed Runtimes');
  await expect.element(page.getByRole('button', { name: 'Save team runs' })).toBeEnabled();
  expect(root.textContent).not.toContain('That action could not be completed');
  await expect.element(page.getByRole('combobox', { name: 'Work mode' })).not.toBeInTheDocument();
});

it('keeps signed-out shortcuts in the footer and out of Settings', async () => {
  await page.viewport(1080, 720);
  vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => {
    const path = String(url);
    if (path === '/api/setup/status') return json({ state: 'claimed', signInAvailable: true });
    if (path === '/api/me') return new Response(null, { status: 401 });
    return json({ revision: null, builtAt: null, runUrl: null });
  }));
  mountSetup();
  await expect.element(page.getByRole('group', { name: 'Keyboard shortcuts' })).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Keyboard shortcuts' }).click();
  await expect.element(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible();
  await expect.element(page.getByRole('radio', { name: /On: press \/, R, G and \?/ })).toBeChecked();
});

it('signs out, reconnects a Copilot account needing auth, and renders unmeasured token pricing', async () => {
  let signedOut = false;
  const wire = signedInOwner(undefined, {
    accounts: { items: [copilotAccount('work', 'connected'), copilotAccount('old', 'needs_auth')], defaultAccountId: 'work' },
    catalog: () => json({
      models: [
        {
          id: 'gpt-5', name: 'GPT-5', policy: 'enabled', reasoning: ['low'], defaultReasoning: null,
          tokenPricing: { inputPrice: null, outputPrice: null, unit: 'nano_aiu', batchSize: 1000 },
        },
        {
          id: 'claude-sonnet-4', name: 'Claude Sonnet 4', policy: 'enabled', reasoning: [], defaultReasoning: null,
        },
      ],
      quota: null,
    }),
  });
  const base = wire.getMockImplementation()!;
  wire.mockImplementation(async (url, init) => {
    const path = String(url);
    if (path === '/api/settings/instance' && !init?.method) {
      return json({
        version: 3, repositoryEnabled: true, githubClientId: 'app', teamRuns: 'off', copilotEnabled: true,
        visualEvidenceEnabled: false, instanceId: '11111111-1111-4111-8111-111111111111', deviceLabel: 'Test-Workstation',
      });
    }
    if (path === '/api/copilot/run-defaults') return Response.json({ code: 'CAPABILITY_UNAVAILABLE' }, { status: 409 });
    if (path === '/api/me' && signedOut) return new Response(null, { status: 401 });
    if (path === '/api/auth/logout' && init?.method === 'POST') { signedOut = true; return noContent(); }
    if (path === '/api/authorization/flows' && init?.method === 'POST') {
      return json({ flowId: 'reauth-1', browserInstructions: { userCode: 'REAU-1234' } });
    }
    return base(url, init);
  });
  const root = mountSetup();
  await click(root, 'Check Copilot catalog for work');
  await expect.element(page.getByText('Input not reported, output not reported nano-AI units per 1000 tokens')).toBeVisible();
  await expect.element(page.getByText('Claude Sonnet 4')).toBeVisible();

  await click(root, 'Reconnect Copilot for old');
  await expect.element(page.getByText('REAU-1234')).toBeVisible();
  expect(wire.mock.calls.some(([url, init]) =>
    url === '/api/authorization/flows' && init?.method === 'POST'
    && String(init.body).includes('"intent":"reconnect_copilot"'))).toBe(true);
  await click(root, 'Cancel authorization');

  const settingsSection = root.querySelector('section.settings') as HTMLElement;
  await click(settingsSection, 'Sign out');
  await expect.element(page.getByRole('button', { name: 'Sign in with GitHub' })).toBeVisible();
});

it('reports non-401 identity errors and ignores aborts after unmount', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => {
    const path = String(url);
    if (path === '/api/setup/status') return json({ state: 'claimed', signInAvailable: false });
    if (path === '/api/me') return new Response(null, { status: 500 });
    return json({ revision: null, builtAt: null, runUrl: null });
  }));
  mountSetup();
  const settings = page.getByRole('region', { name: 'Settings workspace' });
  await expect.element(settings.getByRole('alert')).toMatchTextContent(/Could not load owner account/);
  await expect.element(settings.getByRole('button', { name: 'Retry settings' })).toBeEnabled();
  await cleanup?.();
  cleanup = undefined;

  const pendingSetup = Promise.withResolvers<Response>();
  const setupCalled = Promise.withResolvers<void>();
  vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL) => {
    if (String(url) === '/api/setup/status') {
      setupCalled.resolve();
      return pendingSetup.promise;
    }
    return Promise.resolve(json({ revision: null, builtAt: null, runUrl: null }));
  }));
  mountSetup();
  await setupCalled.promise;
  const unmountSetup = cleanup as (() => Promise<void>) | undefined;
  await unmountSetup?.();
  cleanup = undefined;
  pendingSetup.reject(new Error('aborted'));
  await pendingSetup.promise.catch(() => {});
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
});

it('displays artifact branch status and contextual initialize/recheck/acknowledge-drift actions for GitHub connections', async () => {
  type ConnectionItem = ConnectionsDto['items'][number];
  const makeConnection = (
    id: string,
    name: string,
    artifactBranch: NonNullable<ConnectionItem['artifactBranch']> | null,
    provider: ConnectionItem['provider'] = 'github',
  ): ConnectionItem => ({
    id,
    repoId: `repo-${id}`,
    name,
    provider,
    host: provider === 'github' ? 'github.com' : 'dev.azure.com',
    repositoryUrl: provider === 'github' ? `https://github.com/arolariu/${name}` : `https://dev.azure.com/org/proj/_git/${name}`,
    accountLabel: 'arolariu',
    state: 'connected',
    access: 'checked',
    artifactBranch,
  });

  const baseBranch = (connectionId: string, overrides: Partial<Extract<NonNullable<ConnectionItem['artifactBranch']>, { branchName: string }>>) => ({
    connectionId,
    branchName: 'software-factory-artifacts-arolariu',
    ownerAlias: 'arolariu',
    state: 'ready' as const,
    reasonCode: null,
    rootCommitSha: 'a'.repeat(40),
    lastFactoryCommitSha: 'b'.repeat(40),
    observedHeadSha: 'b'.repeat(40),
    lastVerifiedAt: '2026-12-09T10:00:00.000Z',
    ...overrides,
  });

  let currentConnections: ConnectionItem[] = [
    makeConnection('c-ready', 'ready-repo', baseBranch('c-ready', { state: 'ready', reasonCode: null })),
    makeConnection('c-empty', 'empty-repo', baseBranch('c-empty', { state: 'unavailable', reasonCode: 'EMPTY_REPOSITORY', rootCommitSha: null, lastFactoryCommitSha: null, observedHeadSha: null })),
    makeConnection('c-perm', 'perm-repo', baseBranch('c-perm', { state: 'unavailable', reasonCode: 'MISSING_WRITE_PERMISSION', rootCommitSha: null, lastFactoryCommitSha: null, observedHeadSha: null })),
    makeConnection('c-ext', 'ext-drift-repo', baseBranch('c-ext', { state: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', observedHeadSha: 'c'.repeat(40) })),
    makeConnection('c-foreign', 'foreign-drift-repo', baseBranch('c-foreign', { state: 'drifted', reasonCode: 'FOREIGN_BRANCH_CONTENT', rootCommitSha: null, lastFactoryCommitSha: null, observedHeadSha: 'd'.repeat(40) })),
    makeConnection('c-deleted', 'deleted-drift-repo', baseBranch('c-deleted', { state: 'drifted', reasonCode: 'BRANCH_DELETED', observedHeadSha: null })),
    makeConnection('c-alias', 'alias-recovery-repo', {
      connectionId: 'c-alias', branchName: null, ownerAlias: null, state: 'needs_recovery',
      reasonCode: 'OWNER_ALIAS_UNAVAILABLE', rootCommitSha: null, lastFactoryCommitSha: null, observedHeadSha: null, lastVerifiedAt: null,
    }),
    makeConnection('c-null', 'null-repo', null),
    makeConnection('c-pending', 'pending-repo', baseBranch('c-pending', { state: 'pending', reasonCode: null, rootCommitSha: null, lastFactoryCommitSha: null, observedHeadSha: null })),
    makeConnection('c-prov', 'prov-repo', baseBranch('c-prov', { state: 'provisioning', reasonCode: null, rootCommitSha: null, lastFactoryCommitSha: null, observedHeadSha: null })),
    makeConnection('c-ado', 'ado-repo', null, 'azure_devops'),
  ];

  const actions: string[] = [];
  const wire = signedInOwner();
  const base = wire.getMockImplementation()!;
  wire.mockImplementation(async (url, init) => {
    const path = String(url);
    if (path === '/api/connections') return json({ items: currentConnections });
    if (path === '/api/connections/c-empty/artifacts/branch/initialize' && init?.method === 'POST') {
      expect(init.headers).toMatchObject({ 'X-CSRF-Token': 'fixture' });
      actions.push('initialize:c-empty');
      currentConnections = currentConnections.map((c) => c.id === 'c-empty'
        ? makeConnection('c-empty', 'empty-repo', baseBranch('c-empty', { state: 'ready', reasonCode: null }))
        : c);
      return json(currentConnections.find((c) => c.id === 'c-empty')!.artifactBranch);
    }
    if (path === '/api/connections/c-ext/artifacts/branch/acknowledge-drift' && init?.method === 'POST') {
      expect(init.headers).toMatchObject({ 'X-CSRF-Token': 'fixture' });
      actions.push('acknowledge-drift:c-ext');
      currentConnections = currentConnections.map((c) => c.id === 'c-ext'
        ? makeConnection('c-ext', 'ext-drift-repo', baseBranch('c-ext', { state: 'ready', reasonCode: null }))
        : c);
      return json(currentConnections.find((c) => c.id === 'c-ext')!.artifactBranch);
    }
    if (path === '/api/connections/c-foreign/artifacts/branch/recheck' && init?.method === 'POST') {
      expect(init.headers).toMatchObject({ 'X-CSRF-Token': 'fixture' });
      actions.push('recheck:c-foreign');
      currentConnections = currentConnections.map((c) => c.id === 'c-foreign'
        ? makeConnection('c-foreign', 'foreign-drift-repo', baseBranch('c-foreign', { state: 'ready', reasonCode: null }))
        : c);
      return json(currentConnections.find((c) => c.id === 'c-foreign')!.artifactBranch);
    }
    return base(url, init);
  });

  const root = mountSetup();
  const rowFor = (name: string) => [...root.querySelectorAll('li')].find((li) => li.querySelector('strong')?.textContent === name)!;
  const buttonLabels = (li: Element) => [...li.querySelectorAll('button')].map((b) => b.textContent?.trim());

  await vi.waitFor(() => expect(rowFor('ready-repo')).toBeDefined());

  // Ready connection shows branch name, Ready chip, and Recheck only
  const readyRow = rowFor('ready-repo');
  expect(readyRow.textContent).toContain('software-factory-artifacts-arolariu');
  expect(readyRow.textContent).toContain('Ready');
  expect(buttonLabels(readyRow)).toContain('Recheck');
  expect(buttonLabels(readyRow)).not.toContain('Initialize');
  expect(buttonLabels(readyRow)).not.toContain('Acknowledge drift');

  // Unavailable connections (EMPTY_REPOSITORY and MISSING_WRITE_PERMISSION) show Unavailable, reason, and Initialize
  const emptyRow = rowFor('empty-repo');
  expect(emptyRow.textContent).toContain('Unavailable');
  expect(emptyRow.textContent).toMatch(/empty/i);
  expect(buttonLabels(emptyRow)).toContain('Initialize');
  expect(buttonLabels(emptyRow)).not.toContain('Recheck');
  expect(buttonLabels(emptyRow)).not.toContain('Acknowledge drift');

  const permRow = rowFor('perm-repo');
  expect(permRow.textContent).toContain('Unavailable');
  expect(permRow.textContent).toMatch(/write permission/i);
  expect(buttonLabels(permRow)).toContain('Initialize');

  // EXTERNAL_COMMITS_DETECTED shows Drifted, Acknowledge drift, and Recheck (no Initialize)
  const extRow = rowFor('ext-drift-repo');
  expect(extRow.textContent).toContain('Drifted');
  expect(buttonLabels(extRow)).toContain('Acknowledge drift');
  expect(buttonLabels(extRow)).toContain('Recheck');
  expect(buttonLabels(extRow)).not.toContain('Initialize');

  // FOREIGN_BRANCH_CONTENT shows Drifted, guidance about inspecting/renaming/removing on GitHub, and Recheck ONLY (NO Acknowledge drift!)
  const foreignRow = rowFor('foreign-drift-repo');
  expect(foreignRow.textContent).toContain('Drifted');
  expect(foreignRow.textContent).toMatch(/inspect|rename|remove/i);
  expect(buttonLabels(foreignRow)).toContain('Recheck');
  expect(buttonLabels(foreignRow)).not.toContain('Acknowledge drift');
  expect(buttonLabels(foreignRow)).not.toContain('Initialize');

  // BRANCH_DELETED shows Drifted, Initialize, and Recheck (NO Acknowledge drift!)
  const deletedRow = rowFor('deleted-drift-repo');
  expect(deletedRow.textContent).toContain('Drifted');
  expect(buttonLabels(deletedRow)).toContain('Initialize');
  expect(buttonLabels(deletedRow)).toContain('Recheck');
  expect(buttonLabels(deletedRow)).not.toContain('Acknowledge drift');

  // OWNER_ALIAS_UNAVAILABLE shows Needs recovery and Recheck only (no branch code element)
  const aliasRow = rowFor('alias-recovery-repo');
  expect(aliasRow.textContent).toContain('Needs recovery');
  expect(aliasRow.querySelector('code')).toBeNull();
  expect(buttonLabels(aliasRow)).toContain('Recheck');
  expect(buttonLabels(aliasRow)).not.toContain('Initialize');
  expect(buttonLabels(aliasRow)).not.toContain('Acknowledge drift');

  // Null, pending, and provisioning states
  const nullRow = rowFor('null-repo');
  expect(buttonLabels(nullRow)).toContain('Initialize');
  expect(buttonLabels(nullRow)).not.toContain('Recheck');

  const pendingRow = rowFor('pending-repo');
  expect(pendingRow.textContent).toContain('Pending');
  expect(buttonLabels(pendingRow)).toContain('Initialize');

  const provRow = rowFor('prov-repo');
  expect(provRow.textContent).toContain('Provisioning');
  expect(buttonLabels(provRow)).not.toContain('Initialize');
  expect(buttonLabels(provRow)).toContain('Recheck');
  expect(buttonLabels(provRow)).not.toContain('Acknowledge drift');

  // Accessible labels identify the target repository while keeping visible button text
  expect(page.getByRole('button', { name: 'Initialize artifact branch for empty-repo' }).element().textContent?.trim()).toBe('Initialize');
  expect(page.getByRole('button', { name: 'Acknowledge drift for ext-drift-repo' }).element().textContent?.trim()).toBe('Acknowledge drift');
  expect(page.getByRole('button', { name: 'Recheck artifact branch for prov-repo' }).element().textContent?.trim()).toBe('Recheck');

  // Non-GitHub (azure_devops) does not render GitHub artifact branch controls
  const adoRow = rowFor('ado-repo');
  expect(adoRow.textContent).not.toContain('Artifact branch');
  expect(buttonLabels(adoRow)).not.toContain('Initialize');

  // Clicking Initialize calls POST .../initialize and refreshes connections
  await click(emptyRow, 'Initialize');
  await vi.waitFor(() => {
    expect(actions).toContain('initialize:c-empty');
    expect(rowFor('empty-repo').textContent).toContain('Ready');
  });

  // Clicking Acknowledge drift calls POST .../acknowledge-drift and refreshes connections
  await click(rowFor('ext-drift-repo'), 'Acknowledge drift');
  await vi.waitFor(() => {
    expect(actions).toContain('acknowledge-drift:c-ext');
    expect(rowFor('ext-drift-repo').textContent).toContain('Ready');
  });

  // Clicking Recheck calls POST .../recheck and refreshes connections
  await click(rowFor('foreign-drift-repo'), 'Recheck');
  await vi.waitFor(() => {
    expect(actions).toContain('recheck:c-foreign');
    expect(rowFor('foreign-drift-repo').textContent).toContain('Ready');
  });
});

it('reloads artifact branch state even when an action fails and auto-refreshes transient provisioning rows', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  type ConnectionItem = ConnectionsDto['items'][number];
  const makeConn = (
    id: string,
    name: string,
    state: 'provisioning' | 'ready' | 'drifted',
    reasonCode: 'EXTERNAL_COMMITS_DETECTED' | 'FOREIGN_BRANCH_CONTENT' | null = null,
  ): ConnectionItem => ({
    id, repoId: `repo-${id}`, name, provider: 'github', host: 'github.com',
    repositoryUrl: `https://github.com/arolariu/${name}`, accountLabel: 'arolariu',
    state: 'connected', access: 'checked',
    artifactBranch: {
      connectionId: id, branchName: 'software-factory-artifacts-arolariu', ownerAlias: 'arolariu',
      state, reasonCode,
      rootCommitSha: state === 'ready' ? 'a'.repeat(40) : null,
      lastFactoryCommitSha: state === 'ready' || reasonCode === 'EXTERNAL_COMMITS_DETECTED' ? 'a'.repeat(40) : null,
      observedHeadSha: state === 'provisioning' ? null : 'b'.repeat(40),
      lastVerifiedAt: state === 'provisioning' ? null : '2026-12-09T10:00:00.000Z',
    },
  });

  let postActionReads = 0;
  let driftedReason: 'EXTERNAL_COMMITS_DETECTED' | 'FOREIGN_BRANCH_CONTENT' = 'EXTERNAL_COMMITS_DETECTED';
  let provSettled = false;
  const wire = signedInOwner();
  const base = wire.getMockImplementation()!;
  wire.mockImplementation(async (url, init) => {
    const path = String(url);
    if (path === '/api/connections') {
      if (driftedReason === 'FOREIGN_BRANCH_CONTENT') {
        postActionReads += 1;
        // Read 1 is the action's finally reload; Read 2 is background poll #1 (simulated 503); Read 3 settles prov-repo.
        if (postActionReads === 2) return new Response(null, { status: 503 });
        if (postActionReads >= 3) provSettled = true;
      }
      return json({
        items: [
          makeConn('c-drift', 'drift-repo', 'drifted', driftedReason),
          makeConn('c-prov', 'prov-repo', provSettled ? 'ready' : 'provisioning', null),
        ],
      });
    }
    if (path === '/api/connections/c-drift/artifacts/branch/acknowledge-drift' && init?.method === 'POST') {
      // Server persisted FOREIGN_BRANCH_CONTENT and then rejected with 409.
      driftedReason = 'FOREIGN_BRANCH_CONTENT';
      return Response.json({ code: 'ARTIFACT_BRANCH_DRIFTED' }, { status: 409 });
    }
    return base(url, init);
  });

  const root = mountSetup();
  const rowFor = (name: string) => [...root.querySelectorAll('li')].find((li) => li.querySelector('strong')?.textContent === name)!;
  await vi.waitFor(() => expect(rowFor('drift-repo')).toBeDefined());

  // Failed Acknowledge drift still refreshes connections in finally and hides Acknowledge drift for FOREIGN_BRANCH_CONTENT.
  await page.getByRole('button', { name: 'Acknowledge drift for drift-repo' }).click();
  await vi.waitFor(() => {
    expect(rowFor('drift-repo').textContent).toMatch(/inspect|rename|remove/i);
    expect(page.getByRole('button', { name: 'Acknowledge drift for drift-repo' }).query()).toBeNull();
  });

  // Transient provisioning row retries past a failed GET (503) and settles to Ready.
  await vi.advanceTimersByTimeAsync(1_500);
  expect(postActionReads).toBe(2);
  expect(rowFor('prov-repo').textContent).toContain('Provisioning');
  await vi.advanceTimersByTimeAsync(1_500);
  await vi.waitFor(() => expect(rowFor('prov-repo').textContent).toContain('Ready'));
});

it('polls post-connect null artifact branch rows until settled and skips polling idle pending rows', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  type ConnectionItem = ConnectionsDto['items'][number];
  const makeConn = (id: string, name: string, branch: NonNullable<ConnectionItem['artifactBranch']> | null): ConnectionItem => ({
    id, repoId: `repo-${id}`, name, provider: 'github', host: 'github.com',
    repositoryUrl: `https://github.com/arolariu/${name}`, accountLabel: 'arolariu',
    state: 'connected', access: 'checked', artifactBranch: branch,
  });

  let stage = 0;
  let reads = 0;
  const wire = signedInOwner();
  const base = wire.getMockImplementation()!;
  wire.mockImplementation(async (url, init) => {
    const path = String(url);
    if (path === '/api/connections') {
      reads += 1;
      if (stage === 0) {
        return json({
          items: [makeConn('c-idle', 'idle-pending', {
            connectionId: 'c-idle', branchName: 'software-factory-artifacts-arolariu', ownerAlias: 'arolariu',
            state: 'pending', reasonCode: null, rootCommitSha: null, lastFactoryCommitSha: null,
            observedHeadSha: null, lastVerifiedAt: null,
          })],
        });
      }
      // First post-connect read returns null artifactBranch; second settles to ready.
      const ready = stage >= 2;
      stage += 1;
      return json({
        items: [makeConn('c-new', 'new-repo', ready ? {
          connectionId: 'c-new', branchName: 'software-factory-artifacts-arolariu', ownerAlias: 'arolariu',
          state: 'ready', reasonCode: null, rootCommitSha: 'a'.repeat(40), lastFactoryCommitSha: 'a'.repeat(40),
          observedHeadSha: 'a'.repeat(40), lastVerifiedAt: '2026-12-09T10:00:00.000Z',
        } : null)],
      });
    }
    if (path === '/api/authorization/flows' && init?.method === 'POST') {
      return json({ flowId: 'flow-connect', browserInstructions: { userCode: 'ABCD-1234' } });
    }
    if (path === '/api/authorization/flows/flow-connect') return json({ state: 'ready' });
    if (path === '/api/authorization/flows/flow-connect/complete' && init?.method === 'POST') {
      stage = 1;
      return noContent();
    }
    return base(url, init);
  });

  const root = mountSetup();
  const rowFor = (name: string) => [...root.querySelectorAll('li')].find((li) => li.querySelector('strong')?.textContent === name)!;
  await vi.waitFor(() => expect(rowFor('idle-pending')).toBeDefined());
  // Idle pending row waits for Initialize without firing background polls.
  const readsAfterInitialLoad = reads;
  await vi.advanceTimersByTimeAsync(1_700);
  expect(reads).toBe(readsAfterInitialLoad);

  // Completing device-flow connect triggers bounded polling even when initial artifactBranch is null.
  await page.getByLabelText('GitHub repository URL').fill('https://github.com/arolariu/new-repo');
  await page.getByRole('button', { name: 'Connect repository' }).click();
  await expect.element(page.getByText('ABCD-1234')).toBeVisible();
  await page.getByRole('button', { name: 'Check approval' }).click();
  await vi.waitFor(() => expect(rowFor('new-repo')).toBeDefined());
  await vi.advanceTimersByTimeAsync(1_500);
  await vi.waitFor(() => expect(rowFor('new-repo').textContent).toContain('Ready'));
  const settledReads = reads;
  await vi.advanceTimersByTimeAsync(1_500);
  expect(reads).toBe(settledReads);
});

it('displays and saves the editable Device name and shows pending metadata count on GitHub connections', async () => {
  const wire = signedInOwner();
  const base = wire.getMockImplementation()!;
  wire.mockImplementation(async (url, init) => {
    const path = String(url);
    if (path === '/api/connections') {
      return json({
        items: [{
          id: 'c-sync',
          repoId: 'r-sync',
          name: 'arolariu/widgets',
          provider: 'github',
          host: 'github.com',
          repositoryUrl: 'https://github.com/arolariu/widgets',
          accountLabel: 'arolariu',
          state: 'connected',
          access: 'checked',
          artifactBranch: {
            connectionId: 'c-sync',
            branchName: 'software-factory-artifacts-arolariu',
            ownerAlias: 'arolariu',
            state: 'ready',
            reasonCode: null,
            rootCommitSha: 'a'.repeat(40),
            lastFactoryCommitSha: 'a'.repeat(40),
            observedHeadSha: 'a'.repeat(40),
            lastVerifiedAt: '2026-12-10T10:00:00.000Z',
            pendingMetadataCount: 3,
          },
        }],
      });
    }
    return base(url, init);
  });

  const root = mountSetup();
  await expect.element(page.getByText('3 metadata updates pending')).toBeVisible();
  await openTab('Managed Runtimes');
  await openTab('Factory');
  const deviceInput = page.getByLabelText('Device name');
  await expect.element(deviceInput).toHaveValue('Test-Workstation');

  await deviceInput.fill('Work-Laptop');
  const maxConcInput = page.getByLabelText('Max concurrent local sessions (1–8)');
  await maxConcInput.fill('4');
  await click(root, 'Save team runs');

  await vi.waitFor(() => {
    const puts = wire.mock.calls.filter(([url, init]) => String(url) === '/api/settings/instance' && init?.method === 'PUT');
    expect(puts).toHaveLength(1);
    expect(JSON.parse(String(puts[0]?.[1]?.body))).toMatchObject({
      version: 3,
      deviceLabel: 'Work-Laptop',
      factoryManagedMaxConcurrent: 4,
    });
  });
  await expect.element(deviceInput).toHaveValue('Work-Laptop');
});

it('preserves independent phase and runtime drafts while switching by keyboard and deep links', async () => {
  await page.viewport(1080, 720);
  const wire = signedInOwner(() => json({
    workMode: 'github_managed', plannerModel: 'gpt-5', implementerModel: null, reviewerModel: null, mergerModel: null,
  }), {
    accounts: { items: [copilotAccount('work')], defaultAccountId: 'work' },
    catalog: () => json({
      models: [catalogModel('gpt-5', 'GPT-5'), catalogModel('claude-sonnet-5', 'Claude Sonnet 5')],
      quota: [{ kind: 'premium_interactions', unit: 'requests', used: 25, limit: 100, unlimited: false, resetsAt: null }],
    }),
  });
  const base = wire.getMockImplementation()!;
  wire.mockImplementation(async (url, init) => {
    if (String(url) === '/api/me') return ownerResponse('A-Test Operator');
    if (String(url) === '/api/runners') {
      return json({
        gateway: { state: 'ready', reason: null, endpointId: 'node-1', directAddresses: [], relayUrl: null },
        settings: { version: 1, relayMode: 'n0', relayUrl: null, accountSessionLimit: 4 },
        runners: [{
          id: '11111111-1111-4111-8111-111111111111',
          name: 'devbox-runner',
          publicKey: 'pk',
          platform: 'linux',
          arch: 'x64',
          version: '0.4.0',
          state: 'paired',
          isDefault: true,
          online: true,
          linkPath: 'direct',
          capacity: 4,
          runningSessions: 1,
          parkedSessions: 0,
          copilotGrantState: 'active',
          activeCopilotFlow: null,
          lastHeartbeatAt: Date.now(),
          createdAt: Date.now(),
        }, {
          id: '22222222-2222-4222-8222-222222222222',
          name: 'standby-runner',
          publicKey: 'pk2',
          platform: 'windows',
          arch: 'x64',
          version: '0.4.0',
          state: 'needs_copilot',
          isDefault: false,
          online: false,
          linkPath: null,
          capacity: 2,
          runningSessions: 0,
          parkedSessions: 0,
          copilotGrantState: 'needs_reauth',
          activeCopilotFlow: null,
          lastHeartbeatAt: null,
          createdAt: Date.now(),
        }, {
          id: '33333333-3333-4333-8333-333333333333',
          name: 'offline-runner',
          publicKey: 'pk3',
          platform: 'macos',
          arch: 'arm64',
          version: '0.4.0',
          state: 'paired',
          isDefault: false,
          online: false,
          linkPath: null,
          capacity: 2,
          runningSessions: 0,
          parkedSessions: 0,
          copilotGrantState: 'active',
          activeCopilotFlow: null,
          lastHeartbeatAt: null,
          createdAt: Date.now(),
        }],
      });
    }
    return base(url, init);
  });

  const root = mountSetup();
  const connTab = page.getByRole('tab', { name: /Connections/ });
  await expect.element(connTab).toHaveAttribute('aria-selected', 'true');
  expect(root.querySelector('.avatar')?.textContent).toBe('AO');

  // Quick-assign a catalog model directly to the entire crew and jump to Agentic Runs with unsaved notice.
  await click(root, 'Check Copilot catalog for work');
  await expect.element(page.getByText('25%')).toBeVisible();
  await page.getByRole('button', { name: 'Use for all phases' }).nth(1).click();
  await expect.element(page.getByRole('tab', { name: 'Agentic Runs' })).toHaveAttribute('aria-selected', 'true');
  await expect.element(page.getByText('Staged Claude Sonnet 5 for all roles — click Save to apply.')).toBeVisible();
  await expect.element(page.getByText('Unsaved changes')).toBeVisible();
  await expect.element(page.getByLabelText('Planner model')).toHaveValue('claude-sonnet-5');
  await expect.element(page.getByLabelText('Merger model')).toHaveValue('claude-sonnet-5');

  const phases = page.getByRole('tablist', { name: 'Run phases' });
  expect(phases.element().getBoundingClientRect().right).toBeLessThan(page.getByLabelText('Planner model').element().getBoundingClientRect().left);
  await openTab('Implementer');
  await userEvent.keyboard('{ArrowDown}');
  await expect.element(page.getByRole('tab', { name: 'Reviewer' })).toHaveAttribute('aria-selected', 'true');
  await page.getByLabelText('Reviewer model').selectOptions('GPT-5');
  await openTab('Merger');
  await expect.element(page.getByRole('region', { name: 'Default loadouts' })).not.toBeInTheDocument();
  await expect.element(page.getByLabelText('Merger model')).toHaveValue('claude-sonnet-5');
  expect(root.textContent).not.toContain('Match all to Planner');

  // Keyboard navigation across the flush folder tabs (ArrowRight, ArrowLeft, End, Home, non-nav key).
  const crewTab = page.getByRole('tab', { name: /Agentic Runs/ });
  (crewTab.element() as HTMLButtonElement).focus();
  crewTab.element().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  crewTab.element().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  await expect.element(page.getByRole('tab', { name: /Managed Runtimes/ })).toHaveAttribute('aria-selected', 'true');

  // Clicking a visual runtime lane updates the Team runs radio group, and paired runner status is visible.
  const factoryLane = page.getByRole('group', { name: 'Team runs' }).getByRole('radio', { name: /Factory-managed only/ });
  await factoryLane.click();
  await expect.element(factoryLane).toBeChecked();
  await openTab('Factory');
  const local = page.getByLabelText('Max concurrent local sessions (1–8)');
  await local.fill('6');
  await openTab('BYOC');
  const account = page.getByLabelText('Account session limit');
  await account.fill('9');
  await expect.element(page.getByText('devbox-runner')).toBeVisible();
  expect(page.getByText('devbox-runner').element().closest('li')!.textContent).toContain('Engine not reported');
  await expect.element(page.getByText('1/4 sessions')).toBeVisible();
  await expect.element(page.getByText('Needs Copilot')).toBeVisible();
  await expect.element(page.getByText('Offline')).toBeVisible();

  const computeTab = page.getByRole('tab', { name: /Managed Runtimes/ });
  computeTab.element().dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
  await expect.element(computeTab).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{ArrowLeft}');
  await openTab('Reviewer');
  await expect.element(page.getByLabelText('Reviewer model')).toHaveValue('gpt-5');
  await openTab('Managed Runtimes');
  await expect.element(account).toHaveValue(9);
  await openTab('Factory');
  await expect.element(local).toHaveValue(6);
  expect(page.getByRole('tablist', { name: 'Settings sections' }).getByRole('tab').elements()).toHaveLength(3);
  computeTab.element().dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
  await expect.element(connTab).toHaveAttribute('aria-selected', 'true');

  // Hash navigation switches tabs directly.
  const prevUrl = location.href;
  try {
    history.replaceState(null, '', '/setup#connections');
    location.hash = '#runners';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await expect.element(page.getByRole('tab', { name: 'BYOC' })).toHaveAttribute('aria-selected', 'true');
    location.hash = '#unknown';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await expect.element(computeTab).toHaveAttribute('aria-selected', 'true');
    location.hash = '#team-runs';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    const github = page.getByRole('tab', { name: 'GitHub', exact: true });
    await expect.element(github).toHaveAttribute('aria-selected', 'true');
    (github.element() as HTMLElement).focus();
    await userEvent.keyboard('{ArrowRight}');
    await expect.element(local).toHaveValue(6);
    await openTab('BYOC');
    await expect.element(account).toHaveValue(9);
    await page.getByRole('button', { name: 'Revert relay changes' }).click();
    await expect.element(account).toHaveValue(4);
  } finally {
    history.replaceState(null, '', prevUrl);
  }
});

it('mounts SettingsPage directly across unclaimed setup and claimed Connections, Agentic Runs, and Managed Runtimes tabs', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => {
    const path = String(url);
    if (path === '/api/setup/status') {
      return json({ state: 'unclaimed', pairingAvailable: true, paired: false, signInAvailable: true });
    }
    if (path === '/api/authorization/flows') return json({ flow: null });
    if (path === '/api/me') return new Response(null, { status: 401 });
    return json({});
  }));

  const read = (signal: AbortSignal) => readSettings(startSessionReads(), signal);
  let direct = mount(SettingsPage, {
    target: root,
    props: { read: beginRead(read), initialHash: '', onSignOut: async () => {} },
    context: shellContext({}),
  });
  cleanup = async () => {
    await unmount(direct);
    root.remove();
  };

  await expect.element(page.getByRole('heading', { name: 'Pair this browser' })).toBeVisible();
  await unmount(direct);

  signedInOwner();
  direct = mount(SettingsPage, {
    target: root,
    props: { read: beginRead(read), initialHash: '#connections', onSignOut: async () => {} },
    context: shellContext({}),
  });
  await expect.element(page.getByRole('tab', { name: 'Connections' })).toHaveAttribute('aria-selected', 'true');
  await openTab('Agentic Runs');
  await expect.element(page.getByRole('tab', { name: 'Agentic Runs' })).toHaveAttribute('aria-selected', 'true');
  await openTab('Managed Runtimes');
  await expect.element(page.getByRole('tab', { name: 'Managed Runtimes' })).toHaveAttribute('aria-selected', 'true');
});

it('updates flowState to ready before complete rejects and preserves repo URL, phase, and phaseWidth across device flows', async () => {
  await page.viewport(1080, 720);
  const wire = signedInOwner();
  const base = wire.getMockImplementation()!;
  wire.mockImplementation(async (url, init) => {
    const path = String(url);
    if (path === '/api/authorization/flows' && init?.method === 'POST') {
      return json({ flowId: 'flow-conflict', browserInstructions: { userCode: 'WXYZ-9876' } });
    }
    if (path === '/api/authorization/flows/flow-conflict') {
      return json({ state: 'ready' });
    }
    if (path === '/api/authorization/flows/flow-conflict/complete' && init?.method === 'POST') {
      return Response.json(
        { type: 'about:blank', title: 'Conflict', status: 409, code: 'CONNECTION_ACCOUNT_CONFLICT', requestId: 'req-1' },
        { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
      );
    }
    if (path === '/api/authorization/flows/flow-conflict/cancel' && init?.method === 'POST') {
      return noContent();
    }
    if (path === '/api/authorization/flows/flow-pending') {
      return json({ state: 'pending' });
    }
    return base(url, init);
  });

  expect(await checkDeviceFlowAction('flow-pending', new AbortController().signal, async () => {})).toBe('pending');

  mountSetup();
  await expect.element(page.getByRole('tab', { name: 'Connections' })).toHaveAttribute('aria-selected', 'true');

  // Select Reviewer phase and resize Phase index width in Agentic Runs.
  await openTab('Agentic Runs');
  await openTab('Reviewer');
  await expect.element(page.getByRole('tab', { name: 'Reviewer' })).toHaveAttribute('aria-selected', 'true');
  const divider = page.getByRole('separator', { name: 'Phase index width' });
  const initialWidth = Number(divider.element().getAttribute('aria-valuenow'));
  divider.element().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  await vi.waitFor(() => expect(Number(divider.element().getAttribute('aria-valuenow'))).toBeGreaterThan(initialWidth));
  const resizedWidth = divider.element().getAttribute('aria-valuenow')!;

  // Type a repository URL in Connections and start a device flow (unmounting tab panels).
  await openTab('Connections');
  await page.getByLabelText('GitHub repository URL').fill('https://github.com/arolariu/preserved-repo');
  await page.getByRole('button', { name: 'Connect repository' }).click();
  await expect.element(page.getByText('WXYZ-9876')).toBeVisible();
  await expect.element(page.getByText('Authorization: pending')).toBeVisible();

  // Check approval: GET resolves ready, POST /complete rejects with 409; flowState must reflect ready.
  await page.getByRole('button', { name: 'Check approval' }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('That action could not be completed. Check your session or try again.');
  await expect.element(page.getByText('Authorization: ready')).toBeVisible();

  // Cancel the flow: Connections and Agentic Runs remount with typed repo, selected phase, and phaseWidth intact.
  await page.getByRole('button', { name: 'Cancel authorization' }).click();
  await expect.element(page.getByLabelText('GitHub repository URL')).toHaveValue('https://github.com/arolariu/preserved-repo');
  await openTab('Agentic Runs');
  await expect.element(page.getByRole('tab', { name: 'Reviewer' })).toHaveAttribute('aria-selected', 'true');
  await expect.element(page.getByRole('separator', { name: 'Phase index width' })).toHaveAttribute('aria-valuenow', resizedWidth);
});
