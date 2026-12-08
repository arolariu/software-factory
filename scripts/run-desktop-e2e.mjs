import {
  mkdirSync,
  mkdtempSync,
  rmSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const repo = fileURLToPath(new URL('..', import.meta.url));
const taskParent = resolve(repo, '.desktop-e2e-tasks');
mkdirSync(taskParent, { mode: 0o700, recursive: true });
const taskRoot = mkdtempSync(resolve(taskParent, 'run-'));
const result = spawnSync(
  process.execPath,
  [
    resolve(repo, 'node_modules/@wdio/cli/bin/wdio.js'),
    'run',
    resolve(repo, 'tests/desktop/wdio.conf.ts'),
    ...process.argv.slice(2),
  ],
  {
    cwd: repo,
    env: {
      ...process.env,
      FACTORY_DESKTOP_E2E_TASK_ROOT: taskRoot,
    },
    stdio: 'inherit',
  },
);

rmSync(taskRoot, {
  force: true,
  maxRetries: 20,
  recursive: true,
  retryDelay: 250,
});

if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
