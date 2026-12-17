#!/usr/bin/env node
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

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

export async function startPlaywrightWebServer(port, { entry, artifactDir, signal } = {}) {
  signal?.throwIfAborted();
  const serverEntry = entry ?? ensureBuiltArtifacts();
  const origin = `http://127.0.0.1:${port}`;
  const dataDir = mkdtempSync(join(tmpdir(), 'sf-playwright-web-'));

  const childEnv = {
    ...process.env,
    PORT: String(port),
    FACTORY_DATA_DIR: dataDir,
    FACTORY_PUBLIC_ORIGIN: origin,
  };
  delete childEnv['VITEST'];

  const interrupted = new AbortController();
  const timeout = AbortSignal.timeout(30_000);
  const startup = AbortSignal.any([interrupted.signal, timeout, ...(signal ? [signal] : [])]);
  let child;
  let closed;
  let stopping;
  const stop = () => stopping ??= shutdown();
  const interrupt = () => {
    interrupted.abort();
    void stop();
  };

  async function shutdown() {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    try {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        const force = setTimeout(() => child.kill('SIGKILL'), 5_000).unref();
        try {
          await closed;
        } finally {
          clearTimeout(force);
        }
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }

  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    child = fork(import.meta.filename, ['--serve', serverEntry, ...(artifactDir ? [artifactDir] : [])], {
      cwd: repoRoot,
      env: childEnv,
      execArgv: serverEntry.endsWith('.ts') ? ['--import', new URL('./ts-loader.mjs', import.meta.url).href] : [],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    closed = new Promise((done) => child.once('close', done));
    // Only our child can report the result of its own successful listen().
    const [address] = await Promise.race([
      once(child, 'message', { signal: startup }),
      closed.then(() => {
        throw new Error(`Playwright server exited before startup (${child.signalCode ?? child.exitCode}): ${stderr}`);
      }),
    ]);
    if (address !== origin) throw new Error(`Playwright server did not bind ${origin}.`);
    const health = await fetch(`${origin}/healthz`, { signal: startup });
    if (!health.ok) throw new Error(`Playwright server health check failed: ${health.status}.`);
    return { dataDir, origin, child, stop };
  } catch (error) {
    await stop();
    if (timeout.aborted) throw new Error(`Timed out waiting for ${origin}/healthz.`, { cause: error });
    throw error;
  }
}

export default async function setupPlaywrightWebServer() {
  const { stop } = await startPlaywrightWebServer(Number(process.env['FACTORY_PLAYWRIGHT_PORT']));
  return stop;
}

if (import.meta.main && process.send && process.argv[2] === '--serve') {
  const { runCli } = await import(pathToFileURL(process.argv[3]).href);
  const server = await runCli(process.env, [], process.argv[4]);
  if (server) process.send(server.address);
} else if (import.meta.main) {
  const port = Number(process.argv[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    process.stderr.write('Usage: node scripts/playwright-webserver.mjs <port>\n');
    process.exit(2);
  }
  const handle = await startPlaywrightWebServer(port);
  handle.child.once('close', async (code, signal) => {
    await handle.stop();
    process.exitCode = code ?? (signal === 'SIGTERM' ? 0 : 1);
  });
}
