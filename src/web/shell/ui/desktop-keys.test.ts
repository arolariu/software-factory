import { expect, it } from 'vitest';
import { desktopCommands, desktopKey } from './desktop-keys.js';
import type { KeyInput } from './keys.js';

const key = (input: Partial<KeyInput>): KeyInput => ({
  key: '', code: '', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false, target: null, ...input,
});

it.each([
  ['windows', { key: 'ArrowLeft', altKey: true }, 'back'],
  ['linux', { key: 'ArrowRight', altKey: true }, 'forward'],
  ['windows', { key: 'ArrowLeft' }, null],
  // Moves by word on some systems.
  ['linux', { key: 'ArrowLeft', altKey: true, shiftKey: true }, null],
  ['windows', { key: 'r', ctrlKey: true }, 'reload'],
  ['windows', { key: 'F5' }, 'reload'],
  // These also skip the cache in a browser. Here they mustn't skip the question about drafts.
  ['windows', { key: 'R', ctrlKey: true, shiftKey: true }, 'reload'],
  ['windows', { key: 'F5', ctrlKey: true }, 'reload'],
  // A Greek keyboard.
  ['linux', { key: 'ρ', code: 'KeyR', ctrlKey: true }, 'reload'],
  // On a Dvorak keyboard, P is where others have R.
  ['linux', { key: 'p', code: 'KeyR', ctrlKey: true }, null],
  ['windows', { key: '=', ctrlKey: true }, 'zoom-in'],
  ['linux', { key: '+', ctrlKey: true, shiftKey: true }, 'zoom-in'],
  ['windows', { key: '-', ctrlKey: true }, 'zoom-out'],
  ['windows', { key: '0', ctrlKey: true }, 'zoom-reset'],
  // A French keyboard needs Shift for digits.
  ['windows', { key: 'à', code: 'Digit0', ctrlKey: true }, 'zoom-reset'],
  ['linux', { key: 'f', ctrlKey: true }, 'find'],
  // WebView2 has its own find box.
  ['windows', { key: 'f', ctrlKey: true }, null],
  // The menu owns every shortcut on macOS.
  ['macos', { key: 'r', metaKey: true }, null],
  ['macos', { key: 'F5' }, null],
  // Except this one. Tauri can't name the key, so the menu only knows ⌘=.
  ['macos', { key: '+', metaKey: true }, 'zoom-in'],
  ['macos', { key: '+', metaKey: true, shiftKey: true }, 'zoom-in'],
  ['macos', { key: '+' }, null],
  ['windows', { key: 'r' }, null],
  // AltGr counts as Ctrl and Alt.
  ['windows', { key: '0', ctrlKey: true, altKey: true }, null],
  ['windows', { key: 'r', ctrlKey: true, metaKey: true }, null],
] as const)('%s %j is %s', (platform, input, command) => {
  expect(desktopKey(key(input), platform)).toBe(command);
});

it('names every command once, with the keys of its system', () => {
  const names = (platform: 'windows' | 'macos') => desktopCommands(platform).map(({ label, keys }) => [label, keys]);
  expect(names('windows')).toEqual([
    ['Back', 'Alt ←'], ['Forward', 'Alt →'], ['Reload', 'Ctrl R'], ['Find on this page', 'Ctrl F'],
    ['Zoom in', 'Ctrl +'], ['Zoom out', 'Ctrl −'], ['Actual size', 'Ctrl 0'], ['Quit Software Factory', null],
  ]);
  expect(names('macos')).toEqual([
    ['Back', '⌘['], ['Forward', '⌘]'], ['Reload', '⌘R'], ['Find on this page', '⌘F'],
    ['Zoom in', '⌘+'], ['Zoom out', '⌘−'], ['Actual size', '⌘0'], ['Quit Software Factory', '⌘Q'],
  ]);
});