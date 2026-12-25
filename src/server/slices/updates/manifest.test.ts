import { expect, it } from 'vitest';
import { MAX_MANIFEST_BYTES } from './constants.js';
import { readManifest } from './manifest.js';

it('reads the version and nothing else from the update file', () => {
  expect(readManifest('{"version":"0.4.0","notes":"x","platforms":{}}')).toEqual({ version: '0.4.0' });
  expect(readManifest('{"version":"v0.4.0"}')).toEqual({ version: '0.4.0' });
});

it.each([
  ['a version with two numbers', '{"version":"0.4"}'],
  ['a pre-release', '{"version":"0.4.0-rc1"}'],
  ['a leading zero', '{"version":"01.2.3"}'],
  ['two leading v', '{"version":"vv0.4.0"}'],
  ['a number', '{"version":4}'],
  ['no version', '{"notes":"x"}'],
  ['an array', '[]'],
  ['null', 'null'],
  ['text that is not JSON', 'not json'],
  ['an empty body', ''],
  ['more than the limit', JSON.stringify({ version: '0.4.0', notes: 'x'.repeat(MAX_MANIFEST_BYTES) })],
])('refuses %s', (_name, text) => {
  expect(readManifest(text)).toBeNull();
});

it('counts the limit in bytes, not characters', () => {
  const wide = JSON.stringify({ version: '0.4.0', notes: 'é'.repeat(MAX_MANIFEST_BYTES / 2) });
  expect(wide.length).toBeLessThan(MAX_MANIFEST_BYTES);
  expect(readManifest(wide)).toBeNull();
});
