import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { Field, Values } from '../edit-values.js';
import IssueConflict from './IssueConflict.svelte';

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

const original: Values = { title: 'Retry imports', description: 'Retry once.', labels: ['bug'], assignees: [] };

function compare(mine: Partial<Values>, latest: Partial<Values>, editable: readonly Field[], readOnly = false) {
  const onApply = vi.fn();
  instance = mount(IssueConflict, { target, props: {
    original, mine: { ...original, ...mine }, latest: { ...original, ...latest }, editable, readOnly, onApply, onCancel: vi.fn(),
  } });
  return onApply;
}
const apply = () => page.getByRole('button', { name: 'Use reviewed values' });

it('applies only after the owner drops an edit that is no longer possible', async () => {
  const onApply = compare({ title: 'Retry all imports', assignees: ['alice'] }, {}, ['title', 'description', 'labels']);
  const drop = page.getByRole('checkbox', { name: 'Drop my assignees change' });
  await expect.element(page.getByText('Keeping: Retry all imports')).toBeVisible();
  await expect.element(apply()).toBeDisabled();
  await drop.click();
  await expect.element(apply()).toBeEnabled();
  await drop.click();
  await expect.element(apply()).toBeDisabled();
  await drop.click();
  await apply().click();
  expect(onApply).toHaveBeenCalledExactlyOnceWith({ ...original, title: 'Retry all imports' });
});

it('shows a cleared field as Empty on every side and keeps the chosen label set', async () => {
  const onApply = compare({ description: '', labels: ['ui'] }, { labels: [] }, ['title', 'description', 'labels', 'assignees']);
  const labels = page.getByRole('group', { name: 'Labels' });
  expect([...labels.element().querySelectorAll('pre')].map((side) => side.textContent)).toEqual(['bug', 'ui', 'Empty']);
  await expect.element(page.getByText('Keeping: Empty')).toBeVisible();
  await labels.getByRole('radio', { name: 'Keep mine' }).click();
  await apply().click();
  expect(onApply).toHaveBeenCalledExactlyOnceWith({ ...original, description: '', labels: ['ui'] });
});

it('offers only a copy of the edits once the issue can no longer change', async () => {
  compare({ title: 'Mine' }, { title: 'Latest' }, ['title'], true);
  await expect.element(page.getByRole('status')).toMatchTextContent(/closed or no longer editable/);
  await expect.element(page.getByRole('button', { name: 'Copy my edits' })).toBeVisible();
  expect(target.querySelector('input')).toBeNull();
  expect(apply().query()).toBeNull();
});
