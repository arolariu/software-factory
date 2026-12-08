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
  await expect.element(page.getByLabelText('Model')).toHaveValue('gpt-5');
  await page.getByLabelText('Model').selectOptions('claude-sonnet-4');
  await page.getByLabelText('Custom instructions (optional)').fill('  Prefer a small change.\nAdd focused tests.  ');
  await dialog.getByRole('button', { name: 'Create work item and start run' }).click();
  expect(onConfirm).toHaveBeenCalledWith({
    copilotAccountId: 'copilot-1', workMode: 'github_managed',
    planner: { model: 'claude-sonnet-4' },
    customInstructions: 'Prefer a small change.\nAdd focused tests.',
  });
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(page.elementLocator(trigger)).toHaveFocus();
  trigger.remove();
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
  await expect.element(page.getByLabelText('Model')).toBeVisible();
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
  await expect.element(page.getByLabelText('Model')).toHaveValue('gpt-5');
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
    { response: () => Response.json({ ...options, defaults: null }), notice: 'Runs are not available for this repository right now.' },
    { response: () => Response.json({ ...options, models: { availability: { available: true }, items: [{ id: 'm1', name: 'M1', family: 'openai', supportedEfforts: [], workModes: ['factory_managed'] }] } }), notice: 'No models are available for this run.' },
  ];
  for (const entry of cases) {
    vi.stubGlobal('fetch', vi.fn(async () => entry.response()));
    app = mount(CustomRunDialog, {
      target, props: { open: true, connectionId: 'c1', lifetime: new AbortController().signal, onConfirm },
    });
    await expect.element(page.getByRole('alert')).toHaveTextContent(entry.notice);
    const confirmBtn = target.querySelector('button.primary') as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
    confirmBtn.disabled = false;
    confirmBtn.click();
    expect(onConfirm).not.toHaveBeenCalled();
    await unmount(app);
    app = undefined;
  }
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
