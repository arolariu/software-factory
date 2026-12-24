import type { DesktopPlatform } from '../desktop.js';
import { primaryKeyLabel, type KeyInput } from './keys.js';

/** What the app does for the page. A browser has its own buttons and keys for this. */
export type DesktopCommand = 'back' | 'forward' | 'reload' | 'find' | 'zoom-in' | 'zoom-out' | 'zoom-reset' | 'quit';

/** Lists every command with its name and its keys. On macOS the keys belong to the app's menu. */
export function desktopCommands(platform: DesktopPlatform): readonly { command: DesktopCommand; label: string; keys: string | null }[] {
  const apple = platform === 'macos';
  const primary = (key: string) => primaryKeyLabel(key, apple);
  return [
    { command: 'back', label: 'Back', keys: apple ? '⌘[' : 'Alt ←' },
    { command: 'forward', label: 'Forward', keys: apple ? '⌘]' : 'Alt →' },
    { command: 'reload', label: 'Reload', keys: primary('R') },
    { command: 'find', label: 'Find on this page', keys: primary('F') },
    { command: 'zoom-in', label: 'Zoom in', keys: primary('+') },
    { command: 'zoom-out', label: 'Zoom out', keys: primary('−') },
    { command: 'zoom-reset', label: 'Actual size', keys: primary('0') },
    { command: 'quit', label: 'Quit Software Factory', keys: apple ? '⌘Q' : null },
  ];
}

/** Returns the command for a key, or null if the page has nothing to do with it. */
export function desktopKey({ key, code, ctrlKey, altKey, shiftKey, metaKey }: KeyInput, platform: DesktopPlatform): DesktopCommand | null {
  // The menu has the other keys. It can't have this one, only ⌘=.
  if (platform === 'macos') return key === '+' && metaKey && !ctrlKey && !altKey ? 'zoom-in' : null;
  if (metaKey) return null;
  // The letter on the key, or its place on a keyboard without Latin letters.
  const isLetter = (letter: string) => key.toLowerCase() === letter || (code === `Key${letter.toUpperCase()}` && !/^[a-z]$/i.test(key));
  if (altKey) {
    if (ctrlKey || shiftKey) return null;
    return key === 'ArrowLeft' ? 'back' : key === 'ArrowRight' ? 'forward' : null;
  }
  if (key === 'F5') return 'reload';
  if (!ctrlKey) return null;
  if (isLetter('r')) return 'reload';
  if (key === '+' || key === '=') return 'zoom-in';
  if (key === '-') return 'zoom-out';
  if (key === '0' || code === 'Digit0') return 'zoom-reset';
  // WebView2 has its own find box.
  return platform === 'linux' && !shiftKey && isLetter('f') ? 'find' : null;
}