import { expect, it } from 'vitest';
import './portal.css';

const token = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

it('wraps prose without changing code whitespace and opts in to extra row space', () => {
  const shell = document.createElement('div');
  shell.className = 'shell';
  shell.innerHTML = '<h2>Title</h2><p>Notice</p><pre>Source</pre><ul class="compact-list"><li class="chip">123</li></ul>';
  document.body.append(shell);
  try {
    const style = (selector: string) => getComputedStyle(shell.querySelector(selector)!);
    expect(style('h2').textWrapStyle).toBe('balance');
    expect(style('p').textWrapStyle).toBe('pretty');
    expect(style('pre').whiteSpace).toBe('pre');
    const scroller = shell.querySelector('pre')!;
    scroller.style.cssText = 'max-width: 120px; overflow: auto';
    scroller.textContent = 'column'.repeat(50);
    expect(scroller.scrollWidth).toBeGreaterThan(scroller.clientWidth);
    expect(style('pre').scrollbarWidth).toBe('auto');
    expect(style('li').fontVariantNumeric).toBe('tabular-nums');
    const compact = shell.querySelector('li')!.clientHeight;
    shell.dataset['density'] = 'comfortable';
    expect(shell.querySelector('li')!.clientHeight).toBeGreaterThan(compact);
  } finally { shell.remove(); }
});

function luminance(hex: string) {
  const digits = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(hex)?.[1];
  if (!digits) throw new Error(`Expected #rgb or #rrggbb, received "${hex}"`);
  const rrggbb = digits.length === 3 ? [...digits].map((digit) => digit + digit).join('') : digits;
  const channel = (offset: number) => {
    const c = Number.parseInt(rrggbb.slice(offset, offset + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
}

function contrast(a: string, b: string) {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

it('uses the recorded Production Proof values instead of the shipped drift', () => {
  expect(['--action', '--canvas', '--ink', '--line', '--stroke'].map(token))
    .toEqual(['#413a9d', '#f7f8fd', '#242949', '#d4d7e8', '#8387a8']);
});

it('raw status and keyboard focus remain legible', () => {
  expect(contrast(token('--log-muted'), token('--log-bg'))).toBeGreaterThanOrEqual(4.5);
  expect(contrast(token('--log-focus'), token('--log-bg'))).toBeGreaterThanOrEqual(3);
});

it.each([
  ['--amber-ink', '--amber-fill'], ['--blue-ink', '--blue-fill'], ['--green-ink', '--green-fill'],
  ['--slate-ink', '--slate-fill'], ['--red-ink', '--red-fill'], ['--ink', '--canvas'], ['--muted', '--surface'],
  ['--muted', '--quiet'], ['--muted', '--rail'], ['--muted', '--selection'], ['--action-hover', '--selection'],
  ['--link', '--surface'], ['--surface', '--action'], ['--green-ink', '--surface'], ['--slate-ink', '--surface'],
])('%s on %s reaches 4.5:1', (ink, fill) => {
  expect(contrast(token(ink), token(fill))).toBeGreaterThanOrEqual(4.5);
});

it.each(['--amber-mark', '--blue-mark', '--green-mark', '--slate-mark', '--red-mark',
  '--chart-1', '--chart-2', '--chart-3', '--chart-4', '--stroke'])('%s reaches 3:1 on the record surface', (mark) => {
  expect(contrast(token(mark), token('--surface'))).toBeGreaterThanOrEqual(3);
});

it('keeps the question and danger names as aliases of the status hues', () => {
  expect(['--question', '--question-surface', '--danger', '--danger-surface'].map(token))
    .toEqual(['--amber-ink', '--amber-fill', '--red-ink', '--red-fill'].map(token));
});
