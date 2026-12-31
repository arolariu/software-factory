import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BrowserIngestRecord } from '../../../shared/core/telemetry-schemas.js';
import { initBrowserTelemetry } from '../telemetry/bootstrap/bootstrap.js';
import { createNavigation, type Navigation } from './navigation.test-helper.js';
import { routeTemplateOf } from './routes.js';
import { createDrafts } from '../context.js';

let originalUrl: string;
let navigation: Navigation;
const confirm = vi.fn<(reasons: readonly string[]) => Promise<boolean>>();
const where = () => `${location.pathname}${location.search}`;

function traverse(delta: number) {
  const popped = new Promise<void>((resolve) => addEventListener('popstate', () => resolve(), { once: true }));
  history.go(delta);
  return popped;
}

const back = () => traverse(-1);

beforeEach(() => {
  originalUrl = location.href;
  history.replaceState(null, '', '/start');
  confirm.mockReset().mockResolvedValue(false);
  navigation = createNavigation(confirm);
});

afterEach(() => {
  navigation.dispose();
  history.replaceState(null, '', originalUrl);
});

it('reports only authorized draft areas, deduplicating live and stored work without reading its contents', () => {
  let signedIn = true;
  const drafts = createDrafts(() => signedIn);
  const repo = drafts.forConnection('a');
  const value = { get text(): never { throw new Error('A draft must stay opaque'); } };
  let editing = true;
  const stop = drafts.watch('Skills', () => editing);
  expect(drafts.areas()).toEqual(['Skills']);
  expect(drafts.hasAny()).toBe(false);
  editing = false;
  expect(drafts.areas()).toEqual([]);
  repo.put('one', value, 'Issues');
  repo.put('two', value, 'Issues');
  repo.watch('Jobs', () => true);
  drafts.put('three', value, 'Agents');
  expect(drafts.areas().slice().sort()).toEqual(['Agents', 'Issues', 'Jobs']);
  repo.drop('one');
  expect(drafts.areas()).toContain('Issues');
  repo.put('two', value);
  expect(drafts.areas()).not.toContain('Issues');
  signedIn = false;
  expect(drafts.areas()).toEqual([]);
  signedIn = true;
  drafts.retireConnection('a');
  repo.put('late', value, 'Runs');
  expect(drafts.areas()).toEqual(['Agents']);
  stop();
  editing = true;
  drafts.drop('three');
  drafts.queues.put('position', value);
  expect(drafts.areas()).toEqual([]);
  drafts.watch('Skills', () => true);
  drafts.retire();
  drafts.forConnection('a').put('late', value, 'Runs');
  expect(drafts.areas()).toEqual([]);
});

it('checks unload and lists pending reasons without prompting or discarding', async () => {
  navigation.dispose();
  const drafts = createDrafts();
  navigation = createNavigation(confirm, () => drafts.queues, () => drafts.areas().length > 0);
  const mayUnload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  drafts.queues.put('position', 123);
  expect(mayUnload()).toBe(true);
  drafts.put('pending', {}, 'Skills');
  expect(mayUnload()).toBe(false);
  await navigation.go('/editing');
  expect(where()).toBe('/editing');
  const discard = vi.fn();
  navigation.guardLeave(() => true, discard);
  navigation.guardLeave(() => 'unsent run feedback or question answer');
  expect(navigation.pendingReasons()).toEqual(['Unsaved changes on this page', 'unsent run feedback or question answer']);
  expect(confirm).not.toHaveBeenCalled();
  expect(mayUnload()).toBe(false);
  expect(drafts.areas()).toEqual(['Skills']);
  await navigation.go('/other');
  expect(confirm).toHaveBeenCalledOnce();
  expect(where()).toBe('/editing');
  expect(discard).not.toHaveBeenCalled();
});

it('lets an accepted reload pass, even if the browser asks a moment later', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const mayUnload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    const reload = vi.spyOn(navigation.router, 'reload').mockReturnValue();
    navigation.guardLeave(() => true);
    navigation.reload();
    expect(reload).toHaveBeenCalledOnce();
    // WebKit asks only after the call has returned.
    expect(mayUnload()).toBe(true);
    // Whatever leaves the page next wasn't accepted.
    expect(mayUnload()).toBe(false);
    navigation.reload();
    expect(reload).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1_000);
    expect(mayUnload()).toBe(false);
  } finally { vi.useRealTimers(); }
});

it('keeps router scroll offsets separate from edits retired on lost repository access', async () => {
  navigation.dispose();
  let signedIn = true;
  const drafts = createDrafts(() => signedIn);
  navigation = createNavigation(confirm, () => drafts.queues);
  const scroll = vi.spyOn(window, 'scrollY', 'get').mockReturnValue(420);
  try {
    await navigation.go('/queue');
    scroll.mockReturnValue(0);
    await back();
    expect(navigation.scrollTarget).toBe(420);
    expect(JSON.stringify(history.state)).not.toContain('420');
    expect(drafts.hasAny()).toBe(false);
    const editor = drafts.forConnection('a');
    editor.put('file', 'draft');
    expect(drafts.hasAny()).toBe(true);
    signedIn = false;
    expect(drafts.hasAny()).toBe(false);
    signedIn = true;
    drafts.retireConnection('a');
    editor.put('file', 'late edit');
    expect(editor.hasAny()).toBe(false);
    expect(drafts.hasAny()).toBe(false);
    await traverse(1);
    expect(navigation.scrollTarget).toBe(0);
    drafts.put('job', 'edit');
    expect(drafts.hasAny()).toBe(true);
    drafts.retire();
    expect(drafts.hasAny()).toBe(false);
  } finally { scroll.mockRestore(); }
});

it('does not discard an edit when no confirmation host is available', async () => {
  navigation.dispose();
  navigation = createNavigation();
  navigation.guardLeave(() => 'unsaved work');
  await navigation.go('/leave');
  expect(where()).toBe('/start');
  expect(navigation.visit).toBe(0);
});

it('a superseded leave answer cannot discard the next editor', async () => {
  const answer = Promise.withResolvers<boolean>();
  confirm.mockReturnValueOnce(answer.promise);
  const release = navigation.guardLeave(() => 'first edit');
  const pending = navigation.go('/overview');
  release();
  const onDiscard = vi.fn();
  navigation.guardLeave(() => 'different edit', onDiscard);
  answer.resolve(true);
  await pending;
  expect(onDiscard).not.toHaveBeenCalled();
  expect(where()).toBe('/start');
});

it('replays an ordinary link only after the guard accepts the still-current destination', async () => {
  const link = document.createElement('a');
  link.href = '/settings/skills';
  document.body.append(link);
  const discarded: string[] = [];
  const release = navigation.guardLeave(() => 'pending input', () => discarded.push(location.pathname));
  try {
    const decision = Promise.withResolvers<boolean>();
    confirm.mockReturnValueOnce(decision.promise);
    link.click();
    expect(where()).toBe('/start');
    expect(discarded).toEqual([]);
    decision.resolve(true);
    await expect.poll(where).toBe('/settings/skills');
    expect(discarded).toEqual(['/settings/skills']);
    expect(confirm).toHaveBeenCalledOnce();
  } finally { release(); link.remove(); }
});

it('pushes an entry, and remounts the page', async () => {
  await navigation.go('/one?state=open');
  expect(where()).toBe('/one?state=open');
  expect(`${navigation.url.pathname}${navigation.url.search}`).toBe('/one?state=open');
  expect(navigation.visit).toBe(1);
  await back();
  expect(where()).toBe('/start');
});

it('replaces the entry when asked', async () => {
  await navigation.go('/one');
  await navigation.go('/two', { replace: true });
  expect(navigation.url.pathname).toBe('/two');
  expect(navigation.visit).toBe(2);
  await back();
  expect(where()).toBe('/start');
});

it('replaces the entry when going to the address it is already at', async () => {
  await navigation.go('/one');
  await navigation.go('/one');
  expect(navigation.visit).toBe(2);
  await back();
  expect(where()).toBe('/start');
});

it('keeps the page mounted with remount: false', async () => {
  await navigation.go('/one', { remount: false });
  expect(navigation.url.pathname).toBe('/one');
  expect(navigation.visit).toBe(0);
});

it.each([
  ['is there', (page: PromiseWithResolvers<void>) => page.resolve()],
  ['turns out to be missing', (page: PromiseWithResolvers<void>) => page.reject(new Error('No such page'))],
])('is loading from the moment it is asked for a page until that page %s', async (_end, finish) => {
  const page = Promise.withResolvers<void>();
  vi.spyOn(navigation.router, 'goto').mockReturnValueOnce(page.promise);
  const opened = navigation.go('/next');
  // The router doesn't say so yet. Kit's needs a few steps before it does.
  expect([navigation.router.loading, navigation.loading]).toEqual([false, true]);
  finish(page);
  await opened.catch(() => {});
  expect(navigation.loading).toBe(false);
});

it('is not loading while it only records something on this entry', async () => {
  const recorded = navigation.go('/start', { replace: true, remount: false, shallow: true });
  expect(navigation.loading).toBe(false);
  await recorded;
});

it('keeps the current entry when a non-recoverable edit blocks leaving', async () => {
  await navigation.go('/editing');
  const release = navigation.guardLeave(() => true);
  try {
    await navigation.go('/other');
    expect(where()).toBe('/editing');
    history.replaceState(null, '', '/editing#section');
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(navigation.url.hash).toBe('#section');
    await back();
    await expect.poll(where).toBe('/editing');
    confirm.mockResolvedValue(true);
    await navigation.go('/other');
    expect(where()).toBe('/other');
    release();
    confirm.mockResolvedValue(false);
    await navigation.go('/free');
    expect(where()).toBe('/free');
  } finally { release(); }
});

it('restores history during async decisions and replays exactly one accepted Back', async () => {
  await navigation.go('/queue');
  await navigation.go('/editor');
  const onDiscard = vi.fn();
  navigation.guardLeave(() => 'unsaved job', onDiscard);
  for (const accepted of [false, true]) {
    const answer = Promise.withResolvers<boolean>();
    confirm.mockReturnValueOnce(answer.promise);
    await back();
    await expect.poll(where).toBe('/editor');
    expect(onDiscard).not.toHaveBeenCalled();
    expect(confirm).toHaveBeenLastCalledWith(['unsaved job']);
    expect(navigation.url.pathname).toBe('/editor');
    answer.resolve(accepted);
    await expect.poll(where).toBe(accepted ? '/queue' : '/editor');
  }
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(onDiscard).toHaveBeenCalledOnce();
  expect(JSON.stringify([history.state, sessionStorage, localStorage])).not.toContain('unsaved job');
});

it('asks before traversing between repository editors but leaves ordinary fragment history alone', async () => {
  await navigation.go('/settings#connections');
  await navigation.go('/settings#desktop');
  const release = navigation.guardLeave(() => 'pending input');
  await back();
  expect(navigation.url.hash).toBe('#connections');
  expect(confirm).not.toHaveBeenCalled();
  release();
  await navigation.go('/repositories?connection=one#defaults');
  await navigation.go('/repositories?connection=one#information');
  navigation.guardLeave(() => 'unsaved Information settings');
  await back();
  await expect.poll(() => location.hash).toBe('#information');
  expect(confirm).toHaveBeenCalledOnce();
});

it.each(['Back', 'Forward'] as const)('restores the original history entry after cancelling %s without truncating either side', async (direction) => {
  await navigation.go('/queue', { state: { queue: 'first' } });
  await navigation.go('/editing', { state: { scope: 'repo' } });
  await navigation.go('/later');
  await navigation.go('/end');
  await traverse(-2);
  const size = history.length;
  const release = navigation.guardLeave(() => true);
  try {
    await traverse(direction === 'Back' ? -2 : 1);
    await expect.poll(where).toBe('/editing');
    expect(history.state.scope).toBe('repo');
    expect(history.length).toBe(size);
    expect(navigation.visit).toBe(4);
    expect(confirm).toHaveBeenCalledOnce();
  } finally {
    release();
  }
  await back();
  expect(where()).toBe('/queue');
  expect(history.state.queue).toBe('first');
  await traverse(3);
  expect(where()).toBe('/end');
});

it('reads the address and state a page pushed itself', () => {
  history.pushState({ scope: 'ra' }, '', '/pushed?view=x');
  expect(navigation.url.pathname).toBe('/start');
  expect(navigation.state).toBeNull();
  navigation.sync();
  expect(`${navigation.url.pathname}${navigation.url.search}`).toBe('/pushed?view=x');
  expect(navigation.state).toEqual({ scope: 'ra' });
  expect(navigation.visit).toBe(0);
});

it('reverses a cancelled multi-entry traversal without the Navigation API, including a push and a replacement', async () => {
  navigation.dispose();
  vi.stubGlobal('navigation', undefined);
  try {
    navigation = createNavigation(confirm);
    history.pushState({ scope: 'ra' }, '', '/issues');
    navigation.sync();
    await navigation.go('/settings');
    await navigation.go('/settings#connections', { replace: true, state: { scope: 'rb' } });
    const release = navigation.guardLeave(() => true);
    await traverse(-2);
    await expect.poll(() => location.hash).toBe('#connections');
    expect(history.state.scope).toBe('rb');
    release();
    await back();
    expect(where()).toBe('/issues');
    expect(history.state.scope).toBe('ra');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('writes the state it is given to the entry, and exposes it', async () => {
  await navigation.go('/one', { state: { scope: 'rb' } });
  expect(history.state).toEqual({ scope: 'rb' });
  expect(navigation.state).toEqual({ scope: 'rb' });
  await navigation.go('/one', { replace: true, remount: false, state: { scope: null } });
  expect(history.state).toEqual({ scope: null });
  expect(navigation.state).toEqual({ scope: null });
});

it('writes a null state when given none', async () => {
  await navigation.go('/one', { state: { scope: 'rb' } });
  await navigation.go('/one', { remount: false });
  expect(history.state).toBeNull();
  expect(navigation.state).toBeNull();
});

it("starts from the entry's state, and exposes the earlier entry's after Back", async () => {
  navigation.dispose();
  history.replaceState({ scope: null }, '', '/start');
  navigation = createNavigation();
  expect(navigation.state).toEqual({ scope: null });
  await navigation.go('/one', { state: { scope: 'rb' } });
  await back();
  expect(navigation.state).toEqual({ scope: null });
});

it('follows Back without remounting the page by itself', async () => {
  await navigation.go('/one');
  await navigation.go('/two');
  await back();
  expect(navigation.url.pathname).toBe('/one');
  expect(navigation.visit).toBe(2);
});

it('stops following Back once disposed', async () => {
  await navigation.go('/one');
  navigation.dispose();
  await back();
  expect(where()).toBe('/start');
  expect(navigation.url.pathname).toBe('/one');
});

it('records ui.navigate metrics with normalized route templates when telemetry is active', async () => {
  const telemetry = initBrowserTelemetry({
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
  const metricSpy = vi.spyOn(telemetry, 'recordMetric');
  try {
    await telemetry.ready;
    await navigation.go('/runs/run-42?tab=console');
    await navigation.go('/issues?state=open', { replace: true });
    await back();
    expect(metricSpy).toHaveBeenCalledWith(expect.objectContaining({
      name: 'ui.navigation.count',
      attrs: { 'ui.route.from': '/not-found', 'ui.route.to': '/runs/:runId', 'ui.nav.trigger': 'push' },
    }));
    expect(metricSpy).toHaveBeenCalledWith(expect.objectContaining({
      name: 'ui.navigation.count',
      attrs: { 'ui.route.from': '/runs/:runId', 'ui.route.to': '/issues', 'ui.nav.trigger': 'replace' },
    }));
    expect(metricSpy).toHaveBeenCalledWith(expect.objectContaining({
      name: 'ui.navigation.count',
      attrs: { 'ui.route.from': '/issues', 'ui.route.to': '/not-found', 'ui.nav.trigger': 'popstate' },
    }));
    // Cover all routeTemplateOf page variants
    const samples: [string, string][] = [
      ['/overview', '/overview'],
      ['/runs', '/runs'],
      ['/pull-requests', '/pull-requests'],
      ['/insights', '/insights'],
      ['/information', '/information'],
      ['/jobs', '/jobs'],
      ['/settings', '/settings'],
      ['/settings/agents', '/settings/agents'],
      ['/settings/plugins', '/settings/plugins'],
      ['/settings/skills', '/settings/skills'],
      ['/settings/mcp-servers', '/settings/mcp-servers'],
    ];
    for (const [path, expected] of samples) {
      expect(routeTemplateOf(new URL(path, location.origin))).toBe(expected);
    }
  } finally {
    await telemetry.shutdown();
  }
});

it('skips ui.navigate telemetry for same-route remount:false bookkeeping while recording route changes and remounts', async () => {
  const ingested: BrowserIngestRecord[] = [];
  const telemetry = initBrowserTelemetry({
    flushIntervalMs: 60_000,
    fetchFn: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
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
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok-nav-skip' });
      if (url === '/api/telemetry/ingest' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as { records?: BrowserIngestRecord[] };
        ingested.push(...(body.records ?? []));
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 204 });
    }),
  });
  const metricSpy = vi.spyOn(telemetry, 'recordMetric');
  try {
    await telemetry.ready;
    history.replaceState(null, '', '/issues?state=open');
    navigation.sync();

    // Same-route bookkeeping with remount: false -> must emit ZERO spans and ZERO metrics
    await navigation.go('/issues?state=closed', { replace: true, remount: false, state: { scope: 'r1' } });
    expect(navigation.state).toEqual({ scope: 'r1' });
    expect(metricSpy).not.toHaveBeenCalled();

    await telemetry.flush();
    expect(ingested.filter((r) => r.signal === 'trace' && r.name === 'ui.navigate')).toHaveLength(0);
    expect(ingested.filter((r) => r.signal === 'metric' && r.name === 'ui.navigation.count')).toHaveLength(0);

    // Route-changing go (even with remount: false) -> MUST record navigation
    await navigation.go('/runs/run-1', { replace: true, remount: false });
    // Same-route remounting go (remount: true) -> MUST record navigation
    await navigation.go('/runs/run-2');

    await telemetry.flush();
    const navSpans = ingested.filter((r) => r.signal === 'trace' && r.name === 'ui.navigate');
    const navMetrics = ingested.filter((r) => r.signal === 'metric' && r.name === 'ui.navigation.count');
    expect(navSpans).toHaveLength(2);
    expect(navMetrics).toHaveLength(2);
    expect(navSpans[0]?.attrs).toEqual({
      'ui.route.from': '/issues',
      'ui.route.to': '/runs/:runId',
      'ui.nav.trigger': 'replace',
    });
    expect(navSpans[1]?.attrs).toEqual({
      'ui.route.from': '/runs/:runId',
      'ui.route.to': '/runs/:runId',
      'ui.nav.trigger': 'push',
    });
  } finally {
    await telemetry.shutdown();
  }
});
