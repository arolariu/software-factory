import { mount, unmount } from 'svelte';
import { expect, it } from 'vitest';
import HighlightText from './HighlightText.svelte';

it.each(['[unclosed', '(a+)+', '\\', '<b>', 'A.B'])('highlights literal %s without interpreting code or markup', async (query) => {
  const target = document.createElement('div');
  const text = `${query} | ${query.toLowerCase()}`;
  const app = mount(HighlightText, { target, props: { text, query } });
  expect(target.textContent).toBe(text);
  expect(target.querySelectorAll('mark')).toHaveLength(2);
  expect(target.querySelector('b')).toBeNull();
  await unmount(app);
});
