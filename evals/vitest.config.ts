import { defineConfig } from 'vitest/config';

export default defineConfig({
  tsconfig: './tsconfig.test.json',
  test: {
    pool: 'forks',
    maxWorkers: 1,
    include: ['evals/**/*.test.ts'],
    exclude: ['evals/reports/**'],
    testTimeout: 180_000,
    hookTimeout: 30_000,
  },
});
