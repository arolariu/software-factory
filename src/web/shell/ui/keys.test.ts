import { expect, it, vi } from 'vitest';
import { createKeyReader, feedbackKey, isApplePlatform, listKeys, paletteShortcutLabel, queueKeys, sequenceTimeout, shortcutLabel, studioSave, tabKeys, type KeyInput } from './keys.js';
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

function key(target: Element, key: string) {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

it('scopes save shortcuts to an eligible action and never repeats a write or intercepts Save As', () => {
  const editor = document.createElement('div');
  editor.innerHTML = '<textarea></textarea><button data-save>Save</button>';
  const button = editor.querySelector('button')!;
  const field = editor.querySelector('textarea')!;
  const save = vi.fn();
  button.onclick = save;
  const handle = studioSave(editor);
  const pressSave = (extra: KeyboardEventInit = {}) => field.dispatchEvent(new KeyboardEvent('keydown', {
    bubbles: true, cancelable: true, ctrlKey: true, key: 's', code: 'KeyS', ...extra,
  }));
  expect(pressSave({ shiftKey: true })).toBe(true);
  expect(pressSave({ isComposing: true })).toBe(true);
  expect(pressSave({ key: 'o', code: 'KeyS' })).toBe(true);
  expect(pressSave({ repeat: true })).toBe(false);
  button.disabled = true;
  expect(pressSave()).toBe(false);
  button.disabled = false;
  expect(save).not.toHaveBeenCalled();
  expect(pressSave({ key: 's', code: 'Semicolon' })).toBe(false);
  handle.destroy();
  expect(pressSave()).toBe(true);
  expect(save).toHaveBeenCalledOnce();
});

it('leaves a disabled sync action alone and refocuses an already-open composer without toggling it', async () => {
  const host = document.createElement('div');
  host.innerHTML = '<button data-sync disabled>Sync</button><button data-new-issue aria-expanded="true">New</button><div class="composer"><textarea></textarea></div>';
  document.body.append(host);
  const action = queueKeys(host);
  const toggle = vi.fn();
  host.querySelector<HTMLButtonElement>('[data-new-issue]')!.onclick = toggle;
  try {
    const pressCode = (code: string) => host.dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true }));
    expect(pressCode('KeyS')).toBe(true);
    expect(pressCode('KeyC')).toBe(false);
    await Promise.resolve();
    expect(document.activeElement).toBe(host.querySelector('textarea'));
    expect(toggle).not.toHaveBeenCalled();
  } finally { action.destroy(); host.remove(); }
});

it('keeps modified Enter out of an unavailable feedback form', () => {
  const form = document.createElement('form');
  form.innerHTML = '<textarea></textarea><button type="submit">Send</button>';
  const field = form.querySelector('textarea')!;
  const submit = vi.fn((event: SubmitEvent) => event.preventDefault());
  form.onsubmit = submit;
  document.body.append(form);
  field.addEventListener('keydown', feedbackKey);
  const enter = (init: KeyboardEventInit) => field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true, ...init }));
  try {
    expect(enter({})).toBe(true);
    expect(enter({ ctrlKey: true, shiftKey: true })).toBe(true);
    expect(enter({ ctrlKey: true, altKey: true })).toBe(true);
    expect(enter({ ctrlKey: true, repeat: true })).toBe(true);
    form.querySelector('button')!.disabled = true;
    expect(enter({ metaKey: true })).toBe(true);
    field.remove();
    expect(enter({ ctrlKey: true })).toBe(true);
    expect(submit).not.toHaveBeenCalled();
  } finally { form.remove(); }
});

it('skips disclosure rows and typing, and returns focus from the disclosure on Escape', () => {
  const table = document.createElement('table');
  table.innerHTML = `<tbody>
    <tr><td><button data-row-primary aria-expanded="true">A</button></td></tr>
    <tr><td><button>Detail</button><input value="j"></td></tr>
    <tr hidden><td><button data-row-primary>Hidden</button></td></tr>
    <tr><td><a href="#b" data-row-primary>B</a></td></tr>
  </tbody>`;
  document.body.append(table);
  const action = listKeys(table.tBodies[0]!);
  try {
    const [first, detail] = table.querySelectorAll('button');
    const input = table.querySelector('input')!;
    const last = table.querySelector('a')!;
    const collapse = vi.fn();
    first!.addEventListener('click', collapse);
    key(first!, 'j');
    expect(document.activeElement).toBe(last);
    key(last, 'k');
    expect(document.activeElement).toBe(first);
    input.focus();
    key(input, 'j');
    expect(document.activeElement).toBe(input);
    detail!.focus();
    key(detail!, 'Escape');
    expect(collapse).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(first);
  } finally {
    action.destroy();
    table.remove();
  }
});

it('moves the active tab by orientation and skips disabled and nested tabs', () => {
  const tabs = document.createElement('div');
  tabs.setAttribute('role', 'tablist');
  tabs.innerHTML = `<button role="tab">A</button><button role="tab" disabled>B</button>
    <button role="tab">C</button><input><div role="tablist"><button role="tab">Other</button></div>`;
  document.body.append(tabs);
  const chosen: number[] = [];
  const action = tabKeys(tabs, (index) => chosen.push(index));
  try {
    const [first, , last, nested] = tabs.querySelectorAll('button');
    key(first!, 'ArrowRight');
    expect(document.activeElement).toBe(last);
    key(last!, 'ArrowRight');
    key(first!, 'ArrowLeft');
    tabs.setAttribute('aria-orientation', 'vertical');
    key(last!, 'ArrowLeft');
    key(last!, 'ArrowUp');
    key(first!, 'ArrowDown');
    key(last!, 'Home');
    key(first!, 'End');
    key(nested!, 'Home');
    key(tabs.querySelector('input')!, 'End');
    expect(chosen).toEqual([2, 0, 2, 0, 2, 0, 2]);
    expect(document.activeElement).toBe(last);
  } finally {
    action.destroy();
    tabs.remove();
  }
});

it('labels the actual palette modifier on each platform', () => {
  expect(paletteShortcutLabel(isApplePlatform('MacIntel'))).toBe('⌘K');
  expect(paletteShortcutLabel(isApplePlatform('Win32'))).toBe('Ctrl K');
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
    ['KeyF', 'information'], ['KeyE', 'repositories'], ['KeyJ', 'jobs'], ['KeyA', 'agents'], ['KeyL', 'plugins'],
    ['KeyK', 'skills'], ['KeyM', 'mcp-servers'], ['KeyS', 'settings'],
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

  read(press('KeyG', { key: 'g' }));
  read.cancelPending();
  expect(read.awaitingTarget()).toBe(false);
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

  // Handles null target (non-Element) and non-QWERTY Ctrl+K (key 'k' with another physical code).
  expect(onRead(press('KeyR', { key: 'r', target: null }))).toEqual({ kind: 'scope' });
  expect(onRead(press('KeyV', { key: 'k', ctrlKey: true, target: null }))).toEqual({ kind: 'palette' });
});

it.each([
  ['R', 'on', 'R'],
  ['R', 'modifier', 'Alt R'],
  ['R', 'off', null],
  ['/', 'modifier', 'Alt /'],
] as [('/' | 'R' | 'G' | '?'), ShortcutMode, string | null][])('labels %s in %s mode as %s', (key, mode, expected) => {
  expect(shortcutLabel(key, mode)).toBe(expected);
});

it('moves focus across list rows with J/K, collapses expanded rows on Escape, and ignores inputs and modifiers', () => {
  const ul = document.createElement('ul');
  ul.tabIndex = -1;
  const toggles: ReturnType<typeof vi.fn>[] = [];
  const buttons: HTMLButtonElement[] = [];
  for (let i = 0; i < 3; i++) {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.setAttribute('data-row-primary', '');
    button.textContent = `Row ${i + 1}`;
    const clicked = vi.fn();
    button.addEventListener('click', clicked);
    li.append(button);
    if (i === 1) {
      const input = document.createElement('input');
      li.append(input);
    }
    ul.append(li);
    buttons.push(button);
    toggles.push(clicked);
  }
  document.body.append(ul);
  const action = listKeys(ul);
  try {
    const fire = (target: Element, key: string, init: KeyboardEventInit = {}) =>
      target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));

    // From the list itself, J focuses the first row and K the last.
    ul.focus();
    fire(ul, 'j');
    expect(document.activeElement).toBe(buttons[0]);
    ul.focus();
    fire(ul, 'k');
    expect(document.activeElement).toBe(buttons[2]);
    // At the end, J stays on the last row.
    fire(buttons[2]!, 'j');
    expect(document.activeElement).toBe(buttons[2]);
    // K moves up, stopping at the first row.
    fire(buttons[2]!, 'k');
    expect(document.activeElement).toBe(buttons[1]);
    fire(buttons[1]!, 'k');
    expect(document.activeElement).toBe(buttons[0]);
    fire(buttons[0]!, 'k');
    expect(document.activeElement).toBe(buttons[0]);
    // J moves down to the second row.
    fire(buttons[0]!, 'j');
    expect(document.activeElement).toBe(buttons[1]);

    // Escape collapses an expanded row and focuses its control.
    buttons[1]!.setAttribute('aria-expanded', 'true');
    const input = ul.querySelector('input')!;
    const inner = document.createElement('button');
    buttons[1]!.parentElement!.append(inner);
    inner.focus();
    fire(inner, 'Escape');
    expect(toggles[1]).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(buttons[1]);

    // J typed in an input inside a row, and Alt+J, do nothing.
    input.focus();
    fire(input, 'j');
    expect(document.activeElement).toBe(input);
    buttons[0]!.focus();
    fire(buttons[0]!, 'j', { altKey: true });
    expect(document.activeElement).toBe(buttons[0]);

    // Escape on a row with no expanded disclosure and unrelated keys do nothing.
    fire(buttons[0]!, 'Escape');
    expect(toggles[0]).not.toHaveBeenCalled();
    fire(ul, 'Escape');
    fire(buttons[0]!, 'x');

    // Non-Element event target (Text node) falls back cleanly.
    const textNode = document.createTextNode('label');
    ul.append(textNode);
    textNode.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(buttons[0]);
  } finally {
    action.destroy();
    ul.remove();
  }

  // Empty list ignores keydowns cleanly.
  const empty = document.createElement('ul');
  document.body.append(empty);
  const emptyAction = listKeys(empty);
  try {
    expect(empty.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true }))).toBe(true);
  } finally {
    emptyAction.destroy();
    empty.remove();
  }
});
