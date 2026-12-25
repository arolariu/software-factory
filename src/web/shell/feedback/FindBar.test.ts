import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import FindBar from './FindBar.svelte';
import '../../portal.css';

let root: HTMLElement;
let host: HTMLElement;
let app: ReturnType<typeof mount> | undefined;
let start: HTMLButtonElement;

beforeEach(() => {
  root = document.createElement('main');
  root.innerHTML = '<p>login one</p><div style="height: 3000px"></div><p>login two</p><p>login three</p>';
  start = document.createElement('button');
  start.textContent = 'Start';
  host = document.createElement('div');
  document.body.append(start, root, host);
  start.focus();
});
afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  for (const element of [root, host, start]) element.remove();
  window.scrollTo(0, 0);
});

const onClose = vi.fn(async () => {
  if (app) await unmount(app);
  app = undefined;
});
function show() {
  app = mount(FindBar, { target: host, props: { root: () => root, onClose } });
}
const field = page.getByRole('searchbox', { name: 'Find on this page' });
const marked = () => [...CSS.highlights.get('find-current') ?? []].map((range) => (range as Range).startContainer.textContent);

it('counts the matches and moves through them, around both ends', async () => {
  show();
  await expect.element(field).toHaveFocus();
  await field.fill('login');
  await expect.element(page.getByText('1 of 3')).toBeVisible();
  expect(marked()).toEqual(['login one']);
  expect(CSS.highlights.get('find')?.size).toBe(3);
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByText('2 of 3')).toBeVisible();
  expect(marked()).toEqual(['login two']);
  // It was far below the window.
  await expect.poll(() => root.children[2]!.getBoundingClientRect().bottom).toBeLessThan(window.innerHeight);
  await userEvent.keyboard('{Enter}{Enter}');
  await expect.element(page.getByText('1 of 3')).toBeVisible();
  await userEvent.keyboard('{Shift>}{Enter}{/Shift}');
  await expect.element(page.getByText('3 of 3')).toBeVisible();
  await page.getByRole('button', { name: 'Next match' }).click();
  await expect.element(page.getByText('1 of 3')).toBeVisible();
  await page.getByRole('button', { name: 'Previous match' }).click();
  await expect.element(page.getByText('3 of 3')).toBeVisible();
});

it('says so when nothing matches', async () => {
  show();
  await field.fill('logout');
  await expect.element(page.getByText('No matches')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Next match' })).toBeDisabled();
  await field.fill('');
  await expect.element(page.getByText('No matches')).not.toBeInTheDocument();
});

it('follows the page as it changes', async () => {
  show();
  await field.fill('login');
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByText('2 of 3')).toBeVisible();
  root.children[0]!.remove();
  await expect.element(page.getByText('2 of 2')).toBeVisible();
  root.append('login four');
  await expect.element(page.getByText('2 of 3')).toBeVisible();
});

it('follows what the page hides and shows', async () => {
  const panel = document.createElement('section');
  panel.innerHTML = '<p>login four</p><details><summary>More</summary><p>login five</p></details>';
  panel.hidden = true;
  root.append(panel);
  show();
  await field.fill('login');
  await expect.element(page.getByText('1 of 3')).toBeVisible();
  panel.hidden = false;
  await expect.element(page.getByText('1 of 4')).toBeVisible();
  panel.querySelector('details')!.open = true;
  await expect.element(page.getByText('1 of 5')).toBeVisible();
});

it.each(['Escape', 'button'])('closes with %s, clears the marks and gives the focus back', async (how) => {
  show();
  await field.fill('login');
  await expect.element(page.getByText('1 of 3')).toBeVisible();
  if (how === 'Escape') await userEvent.keyboard('{Escape}');
  else await page.getByRole('button', { name: 'Close' }).click();
  await expect.element(field).not.toBeInTheDocument();
  expect(CSS.highlights.size).toBe(0);
  expect(document.activeElement).toBe(start);
});