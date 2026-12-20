import { mount, tick, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { createDrafts, shellContext } from './context.js';
import ShellBanners from './layout/ShellBanners.svelte';
import { createNavigation } from './routing/navigation.test-helper.js';
import { createShellPulse } from './shell-pulse.svelte.js';
import { pulseFixture } from './shell-pulse.test-helper.js';
import '../portal.css';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('counts actionable runs once per repository and separates decisions from actions', ({ onTestFinished }) => {
  const pulse = createShellPulse((state) => state === 'completed');
  onTestFinished(() => pulse.dispose());
  const run = { runId: 'a', repoId: 'r1', repoName: 'org/web', title: 'A', workItemKey: '1', state: 'working', pendingItems: [] };
  const decision = { id: 'p', kind: 'decision', label: 'Approve plan', since: '2026-12-17' };
  pulse.recordPulse(pulseFixture({ runs: [
    run, { ...run, runId: 'b', pendingItems: [{ ...decision, kind: 'action' }] },
    { ...run, runId: 'c', repoId: 'r2', pendingItems: [decision] },
  ] }));
  expect(pulse.repoCounts.get('r1')).toEqual({ inFlight: 2, needsYou: 1, hasDecision: false });
  expect(pulse.otherScopeNeedsYou('r1')).toMatchObject({ count: 1, hasDecision: true, items: [{ runId: 'c' }] });
  expect(pulse.otherScopeNeedsYou(null).count).toBe(0);
  expect(pulse.needsYouQueue.map((run) => run.runId)).toEqual(['c', 'b']);
  expect(pulse.needsYouQueue[0]?.href).toBe('/runs/c#pending-p');
  pulse.reportAuthWriteBlocked('Draft text');
  expect(pulse.authRescue?.unsavedText).toBe('Draft text');
  pulse.clearSession();
  expect(pulse.activeRuns).toEqual([]);
  expect(pulse.authRescue).toBeNull();
});

it('compares the last trusted departure to the latest hidden poll without inferring missing runs', async () => {
  const pulse = createShellPulse(() => false);
  const root = document.createElement('div');
  document.body.append(root);
  const banners = mount(ShellBanners, { target: root, props: { pulse, refresh: vi.fn(), reload: vi.fn() } });
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const visibility = vi.spyOn(document, 'hidden', 'get');
  const hide = (value: boolean) => {
    visibility.mockReturnValue(value);
    document.dispatchEvent(new Event('visibilitychange'));
  };
  const run = (runId: string, stage: 'plan' | 'build' | 'review', ids: string[] = []) => ({
    runId, stage, repoId: 'r', connectionId: 'c', repoName: 'org/app', workItemKey: '2', title: 'Example', state: 'working',
    pendingItems: ids.map((id) => ({ id, label: 'Review', kind: 'decision', since: '2026-12-17' })),
  });
  const data = { runs: [run('moved', 'review'), run('waiting', 'review', ['old', 'new']), run('new', 'plan', ['wrong'])] };
  try {
    pulse.recordPulse(pulseFixture({ runs: [run('moved', 'plan'), run('waiting', 'plan', ['old']), run('absent', 'build')] }));
    hide(true);
    pulse.recordPulse(pulseFixture({ runs: [run('moved', 'build'), run('waiting', 'review', ['old', 'new'])] }));
    hide(true);
    pulse.recordPulse(pulseFixture(data));
    expect(pulse.awayChanges).toEqual([]);
    hide(false);
    hide(false);
    expect(fetch).not.toHaveBeenCalled();
    expect(pulse.awayChanges.map(({ run, kind }) => [run.runId, kind])).toEqual([['waiting', 'pending'], ['moved', 'stage']]);
    await tick();
    await page.getByText(/While you were away/).click();
    expect(root.querySelector('a')?.getAttribute('href')).toBe('/runs/waiting#pending-new');
    await page.getByRole('button', { name: 'Dismiss' }).click();
    pulse.recordPulse(pulseFixture(data));
    expect(pulse.awayChanges).toEqual([]);
    hide(true);
    hide(false);
    expect(pulse.awayChanges).toEqual([]);
    fetch.mockResolvedValueOnce(new Response(null, { status: 429 }));
    await pulse.loadSummary(new AbortController().signal);
    expect(pulse.awayChanges).toEqual([]);
    pulse.recordPulse(pulseFixture({ runs: [run('moved', 'plan')] }));
    expect(pulse.awayChanges).toHaveLength(1);
    pulse.recordPulse(pulseFixture({ runs: [{ ...run('moved', 'plan'), connectionId: 'replacement' }] }));
    expect(pulse.awayChanges).toEqual([]);
    pulse.recordPulse(pulseFixture(data));
    hide(true);
    pulse.recordPulse(pulseFixture({ runs: [], unchecked: [{ id: 'r', name: 'org/app', connectionId: 'c', provider: 'github' }] }));
    pulse.recordPulse(pulseFixture({ runs: [run('moved', 'plan')] }));
    hide(false);
    expect(pulse.awayChanges).toEqual([]);
    hide(true);
    pulse.clearSession();
    pulse.recordPulse(pulseFixture({ runs: [run('moved', 'review')] }));
    hide(false);
    expect(pulse.awayChanges).toEqual([]);
  } finally { pulse.dispose(); await unmount(banners); root.remove(); }
});

it('summarizes only checked overlapping runs and expires the summary on the next departure', async () => {
  const pulse = createShellPulse(() => false);
  const root = document.createElement('div');
  document.body.append(root);
  const banners = mount(ShellBanners, { target: root, props: { pulse, refresh: vi.fn(), reload: vi.fn() } });
  const repo = { id: 'r1', connectionId: 'c1', name: 'app', provider: 'github' as const };
  const other = { ...repo, id: 'r2', connectionId: 'c2' };
  const run = { runId: 'changing', repoName: 'app', workItemKey: '20', title: 'Review', state: 'working', pendingItems: [] };
  const data = { repositories: [repo, other], runs: [
    { ...run, repoId: 'r1', connectionId: 'c1', stage: 'plan' as const },
    { ...run, runId: 'replacement', repoId: 'r2', connectionId: 'c2', stage: 'plan' as const },
  ] };
  const hidden = vi.spyOn(document, 'hidden', 'get');
  const hide = (value: boolean) => { hidden.mockReturnValue(value); document.dispatchEvent(new Event('visibilitychange')); };
  try {
    pulse.recordPulse(pulseFixture(data));
    hide(true);
    pulse.recordPulse(pulseFixture({ repositories: [repo, { ...other, connectionId: 'new' }], runs: [] }));
    pulse.recordPulse(pulseFixture({ ...data, unchecked: [{ ...repo, id: 'r3', connectionId: 'c3' }],
      runs: data.runs.map((item) => ({ ...item, stage: 'build' as const })) }));
    hide(false);
    await tick();
    expect(pulse.awayChanges.map(({ run }) => run.runId)).toEqual(['changing']);
    expect(root.textContent).toContain('partial coverage');
    hide(true);
    expect(pulse.awayChanges).toEqual([]);
    hide(false);
    pulse.recordPulse(pulseFixture({ ...data, runs: [] }));
    expect(pulse.awayChanges).toEqual([]);
  } finally { pulse.dispose(); await unmount(banners); root.remove(); }
});

it('reports checked zeroes and excludes withheld or reconnected repositories from waiting work', () => {
  const pulse = createShellPulse(() => false);
  const repo = { id: 'r1', connectionId: 'c1', name: 'org/shop', provider: 'github' as const };
  const outside = { ...repo, id: 'r2', connectionId: 'c2', name: 'org/returns' };
  const run = {
    runId: 'other', repoId: 'r2', connectionId: 'c2', repoName: outside.name, workItemKey: '7', title: 'Check returns',
    state: 'working', pendingItems: [{ kind: 'action', id: 'retry', label: 'Retry', since: '2026-12-01' }],
  };
  try {
    pulse.recordPulse(pulseFixture({ repositories: [repo, outside], runs: [run] }));
    expect(pulse.repoCounts.get('r1')).toEqual({ inFlight: 0, needsYou: 0, hasDecision: false });
    expect(pulse.otherScopeNeedsYou('r1').items.map(({ href }) => href)).toEqual(['/runs/other#pending-retry']);
    pulse.recordPulse(pulseFixture({ repositories: [repo], unchecked: [outside], runs: [run] }));
    expect(pulse.repoCounts.has('r2')).toBe(false);
    expect(pulse.otherScopeNeedsYou('r1').items).toEqual([]);
    pulse.recordPulse(pulseFixture({ unchecked: [outside], runs: [run] }));
    expect(pulse.otherScopeNeedsYou('r1').items).toEqual([]);
    pulse.recordPulse(pulseFixture({ repositories: [repo, { ...outside, connectionId: 'new' }], runs: [run] }));
    expect(pulse.otherScopeNeedsYou('r1').items).toEqual([]);
    pulse.recordPulse(null);
    expect(pulse.repoCounts.has('r1')).toBe(false);
  } finally { pulse.dispose(); }
});

it('does not revive work from a summary read superseded by loss of access', async () => {
  const pulse = createShellPulse(() => false);
  const late = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', () => late.promise);
  try {
    const pending = pulse.loadSummary(new AbortController().signal);
    pulse.recordPulse(null);
    late.resolve(Response.json({ summary: {}, runs: [{
      runId: 'late', repoId: 'r2', state: 'working', pendingItems: [{ kind: 'action', id: 'retry', since: '2026-12-01' }],
    }] }));
    await pending;
    expect(pulse.otherScopeNeedsYou('r1').count).toBe(0);
    expect(pulse.repoCounts.size).toBe(0);
  } finally { pulse.dispose(); }
});

it('does not report a stale error or probe offline when a summary is lost', async () => {
  const pulse = createShellPulse(() => false);
  const session = new AbortController(), late = Promise.withResolvers<Response>();
  const read = vi.fn().mockReturnValueOnce(late.promise).mockRejectedValue(new TypeError('Offline'));
  vi.stubGlobal('fetch', read);
  const repo = { id: 'r1', connectionId: 'c1', name: 'app', provider: 'github' as const };
  try {
    const pending = pulse.loadSummary(session.signal);
    pulse.recordPulse(pulseFixture({ repositories: [repo], runs: [] }));
    late.reject(new TypeError('Older request'));
    await pending;
    expect(pulse.repoCounts.has(repo.id)).toBe(true);
    pulse.recordPulse(pulseFixture({ repositories: [repo], unchecked: [repo], runs: [] }));
    expect(pulse.repoCounts.has(repo.id)).toBe(false);
    window.dispatchEvent(new Event('offline'));
    await pulse.loadSummary(session.signal);
    expect(pulse.otherScopeNeedsYou('elsewhere').stale).toBe(true);
    expect(read.mock.calls.map(([url]) => url)).toEqual(['/api/run-pulse', '/api/run-pulse']);
  } finally { pulse.dispose(); }
});

it('withholds unverified repository counts and links until a summary read succeeds again', async () => {
  const pulse = createShellPulse(() => false);
  const session = new AbortController();
  const data = pulseFixture({ summary: { runsInFlight: 1, needsYouRuns: 1 },
    repositories: [{ id: 'r2', connectionId: 'c2', name: 'shop', provider: 'github' }], unchecked: [],
    runs: [{ runId: 'other', repoId: 'r2', connectionId: 'c2', state: 'working',
      pendingItems: [{ kind: 'action', id: 'retry', since: '2026-12-01', label: 'Retry' }] }],
  });
  let ok = true;
  const read = vi.fn(async () => ok ? Response.json(data) : new Response(null, { status: 503 }));
  vi.stubGlobal('fetch', read);
  try {
    read.mockResolvedValueOnce(Response.json({ ...data, runs: [] }));
    await pulse.loadSummary(session.signal);
    expect(pulse.repoCounts.has('r2')).toBe(false);
    await pulse.loadSummary(session.signal);
    expect(pulse.repoCounts.get('r2')?.inFlight).toBe(1);
    ok = false;
    await pulse.loadSummary(session.signal);
    expect(pulse.repoCounts.has('r2')).toBe(false);
    expect(pulse.otherScopeNeedsYou('r1').items).toEqual([]);
    ok = true;
    await pulse.loadSummary(session.signal);
    expect(pulse.otherScopeNeedsYou('r1').items).toHaveLength(1);
  } finally { pulse.dispose(); }
});

it('distinguishes offline, draining, recovery and a real build revision change', async () => {
  const pulse = createShellPulse();
  let healthy = false;
  let revision: string | null = null;
  vi.stubGlobal('fetch', async (url: string) => url === '/healthz'
    ? Response.json({ status: healthy ? 'ok' : 'unavailable' }, { status: healthy ? 200 : 503 })
    : Response.json({ revision }));
  window.dispatchEvent(new Event('offline'));
  expect(pulse.offline).toBe(true);
  window.dispatchEvent(new Event('online'));
  expect(pulse.offline).toBe(false);
  await vi.waitFor(() => expect(pulse.serverUnreachable).toBe(true));
  healthy = true;
  await pulse.checkHealth();
  expect(pulse.serverUnreachable).toBe(false);
  pulse.recordInitialBuild('a');
  await pulse.checkBuildNow();
  expect(pulse.buildUpdateAvailable).toBe(false);
  revision = 'b';
  await pulse.checkBuildNow();
  expect(pulse.buildUpdateAvailable).toBe(true);
  pulse.recordInitialBuild('b');
  await pulse.checkBuildNow();
  expect(pulse.buildUpdateAvailable).toBe(true);
  pulse.dismissUpdate();
  await pulse.checkBuildNow();
  expect(pulse.buildUpdateAvailable).toBe(false);
  pulse.dispose();
});

it('keeps rescue text out of the markup, offers explicit copying and removes it on session loss', async () => {
  const pulse = createShellPulse();
  const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
  const target = document.createElement('div');
  document.body.append(target);
  const refresh = vi.fn();
  const banners = mount(ShellBanners, { target, props: { pulse, refresh, reload: vi.fn() } });
  try {
    pulse.reportAuthWriteBlocked();
    await page.getByRole('button', { name: 'Check session' }).click();
    expect(refresh).toHaveBeenCalledOnce();
    expect(target.textContent).not.toContain('Copy unsaved text');
    await page.getByRole('button', { name: 'Dismiss' }).click();
    expect(pulse.authRescue).toBeNull();
    pulse.reportAuthWriteBlocked('In-memory edit');
    await tick();
    expect(target.innerHTML).not.toContain('In-memory edit');
    expect(copy).not.toHaveBeenCalled();
    await page.getByRole('button', { name: 'Copy unsaved text' }).click();
    expect(copy).toHaveBeenCalledWith('In-memory edit');
    pulse.clearSession();
    await expect.element(page.getByRole('link', { name: /Open sign-in/ })).not.toBeInTheDocument();
  } finally { await unmount(banners); pulse.dispose(); target.remove(); }
});

it('puts write rescue and connectivity before the build notice without replaying unchanged polls', async () => {
  const pulse = createShellPulse(() => false);
  const root = document.createElement('div');
  document.body.append(root);
  const banners = mount(ShellBanners, { target: root, props: { pulse, refresh: vi.fn(), reload: vi.fn() } });
  vi.stubGlobal('fetch', async (url: string) => url === '/healthz'
    ? new Response(null, { status: 503 }) : Response.json({ revision: 'new' }));
  const check = () => Promise.all([pulse.checkHealth(), pulse.checkBuildNow()]);
  const changed = vi.fn();
  const observer = new MutationObserver(changed);
  const viewport = [innerWidth, innerHeight] as const;
  try {
    pulse.recordInitialBuild('old');
    await check();
    pulse.reportAuthWriteBlocked('In-memory edit');
    await tick();
    const copy = root.textContent!.indexOf('Copy unsaved text');
    const retry = root.textContent!.indexOf('Retry now');
    const reload = root.textContent!.indexOf('Reload when ready');
    expect(copy).toBeGreaterThanOrEqual(0);
    expect(copy).toBeLessThan(reload);
    expect(copy).toBeLessThan(retry);
    expect(retry).toBeLessThan(reload);
    expect(root.querySelectorAll('[role=status]')).toHaveLength(3);
    observer.observe(root, { subtree: true, childList: true, characterData: true });
    await check();
    await tick();
    expect(changed).not.toHaveBeenCalled();
    for (const [width, height, zoom] of [[1080, 720, 1], [1440, 900, 1], [616, 720, 1], [390, 844, 1], [320, 640, 1], [1080, 720, 2]] as const) {
      await page.viewport(width, height);
      root.style.zoom = String(zoom);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(innerWidth);
    }
  } finally {
    observer.disconnect();
    await unmount(banners);
    pulse.dispose();
    root.remove();
    await page.viewport(...viewport);
  }
});

it('recovers health on visibility and shows only a changed, undismissed build', async () => {
  const pulse = createShellPulse();
  const target = document.createElement('div');
  document.body.append(target);
  const reload = vi.fn();
  const banners = mount(ShellBanners, { target, props: { pulse, reload, refresh: vi.fn() } });
  const fetch = vi.fn(async (url: string) => Response.json(url === '/healthz' ? { status: 'ok' } : { revision: 'new' }));
  vi.stubGlobal('fetch', fetch);
  try {
    pulse.recordInitialBuild('old');
    window.dispatchEvent(new Event('offline'));
    await expect.element(page.getByText(/Browser is offline/)).toBeVisible();
    fetch.mockRejectedValueOnce(new TypeError('Offline'));
    window.dispatchEvent(new Event('online'));
    await expect.element(page.getByText(/factory is restarting/)).toBeVisible();
    document.dispatchEvent(new Event('visibilitychange'));
    await expect.element(page.getByText(/factory is restarting/)).not.toBeInTheDocument();
    await page.getByRole('button', { name: 'Reload when ready' }).click();
    expect(reload).toHaveBeenCalledOnce();
    await page.getByRole('button', { name: 'Dismiss' }).click();
    await expect.element(page.getByRole('button', { name: 'Reload when ready' })).not.toBeInTheDocument();
    await pulse.checkBuildNow();
    await expect.element(page.getByRole('button', { name: 'Reload when ready' })).not.toBeInTheDocument();
    fetch.mockResolvedValueOnce(Response.json({ revision: 'newer' }));
    await pulse.checkBuildNow();
    await expect.element(page.getByRole('button', { name: 'Reload when ready' })).toBeVisible();
    fetch.mockResolvedValueOnce(Response.json({ revision: 'old' }));
    await pulse.checkBuildNow();
    await expect.element(page.getByRole('button', { name: 'Reload when ready' })).not.toBeInTheDocument();
    fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await pulse.checkBuildNow();
    expect(pulse.buildUpdateAvailable).toBe(false);
    fetch.mockRejectedValueOnce(new TypeError('Unavailable')).mockResolvedValueOnce(new Response(null, { status: 503 }));
    await pulse.checkBuildNow();
    await page.getByRole('button', { name: 'Retry now' }).click();
    await expect.element(page.getByText(/factory is restarting/)).not.toBeInTheDocument();
  } finally { await unmount(banners); pulse.dispose(); target.remove(); }
});

it('retires a pending pulse when the last repository becomes unavailable', async () => {
  const pulse = createShellPulse();
  const late = Promise.withResolvers<Response>();
  const fetch = vi.fn((_url: string, _init: RequestInit) => late.promise);
  vi.stubGlobal('fetch', fetch);
  try {
    const pending = pulse.loadSummary(new AbortController().signal);
    pulse.recordPulse(null);
    late.resolve(Response.json({
      repositories: [], uncheckedIds: [], uncheckedCount: 0, runs: [],
      summary: { runsInFlight: 0, needsYouRuns: 0, needsYouHasDecision: false, credits: { measured: 10, unmeasuredSessions: 0 } },
    }));
    await pending;
    expect(pulse.summary).toBeNull();
    expect(fetch.mock.calls[0]![1].signal?.aborted).toBe(true);
  } finally { pulse.dispose(); }
});

it('skips overlapping badge ticks but supersedes a slow pulse after an explicit action', async () => {
  const pulse = createShellPulse();
  const session = new AbortController();
  const pending = Promise.withResolvers<Response>();
  const latest = { runsInFlight: 0, needsYouRuns: 0, needsYouHasDecision: false, credits: { measured: 8, unmeasuredSessions: 0 } };
  const signals: AbortSignal[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    signals.push(init.signal!);
    if (signals.length === 1) return pending.promise;
    return Response.json(pulseFixture({ runs: [], summary: latest }));
  });
  try {
    const first = pulse.loadSummary(session.signal);
    await pulse.loadSummary(session.signal, true);
    expect(signals).toHaveLength(1);
    await pulse.loadSummary(session.signal);
    expect(signals[0]?.aborted).toBe(true);
    pending.resolve(new Response(null, { status: 401 }));
    await first;
    expect(pulse.summary).toEqual(latest);
    expect(signals).toHaveLength(2);
  } finally { pulse.dispose(); }
});

it('requires a fresh review if work changes and sends only one explicit reload', async () => {
  const pulse = createShellPulse(() => false);
  const drafts = createDrafts();
  const target = document.createElement('div');
  document.body.append(target);
  const reload = vi.fn();
  const notifyToast = vi.fn();
  const pendingReasons = () => ['Unsaved changes on this page', 'Unsaved changes on this page'];
  const banners = mount(ShellBanners, {
    target, context: shellContext({ drafts, notifyToast }), props: { pulse, reload, pendingReasons, refresh: vi.fn() },
  });
  const trigger = page.getByRole('button', { name: 'Reload when ready' });
  const dialog = page.getByRole('dialog', { name: 'Review drafts' });
  const accept = dialog.getByRole('button', { name: 'Reload and lose drafts' });
  vi.stubGlobal('fetch', async () => Response.json({ revision: 'new' }));
  try {
    pulse.recordInitialBuild('old');
    await pulse.checkBuildNow();
    await trigger.click();
    expect(reload).not.toHaveBeenCalled();
    await expect.element(dialog.getByText('Unsaved changes on this page', { exact: true })).toBeVisible();
    drafts.put('edit', {}, 'Agents');
    await accept.click();
    expect(reload).not.toHaveBeenCalled();
    expect(notifyToast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/review/i) }));
    await trigger.click();
    await expect.element(dialog.getByRole('button', { name: 'Agents' })).toBeDisabled();
    const choice = accept.element() as HTMLButtonElement;
    choice.click();
    choice.click();
    expect(reload).toHaveBeenCalledOnce();
    await expect.element(dialog).not.toBeInTheDocument();
  } finally { await unmount(banners); pulse.dispose(); target.remove(); }
});

it('keeps run detail reachable when a late guard makes other draft links unsafe', async () => {
  const original = location.href;
  history.replaceState(null, '', '/runs/run-1');
  const pulse = createShellPulse(() => false);
  const drafts = createDrafts();
  const target = document.createElement('div');
  document.body.append(target);
  const navigate = vi.fn();
  const reload = vi.fn();
  const navigation = createNavigation();
  const banners = mount(ShellBanners, {
    target, context: shellContext({ drafts, navigate }),
    props: { pulse, reload, pendingReasons: navigation.pendingReasons, refresh: vi.fn() },
  });
  vi.stubGlobal('fetch', async () => Response.json({ revision: 'new' }));
  try {
    drafts.put('job', {}, 'Jobs');
    drafts.put('feedback', {}, 'Runs');
    pulse.recordInitialBuild('old');
    await pulse.checkBuildNow();
    await page.getByRole('button', { name: 'Reload when ready' }).click();
    const dialog = page.getByRole('dialog', { name: 'Review drafts' });
    await expect.element(dialog.getByRole('link', { name: 'Jobs' })).toBeVisible();
    navigation.guardLeave(() => 'unsent run feedback or question answer');
    await tick();
    expect(dialog.getByRole('link', { name: 'Jobs' }).elements()).toHaveLength(0);
    await expect.element(dialog.getByRole('button', { name: 'Jobs' })).toBeDisabled();
    await dialog.getByRole('link', { name: 'Runs' }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  } finally {
    await unmount(banners); navigation.dispose(); pulse.dispose(); target.remove();
    history.replaceState(null, '', original);
  }
});

it('discards stale summary and runner reads and orders same-priority decisions oldest first', async () => {
  const pulse = createShellPulse();
  const stale = Promise.withResolvers<Response>();
  const session = new AbortController();
  const record = (id: string, since: string) => ({
    runId: id, state: 'working', repoId: 'repo', pendingItems: [{ id: 'plan', kind: 'decision', label: 'Review', since }],
  });
  const fetch = vi.fn(async (url: string) => url === '/api/run-pulse'
    ? Response.json(pulseFixture({ runs: [record('new', '2026-12-02'), record('old', '2026-12-01')] }))
    : Response.json({ runners: [{ online: true }] }));
  vi.stubGlobal('fetch', fetch);
  try {
    fetch.mockImplementationOnce(() => stale.promise).mockImplementationOnce(() => stale.promise);
    const pending = Promise.all([pulse.loadSummary(session.signal), pulse.loadRunners(session.signal)]);
    await pulse.loadSummary(session.signal);
    await pulse.loadRunners(session.signal);
    stale.resolve(new Response(null, { status: 401 }));
    await pending;
    expect(pulse.needsYouQueue.map(({ runId }) => runId)).toEqual(['old', 'new']);
    expect(pulse.runnersOnline).toBe(1);
    fetch.mockRejectedValueOnce(new TypeError('Unavailable')).mockResolvedValueOnce(new Response(null, { status: 503 }));
    await pulse.loadRunners(session.signal);
    await vi.waitFor(() => expect(pulse.serverUnreachable).toBe(true));
    fetch.mockImplementationOnce(async () => Response.json(pulseFixture({ runs: [{ runId: 'active', state: 'working', repoId: 'repo', pendingItems: [] }] })))
      .mockResolvedValueOnce(Response.json({ status: 'ok' }));
    await pulse.loadSummary(session.signal);
    await vi.waitFor(() => expect(pulse.serverUnreachable).toBe(false));
    expect(pulse.needsYouQueue).toEqual([]);
    session.abort();
    fetch.mockRejectedValueOnce(new DOMException('Aborted', 'AbortError'));
    await pulse.loadRunners(session.signal);
    expect(pulse.serverUnreachable).toBe(false);
  } finally { pulse.dispose(); }
});
