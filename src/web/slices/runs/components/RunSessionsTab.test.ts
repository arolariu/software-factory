import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { RunDetailDto } from '../../../../shared/slices/runs/schemas.js';
import RunSessionsTab from './RunSessionsTab.svelte';

let target: HTMLDivElement;
let instance: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (instance) await unmount(instance);
  instance = undefined;
  target.remove();
});

type Session = RunDetailDto['sessions'][number];
type Local = NonNullable<Session['local']>;

const at = '2026-12-12T10:05:00.000Z';
const local: Local = {
  passKind: 'planner_initial', status: 'completed', startedAt: at, endedAt: at, durationMs: 1_000, failureCategory: null,
  errorCode: null, errorNote: null, errorDetail: null, exitCode: null, exitSignal: null, retryCount: 0,
  toolCallCount: 2, failedToolCount: 0, promptSummary: null, lastOutputExcerpt: null,
  agentPackage: null, agentName: null, agentSkills: [], agentScripts: [], statusHistory: [],
};
const session: Session = {
  id: 's1', role: 'planner', pieceId: null, model: 'gpt-5', state: 'failed', observedAt: at, url: null, usage: null,
};

function details(patch: Partial<Local>) {
  instance = mount(RunSessionsTab, { target, props: {
    workMode: 'factory_managed', sortedSessions: [{ ...session, local: { ...local, ...patch } }], expandedSessionId: 's1', onInspectSession: vi.fn(),
  } });
  return page.getByRole('table');
}
const exit = () => [...target.querySelectorAll('dt')].find((term) => term.textContent === 'Process exit')?.nextElementSibling?.textContent;

it('shows how a session ended without inventing an exit code or a failure category', async () => {
  const table = details({ exitSignal: 'SIGTERM', errorNote: 'The host stopped the session.' });
  await expect.element(table.getByText('The host stopped the session.', { exact: true })).toBeVisible();
  expect(exit()).toBe('SIGTERM');
  expect(target.querySelector('.session-error-detail')).toBeNull();
});

it('shows raw error output when no summary was recorded', async () => {
  const table = details({ exitCode: 2, errorDetail: 'fatal: bad revision' });
  await expect.element(table.getByText('fatal: bad revision')).toBeVisible();
  expect(exit()).toBe('code 2');
  expect(target.querySelector('.session-error-title')).toBeNull();
});

it('leaves out every section a clean session has nothing to say about', async () => {
  const table = details({});
  await expect.element(table.getByText('2 calls · 0 failed')).toBeVisible();
  expect(exit()).toBeUndefined();
  expect(target.textContent).not.toMatch(/Prompt:|Last output:|Agent|Skills|Scripts/);
  expect(target.querySelector('.session-error-box, .status-timeline')).toBeNull();
});
