import { expect, it } from 'vitest';
import { buildCommands, matchCommands, type Command } from './commands.js';
import type { RailId } from './routes.js';
import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';

const hrefs: Record<RailId, string> = {
  overview: '/overview', runs: '/runs?repo=ra', issues: '/issues?repo=ra',
  brainstorming: '/issues/brainstorming',
  'pull-requests': '/pull-requests?repo=ra', insights: '/insights?repo=ra',
  information: '/information', jobs: '/jobs', agents: '/settings/agents', plugins: '/settings/plugins', skills: '/settings/skills', 'mcp-servers': '/settings/mcp-servers',
  settings: '/settings', repositories: '/repositories',
};

const catalog: ConnectionItemDto = {
  id: 'a', repoId: 'ra', name: 'catalog-api', provider: 'github', host: 'github.com',
  repositoryUrl: 'https://github.com/contoso/catalog-api', accountLabel: 'me', state: 'connected', access: 'unchecked',
};
const portal: ConnectionItemDto = {
  ...catalog, id: 'b:1', repoId: 'rb', name: 'web-portal', repositoryUrl: 'https://github.com/contoso/web-portal', access: 'checked',
};

it('builds pages, repositories, and actions in order, marking the current scope and unchecked repositories', () => {
  const commands = buildCommands({ hrefs, connections: [catalog, portal], scope: 'rb' });
  expect(commands.map(({ id, group, detail }) => [id, group, detail])).toEqual([
    ['page:overview', 'Pages', null],
    ['page:runs', 'Pages', null],
    ['page:issues', 'Pages', null],
    ['page:brainstorming', 'Pages', null],
    ['page:pull-requests', 'Pages', null],
    ['page:insights', 'Pages', null],
    ['page:information', 'Pages', null],
    ['page:repositories', 'Pages', null],
    ['page:jobs', 'Pages', null],
    ['page:agents', 'Pages', null],
    ['page:plugins', 'Pages', null],
    ['page:skills', 'Pages', null],
    ['page:mcp-servers', 'Pages', null],
    ['page:settings', 'Pages', null],
    ['scope:all', 'Repositories', null],
    ['scope:a', 'Repositories', null],
    ['scope:b:1', 'Repositories', 'Current'],
    ['check:a', 'Actions', null],
    ['connect', 'Actions', null],
    ['shortcuts', 'Actions', null],
  ]);

  const underAll = buildCommands({ hrefs, connections: null, scope: null });
  expect(underAll.find(({ id }) => id === 'scope:all')?.detail).toBe('Current');
  expect(underAll.filter(({ group }) => group === 'Actions').map(({ id }) => id)).toEqual(['connect', 'shortcuts']);
});

it('navigates to the next decision and settings without running any writes', () => {
  const run = { runId: 'run1', repoId: 'ra', repoName: 'catalog', title: 'Sync data', state: 'working' as const,
    workItemKey: '24', decisionLabel: 'Review', href: '/runs/run1#pending-1' };
  const commands = buildCommands({ hrefs, connections: [catalog], scope: null, activeRuns: [run], nextDecision: run });
  expect(matchCommands(commands, '#24')[0]?.group).toBe('Needs You');
  expect(matchCommands(commands, 'next decision')[0]?.action).toEqual({ kind: 'navigate', href: run.href });
  expect(matchCommands(commands, 'agentic runs')[0]?.action).toEqual({ kind: 'navigate', href: '/settings#agentic' });
  expect(matchCommands(commands, '> connect')[0]?.action).toEqual({ kind: 'navigate', href: '/repositories#connect' });
  expect(matchCommands(commands, 'brainstorm')[0]?.action).toEqual({ kind: 'navigate', href: '/issues/brainstorming' });
});

it('has a command that checks for updates for the owner only', () => {
  const owner = buildCommands({ hrefs, connections: [], scope: null, activeRuns: [], updates: true });
  expect(owner.find(({ id }) => id === 'check-updates')).toMatchObject({
    group: 'Actions', label: 'Check for updates', action: { kind: 'check-updates' },
  });
  expect(matchCommands(owner, 'upgrade')[0]?.id).toBe('check-updates');
  expect(buildCommands({ hrefs, connections: [], scope: null, activeRuns: [] }).some(({ id }) => id === 'check-updates')).toBe(false);
});

it('has the commands of the desktop app only in that app', () => {
  const build = (platform: 'windows' | 'linux' | null) => buildCommands({ hrefs, connections: [], scope: null, activeRuns: [], platform });
  expect(build('windows').find(({ id }) => id === 'desktop')).toMatchObject({ group: 'Settings sections', action: { kind: 'navigate', href: '/settings#desktop' } });
  const own = (platform: 'windows' | 'linux' | null) => build(platform).filter(({ action }) => action.kind === 'desktop').map(({ label }) => label);
  // A script can't open WebView2's own find box.
  expect(own('windows')).toEqual(['Back', 'Forward', 'Reload', 'Zoom in', 'Zoom out', 'Actual size', 'Quit Software Factory']);
  expect(own('linux')).toEqual(['Back', 'Forward', 'Reload', 'Find on this page', 'Zoom in', 'Zoom out', 'Actual size', 'Quit Software Factory']);
  expect(build(null).filter(({ id }) => id.startsWith('desktop'))).toEqual([]);
  expect(matchCommands(build('windows'), 'exit')[0]).toMatchObject({ label: 'Quit Software Factory', action: { kind: 'desktop', command: 'quit' } });
  expect(matchCommands(build('linux'), 'reload')[0]).toMatchObject({ shortcut: 'Ctrl R', group: 'Actions' });
});

it('distinguishes work in progress from owner actions and respects disabled key hints', () => {
  const active = { runId: 'abc', workItemKey: '5', repoId: 'ra', repoName: 'catalog', title: 'Compile', state: 'working' as const,
    decisionLabel: null, href: '/runs/abc' };
  const commands = buildCommands({ hrefs, connections: [catalog], scope: 'ra', railCollapsed: true, mode: 'off',
    activeRuns: [active, { ...active, runId: 'def', title: 'Reconnect', since: '2026-12-01', href: '/runs/def' }] });
  expect(matchCommands(commands, 'compile')[0]?.group).toBe('Runs');
  expect(matchCommands(commands, 'reconnect')[0]?.group).toBe('Needs You');
  expect(matchCommands(commands, 'sidebar')[0]?.detail).toBe('Expand');
  expect(matchCommands(commands, 'new work item')[0]?.action).toEqual({ kind: 'navigate', href: '/issues?new=1&repo=ra' });
  expect(commands.some((item) => item.shortcut)).toBe(false);
});

it('matches and ranks commands by prefix, word prefix, keywords, and order', () => {
  const commands = buildCommands({ hrefs, connections: [catalog, portal], scope: null });
  expect(matchCommands(commands, '   ')).toEqual(commands);
  expect(matchCommands(commands, 'ins')[0]?.id).toBe('page:insights');
  expect(matchCommands(commands, 'web portal').map(({ id }) => id)).toEqual(['scope:b:1']);
  expect(matchCommands(commands, 'statistics').map(({ id }) => id)).toEqual(['page:insights']);
  expect(matchCommands(commands, 'zzz')).toEqual([]);
});

it('prefixes restrict groups before ranking', () => {
  const commands: Command[] = [
    { id: 'run:1', group: 'Runs', label: 'Update catalog', detail: null, keywords: '', action: { kind: 'navigate', href: '/runs/1' } },
    { id: 'scope:a', group: 'Repositories', label: 'Catalog', detail: null, keywords: '', action: { kind: 'scope', repoId: 'ra' } },
    { id: 'run:2', group: 'Needs You', label: 'Catalog', detail: null, keywords: 'review', action: { kind: 'navigate', href: '/runs/2' } },
    { id: 'connect', group: 'Actions', label: 'Connect a repository', detail: null, keywords: 'settings', action: { kind: 'navigate', href: '/settings' } },
    { id: 'page', group: 'Pages', label: 'Catalog run: history', detail: null, keywords: '', action: { kind: 'navigate', href: '/runs' } },
  ];
  const ids = (query: string) => matchCommands(commands, query).map(({ id }) => id);
  expect(ids('>')).toEqual(['connect']);
  expect(ids('  > settings  ')).toEqual(['connect']);
  expect(ids('run:')).toEqual(['run:1', 'run:2']);
  expect(ids('  RUN:  catalog ')).toEqual(['run:2', 'run:1']);
  expect(ids('run:review')).toEqual(['run:2']);
  expect(ids('repo:')).toEqual(['scope:a']);
  expect(ids('repo:catalog')).toEqual(['scope:a']);
  expect(ids('catalog run:')).toEqual(['page']);
  expect(ids('catalog')).toEqual(['scope:a', 'run:2', 'page', 'run:1']);
});
