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
