import { createRawSnippet, mount, tick, unmount } from 'svelte';
import { afterEach, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { createConfirmController } from './confirm.svelte.js';
import ConfirmDialog from './ConfirmDialog.svelte';
import DialogShell from './DialogShell.svelte';
import '../../portal.css';

const target = document.createElement('div');
let app: ReturnType<typeof mount>;
afterEach(async () => {
  await unmount(app);
  target.replaceChildren();
  target.remove();
});

it('cancels safely, restores focus, and only accepts the explicit destructive choice', async () => {
  const trigger = document.createElement('button');
  document.body.append(target);
  target.append(trigger);
  trigger.focus();
  const controller = createConfirmController();
  app = mount(ConfirmDialog, { target, props: { controller } });
  const request = { title: 'Leave?', message: 'Changes will be lost.', detail: 'Additional context', tone: 'danger', confirmLabel: 'Discard' } as const;
  const first = controller.ask(request);
  await tick();
  const dialog = target.querySelector('dialog')!;
  const description = document.getElementById(dialog.getAttribute('aria-describedby') ?? '');
  expect(description?.textContent).toBe(request.message);
  await expect.element(page.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  expect(await first).toBe(false);
  await tick();
  expect(document.activeElement).toBe(trigger);
  const second = controller.ask(request);
  await tick();
  await page.getByRole('button', { name: 'Cancel' }).click();
  expect(await second).toBe(false);
  const third = controller.ask(request);
  await tick();
  const discard = page.getByRole('button', { name: 'Discard' });
  expect(getComputedStyle(discard.element()).backgroundColor).toBe('rgb(188, 38, 52)');
  await discard.click();
  expect(await third).toBe(true);
  const interrupted = controller.ask(request);
  controller.dispose();
  expect(await interrupted).toBe(false);
});

it('rejects a second request rather than applying one owner confirmation to two actions', async () => {
  document.body.append(target);
  const controller = createConfirmController();
  app = mount(ConfirmDialog, { target, props: { controller } });
  const first = controller.ask({ title: 'Reload?', message: 'The view will reload.' });
  expect(await controller.ask({ title: 'Leave?', message: 'Discard the edit.', tone: 'danger' })).toBe(false);
  const choice = page.getByRole('dialog', { name: 'Reload?' }).getByRole('button', { name: 'Confirm' });
  await expect.element(choice).not.toHaveClass('danger-solid');
  await choice.click();
  expect(await first).toBe(true);
});

it('dismisses only the confirmation whose owner was retired', async () => {
  document.body.append(target);
  const controller = createConfirmController();
  app = mount(ConfirmDialog, { target, props: { controller } });
  const first = new AbortController();
  const request = { title: 'Publish?', message: 'Publish to the repository.', signal: first.signal };
  const outstanding = controller.ask(request);
  await expect.element(page.getByRole('dialog')).toBeVisible();
  first.abort();
  await tick();
  expect(page.getByRole('dialog').query()).toBeNull();
  expect(await outstanding).toBe(false);
  expect(await controller.ask(request)).toBe(false);

  const retired = new AbortController();
  const answered = controller.ask({ ...request, signal: retired.signal });
  controller.resolve(true);
  expect(await answered).toBe(true);
  const next = controller.ask({ title: 'Leave?', message: 'Discard the edit.' });
  retired.abort();
  await expect.element(page.getByRole('dialog', { name: 'Leave?' })).toBeVisible();
  controller.resolve(true);
  expect(await next).toBe(true);
});

it('locks Escape and backdrop while a dialog is busy', async () => {
  document.body.append(target);
  app = mount(DialogShell, { target, props: {
    open: true, title: 'Saving', busy: true, children: createRawSnippet(() => ({ render: () => '<p>Wait</p>' })),
  } });
  await tick();
  const dialog = target.querySelector('dialog')!;
  dialog.click();
  await userEvent.keyboard('{Escape}');
  await tick();
  expect(dialog.open).toBe(true);
});
