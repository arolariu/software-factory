import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { shellContext } from '../../../shell/context.js';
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

it('counts instructions as unsaved until the run is confirmed', async () => {
  vi.stubGlobal('fetch', async () => Response.json(options));
  let unsaved: () => boolean | string = () => false;
  app = mount(CustomRunDialog, {
    target, props: { open: true, connectionId: 'c1', lifetime: new AbortController().signal, onConfirm: () => {} },
    context: shellContext({ guardLeave: (check) => { unsaved = check; return () => { unsaved = () => false; }; } }),
  });
  const instructions = page.getByLabelText('Custom instructions (optional)');
  await expect.element(instructions).toBeVisible();
  expect(unsaved()).toBe(false);
  await instructions.fill('Prefer a small change.');
  expect(unsaved()).toBe(true);
  await userEvent.keyboard('{Control>}{Enter}{/Control}');
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
  expect(unsaved()).toBe(false);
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
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/connections/c1/run-options', '/api/connections/c1/run-options?refresh=1']);
  expect(onConfirm).not.toHaveBeenCalled();
});

it.each(['initial load', 'reload'])('requires a fresh runtime choice after access expires on %s', async (when) => {
  const calls: string[] = [];
  const onConfirm = vi.fn();
  vi.stubGlobal('fetch', async (url: string) => {
    calls.push(url);
    if (when === 'reload' && calls.length === 1) return Response.json(options);
    return calls.includes('check c1') ? Response.json(options) : Response.json({ code: 'ACCESS_UNVERIFIED' }, { status: 503 });
  });
  app = mount(CustomRunDialog, {
    target, props: { open: true, connectionId: 'c1', lifetime: new AbortController().signal, onConfirm },
    context: shellContext({ checkAccess: async (id) => { calls.push(`check ${id}`); } }),
  });
  const reload = page.getByRole('button', { name: 'Reload options' });
  const submit = page.getByRole('button', { name: 'Create work item and start run' });
  if (when === 'reload') {
    await expect.element(page.getByLabelText('Planner model')).toHaveValue('gpt-5');
    await reload.click();
  }
  await expect.element(page.getByRole('alert')).toMatchTextContent(/repository access could not be verified/i);
  await page.getByRole('button', { name: 'Check repository access' }).click();
  await expect.element(reload).toBeVisible();
  expect(calls.slice(-2)).toEqual(['check c1', '/api/connections/c1/run-options?refresh=1']);
  const github = page.getByRole('radio', { name: 'GitHub-managed (@copilot)' });
  await expect.element(submit).toHaveAttribute('aria-disabled', 'true');
  await expect.element(github).not.toBeChecked();
  await reload.click();
  await expect.element(github).not.toBeChecked();
  await expect.element(submit).toHaveAttribute('aria-disabled', 'true');
  await github.click();
  await expect.element(page.getByLabelText('Planner model')).toHaveValue('gpt-5');
  expect(onConfirm).not.toHaveBeenCalled();
  await submit.click();
  expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ workMode: 'github_managed' }));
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
  const disabled = { available: false, reasonCode: 'RUNS_DISABLED' };
  const cases = [
    { response: () => new Response(null, { status: 500 }), notice: 'Could not load run options. Try again.' },
    { response: () => Response.json({ ...options, start: { available: false, reasonCode: 'RUN_DISABLED' } }), notice: 'Runs are not available for this repository right now.' },
    {
      response: () => Response.json({
        ...options, start: disabled, defaults: null,
        workModes: { github_managed: disabled, factory_managed: disabled },
        models: { availability: disabled, items: [] },
      }),
      notice: 'Runs are not available for this repository right now.', href: '/settings#runtimes',
    },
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

it('requires a fresh offer instead of substituting a runtime for an unknown saved mode', async () => {
  const onConfirm = vi.fn();
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({
      ...options,
      defaults: { ...options.defaults, workMode: 'retired' },
      workModes: { ...options.workModes, retired: { available: true } },
    }))
    .mockResolvedValueOnce(Response.json(options)));
  app = mount(CustomRunDialog, { target, props: { open: true, connectionId: 'c1', lifetime: new AbortController().signal, onConfirm } });
  const submit = page.getByRole('button', { name: 'Create work item and start run' });
  await expect.element(page.getByText('Loading run options…')).not.toBeInTheDocument();
  await expect.element(submit).toHaveAttribute('aria-disabled', 'true');
  await expect.element(page.getByRole('list', { name: 'Launch preview' })).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Retry loading options' }).click();
  await expect.element(page.getByLabelText('Planner model')).toHaveValue('gpt-5');
  expect(onConfirm).not.toHaveBeenCalled();
  await submit.click();
  expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ workMode: 'github_managed' }));
});

it('points to the appropriate setting and refuses a custom start when the account is unavailable', async () => {
  const onConfirm = vi.fn();
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('?refresh=1')
    ? options : { ...options, start: { available: false, reasonCode: 'COPILOT_REAUTH_REQUIRED' } }));
  app = mount(CustomRunDialog, { target, props: { open: true, connectionId: 'c1', lifetime: new AbortController().signal, onConfirm } });
  await expect.element(page.getByRole('link', { name: 'Open settings' })).toHaveAttribute('href', '/settings/copilot');
  const confirm = page.getByRole('button', { name: 'Create work item and start run' });
  await expect.element(confirm).toHaveAttribute('aria-disabled', 'true');
  (confirm.element() as HTMLButtonElement).focus();
  await userEvent.keyboard('{Enter}');
  await page.getByRole('button', { name: 'Reload options' }).click();
  await expect.element(page.getByLabelText('Planner model')).toHaveValue('gpt-5');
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

it('lets the owner recheck an unverified runtime without silently moving the custom launch to it', async () => {
  const factoryOnly = {
    ...options, defaults: { ...options.defaults, workMode: 'factory_managed' },
    models: { ...options.models, items: options.models.items.map((item) => ({ ...item, workModes: ['factory_managed'] })) },
    workModes: { github_managed: { available: false, reasonCode: 'COPILOT_ASSIGNMENT_UNVERIFIED' }, factory_managed: { available: true } },
  };
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('?refresh=1') ? options : factoryOnly));
  const onConfirm = vi.fn();
  app = mount(CustomRunDialog, {
    target, props: { open: true, connectionId: 'c1', lifetime: new AbortController().signal, onConfirm },
  });
  const instructions = page.getByLabelText('Custom instructions (optional)');
  await instructions.fill('Keep the public API.');
  await expect.element(page.getByText(/could not verify whether Copilot/)).toBeVisible();
  await page.getByRole('button', { name: 'Reload options' }).click();
  const github = page.getByRole('radio', { name: 'GitHub-managed (@copilot)' });
  await expect.element(github).not.toBeChecked();
  await expect.element(page.getByRole('button', { name: 'Create work item and start run' })).toHaveAttribute('aria-disabled', 'true');
  await github.click();
  await expect.element(instructions).toHaveValue('Keep the public API.');
  expect(onConfirm).not.toHaveBeenCalled();
});

it('keeps the selected runtime across an empty catalog and a new default on reload', async () => {
  const both = {
    ...options, workModes: { github_managed: { available: true }, factory_managed: { available: true } },
    models: { ...options.models, items: options.models.items.map((item) => ({ ...item, workModes: ['github_managed', 'factory_managed'] })) },
  };
  const onConfirm = vi.fn();
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({
      ...both, defaults: { ...both.defaults, workMode: 'factory_managed' },
      workModes: { github_managed: { available: false, reasonCode: 'COPILOT_ASSIGNMENT_UNVERIFIED' }, factory_managed: { available: true } },
    }))
    .mockResolvedValueOnce(Response.json({ ...both, defaults: null, models: { availability: { available: true }, items: [] } }))
    .mockResolvedValueOnce(Response.json(both)));
  app = mount(CustomRunDialog, {
    target, props: { open: true, connectionId: 'c1', lifetime: new AbortController().signal, onConfirm },
  });
  const instructions = page.getByLabelText('Custom instructions (optional)');
  await instructions.fill('Local workspace only.');
  const reload = page.getByRole('button', { name: 'Reload options' });
  await reload.click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/not available/);
  await reload.click();
  await expect.element(page.getByRole('radio', { name: 'Factory-managed (local SDK)' })).toBeChecked();
  await expect.element(instructions).toHaveValue('Local workspace only.');
  expect(onConfirm).not.toHaveBeenCalled();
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
