import { expect, it } from 'vitest';
import { isNewer } from './version.js';

it('compares numerically, so 0.10.0 is newer than 0.9.9', () => {
  expect(isNewer('0.4.0', '0.3.1')).toBe(true);
  expect(isNewer('0.10.0', '0.9.9')).toBe(true);
  expect(isNewer('1.0.0', '0.99.99')).toBe(true);
  expect(isNewer('0.3.2', '0.3.1')).toBe(true);
  expect(isNewer('123456789012345678901.0.0', '123456789012345678900.9.9')).toBe(true);
});

it('is false for an equal or an older version', () => {
  expect(isNewer('0.3.1', '0.3.1')).toBe(false);
  expect(isNewer('0.3.1', '0.4.0')).toBe(false);
  expect(isNewer('0.9.9', '0.10.0')).toBe(false);
  expect(isNewer('0.3.0', '0.3.1')).toBe(false);
});
