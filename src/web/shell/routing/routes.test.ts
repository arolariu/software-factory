import { expect, it } from 'vitest';
import { params } from '../../params.js';
import { describeRoute, lastConnectionOf, railEntries, railHref, routeOf, routeTemplateOf, settingsSection, workbenchHref, type RailTargets, type Route } from './routes.js';

it('routes old settings links to the current configuration or shortcut dialog', () => {
  for (const hash of ['#crew', '#loadouts', '#agentic']) expect(settingsSection(hash)).toBe('agentic');
  for (const hash of ['#compute', '#team-runs', '#runners', '#runtimes']) expect(settingsSection(hash)).toBe('runtimes');
  for (const hash of ['#preferences', '#keyboard-shortcuts']) expect(settingsSection(hash)).toBe('shortcuts');
  expect(settingsSection('#unknown')).toBeNull();
});

const route = (page: Route['page'], rail: Route['rail'], title: string, more: Partial<Route> = {}): Route =>
  ({ page, rail, title, scoped: false, connectionId: null, view: null, runId: null, ...more });
const issues = (connectionId: string | null = null) => route('workbench', 'issues', 'Issues', { connectionId, view: 'issues' });
const settings = route('settings', 'settings', 'Settings');
const overview = route('overview', 'overview', 'Overview', { scoped: true });
const insights = route('insights', 'insights', 'Insights', { scoped: true });
const missing = route('not-found', null, 'Page not found');

it('keeps decoded connection IDs and workbench aliases in sync with Kit, without accepting path separators', async () => {
  const id = await params.opaque['~standard'].validate('github:repo.1');
  if (id.issues) throw new Error('Valid connection rejected');
  for (const tab of ['tasks', 'issues', 'pull-requests', 'runs']) {
    const view = await params.workbench['~standard'].validate(tab);
    if (view.issues) throw new Error('Valid workbench view rejected');
    const selected = describeRoute('/connections/[connectionId=opaque]/[view=workbench]', {
      connectionId: id.value, view: view.value,
    });
    expect(selected.connectionId).toBe('github:repo.1');
    expect(selected.view).toBe(tab === 'tasks' ? 'issues' : tab);
  }
  expect((await params.opaque['~standard'].validate('a/b')).issues).toBeDefined();
  expect((await params.workbench['~standard'].validate('settings')).issues).toBeDefined();
  expect(describeRoute(null, {})).toEqual(missing);
  expect(describeRoute('/runs/[runId=opaque]', {})).toEqual(missing);
});

it('leaves reserved server addresses out of the portal fallback, without swallowing similar page names', async () => {
  for (const name of ['api', 'AUTH/callback', 'assets/missing.js', 'healthz']) {
    expect((await params.portal['~standard'].validate(name)).issues).toBeDefined();
  }
  expect(await params.portal['~standard'].validate('api-notes')).toEqual({ value: 'api-notes' });
});

it.each([
  ['/', overview],
  ['/overview', overview],
  ['/runs', route('runs', 'runs', 'Runs', { scoped: true })],
  ['/runs/run-1', route('run-detail', 'runs', 'Run', { runId: 'run-1' })],
  ['/runs/run%2Fbad', missing],
  ['/issues', route('issues', 'issues', 'Issues', { scoped: true })],
  ['/issues/brainstorming/', route('brainstorming', 'brainstorming', 'Brainstorming', { scoped: true })],
  ['/issues/brainstorming/board%3A3', route('brainstorm-detail', 'brainstorming', 'Brainstorm', { brainstormId: 'board:3' })],
  ['/issues/brainstorming/one%2Ftwo', missing],
  ['/issues/brainstorming/one/two', missing],
  ['/brainstorming', missing],
  ['/brainstorming/board', missing],
  ['/pull-requests', route('pull-requests', 'pull-requests', 'Pull requests', { scoped: true })],
  ['/insights', insights],
  ['/statistics', insights],
  ['/connections', issues()],
  ['/connections/r.1', issues('r.1')],
  ['/connections/r.1/issues', issues('r.1')],
  ['/connections/r.1/tasks', issues('r.1')],
  ['/connections/github%3A123/issues', issues('github:123')],
  ['/connections/r.1/pull-requests?state=active', route('workbench', 'pull-requests', 'Pull requests', { connectionId: 'r.1', view: 'pull-requests' })],
  ['/connections/r.1/runs?run=x', route('workbench', 'runs', 'Active runs', { connectionId: 'r.1', view: 'runs' })],
  ['/active-sessions', route('active-sessions', 'runs', 'Active Sessions', { scoped: true })],
  ['/information', route('information', 'information', 'Information')],
  ['/information/', route('information', 'information', 'Information')],
  ['/jobs', route('jobs', 'jobs', 'Jobs')],
  ['/settings/jobs', route('jobs', 'jobs', 'Jobs')],
  ['/plugins', route('plugins', 'plugins', 'Plugins')],
  ['/settings/plugins', route('plugins', 'plugins', 'Plugins')],
  ['/setup', settings],
  ['/settings', settings],
  ['/settings/', settings],
  ['/settings/factory', settings],
  ['/settings/copilot', settings],
  ['/settings/repository', settings],
  ['/settings/agents', route('agents', 'agents', 'Agents')],
  ['/settings/skills', route('skills', 'skills', 'Skills')],
  ['/settings/mcp-servers', route('mcp-servers', 'mcp-servers', 'MCP servers')],
  ['/settings/runners', route('runners', 'runners', 'Runners')],
  ['/nowhere', missing],
  ['/connections/%E0%A4%A/issues', missing],
  ['/connections/github%2F123/issues', missing],
  ['/connections/a/b/c', missing],
  ['/connections/a/settings', missing],
] as const)('routes %s', (path, expected) => {
  expect(routeOf(new URL(path, location.origin))).toEqual(expected);
});

const connections = [{ id: 'a', repoId: 'ra' }, { id: 'b:1', repoId: 'rb' }];
const hrefs = (targets: RailTargets) => Object.fromEntries(railEntries.map(({ id }) => [id, railHref(id, targets)]));

it('links each rail entry to its canonical control room route', () => {
  expect(hrefs({ scope: null, connections, lastConnectionId: 'b:1' })).toEqual({
    overview: '/overview', runs: '/runs', issues: '/issues', brainstorming: '/issues/brainstorming',
    'pull-requests': '/pull-requests', insights: '/insights',
    information: '/information', jobs: '/jobs', agents: '/settings/agents', plugins: '/settings/plugins',
    skills: '/settings/skills', 'mcp-servers': '/settings/mcp-servers', runners: '/settings/runners', settings: '/settings',
  });
});

it('places Information, Jobs, and Plugins before Skills in the Factory group', () => {
  expect(railEntries.map(({ id, group }) => `${group}:${id}`)).toEqual([
    'work:overview', 'work:runs', 'work:issues', 'work:brainstorming', 'work:pull-requests', 'work:insights',
    'factory:information', 'factory:jobs', 'factory:agents', 'factory:plugins', 'factory:skills', 'factory:mcp-servers', 'factory:runners', 'factory:settings',
  ]);
});

it('follows the scope on every scope-aware rail entry', () => {
  const targets = { scope: 'rb', connections, lastConnectionId: 'a' };
  expect(railHref('overview', targets)).toBe('/overview?repo=rb');
  expect(railHref('issues', targets)).toBe('/issues?repo=rb');
  expect(railHref('brainstorming', targets)).toBe('/issues/brainstorming?repo=rb');
  expect(railHref('pull-requests', targets)).toBe('/pull-requests?repo=rb');
  expect(railHref('runs', targets)).toBe('/runs?repo=rb');
  expect(railHref('insights', targets)).toBe('/insights?repo=rb');
  expect(railHref('information', targets)).toBe('/information');
  expect(railHref('runs', { ...targets, scope: 'github:9' })).toBe('/runs?repo=github%3A9');
});

it('keeps repository scope and private session IDs out of nested navigation telemetry', () => {
  const library = new URL('/issues/brainstorming?repo=private', location.origin);
  expect(routeTemplateOf(library)).toBe('/issues/brainstorming');
  expect(routeTemplateOf(new URL('/issues/brainstorming/board.1', library))).toBe('/issues/brainstorming/:brainstormId');
});

it('builds a workbench path with the connection encoded, and the state when given', () => {
  expect(workbenchHref('github:123', 'runs')).toBe('/connections/github%3A123/runs');
  expect(workbenchHref('r.1', 'issues', 'closed')).toBe('/connections/r.1/issues?state=closed');
});

it.each([
  ['/connections/github%3A123/pull-requests?state=active', 'github:123'],
  ['/connections/github:123/issues?state=open', 'github:123'],
  ['/connections/github%2F123/issues', null],
  ['/statistics', null],
  [null, null],
] as const)('reads the workbench connection saved as %s', (saved, connectionId) => {
  expect(lastConnectionOf(saved)).toBe(connectionId);
});
