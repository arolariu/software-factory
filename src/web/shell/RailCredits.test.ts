import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import RailCredits from './RailCredits.svelte';
import type { CopilotCredits } from './rail-credits.js';
import '../portal.css';

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;

beforeEach(async () => {
  await page.viewport(320, 640);
  target = document.createElement('div');
  target.style.inlineSize = '208px';
  document.body.append(target);
});

afterEach(async () => {
  if (app) await unmount(app);
  target.remove();
  app = undefined;
});

function show(balance: CopilotCredits | null, loading = false) {
  app = mount(RailCredits, { target, props: { balance, loading } });
}

it('shows true finite values beside a labeled progressbar while clamping over-limit usage', async () => {
  show({ unit: 'ai_credits', used: 125, limit: 100, unlimited: false, resetsAt: null });
  const progress = page.getByRole('progressbar', { name: 'AI credits used' });
  await expect.element(progress).toHaveAttribute('aria-valuemin', '0');
  await expect.element(progress).toHaveAttribute('aria-valuemax', '100');
  await expect.element(progress).toHaveAttribute('aria-valuenow', '100');
  await expect.element(progress).toHaveAttribute('aria-valuetext', '125 of 100 AI credits used');
  await expect.element(page.getByText('125 / 100 AI credits', { exact: true })).toBeVisible();
  expect(target.scrollWidth).toBeLessThanOrEqual(target.clientWidth);
});

it('renders loading, unavailable, zero-limit, missing-limit, and unlimited states without a bar', async () => {
  show(null, true);
  await expect.element(page.getByText('Loading credits…', { exact: true })).toBeVisible();
  expect(target.querySelector('[role="progressbar"]')).toBeNull();
  await unmount(app!);
  app = undefined;

  show(null);
  await expect.element(page.getByText('Credits unavailable', { exact: true })).toBeVisible();
  await unmount(app!);
  app = undefined;

  show({ unit: 'ai_credits', used: 5, limit: 0, unlimited: false, resetsAt: null });
  await expect.element(page.getByText('5 / 0 AI credits', { exact: true })).toBeVisible();
  await unmount(app!);
  app = undefined;

  show({ unit: 'ai_credits', used: 5, limit: null, unlimited: false, resetsAt: null });
  await expect.element(page.getByText('5 AI credits used · Limit unavailable', { exact: true })).toBeVisible();
  await unmount(app!);
  app = undefined;

  show({ unit: 'ai_credits', used: 5, limit: null, unlimited: true, resetsAt: null });
  await expect.element(page.getByText('5 AI credits used · Unlimited', { exact: true })).toBeVisible();
  expect(target.querySelector('[role="progressbar"]')).toBeNull();
});
