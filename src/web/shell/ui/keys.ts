import { KEYBOARD_SCROLL_MIN_STEP_PX, SHORTCUT_SEQUENCE_TIMEOUT_MS } from '../constants.js';
import type { RailId } from '../routing/routes.js';
import { shortcuts, type ShortcutMode } from './preferences.svelte.js';

/** High-level shell action decoded from a global keyboard shortcut or `G` chord. */
export type KeyIntent =
  | { kind: 'palette' }
  | { kind: 'scope' }
  | { kind: 'shortcuts' }
  | { kind: 'go'; rail: RailId };

/** Minimal keyboard event shape inspected by {@link createKeyReader}. */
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

/** Maximum milliseconds allowed between pressing `G` and the target navigation key. */
export const sequenceTimeout = SHORTCUT_SEQUENCE_TIMEOUT_MS;

const modifierKeys = new Set(['Shift', 'Alt', 'Control', 'Meta']);
/** Shared between keyboard routing, shortcut hints, and palette results. */
export const goTargets: Readonly<Record<string, RailId>> = {
  KeyO: 'overview',
  KeyR: 'runs',
  KeyI: 'issues',
  KeyP: 'pull-requests',
  KeyN: 'insights',
  KeyF: 'information', KeyJ: 'jobs', KeyA: 'agents', KeyL: 'plugins',
  KeyK: 'skills', KeyM: 'mcp-servers', KeyU: 'runners', KeyS: 'settings',
};

/** Choose the labels used on the host keyboard, not the accepted event modifiers. */
export function isApplePlatform(platform = navigator.platform) {
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/** The primary modifier for editor and palette shortcuts is independent of single-key policy. */
export function primaryKeyLabel(key: string, apple = isApplePlatform()) {
  return apple ? `⌘${key}` : `Ctrl ${key}`;
}

/** Palette keycap for this device. */
export function paletteShortcutLabel(apple = isApplePlatform()) {
  return primaryKeyLabel('K', apple);
}

/** A shortcut is scoped to the editor, never the first primary action on a page. */
export const submitKeyLabel = primaryKeyLabel('Enter');

/** Execute only one deliberate modified Enter, respecting IME composition. */
export function submitKey(event: KeyboardEvent, submit: () => void) {
  if (event.defaultPrevented || event.isComposing || event.repeat || event.key !== 'Enter' ||
    !(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey) return;
  event.preventDefault();
  submit();
}

/** Submit the enabled action belonging to this textarea, with normal form validation. */
export function feedbackKey(event: KeyboardEvent) {
  const field = event.target;
  if (!(field instanceof HTMLTextAreaElement) || !field.form) return;
  const button = field.form.querySelector<HTMLButtonElement>('button[type=submit]');
  if (button && !button.disabled) submitKey(event, () => button.click());
}

/** Label one key according to the active shortcut policy. */
export function singleKeyLabel(key: string, mode: ShortcutMode): string {
  return mode === 'modifier' ? `${isApplePlatform() ? '⌥' : 'Alt '}${key}` : key;
}

/** Returns `true` when `target` is inside a form control or `contenteditable` element. */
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

/** Save only in the active editor, using its existing validation and submission path. */
export function studioSave(node: HTMLElement) {
  function keydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey ||
      !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 's') return;
    event.preventDefault();
    if (!event.repeat) node.querySelector<HTMLButtonElement>('[data-save]:enabled:not([aria-disabled=true])')?.click();
  }
  node.addEventListener('keydown', keydown);
  return { destroy: () => node.removeEventListener('keydown', keydown) };
}

/** Route queue accelerators through the same preconditions as the visible controls. */
export function queueKeys(node: HTMLElement) {
  function keydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.repeat || event.ctrlKey || event.metaKey || event.shiftKey ||
      shortcuts.mode === 'off' || event.altKey !== (shortcuts.mode === 'modifier') ||
      isEditable(event.target) || insideDialog(event.target) || document.querySelector('dialog[open]')) return;
    const create = event.code === 'KeyN' || event.code === 'KeyC';
    if (!create && event.code !== 'KeyS') return;
    const button = node.querySelector<HTMLButtonElement>(create ? '[data-new-issue]' : '[data-sync]');
    if (!button || button.disabled) return;
    event.preventDefault();
    if (!create || button.getAttribute('aria-expanded') !== 'true') button.click();
    if (create) queueMicrotask(() => node.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus());
  }
  window.addEventListener('keydown', keydown);
  return { destroy: () => window.removeEventListener('keydown', keydown) };
}

/** Creates a stateful keyboard shortcut reader honoring the active {@link ShortcutMode} and `G` chord timeout. */
export function createKeyReader(mode: () => ShortcutMode, now: () => number = Date.now) {
  let pendingAt: number | null = null;

  function read(input: KeyInput): KeyIntent | null {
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
  }
  read.awaitingTarget = () => pendingAt !== null && now() - pendingAt < sequenceTimeout;
  read.cancelPending = () => { pendingAt = null; };
  return read;
}

/** Formats the visible keybinding hint for `key` under `mode`, or `null` when single-key shortcuts are disabled. */
export function shortcutLabel(key: '/' | 'R' | 'G' | '?', mode: ShortcutMode): string | null {
  if (mode === 'off') return null;
  return singleKeyLabel(key, mode);
}

function available(control: HTMLElement) {
  return !control.matches(':disabled, [aria-disabled="true"]') && control.checkVisibility({ visibilityProperty: true });
}

/** Svelte action enabling Left/Right arrow horizontal scrolling on a focusable overflow container. */
export function keyboardScroll(node: HTMLElement) {
  function onKeydown(event: KeyboardEvent) {
    if (event.target !== node || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    node.scrollLeft += (event.key === 'ArrowRight' ? 1 : -1) * Math.max(KEYBOARD_SCROLL_MIN_STEP_PX, node.clientWidth / 4);
    event.preventDefault();
  }
  node.addEventListener('keydown', onKeydown);
  return { destroy: () => node.removeEventListener('keydown', onKeydown) };
}

/** Svelte action implementing roving WAI-ARIA tablist arrow, `Home`, and `End` navigation. */
export function tabKeys(node: HTMLElement, choose: (index: number) => void) {
  function onKeydown(event: KeyboardEvent) {
    const { target, key } = event;
    if (!(target instanceof Element) || isEditable(target) || event.altKey || event.metaKey || event.ctrlKey ||
        target.closest('[role="tablist"]') !== node) return;
    const vertical = node.getAttribute('aria-orientation') === 'vertical';
    const forward = key === (vertical ? 'ArrowDown' : 'ArrowRight');
    if (!forward && key !== (vertical ? 'ArrowUp' : 'ArrowLeft') && key !== 'Home' && key !== 'End') return;
    const tabs = [...node.querySelectorAll<HTMLElement>('[role="tab"]')]
      .filter((tab) => tab.closest('[role="tablist"]') === node);
    const enabled = tabs.filter(available);
    const current = enabled.findIndex((tab) => tab.contains(target));
    if (current < 0) return;
    const next = key === 'Home' ? 0 : key === 'End' ? enabled.length - 1
      : (current + (forward ? 1 : -1) + enabled.length) % enabled.length;
    const tab = enabled[next]!;
    event.preventDefault();
    tab.focus();
    choose(tabs.indexOf(tab));
  }
  node.addEventListener('keydown', onKeydown);
  return {
    update(next: typeof choose) { choose = next; },
    destroy() { node.removeEventListener('keydown', onKeydown); },
  };
}

/** Svelte action enabling `J`/`K` row focus movement and `Escape` disclosure collapse on list and table bodies. */
export function listKeys(node: HTMLElement): { destroy(): void } {
  function onKeydown(event: KeyboardEvent) {
    const { target } = event;
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || isEditable(target)) return;
    const key = event.key.toLowerCase();
    if (!['j', 'k', 'escape'].includes(key)) return;
    const rows = [...node.querySelectorAll<HTMLElement>('[data-row-primary]')]
      .filter((control) => control.closest('li, tr')?.parentElement === node && available(control));
    if (!rows.length) return;
    const row = target instanceof Element ? target.closest('li, tr') : null;
    if (row && row.parentElement !== node) return;
    const index = rows.findIndex((control) => {
      const owner = control.closest('li, tr');
      return owner === row || (row?.tagName === 'TR' && owner === row.previousElementSibling &&
        !row.querySelector('[data-row-primary]') && control.getAttribute('aria-expanded') === 'true');
    });
    if (key === 'j' || key === 'k') {
      event.preventDefault();
      const next = index === -1
        ? (key === 'j' ? 0 : rows.length - 1)
        : Math.min(rows.length - 1, Math.max(0, index + (key === 'j' ? 1 : -1)));
      rows[next]!.focus();
    } else if (rows[index]?.getAttribute('aria-expanded') === 'true') {
      event.preventDefault();
      rows[index]!.click();
      rows[index]!.focus();
    }
  }
  node.addEventListener('keydown', onKeydown);
  return { destroy() { node.removeEventListener('keydown', onKeydown); } };
}
