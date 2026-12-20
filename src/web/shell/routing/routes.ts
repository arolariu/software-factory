import { OPAQUE_ID_PATTERN } from '../../../shared/core/constants.js';
import type { IconName } from '../ui/icons.js';

/** Identifier for every top-level portal page resolved by {@link routeOf}. */
export type PageId =
  | 'overview' | 'runs' | 'run-detail' | 'issues' | 'brainstorming' | 'brainstorm-detail' | 'pull-requests' | 'insights'
  | 'workbench' | 'active-sessions' | 'information' | 'jobs' | 'agents' | 'plugins' | 'settings' | 'skills' | 'mcp-servers' | 'runners' | 'not-found';

/** Identifier for every navigation link rendered in the left rail. */
export type RailId = 'overview' | 'runs' | 'issues' | 'brainstorming' | 'pull-requests' | 'insights' | 'information' | 'jobs' | 'agents' | 'plugins' | 'skills' | 'mcp-servers' | 'runners' | 'settings';

/** Sub-view identifier for `/connections/:connectionId/:view` workbench routes. */
export type WorkbenchView = 'issues' | 'pull-requests' | 'runs';

/** Normalized route descriptor computed from a portal `URL`. */
export interface Route {
  page: PageId;
  rail: RailId | null;
  title: string;                 // the page's h1, and the document title before " · Software Factory"
  scoped: boolean;               // the page narrows by ?repo=
  connectionId: string | null;   // a workbench path's connection, decoded
  view: WorkbenchView | null;    // a workbench path's view
  runId: string | null;          // a /runs/:runId path's run id, decoded
  brainstormId?: string;
}

/** Metadata for a single navigation link in the shell rail. */
export interface RailEntry { id: RailId; label: string; icon: IconName; group: 'work' | 'factory'; parent?: RailId }

/** Scope and connection state used to compute canonical rail `href` targets. */
export interface RailTargets {
  scope: string | null;                                        // a repository ID; null for all repositories
  connections: readonly { id: string; repoId: string }[];
  lastConnectionId: string | null;
}

/** Ordered list of all work and factory navigation items in the portal rail. */
export const railEntries: readonly RailEntry[] = [
  { id: 'overview', label: 'Overview', icon: 'overview', group: 'work' },
  { id: 'runs', label: 'Runs', icon: 'runs', group: 'work' },
  { id: 'issues', label: 'Issues', icon: 'issues', group: 'work' },
  { id: 'brainstorming', label: 'Brainstorming', icon: 'brainstorming', group: 'work', parent: 'issues' },
  { id: 'pull-requests', label: 'Pull requests', icon: 'pull-requests', group: 'work' },
  { id: 'insights', label: 'Insights', icon: 'insights', group: 'work' },
  { id: 'information', label: 'Information', icon: 'information', group: 'factory' },
  { id: 'jobs', label: 'Jobs', icon: 'jobs', group: 'factory' },
  { id: 'agents', label: 'Agents', icon: 'agents', group: 'factory' },
  { id: 'plugins', label: 'Plugins', icon: 'plugins', group: 'factory' },
  { id: 'skills', label: 'Skills', icon: 'skills', group: 'factory' },
  { id: 'mcp-servers', label: 'MCP servers', icon: 'mcp-servers', group: 'factory' },
  { id: 'runners', label: 'Runners', icon: 'runners', group: 'factory' },
  { id: 'settings', label: 'Settings', icon: 'settings', group: 'factory' },
];

/** Canonical `<h1>` and document title prefix for each non-workbench page. */
export const pageTitles: Readonly<Record<Exclude<PageId, 'workbench'>, string>> = {
  overview: 'Overview', runs: 'Runs', 'run-detail': 'Run', issues: 'Issues', 'pull-requests': 'Pull requests',
  brainstorming: 'Brainstorming', 'brainstorm-detail': 'Brainstorm',
  insights: 'Insights', 'active-sessions': 'Active Sessions', information: 'Information', jobs: 'Jobs', settings: 'Settings',
  agents: 'Agents', plugins: 'Plugins', skills: 'Skills', 'mcp-servers': 'MCP servers', runners: 'Runners', 'not-found': 'Page not found',
};

/** Canonical `<h1>` and document title prefix for each workbench sub-view. */
export const viewTitles: Readonly<Record<WorkbenchView, string>> = { issues: 'Issues', 'pull-requests': 'Pull requests', runs: 'Active runs' };

const page = (id: Exclude<PageId, 'workbench'>, rail: RailId | null, scoped = false, runId: string | null = null): Route =>
  ({ page: id, rail, title: pageTitles[id], scoped, connectionId: null, view: null, runId });
const settings = page('settings', 'settings');

/** Tab identifiers inside the Settings page. */
export type SettingsTab = 'connections' | 'agentic' | 'runtimes';

const settingsLinks = new Map<string, SettingsTab | 'shortcuts'>([
  ['connections', 'connections'], ['agentic', 'agentic'], ['crew', 'agentic'], ['loadouts', 'agentic'],
  ['runtimes', 'runtimes'], ['compute', 'runtimes'], ['team-runs', 'runtimes'], ['runners', 'runtimes'],
  ['preferences', 'shortcuts'], ['keyboard-shortcuts', 'shortcuts'],
]);

/** Maps a URL hash fragment on `/settings` to its target {@link SettingsTab} or `'shortcuts'` dialog. */
export function settingsSection(hash: string) {
  return settingsLinks.get(hash.replace(/^#/, '').toLowerCase()) ?? null;
}

const aliases = new Map([
  ['/', '/overview'], ['/statistics', '/insights'], ['/setup', '/settings'],
  ['/settings/jobs', '/jobs'], ['/settings/plugins', '/plugins'],
  ['/settings/factory', '/settings'], ['/settings/copilot', '/settings'], ['/settings/repository', '/settings'],
]);

/** Resolve old links without rewriting the owner's address or creating a history entry. */
export function portalPath(pathname: string) {
  const path = pathname.length > 1 ? pathname.replace(/\/$/, '') : pathname;
  return aliases.get(path) ?? path;
}

export const brainstormingPath = '/issues/brainstorming';
const brainstormDetail = `${brainstormingPath}/[brainstormId=opaque]`;

const pages = new Map<string, Route>([
  ['/overview', page('overview', 'overview', true)],
  ['/runs', page('runs', 'runs', true)],
  ['/issues', page('issues', 'issues', true)],
  [brainstormingPath, page('brainstorming', 'brainstorming', true)],
  ['/pull-requests', page('pull-requests', 'pull-requests', true)],
  ['/insights', page('insights', 'insights', true)],
  ['/active-sessions', page('active-sessions', 'runs', true)],
  ['/information', page('information', 'information')],
  ['/jobs', page('jobs', 'jobs')],
  ['/plugins', page('plugins', 'plugins')],
  ['/settings', settings],
  ['/settings/agents', page('agents', 'agents')],
  ['/settings/skills', page('skills', 'skills')],
  ['/settings/mcp-servers', page('mcp-servers', 'mcp-servers')],
  ['/settings/runners', page('runners', 'runners')],
]);
const notFound = page('not-found', null);
const views = new Map<string, Pick<Route, 'rail'> & { view: WorkbenchView }>([
  ['issues', { view: 'issues', rail: 'issues' }],
  ['tasks', { view: 'issues', rail: 'issues' }],
  ['pull-requests', { view: 'pull-requests', rail: 'pull-requests' }],
  ['runs', { view: 'runs', rail: 'runs' }],
]);
const opaquePattern = new RegExp(OPAQUE_ID_PATTERN);

function decodeOpaque(segment: string): string | null {
  try {
    const id = decodeURIComponent(segment);
    return opaquePattern.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** Describe the route selected by Kit; this does not choose or import a page. */
export function describeRoute(id: string | null, params: Readonly<Record<string, string | undefined>>): Route {
  if (id === '/runs/[runId=opaque]' && params['runId']) return page('run-detail', 'runs', false, params['runId']);
  if (id === brainstormDetail && params['brainstormId']) {
    return { ...page('brainstorm-detail', 'brainstorming'), brainstormId: params['brainstormId'] };
  }
  if (!id?.startsWith('/connections')) return pages.get(id ?? '') ?? notFound;
  const view = views.get(params['view'] ?? 'issues');
  const connectionId = params['connectionId'] ?? null;
  if (!view) return notFound;
  return { page: 'workbench', rail: view.rail, title: viewTitles[view.view], scoped: false, connectionId, view: view.view, runId: null };
}

/** Classify saved addresses and early telemetry before a Kit page is available. */
export function routeOf(url: URL): Route {
  const path = portalPath(url.pathname);
  const [, base, segment, view, extra] = path.split('/');
  if (extra !== undefined) return notFound;
  if (view !== undefined && path.startsWith(`${brainstormingPath}/`)) {
    const brainstormId = decodeOpaque(view);
    return brainstormId ? describeRoute(brainstormDetail, { brainstormId }) : notFound;
  }
  const id = segment === undefined ? undefined : decodeOpaque(segment);
  if (id === null) return notFound;
  if (base === 'runs' && id && view === undefined) return describeRoute('/runs/[runId=opaque]', { runId: id });
  if (base === 'connections') return describeRoute('/connections', { connectionId: id, view });
  return pages.get(path) ?? notFound;
}

/** Keep the active repository when linking to an unfiltered work page. */
export const narrowed = (path: string, scope: string | null) => scope === null ? path : `${path}?repo=${encodeURIComponent(scope)}`;

/** Computes the canonical destination `href` for a rail link given the active repository scope. */
export function railHref(id: RailId, { scope }: RailTargets): string {
  switch (id) {
    case 'overview': return narrowed('/overview', scope);
    case 'runs': return narrowed('/runs', scope);
    case 'issues': return narrowed('/issues', scope);
    case 'brainstorming': return narrowed(brainstormingPath, scope);
    case 'pull-requests': return narrowed('/pull-requests', scope);
    case 'insights': return narrowed('/insights', scope);
    case 'information': return '/information';
    case 'jobs': return '/jobs';
    case 'agents': return '/settings/agents';
    case 'plugins': return '/settings/plugins';
    case 'skills': return '/settings/skills';
    case 'mcp-servers': return '/settings/mcp-servers';
    case 'runners': return '/settings/runners';
    case 'settings': return '/settings';
  }
}

/** Builds an encoded `/connections/:connectionId/:view` path with an optional `?state=` filter. */
export function workbenchHref(connectionId: string, view: WorkbenchView, state?: string): string {
  const path = `/connections/${encodeURIComponent(connectionId)}/${view}`;
  return state === undefined ? path : `${path}?state=${encodeURIComponent(state)}`;
}

/** Extracts the decoded `connectionId` from a stored `factory.last-workbench` path, or `null` if invalid. */
export function lastConnectionOf(saved: string | null): string | null {
  return saved?.startsWith('/connections/') ? routeOf(new URL(saved, location.origin)).connectionId : null;
}

/** Maps a portal `URL` to a low-cardinality route template suitable for telemetry attributes. */
export function routeTemplateOf(url: URL): string {
  const route = routeOf(url);
  switch (route.page) {
    case 'overview': return '/overview';
    case 'runs': return '/runs';
    case 'run-detail': return '/runs/:runId';
    case 'issues': return '/issues';
    case 'brainstorming': return brainstormingPath;
    case 'brainstorm-detail': return `${brainstormingPath}/:brainstormId`;
    case 'pull-requests': return '/pull-requests';
    case 'insights': return '/insights';
    case 'active-sessions': return '/active-sessions';
    case 'information': return '/information';
    case 'jobs': return '/jobs';
    case 'agents': return '/settings/agents';
    case 'plugins': return '/settings/plugins';
    case 'skills': return '/settings/skills';
    case 'mcp-servers': return '/settings/mcp-servers';
    case 'runners': return '/settings/runners';
    case 'settings': return '/settings';
    case 'workbench':
      return route.connectionId !== null
        ? `/connections/:connectionId/${route.view ?? 'issues'}`
        : '/connections';
    case 'not-found': return '/not-found';
  }
}
