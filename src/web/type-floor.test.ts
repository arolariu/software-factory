import { expect, it } from 'vitest';

const sources = import.meta.glob(['./**/*.svelte', './**/*.css'],
  { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const allowed = /^(inherit|var\(--text-[a-z]+\)(\/[\d.]+ var\(--(font-ui|mono)\))?)$/;

it('sizes every font with the type scale, so no text renders below 12px', () => {
  expect(Object.keys(sources)).toEqual(expect.arrayContaining(['./portal.css', './shell/AppShell.svelte', './slices/runs/components/RunView.svelte']));
  const offenders = Object.entries(sources).flatMap(([file, css]) => [...css.matchAll(/\bfont(?:-size)?:\s*([^;}]+)/g)]
    .filter(([, value = '']) => !allowed.test(value.trim())).map(([declaration]) => `${file}: ${declaration}`));
  expect(offenders).toEqual([]);
});
