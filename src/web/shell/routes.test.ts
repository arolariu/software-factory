import { expect, it } from 'vitest';
import { lastConnectionOf, railEntries, railHref, routeOf, workbenchHref, type RailTargets, type Route } from './routes.js';

const route = (page: Route['page'], rail: Route['rail'], title: string, more: Partial<Route> = {}): Route =>
  ({ page, rail, title, scoped: false, connectionId: null, view: null, ...more });
const issues = (connectionId: string | null = null) => route('workbench', 'issues', 'Issues', { connectionId, view: 'issues' });
const settings = route('settings', 'settings', 'Settings');
const missing = route('not-found', null, 'Page not found');

it.each([
  ['/', issues()],
  ['/connections', issues()],
  ['/connections/r.1', issues('r.1')],
  ['/connections/r.1/issues', issues('r.1')],
  ['/connections/r.1/tasks', issues('r.1')],
  ['/connections/github%3A123/issues', issues('github:123')],
  ['/connections/r.1/pull-requests?state=active', route('workbench', 'pull-requests', 'Pull requests', { connectionId: 'r.1', view: 'pull-requests' })],
  ['/connections/r.1/runs?run=x', route('workbench', 'runs', 'Active runs', { connectionId: 'r.1', view: 'runs' })],
  ['/active-sessions', route('active-sessions', 'runs', 'Active Sessions', { scoped: true })],
  ['/statistics', route('statistics', 'insights', 'Statistics', { scoped: true })],
  ['/setup', settings],
  ['/settings', settings],
  ['/settings/', settings],
  ['/settings/factory', settings],
  ['/settings/copilot', settings],
  ['/settings/repository', settings],
  ['/overview', route('overview', 'overview', 'Overview')],
  ['/settings/skills', route('skills', 'skills', 'Skills')],
  ['/settings/mcp-servers', route('mcp-servers', 'mcp-servers', 'MCP servers')],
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

it('links each rail entry, opening the workbench on the connection it showed last', () => {
  expect(hrefs({ scope: null, connections, lastConnectionId: 'b:1' })).toEqual({
    overview: '/overview', runs: '/active-sessions', issues: '/connections/b%3A1/issues?state=open',
    'pull-requests': '/connections/b%3A1/pull-requests?state=active', insights: '/statistics',
    skills: '/settings/skills', 'mcp-servers': '/settings/mcp-servers', settings: '/settings',
  });
});

it('opens the first connection when the last one is gone, and / without connections', () => {
  expect(railHref('issues', { scope: null, connections, lastConnectionId: 'gone' })).toBe('/connections/a/issues?state=open');
  expect(railHref('issues', { scope: null, connections: [], lastConnectionId: 'a' })).toBe('/');
  expect(railHref('pull-requests', { scope: null, connections: [], lastConnectionId: null })).toBe('/');
});

it('follows the scope', () => {
  const targets = { scope: 'rb', connections, lastConnectionId: 'a' };
  expect(railHref('issues', targets)).toBe('/connections/b%3A1/issues?state=open');
  expect(railHref('runs', targets)).toBe('/active-sessions?repo=rb');
  expect(railHref('insights', targets)).toBe('/statistics?repo=rb');
  expect(railHref('runs', { ...targets, scope: 'github:9' })).toBe('/active-sessions?repo=github%3A9');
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
