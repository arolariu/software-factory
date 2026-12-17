import { afterEach, expect, it, vi } from 'vitest';
import { createShellPulse } from './shell-pulse.svelte.js';

afterEach(() => vi.unstubAllGlobals());

it('counts actionable runs once per repository and separates decisions from actions', () => {
  const pulse = createShellPulse((state) => state === 'completed');
  const run = { runId: 'a', repoId: 'r1', repoName: 'org/web', title: 'A', workItemKey: '1', state: 'working', pendingItems: [] };
  const decision = { id: 'p', kind: 'decision', label: 'Approve plan', since: '2026-12-17' };
  pulse.recordOverview({ runs: [
    run, { ...run, runId: 'b', pendingItems: [{ ...decision, kind: 'action' }] },
    { ...run, runId: 'c', repoId: 'r2', pendingItems: [decision, decision] },
    { ...run, runId: 'd', state: 'completed' },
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
  const pulse = createShellPulse(() => false);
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
  pulse.dismissUpdate();
  await pulse.checkBuildNow();
  expect(pulse.buildUpdateAvailable).toBe(false);
  pulse.dispose();
});
