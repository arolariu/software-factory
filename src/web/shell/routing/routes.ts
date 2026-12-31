import { OPAQUE_ID_PATTERN } from '../../../shared/core/constants.js';
import type { IconName } from '../ui/icons.js';

/** Identifier for every top-level portal page resolved by {@link routeOf}. */
type PageId =
  | 'overview' | 'runs' | 'run-detail' | 'issues' | 'brainstorming' | 'brainstorm-detail' | 'pull-requests' | 'insights'
  | 'information' | 'repositories' | 'jobs' | 'agents' | 'plugins' | 'settings' | 'skills' | 'mcp-servers' | 'not-found';

/** Identifier for every navigation link rendered in the left rail. */
export type RailId = Exclude<PageId, 'run-detail' | 'brainstorm-detail' | 'not-found'>;

/** Normalized route descriptor computed from a portal `URL`. */
export interface Route {
  page: PageId;
  rail: RailId | null;
  title: string;                 // the page's h1, and the document title before " · Software Factory"
  scoped: boolean;               // the page narrows by ?repo=
  runId: string | null;          // a /runs/:runId path's run id, decoded
  brainstormId?: string;
}

/** Metadata for a single navigation link in the shell rail. */
export interface RailEntry { id: RailId; label: string; icon: IconName; group: 'work' | 'factory'; parent?: RailId }

/** Scope used to compute canonical rail `href` targets. */
export interface RailTargets {
  scope: string | null;          // a repository ID; null for all repositories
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
  { id: 'repositories', label: 'Repositories', icon: 'repositories', group: 'factory' },
  { id: 'jobs', label: 'Jobs', icon: 'jobs', group: 'factory' },
  { id: 'agents', label: 'Agents', icon: 'agents', group: 'factory' },
  { id: 'plugins', label: 'Plugins', icon: 'plugins', group: 'factory' },
  { id: 'skills', label: 'Skills', icon: 'skills', group: 'factory' },
  { id: 'mcp-servers', label: 'MCP servers', icon: 'mcp-servers', group: 'factory' },
  { id: 'settings', label: 'Settings', icon: 'settings', group: 'factory' },
];

/** Canonical `<h1>` and document title prefix for each page. */
export const pageTitles: Readonly<Record<PageId, string>> = {
  overview: 'Overview', runs: 'Runs', 'run-detail': 'Run', issues: 'Issues', 'pull-requests': 'Pull requests',
  brainstorming: 'Brainstorming', 'brainstorm-detail': 'Brainstorm',
  insights: 'Insights', information: 'Information', repositories: 'Repositories', jobs: 'Jobs', settings: 'Settings',
  agents: 'Agents', plugins: 'Plugins', skills: 'Skills', 'mcp-servers': 'MCP servers', 'not-found': 'Page not found',
};

const page = (id: PageId, rail: RailId | null, scoped = false, runId: string | null = null): Route =>
  ({ page: id, rail, title: pageTitles[id], scoped, runId });
const settings = page('settings', 'settings');

/** Tab identifiers inside the Settings page. */
export type SettingsTab = 'connections' | 'agentic' | 'runtimes' | 'desktop';

const settingsLinks = new Map<string, SettingsTab | 'shortcuts'>([
  ['connections', 'connections'], ['agentic', 'agentic'], ['crew', 'agentic'],
  ['runtimes', 'runtimes'], ['compute', 'runtimes'], ['team-runs', 'runtimes'], ['desktop', 'desktop'],
  ['preferences', 'shortcuts'], ['keyboard-shortcuts', 'shortcuts'],
]);

/** Maps a URL hash fragment on `/settings` to its target {@link SettingsTab} or `'shortcuts'` dialog. */
export function settingsSection(hash: string) {
  return settingsLinks.get(hash.replace(/^#/, '').toLowerCase()) ?? null;
}

const aliases = new Map([
  ['/', '/overview'], ['/setup', '/settings'],
  ['/settings/jobs', '/jobs'], ['/settings/plugins', '/plugins'],
  ['/settings/factory', '/settings'], ['/settings/copilot', '/settings'], ['/settings/repository', '/repositories'],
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
  ['/information', page('information', 'information')],
  ['/repositories', page('repositories', 'repositories')],
  ['/jobs', page('jobs', 'jobs')],
  ['/plugins', page('plugins', 'plugins')],
  ['/settings', settings],
  ['/settings/agents', page('agents', 'agents')],
  ['/settings/skills', page('skills', 'skills')],
  ['/settings/mcp-servers', page('mcp-servers', 'mcp-servers')],
]);
const notFound = page('not-found', null);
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
  return pages.get(id ?? '') ?? notFound;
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
  return pages.get(path) ?? notFound;
}

/** Keep the active repository when linking to an unfiltered work page. */
export const narrowed = (path: string, scope: string | null) => scope === null ? path : `${path}?repo=${encodeURIComponent(scope)}`;

export const repositoryHref = (id: string) => `/repositories?connection=${encodeURIComponent(id)}`;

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
    case 'repositories': return '/repositories';
    case 'jobs': return '/jobs';
    case 'agents': return '/settings/agents';
    case 'plugins': return '/settings/plugins';
    case 'skills': return '/settings/skills';
    case 'mcp-servers': return '/settings/mcp-servers';
    case 'settings': return '/settings';
  }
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
    case 'information': return '/information';
    case 'repositories': return '/repositories';
    case 'jobs': return '/jobs';
    case 'agents': return '/settings/agents';
    case 'plugins': return '/settings/plugins';
    case 'skills': return '/settings/skills';
    case 'mcp-servers': return '/settings/mcp-servers';
    case 'settings': return '/settings';
    case 'not-found': return '/not-found';
  }
}
