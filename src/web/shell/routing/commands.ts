import { repositoryLabel } from '../../../shared/core/repository-label.js';
import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
import { railEntries, type RailId } from './routes.js';
import type { PulseRunItem } from '../shell-pulse.svelte.js';
import type { DesktopPlatform } from '../desktop.js';
import { desktopCommands, type DesktopCommand } from '../ui/desktop-keys.js';
import { goTargets, singleKeyLabel } from '../ui/keys.js';
import type { ShortcutMode } from '../ui/preferences.svelte.js';

/** Discriminated action executed when an entry in the command palette is selected. */
type CommandAction =
  | { kind: 'navigate'; href: string }
  | { kind: 'scope'; repoId: string | null }
  | { kind: 'check-access'; connectionId: string }
  | { kind: 'toggle-rail' }
  | { kind: 'shortcuts' }
  | { kind: 'check-updates' }
  | { kind: 'desktop'; command: DesktopCommand };

/** Searchable command entry displayed inside `CommandPalette`. */
export interface Command {
  id: string;
  group: 'Pages' | 'Repositories' | 'Actions' | 'Needs You' | 'Runs' | 'Settings sections';
  shortcut?: string | null;
  label: string;
  detail: string | null;
  keywords: string;
  action: CommandAction;
}

const pageKeywords: Partial<Record<RailId, string>> = {
  runs: 'active sessions',
  insights: 'statistics',
  repositories: 'repository connections access reconnect disconnect artifact branch local copy cache information index classic git',
  jobs: 'scheduled cron recurring sessions',
  agents: 'planner implementer reviewer merger custom agent definitions',
  plugins: 'packages zip agents skills mcp',
  settings: 'setup connections copilot account',
};

const desktopKeywords: Partial<Record<DesktopCommand, string>> = {
  reload: 'refresh', find: 'search', 'zoom-in': 'larger bigger', 'zoom-out': 'smaller', 'zoom-reset': 'zoom 100%', quit: 'exit close',
};

/** Builds the ordered list of page, repository-scope, and action commands for the command palette. */
export function buildCommands({ hrefs, connections, scope, activeRuns, nextDecision, railCollapsed, mode = 'on', platform = null, updates = false }: {
  hrefs: Record<RailId, string>;
  connections: readonly ConnectionItemDto[] | null;
  scope: string | null;
  activeRuns?: readonly PulseRunItem[];
  nextDecision?: PulseRunItem | undefined;
  railCollapsed?: boolean | undefined;
  mode?: ShortcutMode;
  /** The system of the desktop app, or null in a browser. */
  platform?: DesktopPlatform | null;
  /** Whether the owner can ask for an update check. */
  updates?: boolean;
}): Command[] {
  const keycaps = new Map(Object.entries(goTargets).map(([code, id]) =>
    [id, `${singleKeyLabel('G', mode)} ${singleKeyLabel(code.slice(3), mode)}`]));
  const pages: Command[] = railEntries.map(({ id, label }) => ({
    id: `page:${id}`,
    group: 'Pages',
    label,
    detail: null,
    keywords: pageKeywords[id] ?? '',
    shortcut: mode === 'off' ? null : keycaps.get(id) ?? null,
    action: { kind: 'navigate', href: hrefs[id] },
  }));
  const listed = connections ?? [];
  const currentRepo = listed.some((connection) => connection.repoId === scope) ? scope : null;
  const repositories: Command[] = [
    {
      id: 'scope:all',
      group: 'Repositories',
      label: 'All repositories',
      detail: currentRepo === null ? 'Current' : null,
      keywords: '',
      action: { kind: 'scope', repoId: null },
    },
    ...listed.map((connection) => ({
      id: `scope:${connection.id}`,
      group: 'Repositories' as const,
      label: repositoryLabel(connection),
      detail: currentRepo === connection.repoId ? 'Current' : null,
      keywords: connection.name,
      action: { kind: 'scope' as const, repoId: connection.repoId },
    })),
  ];
  const actions: Command[] = [
    ...listed
      .filter((connection) => connection.access === 'unchecked')
      .map((connection) => ({
        id: `check:${connection.id}`,
        group: 'Actions' as const,
        label: `Check access to ${repositoryLabel(connection)}`,
        detail: null,
        keywords: connection.name,
        action: { kind: 'check-access' as const, connectionId: connection.id },
      })),
    {
      id: 'connect',
      group: 'Actions',
      label: 'Connect a repository',
      detail: null,
      keywords: 'settings',
      action: { kind: 'navigate', href: '/repositories#connect' },
    },
    {
      id: 'shortcuts',
      group: 'Actions',
      label: 'Keyboard shortcuts',
      detail: null,
      keywords: 'keys help',
      action: { kind: 'shortcuts' },
    },
  ];
  const runs: Command[] = (activeRuns ?? []).map((run) => ({
    id: `run:${run.runId}`, label: `#${run.workItemKey} ${run.title} · ${run.repoName}`,
    group: run.decisionLabel || run.since ? 'Needs You' : 'Runs', detail: run.decisionLabel,
    keywords: run.decisionLabel ?? '', action: { kind: 'navigate', href: run.href },
  }));
  if (activeRuns) {
    const add = (id: string, label: string, href: string, group: Command['group'] = 'Actions') =>
      actions.push({ id, group, label, detail: null, keywords: '', action: { kind: 'navigate', href } });
    add('new', 'New work item', `/issues?new=1${scope ? `&repo=${encodeURIComponent(scope)}` : ''}`);
    if (nextDecision) add('next', 'Open next decision', nextDecision.href);
    if (railCollapsed !== undefined) actions.push({
      id: 'rail', label: 'Toggle navigation rail', group: 'Actions', keywords: 'sidebar',
      detail: railCollapsed ? 'Expand' : 'Collapse', action: { kind: 'toggle-rail' },
    });
    add('connections', 'Connections', '/settings#connections', 'Settings sections');
    add('agentic', 'Agentic Runs', '/settings#agentic', 'Settings sections');
    add('runtimes', 'Managed Runtimes', '/settings#runtimes', 'Settings sections');
    if (platform) add('desktop', 'Desktop', '/settings#desktop', 'Settings sections');
  }
  // The routes are for the owner.
  if (updates) actions.push({
    id: 'check-updates', group: 'Actions', label: 'Check for updates', detail: null, keywords: 'upgrade new version release',
    action: { kind: 'check-updates' },
  });
  // They work before sign-in too. On Windows only the key opens WebView2's find box.
  for (const { command, label, keys } of platform ? desktopCommands(platform) : []) {
    if (command === 'find' && platform === 'windows') continue;
    actions.push({
      id: `desktop:${command}`, group: 'Actions', label, detail: null, shortcut: keys,
      keywords: desktopKeywords[command] ?? '', action: { kind: 'desktop', command },
    });
  }
  return [...pages, ...repositories, ...runs, ...actions];
}

const searchScopes: { prefix: string; groups: Command['group'][] }[] = [
  { prefix: 'run:', groups: ['Runs', 'Needs You'] },
  { prefix: 'repo:', groups: ['Repositories'] },
  { prefix: '>', groups: ['Actions'] },
];

/** Apply one optional leading scope before ranking by label prefix, word prefix and keywords. */
export function matchCommands(commands: readonly Command[], query: string): Command[] {
  const normalized = query.trim().toLowerCase();
  const scope = searchScopes.find(({ prefix }) => normalized.startsWith(prefix));
  const eligible = scope ? commands.filter(({ group }) => scope.groups.includes(group)) : commands;
  const trimmed = scope ? normalized.slice(scope.prefix.length).trimStart() : normalized;
  if (!trimmed) return [...eligible];
  const terms = trimmed.split(/\s+/);
  const first = terms[0]!;
  const score = (command: Command): number | null => {
    const label = command.label.toLowerCase();
    const text = `${label} ${command.keywords.toLowerCase()}`;
    if (!terms.every((term) => text.includes(term))) return null;
    if (label.startsWith(trimmed)) return 0;
    if (label.split(/[\s/._-]+/).some((word) => word.startsWith(first))) return 1;
    return 2;
  };
  return eligible
    .map((command, index) => ({ command, index, rank: score(command) }))
    .filter((entry): entry is { command: Command; index: number; rank: number } => entry.rank !== null)
    .toSorted((left, right) => left.rank - right.rank || left.index - right.index)
    .map(({ command }) => command);
}
