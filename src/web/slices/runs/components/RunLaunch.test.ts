import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { IssueDetailDto } from '../../../../shared/slices/issues/schemas.js';
import type { RunOptionsDto } from '../../../../shared/slices/runs/schemas.js';
import { accessProblem } from '../../../shell/http/client.js';
import { shellContext } from '../../../shell/context.js';
import type { RunLaunchControl } from '../types.js';
import RunLaunch from './RunLaunch.svelte';

type Options = RunOptionsDto;

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  vi.unstubAllGlobals();
  target.remove();
});

const issue: IssueDetailDto['issue'] = {
  key: '42', title: 'Document startup', url: 'https://github.com/org/repo/issues/42', state: 'open', author: null,
  createdAt: '2026-11-28T10:00:00.000Z', assignees: [], revision: null, linkedPr: null,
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

function launch(options: Options | Response, { refusal, accessLost = false, ...state }: {
  refusal?: string; accessLost?: boolean; state?: RunLaunchControl['state']; retryHint?: string;
} = {}) {
  const onAccessLost = vi.fn((_error: unknown) => accessLost);
  const control = {
    state: undefined, ...state,
    accessUnverified: vi.fn<RunLaunchControl['accessUnverified']>(),
    start: vi.fn<RunLaunchControl['start']>(),
    retry: vi.fn<RunLaunchControl['retry']>(),
  };
  // The launcher only reads. The queue behind the control sends the start.
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url === '/api/connections/r.1/run-options') return options instanceof Response ? options : Response.json(options);
    throw new Error(`Unexpected request: ${url}`);
  });
  vi.stubGlobal('fetch', fetcher);
  app = mount(RunLaunch, {
    target,
    context: shellContext({}),
    props: { issue, connectionId: 'r.1', lifetime: new AbortController().signal, onAccessLost, initialRefusal: refusal, control },
  });
  return { control, onAccessLost, fetcher };
}

const optionNames = (select: Element) => [...select.querySelectorAll('option')].map((option) => option.textContent);
const startButton = () => page.getByRole('button', { name: 'Start run', exact: true });
const configureButton = () => page.getByRole('button', { name: 'Configure run' });

it('shows only eligible work modes for Classic Git and starts the factory-managed choice', async () => {
  const { control } = launch(runOptions({ workModes: { factory_managed: available, github_managed: unavailable('PLATFORM_UNSUPPORTED') } }));
  await expect.element(startButton()).toBeEnabled();
  expect(target.textContent).toMatch(/Factory-managed.*Planner: gpt-5-mini/);
  await configureButton().click();
  await expect.element(page.getByRole('radio', { name: 'Factory-managed (local SDK)' })).toBeChecked();
  expect(target.querySelectorAll('input[type=radio]')).toHaveLength(1);
  await configureButton().click();
  await startButton().click();
  expect(control.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workMode: 'factory_managed' }));
});

it('shows a non-intrusive notice about artifact-branch metadata visibility', async () => {
  launch(runOptions());
  await expect.element(
    page.getByText(/Run metadata \(including custom instructions and feedback\) is synced to the repository's artifact branch/),
  ).toBeVisible();
});

it('hands the defaults to its control, planner included, and sends nothing itself', async () => {
  const { control, fetcher } = launch(runOptions());
  await startButton().click();
  expect(control.start).toHaveBeenCalledExactlyOnceWith({
    copilotAccountId: 'copilot-1', workMode: 'factory_managed', planner: { model: 'gpt-5-mini' },
    implementer: { model: 'gpt-5', reasoningEffort: 'high' }, reviewer: { model: 'claude-sonnet-4.5' },
    merger: { model: 'claude-sonnet-4.5' },
  });
  expect(fetcher).toHaveBeenCalledOnce();
});

it('offers no second start while its control is starting', async () => {
  const { control, fetcher } = launch(runOptions(), { state: 'starting' });
  await expect.element(page.getByRole('button', { name: 'Starting run...' })).toBeDisabled();
  expect(target.querySelectorAll('button')).toHaveLength(1);
  expect(fetcher).not.toHaveBeenCalled();
  expect(control.start).not.toHaveBeenCalled();
});

it.each([undefined, 'Switch every worktree away first.'])('retries an unconfirmed start through its control (hint: %s)', async (retryHint) => {
  const { control } = launch(runOptions(), { state: 'retry', ...(retryHint && { retryHint }) });
  await expect.element(page.getByRole('status')).toHaveTextContent(
    `Start wasn't confirmed. Retrying uses the same request. ${retryHint ?? ''}`.trim());
  await expect.element(startButton()).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Retry start' }).click();
  expect(control.retry).toHaveBeenCalledOnce();
  expect(control.start).not.toHaveBeenCalled();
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
  const { control } = launch(runOptions({
    workModes: { github_managed: unavailable('MODE_DISABLED'), factory_managed: available },
    defaults: { ...runOptions().defaults!, workMode: 'github_managed' },
  }));
  await expect.element(startButton()).toBeDisabled();
  await expect.element(page.getByRole('link', { name: 'Open settings' })).toHaveAttribute('href', '/settings#runtimes');
  expect(control.start).not.toHaveBeenCalled();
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
  const { control } = launch(runOptions({
    defaults: {
      workMode: 'github_managed', planner: { model: 'gpt-5-mini' }, implementer: { model: 'assign-only' }, reviewer: { model: 'gpt-5' },
      merger: { model: 'claude-sonnet-4.5' },
    },
  }));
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
  expect(control.start).toHaveBeenCalledExactlyOnceWith({
    copilotAccountId: 'copilot-1', workMode: 'factory_managed',
    planner: { model: 'gpt-5', reasoningEffort: 'high' }, implementer: { model: 'gpt-5', reasoningEffort: 'low' },
    reviewer: { model: 'claude-sonnet-4.5' }, merger: { model: 'gpt-5-mini' },
  });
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
  ['RUN_ALREADY_ACTIVE', 'A run is already active for this issue.'],
  ['PIECE_OF_ACTIVE_RUN', 'This issue is a piece of an active run.'],
] as const)('shows the refusal %s as text', async (code, text) => {
  launch(runOptions(), { refusal: code });
  await expect.element(page.getByRole('alert')).toHaveTextContent(text);
  expect(target.textContent).not.toContain(code);
  await expect.element(startButton()).not.toBeInTheDocument();
});

it('requires fresh options and an explicit runtime choice after GitHub assignment is refused', async () => {
  const { control, fetcher } = launch(runOptions(), { refusal: 'COPILOT_NOT_ASSIGNABLE' });
  const factory = page.getByRole('radio', { name: 'Factory-managed (local SDK)' });
  await expect.element(page.getByRole('alert')).toHaveTextContent("Copilot can't be assigned issues in this repository.");
  await expect.element(startButton()).not.toBeInTheDocument();
  expect(fetcher).not.toHaveBeenCalled();

  fetcher.mockResolvedValueOnce(Response.json(runOptions({
    workModes: { github_managed: unavailable('COPILOT_NOT_ASSIGNABLE'), factory_managed: available },
  })));
  await page.getByRole('button', { name: 'Retry loading options' }).click();
  await expect.element(page.getByRole('radio', { name: 'GitHub-managed (@copilot)' })).toBeDisabled();
  await expect.element(factory).toBeEnabled();
  expect(target.querySelector('input[type="radio"]:checked')).toBeNull();
  await expect.element(startButton()).toBeDisabled();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(startButton()).toBeDisabled();
  await expect.element(startButton()).toHaveAccessibleDescription('Choose a runtime in Configure run.');
  await configureButton().click();
  await factory.click();
  expect(control.start).not.toHaveBeenCalled();
  await startButton().click();
  expect(control.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workMode: 'factory_managed' }));
});

it('can recheck a still-unavailable offer without starting or silently choosing a runtime', async () => {
  const unverified = 'COPILOT_ASSIGNMENT_UNVERIFIED';
  const { control, fetcher } = launch(runOptions(), { refusal: unverified });
  const github = page.getByRole('radio', { name: 'GitHub-managed (@copilot)' });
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
  expect(control.start).not.toHaveBeenCalled();
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    '/api/connections/r.1/run-options?refresh=1', '/api/connections/r.1/run-options?refresh=1',
  ]);
});

it('offers no start after write access is lost, even if the next options read fails', async () => {
  const { fetcher } = launch(runOptions(), { refusal: 'WRITE_ACCESS_REQUIRED' });
  await expect.element(page.getByRole('alert')).toHaveTextContent('You need write access to this repository.');
  fetcher.mockResolvedValueOnce(new Response(null, { status: 502 }));
  await page.getByRole('button', { name: 'Retry loading options' }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not check run options.');
  await expect.element(startButton()).not.toBeInTheDocument();
});

it('points to Settings when the selected account needs authorization at start', async () => {
  launch(runOptions(), { refusal: 'REAUTH_REQUIRED' });
  await expect.element(page.getByRole('alert')).toBeVisible();
  expect(target.textContent).toContain('Reconnect your GitHub or Copilot authorization');
  await expect.element(page.getByRole('link', { name: 'Open settings' })).toHaveAttribute('href', '/settings/copilot');
});

it.each(['CAPABILITY_UNAVAILABLE', 'NEW_BLOCKER'])('offers a safe read-only retry for the unrecognized refusal %s', async (refusal) => {
  launch(runOptions(), { refusal });
  await expect.element(page.getByRole('alert')).toHaveTextContent('The selected run options are unavailable. Reload them before starting a run.');
  await expect.element(page.getByRole('button', { name: 'Retry loading options' })).toBeVisible();
  expect(target.textContent).not.toMatch(/NEW_BLOCKER|CAPABILITY_UNAVAILABLE|Retry start/);
});

it.each(['ACCESS_DENIED', 'ACCESS_UNVERIFIED'])('hands %s while loading run options to onAccessLost', async (code) => {
  const { control, onAccessLost } = launch(Response.json({ code }, { status: code === 'ACCESS_DENIED' ? 403 : 503 }), { accessLost: true });
  await vi.waitFor(() => expect(onAccessLost).toHaveBeenCalledOnce());
  expect(accessProblem(onAccessLost.mock.calls[0]?.[0])).toBe(code);
  expect(control.accessUnverified).toHaveBeenCalledTimes(code === 'ACCESS_UNVERIFIED' ? 1 : 0);
  expect(target.querySelector('[role="alert"]')).toBeNull();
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
  const { control, fetcher } = launch(runOptions());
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
  expect(control.start).not.toHaveBeenCalled();
});

it.each([
  [401, 'AUTH_REQUIRED', '/settings'],
  [403, 'ACCESS_DENIED', '/repositories?connection=r.1'],
] as const)('offers recovery rather than Start if a %s access error is not handled by the page', async (status, code, href) => {
  launch(Response.json({ code }, { status }));
  await expect.element(page.getByRole('link', { name: status === 403 ? 'Open Repositories' : 'Open settings' })).toHaveAttribute('href', href);
  await expect.element(startButton()).not.toBeInTheDocument();
});

it('keeps a delayed option retry single-flight and discards its result after the launcher is closed', async () => {
  const { fetcher, onAccessLost } = launch(new Response(null, { status: 503 }));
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
});

it('offers planner and merger models for GitHub-managed work without implementer or reviewer controls', async () => {
  const { control } = launch(runOptions({
    workModes: { github_managed: available, factory_managed: unavailable('GIT_UNAVAILABLE') },
    defaults: {
      workMode: 'github_managed', planner: { model: 'gpt-5-mini' }, implementer: { model: 'auto' }, reviewer: { model: 'auto' },
      merger: { model: 'gpt-5-mini' },
    },
  }));
  await configureButton().click();
  const github = page.getByRole('radio', { name: 'GitHub-managed (@copilot)' });
  const factory = page.getByRole('radio', { name: 'Factory-managed (local SDK)' });
  await expect.element(github).toBeChecked();
  await expect.element(factory).toBeDisabled();
  await expect.element(factory).toHaveAccessibleDescription('Git (2.38 or newer) is not available on the factory host.');
  await expect.element(page.getByText("Copilot's work in the pull request uses GitHub's Auto model.")).toBeVisible();
  expect(page.getByLabelText('Planner effort').query()).toBeNull();
  expect(page.getByLabelText('Implementer model').query()).toBeNull();
  expect(page.getByLabelText('Reviewer model').query()).toBeNull();
  await expect.element(page.getByLabelText('Merger model')).toHaveValue('gpt-5-mini');
  await page.getByLabelText('Planner model').selectOptions('gpt-5');
  await page.getByLabelText('Merger model').selectOptions('claude-sonnet-4.5');
  await startButton().click();
  expect(control.start).toHaveBeenCalledExactlyOnceWith({
    copilotAccountId: 'copilot-1', workMode: 'github_managed', planner: { model: 'gpt-5' }, merger: { model: 'claude-sonnet-4.5' },
  });
});

it('sends the implementer fallback when configuring a GitHub-managed run', async () => {
  const { control } = launch(runOptions({
    workModes: { github_managed: available, factory_managed: unavailable('GIT_UNAVAILABLE') },
    defaults: {
      workMode: 'github_managed', planner: { model: 'gpt-5' }, implementer: { model: 'gpt-5' },
      reviewer: { model: 'gpt-5' }, merger: { model: 'auto' },
    },
  }));
  await configureButton().click();
  await expect.element(page.getByLabelText('Merger model')).toHaveValue('auto');
  await startButton().click();
  expect(control.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ merger: { model: 'auto' } }));
});

it('defaults to the first available work mode when defaults are absent or unavailable', async () => {
  const { control } = launch(runOptions({
    workModes: { github_managed: available, factory_managed: unavailable('GIT_UNAVAILABLE') },
    defaults: {
      workMode: 'github_managed', planner: { model: 'gpt-5' }, implementer: { model: 'auto' }, reviewer: { model: 'auto' },
      merger: { model: 'gpt-5-mini' },
    },
  }));
  await startButton().click();
  expect(control.start).toHaveBeenCalledExactlyOnceWith({
    copilotAccountId: 'copilot-1', workMode: 'github_managed', planner: { model: 'gpt-5' }, merger: { model: 'gpt-5-mini' },
  });
});

it('quick-launches and configures Factory-managed (local SDK) when GitHub-managed is unavailable, and explains GIT_UNAVAILABLE', async () => {
  const { control } = launch(runOptions({
    workModes: { github_managed: unavailable('COPILOT_NOT_ASSIGNABLE'), factory_managed: available },
    defaults: {
      workMode: 'factory_managed', planner: { model: 'gpt-5', reasoningEffort: 'low' },
      implementer: { model: 'gpt-5', reasoningEffort: 'high' }, reviewer: { model: 'claude-sonnet-4.5' },
      merger: { model: 'claude-sonnet-4.5' },
    },
  }));
  await startButton().click();
  expect(control.start).toHaveBeenCalledExactlyOnceWith({
    copilotAccountId: 'copilot-1', workMode: 'factory_managed', planner: { model: 'gpt-5', reasoningEffort: 'low' },
    implementer: { model: 'gpt-5', reasoningEffort: 'high' }, reviewer: { model: 'claude-sonnet-4.5' },
    merger: { model: 'claude-sonnet-4.5' },
  });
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
