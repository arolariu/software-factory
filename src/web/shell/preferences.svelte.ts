export type ShortcutMode = 'on' | 'modifier' | 'off';
export const shortcutStorageKey = 'factory.shortcuts';

function readMode(storage: Storage): ShortcutMode {
  const stored = storage.getItem(shortcutStorageKey);
  return stored === 'on' || stored === 'modifier' || stored === 'off' ? stored : 'on';
}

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

export const shortcuts = createShortcuts();
