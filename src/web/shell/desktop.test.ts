import { afterEach, expect, it, vi } from 'vitest';
import samples from '../../shared/core/desktop.samples.test.json';
import {
  createDesktop, readDesktopEvent, readDesktopSettings, requestQuit, requestZoom, revealInFiles, saveDesktopSettings,
} from './desktop.js';
import { fakeDesktop } from './desktop.test-helper.js';
import { logUiEvent } from './telemetry/logger.js';

vi.mock('./telemetry/logger.js', { spy: true });

const message = (type: string, data: object) => ({ v: 1, type, data });

afterEach(() => {
  vi.unstubAllGlobals();
  delete window.__factoryDesktop;
  vi.mocked(logUiEvent).mockClear();
});

it('is absent in a browser', () => {
  const desktop = createDesktop();
  expect(desktop.platform).toBeNull();
  const open = vi.fn();
  const stop = desktop.listen({ open });
  window.dispatchEvent(new Event('factory-desktop'));
  stop();
  expect(open).not.toHaveBeenCalled();
  desktop.answerDrafts(() => true)();
});

it('knows the platform and replays what arrived before it was listening', () => {
  const app = fakeDesktop('windows', message('open', { href: '/runs/3f' }));
  const desktop = createDesktop();
  const open = vi.fn();
  const stop = desktop.listen({ open });
  expect(desktop.platform).toBe('windows');
  expect(open.mock.calls).toEqual([['/runs/3f']]);
  app.receive(message('open', { href: '/jobs' }));
  expect(open).toHaveBeenLastCalledWith('/jobs');
  stop();
  app.receive(message('open', { href: '/overview' }));
  expect(open).toHaveBeenCalledTimes(2);
});

it('keeps what arrives while nobody listens, and the platform, for whoever comes next', () => {
  const app = fakeDesktop('macos');
  createDesktop().listen({})();
  app.receive(message('open', { href: '/runs/3f' }));
  app.receive(message('open', { href: '/jobs' }));
  const next = createDesktop();
  expect(next.platform).toBe('macos');
  const open = vi.fn();
  next.listen({ open });
  expect(open.mock.calls).toEqual([['/runs/3f'], ['/jobs']]);
});

it('hands each event to everyone who handles it', () => {
  const app = fakeDesktop('linux');
  const desktop = createDesktop();
  const [saved, saveFailed, server, command, alsoCommand] = [vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn()];
  desktop.listen({ saved, saveFailed, server, command });
  const stop = desktop.listen({ command: alsoCommand });
  app.receive(message('saved', { id: 'file-7', name: 'insights.csv', folder: 'Downloads' }));
  app.receive(message('saveFailed', { name: 'résumé.pdf' }));
  app.receive(message('server', {}));
  app.receive(message('command', { name: 'back' }));
  stop();
  app.receive(message('command', { name: 'find' }));
  expect(saved.mock.calls).toEqual([[{ id: 'file-7', name: 'insights.csv', folder: 'Downloads' }]]);
  expect(saveFailed.mock.calls).toEqual([['résumé.pdf']]);
  expect(server).toHaveBeenCalledOnce();
  expect(command.mock.calls).toEqual([['back'], ['find']]);
  expect(alsoCommand.mock.calls).toEqual([['back']]);
});

it('skips a message it cannot read, says so once for its type, and carries on with the next', () => {
  const app = fakeDesktop('windows', message('open', { href: '//evil.example' }), message('open', { href: '/jobs' }));
  const open = vi.fn();
  createDesktop().listen({ open });
  app.receive(message('theme', { name: 'dark' }));
  app.receive(message('theme', { name: 'light' }));
  app.receive('not a message');
  app.receive(message('open', { href: '/runs/3f' }));
  expect(open.mock.calls).toEqual([['/jobs'], ['/runs/3f']]);
  // The log names the type and nothing from inside the message.
  expect(vi.mocked(logUiEvent).mock.calls).toEqual(['open', 'theme', 'none'].map((type) =>
    ['warn', 'UI_DESKTOP_EVENT_SKIPPED', { 'operation.name': type }]));
});

it('answers the app about unsaved work until it is told to stop', () => {
  const app = fakeDesktop('windows');
  let unsaved = true;
  const stop = createDesktop().answerDrafts(() => unsaved);
  const answer = () => (window.__factoryDesktop!.drafts as () => string)();
  expect(JSON.parse(answer())).toEqual(message('drafts', { unsaved: true }));
  unsaved = false;
  expect(JSON.parse(answer())).toEqual(message('drafts', { unsaved: false }));
  expect(samples.answer.current).toContainEqual(JSON.parse(answer()));
  stop();
  expect(app.drafts).toBeNull();
});

it('reads every message of today unchanged', () => {
  for (const message of samples.page.current) expect(readDesktopEvent(message)).toEqual(message);
});

it('reads later messages and refuses bad ones like Rust does', () => {
  for (const { means, message } of samples.page.later) expect(readDesktopEvent(message) !== null).toBe(means === 'read');
  for (const message of samples.page.refused) expect(readDesktopEvent(message)).toBeNull();
});

it('leaves out the fields it does not know', () => {
  expect(readDesktopEvent({ ...message('open', { href: '/runs/3f', focus: true }), sentAt: 'now' }))
    .toEqual(message('open', { href: '/runs/3f' }));
});

it.each([
  ['a field of another type', message('open', { href: 3 })],
  ['a missing name', message('saved', { id: 'file-7' })],
  ['a name of another type', message('saveFailed', { name: null })],
  ['a platform that every object has', message('host', { platform: 'toString' })],
  ['a command in a list', message('command', { name: ['back'] })],
  ['text', '{"v":1,"type":"open","data":{"href":"/jobs"}}'],
  ['nothing', null],
])('refuses %s', (_what, value) => {
  expect(readDesktopEvent(value)).toBeNull();
});

it('opens only addresses that stay on the portal', () => {
  const reads = (href: string) => readDesktopEvent(message('open', { href })) !== null;
  // A sender keeps to 1,024 characters. A reader doesn't mind more.
  for (const href of ['/', '/runs/3f#pending-plan', '/issues?repo=r1&issue=7', '/résumé 1', '/a//b\\c', `/${'x'.repeat(2_000)}`]) {
    expect(reads(href), href).toBe(true);
    expect(new URL(href, location.href).origin, href).toBe(location.origin);
  }
  for (const href of ['', 'runs/3f', ' /runs/3f', '//evil.example', '/\\evil.example', '/\t/evil.example', '/\n/evil.example',
    '/runs/3f\r\n', '/\u007f', '/\u0085']) {
    expect(reads(href), JSON.stringify(href)).toBe(false);
  }
});

/** Lets the app answer with this message, and returns what the portal sent. */
function answerWith(reply: unknown) {
  const sent: [url: string, method: string | undefined, body: unknown][] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    sent.push([url, init?.method, init?.body && JSON.parse(String(init.body))]);
    return Response.json(reply);
  }));
  return sent;
}
const { signal } = new AbortController();
const settings = samples.reply.current.find(({ type }) => type === 'settings')!;

it('reads the settings that the app answers with, and leaves out what it does not know', async () => {
  answerWith(settings);
  expect(await readDesktopSettings(signal)).toEqual(settings.data);
  const later = samples.reply.later.find(({ message: { type } }) => type === 'settings')!.message;
  answerWith(later);
  expect(await readDesktopSettings(signal)).toEqual({ ...settings.data, version: '0.2.0' });
});

it.each([
  ...samples.reply.refused,
  { v: 1, type: 'done', data: {} },
  message('settings', { ...settings.data, keepAwake: 'yes' }),
  message('settings', { ...settings.data, dataFolder: undefined }),
  'not a message',
])('refuses %j as settings', async (reply) => {
  answerWith(reply);
  await expect(readDesktopSettings(signal)).rejects.toThrow('Unreadable');
});

it('sends a change and gets all the settings back', async () => {
  const sent = answerWith(settings);
  expect(await saveDesktopSettings({ keepAwake: false }, signal)).toEqual(settings.data);
  expect(sent).toEqual([['/api/desktop/settings', 'PUT', { keepAwake: false }]]);
});

it('names a run, never a folder', async () => {
  const sent = answerWith({ v: 1, type: 'done', data: {} });
  await revealInFiles({ target: 'workspace', runId: 'r1' }, signal);
  expect(sent).toEqual([['/api/desktop/reveal', 'POST', { target: 'workspace', runId: 'r1' }]]);
});

it('asks the app itself to zoom, which works without a session', async () => {
  const sent = answerWith(message('zoomed', { percent: 110, animated: true }));
  expect(await requestZoom('in')).toBe(110);
  expect(sent).toEqual([['/__factory_desktop_window', 'POST', message('zoom', { step: 'in' })]]);
  expect(fetch).toHaveBeenCalledOnce();
  for (const reply of [message('done', {}), message('zoomed', { percent: '110' })]) {
    answerWith(reply);
    await expect(requestZoom('in')).rejects.toThrow('Unreadable');
  }
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ code: 'INTERNAL_ERROR' }, { status: 500 })));
  await expect(requestZoom('in')).rejects.toThrow('INTERNAL_ERROR');
});

it('asks the app to quit', async () => {
  const sent = answerWith(message('done', {}));
  await requestQuit();
  expect(sent).toEqual([['/__factory_desktop_window', 'POST', message('quit', {})]]);
  for (const [, , body] of sent) expect(samples.window.current).toContainEqual(body);
});
