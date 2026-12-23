import { expect, it } from 'vitest';

const sources = import.meta.glob(['./**/*.svelte', './**/*.css'],
  { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const allowed = /^(inherit|var\(--text-[a-z]+\)(\/[\d.]+ var\(--(font-ui|mono)\))?)$/;

it('sizes every font with the type scale, so no text renders below 12px', () => {
  expect(Object.keys(sources)).toEqual(expect.arrayContaining(['./portal.css', './shell/AppShell.svelte', './slices/runs/RunDetailPage.svelte']));
  const offenders = Object.entries(sources).flatMap(([file, css]) => [...css.matchAll(/\bfont(?:-size)?:\s*([^;}]+)/g)]
    .filter(([, value = '']) => !allowed.test(value.trim())).map(([declaration]) => `${file}: ${declaration}`));
  expect(offenders).toEqual([]);
});

it('measures text with the same font on every machine', ({ onTestFinished }) => {
  const sample = document.createElement('span');
  sample.textContent = 'Handle import pagination for PR';
  sample.style.cssText = "position: absolute; white-space: nowrap; font: 600 13px 'Segoe UI'";
  document.body.append(sample);
  onTestFinished(() => sample.remove());
  // Selawik's width. Segoe UI itself is 193.0 px, so an installed copy can't hide a missing test font.
  expect(sample.getBoundingClientRect().width).toBeCloseTo(195.9, 0);
});
