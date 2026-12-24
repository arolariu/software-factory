import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { CopilotAccountsDto, MeDto } from '../../../shared/slices/identity/schemas.js';
import AccountMenu from './AccountMenu.svelte';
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

const person = (displayName: string): MeDto => ({
  user: { id: 'u1', displayName, avatarUrl: null },
  accounts: [],
});
const copilotItem = (id: string, accountLabel: string): CopilotAccountsDto['items'][number] => ({
  id, host: 'github.com', accountLabel, state: 'connected', entitlement: 'verified',
});

it('shows initials for two-word and one-word names, opens on Settings, and closes on Escape', async () => {
  const onSignOut = vi.fn();
  app = mount(AccountMenu, { target, props: { me: person('Test User'), copilot: null, onSignOut } });
  const trigger = page.getByRole('button', { name: 'Account: Test User', exact: true });
  await expect.element(trigger).toHaveTextContent('TU');
  await trigger.click();
  await expect.element(page.getByText('Signed in as Test User', { exact: true })).toBeVisible();
  expect(target.textContent).not.toContain('Copilot:');
  const settings = page.getByRole('link', { name: 'Settings', exact: true });
  await expect.element(settings).toHaveAttribute('href', '/settings');
  await expect.element(settings).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(trigger).toHaveAttribute('aria-expanded', 'false');
  await expect.element(trigger).toHaveFocus();

  await unmount(app);
  app = mount(AccountMenu, { target, props: { me: person('me'), copilot: null, onSignOut } });
  await expect.element(page.getByRole('button', { name: 'Account: me', exact: true })).toHaveTextContent('ME');
});

it('renders the GitHub avatar photo when avatarUrl is set and falls back to initials on error', async () => {
  app = mount(AccountMenu, {
    target,
    props: {
      me: { user: { id: 'u1', displayName: 'Alex Olariu', avatarUrl: 'https://avatars.githubusercontent.com/u/1?v=4' }, accounts: [] },
      copilot: null,
      onSignOut: vi.fn(),
    },
  });
  const img = target.querySelector('img.avatar-img') as HTMLImageElement | null;
  expect(img?.getAttribute('src')).toBe('https://avatars.githubusercontent.com/u/1?v=4');
  await page.getByRole('button', { name: 'Account: Alex Olariu', exact: true }).click();
  expect(target.querySelector('img.panel-avatar')?.getAttribute('src')).toBe('https://avatars.githubusercontent.com/u/1?v=4');
  img?.dispatchEvent(new Event('error'));
  await expect.element(page.getByRole('button', { name: 'Account: Alex Olariu', exact: true })).toHaveTextContent('AO');
  document.body.click();
});

it('shows the default Copilot account, falls back to the first account, shows not linked when empty, and signs out', async () => {
  const onSignOut = vi.fn();
  app = mount(AccountMenu, {
    target,
    props: {
      me: person('Test User'),
      copilot: { items: [copilotItem('c1', 'personal'), copilotItem('c2', 'work')], defaultAccountId: 'c2' },
      onSignOut,
    },
  });
  await page.getByRole('button', { name: 'Account: Test User' }).click();
  await expect.element(page.getByText('Copilot: work', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Connected', { exact: true })).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Agentic Runs' })).toHaveAttribute('href', '/settings#agentic');
  await expect.element(page.getByRole('combobox', { name: 'List density' })).toBeVisible();
  await expect.element(page.getByRole('group', { name: 'Single-key shortcuts' })).toBeVisible();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  expect(onSignOut).toHaveBeenCalledOnce();

  await unmount(app);
  app = mount(AccountMenu, {
    target,
    props: {
      me: person('Test User'),
      copilot: { items: [copilotItem('c1', 'personal')], defaultAccountId: null },
      onSignOut,
    },
  });
  await page.getByRole('button', { name: 'Account: Test User' }).click();
  await expect.element(page.getByText('Copilot: personal', { exact: true })).toBeVisible();

  await unmount(app);
  app = mount(AccountMenu, {
    target,
    props: { me: person('Test User'), copilot: { items: [], defaultAccountId: null }, onSignOut },
  });
  await page.getByRole('button', { name: 'Account: Test User' }).click();
  await expect.element(page.getByText('Copilot: not linked', { exact: true })).toBeVisible();
});

it('shows only a Sign in link to /settings when signed out', async () => {
  app = mount(AccountMenu, { target, props: { me: null, copilot: null, onSignOut: vi.fn() } });
  const signIn = page.getByRole('link', { name: 'Sign in', exact: true });
  await expect.element(signIn).toBeVisible();
  await expect.element(signIn).toHaveAttribute('href', '/settings');
  expect(target.querySelector('button')).toBeNull();
});

it('falls back to ? for blank display names, closes on focus outside, and closes when clicking Settings', async () => {
  const outside = document.createElement('button');
  outside.textContent = 'Outside';
  document.body.append(outside);
  const stopNav = (event: MouseEvent) => {
    if ((event.target as Element | null)?.closest('a')) event.preventDefault();
  };
  document.addEventListener('click', stopNav);
  try {
    app = mount(AccountMenu, { target, props: { me: person('   '), copilot: null, onSignOut: vi.fn() } });
    const trigger = page.getByRole('button', { name: /Account:/ });
    await expect.element(trigger).toHaveTextContent('?');

    await trigger.click();
    await expect.element(trigger).toHaveAttribute('aria-expanded', 'true');
    outside.focus();
    await expect.element(trigger).toHaveAttribute('aria-expanded', 'false');

    await trigger.click();
    await expect.element(trigger).toHaveAttribute('aria-expanded', 'true');
    await page.getByRole('link', { name: 'Settings', exact: true }).click();
    await expect.element(trigger).toHaveAttribute('aria-expanded', 'false');
  } finally {
    document.removeEventListener('click', stopNav);
    outside.remove();
  }
});
