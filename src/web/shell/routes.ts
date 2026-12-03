import { opaqueIdSegment } from '../../shared/api/opaque-id.js';
import type { IconName } from './icons.js';

export type PageId = 'workbench' | 'active-sessions' | 'statistics' | 'settings' | 'overview' | 'skills' | 'mcp-servers' | 'not-found';
export type RailId = 'overview' | 'runs' | 'issues' | 'pull-requests' | 'insights' | 'skills' | 'mcp-servers' | 'settings';
export type WorkbenchView = 'issues' | 'pull-requests' | 'runs';

export interface Route {
  page: PageId;
  rail: RailId | null;
  title: string;                 // the page's h1, and the document title before " · Software Factory"
  scoped: boolean;               // the page narrows by ?repo=: true for active-sessions and statistics only
  connectionId: string | null;   // a workbench path's connection, decoded
  view: WorkbenchView | null;    // a workbench path's view
}

export interface RailEntry { id: RailId; label: string; icon: IconName; group: 'work' | 'factory' }

export interface RailTargets {
  scope: string | null;                                        // a repository ID; null for all repositories
  connections: readonly { id: string; repoId: string }[];
  lastConnectionId: string | null;
}

export const railEntries: readonly RailEntry[] = [
  { id: 'overview', label: 'Overview', icon: 'overview', group: 'work' },
  { id: 'runs', label: 'Runs', icon: 'runs', group: 'work' },
  { id: 'issues', label: 'Issues', icon: 'issues', group: 'work' },
  { id: 'pull-requests', label: 'Pull requests', icon: 'pull-requests', group: 'work' },
  { id: 'insights', label: 'Insights', icon: 'insights', group: 'work' },
  { id: 'skills', label: 'Skills', icon: 'skills', group: 'factory' },
  { id: 'mcp-servers', label: 'MCP servers', icon: 'mcp-servers', group: 'factory' },
  { id: 'settings', label: 'Settings', icon: 'settings', group: 'factory' },
];

// Each page's h1, which the document title repeats. The workbench's title is its view's.
export const pageTitles: Readonly<Record<Exclude<PageId, 'workbench'>, string>> = {
  'active-sessions': 'Active Sessions', statistics: 'Statistics', settings: 'Settings', overview: 'Overview',
  skills: 'Skills', 'mcp-servers': 'MCP servers', 'not-found': 'Page not found',
};
export const viewTitles: Readonly<Record<WorkbenchView, string>> = { issues: 'Issues', 'pull-requests': 'Pull requests', runs: 'Active runs' };

const page = (id: Exclude<PageId, 'workbench'>, rail: RailId | null, scoped = false): Route =>
  ({ page: id, rail, title: pageTitles[id], scoped, connectionId: null, view: null });
const settings = page('settings', 'settings');
const pages = new Map<string, Route>([
  ['/active-sessions', page('active-sessions', 'runs', true)],
  ['/statistics', page('statistics', 'insights', true)],
  ['/setup', settings],
  ['/settings', settings],
  ['/settings/factory', settings],
  ['/settings/copilot', settings],
  ['/settings/repository', settings],
  ['/overview', page('overview', 'overview')],
  ['/settings/skills', page('skills', 'skills')],
  ['/settings/mcp-servers', page('mcp-servers', 'mcp-servers')],
]);
const notFound = page('not-found', null);
const views = new Map<string, Pick<Route, 'rail'> & { view: WorkbenchView }>([
  ['issues', { view: 'issues', rail: 'issues' }],
  ['tasks', { view: 'issues', rail: 'issues' }],
  ['pull-requests', { view: 'pull-requests', rail: 'pull-requests' }],
  ['runs', { view: 'runs', rail: 'runs' }],
]);
const workbenchPath = /^\/connections(?:\/([^/]+)(?:\/([^/]+))?)?$/;
const connectionPattern = new RegExp(`^${opaqueIdSegment}$`);

function decodeConnection(segment: string): string | null {
  try {
    const id = decodeURIComponent(segment);
    return connectionPattern.test(id) ? id : null;
  } catch {
    return null;
  }
}

export function routeOf(url: URL): Route {
  const path = url.pathname.length > 1 ? url.pathname.replace(/\/$/, '') : url.pathname;
  const fixed = pages.get(path);
  if (fixed) return { ...fixed };
  const match = path === '/' ? [path] : workbenchPath.exec(path);
  const [, segment, name = 'issues'] = match ?? [];
  const view = match && views.get(name);
  const connectionId = segment === undefined ? null : decodeConnection(segment);
  if (!view || (segment !== undefined && connectionId === null)) return { ...notFound };
  return { page: 'workbench', rail: view.rail, title: viewTitles[view.view], scoped: false, connectionId, view: view.view };
}

const narrowed = (path: string, scope: string | null) => scope === null ? path : `${path}?repo=${encodeURIComponent(scope)}`;

export function railHref(id: RailId, { scope, connections, lastConnectionId }: RailTargets): string {
  switch (id) {
    case 'overview': return '/overview';
    case 'skills': return '/settings/skills';
    case 'mcp-servers': return '/settings/mcp-servers';
    case 'settings': return '/settings';
    case 'runs': return narrowed('/active-sessions', scope);
    case 'insights': return narrowed('/statistics', scope);
    case 'issues':
    case 'pull-requests': {
      const target = connections.find((connection) => connection.repoId === scope)
        ?? connections.find((connection) => connection.id === lastConnectionId) ?? connections[0];
      return target ? workbenchHref(target.id, id, id === 'issues' ? 'open' : 'active') : '/';
    }
  }
}

export function workbenchHref(connectionId: string, view: WorkbenchView, state?: string): string {
  const path = `/connections/${encodeURIComponent(connectionId)}/${view}`;
  return state === undefined ? path : `${path}?state=${encodeURIComponent(state)}`;
}

// The connection of the workbench pane saved in sessionStorage under factory.last-workbench.
export function lastConnectionOf(saved: string | null): string | null {
  return saved?.startsWith('/connections/') ? routeOf(new URL(saved, location.origin)).connectionId : null;
}
