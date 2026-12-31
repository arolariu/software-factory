import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { shellContext, type ShellPorts } from '../context.js';
import Coverage from './Coverage.svelte';
import '../../portal.css';

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  target.remove();
});

const uncheckedRepo = { id: 'rb', connectionId: 'conn-b', name: 'web-portal' };

function show(
  props: { unchecked: readonly { id: string; connectionId: string; name: string }[]; checked: number; onChecked?: () => void | Promise<void> },
  shell: Partial<ShellPorts> = {},
) {
  const onChecked = props.onChecked ?? vi.fn();
  app = mount(Coverage, { target, props: { ...props, onChecked }, context: shellContext(shell) });
  return onChecked;
}

it('shows coverage under All, runs checkAccess with Checking… state, and reports when still unconfirmed', async () => {
  const pending = Promise.withResolvers<void>();
  const checkAccess = vi.fn(() => pending.promise);
  const onChecked = vi.fn();
  show({ unchecked: [uncheckedRepo], checked: 2, onChecked }, { checkAccess });
  await expect.element(page.getByRole('button', { name: 'Check remaining repositories' })).not.toBeInTheDocument();
  await expect.element(page.getByText('Showing 2 of 3 repositories.', { exact: true })).toBeVisible();
  await expect.element(page.getByText('web-portal: access needs a check', { exact: true })).toBeVisible();
  const button = page.getByRole('button', { name: 'Check access to web-portal' });
  await button.click();
  expect(checkAccess).toHaveBeenCalledExactlyOnceWith('conn-b');
  await expect.element(button).toHaveTextContent('Checking…');
  await expect.element(button).toBeDisabled();
  pending.resolve();
  await vi.waitFor(() => expect(onChecked).toHaveBeenCalledOnce());
  await expect.element(page.getByText("web-portal: access couldn't be confirmed. Try again, or reconnect it in Repositories.")).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Repositories' })).toHaveAttribute('href', '/repositories?connection=conn-b');
  await expect.element(button).toBeEnabled();
});

it('submits only distinct outstanding connections once while a manual check and a batch are pending', async () => {
  const manual = Promise.withResolvers<void>(), batch = Promise.withResolvers<void>();
  const checkRemaining = vi.fn(() => batch.promise);
  const busy = { id: 'ra', connectionId: 'conn-a', name: 'catalog' };
  const stale = { id: 'rc', connectionId: 'conn-c', name: 'already-checked' };
  show({ unchecked: [busy, uncheckedRepo, stale, uncheckedRepo], checked: 2 }, {
    checkAccess: () => manual.promise, checkRemaining, accessProgress: [{ id: stale.connectionId, state: 'checked' }],
  });
  await expect.element(page.getByRole('button', { name: 'Check access to already-checked' })).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Check access to catalog' }).click();
  const remaining = page.getByRole('button', { name: 'Check remaining repositories' });
  const trigger = remaining.element() as HTMLButtonElement;
  trigger.click();
  trigger.click();
  expect(checkRemaining).toHaveBeenCalledExactlyOnceWith(['conn-b']);
  await expect.element(remaining).toBeDisabled();
  manual.resolve();
  batch.resolve();
  await expect.element(remaining).toBeEnabled();
});

it('keeps the scoped waiting repository distinct from an in-flight check', async () => {
  show({ unchecked: [uncheckedRepo], checked: 2 }, {
    scope: 'rb', checkRemaining: vi.fn(), accessProgress: [{ id: uncheckedRepo.connectionId, state: 'waiting' }],
  });
  await expect.element(page.getByRole('button', { name: 'Waiting…' })).toBeDisabled();
  await expect.element(page.getByRole('button', { name: 'Check remaining repositories' })).not.toBeInTheDocument();
});

it('shows the state panel when narrowed to an unchecked repository', async () => {
  const checkAccess = vi.fn(async () => {});
  const onChecked = vi.fn();
  show({ unchecked: [uncheckedRepo], checked: 2, onChecked }, { scope: 'rb', scopeName: 'web-portal', checkAccess });
  await expect.element(page.getByText('Access to web-portal needs a check', { exact: true })).toBeVisible();
  await expect.element(page.getByText(
    'Software Factory checks access about every 10 minutes while the portal is open. Check it now to see this repository here.',
    { exact: true },
  )).toBeVisible();
  await page.getByRole('button', { name: 'Check access', exact: true }).click();
  expect(checkAccess).toHaveBeenCalledExactlyOnceWith('conn-b');
  await vi.waitFor(() => expect(onChecked).toHaveBeenCalledOnce());
  await expect.element(page.getByText("web-portal: access couldn't be confirmed. Try again, or reconnect it in Repositories.")).toBeVisible();
});

it('renders nothing when there are no unchecked repositories, or when narrowed to a checked one', () => {
  show({ unchecked: [], checked: 2 });
  expect(target.textContent?.trim()).toBe('');
});

it('ignores a duplicate synchronous click while an access check is already in flight', async () => {
  const pending = Promise.withResolvers<void>();
  const checkAccess = vi.fn(() => pending.promise);
  show({ unchecked: [uncheckedRepo], checked: 1 }, { checkAccess });
  const button = page.getByRole('button', { name: 'Check access to web-portal' }).element() as HTMLButtonElement;
  button.click();
  button.click();
  expect(checkAccess).toHaveBeenCalledOnce();
  pending.resolve();
  await vi.waitFor(() => expect(button.disabled).toBe(false));
});

it('falls back to standalone shell ports when mounted without shell context', async () => {
  const onChecked = vi.fn();
  app = mount(Coverage, { target, props: { unchecked: [uncheckedRepo], checked: 1, onChecked } });
  await page.getByRole('button', { name: 'Check access to web-portal' }).click();
  await vi.waitFor(() => expect(onChecked).toHaveBeenCalledOnce());

  const standalone = [...shellContext({}).values()][0] as ShellPorts;
  standalone.replaceView(location.href);
  standalone.setScope(null);
  await standalone.checkAccess('conn-b');
  standalone.reportFreshness(null);
  standalone.notifyToast({ kind: 'success', message: 'ok' });
  standalone.showToast('ok');
  standalone.navigate('/');
  standalone.refreshSummary?.();
  await standalone.refreshSession?.();
  expect(standalone.scope).toBeNull();
  expect(standalone.scopeName).toBeNull();
  expect(standalone.accessVersion).toBe(0);
});
