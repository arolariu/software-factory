import { mount, unmount } from 'svelte';
import { expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import MarkdownField from './components/MarkdownField.svelte';
import { applyMarkdownKeydown, applyMarkdownUrlPaste } from './markdown-shortcuts.js';

it.each([
  ['b', 'docs', '**docs**'], ['i', 'docs', '*docs*'], ['k', 'docs', '[docs](url)'],
  ['Enter', '- [x] Done', '- [x] Done\n- [ ] '], ['Enter', '  9. Nine', '  9. Nine\n  10. '],
  ['Enter', '* ', ''], ['Enter', 'Intro\n- item', 'Intro\n- item\n- '],
  ['Enter', '```\n- code\n```\n- item', '```\n- code\n```\n- item\n- '],
  ['Enter', '- parent\n    - child', '- parent\n    - child\n    - '],
])('edits the current selection or list with %s on %s', (key, value, expected) => {
  const field = document.createElement('textarea');
  field.value = value;
  if (key !== 'Enter') field.select();
  const event = new KeyboardEvent('keydown', { key, metaKey: key !== 'Enter', cancelable: true });
  let result = '';
  expect(applyMarkdownKeydown(event, field, (next) => { result = next; })).toBe(true);
  expect(event.defaultPrevented).toBe(true);
  expect(result).toBe(expected);
  expect(field.value).toBe(expected);
});

it.each([
  ['a fenced block with a closing fence after the caret', '```txt\n- literal code', '\n```'],
  ['an open tilde fence', '~~~~\n~~~\n1. literal', ''],
  ['indented code', 'Example:\n\n    - literal', ''],
  ['tab-indented code with an empty marker', '\t* ', ''],
  ['a fence nested in a list', '- Example\n\n  ```\n  - literal', '\n  ```'],
  ['indented code nested in a list', '- Example\n\n      + literal', ''],
])('leaves Enter native inside %s', (_, before, after) => {
  const field = document.createElement('textarea');
  field.value = before + after;
  field.setSelectionRange(before.length, before.length);
  const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true });
  expect(applyMarkdownKeydown(event, field, () => {})).toBe(false);
  expect(event.defaultPrevented).toBe(false);
  expect(field.value).toBe(before + after);
});

it('keeps formatting and URL paste in the browser undo history of the Markdown field', async () => {
  const target = document.body.appendChild(document.createElement('div'));
  const app = mount(MarkdownField, { target, props: {
    id: 'edit', label: 'Description', value: 'Read docs', disabled: false, onSubmit: () => {},
  } });
  try {
    const field = target.querySelector('textarea')!;
    field.focus();
    field.setSelectionRange(5, 9);
    await userEvent.keyboard('{Control>}b{/Control}');
    expect(field.value).toBe('Read **docs**');
    await userEvent.keyboard('{Control>}z{/Control}');
    expect(field.value).toBe('Read docs');
    field.setSelectionRange(5, 9);
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', 'https://example.org/docs');
    field.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    expect(field.value).toBe('Read [docs](https://example.org/docs)');
    await userEvent.keyboard('{Control>}z{/Control}');
    expect(field.value).toBe('Read docs');
  } finally { await unmount(app); target.remove(); }
});

it('lets the owner undo exiting an empty list item', async () => {
  const field = document.body.appendChild(document.createElement('textarea'));
  try {
    field.value = '- first\n- ';
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
    applyMarkdownKeydown(new KeyboardEvent('keydown', { key: 'Enter' }), field, () => {});
    expect(field.value).toBe('- first\n');
    await userEvent.keyboard('{Control>}z{/Control}');
    expect(field.value).toBe('- first\n- ');
  } finally { field.remove(); }
});

it('uses an HTTP URL as a selected label link but leaves ordinary paste and IME Enter alone', () => {
  const field = document.createElement('textarea');
  field.value = 'docs';
  field.select();
  const paste = (text: string) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', text);
    return applyMarkdownUrlPaste(new ClipboardEvent('paste', { clipboardData }), field, () => {});
  };
  expect(paste('plain text')).toBe(false);
  expect(paste('https://example.com')).toBe(true);
  expect(field.value).toBe('[docs](https://example.com)');
  field.value = '- task';
  expect(applyMarkdownKeydown(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true }), field, () => {})).toBe(false);
});

it('pastes a URL into the selected Ctrl+K destination instead of nesting another link', () => {
  const field = document.createElement('textarea');
  field.value = 'Read docs';
  field.setSelectionRange(5, 9);
  applyMarkdownKeydown(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }), field, () => {});
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', 'https://example.org/page(2)');
  const paste = new ClipboardEvent('paste', { clipboardData, cancelable: true });
  let draft = '';
  applyMarkdownUrlPaste(paste, field, (next) => { draft = next; });
  expect(paste.defaultPrevented).toBe(true);
  expect(draft).toBe('Read [docs](https://example.org/page%282%29)');
  expect(field.value).toBe(draft);
});

it('places the caret in an empty link and refuses an over-limit expansion without losing the selection', () => {
  const field = document.createElement('textarea');
  field.maxLength = 10;
  const key = (key: string) => new KeyboardEvent('keydown', { key, ctrlKey: true, cancelable: true });
  expect(applyMarkdownKeydown(key('k'), field, () => {})).toBe(true);
  expect(field.value).toBe('[](url)');
  expect([field.selectionStart, field.selectionEnd]).toEqual([1, 1]);
  field.select();
  const bold = key('b');
  expect(applyMarkdownKeydown(bold, field, () => {})).toBe(true);
  expect(bold.defaultPrevented).toBe(true);
  expect(field.value).toBe('[](url)');
  expect(field.validationMessage).toMatch(/exceeds/);
  expect(applyMarkdownKeydown(key('i'), field, () => {})).toBe(true);
  expect(field.value).toBe('*[](url)*');
  expect(field.validationMessage).toBe('');
});

it('leaves ordinary line breaks and selections to the browser, exiting a list only on an empty item', () => {
  const field = document.createElement('textarea');
  const enter = () => applyMarkdownKeydown(new KeyboardEvent('keydown', { key: 'Enter' }), field, () => {});
  field.value = 'Paragraph';
  expect(enter()).toBe(false);
  field.value = '- item';
  field.setSelectionRange(2, 4);
  expect(enter()).toBe(false);
  field.setSelectionRange(2, 2);
  expect(enter()).toBe(false);
  field.value = '- \nNext paragraph';
  field.setSelectionRange(2, 2);
  expect(enter()).toBe(true);
  expect(field.value).toBe('\nNext paragraph');
});
