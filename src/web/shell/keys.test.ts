import { expect, it } from 'vitest';
import { createKeyReader, sequenceTimeout, shortcutLabel, type KeyInput } from './keys.js';
import type { ShortcutMode } from './preferences.svelte.js';

const press = (code: string, overrides: Partial<KeyInput> = {}): KeyInput => ({
  key: overrides.key ?? '',
  code,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  repeat: false,
  target: document.body,
  ...overrides,
});

it.each(['on', 'modifier', 'off'] as const)('handles global keys in %s mode', (mode) => {
  let time = 1000;
  const read = createKeyReader(() => mode, () => time);
  const mod = mode === 'modifier' ? { altKey: true } : {};

  expect(read(press('Slash', { key: '/', ...mod }))).toEqual(mode === 'off' ? null : { kind: 'palette' });
  expect(read(press('KeyR', { key: 'r', ...mod }))).toEqual(mode === 'off' ? null : { kind: 'scope' });
  expect(read(press('Slash', { key: '?', shiftKey: true, ...mod }))).toEqual(mode === 'off' ? null : { kind: 'shortcuts' });

  const targets = [
    ['KeyO', 'overview'],
    ['KeyR', 'runs'],
    ['KeyI', 'issues'],
    ['KeyP', 'pull-requests'],
    ['KeyN', 'insights'],
  ] as const;
  for (const [code, rail] of targets) {
    expect(read(press('KeyG', { key: 'g', ...mod }))).toBeNull();
    time += 200;
    expect(read(press(code, { ...mod }))).toEqual(mode === 'off' ? null : { kind: 'go', rail });
    time += 100;
  }
});

it('expires a G sequence at 1,500 ms and lets another key end the sequence and run on its own', () => {
  let time = 1000;
  const read = createKeyReader(() => 'on', () => time);
  expect(read(press('KeyG', { key: 'g' }))).toBeNull();
  time += sequenceTimeout;
  expect(read(press('KeyI', { key: 'i' }))).toBeNull();

  // Another key ends G and runs itself.
  expect(read(press('KeyG', { key: 'g' }))).toBeNull();
  time += 100;
  expect(read(press('Slash', { key: '/' }))).toEqual({ kind: 'palette' });
  // Modifier-only keydowns between G and I do not cancel the sequence.
  const modRead = createKeyReader(() => 'modifier', () => time);
  expect(modRead(press('KeyG', { key: 'g', altKey: true }))).toBeNull();
  expect(modRead(press('AltLeft', { key: 'Alt', altKey: true }))).toBeNull();
  expect(modRead(press('KeyI', { key: 'i', altKey: true }))).toEqual({ kind: 'go', rail: 'issues' });
});

it('ignores typing in inputs, textareas, selects, contenteditable elements, and open dialogs, while keeping Ctrl+K and Meta+K', () => {
  const input = document.createElement('input');
  const textarea = document.createElement('textarea');
  const select = document.createElement('select');
  const editable = document.createElement('div');
  editable.contentEditable = 'true';
  const dialog = document.createElement('dialog');
  dialog.open = true;
  const button = document.createElement('button');
  dialog.append(button);
  document.body.append(input, textarea, select, editable, dialog);
  try {
    const read = createKeyReader(() => 'on');
    for (const target of [input, textarea, select, editable, button]) {
      expect(read(press('KeyR', { key: 'r', target }))).toBeNull();
      expect(read(press('Slash', { key: '/', target }))).toBeNull();
    }
    expect(read(press('KeyK', { key: 'k', ctrlKey: true, target: input }))).toEqual({ kind: 'palette' });
    expect(read(press('KeyK', { key: 'k', metaKey: true, target: input }))).toEqual({ kind: 'palette' });
    expect(read(press('KeyK', { key: 'k', ctrlKey: true, altKey: true, target: input }))).toBeNull();
  } finally {
    input.remove();
    textarea.remove();
    select.remove();
    editable.remove();
    dialog.remove();
  }
});

it('ignores repeats and mismatched modifiers', () => {
  const onRead = createKeyReader(() => 'on');
  expect(onRead(press('KeyR', { key: 'r', repeat: true }))).toBeNull();
  expect(onRead(press('KeyR', { key: 'r', altKey: true }))).toBeNull();
  expect(onRead(press('KeyZ', { key: 'z' }))).toBeNull();

  const modRead = createKeyReader(() => 'modifier');
  expect(modRead(press('KeyR', { key: 'r' }))).toBeNull();
  expect(modRead(press('KeyR', { key: 'r', altKey: true }))).toEqual({ kind: 'scope' });
});

it.each([
  ['R', 'on', 'R'],
  ['R', 'modifier', 'Alt R'],
  ['R', 'off', null],
  ['/', 'modifier', 'Alt /'],
] as [('/' | 'R' | 'G' | '?'), ShortcutMode, string | null][])('labels %s in %s mode as %s', (key, mode, expected) => {
  expect(shortcutLabel(key, mode)).toBe(expected);
});
