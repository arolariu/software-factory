import { afterEach, expect, it, vi } from 'vitest';
import samples from '../../shared/core/desktop.samples.test.json';
import { createDesktop, readDesktopEvent } from './desktop.js';
import { fakeDesktop } from './desktop.test-helper.js';
import { logUiEvent } from './telemetry/logger.js';

vi.mock('./telemetry/logger.js', { spy: true });

const message = (type: string, data: object) => ({ v: 1, type, data });

afterEach(() => {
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
  const [saved, saveFailed, command, alsoCommand] = [vi.fn(), vi.fn(), vi.fn(), vi.fn()];
  desktop.listen({ saved, saveFailed, command });
  const stop = desktop.listen({ command: alsoCommand });
  app.receive(message('saved', { id: 'file-7', name: 'insights.csv' }));
  app.receive(message('saveFailed', { name: 'résumé.pdf' }));
  app.receive(message('command', { name: 'back' }));
  stop();
  app.receive(message('command', { name: 'find' }));
  expect(saved.mock.calls).toEqual([[{ id: 'file-7', name: 'insights.csv' }]]);
  expect(saveFailed.mock.calls).toEqual([['résumé.pdf']]);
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
