import { Lexer } from 'marked';

type SetValue = (next: string) => void;

function replace(event: Event, field: HTMLTextAreaElement, setValue: SetValue, start: number,
  end: number, text: string, caret: number, length = 0) {
  event.preventDefault();
  if (field.maxLength >= 0 && field.value.length - (end - start) + text.length > field.maxLength) {
    field.setCustomValidity('This edit exceeds the description limit.');
    field.reportValidity();
    field.addEventListener('input', () => field.setCustomValidity(''), { once: true });
    return true;
  }
  field.setCustomValidity('');
  field.setSelectionRange(start, end);
  // Only native editing commands add a textarea replacement to the browser's undo stack.
  const doc = field.ownerDocument;
  if (doc.activeElement !== field || !doc.execCommand?.('insertText', false, text)) {
    field.setRangeText(text, start, end, 'end');
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }
  setValue(field.value);
  field.setSelectionRange(start + caret, start + caret + length);
  return true;
}

function inCodeBlock(beforeCaret: string): boolean {
  // List indentation can introduce either a nested list or a literal code block.
  let block = new Lexer().blockTokens(beforeCaret).at(-1);
  while (block?.type === 'list') block = block.items.at(-1)?.tokens.at(-1);
  return block?.type === 'code';
}

/** Keep formatting shortcuts local to Markdown; plain Enter continues a list, not a submission. */
export function applyMarkdownKeydown(event: KeyboardEvent, field: HTMLTextAreaElement, setValue: SetValue): boolean {
  if (field.disabled || field.readOnly || event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return false;
  const { value, selectionStart: start, selectionEnd: end } = field;
  const selected = value.slice(start, end);
  if (event.ctrlKey || event.metaKey) {
    const key = event.key.toLowerCase();
    if (key === 'k') return replace(event, field, setValue, start, end, `[${selected}](url)`, selected ? selected.length + 3 : 1, selected ? 3 : 0);
    if (key !== 'b' && key !== 'i') return false;
    const mark = key === 'b' ? '**' : '*';
    return replace(event, field, setValue, start, end, mark + selected + mark, mark.length, selected.length);
  }
  if (event.key !== 'Enter' || start !== end) return false;
  const lineStart = value.lastIndexOf('\n', start - 1) + 1;
  const match = /^([ \t]*)([-*+]|\d{1,9}\.)[ \t]+(\[[ xX]\][ \t]+)?(.*)$/.exec(value.slice(lineStart, start));
  if (!match || inCodeBlock(value.slice(0, start))) return false;
  if (!match[4]?.trim()) {
    if (end < value.length && value[end] !== '\n') return false;
    return replace(event, field, setValue, lineStart, end, '', 0);
  }
  const marker = match[2]!;
  const next = marker.endsWith('.') ? `${Number.parseInt(marker, 10) + 1}.` : marker;
  const prefix = `\n${match[1]}${next} ${match[3] ? '[ ] ' : ''}`;
  return replace(event, field, setValue, start, end, prefix, prefix.length);
}

/** Paste a URL over a selected label without intercepting files or ordinary text. */
export function applyMarkdownUrlPaste(event: ClipboardEvent, field: HTMLTextAreaElement, setValue: SetValue): boolean {
  const text = event.clipboardData?.getData('text/plain').trim();
  const { selectionStart: start, selectionEnd: end } = field;
  const selected = field.value.slice(start, end);
  if (field.disabled || field.readOnly || event.defaultPrevented || event.clipboardData?.files.length ||
    !text || !/^https?:\/\/\S+$/i.test(text) || !URL.canParse(text) || !selected.trim() || /^https?:\/\//i.test(selected)) return false;
  const url = text.replaceAll('(', '%28').replaceAll(')', '%29');
  const destination = field.value.slice(start - 2, start) === '](' && field.value[end] === ')';
  const link = destination ? url : `[${selected.replace(/[[\]\\]/g, '\\$&')}](${url})`;
  return replace(event, field, setValue, start, end, link, link.length);
}
