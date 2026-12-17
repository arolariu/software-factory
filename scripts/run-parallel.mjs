#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { delimiter, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

function withLocalBinPath(baseEnv, cwd) {
  const env = { ...baseEnv };
  const binDir = resolve(cwd, 'node_modules', '.bin');
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  const existing = env[pathKey];
  env[pathKey] = existing ? `${binDir}${delimiter}${existing}` : binDir;
  return env;
}

function terminateChildTree(child) {
  if (child.exitCode !== null || child.pid === undefined) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
  }
  child.stdout?.destroy();
  child.stderr?.destroy();
}

export function parseTaskSpecs(argv) {
  const tasks = [];
  for (const raw of argv) {
    const eq = raw.indexOf('=');
    if (eq <= 0 || eq === raw.length - 1) {
      throw new Error(`Invalid task specification "${raw}" (expected "<label>=<command>").`);
    }
    tasks.push({
      label: raw.slice(0, eq).trim(),
      command: raw.slice(eq + 1).trim(),
    });
  }
  if (tasks.length === 0) {
    throw new Error('Expected at least one "<label>=<command>" argument.');
  }
  return tasks;
}

export async function runParallelTasks(tasks, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = withLocalBinPath(options.env ?? process.env, cwd);
  const write = options.write ?? ((chunk) => process.stdout.write(chunk));
  const spawnChild = options.spawnFn ?? spawn;
  const signal = options.signal;

  const children = new Set();
  let firstFailureCode = 0;
  let aborted = false;

  const stopAll = () => {
    aborted = true;
    for (const child of children) {
      terminateChildTree(child);
    }
  };

  const onAbort = () => {
    if (firstFailureCode === 0) firstFailureCode = 130;
    stopAll();
  };

  if (signal?.aborted) {
    onAbort();
    return { exitCode: firstFailureCode };
  }
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const runs = tasks.map(
      ({ label, command }) =>
        new Promise((resolveTask) => {
          const startedAt = performance.now();
          const chunks = [];
          const child = spawnChild(command, {
            cwd,
            env,
            shell: true,
            detached: process.platform !== 'win32',
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          });
          children.add(child);

          child.stdout?.setEncoding('utf8');
          child.stderr?.setEncoding('utf8');
          child.stdout?.on('data', (chunk) => chunks.push(chunk));
          child.stderr?.on('data', (chunk) => chunks.push(chunk));

          let settled = false;
          const finish = (code) => {
            if (settled) return;
            settled = true;
            children.delete(child);
            const elapsedSec = ((performance.now() - startedAt) / 1_000).toFixed(2);
            const body = chunks.join('');
            const suffix = body.length === 0 ? '' : body.endsWith('\n') ? body : `${body}\n`;
            if (!aborted || code !== 0) {
              write(`=== [${label}] (${elapsedSec}s) ===\n${suffix}`);
            }
            if (code !== 0 && firstFailureCode === 0) {
              firstFailureCode = code;
              stopAll();
            }
            resolveTask(code);
          };

          child.on('error', (err) => {
            chunks.push(`${err.message}\n`);
            finish(1);
          });
          child.on('close', (code, termSignal) => {
            if (code === null && !aborted && termSignal) {
              chunks.push(`Process terminated by signal ${termSignal}\n`);
            }
            finish(code ?? 1);
          });
        }),
    );

    await Promise.all(runs);
    return { exitCode: firstFailureCode };
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

const isMain =
  process.argv[1] !== undefined &&
  (() => {
    try {
      return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
    } catch {
      return false;
    }
  })();

async function main() {
  let tasks;
  try {
    tasks = parseTaskSpecs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
  const controller = new AbortController();
  let signalExitCode = 0;
  const onSigInt = () => {
    signalExitCode = 130;
    controller.abort();
  };
  const onSigTerm = () => {
    signalExitCode = 143;
    controller.abort();
  };
  process.once('SIGINT', onSigInt);
  process.once('SIGTERM', onSigTerm);
  const { exitCode } = await runParallelTasks(tasks, { signal: controller.signal });
  process.off('SIGINT', onSigInt);
  process.off('SIGTERM', onSigTerm);
  return signalExitCode || exitCode;
}

if (isMain) process.exitCode = await main();
