import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import RailCredits from './RailCredits.svelte';
import TooltipHost from '../ui/TooltipHost.svelte';
import type { CopilotCredits } from './rail-credits.js';
import '../../portal.css';

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;
let host: ReturnType<typeof mount>;

beforeEach(async () => {
  await page.viewport(320, 640);
  target = document.createElement('div');
  target.style.inlineSize = '208px';
  document.body.append(target);
  host = mount(TooltipHost, { target });
});

afterEach(async () => {
  if (app) await unmount(app);
  await unmount(host);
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
  await page.getByRole('button', { name: '125 / 100 AI credits' }).click();
  const details = page.getByRole('dialog');
  await expect.element(details).toMatchTextContent('0 remaining');
  await expect.element(details.getByRole('link', { name: 'Open Insights' })).toHaveAttribute('href', '/insights');
  expect(details.element().getBoundingClientRect().right).toBeLessThanOrEqual(320);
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
  await page.getByRole('button', { name: /Unlimited/ }).click();
  await expect.element(page.getByRole('dialog')).not.toMatchTextContent('remaining');
});

it('shows the reset date tooltip on progressbar hover and focus and dismisses it with Escape', async () => {
  show({ unit: 'ai_credits', used: 62000, limit: 1000000, unlimited: false, resetsAt: '2027-01-01T00:00:00.000Z' });
  const progress = page.getByRole('progressbar', { name: 'AI credits used' });
  const tooltipEl = () => page.getByRole('tooltip');
  const tooltipText = 'Resets Jan 1, 2027, 00:00 UTC';

  await expect.element(progress).toHaveAccessibleDescription(tooltipText);
  await expect.element(tooltipEl()).not.toBeInTheDocument();
  await page.getByRole('button', { name: /AI credits/ }).click();
  await expect.element(page.getByRole('dialog')).toMatchTextContent(tooltipText);
  await userEvent.keyboard('{Escape}');

  await progress.hover();
  await expect.element(page.getByRole('tooltip')).toBeVisible();
  await expect.element(page.getByRole('tooltip')).toHaveTextContent(tooltipText);
  await page.getByRole('tooltip').hover();
  await expect.element(page.getByRole('tooltip')).toBeVisible();
  expect(target.scrollWidth).toBeLessThanOrEqual(target.clientWidth);

  await userEvent.keyboard('{Escape}');
  await expect.element(tooltipEl()).not.toBeInTheDocument();

  (progress.element() as HTMLElement).focus();
  await expect.element(page.getByRole('tooltip')).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(tooltipEl()).not.toBeInTheDocument();
});

it('omits the reset tooltip when resetsAt is absent', async () => {
  show({ unit: 'ai_credits', used: 25, limit: 100, unlimited: false, resetsAt: null });
  const progress = page.getByRole('progressbar', { name: 'AI credits used' });
  await expect.element(progress).not.toHaveAttribute('aria-describedby');
  expect(target.querySelector('[role="tooltip"]')).toBeNull();
});
