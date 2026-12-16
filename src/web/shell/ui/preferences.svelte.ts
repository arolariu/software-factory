import { DEFAULT_SHORTCUT_MODE, SHORTCUT_STORAGE_KEY } from '../constants.js';

/** Browser preference controlling single-key portal shortcuts (`'on'`, `'modifier'` with `Alt`, or `'off'`). */
export type ShortcutMode = 'on' | 'modifier' | 'off';

/** Local-storage key persisting the owner's {@link ShortcutMode}. */
export const shortcutStorageKey = SHORTCUT_STORAGE_KEY;

function readMode(storage: Storage): ShortcutMode {
  const stored = storage.getItem(shortcutStorageKey);
  return stored === 'on' || stored === 'modifier' || stored === 'off' ? stored : DEFAULT_SHORTCUT_MODE;
}

/** Creates a reactive shortcut-mode preference store backed by `storage`. */
export function createShortcuts(storage: Storage = localStorage): { readonly mode: ShortcutMode; set(mode: ShortcutMode): void } {
  let mode = $state<ShortcutMode>(readMode(storage));
  return {
    get mode(): ShortcutMode { return mode; },
    set(next: ShortcutMode) {
      mode = next;
      storage.setItem(shortcutStorageKey, next);
    },
  };
}

/** Shared singleton reactive shortcut-mode preference backed by `window.localStorage`. */
export const shortcuts = createShortcuts();
