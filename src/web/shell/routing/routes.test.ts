import { expect, it } from 'vitest';
import { params } from '../../params.js';
import { describeRoute, railEntries, railHref, routeOf, routeTemplateOf, settingsSection, type RailTargets, type Route } from './routes.js';

it('routes old settings links to the current configuration or shortcut dialog', () => {
  for (const hash of ['#crew', '#agentic']) expect(settingsSection(hash)).toBe('agentic');
  for (const hash of ['#compute', '#team-runs', '#runtimes']) expect(settingsSection(hash)).toBe('runtimes');
  for (const hash of ['#preferences', '#keyboard-shortcuts']) expect(settingsSection(hash)).toBe('shortcuts');
  expect(settingsSection('#desktop')).toBe('desktop');
  expect(settingsSection('#unknown')).toBeNull();
});

const route = (page: Route['page'], rail: Route['rail'], title: string, more: Partial<Route> = {}): Route =>
  ({ page, rail, title, scoped: false, runId: null, ...more });
const settings = route('settings', 'settings', 'Settings');
const overview = route('overview', 'overview', 'Overview', { scoped: true });
const insights = route('insights', 'insights', 'Insights', { scoped: true });
const missing = route('not-found', null, 'Page not found');

it('keeps decoded opaque IDs in sync with Kit, without accepting path separators', async () => {
  const id = await params.opaque['~standard'].validate('github:repo.1');
  if (id.issues) throw new Error('Valid ID rejected');
  expect(describeRoute('/runs/[runId=opaque]', { runId: id.value }).runId).toBe('github:repo.1');
  expect((await params.opaque['~standard'].validate('a/b')).issues).toBeDefined();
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
  ['/settings/repository', route('repositories', 'repositories', 'Repositories')],
  ['/repositories', route('repositories', 'repositories', 'Repositories')],
  ['/settings/agents', route('agents', 'agents', 'Agents')],
  ['/settings/skills', route('skills', 'skills', 'Skills')],
  ['/settings/mcp-servers', route('mcp-servers', 'mcp-servers', 'MCP servers')],
  ['/nowhere', missing],
  ['/runs/%E0%A4%A', missing],
  ['/runs/a/b', missing],
  ['/settings/agents/a/b', missing],
] as const)('routes %s', (path, expected) => {
  expect(routeOf(new URL(path, location.origin))).toEqual(expected);
});

const hrefs = (targets: RailTargets) => Object.fromEntries(railEntries.map(({ id }) => [id, railHref(id, targets)]));

it('links each rail entry to its canonical control room route', () => {
  expect(hrefs({ scope: null })).toEqual({
    overview: '/overview', runs: '/runs', issues: '/issues', brainstorming: '/issues/brainstorming',
    'pull-requests': '/pull-requests', insights: '/insights',
    information: '/information', repositories: '/repositories', jobs: '/jobs', agents: '/settings/agents', plugins: '/settings/plugins',
    skills: '/settings/skills', 'mcp-servers': '/settings/mcp-servers', settings: '/settings',
  });
});

it('places Information, Jobs, and Plugins before Skills in the Factory group', () => {
  expect(railEntries.map(({ id, group }) => `${group}:${id}`)).toEqual([
    'work:overview', 'work:runs', 'work:issues', 'work:brainstorming', 'work:pull-requests', 'work:insights',
    'factory:information', 'factory:repositories', 'factory:jobs', 'factory:agents', 'factory:plugins', 'factory:skills', 'factory:mcp-servers', 'factory:settings',
  ]);
});

it('follows the scope on every scope-aware rail entry', () => {
  const targets = { scope: 'rb' };
  expect(railHref('overview', targets)).toBe('/overview?repo=rb');
  expect(railHref('issues', targets)).toBe('/issues?repo=rb');
  expect(railHref('brainstorming', targets)).toBe('/issues/brainstorming?repo=rb');
  expect(railHref('pull-requests', targets)).toBe('/pull-requests?repo=rb');
  expect(railHref('runs', targets)).toBe('/runs?repo=rb');
  expect(railHref('insights', targets)).toBe('/insights?repo=rb');
  expect(railHref('information', targets)).toBe('/information');
  expect(railHref('repositories', targets)).toBe('/repositories');
  expect(routeTemplateOf(new URL('/settings/repository?connection=private#information', location.origin))).toBe('/repositories');
  expect(railHref('runs', { scope: 'github:9' })).toBe('/runs?repo=github%3A9');
});

it('keeps repository scope and private session IDs out of nested navigation telemetry', () => {
  const library = new URL('/issues/brainstorming?repo=private', location.origin);
  expect(routeTemplateOf(library)).toBe('/issues/brainstorming');
  expect(routeTemplateOf(new URL('/issues/brainstorming/board.1', library))).toBe('/issues/brainstorming/:brainstormId');
});

it.each(['/active-sessions', '/statistics', '/connections', '/connections/c1', '/connections/c1/runs', '/connections/c1/tasks'])(
  'treats retired %s as an unknown page', (path) => {
    const url = new URL(path, 'https://factory.example');
    expect(routeOf(url).page).toBe('not-found');
    expect(routeTemplateOf(url)).toBe('/not-found');
  });
