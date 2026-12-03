import type { ShortcutMode } from './preferences.svelte.js';
import type { RailId } from './routes.js';

export type KeyIntent =
  | { kind: 'palette' }
  | { kind: 'scope' }
  | { kind: 'shortcuts' }
  | { kind: 'go'; rail: RailId };

export interface KeyInput {
  key: string;
  code: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat: boolean;
  target: EventTarget | null;
}

export const sequenceTimeout = 1500;

const modifierKeys = new Set(['Shift', 'Alt', 'Control', 'Meta']);
const goTargets: Readonly<Record<string, RailId>> = {
  KeyO: 'overview',
  KeyR: 'runs',
  KeyI: 'issues',
  KeyP: 'pull-requests',
  KeyN: 'insights',
};

export function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest('input, textarea, select')) return true;
  return target instanceof HTMLElement && target.isContentEditable;
}

function insideDialog(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const dialog = target.closest('dialog[open], [role="dialog"]');
  return dialog !== null && !dialog.hasAttribute('hidden');
}

export function createKeyReader(mode: () => ShortcutMode, now: () => number = Date.now): (input: KeyInput) => KeyIntent | null {
  let pendingAt: number | null = null;

  return (input) => {
    if (input.repeat || modifierKeys.has(input.key)) return null;
    if ((input.ctrlKey || input.metaKey) && !input.altKey && (input.code === 'KeyK' || input.key.toLowerCase() === 'k')) {
      pendingAt = null;
      return { kind: 'palette' };
    }
    if (isEditable(input.target) || insideDialog(input.target)) {
      pendingAt = null;
      return null;
    }
    const current = mode();
    if (current === 'off') {
      pendingAt = null;
      return null;
    }
    const modsOk = current === 'on'
      ? !input.ctrlKey && !input.metaKey && !input.altKey
      : input.altKey && !input.ctrlKey && !input.metaKey;
    if (!modsOk) return null;

    const time = now();
    if (pendingAt !== null && time - pendingAt < sequenceTimeout) {
      pendingAt = null;
      const rail = goTargets[input.code];
      if (rail) return { kind: 'go', rail };
    } else {
      pendingAt = null;
    }

    if (input.code === 'KeyG') {
      pendingAt = time;
      return null;
    }
    if (input.key === '?' || (input.code === 'Slash' && input.shiftKey)) return { kind: 'shortcuts' };
    if (input.code === 'Slash') return { kind: 'palette' };
    if (input.code === 'KeyR') return { kind: 'scope' };
    return null;
  };
}

export function shortcutLabel(key: '/' | 'R' | 'G' | '?', mode: ShortcutMode): string | null {
  if (mode === 'off') return null;
  return mode === 'modifier' ? `Alt ${key}` : key;
}

export function listKeys(node: HTMLElement): { destroy(): void } {
  function onKeydown(event: KeyboardEvent) {
    if (event.ctrlKey || event.metaKey || event.altKey || isEditable(event.target)) return;
    const rows = [...node.children].filter((child): child is HTMLLIElement => child.tagName === 'LI');
    if (!rows.length) return;
    const currentRow = event.target instanceof Element ? rows.find((row) => row.contains(event.target as Node)) : undefined;
    const key = event.key.toLowerCase();
    if (key === 'j' || key === 'k') {
      event.preventDefault();
      const index = currentRow ? rows.indexOf(currentRow) : -1;
      const next = index === -1
        ? (key === 'j' ? 0 : rows.length - 1)
        : Math.min(rows.length - 1, Math.max(0, index + (key === 'j' ? 1 : -1)));
      rows[next]?.querySelector<HTMLElement>('[data-row-primary]')?.focus();
    } else if (event.key === 'Escape' && currentRow) {
      const expanded = currentRow.querySelector<HTMLElement>('[aria-expanded="true"]');
      if (expanded) {
        event.preventDefault();
        expanded.click();
        expanded.focus();
      }
    }
  }
  node.addEventListener('keydown', onKeydown);
  return { destroy() { node.removeEventListener('keydown', onKeydown); } };
}
