import { DEFAULT_SHORTCUT_MODE, DISPLAY_KEYS, SHORTCUT_STORAGE_KEY } from '../constants.js';
import { logUiEvent } from '../telemetry/logger.js';

/** Browser preference controlling single-key portal shortcuts (`'on'`, `'modifier'` with `Alt`, or `'off'`). */
export type ShortcutMode = 'on' | 'modifier' | 'off';

/** Local-storage key persisting the owner's {@link ShortcutMode}. */
export const shortcutStorageKey = SHORTCUT_STORAGE_KEY;

function read(storage: Storage | undefined, key: string) {
  try {
    return (storage ?? localStorage).getItem(key);
  } catch {
    logUiEvent('warn', 'UI_PREFERENCES_READ_FAILED');
    return null;
  }
}

function write(storage: Storage | undefined, key: string, value: string) {
  try {
    (storage ?? localStorage).setItem(key, value);
  } catch {
    logUiEvent('warn', 'UI_PREFERENCES_WRITE_FAILED');
  }
}

function readMode(storage?: Storage): ShortcutMode {
  const stored = read(storage, shortcutStorageKey);
  return stored === 'on' || stored === 'modifier' || stored === 'off' ? stored : DEFAULT_SHORTCUT_MODE;
}

/** Creates a reactive shortcut-mode preference store backed by `storage`. */
export function createShortcuts(storage?: Storage): { readonly mode: ShortcutMode; set(mode: ShortcutMode): void } {
  let mode = $state<ShortcutMode>(readMode(storage));
  return {
    get mode(): ShortcutMode { return mode; },
    set(next: ShortcutMode) {
      mode = next;
      write(storage, shortcutStorageKey, next);
    },
  };
}

/** Shared singleton reactive shortcut-mode preference backed by `window.localStorage`. */
export const shortcuts = createShortcuts();

/** Display settings shared between the rail, record lists and file viewer. */
export type ListDensity = 'compact' | 'comfortable';
export type MergeMethodPref = 'squash' | 'merge' | 'rebase';
export interface RunFilesPrefs { diff: boolean; wrap: boolean; numbers: boolean; flat: boolean }

function readObject(storage: Storage | undefined, key: string): Record<string, unknown> {
  const stored = read(storage, key);
  if (stored) {
    try {
      const parsed: unknown = JSON.parse(stored);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return Object.fromEntries(Object.entries(parsed));
    } catch {
      logUiEvent('warn', 'UI_PREFERENCES_INVALID');
    }
  }
  return {};
}

/** Persist only presentation values, retaining in-memory behavior if storage is unavailable. */
export function createPreferences(storage?: Storage) {
  const keys = DISPLAY_KEYS;
  let railCollapsed = $state(read(storage, keys.rail) === 'true');
  let listDensity = $state<ListDensity>(read(storage, keys.density) === 'comfortable' ? 'comfortable' : 'compact');
  const saved = readObject(storage, keys.files);
  let runFiles = $state.raw<RunFilesPrefs>({
    diff: saved['diff'] !== false, wrap: saved['wrap'] === true, numbers: saved['numbers'] !== false, flat: saved['flat'] === true,
  });
  const panes = readObject(storage, keys.panes);
  const methods = readObject(storage, keys.merge);
  return {
    get railCollapsed() { return railCollapsed; },
    setRailCollapsed(value: boolean) { railCollapsed = value; write(storage, keys.rail, String(value)); },
    get listDensity() { return listDensity; },
    setListDensity(value: ListDensity) { listDensity = value; write(storage, keys.density, value); },
    get runFiles() { return runFiles; },
    setRunFiles(patch: Partial<RunFilesPrefs>) {
      runFiles = { ...runFiles, ...patch };
      write(storage, keys.files, JSON.stringify(runFiles));
    },
    getPaneSize(key: string, fallback: number, min: number, max: number, strictMax?: number) {
      const px = panes[key];
      const valid = typeof px === 'number' && Number.isFinite(px) &&
        (strictMax === undefined || (px >= min && px <= strictMax));
      return Math.max(min, Math.min(max, valid ? px : fallback));
    },
    setPaneSize(key: string, px: number) {
      panes[key] = px;
      write(storage, keys.panes, JSON.stringify(panes));
    },
    resetPaneSize(key: string) {
      delete panes[key];
      write(storage, keys.panes, JSON.stringify(panes));
    },
    getMergeMethod(repoId: string | null): MergeMethodPref {
      const method = repoId && methods[repoId];
      return method === 'merge' || method === 'rebase' ? method : 'squash';
    },
    setMergeMethod(repoId: string | null, method: MergeMethodPref) {
      if (!repoId) return;
      methods[repoId] = method;
      write(storage, keys.merge, JSON.stringify(methods));
    },
  };
}

/** The current browser's display choices. */
export const preferences = createPreferences();
