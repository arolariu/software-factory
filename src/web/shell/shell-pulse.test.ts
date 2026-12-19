import { mount, tick, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import ShellBanners from './layout/ShellBanners.svelte';
import { createShellPulse } from './shell-pulse.svelte.js';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('counts actionable runs once per repository and separates decisions from actions', () => {
  const pulse = createShellPulse();
  const run = { runId: 'a', repoId: 'r1', repoName: 'org/web', title: 'A', workItemKey: '1', state: 'working', pending: null };
  const decision = { id: 'p', kind: 'decision', label: 'Approve plan', since: '2026-12-17' };
  pulse.recordPulse({ uncheckedCount: 0, summary: {
    runsInFlight: 3, needsYouRuns: 2, needsYouHasDecision: true, credits: { measured: null, unmeasuredSessions: 0 },
  }, runs: [
    run, { ...run, runId: 'b', pending: { ...decision, kind: 'action' } },
    { ...run, runId: 'c', repoId: 'r2', pending: decision },
  ] });
  expect(pulse.repoCounts.get('r1')).toEqual({ inFlight: 2, needsYou: 1, hasDecision: false });
  expect(pulse.otherScopeNeedsYou('r1')).toEqual({ count: 1, hasDecision: true });
  expect(pulse.otherScopeNeedsYou(null).count).toBe(0);
  expect(pulse.needsYouQueue.map((run) => run.runId)).toEqual(['c', 'b']);
  expect(pulse.needsYouQueue[0]?.href).toBe('/runs/c#pending-p');
  pulse.reportAuthWriteBlocked('Draft text');
  expect(pulse.authRescue?.unsavedText).toBe('Draft text');
  pulse.clearSession();
  expect(pulse.activeRuns).toEqual([]);
  expect(pulse.authRescue).toBeNull();
  pulse.dispose();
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
      uncheckedCount: 0, runs: [],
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
    return Response.json({ uncheckedCount: 0, runs: [], summary: latest });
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

it('discards stale summary and runner reads and orders same-priority decisions oldest first', async () => {
  const pulse = createShellPulse();
  const stale = Promise.withResolvers<Response>();
  const session = new AbortController();
  const record = (id: string, since: string) => ({
    runId: id, state: 'working', repoId: 'repo', pending: { id: 'plan', kind: 'decision', label: 'Review', since },
  });
  const fetch = vi.fn(async (url: string) => url === '/api/run-pulse'
    ? Response.json({ uncheckedCount: 0, summary: {}, runs: [record('new', '2026-12-02'), record('old', '2026-12-01')] })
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
    fetch.mockImplementationOnce(async () => Response.json({ summary: {}, runs: [{ runId: 'active', state: 'working' }] }))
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
