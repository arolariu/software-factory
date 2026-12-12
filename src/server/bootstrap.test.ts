import { expect, it, vi } from 'vitest';

const order = vi.hoisted(() => [] as string[]);

vi.mock('./telemetry/sdk.js', () => ({
  startBackendTelemetry: () => {
    order.push('telemetry');
    return { config: {}, shutdown: async () => undefined };
  },
}));

vi.mock('./build-app.js', () => {
  order.push('build-app');
  return { buildApp: vi.fn() };
});

it('initializes telemetry before evaluating the application modules', async () => {
  await import('./main.js');
  expect(order.slice(0, 2)).toEqual(['telemetry', 'build-app']);
});
