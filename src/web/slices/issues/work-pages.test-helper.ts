import { page } from 'vitest/browser';
import { createSubscriber } from 'svelte/reactivity';

export const connections = [
  {
    id: 'c1',
    repoId: 'r1',
    name: 'contoso/catalog-api',
    provider: 'github',
    host: 'github.com',
    repositoryUrl: 'https://github.com/contoso/catalog-api',
    accountLabel: 'alice',
    state: 'connected',
    access: 'checked',
  },
];

export const labelChoices = [
  'bug',
  'frontend',
  'enhancement',
  'ui',
  'telemetry',
  'ops',
  'backend',
  'reliability',
  'fresh',
  'original',
  'enhanced',
];

export const sampleIssue = {
  key: '42',
  title: 'Add cursor pagination',
  url: 'https://github.com/contoso/catalog-api/issues/42',
  state: 'open',
  author: { id: 'u1', displayName: 'Alice' },
  createdAt: '2026-12-02T10:00:00.000Z',
  assignees: [],
  revision: 'rev-1',
  taskId: null,
  linkedPr: null,
  launch: { available: false, reasonCode: 'RUN_ALREADY_ACTIVE' },
  run: { runId: 'run-42', relation: 'parent' },
};

export const samplePull = {
  key: '84',
  title: 'Implement cursor pagination',
  url: 'https://github.com/contoso/catalog-api/pull/84',
  sourceBranch: 'copilot/issue-42',
  targetBranch: 'main',
  state: 'active',
  draft: true,
  author: { id: 'u1', displayName: 'Alice' },
  origin: 'factory',
  session: { kind: 'github_cloud', url: 'https://github.com/contoso/catalog-api/tasks/1' },
};

export const runOptions = {
  copilotAccountId: 'copilot-1',
  start: { available: true },
  workModes: {
    github_managed: { available: true },
    factory_managed: { available: false, reasonCode: 'MODE_DISABLED' },
  },
  models: {
    availability: { available: true },
    items: [
      { id: 'gpt-5', name: 'GPT-5', family: 'openai', supportedEfforts: ['low'], workModes: ['github_managed'] },
      { id: 'claude-sonnet-4', name: 'Claude Sonnet 4', family: 'anthropic', supportedEfforts: [], workModes: ['github_managed'] },
    ],
  },
  defaults: {
    workMode: 'github_managed',
    planner: { model: 'gpt-5' },
    implementer: { model: 'gpt-5' },
    reviewer: { model: 'claude-sonnet-4' },
  },
  limits: { maxPieces: 6, maxParallel: 3, maxPlanRevisions: 3, maxReviewRounds: 2 },
};

export function reactiveComposerState<T extends object>(initial: T): T {
  let notify = () => {};
  const subscribe = createSubscriber((update) => {
    notify = update;
  });
  return new Proxy(initial, {
    get(obj, key, receiver) {
      subscribe();
      return Reflect.get(obj, key, receiver);
    },
    set(obj, key, value, receiver) {
      const ok = Reflect.set(obj, key, value, receiver);
      notify();
      return ok;
    },
  });
}

export function screenshot() {
  return new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), (c) => c.charCodeAt(0))],
    'screen.png', { type: 'image/png' });
}

export function uploadScreenshot(target: HTMLDivElement) {
  return page.elementLocator(target.querySelector('input[type="file"]')!).upload(screenshot());
}
