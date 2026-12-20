import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runParallelCli } from './run-parallel.mjs';

// A cancelled Vitest worker cannot run its fixture teardown on Windows.
const scratch = mkdtempSync(join(tmpdir(), 'sf-cov-'));
try {
  process.exitCode = await runParallelCli([
    { label: 'server', command: 'vitest run --coverage --testTimeout=15000 --maxWorkers=30%' },
    { label: 'ui', command: 'vitest run --config vitest.ui.config.ts --coverage --testTimeout=15000 --maxWorkers=40%' },
  ], { ...process.env, TMP: scratch, TEMP: scratch, TMPDIR: scratch });
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
}
