#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..');

export function hasCompleteDistArtifacts(rootDir = repoRoot) {
  const serverEntry = resolve(rootDir, 'dist', 'server', 'main.js');
  const webIndex = resolve(rootDir, 'dist', 'web', 'index.html');
  const webAssets = resolve(rootDir, 'dist', 'web', 'assets');
  const buildJson = resolve(rootDir, 'dist', 'build.json');
  if (!existsSync(serverEntry) || !existsSync(webIndex) || !existsSync(buildJson) || !existsSync(webAssets)) {
    return false;
  }
  try {
    return statSync(webAssets).isDirectory();
  } catch {
    return false;
  }
}

function ensureBuiltArtifacts() {
  const serverEntry = resolve(repoRoot, 'dist', 'server', 'main.js');
  if (hasCompleteDistArtifacts(repoRoot)) {
    return serverEntry;
  }
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const build = spawnSync(npmCmd, ['run', 'build'], {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    windowsHide: true,
  });
  if (build.status !== 0) {
    throw new Error(`npm run build failed with exit code ${build.status ?? 1}.`);
  }
  return serverEntry;
}

export async function startPlaywrightWebServer(port) {
  const serverEntry = ensureBuiltArtifacts();
  const origin = `http://127.0.0.1:${port}`;
  const dataDir = mkdtempSync(join(tmpdir(), 'sf-playwright-web-'));

  const childEnv = {
    ...process.env,
    PORT: String(port),
    FACTORY_DATA_DIR: dataDir,
    FACTORY_PUBLIC_ORIGIN: origin,
  };
  delete childEnv['VITEST'];

  const stderrChunks = [];
  const child = spawn(process.execPath, [serverEntry], {
    cwd: repoRoot,
    env: childEnv,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk) => stderrChunks.push(chunk));

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    if (child.exitCode === null) {
      const exited = new Promise((resolveDone) => child.once('close', () => resolveDone()));
      child.kill('SIGTERM');
      await Promise.race([exited, delay(5_000)]);
      if (child.exitCode === null && child.pid !== undefined) {
        if (process.platform === 'win32') {
          spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          });
        } else {
          child.kill('SIGKILL');
        }
      }
    }
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };

  try {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(
          `Playwright webServer exited early with code ${child.exitCode}: ${stderrChunks.join('')}`,
        );
      }
      try {
        const res = await fetch(`${origin}/healthz`);
        if (res.ok) {
          return { dataDir, origin, child, stop };
        }
      } catch {
        // Still starting.
      }
      await delay(50);
    }
    throw new Error(`Timed out waiting for ${origin}/healthz.`);
  } catch (error) {
    await stop();
    throw error;
  }
}

const selfPath = fileURLToPath(import.meta.url);
const isMain =
  process.argv[1] !== undefined &&
  (() => {
    try {
      return realpathSync(resolve(process.argv[1])) === realpathSync(selfPath);
    } catch {
      return false;
    }
  })();

if (isMain) {
  const port = Number(process.argv[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    process.stderr.write('Usage: node scripts/playwright-webserver.mjs <port>\n');
    process.exit(2);
  }
  const handle = await startPlaywrightWebServer(port);
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await handle.stop();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
  handle.child.once('close', (code) => {
    if (shuttingDown) return;
    rmSync(handle.dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    process.exit(code ?? 1);
  });
}
