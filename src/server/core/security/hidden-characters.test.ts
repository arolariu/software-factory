import { expect, it } from 'vitest';
import { countHiddenCharacters } from './hidden-characters.js';

it('counts every invisible and bidirectional-control character once, astral ones included', () => {
  const hidden = [
    '\u00AD', '\u061C', '\u115F', '\u1160', '\u17B4', '\u17B5', '\u180B', '\u180E', '\u200B', '\u200F',
    '\u202A', '\u202E', '\u2060', '\u2064', '\u2066', '\u2069', '\u3164', '\uFE00', '\uFE0F', '\uFEFF',
    '\uFFA0', '\u{E0000}', '\u{E007F}', '\u{E0100}', '\u{E01EF}',
  ];
  expect(countHiddenCharacters(hidden.join('x'))).toBe(hidden.length);
  // Repeated invocations stay stateless.
  expect(countHiddenCharacters(hidden.join('x'))).toBe(hidden.length);
});

it('counts a byte order mark wherever it appears', () => {
  expect(countHiddenCharacters('\uFEFF---\nname: a\uFEFF')).toBe(2);
});

it('ignores visible text, including neighbors of the hidden ranges', () => {
  expect(countHiddenCharacters('')).toBe(0);
  expect(countHiddenCharacters('Plain text, café, \u2065\u2070\u{E0080}\u{E01F0} and \u{1F600}')).toBe(0);
});
