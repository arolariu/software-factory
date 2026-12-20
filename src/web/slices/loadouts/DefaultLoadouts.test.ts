import { mount, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type {
  DefaultLoadouts,
  LoadoutPreview,
  RolePreview,
} from '../../../shared/slices/loadouts/schemas.js';
import type {
  McpServerDetail,
  McpServerRow,
  McpServerVersion,
  ToolDto,
  ToolListing,
} from '../../../shared/slices/mcp-servers/schemas.js';
import type { PluginRow } from '../../../shared/slices/plugins/schemas.js';
import type { SkillRow } from '../../../shared/slices/skills/schemas.js';
import AppShell from '../../shell/AppShell.svelte';
import { getBrowserTelemetry, initBrowserTelemetry } from '../../shell/telemetry/bootstrap/bootstrap.js';
import { fieldMessage, hiddenCharactersLabel } from './api.js';

let cleanup: (() => Promise<void>) | undefined;
let unexpected: string[] = [];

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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  const seen = unexpected;
  unexpected = [];
  expect(seen).toEqual([]);
});

function mountSetup() {
  const root = document.createElement('div');
  document.body.append(root);
  const previous = location.href;
  history.replaceState(null, '', '/setup#crew');
  try {
    const app = mount(AppShell, { target: root });
    cleanup = async () => { await unmount(app); root.remove(); };
  } finally {
    history.replaceState(null, '', previous);
  }
  return root;
}

type Role = keyof DefaultLoadouts['roles'];
type Routes = Record<string, (body: unknown) => Response | Promise<Response>>;

const json = (value: unknown, status = 200) => Response.json(value, { status });
const problem = (status: number, code: string, extra: object = {}) => Response.json(
  { type: 'about:blank', title: code, status, code, requestId: 'request', ...extra },
  { status, headers: { 'Content-Type': 'application/problem+json' } },
);

const settingsPage: Routes = {
  'GET /api/setup/status': () => json({ state: 'claimed', pairingAvailable: false, signInAvailable: false }),
  'GET /api/me': () => json({ user: { id: 'owner', displayName: 'Owner', avatarUrl: null }, accounts: [] }),
  'GET /api/settings/instance': () => json({
    version: 0, repositoryEnabled: true, githubClientId: 'app', teamRuns: 'all', copilotEnabled: false,
    visualEvidenceEnabled: false, deviceLabel: 'Workstation', instanceId: '11111111-1111-4111-8111-111111111111',
  }),
  'GET /api/connections': () => json({ items: [] }),
  'GET /api/copilot/accounts': () => json({ items: [], defaultAccountId: null }),
  'GET /api/runners': () => json({
    gateway: { state: 'unavailable', reason: null, endpointId: null, directAddresses: [], relayUrl: null },
    settings: { version: 0, relayMode: 'none', relayUrl: null, accountSessionLimit: 3 },
    runners: [],
  }),
  'POST /api/access-checks': () => json({ items: [] }),
};

function serve(routes: Routes) {
  const all: Routes = { ...settingsPage, ...routes };
  const wire = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    const method = init?.method ?? 'GET';
    if (path === '/api/build') return json({ revision: null, builtAt: null, runUrl: null });
    if (path === '/api/auth/csrf') return json({ csrfToken: 'fixture' });
    const route = all[`${method} ${path}`];
    if (!route || (method !== 'GET' && new Headers(init?.headers).get('X-CSRF-Token') !== 'fixture')) {
      unexpected.push(`${method} ${path}`);
      return new Response(null, { status: 500 });
    }
    return route(typeof init?.body === 'string' ? JSON.parse(init.body) : undefined);
  });
  vi.stubGlobal('fetch', wire);
  return wire;
}

const at = '2026-11-28T09:30:00.000Z';
const loadoutsUrl = '/api/copilot/default-loadouts';
const previewUrl = '/api/copilot/default-loadouts/preview';
const every: Role[] = ['planner', 'implementer', 'reviewer'];

const skill = (name: string, extra: Partial<SkillRow> = {}): SkillRow => ({
  id: `${name}-id`, name, origin: 'owner', archived: false, latestVersion: 1, description: `About ${name}`, sourceRelease: null,
  hiddenCharacters: 0, updatedAt: at, ...extra,
});
const builtInSkill = (name: string) => skill(name, { origin: 'builtin', latestVersion: 2, sourceRelease: '0.3.0' });
const plannerSkill = builtInSkill('factory-planner');
const implementerSkill = builtInSkill('factory-implementer');
const visualEvidenceSkill = builtInSkill('factory-visual-evidence');
const reviewerSkill = builtInSkill('factory-reviewer');
const mergerSkill = builtInSkill('factory-merger');
const conventions = skill('repo-conventions', { latestVersion: 4 });

const row = (name: string, extra: Partial<McpServerRow> = {}): McpServerRow => ({
  id: `${name}-id`, name, origin: 'owner', archived: false, latestVersion: 1, transport: 'http', target: `https://${name}.example`,
  tools: { count: 0, source: 'none' }, secrets: { total: 0, ready: 0 }, reviewPending: false, incomplete: false, listingNeeded: false,
  updatedAt: at, ...extra,
});
const remote = (version: number, target: string, extra: Partial<McpServerVersion> = {}): McpServerVersion => ({
  version, transport: 'http', settings: { url: `${target}/mcp`, headers: {} }, timeoutMs: 60_000, target, declaredTools: [],
  author: 'owner', note: null, createdAt: at, sourceRelease: null, ...extra,
});
const local = (command: string, declared: string[]): McpServerVersion => ({
  version: 1, transport: 'local', settings: { command, args: [], env: {} }, timeoutMs: 60_000, target: JSON.stringify([command]),
  declaredTools: declared.map((name) => ({ name })), author: 'owner', note: null, createdAt: at, sourceRelease: null,
});
const tool = (name: string, extra: Partial<ToolDto> = {}): ToolDto => ({
  name, description: `Runs ${name}`, inputSchema: { type: 'object' }, readOnly: null, definitionHash: 'a'.repeat(64),
  hiddenCharacters: 0, ...extra,
});
const listing = (tools: ToolDto[], extra: Partial<ToolListing> = {}): ToolListing => ({
  id: 'accepted', listedAt: at, acceptedAt: at, target: 'https://mcp.sentry.dev', source: 'listed', tools,
  changes: { added: [], removed: [], changed: [] }, ...extra,
});
const detail = (server: McpServerRow, versions: McpServerVersion[], extra: Partial<McpServerDetail> = {}): McpServerDetail => ({
  server, versions, secrets: [], acceptedListing: null, pendingListing: null, references: { defaultLoadouts: 0 }, ...extra,
});

const factory = detail(row('software-factory', { origin: 'builtin', transport: 'builtin', target: 'builtin:software-factory' }), [{
  version: 1, transport: 'builtin', settings: {}, timeoutMs: 60_000, target: 'builtin:software-factory', author: 'release', note: null,
  createdAt: at, sourceRelease: '0.3.0',
  declaredTools: [
    { name: 'get_run_context', roles: every }, { name: 'submit_plan', roles: ['planner'] },
    { name: 'submit_review', roles: ['reviewer'] }, { name: 'report_progress', roles: ['implementer'] },
    { name: 'ask_requester', roles: every }, { name: 'report_finding', roles: every },
  ],
}]);
const sentry = detail(row('sentry', { target: 'https://mcp.sentry.dev' }), [remote(1, 'https://mcp.sentry.dev')], {
  acceptedListing: listing([tool('get_issue'), tool('search_events')]),
});

const plugin = (name: string, extra: Partial<PluginRow> = {}): PluginRow => ({
  id: `${name}-id`,
  name,
  description: `About ${name}`,
  sourceKind: 'authored',
  archived: false,
  latestVersion: 1,
  treeHash: 'd'.repeat(64),
  parts: { agents: 0, skills: 1, mcpServers: 0, docs: 0, scripts: 0, unsupported: 0 },
  secrets: { total: 0, ready: 0 },
  needsSecret: false,
  hiddenCharacters: 0,
  updatedAt: at,
  ...extra,
});
const releaseKit = plugin('release-kit', { latestVersion: 2 });
const securityPack = plugin('security-pack', { latestVersion: 1, hiddenCharacters: 3 });

const factoryTool = (name: string) => ({ serverId: 'software-factory-id', name });
const sentryTool = (name: string) => ({ serverId: 'sentry-id', name });
const initial: DefaultLoadouts = {
  version: 3,
  roles: {
    planner: { skills: ['factory-planner-id'], plugins: [], tools: [factoryTool('get_run_context'), factoryTool('submit_plan')] },
    implementer: { skills: ['factory-implementer-id', 'factory-visual-evidence-id'], plugins: [], tools: [factoryTool('get_run_context')] },
    reviewer: { skills: ['factory-reviewer-id'], plugins: [], tools: [factoryTool('get_run_context'), factoryTool('submit_review')] },
  },
};
const withRole = (loadouts: DefaultLoadouts, role: Role, entries: Partial<DefaultLoadouts['roles'][Role]>): DefaultLoadouts =>
  ({ ...loadouts, roles: { ...loadouts.roles, [role]: { ...loadouts.roles[role], ...entries } } });

type ResolvedSkill = RolePreview['skills'][number];
type ResolvedTool = RolePreview['tools'][number];
const resolvedSkill = (entry: SkillRow, extra: Partial<ResolvedSkill> = {}): ResolvedSkill => ({
  skillId: entry.id, name: entry.name, version: entry.latestVersion, contentHash: 'c'.repeat(64), hiddenCharacters: 0, ...extra,
});
const resolvedTool = (serverName: string, name: string, extra: Partial<ResolvedTool> = {}): ResolvedTool => ({
  serverId: `${serverName}-id`, serverName, serverVersion: 1, name, source: 'declared', definitionHash: null, required: false,
  ...extra,
});
const required = (name: string) => resolvedTool('software-factory', name, { required: true });
const rolePreview = (extra: Partial<RolePreview> = {}): RolePreview => ({
  ready: true, toolCount: extra.tools?.length ?? 0, warnings: [], skills: [], tools: [], secrets: [], problems: [], ...extra,
});
const initialPreview: LoadoutPreview = {
  roles: {
    planner: rolePreview({ skills: [resolvedSkill(plannerSkill)], tools: [required('get_run_context'), required('submit_plan')] }),
    implementer: rolePreview({
      skills: [resolvedSkill(implementerSkill), resolvedSkill(visualEvidenceSkill)], tools: [required('get_run_context')],
    }),
    reviewer: rolePreview({
      skills: [resolvedSkill(reviewerSkill)], tools: [required('get_run_context'), required('submit_review')],
    }),
  },
};
const withPreview = (role: Role, preview: RolePreview): LoadoutPreview => ({ roles: { ...initialPreview.roles, [role]: preview } });

interface Stores { skills?: SkillRow[]; plugins?: PluginRow[]; servers?: McpServerDetail[]; loadouts?: DefaultLoadouts; preview?: LoadoutPreview }

function stores({
  skills = [plannerSkill, implementerSkill, visualEvidenceSkill, reviewerSkill, mergerSkill, conventions], plugins = [releaseKit], servers = [factory, sentry],
  loadouts = initial, preview = initialPreview,
}: Stores = {}): Routes {
  return {
    'GET /api/settings/skills': () => json({ items: skills, nextCursor: null }),
    'GET /api/settings/plugins': () => json({ items: plugins, nextCursor: null }),
    'GET /api/settings/mcp-servers': () => json({ items: servers.map((entry) => entry.server), nextCursor: null }),
    ...Object.fromEntries(servers.map((entry) => [`GET /api/settings/mcp-servers/${entry.server.id}`, () => json(entry)])),
    [`GET ${loadoutsUrl}`]: () => json(loadouts),
    [`GET ${previewUrl}`]: () => json(preview),
  };
}

const pattern = (name: string) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?: |$)`);
const region = () => page.getByRole('region', { name: 'Default loadouts' });
const selectRole = async (role: 'Planner' | 'Implementer' | 'Reviewer') => {
  const btn = page.getByRole('tablist', { name: 'Run phases' }).getByRole('tab', { name: role, exact: true });
  await btn.click();
};
const roleGroup = (role: string) => page.getByRole('group', { name: role, exact: true });
const serverGroup = (role: string, server: string) => roleGroup(role).getByRole('group', { name: server, exact: true });
const choice = (role: string, name: string) => roleGroup(role).getByRole('checkbox', { name: pattern(name) });
const toolChoice = (role: string, server: string, name: string) =>
  serverGroup(role, server).getByRole('checkbox', { name: pattern(name) });
const save = () => page.getByRole('button', { name: 'Save default loadouts' }).click();
const warning = 'Consider reducing this role to 25 tools or fewer, including required tools.';
const refused = 'The default loadouts weren\'t saved. Fix these problems, then try again.';
const fallback = 'That action could not be completed. Check your session or try again.';

const texts = (element: Element | null | undefined, selector: string) =>
  [...element?.querySelectorAll(selector) ?? []].map((entry) => entry.textContent?.replace(/\s+/g, ' ').trim());
const servers = (role: string) =>
  texts(roleGroup(role).getByRole('group', { name: 'Tools', exact: true }).element(), 'fieldset.server > legend');
const resolvedRole = (root: HTMLElement, label: string) =>
  [...root.querySelectorAll('h4')].find((heading) => heading.textContent === label)?.closest('.resolved') ?? undefined;
const term = (element: Element | undefined, name: string) =>
  [...element?.querySelectorAll('dt') ?? []].find((entry) => entry.textContent === name)?.nextElementSibling ?? undefined;
const entries = (element: Element | undefined) =>
  [...element?.children ?? []].map((entry) => entry.textContent?.replace(/\s+/g, ' ').trim());

it('shows each role with its required tools locked', async () => {
  serve(stores());
  const root = mountSetup();
  const submitPlan = toolChoice('Planner', 'software-factory', 'submit_plan');
  await expect.element(submitPlan).toBeChecked();
  await expect.element(submitPlan).toBeDisabled();
  await expect.element(submitPlan).toHaveAccessibleName('submit_plan declared Required');
  const crewPanel = root.querySelector('#panel-agentic');
  expect(texts(crewPanel, 'h2')).toEqual(['Default loadouts', 'Agent capabilities']);
  expect(texts(region().element(), 'form > fieldset > legend')).toEqual(['Planner', 'Implementer', 'Reviewer']);
  await expect.element(choice('Planner', 'get_run_context')).toBeChecked();
  await expect.element(choice('Planner', 'get_run_context')).toBeDisabled();
  await expect.element(choice('Planner', 'get_run_context')).toHaveAccessibleName('get_run_context declared Required');
  await expect.element(choice('Planner', 'ask_requester')).not.toBeChecked();
  await expect.element(choice('Planner', 'ask_requester')).toBeEnabled();
  await expect.element(choice('Planner', 'ask_requester')).toHaveAccessibleName('ask_requester declared');
  expect(texts(serverGroup('Planner', 'software-factory').element(), 'code'))
    .toEqual(['ask_requester', 'get_run_context', 'report_finding', 'submit_plan']);
  await expect.element(choice('Planner', 'factory-planner')).toBeChecked();
  await expect.element(choice('Planner', 'factory-planner')).toHaveAccessibleName('factory-planner v2 built-in');
  await expect.element(choice('Planner', 'factory-reviewer')).not.toBeChecked();
  await expect.element(choice('Planner', 'repo-conventions')).toHaveAccessibleName('repo-conventions v4');
  await expect.element(choice('Planner', 'repo-conventions')).toBeEnabled();
  await expect.element(roleGroup('Planner').getByText('2 tools', { exact: true })).toBeVisible();
  expect(roleGroup('Planner').element().querySelectorAll('.segment.filled')).toHaveLength(2);
  expect(region().element().textContent).not.toContain(warning);

  await selectRole('Implementer');
  await expect.element(choice('Implementer', 'factory-implementer')).toBeChecked();
  await expect.element(choice('Implementer', 'factory-visual-evidence')).toBeChecked();
  await expect.element(choice('Implementer', 'factory-merger')).not.toBeChecked();
  await expect.element(choice('Implementer', 'factory-merger')).toBeEnabled();
  await expect.element(choice('Implementer', 'get_run_context')).toBeChecked();
  await expect.element(choice('Implementer', 'get_run_context')).toBeDisabled();
  await expect.element(choice('Implementer', 'get_run_context')).toHaveAccessibleName('get_run_context declared Required');
  expect(texts(serverGroup('Implementer', 'software-factory').element(), 'code'))
    .toEqual(['ask_requester', 'get_run_context', 'report_finding', 'report_progress']);
  expect(servers('Implementer')).toEqual(['software-factory', 'sentry']);
  await expect.element(toolChoice('Implementer', 'sentry', 'get_issue')).toHaveAccessibleName('get_issue listed');
  await expect.element(toolChoice('Implementer', 'sentry', 'get_issue')).not.toBeChecked();
  await expect.element(roleGroup('Implementer').getByText('1 tool', { exact: true })).toBeVisible();

  await selectRole('Reviewer');
  await expect.element(choice('Reviewer', 'get_run_context')).toBeChecked();
  await expect.element(choice('Reviewer', 'get_run_context')).toBeDisabled();
  await expect.element(choice('Reviewer', 'submit_review')).toBeChecked();
  await expect.element(choice('Reviewer', 'submit_review')).toBeDisabled();
  await expect.element(choice('Reviewer', 'submit_review')).toHaveAccessibleName('submit_review declared Required');
  expect(texts(serverGroup('Reviewer', 'software-factory').element(), 'code'))
    .toEqual(['ask_requester', 'get_run_context', 'report_finding', 'submit_review']);
});

it('locks exactly the tools the preview marks as required', async () => {
  serve(stores({
    loadouts: withRole(initial, 'reviewer', { tools: [...initial.roles.reviewer.tools, factoryTool('ask_requester')] }),
    preview: {
      roles: {
        ...initialPreview.roles,
        planner: rolePreview({ tools: [required('get_run_context'), resolvedTool('software-factory', 'submit_plan')] }),
        reviewer: rolePreview({ tools: [required('get_run_context'), required('submit_review'), required('ask_requester')] }),
      },
    },
  }));
  mountSetup();
  await expect.element(choice('Planner', 'submit_plan')).toBeChecked();
  await expect.element(choice('Planner', 'submit_plan')).toBeEnabled();
  await expect.element(choice('Planner', 'submit_plan')).toHaveAccessibleName('submit_plan declared');
  await selectRole('Reviewer');
  await expect.element(choice('Reviewer', 'ask_requester')).toBeChecked();
  await expect.element(choice('Reviewer', 'ask_requester')).toBeDisabled();
  await expect.element(choice('Reviewer', 'ask_requester')).toHaveAccessibleName('ask_requester declared Required');
  await selectRole('Implementer');
  await expect.element(choice('Implementer', 'ask_requester')).toBeEnabled();
});

it('saves the chosen skills and tools with the current version', async () => {
  const puts: unknown[] = [];
  let loadouts = initial;
  const wire = serve({
    ...stores(),
    [`GET ${loadoutsUrl}`]: () => json(loadouts),
    [`PUT ${loadoutsUrl}`]: (body) => {
      puts.push(body);
      loadouts = { ...body as DefaultLoadouts, version: (body as DefaultLoadouts).version + 1 };
      return json(loadouts);
    },
  });
  const root = mountSetup();
  await selectRole('Implementer');
  await toolChoice('Implementer', 'sentry', 'get_issue').click();
  await expect.element(roleGroup('Implementer').getByText('2 tools', { exact: true })).toBeVisible();
  const leaving = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  await expect.element(page.getByRole('tab', { name: 'Agentic Runs' })).toMatchTextContent('Unsaved');
  expect(leaving()).toBe(true);
  await save();
  await expect.element(region().getByRole('status')).toHaveTextContent('Saved your default loadouts.');
  expect(leaving()).toBe(false);
  await vi.waitFor(() => expect(root.querySelector('.toast[role="status"]')?.textContent).toContain('Settings saved.'));
  expect(puts).toEqual([withRole(initial, 'implementer', { tools: [factoryTool('get_run_context'), sentryTool('get_issue')] })]);
  await selectRole('Planner');
  await choice('Planner', 'repo-conventions').click();
  await selectRole('Implementer');
  await toolChoice('Implementer', 'sentry', 'get_issue').click();
  await expect.element(roleGroup('Implementer').getByText('1 tool', { exact: true })).toBeVisible();
  await save();
  await vi.waitFor(() => expect(puts).toHaveLength(2));
  expect(puts[1]).toEqual({
    ...withRole(initial, 'planner', { skills: ['factory-planner-id', 'repo-conventions-id'] }), version: 4,
  });
  await expect.element(region().getByRole('status')).toHaveTextContent('Saved your default loadouts.');
  await selectRole('Planner');
  await expect.element(choice('Planner', 'repo-conventions')).toBeChecked();
  expect(wire.mock.calls.filter(([url]) => url === previewUrl)).toHaveLength(3);
});

it('reports one pending loadout save and keeps success when the preview refresh fails', async () => {
  const pending = Promise.withResolvers<Response>();
  const recordLog = await enableTelemetryLogSpy();
  let previewReads = 0;
  const wire = serve({
    ...stores(),
    [`PUT ${loadoutsUrl}`]: () => pending.promise,
    [`GET ${previewUrl}`]: () => {
      previewReads++;
      return previewReads === 1 ? json(initialPreview) : new Response(null, { status: 503 });
    },
  });
  const root = mountSetup();
  await expect.element(page.getByRole('button', { name: 'Save default loadouts' })).toBeEnabled();
  const button = page.getByRole('button', { name: 'Save default loadouts' }).element() as HTMLButtonElement;
  button.click();
  button.click();
  await expect.element(page.getByRole('button', { name: 'Save default loadouts' })).toBeDisabled();
  await vi.waitFor(() => expect(wire.mock.calls.filter(([url, init]) =>
    url === loadoutsUrl && init?.method === 'PUT')).toHaveLength(1));
  pending.resolve(json({ ...initial, version: 4 }));
  await vi.waitFor(() => expect(root.querySelector('.toast[role="status"]')?.textContent).toContain('Settings saved.'));
  expect(root.querySelector('.toast[role="alert"]')).toBeNull();
  await expect.element(region().getByText(/Preview out of date/)).toBeVisible();
  await expect.element(page.getByRole('tab', { name: 'Agentic Runs' })).toMatchTextContent('Unavailable');
  expect(recordLog).toHaveBeenCalledWith(expect.objectContaining({
    level: 'error',
    event: 'UI_LOADOUTS_PREVIEW_REFRESH_FAILED',
    attrs: { 'ui.component': 'DefaultLoadouts' },
  }));
  await expect.element(page.getByRole('button', { name: 'Save default loadouts' })).toBeEnabled();
});

it('reports a rejected loadout save and logs the persistence error', async () => {
  const recordLog = await enableTelemetryLogSpy();
  serve({
    ...stores(),
    [`PUT ${loadoutsUrl}`]: () => Promise.reject(new Error('offline')),
  });
  const root = mountSetup();
  await save();
  await vi.waitFor(() => expect(root.querySelector('.toast[role="alert"]')?.textContent)
    .toContain('That action could not be completed. Check your session or try again.'));
  expect(root.querySelector('.toast[role="status"]')).toBeNull();
  expect(recordLog).toHaveBeenCalledWith(expect.objectContaining({
    level: 'error',
    event: 'UI_SETTINGS_SAVE_FAILED',
    attrs: { 'ui.component': 'DefaultLoadouts' },
  }));
  await expect.element(page.getByRole('button', { name: 'Save default loadouts' })).toBeEnabled();
});

it('counts each selected server and tool once, separating locked, optional and unresolved choices', async () => {
  const names = ['get_run_context', ...Array.from({ length: 21 }, (_, index) => `extra_${index}`)];
  const bulk = detail(row('bulk', { transport: 'local' }), [local('bulk', names)]);
  serve(stores({
    servers: [factory, bulk],
    loadouts: withRole(initial, 'planner', { tools: [
      ...initial.roles.planner.tools, factoryTool('ask_requester'), factoryTool('ask_requester'),
      { serverId: 'gone-id', name: 'missing' }, ...names.map((name) => ({ serverId: 'bulk-id', name })),
    ] }),
    preview: withPreview('planner', rolePreview({ tools: [
      ...initialPreview.roles.planner.tools, required('ask_requester'), resolvedTool('gone', 'missing', { source: 'missing' }),
    ] })),
  }));
  mountSetup();
  const planner = roleGroup('Planner');
  await expect.element(planner.getByRole('meter')).toHaveAttribute('aria-valuetext', '26 / 25 tools');
  expect(planner.element().textContent).toMatch(/Saved.*3 required.*22 optional.*1 unresolved/s);
  expect(planner.element().textContent).toMatch(/bulk: 22.*software-factory: 3.*gone: 1/);
  await expect.element(toolChoice('Planner', 'software-factory', 'ask_requester')).toBeDisabled();
  await toolChoice('Planner', 'bulk', 'get_run_context').click();
  expect(planner.element().textContent).toMatch(/Draft.*3 required.*21 optional.*1 unresolved/s);
  await expect.element(page.getByRole('button', { name: 'Save default loadouts' })).toBeEnabled();
});

it('counts a selected declared tool as unresolved when the preview requires a new listing', async () => {
  const target = 'https://moved.example';
  const moved = detail(row('moved', { target, listingNeeded: true }), [
    remote(1, target, { declaredTools: [{ name: 'lookup' }] }),
  ]);
  serve(stores({
    servers: [factory, moved],
    loadouts: withRole(initial, 'planner', { tools: [...initial.roles.planner.tools, { serverId: 'moved-id', name: 'lookup' }] }),
    preview: withPreview('planner', rolePreview({
      ready: false, problems: [{ code: 'LISTING_NEEDED', subject: 'moved' }],
      tools: [...initialPreview.roles.planner.tools, resolvedTool('moved', 'lookup', { source: 'missing' })],
    })),
  }));
  mountSetup();
  const selected = toolChoice('Planner', 'moved', 'lookup');
  await expect.element(selected).toBeChecked();
  expect(roleGroup('Planner').element().textContent).toMatch(/2 required.*0 optional.*1 unresolved/s);
  await expect.element(selected).toHaveAccessibleName('lookup missing');
  await selected.click();
  expect(roleGroup('Planner').element().textContent).toMatch(/2 required.*0 optional.*0 unresolved/s);
});

it('warns above 25 tools and reloads after a conflicting save', async () => {
  const names = Array.from({ length: 30 }, (_, index) => `bulk_${String(index + 1).padStart(2, '0')}`);
  const bulk = detail(row('bulk', { transport: 'local', target: '["bulk-mcp"]' }), [local('bulk-mcp', names)]);
  const crowded = withRole(initial, 'planner', {
    tools: [...initial.roles.planner.tools, ...names.slice(0, 23).map((name) => ({ serverId: 'bulk-id', name }))],
  });
  const elsewhere = { ...initial, version: 4 };
  let current = crowded;
  const puts: DefaultLoadouts[] = [];
  const wire = serve({
    ...stores({ servers: [factory, bulk] }),
    [`GET ${loadoutsUrl}`]: () => json(current),
    [`PUT ${loadoutsUrl}`]: (body) => {
      puts.push(body as DefaultLoadouts);
      if (puts.length > 1) return json({ ...body as DefaultLoadouts, version: 5 });
      current = elsewhere;
      return problem(409, 'SETTINGS_CHANGED');
    },
  });
  mountSetup();
  await expect.element(roleGroup('Planner').getByText('25 tools', { exact: true })).toBeVisible();
  await expect.element(roleGroup('Planner').getByRole('meter')).toHaveAttribute('aria-valuetext', '25 / 25 tools');
  await expect.element(serverGroup('Planner', 'bulk').getByText(/Unavailable: SANDBOX_UNAVAILABLE/)).toBeVisible();
  expect(roleGroup('Planner').element().textContent).toContain('/loadout/plugin');
  expect(roleGroup('Planner').element().textContent).toContain('/loadout/skills');
  expect(region().element().textContent).not.toContain(warning);
  await toolChoice('Planner', 'bulk', 'bulk_24').click();
  await expect.element(roleGroup('Planner').getByRole('meter')).toHaveAttribute('aria-valuetext', '26 / 25 tools');
  await expect.element(roleGroup('Planner').getByText('26 tools', { exact: true })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Save default loadouts' })).toBeEnabled();
  await expect.element(roleGroup('Planner').getByText(warning)).toBeVisible();
  await selectRole('Implementer');
  expect(roleGroup('Implementer').getByText(warning).query()).toBeNull();
  await selectRole('Planner');
  await toolChoice('Planner', 'bulk', 'bulk_24').click();
  await expect.element(roleGroup('Planner').getByText('25 tools', { exact: true })).toBeVisible();
  expect(region().element().textContent).not.toContain(warning);
  await toolChoice('Planner', 'bulk', 'bulk_25').click();
  await expect.element(roleGroup('Planner').getByText(warning)).toBeVisible();

  await save();
  await expect.element(region().getByRole('alert')).toHaveTextContent('These defaults changed elsewhere. Review them and save again.');
  expect(puts[0]?.version).toBe(3);
  expect(puts[0]?.roles.planner.tools).toHaveLength(26);
  await expect.element(roleGroup('Planner').getByText('2 tools', { exact: true })).toBeVisible();
  await expect.element(toolChoice('Planner', 'bulk', 'bulk_01')).not.toBeChecked();
  expect(region().element().textContent).not.toContain(warning);
  expect(wire.mock.calls.filter(([url, init]) => url === loadoutsUrl && init?.method === undefined)).toHaveLength(2);
  await save();
  await vi.waitFor(() => expect(puts).toHaveLength(2));
  expect(puts[1]).toEqual(elsewhere);
  await expect.element(region().getByRole('status')).toHaveTextContent('Saved your default loadouts.');
  expect(region().getByRole('alert').query()).toBeNull();
});

it('identifies selected repair blockers in the picker without directing owners to edit a built-in', async () => {
  serve(stores({
    loadouts: withRole(initial, 'planner', { plugins: [releaseKit.id] }),
    preview: withPreview('planner', {
      ...initialPreview.roles.planner,
      ready: false,
      plugins: [{ pluginId: releaseKit.id, name: releaseKit.name, version: 2, treeHash: 'd'.repeat(64), hiddenCharacters: 0 }],
      problems: [
        { code: 'SKILL_NEEDS_REPAIR', subject: plannerSkill.name },
        { code: 'PLUGIN_SKILL_NEEDS_REPAIR', subject: releaseKit.name },
      ],
    }),
  }));
  mountSetup();
  const builtin = choice('Planner', plannerSkill.name);
  await expect.element(builtin).toBeChecked();
  expect(builtin.element().getAttribute('aria-describedby')).not.toBeNull();
  await expect.element(builtin).toHaveAccessibleDescription(/untick.*update the factory/i);
  await expect.element(choice('Planner', releaseKit.name)).toHaveAccessibleDescription(/corrected version in Plugins/i);
  await builtin.click();
  await expect.element(builtin).not.toBeChecked();
});

it('previews blocked roles with one sentence per problem', async () => {
  const loadouts = withRole(initial, 'implementer', {
    skills: ['factory-implementer-id', 'repo-conventions-id'], tools: [factoryTool('get_run_context'), sentryTool('get_issue')],
  });
  const preview = withPreview('implementer', rolePreview({
    ready: false,
    skills: [resolvedSkill(implementerSkill), resolvedSkill(conventions, { hiddenCharacters: 2 })],
    tools: [required('get_run_context'), resolvedTool('sentry', 'get_issue', {
      serverVersion: 2, source: 'listed', definitionHash: 'b'.repeat(64),
    })],
    secrets: [{ serverId: 'sentry-id', serverName: 'sentry', name: 'AUTHORIZATION', state: 'unset' }],
    problems: [{ code: 'SECRET_UNSET', subject: 'sentry.AUTHORIZATION' }],
  }));
  const wire = serve(stores({ loadouts, preview }));
  const root = mountSetup();
  await page.getByRole('button', { name: 'Preview resolved loadouts' }).click();
  await expect.element(page.getByRole('region', { name: 'Resolved loadouts' })).toBeVisible();
  const implementer = resolvedRole(root, 'Implementer');
  expect(texts(implementer, '.status, .chip')).toEqual(['Blocked', '2 hidden characters']);
  expect(texts(implementer, '.problems li')).toEqual(['Secret sentry.AUTHORIZATION isn\'t set.']);
  expect(entries(term(implementer, 'Skills'))).toEqual(['factory-implementer v2', 'repo-conventions v4 2 hidden characters']);
  expect(entries(term(implementer, 'Tools')))
    .toEqual(['software-factory v1 · get_run_context · declared, not verified', 'sentry v2 · get_issue · listed']);
  expect(entries(term(implementer, 'Secrets'))).toEqual(['sentry.AUTHORIZATION not set']);
  const planner = resolvedRole(root, 'Planner');
  expect(texts(planner, '.status, .chip')).toEqual(['Ready']);
  expect(planner?.querySelector('.problems')).toBeNull();
  expect(term(planner, 'Secrets')?.textContent?.trim()).toBe('None');
  expect(texts(root, '.resolved h4')).toEqual(['Planner', 'Implementer', 'Reviewer']);
  expect(wire.mock.calls.filter(([url]) => url === previewUrl)).toHaveLength(2);
});

const releaseNotes = skill('release-notes', { archived: true });
const moved = detail(row('moved', { target: 'https://moved.example', latestVersion: 2, incomplete: true }),
  [remote(2, 'https://moved.example'), remote(1, 'https://old.example')]);
const troubledRoles: DefaultLoadouts['roles']['reviewer'] = {
  skills: ['factory-reviewer-id', 'release-notes-id', 'gone-id'],
  plugins: [],
  tools: [
    factoryTool('get_run_context'), factoryTool('submit_review'), sentryTool('get_issue'), sentryTool('resolve_issue'),
    { serverId: 'legacy-id', name: 'search' }, { serverId: 'moved-id', name: 'fetch' }, { serverId: 'gone-id', name: 'lookup' },
  ],
};
const troubled: Required<Stores> = {
  skills: [plannerSkill, implementerSkill, reviewerSkill, conventions],
  plugins: [releaseKit],
  servers: [factory, sentry, moved],
  loadouts: withRole(initial, 'reviewer', troubledRoles),
  preview: withPreview('reviewer', rolePreview({
    ready: false,
    skills: [
      resolvedSkill(reviewerSkill), resolvedSkill(releaseNotes),
      { skillId: 'gone-id', name: 'gone-id', version: null, contentHash: null, hiddenCharacters: 0 },
    ],
    tools: [
      required('get_run_context'), required('submit_review'), resolvedTool('sentry', 'get_issue', { source: 'listed' }),
      resolvedTool('sentry', 'resolve_issue', { source: 'missing' }), resolvedTool('legacy', 'search'),
      resolvedTool('moved', 'fetch', { serverVersion: 2, source: 'missing' }),
      resolvedTool('gone', 'lookup', { serverName: 'gone-id', serverVersion: null, source: 'missing' }),
    ],
    secrets: [
      { serverId: 'sentry-id', serverName: 'sentry', name: 'AUTHORIZATION', state: 'set' },
      { serverId: 'legacy-id', serverName: 'legacy', name: 'API_KEY', state: 'unset' },
      { serverId: 'moved-id', serverName: 'moved', name: 'TOKEN', state: 'unconfirmed' },
    ],
    problems: [
      { code: 'SKILL_ARCHIVED', subject: 'release-notes' }, { code: 'SKILL_MISSING', subject: 'gone-id' },
      { code: 'SKILL_NEEDS_REPAIR', subject: 'guide' }, { code: 'PLUGIN_SKILL_NEEDS_REPAIR', subject: 'team-kit' },
      { code: 'TOOL_MISSING', subject: 'sentry.resolve_issue' }, { code: 'SERVER_ARCHIVED', subject: 'legacy' },
      { code: 'LISTING_NEEDED', subject: 'moved' }, { code: 'TOOL_MISSING', subject: 'gone-id.lookup' },
      { code: 'SECRET_UNSET', subject: 'legacy.API_KEY' }, { code: 'SECRET_UNCONFIRMED', subject: 'moved.TOKEN' },
    ],
  })),
};

it('keeps held entries that are no longer offered, with their problems, until they are unticked', async () => {
  const puts: DefaultLoadouts[] = [];
  serve({
    ...stores(troubled),
    [`PUT ${loadoutsUrl}`]: (body) => {
      puts.push(body as DefaultLoadouts);
      return json({ ...body as DefaultLoadouts, version: 4 });
    },
  });
  const root = mountSetup();
  await selectRole('Reviewer');
  const archivedSkill = choice('Reviewer', 'release-notes');
  await expect.element(archivedSkill).toBeChecked();
  await expect.element(archivedSkill).toBeEnabled();
  await expect.element(archivedSkill).toHaveAccessibleName('release-notes v1');
  await expect.element(archivedSkill).toHaveAccessibleDescription('Skill release-notes is archived.');
  await expect.element(choice('Reviewer', 'gone-id')).toBeChecked();
  await expect.element(choice('Reviewer', 'gone-id')).toHaveAccessibleName('gone-id');
  await expect.element(choice('Reviewer', 'gone-id')).toHaveAccessibleDescription('Skill gone-id no longer exists.');
  await expect.element(choice('Reviewer', 'factory-reviewer')).not.toHaveAttribute('aria-describedby');
  const kept = [
    ['sentry', 'resolve_issue', 'resolve_issue missing', 'Tool sentry.resolve_issue is no longer offered.'],
    ['moved', 'fetch', 'fetch missing', 'Server moved needs its tools listed and accepted.'],
    ['legacy', 'search', 'search declared', 'Server legacy is archived.'],
    ['gone-id', 'lookup', 'lookup missing', 'Tool gone-id.lookup is no longer offered.'],
  ] as const;
  for (const [server, name, label, description] of kept) {
    await expect.element(toolChoice('Reviewer', server, name)).toBeChecked();
    await expect.element(toolChoice('Reviewer', server, name)).toBeEnabled();
    await expect.element(toolChoice('Reviewer', server, name)).toHaveAccessibleName(label);
    await expect.element(toolChoice('Reviewer', server, name)).toHaveAccessibleDescription(description);
  }
  expect(servers('Reviewer')).toEqual(['software-factory', 'sentry', 'moved', 'legacy', 'gone-id']);
  expect(texts(serverGroup('Reviewer', 'sentry').element(), 'code')).toEqual(['get_issue', 'search_events', 'resolve_issue']);
  await expect.element(roleGroup('Reviewer').getByText('7 tools', { exact: true })).toBeVisible();
  await selectRole('Planner');
  expect(choice('Planner', 'release-notes').query()).toBeNull();
  expect(servers('Planner')).toEqual(['software-factory', 'sentry']);

  await selectRole('Reviewer');
  await archivedSkill.click();
  await expect.element(archivedSkill).not.toBeChecked();
  await expect.element(archivedSkill).toBeEnabled();
  await toolChoice('Reviewer', 'legacy', 'search').click();
  await toolChoice('Reviewer', 'moved', 'fetch').click();
  await toolChoice('Reviewer', 'moved', 'fetch').click();
  await expect.element(toolChoice('Reviewer', 'moved', 'fetch')).toBeChecked();
  await save();
  await vi.waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0]?.version).toBe(3);
  expect(puts[0]?.roles.reviewer).toEqual({
    skills: ['factory-reviewer-id', 'gone-id'],
    plugins: [],
    tools: [
      factoryTool('get_run_context'), factoryTool('submit_review'), sentryTool('get_issue'), sentryTool('resolve_issue'),
      { serverId: 'gone-id', name: 'lookup' }, { serverId: 'moved-id', name: 'fetch' },
    ],
  });
  expect(puts[0]?.roles.planner).toEqual(initial.roles.planner);
  expect(root.textContent).not.toContain('undefined');
});

it('writes each problem of the preview as a sentence', async () => {
  serve(stores(troubled));
  const root = mountSetup();
  await page.getByRole('button', { name: 'Preview resolved loadouts' }).click();
  await expect.element(page.getByRole('region', { name: 'Resolved loadouts' })).toBeVisible();
  const reviewer = resolvedRole(root, 'Reviewer');
  expect(texts(reviewer, '.status, .chip')).toEqual(['Blocked']);
  expect(texts(reviewer, '.problems li')).toEqual([
    'Skill release-notes is archived.',
    'Skill gone-id no longer exists.',
    'Skill guide needs repair. Untick it, correct it in Skills or update the factory for a built-in.',
    'Plugin team-kit contains invalid skill YAML. Save a corrected version in Plugins.',
    'Tool sentry.resolve_issue is no longer offered.',
    'Server legacy is archived.',
    'Server moved needs its tools listed and accepted.',
    'Tool gone-id.lookup is no longer offered.',
    'Secret legacy.API_KEY isn\'t set.',
    'Secret moved.TOKEN must be confirmed for the server\'s new address.',
  ]);
  expect(entries(term(reviewer, 'Skills'))).toEqual(['factory-reviewer v2', 'release-notes v1', 'gone-id']);
  expect(entries(term(reviewer, 'Tools'))).toEqual([
    'software-factory v1 · get_run_context · declared, not verified',
    'software-factory v1 · submit_review · declared, not verified',
    'sentry v1 · get_issue · listed',
    'sentry v1 · resolve_issue · missing',
    'legacy v1 · search · declared, not verified',
    'moved v2 · fetch · missing',
    'gone-id · lookup · missing',
  ]);
  expect(entries(term(reviewer, 'Secrets')))
    .toEqual(['sentry.AUTHORIZATION set', 'legacy.API_KEY not set', 'moved.TOKEN unconfirmed']);
});

it('disables the tools a save would refuse, with the reason, but lets held ones be unticked', async () => {
  const docs = detail(row('docs', { transport: 'local', target: '["docs-mcp"]', incomplete: true }),
    [local('docs-mcp', ['search_docs', 'get_page'])]);
  const changing = detail(row('sentry', { target: 'https://mcp.sentry.dev', reviewPending: true }),
    [remote(1, 'https://mcp.sentry.dev')], {
    acceptedListing: listing([tool('get_issue'), tool('resolve_issue'), tool('search_events')]),
    pendingListing: listing([tool('create_issue'), tool('get_issue'), tool('search_events', { definitionHash: 'b'.repeat(64) })], {
      id: 'pending', acceptedAt: null, changes: { added: ['create_issue'], removed: ['resolve_issue'], changed: ['search_events'] },
    }),
  });
  const relocated = detail(row('relocated', { target: 'https://relocated.example', latestVersion: 2, listingNeeded: true }), [
    remote(2, 'https://relocated.example', { declaredTools: [{ name: 'lookup' }] }), remote(1, 'https://old.example'),
  ]);
  const held = withRole(initial, 'implementer', {
    tools: [factoryTool('get_run_context'), { serverId: 'docs-id', name: 'search_docs' }, sentryTool('search_events')],
  });
  const puts: DefaultLoadouts[] = [];
  serve({
    ...stores({
      servers: [factory, docs, changing, relocated], loadouts: held,
      preview: withPreview('implementer', rolePreview({
        tools: [
          required('get_run_context'), resolvedTool('docs', 'search_docs'), resolvedTool('sentry', 'search_events', { source: 'listed' }),
        ],
      })),
    }),
    [`PUT ${loadoutsUrl}`]: (body) => {
      puts.push(body as DefaultLoadouts);
      return json({ ...body as DefaultLoadouts, version: 4 });
    },
  });
  mountSetup();
  await selectRole('Implementer');
  const reasons = [
    ['docs', 'get_page', 'Set its secrets first'],
    ['sentry', 'resolve_issue', 'Changed: accept the new listing first'],
    ['relocated', 'lookup', 'List its tools again first'],
  ] as const;
  for (const [server, name, reason] of reasons) {
    await expect.element(toolChoice('Implementer', server, name)).toBeDisabled();
    await expect.element(toolChoice('Implementer', server, name)).not.toBeChecked();
    await expect.element(toolChoice('Implementer', server, name)).toHaveAccessibleDescription(reason);
  }
  expect(texts(serverGroup('Implementer', 'sentry').element(), 'code')).toEqual(['get_issue', 'resolve_issue', 'search_events']);
  await expect.element(toolChoice('Implementer', 'sentry', 'get_issue')).toBeEnabled();
  await expect.element(toolChoice('Implementer', 'sentry', 'get_issue')).not.toHaveAttribute('aria-describedby');
  await expect.element(toolChoice('Implementer', 'relocated', 'lookup')).toHaveAccessibleName('lookup declared');
  for (const [server, name] of [['docs', 'search_docs'], ['sentry', 'search_events']] as const) {
    await expect.element(toolChoice('Implementer', server, name)).toBeChecked();
    await expect.element(toolChoice('Implementer', server, name)).toBeEnabled();
    await expect.element(toolChoice('Implementer', server, name)).not.toHaveAttribute('aria-describedby');
  }
  await selectRole('Reviewer');
  await expect.element(toolChoice('Reviewer', 'docs', 'search_docs')).toBeDisabled();
  await expect.element(toolChoice('Reviewer', 'docs', 'search_docs')).toHaveAccessibleDescription('Set its secrets first');

  await selectRole('Implementer');
  await toolChoice('Implementer', 'docs', 'search_docs').click();
  await expect.element(toolChoice('Implementer', 'docs', 'search_docs')).not.toBeChecked();
  await expect.element(toolChoice('Implementer', 'docs', 'search_docs')).toBeEnabled();
  await toolChoice('Implementer', 'docs', 'search_docs').click();
  await toolChoice('Implementer', 'sentry', 'search_events').click();
  await toolChoice('Implementer', 'sentry', 'get_issue').click();
  await save();
  await vi.waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0]?.roles.implementer.tools)
    .toEqual([factoryTool('get_run_context'), { serverId: 'docs-id', name: 'search_docs' }, sentryTool('get_issue')]);
});

it('keeps the declared tools of a server that was never listed selectable after its address changes', async () => {
  const lan = detail(row('lan-docs', { target: 'https://docs2.lan', latestVersion: 2, tools: { count: 1, source: 'declared' } }), [
    remote(2, 'https://docs2.lan', { declaredTools: [{ name: 'search_docs' }] }), remote(1, 'https://docs.lan'),
  ]);
  const puts: DefaultLoadouts[] = [];
  serve({
    ...stores({ servers: [factory, lan] }),
    [`PUT ${loadoutsUrl}`]: (body) => {
      puts.push(body as DefaultLoadouts);
      return json({ ...body as DefaultLoadouts, version: 4 });
    },
  });
  mountSetup();
  await selectRole('Implementer');
  const searchDocs = toolChoice('Implementer', 'lan-docs', 'search_docs');
  await expect.element(searchDocs).toBeEnabled();
  await expect.element(searchDocs).not.toHaveAttribute('aria-describedby');
  await expect.element(searchDocs).toHaveAccessibleName('search_docs declared');
  await searchDocs.click();
  await save();
  await vi.waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0]?.roles.implementer.tools).toEqual([factoryTool('get_run_context'), { serverId: 'lan-docs-id', name: 'search_docs' }]);
});

it('offers the listed and declared tools of every active server, reading every page', async () => {
  const hybrid = detail(row('hybrid', { target: 'https://hybrid.example' }), [
    remote(1, 'https://hybrid.example', { declaredTools: [{ name: 'search' }, { name: 'notes', description: 'Takes notes' }] }),
  ], { acceptedListing: listing([tool('fetch', { hiddenCharacters: 2 }), tool('search')]) });
  const flagged = { ...conventions, hiddenCharacters: 1 };
  serve({
    ...stores({ servers: [factory, hybrid] }),
    'GET /api/settings/skills': () => json({ items: [plannerSkill, implementerSkill, visualEvidenceSkill], nextCursor: 'skills 2' }),
    'GET /api/settings/skills?cursor=skills+2': () => json({ items: [reviewerSkill, mergerSkill, flagged], nextCursor: null }),
    'GET /api/settings/mcp-servers': () => json({ items: [factory.server], nextCursor: 'servers-2' }),
    'GET /api/settings/mcp-servers?cursor=servers-2': () => json({ items: [hybrid.server], nextCursor: null }),
  });
  mountSetup();
  await selectRole('Implementer');
  await expect.element(toolChoice('Implementer', 'hybrid', 'fetch')).toHaveAccessibleName('fetch listed 2 hidden characters');
  await expect.element(toolChoice('Implementer', 'hybrid', 'notes')).toHaveAccessibleName('notes declared');
  await expect.element(toolChoice('Implementer', 'hybrid', 'search')).toHaveAccessibleName('search listed');
  expect(texts(serverGroup('Implementer', 'hybrid').element(), 'code')).toEqual(['fetch', 'notes', 'search']);
  await expect.element(choice('Implementer', 'repo-conventions')).toHaveAccessibleName('repo-conventions v4 1 hidden character');
  expect(texts(roleGroup('Implementer').getByRole('group', { name: 'Skills', exact: true }).element(), 'label'))
    .toEqual([
      'factory-planner v2 built-in', 'factory-implementer v2 built-in', 'factory-visual-evidence v2 built-in',
      'factory-reviewer v2 built-in', 'factory-merger v2 built-in',
      'repo-conventions v4 1 hidden character',
    ]);
});

it('explains a refused save with a sentence for each field', async () => {
  const recordLog = await enableTelemetryLogSpy();
  const replies = [
    () => problem(422, 'INVALID_LOADOUT', { fields: [
      { field: 'roles.implementer.skills[2]', code: 'SKILL_ARCHIVED' },
      { field: 'roles.implementer.tools[1]', code: 'TOOL_REVIEW_PENDING' },
    ] }),
    () => problem(422, 'REQUIRED_TOOL', { fields: [{ field: 'roles.planner.tools', code: 'SUBMIT_PLAN' }] }),
    () => problem(400, 'INVALID_REQUEST'),
    () => { throw new TypeError('Failed to fetch'); },
  ];
  const puts: unknown[] = [];
  serve({
    ...stores(),
    [`PUT ${loadoutsUrl}`]: (body) => {
      puts.push(body);
      return replies.shift()!();
    },
  });
  const root = mountSetup();
  await selectRole('Implementer');
  await choice('Implementer', 'repo-conventions').click();
  await toolChoice('Implementer', 'sentry', 'get_issue').click();
  const alert = region().getByRole('alert');
  const failedSave = async (attempt: number, text: string) => {
    await vi.waitFor(() => expect([...root.querySelectorAll('.toast[role="alert"]')].at(-1)?.textContent).toContain(text));
    expect(root.querySelector('.toast[role="status"]')).toBeNull();
    expect(recordLog).toHaveBeenCalledTimes(attempt);
    expect(recordLog).toHaveBeenLastCalledWith(expect.objectContaining({
      level: 'error',
      event: 'UI_SETTINGS_SAVE_FAILED',
      attrs: { 'ui.component': 'DefaultLoadouts' },
    }));
    await expect.element(page.getByRole('button', { name: 'Save default loadouts' })).toBeEnabled();
  };
  await save();
  await expect.element(alert).toMatchTextContent(refused);
  expect(texts(alert.element(), 'li')).toEqual([
    'Implementer · repo-conventions: This skill is archived. Restore it in Skills, or untick it.',
    'Implementer · sentry.get_issue: This tool changed. Accept its server\'s new listing first.',
  ]);
  await failedSave(1, refused);
  await save();
  await vi.waitFor(() => expect(texts(alert.element(), 'li')).toEqual(['submit_plan is required for planner.']));
  await expect.element(alert).toMatchTextContent(refused);
  await failedSave(2, refused);
  await save();
  await expect.element(alert).toHaveTextContent(fallback);
  await failedSave(3, fallback);
  await save();
  await vi.waitFor(() => expect(puts).toHaveLength(4));
  await expect.element(alert).toHaveTextContent(fallback);
  await failedSave(4, fallback);
  expect(alert.element().querySelector('li')).toBeNull();
  await expect.element(choice('Implementer', 'repo-conventions')).toBeChecked();
  await expect.element(toolChoice('Implementer', 'sentry', 'get_issue')).toBeChecked();
  expect(puts.every((body) => (body as DefaultLoadouts).version === 3)).toBe(true);
});

it('keeps the rest of the settings working while the loadouts can\'t be read, and retries', async () => {
  let attempts = 0;
  serve({
    ...stores(),
    [`GET ${loadoutsUrl}`]: () => ++attempts === 1 ? problem(503, 'TEMPORARILY_UNAVAILABLE') : json(initial),
  });
  const root = mountSetup();
  const failure = region().getByRole('alert');
  await expect.element(failure).toHaveTextContent('Default loadouts couldn\'t be loaded. Check your session, then try again.');
  const tab = page.getByRole('tab', { name: 'Agentic Runs' });
  await expect.element(tab).toMatchTextContent('Unavailable');
  expect(root.querySelectorAll('[role=alert]')).toHaveLength(1);
  expect(root.querySelector('main a[href="/settings/skills"]')?.textContent).toBe('Skills');
  expect(root.textContent).toContain('Signed in as Owner');
  expect(roleGroup('Planner').query()).toBeNull();
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect.element(choice('Planner', 'submit_plan')).toBeDisabled();
  await expect.element(tab).not.toMatchTextContent('Unavailable');
  expect(failure.query()).toBeNull();
  expect(page.getByRole('button', { name: 'Retry' }).query()).toBeNull();
  expect(attempts).toBe(2);
});

it('says when there is nothing to choose and nothing to resolve', async () => {
  const empty = { skills: [], plugins: [], tools: [] };
  serve(stores({
    skills: [], plugins: [], servers: [], loadouts: { version: 0, roles: { planner: empty, implementer: empty, reviewer: empty } },
    preview: { roles: { planner: rolePreview(), implementer: rolePreview(), reviewer: rolePreview() } },
  }));
  const root = mountSetup();
  await expect.element(roleGroup('Planner').getByText('0 tools', { exact: true })).toBeVisible();
  for (const role of ['Planner', 'Implementer', 'Reviewer'] as const) {
    await selectRole(role);
    await expect.element(roleGroup(role).getByText('No skills to choose from.')).toBeVisible();
    await expect.element(roleGroup(role).getByText('No plugins to choose from.')).toBeVisible();
    await expect.element(roleGroup(role).getByText('No tools to choose from.')).toBeVisible();
  }
  await page.getByRole('button', { name: 'Preview resolved loadouts' }).click();
  await expect.element(page.getByRole('region', { name: 'Resolved loadouts' })).toBeVisible();
  for (const label of ['Planner', 'Implementer', 'Reviewer']) {
    const resolved = resolvedRole(root, label);
    expect(texts(resolved, '.status, .chip')).toEqual(['Ready']);
    expect(['Skills', 'Plugins', 'Tools', 'Secrets'].map((name) => term(resolved, name)?.textContent?.trim()))
      .toEqual(['None', 'None', 'None', 'None']);
  }
});

it('surfaces a failed preview without a save toast and ignores rejections after unmount', async () => {
  let previewReads = 0;
  const pendingPreview = Promise.withResolvers<Response>();
  serve({
    ...stores(),
    [`GET ${previewUrl}`]: () => {
      previewReads += 1;
      if (previewReads === 1) return json(initialPreview);
      if (previewReads === 2) return problem(503, 'TEMPORARILY_UNAVAILABLE');
      return pendingPreview.promise;
    },
  });
  const root = mountSetup();
  await page.getByRole('button', { name: 'Preview resolved loadouts' }).click();
  await expect.element(region().getByRole('alert')).toHaveTextContent(fallback);
  expect(root.querySelector('.toast')).toBeNull();

  await page.getByRole('button', { name: 'Preview resolved loadouts' }).click();
  await vi.waitFor(() => expect(previewReads).toBe(3));
  await cleanup?.();
  cleanup = undefined;
  pendingPreview.reject(new DOMException('aborted', 'AbortError'));
  await pendingPreview.promise.catch(() => {});
});

it('renders per-role plugin picker, saves plugins in PUT /api/copilot/default-loadouts, and displays PLUGIN_ARCHIVED, PLUGIN_MISSING, and LOCAL_MCP_UNSUPPORTED problems', async () => {
  const localDocs = detail(
    row('local-docs', { transport: 'local', target: '["local-docs-mcp"]' }),
    [local('local-docs-mcp', ['read_doc'])],
  );
  const puts: DefaultLoadouts[] = [];
  const loadoutsWithIssues = withRole(
    withRole(initial, 'planner', {
      plugins: ['release-kit-id', 'archived-kit-id', 'missing-kit-id'],
    }),
    'implementer',
    {
      plugins: [],
      tools: [factoryTool('get_run_context'), { serverId: 'local-docs-id', name: 'read_doc' }],
    },
  );
  const previewWithIssues: LoadoutPreview = {
    roles: {
      ...initialPreview.roles,
      planner: rolePreview({
        ready: false,
        skills: [resolvedSkill(plannerSkill)],
        plugins: [
          { pluginId: 'release-kit-id', name: 'release-kit', version: 2, treeHash: 'd'.repeat(64), hiddenCharacters: 0 },
          { pluginId: 'archived-kit-id', name: 'archived-kit', version: 1, treeHash: 'e'.repeat(64), hiddenCharacters: 1 },
          { pluginId: 'missing-kit-id', name: 'missing-kit-id', version: null, treeHash: null, hiddenCharacters: 0 },
        ],
        tools: [required('get_run_context'), required('submit_plan')],
        problems: [
          { code: 'PLUGIN_ARCHIVED', subject: 'archived-kit' },
          { code: 'PLUGIN_MISSING', subject: 'missing-kit-id' },
        ],
      }),
      implementer: rolePreview({
        ready: false,
        skills: [resolvedSkill(implementerSkill)],
        plugins: [],
        tools: [required('get_run_context'), resolvedTool('local-docs', 'read_doc')],
        problems: [
          { code: 'LOCAL_MCP_UNSUPPORTED', subject: 'local-docs' },
        ],
      }),
    },
  };

  serve({
    ...stores({
      plugins: [releaseKit, securityPack],
      servers: [factory, sentry, localDocs],
      loadouts: loadoutsWithIssues,
      preview: previewWithIssues,
    }),
    [`PUT ${loadoutsUrl}`]: (body) => {
      puts.push(body as DefaultLoadouts);
      return json({ ...(body as DefaultLoadouts), version: 4 });
    },
  });
  const root = mountSetup();

  const pluginsGroup = roleGroup('Planner').getByRole('group', { name: 'Plugins', exact: true });
  await expect.element(pluginsGroup).toBeVisible();
  await expect.element(choice('Planner', 'release-kit')).toBeChecked();
  await expect.element(choice('Planner', 'release-kit')).toHaveAccessibleName('release-kit v2');
  await expect.element(choice('Planner', 'security-pack')).not.toBeChecked();
  await expect.element(choice('Planner', 'security-pack')).toHaveAccessibleName('security-pack v1 3 hidden characters');
  await expect.element(choice('Planner', 'archived-kit')).toBeChecked();
  await expect.element(choice('Planner', 'archived-kit')).toHaveAccessibleDescription('Plugin archived-kit is archived.');
  await expect.element(choice('Planner', 'missing-kit-id')).toBeChecked();
  await expect.element(choice('Planner', 'missing-kit-id')).toHaveAccessibleDescription('Plugin missing-kit-id no longer exists.');

  await selectRole('Implementer');
  await expect.element(toolChoice('Implementer', 'local-docs', 'read_doc')).toHaveAccessibleDescription(
    'Local MCP server local-docs is not supported on BYOC.',
  );

  await page.getByRole('button', { name: 'Preview resolved loadouts' }).click();
  await expect.element(page.getByRole('region', { name: 'Resolved loadouts' })).toBeVisible();
  const plannerResolved = resolvedRole(root, 'Planner');
  expect(texts(plannerResolved, '.problems li')).toEqual([
    'Plugin archived-kit is archived.',
    'Plugin missing-kit-id no longer exists.',
  ]);
  expect(entries(term(plannerResolved, 'Plugins'))).toEqual([
    'release-kit v2',
    'archived-kit v1 1 hidden character',
    'missing-kit-id',
  ]);
  const implementerResolved = resolvedRole(root, 'Implementer');
  expect(texts(implementerResolved, '.problems li')).toEqual([
    'Local MCP server local-docs is not supported on BYOC.',
  ]);

  await selectRole('Planner');
  await choice('Planner', 'archived-kit').click();
  await choice('Planner', 'missing-kit-id').click();
  await choice('Planner', 'security-pack').click();
  await save();
  await vi.waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0]?.roles.planner.plugins).toEqual(['release-kit-id', 'security-pack-id']);
});

it('explains refused plugin loadout field errors for PLUGIN_ARCHIVED and PLUGIN_MISSING', async () => {
  const recordLog = await enableTelemetryLogSpy();
  serve({
    ...stores({ plugins: [releaseKit, securityPack] }),
    [`PUT ${loadoutsUrl}`]: () => problem(422, 'INVALID_LOADOUT', {
      fields: [
        { field: 'roles.planner.plugins[0]', code: 'PLUGIN_ARCHIVED' },
        { field: 'roles.planner.plugins[1]', code: 'PLUGIN_MISSING' },
      ],
    }),
  });
  mountSetup();
  await choice('Planner', 'release-kit').click();
  await choice('Planner', 'security-pack').click();
  await save();
  const alert = region().getByRole('alert');
  await expect.element(alert).toMatchTextContent(refused);
  expect(texts(alert.element(), 'li')).toEqual([
    'Planner · release-kit: This plugin is archived. Restore it in Plugins, or untick it.',
    'Planner · security-pack: This plugin no longer exists.',
  ]);
  expect(recordLog).toHaveBeenCalledWith(expect.objectContaining({
    level: 'error',
    event: 'UI_SETTINGS_SAVE_FAILED',
    attrs: { 'ui.component': 'DefaultLoadouts' },
  }));
});

const loadoutCodes = [
  'SKILL_NEEDS_REPAIR', 'PLUGIN_SKILL_NEEDS_REPAIR',
  'SKILL_UNKNOWN', 'SKILL_ARCHIVED', 'PLUGIN_MISSING', 'PLUGIN_ARCHIVED', 'SERVER_UNKNOWN', 'SERVER_ARCHIVED',
  'TOOL_UNKNOWN', 'TOOL_ROLE_MISMATCH', 'SERVER_INCOMPLETE', 'TOOL_REVIEW_PENDING', 'LISTING_NEEDED',
];

it('formats all loadout field problem codes, fallback positions, required tools, and hidden-character labels', () => {
  const sentLoadouts = {
    roles: {
      implementer: {
        skills: ['factory-implementer', 'repo-conventions'],
        tools: ['software-factory.get_run_context', 'sentry.get_issue'],
      },
    },
  };
  for (const code of loadoutCodes) {
    const message = fieldMessage({ field: 'roles.implementer.tools[1]', code }, sentLoadouts);
    expect(message).toMatch(/^Implementer · sentry\.get_issue: \S.*\.$/);
    expect(message).not.toContain(code);
  }
  expect(new Set(loadoutCodes.map((code) => fieldMessage({ field: 'roles.planner.skills[0]', code }))).size)
    .toBe(loadoutCodes.length);

  expect(fieldMessage({ field: 'roles.implementer.tools[2]', code: 'TOOL_UNKNOWN' }, sentLoadouts))
    .toBe('Implementer · tool 3: Its server no longer lists or declares this tool.');
  expect(fieldMessage({ field: 'roles.reviewer.skills[0]', code: 'SKILL_UNKNOWN' }, sentLoadouts))
    .toBe('Reviewer · skill 1: This skill no longer exists.');
  expect(fieldMessage({ field: 'roles.planner.tools[0]', code: 'SOMETHING_NEW' }))
    .toBe('Planner · tool 1: SOMETHING_NEW');
  expect(fieldMessage({ field: 'other', code: 'SOMETHING_NEW' })).toBe('SOMETHING_NEW');
  expect(fieldMessage({ field: 'roles.planner.tools', code: 'SUBMIT_PLAN' }))
    .toBe('submit_plan is required for planner.');
  expect(hiddenCharactersLabel(1)).toBe('1 hidden character');
  expect(hiddenCharactersLabel(4)).toBe('4 hidden characters');
});
