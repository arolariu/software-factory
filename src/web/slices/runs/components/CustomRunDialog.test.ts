import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import CustomRunDialog from './CustomRunDialog.svelte';

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;

const options = {
  copilotAccountId: 'copilot-1', start: { available: true },
  workModes: { github_managed: { available: true }, factory_managed: { available: false, reasonCode: 'MODE_DISABLED' } },
  models: {
    availability: { available: true },
    items: [
      { id: 'gpt-5', name: 'GPT-5', family: 'openai', supportedEfforts: ['low'], workModes: ['github_managed'] },
      { id: 'claude-sonnet-4', name: 'Claude Sonnet 4', family: 'anthropic', supportedEfforts: [], workModes: ['github_managed'] },
    ],
  },
  defaults: {
    workMode: 'github_managed', planner: { model: 'gpt-5' }, implementer: { model: 'gpt-5' },
    reviewer: { model: 'claude-sonnet-4' },
  },
  limits: { maxPieces: 6, maxParallel: 3, maxPlanRevisions: 3, maxReviewRounds: 2 },
};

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

it('loads supported models, preselects the default, and returns the custom launch', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) =>
    url === '/api/connections/c1/run-options' ? Response.json(options) : new Response(null, { status: 404 })));
  const onConfirm = vi.fn();
  const trigger = document.createElement('button');
  trigger.textContent = 'Open custom run';
  document.body.append(trigger);
  trigger.focus();
  app = mount(CustomRunDialog, {
    target, props: { open: true, connectionId: 'c1', lifetime: new AbortController().signal, onConfirm },
  });
  const dialog = page.getByRole('dialog', { name: 'Custom agentic run' });
  await expect.element(page.getByLabelText('Planner model')).toHaveValue('gpt-5');
  await page.getByLabelText('Planner model').selectOptions('claude-sonnet-4');
  await expect.element(dialog.getByRole('list', { name: 'Launch preview' })).toMatchTextContent(/Planner: claude-sonnet-4.*GitHub.*Auto/);
  await page.getByLabelText('Custom instructions (optional)').fill('  Prefer a small change.\nAdd focused tests.  ');
  await expect.element(dialog.getByText('Ctrl Enter')).toBeVisible();
  await userEvent.keyboard('{Control>}{Enter}{/Control}');
  expect(onConfirm).toHaveBeenCalledWith({
    copilotAccountId: 'copilot-1', workMode: 'github_managed',
    planner: { model: 'claude-sonnet-4' },
    customInstructions: 'Prefer a small change.\nAdd focused tests.',
  });
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(page.elementLocator(trigger)).toHaveFocus();
  trigger.remove();
});

it('retries only the failed launch read in the same dialog', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, { status: 502 })).mockResolvedValueOnce(Response.json(options));
  vi.stubGlobal('fetch', fetcher);
  const onConfirm = vi.fn();
  app = mount(CustomRunDialog, {
    target, props: { open: true, connectionId: 'c1', lifetime: new AbortController().signal, onConfirm },
  });
  await page.getByRole('button', { name: 'Retry loading options' }).click();
  await expect.element(page.getByLabelText('Planner model')).toHaveValue('gpt-5');
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(Array(2).fill('/api/connections/c1/run-options'));
  expect(onConfirm).not.toHaveBeenCalled();
});

it('cancels on Escape without confirming and restores focus', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(options)));
  const onConfirm = vi.fn();
  const trigger = document.createElement('button');
  trigger.textContent = 'Open custom run';
  document.body.append(trigger);
  trigger.focus();
  app = mount(CustomRunDialog, {
    target, props: { open: true, connectionId: 'c1', lifetime: new AbortController().signal, onConfirm },
  });
  await expect.element(page.getByLabelText('Planner model')).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByRole('dialog', { name: 'Custom agentic run' })).not.toBeInTheDocument();
  await expect.element(page.elementLocator(trigger)).toHaveFocus();
  expect(onConfirm).not.toHaveBeenCalled();
  trigger.remove();
});

it('shows loading state, falls back to first supported model, and closes on backdrop click', async () => {
  const pending = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', vi.fn(() => pending.promise));
  const onConfirm = vi.fn();
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('tabindex', '0');
  document.body.append(svg);
  svg.focus();
  app = mount(CustomRunDialog, {
    target, props: { open: true, connectionId: 'c1', lifetime: new AbortController().signal, onConfirm },
  });
  await expect.element(page.getByText('Loading run options…')).toBeVisible();
  pending.resolve(Response.json({
    ...options,
    defaults: { ...options.defaults, planner: { model: 'missing-model' } },
  }));
  await expect.element(page.getByLabelText('Planner model')).toHaveValue('gpt-5');
  const dialogEl = target.querySelector('dialog') as HTMLDialogElement;
  dialogEl.querySelector('.head')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  expect(dialogEl.open).toBe(true);
  dialogEl.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await expect.element(page.getByRole('dialog', { name: 'Custom agentic run' })).not.toBeInTheDocument();
  expect(onConfirm).not.toHaveBeenCalled();
  svg.remove();
});

it('shows notices when run options fail, runs are unavailable, defaults are missing, or no models match', async () => {
  const onConfirm = vi.fn();
  const cases = [
    { response: () => new Response(null, { status: 500 }), notice: 'Could not load run options. Try again.' },
    { response: () => Response.json({ ...options, start: { available: false, reasonCode: 'RUN_DISABLED' } }), notice: 'Runs are not available for this repository right now.' },
    { response: () => Response.json({ ...options, defaults: null }), notice: 'Runs are not available for this repository right now.', href: '/settings#agentic' },
    { response: () => Response.json({ ...options, models: { availability: { available: true }, items: [{ id: 'm1', name: 'M1', family: 'openai', supportedEfforts: [], workModes: ['factory_managed'] }] } }), notice: 'No models are available for this run.' },
  ];
  for (const entry of cases) {
    vi.stubGlobal('fetch', vi.fn(async () => entry.response()));
    app = mount(CustomRunDialog, {
      target, props: { open: true, connectionId: 'c1', lifetime: new AbortController().signal, onConfirm },
    });
    await expect.element(page.getByRole('alert')).toHaveTextContent(entry.notice);
    if (entry.href) await expect.element(page.getByRole('link', { name: /settings/i })).toHaveAttribute('href', entry.href);
    const confirmBtn = target.querySelector('button.primary') as HTMLButtonElement;
    expect(confirmBtn.getAttribute('aria-disabled')).toBe('true');
    confirmBtn.click();
    expect(onConfirm).not.toHaveBeenCalled();
    await unmount(app);
    app = undefined;
  }
});

it('points to the appropriate setting and refuses a custom start when the account is unavailable', async () => {
  const onConfirm = vi.fn();
  vi.stubGlobal('fetch', async () => Response.json({ ...options, start: { available: false, reasonCode: 'COPILOT_REAUTH_REQUIRED' } }));
  app = mount(CustomRunDialog, { target, props: { open: true, connectionId: 'c1', lifetime: new AbortController().signal, onConfirm } });
  await expect.element(page.getByRole('link', { name: 'Open settings' })).toHaveAttribute('href', '/settings/copilot');
  const confirm = page.getByRole('button', { name: 'Create work item and start run' });
  await expect.element(confirm).toHaveAttribute('aria-disabled', 'true');
  (confirm.element() as HTMLButtonElement).focus();
  await userEvent.keyboard('{Enter}');
  expect(onConfirm).not.toHaveBeenCalled();
});

it('ignores late option responses and errors after the dialog is cancelled', async () => {
  const onConfirm = vi.fn();
  const lateOk = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', vi.fn(() => lateOk.promise));
  app = mount(CustomRunDialog, {
    target, props: { open: true, connectionId: 'c1', lifetime: new AbortController().signal, onConfirm },
  });
  await expect.element(page.getByText('Loading run options…')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  lateOk.resolve(Response.json(options));
  await lateOk.promise;
  expect(target.querySelector('dialog')?.open).toBe(false);
  await unmount(app);

  const lateErr = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', vi.fn(() => lateErr.promise));
  app = mount(CustomRunDialog, {
    target, props: { open: true, connectionId: 'c1', lifetime: new AbortController().signal, onConfirm },
  });
  await expect.element(page.getByText('Loading run options…')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  lateErr.reject(new Error('network error'));
  await lateErr.promise.catch(() => {});
  expect(target.textContent).not.toContain('Could not load run options');
});

it('stays closed without fetching when mounted with open=false', async () => {
  const fetchSpy = vi.fn();
  vi.stubGlobal('fetch', fetchSpy);
  app = mount(CustomRunDialog, {
    target, props: { open: false, connectionId: 'c1', lifetime: new AbortController().signal, onConfirm: vi.fn() },
  });
  expect(target.querySelector('dialog')?.open).toBe(false);
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('displays the single active runtime when only one mode is available, including Factory-managed (local SDK)', async () => {
  const factoryOnly = {
    ...options,
    workModes: { github_managed: { available: false, reasonCode: 'MODE_DISABLED' }, factory_managed: { available: true } },
    models: {
      availability: { available: true },
      items: [
        { id: 'gpt-5', name: 'GPT-5', family: 'openai', supportedEfforts: ['high'], workModes: ['factory_managed'] },
        { id: 'claude-sonnet-4', name: 'Claude Sonnet 4', family: 'anthropic', supportedEfforts: [], workModes: ['factory_managed'] },
      ],
    },
    defaults: {
      workMode: 'factory_managed', planner: { model: 'gpt-5', reasoningEffort: 'high' },
      implementer: { model: 'gpt-5' }, reviewer: { model: 'claude-sonnet-4' }, merger: { model: 'gpt-5' },
    },
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(factoryOnly)));
  const onConfirm = vi.fn();
  app = mount(CustomRunDialog, {
    target, props: { open: true, connectionId: 'c1', lifetime: new AbortController().signal, onConfirm },
  });
  const dialog = page.getByRole('dialog', { name: 'Custom agentic run' });
  await expect.element(dialog.getByText('Factory-managed (local SDK)')).toBeVisible();
  expect(target.querySelectorAll('input[type="radio"]')).toHaveLength(0);
  await dialog.getByLabelText('Planner model').selectOptions('claude-sonnet-4');
  await dialog.getByLabelText('Custom instructions (optional)').fill('Keep it concise.');
  await dialog.getByRole('button', { name: 'Create work item and start run' }).click();
  expect(onConfirm).toHaveBeenCalledWith({
    copilotAccountId: 'copilot-1', workMode: 'factory_managed',
    planner: { model: 'claude-sonnet-4' },
    implementer: { model: 'gpt-5' }, reviewer: { model: 'claude-sonnet-4' }, merger: { model: 'gpt-5' },
    customInstructions: 'Keep it concise.',
  });
});

it('allows switching between GitHub-managed and Factory-managed when both runtimes are available', async () => {
  const bothModes = {
    ...options,
    workModes: { github_managed: { available: true }, factory_managed: { available: true } },
    models: {
      availability: { available: true },
      items: [
        { id: 'gh-only', name: 'GH Only', family: 'other', supportedEfforts: [], workModes: ['github_managed'] },
        { id: 'gpt-5', name: 'GPT-5', family: 'openai', supportedEfforts: ['low'], workModes: ['github_managed', 'factory_managed'] },
        { id: 'claude-sonnet-4', name: 'Claude Sonnet 4', family: 'anthropic', supportedEfforts: [], workModes: ['github_managed', 'factory_managed'] },
      ],
    },
    defaults: {
      workMode: 'github_managed', planner: { model: 'gh-only' }, implementer: { model: 'gpt-5' },
      reviewer: { model: 'claude-sonnet-4' }, merger: { model: 'auto' },
    },
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(bothModes)));
  const onConfirm = vi.fn();
  app = mount(CustomRunDialog, {
    target, props: { open: true, connectionId: 'c1', lifetime: new AbortController().signal, onConfirm },
  });
  const dialog = page.getByRole('dialog', { name: 'Custom agentic run' });
  const ghRadio = dialog.getByRole('radio', { name: 'GitHub-managed (@copilot)' });
  const factoryRadio = dialog.getByRole('radio', { name: 'Factory-managed (local SDK)' });
  await expect.element(ghRadio).toBeChecked();
  await expect.element(dialog.getByLabelText('Planner model')).toHaveValue('gh-only');

  await factoryRadio.click();
  await expect.element(factoryRadio).toBeChecked();
  await expect.element(dialog.getByLabelText('Planner model')).toHaveValue('gpt-5');
  await dialog.getByLabelText('Planner model').selectOptions('claude-sonnet-4');
  await expect.element(dialog.getByRole('list', { name: 'Launch preview' }))
    .toMatchTextContent(/Implementer: gpt-5.*default.*Reviewer: claude-sonnet-4.*Conflict resolution: claude-sonnet-4.*fallback/i);
  await dialog.getByRole('button', { name: 'Create work item and start run' }).click();
  expect(onConfirm).toHaveBeenCalledWith({
    copilotAccountId: 'copilot-1', workMode: 'factory_managed',
    planner: { model: 'claude-sonnet-4' },
    implementer: { model: 'gpt-5' }, reviewer: { model: 'claude-sonnet-4' }, merger: { model: 'claude-sonnet-4' },
  });
});

it('supports selecting BYOC runtime with runner picker and displays BYOC precondition reason when unavailable', async () => {
  const runnerDefault = '11111111-1111-4111-8111-111111111111';
  const runnerRelay = '22222222-2222-4222-8222-222222222222';
  const byocAvailable = {
    ...options,
    workModes: { github_managed: { available: true }, factory_managed: { available: true }, byoc: { available: true } },
    byocRunners: [
      { id: runnerRelay, name: 'remote-mac', online: true, linkPath: 'relay', capacity: 4, runningSessions: 1, engineAvailable: true, isDefault: false },
      { id: runnerDefault, name: 'local-box', online: true, linkPath: 'direct', capacity: 2, runningSessions: 0, engineAvailable: true, isDefault: true },
    ],
    models: {
      availability: { available: true },
      items: [
        { id: 'gpt-5', name: 'GPT-5', family: 'openai', supportedEfforts: ['low'], workModes: ['github_managed', 'factory_managed', 'byoc'] },
        { id: 'claude-sonnet-4', name: 'Claude Sonnet 4', family: 'anthropic', supportedEfforts: [], workModes: ['github_managed', 'factory_managed', 'byoc'] },
      ],
    },
    defaults: {
      workMode: 'github_managed', planner: { model: 'gpt-5' }, implementer: { model: 'gpt-5' },
      reviewer: { model: 'claude-sonnet-4' }, merger: { model: 'gpt-5' },
    },
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(byocAvailable)));
  const onConfirm = vi.fn();
  app = mount(CustomRunDialog, {
    target, props: { open: true, connectionId: 'c1', lifetime: new AbortController().signal, onConfirm },
  });
  const dialog = page.getByRole('dialog', { name: 'Custom agentic run' });
  const byocRadio = dialog.getByRole('radio', { name: 'BYOC (paired runner)' });
  await expect.element(dialog.getByText(/Pinned skills, plugins and HTTPS MCP/)).toBeVisible();
  await byocRadio.click();
  await expect.element(byocRadio).toBeChecked();

  const runnerSelect = dialog.getByLabelText('BYOC runner');
  await expect.element(runnerSelect).toHaveValue(runnerDefault);
  const optTexts = [...runnerSelect.element().querySelectorAll('option')].map((o) => o.textContent);
  expect(optTexts.some((t) => t?.includes('local-box') && t.includes('direct') && t.includes('0/2'))).toBe(true);
  expect(optTexts.some((t) => t?.includes('remote-mac') && t.includes('relay') && t.includes('1/4'))).toBe(true);

  await runnerSelect.selectOptions(runnerRelay);
  await dialog.getByRole('button', { name: 'Create work item and start run' }).click();
  expect(onConfirm).toHaveBeenCalledWith({
    copilotAccountId: 'copilot-1',
    workMode: 'byoc',
    runnerId: runnerRelay,
    planner: { model: 'gpt-5' },
    implementer: { model: 'gpt-5' },
    reviewer: { model: 'claude-sonnet-4' },
    merger: { model: 'gpt-5' },
  });
  await unmount(app);
  app = undefined;

  // When BYOC is unavailable, show the exact precondition reason text
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    ...byocAvailable,
    workModes: {
      github_managed: { available: true },
      factory_managed: { available: false, reasonCode: 'MODE_DISABLED' },
      byoc: { available: false, reasonCode: 'BYOC_RUNNER_OFFLINE' },
    },
  })));
  app = mount(CustomRunDialog, {
    target, props: { open: true, connectionId: 'c1', lifetime: new AbortController().signal, onConfirm },
  });
  await expect.element(page.getByText(/No paired BYOC runner is online right now\./)).toBeVisible();
  await unmount(app);
  app = undefined;

  // When default workMode is 'byoc', BYOC is preselected and offline / engine-unavailable runner options are disabled
  const runnerOffline = '33333333-3333-4333-8333-333333333333';
  const runnerNoEngine = '44444444-4444-4444-8444-444444444444';
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    ...byocAvailable,
    defaults: { ...byocAvailable.defaults, workMode: 'byoc' },
    byocRunners: [
      { id: runnerOffline, name: 'offline-box', online: false, linkPath: null, capacity: 2, runningSessions: 0, engineAvailable: true, isDefault: false },
      { id: runnerNoEngine, name: 'no-docker', online: true, linkPath: 'direct', capacity: 2, runningSessions: 0, engineAvailable: false, isDefault: false },
      { id: runnerDefault, name: 'local-box', online: true, linkPath: 'direct', capacity: 2, runningSessions: 0, engineAvailable: true, isDefault: true },
    ],
  })));
  app = mount(CustomRunDialog, {
    target, props: { open: true, connectionId: 'c1', lifetime: new AbortController().signal, onConfirm },
  });
  const byocDefaultDialog = page.getByRole('dialog', { name: 'Custom agentic run' });
  await expect.element(byocDefaultDialog.getByRole('radio', { name: 'BYOC (paired runner)' })).toBeChecked();
  const selectEl = byocDefaultDialog.getByLabelText('BYOC runner').element() as HTMLSelectElement;
  expect(selectEl.value).toBe(runnerDefault);
  const optionById = new Map([...selectEl.querySelectorAll('option')].map((opt) => [opt.value, opt]));
  expect(optionById.get(runnerOffline)?.disabled).toBe(true);
  expect(optionById.get(runnerNoEngine)?.disabled).toBe(true);
  expect(optionById.get(runnerDefault)?.disabled).toBe(false);
  await unmount(app);
  app = undefined;

  // When defaultMode is 'byoc' with byocRunners omitted, or when no work mode is available, dialog handles empty lists safely
  const { byocRunners: _omitted, ...withoutRunners } = byocAvailable;
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    ...withoutRunners,
    defaults: { ...byocAvailable.defaults, workMode: 'byoc' },
  })));
  app = mount(CustomRunDialog, {
    target, props: { open: true, connectionId: 'c1', lifetime: new AbortController().signal, onConfirm },
  });
  await expect.element(page.getByLabelText('BYOC runner')).toBeVisible();
  expect(target.querySelectorAll('select option')).toHaveLength(2); // only model options, 0 runner options
  await unmount(app);
  app = undefined;

  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    ...withoutRunners,
    workModes: {
      github_managed: { available: false, reasonCode: 'MODE_DISABLED' },
      factory_managed: { available: false, reasonCode: 'MODE_DISABLED' },
      byoc: { available: false, reasonCode: 'BYOC_RUNNER_OFFLINE' },
    },
  })));
  app = mount(CustomRunDialog, {
    target, props: { open: true, connectionId: 'c1', lifetime: new AbortController().signal, onConfirm },
  });
  await expect.element(page.getByText(/No paired BYOC runner is online right now\./)).toBeVisible();
});
