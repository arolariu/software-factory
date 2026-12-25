import { expect, it, onTestFinished, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import css from '../../../src-tauri/app/start-screen/start.css?raw';
import html from '../../../src-tauri/app/start-screen/index.html?raw';
import script from '../../../src-tauri/app/start-screen/start.js?raw';
import portalCss from '../portal.css?raw';

// The desktop app's start screen isn't part of the portal. It's tested here because these tests have a browser.

interface StartScreen extends Window {
  startScreen: { show(problem: string | null, isUpgrading?: boolean): void };
  __TAURI_INTERNALS__: { invoke(command: string): Promise<void> };
}

const STARTING = 'Starting Software Factory Opening your workspace';
const VAULT = 'Software Factory could not open its vault. Unlock your keychain. If the key is missing, restore a backup.';

/** Opens the page. `invoke` stands in for the app, which hasn't answered yet unless a test says so. */
async function open(invoke = vi.fn((_command: string) => new Promise<void>(() => {}))) {
  const frame = document.createElement('iframe');
  onTestFinished(() => frame.remove());
  frame.srcdoc = html
    .replace('<link rel="stylesheet" href="start.css">', `<style>${css}</style>`)
    .replace('<script src="start.js" defer></script>', '')
    .replace('</body>', `<script>${script}</script></body>`);
  const loaded = new Promise((resolve) => { frame.onload = resolve; });
  document.body.append(frame);
  await loaded;
  const view = frame.contentWindow as unknown as StartScreen;
  view.__TAURI_INTERNALS__ = { invoke };
  const find = (selector: string) => view.document.querySelector<HTMLElement>(selector)!;
  return {
    invoke,
    find,
    show: view.startScreen.show,
    /** What can be seen there. For something hidden, `innerText` alone gives its text all the same. */
    text: (selector: string) => find(selector).checkVisibility() ? find(selector).innerText.replace(/\s+/g, ' ').trim() : '',
    focused: () => view.document.activeElement?.textContent,
  };
}

it('has the colors and sizes of the portal, so nothing changes on the way there', () => {
  const values = (text: string) => Object.fromEntries([...text.matchAll(/^\s*(--[\w-]+): (.+);/gm)].map(([, name, value]) => [name, value]));
  expect(values(css)).toHaveProperty('--canvas');
  expect(values(portalCss)).toMatchObject(values(css));
  for (const text of [css, portalCss]) expect(text.slice(0, text.indexOf('}'))).toContain('background: var(--canvas);');
});

it('says that the app is starting, and nothing more when it is told so again', async () => {
  const { find, show, text } = await open();
  expect(text('body')).toBe(STARTING);
  expect(text('[role=status]')).toBe(STARTING);
  const changes = new MutationObserver(() => {});
  changes.observe(find('body'), { attributes: true, characterData: true, childList: true, subtree: true });
  show(null);
  expect(changes.takeRecords()).toEqual([]);
  show(VAULT);
  expect(changes.takeRecords()).not.toEqual([]);
  show(VAULT);
  expect(changes.takeRecords()).toEqual([]);
});

it('says that the data is updated first, until the app starts', async () => {
  const { show, text } = await open();
  show(null, true);
  expect(text('body')).toBe('Updating your data This can take a few minutes');
  expect(text('[role=status]')).toBe('Updating your data This can take a few minutes');
  show(null);
  expect(text('body')).toBe(STARTING);
});

it('shows what is wrong as a heading, the rest below it, and puts the focus on Try again', async () => {
  const { find, focused, show, text } = await open();
  show(VAULT);
  expect(text('[role=alert] h1')).toBe('Software Factory could not open its vault');
  expect(text('[role=alert] p')).toBe('Unlock your keychain. If the key is missing, restore a backup.');
  expect(text('#actions')).toBe('Try again Show logs Quit');
  expect(focused()).toBe('Try again');
  expect(getComputedStyle(find('#retry')).outlineStyle).toBe('solid');
  // Screen readers only announce what appears in a region that's there already.
  expect(text('[role=status]')).toBe('');
  expect(find('[role=status]').checkVisibility()).toBe(true);
});

it('says that it starts again before the app answers, and asks only once', async () => {
  const { find, focused, invoke, show, text } = await open();
  show(VAULT);
  await userEvent.keyboard('{Enter}');
  expect(text('body')).toBe(STARTING);
  expect(find('[role=alert]').checkVisibility()).toBe(true);
  await userEvent.keyboard('{Enter}');
  expect(invoke.mock.calls).toEqual([['retry']]);
  show(VAULT);
  expect(text('[role=alert]')).toContain('Unlock your keychain.');
  expect(focused()).toBe('Try again');
});

it('goes back to the problem if the app cannot be asked', async () => {
  const { show, text } = await open(vi.fn(() => Promise.reject(new Error('refused'))));
  show(VAULT);
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => text('[role=alert] h1')).toBe('Software Factory could not open its vault');
});

it('reaches the other buttons with the keyboard, and stays where it is', async () => {
  const { focused, invoke, show, text } = await open(vi.fn(() => Promise.resolve()));
  show(VAULT);
  await userEvent.keyboard('{Tab}{Enter}');
  expect(focused()).toBe('Show logs');
  await userEvent.keyboard('{Tab} ');
  expect(focused()).toBe('Quit');
  expect(invoke.mock.calls).toEqual([['show_logs'], ['quit']]);
  expect(text('[role=alert]')).toContain('Unlock your keychain.');
});
