import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { IssueDetailDto } from '../../../../shared/slices/issues/schemas.js';
import type { RunOptionsDto } from '../../../../shared/slices/runs/schemas.js';
import { accessProblem } from '../../../shell/http/client.js';
import { createDrafts, shellContext } from '../../../shell/context.js';
import ToastHost from '../../../shell/feedback/ToastHost.svelte';
import { createToastQueue } from '../../../shell/feedback/toasts.svelte.js';
import RunLaunch from './RunLaunch.svelte';

type Options = RunOptionsDto;
type Reply = (init: RequestInit) => Response | Promise<Response>;

let target: HTMLDivElement;
let toastTarget: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;
let toastApp: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
  toastTarget = document.createElement('div');
  document.body.append(toastTarget);
});

afterEach(async () => {
  if (app) await unmount(app);
  if (toastApp) await unmount(toastApp);
  app = undefined;
  toastApp = undefined;
  vi.unstubAllGlobals();
  target.remove();
  toastTarget.remove();
});

const issue: IssueDetailDto['issue'] = {
  key: '42', title: 'Document startup', url: 'https://github.com/org/repo/issues/42', state: 'open', author: null,
  createdAt: '2026-11-28T10:00:00.000Z', assignees: [], revision: null, taskId: null, linkedPr: null,
  launch: { available: true }, run: null,
};
const available = { available: true } as const;
const unavailable = (reasonCode: string) => ({ available: false, reasonCode }) as const;
const models: Options['models']['items'] = [
  { id: 'gpt-5', name: 'GPT-5', family: 'openai', supportedEfforts: ['low', 'high'], workModes: ['github_managed', 'factory_managed'] },
  { id: 'gpt-5-mini', name: 'GPT-5 mini', family: 'openai', supportedEfforts: [], workModes: ['github_managed', 'factory_managed'] },
  { id: 'claude-sonnet-4.5', name: 'Claude Sonnet 4.5', family: 'anthropic', supportedEfforts: [], workModes: ['github_managed', 'factory_managed'] },
  { id: 'assign-only', name: 'Assignment-only model', family: 'other', supportedEfforts: [], workModes: ['github_managed'] },
];

function runOptions(patch: Partial<Options> = {}): Options {
  return {
    copilotAccountId: 'copilot-1', start: available,
    workModes: { github_managed: available, factory_managed: available },
    models: { availability: available, items: models },
    defaults: {
      workMode: 'factory_managed', planner: { model: 'gpt-5-mini' }, implementer: { model: 'gpt-5', reasoningEffort: 'high' },
      reviewer: { model: 'claude-sonnet-4.5' }, merger: { model: 'claude-sonnet-4.5' },
    },
    limits: {
      maxPieces: 6, maxParallel: 3, maxPlanRevisions: 3, maxReviewRounds: 2,
      maxConflictAttempts: 3, conflictStageMs: 1_800_000,
    },
    ...patch,
  };
}

function launch(options: Options | Response, reply?: Reply, accessLost = false) {
  const onStarted = vi.fn((_runId: string) => {});
  const onAccessLost = vi.fn((_error: unknown) => accessLost);
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections/r.1/run-options') return options instanceof Response ? options : Response.json(options);
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url === '/api/connections/r.1/runs' && init?.method === 'POST' && reply) return reply(init);
    throw new Error(`Unexpected request: ${url}`);
  });
  vi.stubGlobal('fetch', fetcher);
  const toasts = createToastQueue();
  const drafts = createDrafts();
  const navigate = vi.fn();
  toastApp = mount(ToastHost, { target: toastTarget, props: { toasts } });
  app = mount(RunLaunch, {
    target,
    context: shellContext({ showToast: toasts.show, navigate, drafts }),
    props: { issue, connectionId: 'r.1', lifetime: new AbortController().signal, onStarted, onAccessLost },
  });
  return { onStarted, onAccessLost, fetcher, navigate, toasts, drafts };
}

const optionNames = (select: Element) => [...select.querySelectorAll('option')].map((option) => option.textContent);
const startButton = () => page.getByRole('button', { name: 'Start run', exact: true });
const configureButton = () => page.getByRole('button', { name: 'Configure run' });

it('shows only eligible work modes for Classic Git and submits the factory-managed choice', async () => {
  const bodies: unknown[] = [];
  launch(runOptions({ workModes: { factory_managed: available, github_managed: unavailable('PLATFORM_UNSUPPORTED') } }), (init) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({ runId: 'local', state: 'planning' }, { status: 202 });
  });
  await expect.element(startButton()).toBeEnabled();
  expect(target.textContent).toMatch(/Factory-managed.*Planner: gpt-5-mini/);
  await configureButton().click();
  await expect.element(page.getByRole('radio', { name: 'Factory-managed (local SDK)' })).toBeChecked();
  expect(target.querySelectorAll('input[type=radio]')).toHaveLength(1);
  await configureButton().click();
  await startButton().click();
  await vi.waitFor(() => expect(bodies).toMatchObject([{ workMode: 'factory_managed' }]));
});

it('shows a non-intrusive notice about artifact-branch metadata visibility', async () => {
  launch(runOptions());
  await expect.element(
    page.getByText(/Run metadata \(including custom instructions and feedback\) is synced to the repository's artifact branch/),
  ).toBeVisible();
});

it('starts a run with the defaults, planner included', async () => {
  const requests: RequestInit[] = [];
  const { onStarted } = launch(runOptions(), (init) => {
    requests.push(init);
    return Response.json({ runId: 'run-1', state: 'planning' }, { status: 202 });
  });
  await startButton().click();
  await vi.waitFor(() => expect(onStarted).toHaveBeenCalledWith('run-1'));
  expect(requests).toHaveLength(1);
  expect(requests[0]?.headers).toMatchObject({ 'X-CSRF-Token': 'token' });
  expect(JSON.parse(String(requests[0]?.body))).toEqual({
    startRequestId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
    workItemKey: '42', copilotAccountId: 'copilot-1', workMode: 'factory_managed', planner: { model: 'gpt-5-mini' },
    implementer: { model: 'gpt-5', reasoningEffort: 'high' }, reviewer: { model: 'claude-sonnet-4.5' },
    merger: { model: 'claude-sonnet-4.5' },
  });
});

it('disables Start run with the reason runs cannot start', async () => {
  launch(runOptions({
    start: unavailable('RUNS_DISABLED'),
    workModes: { github_managed: unavailable('MODE_DISABLED'), factory_managed: unavailable('MODE_DISABLED') },
    defaults: null,
  }));
  await expect.element(startButton()).toBeDisabled();
  await expect.element(startButton()).toHaveAccessibleDescription('Team runs are turned off for this Factory.');
  await expect.element(page.getByRole('link', { name: 'Open settings' })).toHaveAttribute('href', '/settings#runtimes');
  await configureButton().click();
  await expect.element(page.getByRole('radio', { name: 'GitHub-managed (@copilot)' })).toBeDisabled();
  await expect.element(page.getByRole('radio', { name: 'Factory-managed (local SDK)' })).toBeDisabled();
  expect(target.querySelector('input[type="radio"]:checked')).toBeNull();
  await expect.element(page.getByLabelText('Planner model')).not.toBeInTheDocument();
  await expect.element(startButton()).toBeDisabled();
});

it('links to a disabled saved runtime without starting on the other host', async () => {
  const { fetcher } = launch(runOptions({
    workModes: { github_managed: unavailable('MODE_DISABLED'), factory_managed: available },
    defaults: { ...runOptions().defaults!, workMode: 'github_managed' },
  }));
  await expect.element(startButton()).toBeDisabled();
  await expect.element(page.getByRole('link', { name: 'Open settings' })).toHaveAttribute('href', '/settings#runtimes');
  expect(fetcher.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
});

it('asks for models in Configure run when there are no defaults', async () => {
  launch(runOptions({ models: { availability: unavailable('MODELS_UNAVAILABLE'), items: [] }, defaults: null }));
  await expect.element(startButton()).toBeDisabled();
  await expect.element(startButton()).toHaveAccessibleDescription('Choose models in Configure run.');
  await configureButton().click();
  await expect.element(page.getByText("Copilot models couldn't be loaded.")).toBeVisible();
  await expect.element(startButton()).toBeDisabled();
});

it('disables an unavailable work mode with its reason', async () => {
  launch(runOptions({ workModes: { github_managed: unavailable('MODE_DISABLED'), factory_managed: available } }));
  await configureButton().click();
  await expect.element(configureButton()).toHaveAttribute('aria-expanded', 'true');
  const github = page.getByRole('radio', { name: 'GitHub-managed (@copilot)' });
  await expect.element(github).toBeDisabled();
  await expect.element(github).toHaveAccessibleDescription("The Factory owner hasn't enabled this work mode.");
  const factory = page.getByRole('radio', { name: 'Factory-managed (local SDK)' });
  await expect.element(factory).toBeEnabled();
  await expect.element(factory).toBeChecked();
  await configureButton().click();
  await expect.element(configureButton()).toHaveAttribute('aria-expanded', 'false');
  await expect.element(github).not.toBeInTheDocument();
});

it('cancels Configure run back to the defaults', async () => {
  const { fetcher } = launch(runOptions());
  await configureButton().click();
  await page.getByRole('radio', { name: 'GitHub-managed (@copilot)' }).click();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(configureButton()).toHaveAttribute('aria-expanded', 'false');
  await expect.element(configureButton()).toHaveFocus();
  await configureButton().click();
  await expect.element(page.getByRole('radio', { name: 'Factory-managed (local SDK)' })).toBeChecked();
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/connections/r.1/run-options']);
});

it('seeds the planner from the defaults and offers only factory-managed planners', async () => {
  launch(runOptions({
    defaults: {
      workMode: 'factory_managed', planner: { model: 'gpt-5', reasoningEffort: 'low' }, implementer: { model: 'claude-sonnet-4.5' },
      reviewer: { model: 'gpt-5-mini' },
    },
  }));
  await configureButton().click();
  const planner = page.getByLabelText('Planner model');
  const plannerEffort = page.getByLabelText('Planner effort');
  await vi.waitFor(() => expect(optionNames(planner.element())).toEqual(['Choose a model', 'GPT-5', 'GPT-5 mini', 'Claude Sonnet 4.5']));
  await expect.element(planner).toHaveValue('gpt-5');
  await expect.element(plannerEffort).toHaveValue('low');
  // A new planner model starts at its default effort.
  await planner.selectOptions('claude-sonnet-4.5');
  await vi.waitFor(() => expect(optionNames(plannerEffort.element())).toEqual(['Default']));
  await planner.selectOptions('gpt-5');
  await vi.waitFor(() => expect(optionNames(plannerEffort.element())).toEqual(['Default', 'low', 'high']));
  await expect.element(plannerEffort).toHaveValue('');
  await expect.element(startButton()).toBeEnabled();
  await planner.selectOptions('Choose a model');
  await expect.element(startButton()).toBeDisabled();
});

it('starts a configured factory-managed run with the chosen models and efforts', async () => {
  const bodies: unknown[] = [];
  const { onStarted } = launch(runOptions({
    defaults: {
      workMode: 'github_managed', planner: { model: 'gpt-5-mini' }, implementer: { model: 'assign-only' }, reviewer: { model: 'gpt-5' },
      merger: { model: 'claude-sonnet-4.5' },
    },
  }), (init) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({ runId: 'run-2', state: 'planning' }, { status: 202 });
  });
  await configureButton().click();
  await expect.element(page.getByRole('radio', { name: 'GitHub-managed (@copilot)' })).toBeChecked();
  await page.getByRole('radio', { name: 'Factory-managed (local SDK)' }).click();
  await page.getByLabelText('Planner model').selectOptions('gpt-5');
  const plannerEffort = page.getByLabelText('Planner effort');
  await vi.waitFor(() => expect(optionNames(plannerEffort.element())).toEqual(['Default', 'low', 'high']));
  await plannerEffort.selectOptions('high');
  const implementer = page.getByLabelText('Implementer model');
  await vi.waitFor(() => expect(optionNames(implementer.element())).toEqual(['Choose a model', 'GPT-5', 'GPT-5 mini', 'Claude Sonnet 4.5']));
  await implementer.selectOptions('gpt-5');
  const effort = page.getByLabelText('Implementer effort');
  await vi.waitFor(() => expect(optionNames(effort.element())).toEqual(['Default', 'low', 'high']));
  await effort.selectOptions('low');
  await page.getByLabelText('Reviewer model').selectOptions('claude-sonnet-4.5');
  await page.getByLabelText('Merger model').selectOptions('gpt-5-mini');
  await startButton().click();
  await vi.waitFor(() => expect(onStarted).toHaveBeenCalledWith('run-2'));
  expect(bodies).toEqual([{
    startRequestId: expect.any(String), workItemKey: '42', copilotAccountId: 'copilot-1', workMode: 'factory_managed',
    planner: { model: 'gpt-5', reasoningEffort: 'high' }, implementer: { model: 'gpt-5', reasoningEffort: 'low' },
    reviewer: { model: 'claude-sonnet-4.5' }, merger: { model: 'gpt-5-mini' },
  }]);
});

it('notes a same-family reviewer', async () => {
  launch(runOptions());
  await configureButton().click();
  const reviewer = page.getByLabelText('Reviewer model');
  const note = page.getByText('Same family as the implementer.');
  await vi.waitFor(() => expect(optionNames(reviewer.element())).toEqual(['Choose a model', 'Claude Sonnet 4.5', 'GPT-5', 'GPT-5 mini']));
  await expect.element(reviewer).toHaveValue('claude-sonnet-4.5');
  await expect.element(note).not.toBeInTheDocument();
  await reviewer.selectOptions('gpt-5-mini');
  await expect.element(reviewer).toHaveAccessibleDescription('Same family as the implementer.');
  await page.getByLabelText('Implementer model').selectOptions('claude-sonnet-4.5');
  await vi.waitFor(() => expect(optionNames(reviewer.element())).toEqual(['Choose a model', 'GPT-5', 'GPT-5 mini', 'Claude Sonnet 4.5']));
  await expect.element(note).not.toBeInTheDocument();
});

it.each([
  ['a network failure', () => Promise.reject(new TypeError('Failed to fetch'))],
  ['a server error after commit', () => Response.json({ code: 'INTERNAL_ERROR' }, { status: 500 })],
  ['a checkpoint conflict after commit', () => Response.json({ code: 'RUN_STATE_CHANGED' }, {
    status: 409, headers: { 'X-Effect-State': 'uncertain' },
  })],
  ['a timeout', () => Response.json({ code: 'TIMEOUT' }, { status: 408 })],
  ['a response with no readable refusal code', () => new Response(null, { status: 409 })],
  ['rate limiting', () => Response.json({ code: 'RATE_LIMITED' }, { status: 429 })],
  ['a receipt that is not planning', () => Response.json({ runId: 'run-3', state: 'queued' }, { status: 202 })],
  ['a receipt without a run ID', () => Response.json({ state: 'planning' }, { status: 202 })],
  ['an unsafe run ID', () => Response.json({ runId: 'not/a/run', state: 'planning' }, { status: 202 })],
])('retries with the same startRequestId after %s', async (_outcome, unconfirmed: () => Response | Promise<Response>) => {
  const bodies: string[] = [];
  const { onStarted } = launch(runOptions(), (init) => {
    bodies.push(String(init.body));
    return bodies.length === 1 ? unconfirmed() : Response.json({ runId: 'run-3', state: 'planning' }, { status: 202 });
  });
  await startButton().click();
  await vi.waitFor(() => {
    expect(onStarted).not.toHaveBeenCalled();
    expect(target.textContent).toContain("Start wasn't confirmed. Retrying uses the same request.");
  });
  expect(toastTarget.textContent).not.toContain('Run started');
  await expect.element(startButton()).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Retry start' }).click();
  await vi.waitFor(() => expect(onStarted).toHaveBeenCalledWith('run-3'));
  expect(onStarted).toHaveBeenCalledOnce();
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toBe(bodies[0]);
});

it.each([
  ['click', async (button: HTMLButtonElement) => { await button.click(); }],
  ['Enter', async (button: HTMLButtonElement) => { button.focus(); await userEvent.keyboard('{Enter}'); }],
  ['Space', async (button: HTMLButtonElement) => { button.focus(); await userEvent.keyboard(' '); }],
] as const)('navigates once to the exact run after %s activation', async (_activation, activate) => {
  const { navigate } = launch(runOptions(), () => Response.json({ runId: 'run:42', state: 'planning' }, { status: 202 }));
  await startButton().click();
  const toast = page.getByRole('button', { name: 'Run started · #42 Document startup' });
  await expect.element(toast).toBeVisible();
  const button = toast.element() as HTMLButtonElement;
  await activate(button);
  await vi.waitFor(() => expect(navigate).toHaveBeenCalledExactlyOnceWith('/runs/run%3A42'));
  await expect.element(toast).not.toBeInTheDocument();
});

it('does not toast while a run start is pending or after it fails', async () => {
  const pending = Promise.withResolvers<Response>();
  launch(runOptions(), () => pending.promise);
  await startButton().click();
  await expect.element(page.getByRole('button', { name: 'Run started · #42 Document startup' })).not.toBeInTheDocument();
  pending.resolve(Response.json({ code: 'RUN_ALREADY_ACTIVE' }, { status: 409 }));
  await expect.element(page.getByRole('alert')).toHaveTextContent('A run is already active for this issue.');
  await expect.element(page.getByRole('button', { name: 'Run started · #42 Document startup' })).not.toBeInTheDocument();
});

it('keeps separate toast destinations for rapid starts', async () => {
  let started = 0;
  const { navigate, onStarted, onAccessLost, toasts } = launch(runOptions(), () =>
    Response.json({ runId: `run-${++started}`, state: 'planning' }, { status: 202 }));
  const secondTarget = document.createElement('div');
  document.body.append(secondTarget);
  const second = mount(RunLaunch, {
    target: secondTarget,
    context: shellContext({ showToast: toasts.show, navigate }),
    props: {
      issue, connectionId: 'r.1', lifetime: new AbortController().signal, onStarted, onAccessLost,
    },
  });
  try {
    const buttons = page.getByRole('button', { name: 'Start run', exact: true });
    await vi.waitFor(() => expect(buttons.elements()).toHaveLength(2));
    const [first, secondStart] = buttons.elements() as HTMLButtonElement[];
    first!.click();
    secondStart!.click();
    await vi.waitFor(() => expect(toasts.entries).toHaveLength(2));
    const notifications = page.getByRole('button', { name: 'Run started · #42 Document startup' }).elements();
    await (notifications[0] as HTMLButtonElement).click();
    await (notifications[1] as HTMLButtonElement).click();
    expect(navigate.mock.calls).toEqual([['/runs/run-1'], ['/runs/run-2']]);
  } finally {
    await unmount(second);
    secondTarget.remove();
  }
});

it.each([
  ['RUN_ALREADY_ACTIVE', 'A run is already active for this issue.'],
  ['PIECE_OF_ACTIVE_RUN', 'This issue is a piece of an active run.'],
] as const)('shows %s as text', async (code, text) => {
  const { onStarted } = launch(runOptions(), () => Response.json({ code }, { status: 409 }));
  await startButton().click();
  await expect.element(page.getByRole('alert')).toHaveTextContent(text);
  expect(target.textContent).not.toContain(code);
  expect(target.textContent).not.toContain('Retry start');
  expect(onStarted).not.toHaveBeenCalled();
});

it('requires fresh options and an explicit runtime choice after GitHub assignment is refused', async () => {
  const starts: unknown[] = [];
  const { fetcher, onStarted } = launch(runOptions(), (init) => {
    starts.push(JSON.parse(String(init.body)));
    return starts.length === 1 ? Response.json({
      code: 'CAPABILITY_UNAVAILABLE', fields: [{ field: 'workMode', code: 'COPILOT_NOT_ASSIGNABLE' }],
    }, { status: 409 }) : Response.json({ runId: 'run-2', state: 'planning' }, { status: 202 });
  });
  const github = page.getByRole('radio', { name: 'GitHub-managed (@copilot)' });
  const factory = page.getByRole('radio', { name: 'Factory-managed (local SDK)' });
  await configureButton().click();
  await github.click();
  await startButton().click();
  await expect.element(page.getByRole('alert')).toHaveTextContent("Copilot can't be assigned issues in this repository.");
  await expect.element(startButton()).not.toBeInTheDocument();

  fetcher.mockResolvedValueOnce(Response.json(runOptions({
    workModes: { github_managed: unavailable('COPILOT_NOT_ASSIGNABLE'), factory_managed: available },
  })));
  await page.getByRole('button', { name: 'Retry loading options' }).click();
  await expect.element(github).toBeDisabled();
  await expect.element(factory).toBeEnabled();
  expect(target.querySelector('input[type="radio"]:checked')).toBeNull();
  await expect.element(startButton()).toBeDisabled();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(startButton()).toBeDisabled();
  await expect.element(startButton()).toHaveAccessibleDescription('Choose a runtime in Configure run.');
  await configureButton().click();
  await factory.click();
  expect(starts).toMatchObject([{ workMode: 'github_managed' }]);
  expect(onStarted).not.toHaveBeenCalled();
  await startButton().click();
  await vi.waitFor(() => expect(onStarted).toHaveBeenCalledWith('run-2'));
  expect(starts).toMatchObject([{ workMode: 'github_managed' }, { workMode: 'factory_managed' }]);
});

it('can recheck a still-unavailable offer without starting or silently choosing a runtime', async () => {
  const unverified = 'COPILOT_ASSIGNMENT_UNVERIFIED';
  const { fetcher } = launch(runOptions(), () => Response.json({
    code: 'CAPABILITY_UNAVAILABLE', fields: [{ field: 'workMode', code: unverified }],
  }, { status: 409 }));
  await configureButton().click();
  const github = page.getByRole('radio', { name: 'GitHub-managed (@copilot)' });
  await github.click();
  await startButton().click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/could not verify.*Copilot/i);
  fetcher.mockResolvedValueOnce(Response.json(runOptions({
    start: unavailable(unverified), defaults: null,
    workModes: { github_managed: unavailable(unverified), factory_managed: unavailable('GIT_UNAVAILABLE') },
  })));
  await page.getByRole('button', { name: 'Retry loading options' }).click();
  await expect.element(github).toBeDisabled();
  await expect.element(github).toHaveAccessibleDescription(/could not verify.*Copilot/i);
  await expect.element(startButton()).toBeDisabled();
  fetcher.mockResolvedValueOnce(Response.json(runOptions()));
  await page.getByRole('button', { name: 'Reload options' }).click();
  await expect.element(github).toBeEnabled();
  expect(target.querySelector('input[type="radio"]:checked')).toBeNull();
  await expect.element(startButton()).toBeDisabled();
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    '/api/connections/r.1/run-options', '/api/auth/csrf', '/api/connections/r.1/runs',
    '/api/connections/r.1/run-options?refresh=1', '/api/connections/r.1/run-options?refresh=1',
  ]);
});

it('removes a quick start when write access is lost, even if the next options read fails', async () => {
  const { fetcher } = launch(runOptions(), () => Response.json({
    code: 'CAPABILITY_UNAVAILABLE', fields: [{ field: 'workMode', code: 'WRITE_ACCESS_REQUIRED' }],
  }, { status: 409 }));
  await startButton().click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('You need write access to this repository.');
  await expect.element(startButton()).not.toBeInTheDocument();
  fetcher.mockResolvedValueOnce(new Response(null, { status: 502 }));
  await page.getByRole('button', { name: 'Retry loading options' }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not check run options.');
  await expect.element(startButton()).not.toBeInTheDocument();
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    '/api/connections/r.1/run-options', '/api/auth/csrf', '/api/connections/r.1/runs', '/api/connections/r.1/run-options?refresh=1',
  ]);
});

it('points to Settings when the selected account needs authorization at start', async () => {
  launch(runOptions(), () => Response.json({
    code: 'CAPABILITY_UNAVAILABLE', fields: [{ field: 'workMode', code: 'REAUTH_REQUIRED' }],
  }, { status: 409 }));
  await startButton().click();
  await expect.element(page.getByRole('alert')).toBeVisible();
  expect(target.textContent).toContain('Reconnect your GitHub or Copilot authorization');
  await expect.element(page.getByRole('link', { name: 'Open settings' })).toHaveAttribute('href', '/settings/copilot');
});

it.each([undefined, 'NEW_BLOCKER'])('offers a safe read-only retry for an unrecognized launch refusal (%s)', async (code) => {
  launch(runOptions(), () => Response.json({
    code: 'CAPABILITY_UNAVAILABLE', fields: code && [{ field: 'workMode', code }],
  }, { status: 409 }));
  await startButton().click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('The selected run options are unavailable. Reload them before starting a run.');
  await expect.element(page.getByRole('button', { name: 'Retry loading options' })).toBeVisible();
  expect(target.textContent).not.toMatch(/NEW_BLOCKER|CAPABILITY_UNAVAILABLE|Retry start/);
});

it.each(['loading run options', 'starting'] as const)('hands an access problem while %s to onAccessLost', async (phase) => {
  const denied = () => Response.json({ code: 'ACCESS_DENIED' }, { status: 403 });
  const { onAccessLost, onStarted } = launch(phase === 'starting' ? runOptions() : denied(), denied, true);
  if (phase === 'starting') await startButton().click();
  await vi.waitFor(() => expect(onAccessLost).toHaveBeenCalledOnce());
  expect(accessProblem(onAccessLost.mock.calls[0]?.[0])).toBe('ACCESS_DENIED');
  expect(target.querySelector('[role="alert"]')).toBeNull();
  expect(onStarted).not.toHaveBeenCalled();
});

it('retries an option read without starting work and links the unmet prerequisite', async () => {
  const { onAccessLost, fetcher } = launch(new Response(null, { status: 502 }));
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not check run options.');
  fetcher.mockResolvedValueOnce(Response.json(runOptions({ start: unavailable('COPILOT_ACCOUNT_REQUIRED') })));
  await page.getByRole('button', { name: 'Retry loading options' }).click();
  await expect.element(page.getByRole('link', { name: 'Open settings' })).toHaveAttribute('href', '/settings/copilot');
  await expect.element(startButton()).toBeDisabled();
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/connections/r.1/run-options', '/api/connections/r.1/run-options?refresh=1']);
  expect(onAccessLost).toHaveBeenCalledOnce();
});

it('withdraws a valid offer while refreshing and rejects an incomplete response', async () => {
  const { fetcher } = launch(runOptions());
  await expect.element(startButton()).toBeEnabled();
  const reload = Promise.withResolvers<Response>();
  fetcher.mockReturnValueOnce(reload.promise);
  await page.getByRole('button', { name: 'Reload options' }).click();
  await expect.element(startButton()).not.toBeInTheDocument();
  reload.resolve(Response.json({ items: [], nextCursor: null }));
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not check run options.');
  fetcher.mockResolvedValueOnce(Response.json(runOptions()));
  await page.getByRole('button', { name: 'Retry loading options' }).click();
  await expect.element(startButton()).toBeDisabled();
  expect(target.querySelector('input[type="radio"]:checked')).toBeNull();
  expect(fetcher.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
});

it.each([
  [401, 'AUTH_REQUIRED', '/settings'],
  [403, 'ACCESS_DENIED', '/settings/repository'],
] as const)('offers recovery rather than Start if a %s access error is not handled by the page', async (status, code, href) => {
  launch(Response.json({ code }, { status }));
  await expect.element(page.getByRole('link', { name: 'Open settings' })).toHaveAttribute('href', href);
  await expect.element(startButton()).not.toBeInTheDocument();
});

it('keeps a delayed option retry single-flight and discards its result after the launcher is closed', async () => {
  const { fetcher, onStarted, onAccessLost } = launch(new Response(null, { status: 503 }));
  const retry = page.getByRole('button', { name: 'Retry loading options' });
  await expect.element(retry).toBeVisible();
  const held = Promise.withResolvers<Response>();
  fetcher.mockReturnValueOnce(held.promise);
  const trigger = retry.element() as HTMLButtonElement;
  trigger.click();
  trigger.click();
  await expect.poll(() => fetcher.mock.calls.length).toBe(2);
  await unmount(app!);
  app = undefined;
  held.resolve(Response.json(runOptions()));
  await new Promise(requestAnimationFrame);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(onAccessLost).toHaveBeenCalledOnce();
  expect(onStarted).not.toHaveBeenCalled();
});

it.each(['panel', 'connection', 'owner'])('does not dispatch a standalone launch if its %s retires during CSRF', async (retired) => {
  const csrf = Promise.withResolvers<Response>();
  const { onStarted, fetcher, drafts } = launch(runOptions(), () => Response.json({ runId: 'run-4', state: 'planning' }, { status: 202 }));
  await expect.element(startButton()).toBeEnabled();
  fetcher.mockReturnValueOnce(csrf.promise);
  await startButton().click();
  await expect.poll(() => fetcher.mock.calls.at(-1)?.[0]).toBe('/api/auth/csrf');
  if (retired === 'panel') {
    await unmount(app!);
    app = undefined;
  } else if (retired === 'connection') drafts.retireConnection('r.1');
  else drafts.retire();
  csrf.resolve(Response.json({ csrfToken: 'token' }));
  await new Promise(requestAnimationFrame);
  expect(fetcher.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  expect(onStarted).not.toHaveBeenCalled();
});

it('does not report a start that finishes after the launcher closes', async () => {
  const receipt = Promise.withResolvers<Response>();
  const posted = Promise.withResolvers<void>();
  const { onStarted } = launch(runOptions(), () => {
    posted.resolve();
    return receipt.promise;
  });
  await startButton().click();
  await posted.promise;
  if (app) await unmount(app);
  app = undefined;
  const response = Response.json({ runId: 'run-4', state: 'planning' }, { status: 202 });
  const parsed = Promise.withResolvers<void>();
  const json = response.json.bind(response);
  vi.spyOn(response, 'json').mockImplementation(async () => {
    const body: unknown = await json();
    parsed.resolve();
    return body;
  });
  receipt.resolve(response);
  await parsed.promise;
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(onStarted).not.toHaveBeenCalled();
});

it('offers planner and merger models for GitHub-managed work without implementer or reviewer controls', async () => {
  const bodies: unknown[] = [];
  const { onStarted } = launch(runOptions({
    workModes: { github_managed: available, factory_managed: unavailable('CLOUD_SESSIONS_UNAVAILABLE') },
    defaults: {
      workMode: 'github_managed', planner: { model: 'gpt-5-mini' }, implementer: { model: 'auto' }, reviewer: { model: 'auto' },
      merger: { model: 'gpt-5-mini' },
    },
  }), (init) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({ runId: 'run-5', state: 'planning' }, { status: 202 });
  });
  await configureButton().click();
  const github = page.getByRole('radio', { name: 'GitHub-managed (@copilot)' });
  const factory = page.getByRole('radio', { name: 'Factory-managed (local SDK)' });
  await expect.element(github).toBeChecked();
  await expect.element(factory).toBeDisabled();
  await expect.element(factory).toHaveAccessibleDescription("GitHub doesn't let Software Factory start Copilot cloud sessions yet.");
  await expect.element(page.getByText("Copilot's work in the pull request uses GitHub's Auto model.")).toBeVisible();
  expect(page.getByLabelText('Planner effort').query()).toBeNull();
  expect(page.getByLabelText('Implementer model').query()).toBeNull();
  expect(page.getByLabelText('Reviewer model').query()).toBeNull();
  await expect.element(page.getByLabelText('Merger model')).toHaveValue('gpt-5-mini');
  await page.getByLabelText('Planner model').selectOptions('gpt-5');
  await page.getByLabelText('Merger model').selectOptions('claude-sonnet-4.5');
  await startButton().click();
  await vi.waitFor(() => expect(onStarted).toHaveBeenCalledWith('run-5'));
  expect(bodies).toEqual([{
    startRequestId: expect.any(String), workItemKey: '42', copilotAccountId: 'copilot-1',
    workMode: 'github_managed', planner: { model: 'gpt-5' }, merger: { model: 'claude-sonnet-4.5' },
  }]);
});

it('sends the implementer fallback when configuring a GitHub-managed run', async () => {
  const bodies: unknown[] = [];
  const { onStarted } = launch(runOptions({
    workModes: { github_managed: available, factory_managed: unavailable('CLOUD_SESSIONS_UNAVAILABLE') },
    defaults: {
      workMode: 'github_managed', planner: { model: 'gpt-5' }, implementer: { model: 'gpt-5' },
      reviewer: { model: 'gpt-5' }, merger: { model: 'auto' },
    },
  }), (init) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({ runId: 'run-auto', state: 'planning' }, { status: 202 });
  });
  await configureButton().click();
  await expect.element(page.getByLabelText('Merger model')).toHaveValue('auto');
  await startButton().click();
  await vi.waitFor(() => expect(onStarted).toHaveBeenCalledWith('run-auto'));
  expect(bodies).toMatchObject([{ merger: { model: 'auto' } }]);
});

it('defaults to the first available work mode when defaults are absent or unavailable', async () => {
  const bodies: unknown[] = [];
  const { onStarted } = launch(runOptions({
    workModes: { github_managed: available, factory_managed: unavailable('CLOUD_SESSIONS_UNAVAILABLE') },
    defaults: {
      workMode: 'github_managed', planner: { model: 'gpt-5' }, implementer: { model: 'auto' }, reviewer: { model: 'auto' },
      merger: { model: 'gpt-5-mini' },
    },
  }), (init) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({ runId: 'run-6', state: 'planning' }, { status: 202 });
  });
  await startButton().click();
  await vi.waitFor(() => expect(onStarted).toHaveBeenCalledWith('run-6'));
  expect(bodies).toEqual([{
    startRequestId: expect.any(String), workItemKey: '42', copilotAccountId: 'copilot-1',
    workMode: 'github_managed', planner: { model: 'gpt-5' }, merger: { model: 'gpt-5-mini' },
  }]);
});

it('quick-launches and configures Factory-managed (local SDK) when GitHub-managed is unavailable, and explains GIT_UNAVAILABLE', async () => {
  const bodies: unknown[] = [];
  const { onStarted } = launch(runOptions({
    workModes: { github_managed: unavailable('COPILOT_NOT_ASSIGNABLE'), factory_managed: available },
    defaults: {
      workMode: 'factory_managed', planner: { model: 'gpt-5', reasoningEffort: 'low' },
      implementer: { model: 'gpt-5', reasoningEffort: 'high' }, reviewer: { model: 'claude-sonnet-4.5' },
      merger: { model: 'claude-sonnet-4.5' },
    },
  }), (init) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({ runId: 'run-local', state: 'planning' }, { status: 202 });
  });
  await startButton().click();
  await vi.waitFor(() => expect(onStarted).toHaveBeenCalledWith('run-local'));
  expect(bodies).toEqual([{
    startRequestId: expect.any(String), workItemKey: '42', copilotAccountId: 'copilot-1',
    workMode: 'factory_managed', planner: { model: 'gpt-5', reasoningEffort: 'low' },
    implementer: { model: 'gpt-5', reasoningEffort: 'high' }, reviewer: { model: 'claude-sonnet-4.5' },
    merger: { model: 'claude-sonnet-4.5' },
  }]);
  await unmount(app!);
  app = undefined;

  launch(runOptions({
    workModes: { github_managed: available, factory_managed: unavailable('GIT_UNAVAILABLE') },
    defaults: {
      workMode: 'github_managed', planner: { model: 'gpt-5' }, implementer: { model: 'auto' }, reviewer: { model: 'auto' },
    },
  }));
  await configureButton().click();
  const factory = page.getByRole('radio', { name: 'Factory-managed (local SDK)' });
  await expect.element(factory).toBeDisabled();
  await expect.element(factory).toHaveAccessibleDescription('Git (2.38 or newer) is not available on the factory host.');
});
