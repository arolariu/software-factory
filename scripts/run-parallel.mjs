#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { delimiter, resolve } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const groupGraceMs = 1_000;

function withLocalBinPath(baseEnv, cwd) {
  const env = { ...baseEnv };
  const binDir = resolve(cwd, 'node_modules', '.bin');
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  const existing = env[pathKey];
  env[pathKey] = existing ? `${binDir}${delimiter}${existing}` : binDir;
  return env;
}

function signalGroup(pid, signal) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    return process.kill(-pid, signal);
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (signal === 0 && error.code === 'EPERM') return true;
    throw error;
  }
}

async function waitForGroupExit(pid) {
  const deadline = performance.now() + groupGraceMs;
  while (signalGroup(pid, 0)) {
    if (performance.now() >= deadline) return false;
    await delay(25);
  }
  return true;
}

async function terminateChildTree(child) {
  const { pid } = child;
  try {
    if (process.platform === 'win32') {
      if (child.exitCode !== null || pid === undefined) return;
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else if (signalGroup(pid, 'SIGTERM') && !(await waitForGroupExit(pid))) {
      // The detached shell can exit before the rest of its process group.
      if (signalGroup(pid, 'SIGKILL') && !(await waitForGroupExit(pid))) {
        throw new Error(`Process group ${pid} still present after SIGKILL.`);
      }
    }
  } finally {
    child.stdout?.destroy();
    child.stderr?.destroy();
  }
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
  let cleanup = Promise.resolve([]);

  const stopAll = () => {
    if (aborted) return;
    aborted = true;
    cleanup = Promise.allSettled(Array.from(children, terminateChildTree));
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
            // A background command can outlive both its shell and the shell's pipes.
            if (aborted || process.platform === 'win32' || !signalGroup(child.pid, 0)) {
              children.delete(child);
            }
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
    for (const result of await cleanup) {
      if (result.status === 'rejected') write(`Task cleanup failed: ${result.reason.message}\n`);
    }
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
  return runParallelCli(tasks);
}

export async function runParallelCli(tasks, env = process.env) {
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
  try {
    const { exitCode } = await runParallelTasks(tasks, { env, signal: controller.signal });
    return signalExitCode || exitCode;
  } finally {
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
  }
}

if (isMain) process.exitCode = await main();
