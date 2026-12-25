import { expect, it } from 'vitest';
import { ANALYTICS_TIME_WINDOWS } from './time-windows.js';

it('keeps all Overview windows in their existing order', () => {
  expect(ANALYTICS_TIME_WINDOWS.map(({ id }) => id)).toEqual([
    '1h', '3h', '6h', '24h', '3d', '7d', '14d', '30d', '3m', '6m', '1y', '3y', '10y',
  ]);
  expect(ANALYTICS_TIME_WINDOWS.find(({ id }) => id === '7d')).toMatchObject({ label: 'Last 7 days', windowMs: 7 * 86_400_000, days: 7 });
});
