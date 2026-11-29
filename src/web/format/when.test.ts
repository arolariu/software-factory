import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import When from './When.svelte';
import { exactUtc, formatWhen } from './when.js';

// This file also holds When.svelte's tests: When.test.ts and when.test.ts are one path on Windows and macOS.
const now = Date.parse('2026-11-28T12:52:00Z');
const date = /^[A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}$/;

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  vi.useRealTimers();
  target.remove();
});

function show(props: { at: string; now?: number; ago?: boolean }) {
  app = mount(When, { target, props });
  const time = target.querySelector('time')!;
  return [time.getAttribute('datetime'), time.getAttribute('title'), time.textContent];
}

it('reads a time under a day old relative to now', () => {
  expect(formatWhen('2026-11-28T12:51:15Z', now)).toEqual({ text: '45 s', relative: true });
  expect(formatWhen('2026-11-28T12:40:00Z', now)).toEqual({ text: '12 m', relative: true });
  expect(formatWhen('2026-11-28T11:40:00Z', now)).toEqual({ text: '1 h 12 m', relative: true });
  expect(formatWhen('2026-11-28T11:52:00Z', now)).toEqual({ text: '1 h', relative: true });
  expect(formatWhen('2026-11-27T12:52:01Z', now)).toEqual({ text: '23 h 59 m', relative: true });
});

it('reads a clock up to a minute ahead as 0 s, never as a negative age', () => {
  expect(formatWhen('2026-11-28T12:52:40Z', now)).toEqual({ text: '0 s', relative: true });
  expect(formatWhen('2026-11-28T12:53:00Z', now)).toEqual({ text: '0 s', relative: true });
});

it('dates a time a day or more old, or further ahead, in local time', () => {
  for (const iso of ['2026-11-26T09:05:00Z', '2026-11-27T12:52:00Z', '2026-11-28T12:53:01Z', '2026-12-01T00:00:00Z']) {
    expect(formatWhen(iso, now)).toEqual({ text: expect.stringMatching(date), relative: false });
  }
});

it('gives the exact UTC time to the second', () => {
  expect(exactUtc('2026-11-28T12:52:07.123Z')).toBe('2026-11-28 12:52:07 UTC');
});

it('reads a value that is not a time as Unknown time', () => {
  expect(formatWhen('not a time', now)).toEqual({ text: 'Unknown time', relative: false });
  expect(exactUtc('not a time')).toBe('Unknown time');
});

it('marks up the time it is given, with the exact UTC time as its title', () => {
  expect(show({ at: '2026-11-28T12:51:15Z', now })).toEqual(['2026-11-28T12:51:15Z', '2026-11-28 12:51:15 UTC', '45 s']);
});

it.each([
  ['a relative time with ago', { at: '2026-11-28T11:40:00Z', ago: true }, '1 h 12 m ago'],
  ['a relative time without ago', { at: '2026-11-28T11:40:00Z' }, '1 h 12 m'],
  ['a clock running ahead, with ago', { at: '2026-11-28T12:52:40Z', ago: true }, '0 s ago'],
  ['a date, with ago', { at: '2026-11-26T09:05:00Z', ago: true }, expect.stringMatching(date)],
] as const)('adds ago only to a relative time, and only when asked: %s', (_case, props, text) => {
  expect(show({ ...props, now })[2]).toEqual(text);
});

it('shows a value that is not a time as Unknown time, in its text and its title', () => {
  expect(show({ at: 'not a time', now, ago: true })).toEqual(['not a time', 'Unknown time', 'Unknown time']);
});

it('reads the clock when it is not given now', () => {
  vi.setSystemTime(now);
  expect(show({ at: '2026-11-28T12:51:15Z', ago: true })[2]).toBe('45 s ago');
});
