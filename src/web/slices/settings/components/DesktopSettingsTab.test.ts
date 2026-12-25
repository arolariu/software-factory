import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { DesktopSettingsView } from '../../../../shared/core/desktop.js';
import { shellContext } from '../../../shell/context.js';
import { fakeDesktop } from '../../../shell/desktop.test-helper.js';
import { beginRead } from '../../../shell/http/pending.js';
import SettingsPage from '../SettingsPage.svelte';
import type { SettingsSnapshot } from '../types.js';
import '../../../portal.css';

const snapshot: SettingsSnapshot = {
  setup: { state: 'claimed', pairingAvailable: false, paired: false, signInAvailable: true }, flow: undefined, unavailable: [],
  owner: { user: { id: 'owner', displayName: 'Owner', avatarUrl: null }, accounts: [] },
  settings: {
    version: 3, repositoryEnabled: true, githubClientId: 'app', teamRuns: 'off', visualEvidenceEnabled: false,
    factoryManagedMaxConcurrent: 2, instanceId: '11111111-1111-4111-8111-111111111111', deviceLabel: 'Test-Workstation',
  },
  connections: [],
};
const notifyToast = vi.fn();
let saved: DesktopSettingsView;
/** What the app does with a change or a folder. Null lets it work. */
let answer: ((change: object) => Response | Promise<Response>) | null;
let sent: [method: string, path: string, body: unknown][];
let app: ReturnType<typeof mount> | undefined;
let root: HTMLElement;

const settings = () => Response.json({ v: 1, type: 'settings', data: saved });
const problem = (status: number) => Response.json({ code: 'INTERNAL_ERROR' }, { status });

beforeEach(() => {
  saved = {
    notifyWaiting: true, notifyFailed: true, notifyFinished: false, startAtLogin: false, keepAwake: true,
    version: '0.1.0', dataFolder: 'C:\\Users\\sam\\AppData\\Local\\factory',
  };
  answer = null;
  sent = [];
  notifyToast.mockClear();
  root = document.createElement('div');
  document.body.append(root);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    if (init?.method === undefined) return settings();
    const body = JSON.parse(String(init.body)) as object;
    sent.push([init.method, path, body]);
    if (answer) return answer(body);
    if (path === '/api/desktop/reveal') return Response.json({ v: 1, type: 'done', data: {} });
    saved = { ...saved, ...body };
    return settings();
  }));
});
afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  root.remove();
  delete window.__factoryDesktop;
  vi.unstubAllGlobals();
});

function show(hash = '#desktop') {
  app = mount(SettingsPage, {
    target: root, context: shellContext({ notifyToast }),
    props: { read: beginRead(async () => snapshot), initialHash: hash, onSignOut: async () => {} },
  });
}
const tab = (name: string) => page.getByRole('tab', { name, exact: true });
const choice = (name: string) => page.getByRole('checkbox', { name, exact: true });
const finished = 'Notify me when a run or job finishes';

it('has a Desktop tab only in the app', async () => {
  show();
  await expect.element(tab('Connections')).toHaveAttribute('aria-selected', 'true');
  await expect.element(tab('Desktop')).not.toBeInTheDocument();
  await unmount(app!);

  fakeDesktop('windows');
  show();
  await expect.element(tab('Desktop')).toHaveAttribute('aria-selected', 'true');
  await expect.element(page.getByRole('tabpanel', { name: 'Desktop' })).toBeVisible();
  await expect.element(page.getByText('Software Factory 0.1.0')).toBeVisible();
  await expect.element(page.getByText(saved.dataFolder)).toBeVisible();
  const choices = ['Notify me when something needs me', 'Notify me when a run or job fails', finished,
    'Start when I sign in to my computer', 'Keep the computer awake while a local session runs'];
  expect(choices.map((name) => (choice(name).element() as HTMLInputElement).checked)).toEqual([true, true, false, false, true]);
});

it('says on macOS where the app has to be before it can start at sign-in', async () => {
  fakeDesktop('macos');
  show();
  await expect.element(choice('Start when I sign in to my computer'))
    .toHaveAccessibleDescription('The app has to be in the Applications folder.');
});

it.each([
  ['windows', ' On battery, Windows may go to sleep too.'],
  ['linux', ''],
] as const)('says when the computer sleeps all the same on %s', async (platform, more) => {
  fakeDesktop(platform);
  show();
  await expect.element(choice('Keep the computer awake while a local session runs'))
    .toHaveAccessibleDescription(`The screen can still turn off, and closing the lid still sleeps.${more}`);
});

it('sends only the setting that changed', async () => {
  fakeDesktop('windows');
  show();
  await choice(finished).click();
  await expect.element(choice(finished)).toBeChecked();
  await expect.poll(() => sent).toEqual([['PUT', '/api/desktop/settings', { notifyFinished: true }]]);
  expect(notifyToast).not.toHaveBeenCalled();
});

it('puts the switch back and says so when a change is not saved', async () => {
  fakeDesktop('windows');
  show();
  answer = () => problem(500);
  const signIn = choice('Start when I sign in to my computer');
  await signIn.click();
  await vi.waitFor(() => expect(notifyToast).toHaveBeenCalledExactlyOnceWith(
    { kind: 'error', message: 'That setting was not saved. Try again.' }));
  await expect.element(signIn).not.toBeChecked();

  // The app has the last word.
  answer = () => settings();
  await signIn.click();
  await expect.poll(() => sent.length).toBe(2);
  await expect.element(signIn).not.toBeChecked();
});

it('takes one change at a time, and keeps the focus', async () => {
  fakeDesktop('windows');
  show();
  const first = Promise.withResolvers<Response>();
  answer = () => first.promise;
  await choice(finished).click();
  await expect.poll(() => sent.length).toBe(1);
  await choice(finished).click();
  await expect.element(choice(finished)).toBeChecked();
  await expect.element(choice(finished)).toHaveFocus();
  // Another setting shows that the answer is here.
  saved = { ...saved, notifyFinished: true, keepAwake: false };
  first.resolve(settings());
  await expect.element(choice('Keep the computer awake while a local session runs')).not.toBeChecked();
  answer = null;
  await choice(finished).click();
  await expect.poll(() => sent[1]).toEqual(['PUT', '/api/desktop/settings', { notifyFinished: false }]);
  expect(sent).toHaveLength(2);
});

it('shows a change that was on its way when the tab was left', async () => {
  fakeDesktop('windows');
  show();
  const slow = Promise.withResolvers<Response>();
  answer = () => slow.promise;
  await choice(finished).click();
  await expect.poll(() => sent.length).toBe(1);
  await tab('Connections').click();
  await tab('Desktop').click();
  // The app would still say what it was before.
  await expect.element(page.getByText('Reading the app\'s settings…')).toBeVisible();
  saved = { ...saved, notifyFinished: true };
  slow.resolve(settings());
  await expect.element(choice(finished)).toBeChecked();
});

it('offers to try again when the settings cannot be read', async () => {
  fakeDesktop('linux');
  const read = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementationOnce(async () => problem(502));
  show();
  await expect.element(page.getByText('Could not read the app\'s settings.')).toBeVisible();
  vi.mocked(fetch).mockImplementation(read);
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect.element(choice(finished)).toBeVisible();
});

it.each([['windows', 'Explorer'], ['macos', 'Finder'], ['linux', 'Files']] as const)('shows the folders on %s', async (platform, name) => {
  fakeDesktop(platform);
  show();
  const buttons = page.getByRole('button', { name: `Show in ${name}`, exact: true });
  await expect.element(buttons.first()).toHaveAccessibleDescription('Data folder');
  await expect.element(buttons.last()).toHaveAccessibleDescription('Logs');
  await buttons.first().click();
  await buttons.last().click();
  await expect.poll(() => sent).toEqual([
    ['POST', '/api/desktop/reveal', { target: 'data' }], ['POST', '/api/desktop/reveal', { target: 'logs' }],
  ]);
  expect(notifyToast).not.toHaveBeenCalled();

  answer = () => problem(500);
  await buttons.first().click();
  await vi.waitFor(() => expect(notifyToast).toHaveBeenCalledExactlyOnceWith(
    { kind: 'error', message: `Could not show the folder in ${name}.` }));
});