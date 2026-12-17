import { expect, it } from 'vitest';
import { applyMarkdownKeydown, applyMarkdownUrlPaste } from './markdown-shortcuts.js';

it.each([
  ['b', 'docs', '**docs**'], ['i', 'docs', '*docs*'], ['k', 'docs', '[docs](url)'],
  ['Enter', '- [x] Done', '- [x] Done\n- [ ] '], ['Enter', '  9. Nine', '  9. Nine\n  10. '],
  ['Enter', '* ', ''], ['Enter', 'Intro\n- item', 'Intro\n- item\n- '],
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
