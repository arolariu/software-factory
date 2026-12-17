#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';

const repoRoot = resolve(import.meta.dirname, '..');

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
  const build = spawnSync('npm run build', {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: true,
    timeout: 90_000,
    windowsHide: true,
  });
  if (build.error) throw build.error;
  if (build.status !== 0) {
    throw new Error(`npm run build failed with exit code ${build.status ?? 1}.`);
  }
  return serverEntry;
}

export async function startPlaywrightWebServer(port, serverArgs = [ensureBuiltArtifacts()]) {
  // A successful health check alone cannot distinguish another instance on this port.
  const probe = createServer().listen(port, '127.0.0.1');
  await once(probe, 'listening');
  await new Promise((done, reject) => probe.close((error) => error ? reject(error) : done()));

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
  const child = spawn(process.execPath, serverArgs, {
    cwd: repoRoot,
    env: childEnv,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk) => stderrChunks.push(chunk));

  const running = () => child.exitCode === null && child.signalCode === null;
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    if (running()) {
      const exited = new Promise((resolveDone) => child.once('close', () => resolveDone()));
      child.kill('SIGTERM');
      await Promise.race([exited, delay(5_000, undefined, { ref: false })]);
      if (running() && child.pid !== undefined) {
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
      if (!running()) {
        throw new Error(
          `Playwright webServer exited early (${child.signalCode ?? child.exitCode}): ${stderrChunks.join('')}`,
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

export default async function setupPlaywrightWebServer() {
  const { stop } = await startPlaywrightWebServer(Number(process.env['FACTORY_PLAYWRIGHT_PORT']));
  return stop;
}

if (import.meta.main) {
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
