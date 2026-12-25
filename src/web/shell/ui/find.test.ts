import { afterEach, beforeEach, expect, it } from 'vitest';
import { findMatches, MAX_MATCHES } from './find.js';

let root: HTMLElement;
beforeEach(() => {
  root = document.createElement('main');
  document.body.append(root);
});
afterEach(() => root.remove());

const found = (query: string) => findMatches(root, query).map(String);

it('finds visible text, ignoring case, across elements', () => {
  root.innerHTML = '<p>Fix <b>login</b> timeout</p><p hidden>login</p><p>LOGIN</p>';
  expect(found('login')).toEqual(['login', 'LOGIN']);
  expect(found('fix login')).toEqual(['Fix login']);
  expect(found('')).toEqual([]);
  expect(found('  ')).toEqual([]);
});

it('reads the text as it shows, not as it was written', () => {
  root.innerHTML = '<p>Fix\n      the   login</p><p>one<br>two</p>';
  expect(found('fix the login')).toHaveLength(1);
  expect(found('one two')).toHaveLength(1);
});

it('never joins what stands apart', () => {
  root.innerHTML = '<div>time<p>out</p>time</div><table><tr><td>a</td><td>b</td></tr></table>';
  expect(found('timeout')).toEqual([]);
  expect(found('outtime')).toEqual([]);
  expect(found('ab')).toEqual([]);
  expect(found('time')).toEqual(['time', 'time']);
});

it('leaves out what nobody sees', () => {
  root.innerHTML = '<style>.login {}</style><textarea>login</textarea><details><summary>More</summary>login</details>' +
    '<p style="visibility: hidden">login</p><svg><title>login</title></svg><button>Login</button>';
  expect(found('login')).toEqual(['Login']);
});

it('takes every character as it is', () => {
  root.innerHTML = '<p>a.b (c) [d] \\w $1 ^x| 100% İstanbul</p>';
  for (const query of ['a.b', '(c)', '[d]', '\\w', '$1', '^x|', '100%', 'İstanbul']) expect(found(query)).toEqual([query]);
  expect(found('a?b')).toEqual([]);
});

it('stops when there are too many', () => {
  root.textContent = 'a '.repeat(MAX_MATCHES + 5);
  expect(findMatches(root, 'a')).toHaveLength(MAX_MATCHES);
});