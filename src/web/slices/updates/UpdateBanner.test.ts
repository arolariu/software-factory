import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { UpdateDto } from '../../../shared/slices/updates/schemas.js';
import { shellContext } from '../../shell/context.js';
import { UPDATE_DISMISSED_KEY, UPDATE_REFRESH_MS } from './constants.js';
import UpdateBanner from './UpdateBanner.svelte';
import '../../portal.css';

// The page asks the app every second, and a page that came before the server's first check asks again after
// about a minute. The tests don't wait that long.
vi.mock('./constants.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./constants.js')>(), UPDATE_POLL_MS: 20, UPDATE_FIRST_CHECK_RETRY_MS: 250, UPDATE_APP_RETRY_MS: 30,
}));

const release = 'https://github.com/arolariu/software-factory/releases/tag/v0.4.0';
const web: UpdateDto = {
  kind: 'web', current: '0.3.1', latest: '0.4.0', available: true, releaseUrl: release,
  command: 'bash scripts/update.sh v0.4.0', checkedAt: '2026-12-25T10:00:00.000Z',
};
const desktop: UpdateDto = { ...web, kind: 'desktop', command: null };
const container: UpdateDto = { ...web, kind: 'container', command: null };

type View = { state: string; percent: number; reason?: string };
const idle: View = { state: 'idle', percent: 0 };

const notifyToast = vi.fn();
let update: UpdateDto;
/** What the app says. A function lets a test fail the read. */
let view: View | (() => Response);
let sent: [method: string, path: string, body: unknown][];
let reads: number;
let app: (ReturnType<typeof mount> & { check(): Promise<UpdateDto> }) | undefined;
let root: HTMLElement;

const reply = () => typeof view === 'function' ? view() : Response.json({ v: 1, type: 'update', data: view });

beforeEach(() => {
  localStorage.removeItem(UPDATE_DISMISSED_KEY);
  update = web;
  view = idle;
  sent = [];
  reads = 0;
  notifyToast.mockClear();
  root = document.createElement('div');
  document.body.append(root);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    if (path === '/api/updates') return Response.json(update);
    if (path === '/api/updates/check') {
      sent.push([init!.method!, path, undefined]);
      return Response.json(update);
    }
    if (init?.method === 'POST') {
      sent.push([init.method, path, JSON.parse(String(init.body))]);
      view = { state: 'downloading', percent: 0 };
    } else {
      reads++;
    }
    return reply();
  }));
});
afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  root.remove();
  localStorage.removeItem(UPDATE_DISMISSED_KEY);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function show(inApp = false) {
  app = mount(UpdateBanner, { target: root, context: shellContext({ notifyToast }), props: { desktop: inApp } }) as typeof app;
}
const button = (name: string) => page.getByRole('button', { name, exact: true });
const whatsNew = () => page.getByRole('link', { name: "What's new", exact: true });
const headline = 'Version 0.4.0 is available. You have 0.3.1.';
const asked = () => vi.mocked(fetch).mock.calls.filter(([path]) => path === '/api/updates').length;
/** Waits until the server was asked this many times, and the answer has had time to show. */
async function answered(times: number) {
  await expect.poll(asked).toBe(times);
  await new Promise((resolve) => setTimeout(resolve, 50));
}
const buttons = () => page.getByRole('button').elements().map((element) => element.textContent?.trim());

it('shows nothing when there is nothing newer, or when the owner put this version off', async () => {
  update = { ...web, available: false, releaseUrl: null, command: null };
  show();
  await answered(1);
  await expect.element(page.getByText('Version 0.4.0')).not.toBeInTheDocument();
  await unmount(app!);

  update = web;
  localStorage.setItem(UPDATE_DISMISSED_KEY, '0.4.0');
  show();
  await answered(2);
  await expect.element(page.getByText(headline)).not.toBeInTheDocument();
});

it('shows only What\'s new and Later in a container', async () => {
  update = container;
  show();
  await expect.element(page.getByText(headline)).toBeVisible();
  await expect.element(whatsNew()).toHaveAttribute('href', release);
  await expect.element(whatsNew()).toHaveAttribute('target', '_blank');
  await expect.element(whatsNew()).toHaveAttribute('rel', 'noopener noreferrer');
  await expect.element(button('Later')).toBeVisible();
  expect(buttons()).toEqual(['Later']);
});

it('shows the command of a web checkout when it is asked for, with a button that copies it', async () => {
  show();
  await expect.element(page.getByText(headline)).toBeVisible();
  await expect.element(page.getByText('bash scripts/update.sh v0.4.0')).not.toBeInTheDocument();
  await button('Show command').click();
  await expect.element(page.getByText('bash scripts/update.sh v0.4.0')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Copy command' })).toBeVisible();
  await expect.element(page.getByText('Stop the factory server.')).toBeVisible();
  await expect.element(button('Show command')).not.toBeInTheDocument();
});

it('puts a release off until a newer one comes, also after the page is shown again', async () => {
  show();
  await button('Later').click();
  await expect.element(page.getByText(headline)).not.toBeInTheDocument();
  expect(localStorage.getItem('factory.updateDismissed')).toBe('0.4.0');
  await unmount(app!);

  show();
  await answered(2);
  await expect.element(page.getByText(headline)).not.toBeInTheDocument();

  await unmount(app!);
  update = { ...web, latest: '0.5.0', releaseUrl: release.replace('0.4.0', '0.5.0') };
  show();
  await expect.element(page.getByText('Version 0.5.0 is available. You have 0.3.1.')).toBeVisible();
});

it('shows a release that was put off when the owner asks for a check', async () => {
  localStorage.setItem(UPDATE_DISMISSED_KEY, '0.4.0');
  show();
  await answered(1);
  await expect.element(page.getByText(headline)).not.toBeInTheDocument();
  expect(await app!.check()).toEqual(web);
  expect(sent).toEqual([['POST', '/api/updates/check', undefined]]);
  await expect.element(page.getByText(headline)).toBeVisible();
  expect(localStorage.getItem(UPDATE_DISMISSED_KEY)).toBeNull();
});

it('keeps what a check found when a read from before it comes back later', async () => {
  const ticks: (() => void)[] = [];
  const startInterval = window.setInterval.bind(window);
  vi.spyOn(window, 'setInterval').mockImplementation(((handler: () => void, delay?: number) => {
    if (delay !== UPDATE_REFRESH_MS) return startInterval(handler, delay);
    ticks.push(handler);
    return 4_243;
  }) as typeof setInterval);
  const nothing = { ...web, available: false, releaseUrl: null, command: null };
  update = nothing;
  show();
  await answered(1);
  // The page's own read is under way, and the server answers it from before the check.
  let answerRead!: () => void;
  const normal = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (input, init) => String(input) === '/api/updates'
    ? new Promise<Response>((resolve) => { answerRead = () => resolve(Response.json(nothing)); })
    : normal(input, init));
  ticks[0]!();
  await expect.poll(asked).toBe(2);

  update = web;
  await app!.check();
  await expect.element(page.getByText(headline)).toBeVisible();
  answerRead();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await expect.element(page.getByText(headline)).toBeVisible();
});

it('asks once more when the server has not made its first check yet, so a new window sees a release without waiting an hour', async () => {
  update = { ...web, latest: null, available: false, releaseUrl: null, command: null, checkedAt: null };
  show();
  await answered(1);
  await expect.element(page.getByText(headline)).not.toBeInTheDocument();

  update = web;
  await expect.element(page.getByText(headline)).toBeVisible();
  expect(asked()).toBe(2);
});

it('asks once more at most, and not at all after the server has checked', async () => {
  update = { ...web, latest: null, available: false, releaseUrl: null, command: null, checkedAt: null };
  show();
  await answered(2);
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(asked()).toBe(2);
  await unmount(app!);

  update = { ...web, available: false, releaseUrl: null, command: null };
  show();
  await answered(3);
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(asked()).toBe(3);
});

it('asks again now and then while the page stays open, and stops with the banner', async () => {
  // Only the page's own interval is held back. The waiting of the test keeps its clock.
  const ticks: (() => void)[] = [];
  const startInterval = window.setInterval.bind(window);
  vi.spyOn(window, 'setInterval').mockImplementation(((handler: () => void, delay?: number) => {
    if (delay !== UPDATE_REFRESH_MS) return startInterval(handler, delay);
    ticks.push(handler);
    return 4_242;
  }) as typeof setInterval);
  const stopInterval = vi.spyOn(window, 'clearInterval');
  update = { ...web, available: false, releaseUrl: null, command: null };
  show();
  await answered(1);
  expect(ticks).toHaveLength(1);
  await expect.element(page.getByText(headline)).not.toBeInTheDocument();

  update = web;
  ticks[0]!();
  await expect.element(page.getByText(headline)).toBeVisible();
  expect(asked()).toBe(2);
  await unmount(app!);
  app = undefined;
  expect(stopInterval).toHaveBeenCalledWith(4_242);
});

it('offers to download and install in the app, and shows the progress until it asks', async () => {
  update = desktop;
  show(true);
  await expect.element(page.getByText(headline)).toBeVisible();
  await expect.element(whatsNew()).toBeVisible();
  await expect.element(button('Download & install')).toBeVisible();
  await expect.element(button('Later')).toBeVisible();
  await button('Download & install').click();
  expect(sent).toEqual([['POST', '/api/desktop/update', { version: '0.4.0' }]]);
  await expect.element(page.getByText('Downloading… 0%')).toBeVisible();
  // Nothing can be put off or started again while it goes on.
  await expect.element(button('Later')).not.toBeInTheDocument();
  await expect.element(button('Download & install')).not.toBeInTheDocument();

  view = { state: 'downloading', percent: 42 };
  await expect.element(page.getByText('Downloading… 42%')).toBeVisible();
  view = { state: 'asking', percent: 100 };
  await expect.element(page.getByText('Downloaded. Answer the question in the app to install it.')).toBeVisible();
  view = { state: 'installing', percent: 100 };
  await expect.element(page.getByText('Installing… The app starts again when it is done.')).toBeVisible();
  expect(sent).toHaveLength(1);
});

it('keeps showing the update that is under way when the page is shown again, and when the server is away', async () => {
  update = desktop;
  view = { state: 'downloading', percent: 61 };
  show(true);
  await expect.element(page.getByText('Downloading… 61%')).toBeVisible();

  view = { state: 'installing', percent: 100 };
  await expect.element(page.getByText('Installing… The app starts again when it is done.')).toBeVisible();
  // The server stops while the app installs.
  view = () => new Response('', { status: 502 });
  const before = reads;
  await expect.poll(() => reads).toBeGreaterThan(before + 2);
  await expect.element(page.getByText('Installing… The app starts again when it is done.')).toBeVisible();
  expect(notifyToast).not.toHaveBeenCalled();
});

it('stops asking the app when it is gone', async () => {
  update = desktop;
  view = { state: 'downloading', percent: 5 };
  show(true);
  await expect.element(page.getByText('Downloading… 5%')).toBeVisible();
  await unmount(app!);
  app = undefined;
  const after = reads;
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(reads).toBeLessThanOrEqual(after + 1);
});

it('says why the signature was refused, and offers another try and a download by hand', async () => {
  update = desktop;
  view = { state: 'failed', percent: 100, reason: 'signature' };
  show(true);
  await expect.element(page.getByText("The update didn't pass its signature check, so it wasn't installed.")).toBeVisible();
  const manual = page.getByRole('link', { name: 'Download from the release page', exact: true });
  await expect.element(manual).toHaveAttribute('href', release);
  await expect.element(whatsNew()).not.toBeInTheDocument();
  await button('Try again').click();
  expect(sent).toEqual([['POST', '/api/desktop/update', { version: '0.4.0' }]]);
  await expect.element(page.getByText('Downloading… 0%')).toBeVisible();
});

it('shows no button for an app that cannot be updated, and says why', async () => {
  update = desktop;
  view = { state: 'idle', percent: 0, reason: 'unsupported' };
  show(true);
  await expect.element(page.getByText("This copy of the app can't update itself.", { exact: false })).toBeVisible();
  await expect.element(whatsNew()).toBeVisible();
  await expect.element(button('Later')).toBeVisible();
  expect(buttons()).toEqual(['Later']);
});

it('shows no button for an app that does not answer, and offers it once the app answers', async () => {
  update = desktop;
  view = () => new Response('', { status: 502 });
  show(true);
  await expect.poll(() => reads).toBeGreaterThan(1);
  await expect.element(page.getByText(headline)).toBeVisible();
  expect(buttons()).toEqual(['Later']);

  view = idle;
  await expect.element(button('Download & install')).toBeVisible();
});

it('stops asking an app that does not answer once the owner puts the update off', async () => {
  update = desktop;
  view = () => new Response('', { status: 502 });
  show(true);
  await expect.poll(() => reads).toBeGreaterThan(1);
  await button('Later').click();
  await expect.element(page.getByText(headline)).not.toBeInTheDocument();
  const after = reads;
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(reads).toBeLessThanOrEqual(after + 1);
});

it('does not offer to install in a browser, whichever the installation', async () => {
  update = desktop;
  show(false);
  await expect.element(page.getByText(headline)).toBeVisible();
  expect(buttons()).toEqual(['Later']);
  expect(reads).toBe(0);
});

it('says so when the app will not start the update', async () => {
  update = desktop;
  const normal = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (input, init) => init?.method === 'POST' && String(input) === '/api/desktop/update'
    ? Response.json({ code: 'ACTION_UNAVAILABLE' }, { status: 409 }) : normal(input, init));
  show(true);
  await button('Download & install').click();
  await vi.waitFor(() => expect(notifyToast).toHaveBeenCalledExactlyOnceWith(
    { kind: 'error', message: 'The update could not be started. Try again.' }));
  await expect.element(button('Download & install')).toBeVisible();
});
