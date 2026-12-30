import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { lockDataDirectory } from './persistence/instance-lock.js';

// Process lifecycle tests need real deadlines.
vi.unmock('node:timers/promises');

const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const runParallelPath = resolve(repoRoot, 'scripts/run-parallel.mjs');
const tsLoaderUrl = pathToFileURL(resolve(repoRoot, 'scripts/ts-loader.mjs')).href;
const runTsEntryPath = resolve(repoRoot, 'scripts/run-ts-entry.mjs');
const parser = 'node_modules/@vscode/tree-sitter-wasm';

function parserFixture(folder: string) {
  mkdirSync(join(folder, 'wasm'), { recursive: true });
  for (const file of ['LICENSE', 'package.json', 'wasm/tree-sitter.js', 'wasm/tree-sitter.wasm']) {
    copyFileSync(join(repoRoot, parser, file), join(folder, file));
  }
}

const nativeTarget = join('onnxruntime-node/bin/napi-v6', process.platform, process.arch);
const binding = 'onnxruntime_binding.node';
const library = process.platform === 'win32' ? 'onnxruntime.dll' :
  process.platform === 'darwin' ? 'libonnxruntime.1.dylib' : 'libonnxruntime.so.1';

async function pruneInference(modules: string) {
  const script = pathToFileURL(resolve(repoRoot, 'scripts/prune-inference.mjs')).href;
  const tools = await import(script) as { pruneInference: (modules: string) => Promise<void> };
  await tools.pruneInference(modules);
}

async function parallelRunner() {
  const { runParallelTasks } = await import(pathToFileURL(runParallelPath).href) as {
    runParallelTasks: (tasks: readonly { label: string; command: string }[], options?: {
      cwd?: string;
      env?: NodeJS.ProcessEnv;
      write?: (text: string) => void;
      signal?: AbortSignal;
      spawnFn?: () => unknown;
    }) => Promise<{ exitCode: number }>;
  };
  return runParallelTasks;
}

async function webServerLauncher() {
  const script = pathToFileURL(resolve(repoRoot, 'scripts/playwright-webserver.mjs')).href;
  return await import(script) as {
    startPlaywrightWebServer: (port: number, options: { entry: string; artifactDir?: string; signal?: AbortSignal }) => Promise<{
      dataDir: string;
      origin: string;
      child: ChildProcess;
      stop: () => Promise<void>;
    }>;
    hasCompleteDistArtifacts: (rootDir: string) => boolean;
  };
}

describe('tooling scripts', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it('stages only verified Granite files and carries the model and native notices', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sf-model-'));
    tempDirs.push(root);
    const script = pathToFileURL(resolve(repoRoot, 'scripts/stage-model.mjs')).href;
    const { stageModel } = await import(script) as {
      stageModel: (source: string, destination: string) => Promise<void>;
    };
    const cache = join(repoRoot, '.models/granite');
    const staged = join(root, 'models/granite');
    const next = join(root, 'second/granite');
    await stageModel(cache, staged);
    const inventory = (folder: string) => readdirSync(folder, { recursive: true, encoding: 'utf8' }).sort();
    expect(inventory(staged)).toEqual(inventory(cache));
    const notice = readFileSync(join(root, 'models/NOTICE.txt'), 'utf8');
    expect(notice).toContain('IBM');
    expect(notice).toContain('ibm-granite/granite-embedding-97m-multilingual-r2');
    expect(notice).toContain('Microsoft Corporation');
    expect(notice).toContain('Permission is hereby granted');
    writeFileSync(join(staged, 'untrusted.json'), '{}');
    await expect(stageModel(staged, next)).rejects.toThrow();
    expect(existsSync(next)).toBe(false);
    rmSync(join(staged, 'untrusted.json'));
    writeFileSync(join(staged, 'LICENSE.txt'), 'modified');
    await expect(stageModel(staged, next)).rejects.toThrow();
    expect(existsSync(next)).toBe(false);
  });

  it('verifies both CPU binaries before pruning other platforms, the GPU stack and browser binaries', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sf-native-'));
    tempDirs.push(root);
    const binaries = join(root, 'onnxruntime-node/bin/napi-v6');
    const web = join(root, 'onnxruntime-web/dist');
    mkdirSync(web, { recursive: true });
    writeFileSync(join(web, 'unused.wasm'), '');
    const target = join(root, nativeTarget);
    cpSync(join(repoRoot, 'node_modules', nativeTarget), target, { recursive: true });
    mkdirSync(join(binaries, 'other'));
    mkdirSync(join(binaries, process.platform, 'other'));
    for (const name of [binding, library]) {
      const file = join(target, name);
      const bytes = readFileSync(file);
      rmSync(file);
      await expect(pruneInference(root)).rejects.toThrow();
      bytes[42] = bytes[42]! ^ 1;
      writeFileSync(file, bytes);
      await expect(pruneInference(root)).rejects.toThrow();
      copyFileSync(join(repoRoot, 'node_modules', nativeTarget, name), file);
    }
    writeFileSync(join(target, 'unknown.node'), '');
    await expect(pruneInference(root)).rejects.toThrow();
    expect(readdirSync(binaries)).toHaveLength(2);
    rmSync(join(target, 'unknown.node'));
    await pruneInference(root);
    expect(readdirSync(binaries)).toEqual([process.platform]);
    expect(readdirSync(join(binaries, process.platform))).toEqual([process.arch]);
    const expected = process.platform === 'darwin' ? [binding, library, 'libonnxruntime.1.30.0.dylib'] : [binding, library];
    expect(readdirSync(target).sort()).toEqual(expected.sort());
    expect(existsSync(web)).toBe(false);
  });

  it.runIf(process.platform === 'darwin')('accepts a re-sealed Mac payload but not a signed replacement', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sf-sign-'));
    tempDirs.push(root);
    const modules = join(root, 'Fixture.app/Contents/Resources/runtime/node_modules');
    const target = join(modules, nativeTarget);
    cpSync(join(repoRoot, 'node_modules', nativeTarget), target, { recursive: true });
    mkdirSync(join(modules, 'onnxruntime-web/dist'), { recursive: true });
    const sign = (file: string) => execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--options', 'runtime', file],
      { env: {}, stdio: 'pipe' });
    for (const name of readdirSync(target)) sign(join(target, name));
    await pruneInference(modules);
    const file = join(target, binding);
    const bytes = readFileSync(file);
    bytes[8192] = bytes[8192]! ^ 1;
    writeFileSync(file, bytes);
    sign(file);
    await expect(pruneInference(modules)).rejects.toThrow('Native payload mismatch');
  });

  it('requires the unpacked desktop distribution to supply its own working Node runtime, parser and encoder', () => {
    // The workflow can put TMPDIR on a noexec mount. This synthetic extractor needs to run.
    const root = mkdtempSync(join(repoRoot, '.factory-desktop-package.test '));
    tempDirs.push(root);
    parserFixture(join(root, 'parser'));
    writeFileSync(join(root, 'fixture.AppImage'), `#!/usr/bin/env bash
set -eu
[[ $1 == --appimage-extract ]]
mkdir -p runtime/bin runtime/dist/server
mkdir -p runtime/dist/node_modules/@vscode
cp -R "$(dirname "$0")/parser" "runtime/dist/${parser}"
printf '{}' > runtime/runtime.json
if [[ -n $TEST_NODE ]]; then
  printf '%s\\n' '#!/usr/bin/env bash' 'if [[ $1 == *smoke-embedding.mjs ]]; then test -f "$2"; exit; fi' 'exec "$TEST_NODE" "$@"' > runtime/bin/node
  chmod +x runtime/bin/node
fi
if [[ -n $TEST_ENCODER ]]; then
  mkdir -p runtime/dist/server/core/composition
  touch runtime/dist/server/core/composition/embeddings.js
fi
`);
    const unpack = (folder: string, node: string, encoder = 'present') => execFileSync('bash', [
      '-c', 'uname() { echo Linux; }; source scripts/unpack-desktop-package.sh "$@"',
      'fixture', root, join(root, folder),
    ], {
      cwd: repoRoot, encoding: 'utf8', stdio: 'pipe',
      env: { ...process.env, CI: 'false', TEST_NODE: node, TEST_ENCODER: encoder },
    });
    expect(unpack('complete', process.execPath).trim()).toBe(join(root, 'complete/runtime').replaceAll('\\', '/'));
    expect(() => unpack('incomplete', '')).toThrow();
    expect(() => unpack('missing encoder', process.execPath, '')).toThrow();
    writeFileSync(join(root, 'parser/wasm/tree-sitter-extra.wasm'), 'unexpected');
    expect(() => unpack('grammar', process.execPath)).toThrow();
  });

  it('runs multiple tasks concurrently without interleaving output and exits 0 when all pass', async () => {
    const runParallelTasks = await parallelRunner();
    const chunks: string[] = [];
    const res = await runParallelTasks(
      [
        { label: 'a', command: `${JSON.stringify(process.execPath)} -e "console.log('alpha-1\\nalpha-2')"` },
        { label: 'b', command: `${JSON.stringify(process.execPath)} -e "console.log('beta-1\\nbeta-2')"` },
      ],
      { write: (t) => chunks.push(t) },
    );
    expect(res.exitCode).toBe(0);
    const full = chunks.join('');
    expect(full).toContain('[a]');
    expect(full).toContain('alpha-1\nalpha-2');
    expect(full).toContain('[b]');
    expect(full).toContain('beta-1\nbeta-2');
  });

  it('terminates sibling tasks, prints failing output, and returns non-zero when a task fails', async () => {
    const runParallelTasks = await parallelRunner();
    const chunks: string[] = [];
    const start = Date.now();
    const res = await runParallelTasks(
      [
        { label: 'fail-fast', command: `${JSON.stringify(process.execPath)} -e "console.error('boom-msg'); process.exit(2)"` },
        { label: 'slow-sibling', command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 30000)"` },
      ],
      { write: (t) => chunks.push(t) },
    );
    expect(res.exitCode).toBe(2);
    expect(Date.now() - start).toBeLessThan(10_000);
    expect(chunks.join('')).toContain('boom-msg');
  });

  it('drains large piped compiler diagnostics before the parallel CLI exits', () => {
    const output = execFileSync(process.execPath, [
      runParallelPath,
      `check=${JSON.stringify(process.execPath)} -e "process.stdout.write('x'.repeat(524288) + 'end')"`,
    ], { encoding: 'utf8' });
    const diagnostics = output.slice(output.indexOf('\n') + 1);
    expect(diagnostics).toHaveLength(524_288 + 4);
    expect(diagnostics.endsWith('end\n')).toBe(true);
  });

  it('rewrites relative .js imports to .ts in source files without rewriting node_modules imports, including paths with spaces', () => {
    const root = mkdtempSync(join(tmpdir(), 'sf loader space '));
    tempDirs.push(root);
    writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
    writeFileSync(join(root, 'dep.ts'), 'export interface Item { readonly n: number }\nexport const item: Item = { n: 99 };\n');
    mkdirSync(join(root, 'node_modules/fake-pkg'), { recursive: true });
    writeFileSync(join(root, 'node_modules/fake-pkg/package.json'), '{"name":"fake-pkg","type":"module","main":"index.js"}\n');
    writeFileSync(join(root, 'node_modules/fake-pkg/missing.ts'), 'export const wrong = true;\n');
    writeFileSync(
      join(root, 'node_modules/fake-pkg/index.js'),
      "export async function probe() { try { await import('./missing.js'); return 'rewrote-node-modules'; } catch (e) { return e.code; } }\n",
    );
    writeFileSync(
      join(root, 'entry.ts'),
      "import { item } from './dep.js';\nimport { probe } from 'fake-pkg';\nconsole.log(JSON.stringify({ n: item.n, nm: await probe() }));\n",
    );
    const out = execFileSync(process.execPath, ['--import', tsLoaderUrl, join(root, 'entry.ts')], { encoding: 'utf8' });
    expect(JSON.parse(out.trim())).toEqual({ n: 99, nm: 'ERR_MODULE_NOT_FOUND' });
  });

  it('dispatches src/<entry>.ts by default and dist/<entry>.js when --dist is passed in run-ts-entry.mjs', () => {
    const root = mkdtempSync(join(tmpdir(), 'sf-entry-'));
    tempDirs.push(root);
    writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'dist'), { recursive: true });
    writeFileSync(join(root, 'src/tool.ts'), 'const label: string = "from-src"; console.log(label, process.argv.slice(2).join(","));\n');
    writeFileSync(join(root, 'dist/tool.js'), 'console.log("from-dist", process.argv.slice(2).join(","));\n');

    const srcOut = execFileSync(process.execPath, [runTsEntryPath, 'tool', '--flag', '1'], {
      cwd: root,
      env: { ...process.env, FACTORY_REPO_ROOT: root },
      encoding: 'utf8',
    });
    expect(srcOut.trim()).toBe('from-src --flag,1');

    const distBeforeOut = execFileSync(process.execPath, [runTsEntryPath, '--dist', 'tool', '--flag', '2'], {
      cwd: root,
      env: { ...process.env, FACTORY_REPO_ROOT: root },
      encoding: 'utf8',
    });
    expect(distBeforeOut.trim()).toBe('from-dist --flag,2');

    const distAfterOut = execFileSync(process.execPath, [runTsEntryPath, 'tool', '--dist', '--flag', '3'], {
      cwd: root,
      env: { ...process.env, FACTORY_REPO_ROOT: root },
      encoding: 'utf8',
    });
    expect(distAfterOut.trim()).toBe('from-dist --flag,3');
  });

  it('strips --noErrorTruncation only for @typescript/native/bin/tsc invocations in run-svelte-check.mjs', async () => {
    const runSvelteCheckPath = resolve(repoRoot, 'scripts/run-svelte-check.mjs');
    const { stripTsgoNoErrorTruncation } = (await import(pathToFileURL(runSvelteCheckPath).href)) as {
      stripTsgoNoErrorTruncation: (argv: string[]) => string[];
    };
    const tsgoArgv = [
      'node',
      'C:\\repo\\node_modules\\@typescript\\native\\bin\\tsc',
      '-p',
      '.svelte-check/tsconfig.json',
      '--pretty',
      'true',
      '--noErrorTruncation',
      '--incremental',
    ];
    expect(stripTsgoNoErrorTruncation(tsgoArgv)).toEqual([
      'node',
      'C:\\repo\\node_modules\\@typescript\\native\\bin\\tsc',
      '-p',
      '.svelte-check/tsconfig.json',
      '--pretty',
      'true',
      '--incremental',
    ]);

    const otherArgv = ['node', 'C:\\repo\\other-tool.js', '--noErrorTruncation'];
    expect(stripTsgoNoErrorTruncation(otherArgv)).toEqual([
      'node',
      'C:\\repo\\other-tool.js',
      '--noErrorTruncation',
    ]);
  });

  it('starts an isolated unclaimed server from source without a production build', async ({ signal }) => {
    const { startPlaywrightWebServer } = await webServerLauncher();
    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const address = probe.address();
    await new Promise<void>((done) => probe.close(() => done()));
    if (!address || typeof address === 'string') throw new Error('Expected a TCP port');

    const artifactDir = mkdtempSync(join(tmpdir(), 'sf-webserver-assets-'));
    tempDirs.push(artifactDir);
    const stamp = { version: '0.4.0', revision: 'c'.repeat(40), builtAt: null, runUrl: null };
    mkdirSync(join(artifactDir, 'web', 'assets'), { recursive: true });
    writeFileSync(join(artifactDir, 'web', 'index.html'), '<main>Portal</main>');
    writeFileSync(join(artifactDir, 'build.json'), JSON.stringify(stamp));
    vi.stubEnv('OTEL_SDK_DISABLED', 'true');
    const handle = await startPlaywrightWebServer(address.port, {
      entry: resolve(repoRoot, 'src/server/main.ts'), artifactDir, signal,
    });
    try {
      const health = await fetch(`${handle.origin}/healthz`);
      expect(health.status).toBe(200);
      expect(await (await fetch(`${handle.origin}/api/build`)).json()).toEqual(stamp);
      const setup = (await (await fetch(`${handle.origin}/api/setup/status`)).json()) as { state: string };
      expect(setup.state).toBe('unclaimed');
    } finally {
      await handle.stop();
    }
    expect(handle.child.exitCode ?? handle.child.signalCode).not.toBeNull();
    expect(existsSync(handle.dataDir)).toBe(false);
  });

  it('never accepts a healthy unrelated listener and cleans up failed and cancelled launches', async () => {
    const { startPlaywrightWebServer } = await webServerLauncher();
    const root = mkdtempSync(join(tmpdir(), 'sf-launch-failure-'));
    tempDirs.push(root);
    for (const key of ['TMPDIR', 'TMP', 'TEMP']) vi.stubEnv(key, root);
    const entry = join(root, 'server.mjs');
    const instances = () => readdirSync(root).filter((name) => name.startsWith('sf-playwright-web-'));
    let requests = 0;
    const other = createServer((_req, res) => { requests += 1; res.end('ok'); }).listen(0, '127.0.0.1');
    await once(other, 'listening');
    try {
      const address = other.address();
      if (!address || typeof address === 'string') throw new Error('Expected a TCP port');
      writeFileSync(entry, 'export async function runCli() { process.exitCode = 1; }\n');
      const failed = startPlaywrightWebServer(address.port, { entry }).then((handle) => handle.stop());
      await expect(failed).rejects.toThrow('exited');
      expect(requests).toBe(0);
      expect(instances()).toEqual([]);

      writeFileSync(entry, 'export async function runCli() { await new Promise(r => setTimeout(r, 5000)); }\n');
      const controller = new AbortController();
      const pending = startPlaywrightWebServer(address.port, { entry, signal: controller.signal });
      expect(instances()).toHaveLength(1);
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(instances()).toEqual([]);
    } finally {
      await new Promise<void>((done) => other.close(() => done()));
    }
  });

  it('reports non-zero exit code when a child task in run-parallel.mjs closes with code === null from a signal', async () => {
    const runParallelTasks = await parallelRunner();
    const fakeSpawn = () => {
      const ee = new EventEmitter();
      setImmediate(() => ee.emit('close', null, 'SIGKILL'));
      return ee;
    };
    const chunks: string[] = [];
    const res = await runParallelTasks([{ label: 'oom-killed', command: 'tsc --noEmit' }], {
      write: (t) => chunks.push(t),
      spawnFn: fakeSpawn,
    });
    expect(res.exitCode).not.toBe(0);
    expect(chunks.join('')).toContain('SIGKILL');
  });

  it('says which tasks run-parallel.mjs stopped after another one failed', async () => {
    const runParallelTasks = await parallelRunner();
    const node = JSON.stringify(process.execPath);
    let output = '';
    const { exitCode } = await runParallelTasks([
      { label: 'server', command: `${node} -e "process.exit(3)"` },
      { label: 'web', command: `${node} -e "setInterval(() => {}, 1000)"` },
    ], { write: (text) => { output += text; } });
    expect(exitCode).toBe(3);
    expect(output).toMatch(/^=== \[server\] \([\d.]+s\) ===\n=== \[web\] \([\d.]+s, stopped\) ===\n$/);
  });

  it('cleans up children and exits non-zero when run-parallel.mjs abort signal or SIGTERM fires', async () => {
    const { existsSync, readFileSync } = await import('node:fs');
    const runParallelTasks = await parallelRunner();
    const markerDir = mkdtempSync(join(tmpdir(), 'sf-parallel-sigterm-'));
    tempDirs.push(markerDir);
    const pidFile = join(markerDir, 'child.pid');
    const sleeperScript = join(markerDir, 'sleeper.mjs');
    writeFileSync(
      sleeperScript,
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 10000);\n`,
    );
    const childCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(sleeperScript)}`;
    const controller = new AbortController();
    const pending = runParallelTasks([{ label: 'sleeper', command: childCmd }], {
      write: () => {},
      signal: controller.signal,
    });
    const waitStart = Date.now();
    while (!existsSync(pidFile) && Date.now() - waitStart < 5_000) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(existsSync(pidFile)).toBe(true);
    const grandchildPid = Number(readFileSync(pidFile, 'utf8').trim());

    controller.abort();
    const res = await pending;
    expect(res.exitCode).not.toBe(0);

    await new Promise((r) => setTimeout(r, 150));
    let stillAlive = true;
    try {
      process.kill(grandchildPid, 0);
    } catch {
      stillAlive = false;
    }
    expect(stillAlive).toBe(false);
  });

  it.skipIf(process.platform === 'win32').each(['before', 'during'])('reaps a worker whose shell exits %s cancellation', async (when) => {
    const root = mkdtempSync(join(tmpdir(), 'sf-parallel-group-'));
    tempDirs.push(root);
    const worker = join(root, 'worker.mjs');
    const ready = join(root, 'ready');
    const terminated = join(root, 'term');
    writeFileSync(worker, `
      import { writeFileSync } from 'node:fs';
      import { createServer } from 'node:net';
      process.on('SIGTERM', () => writeFileSync(${JSON.stringify(terminated)}, 'received'));
      const server = createServer().listen(0, '127.0.0.1', () => {
        writeFileSync(${JSON.stringify(ready)}, String(server.address().port));
      });
      setTimeout(() => server.close(), 10_000).unref();
    `);
    // Close the worker's pipes so the shell can finish independently of its descendant.
    const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(worker)} >/dev/null 2>&1 &`;
    const runner = spawn(process.execPath, [
      runParallelPath, `worker=${command}${when === 'during' ? ' wait' : ''}`, 'peer=sleep 10',
    ]);
    const closed = once(runner, 'close');
    const { readFileSync } = await import('node:fs');
    try {
      if (when === 'before') {
        const [output] = await once(runner.stdout, 'data');
        expect(output.toString()).toContain('[worker]');
      }
      const port = await vi.waitFor(() => {
        const value = Number(readFileSync(ready, 'utf8'));
        expect(value).toBeGreaterThan(0);
        return value;
      }, { timeout: 5_000 });
      runner.kill('SIGTERM');
      expect(await closed).toEqual([143, null]);
      expect(existsSync(terminated)).toBe(true);
      // Rebinding checks that the worker is gone, even if init has not yet reaped its PID.
      const probe = createServer().listen(port, '127.0.0.1');
      await once(probe, 'listening');
      probe.close();
    } finally {
      if (runner.exitCode === null && runner.signalCode === null) runner.kill('SIGTERM');
      await closed;
    }
  });

  it.skipIf(process.platform === 'win32')('lets the entrypoint finish its one-shot Ctrl+C cleanup without a second SIGINT', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sf-entry-int-'));
    tempDirs.push(root);
    mkdirSync(join(root, 'dist'));
    writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
    writeFileSync(join(root, 'dist', 'entry.js'), `
      import { writeFileSync } from 'node:fs';
      process.once('SIGINT', () => {
        console.log('stopping');
        setTimeout(() => writeFileSync('cleanup.done', 'stopped'), 250);
      });
      process.emit('SIGINT');
    `);
    const wrapper = spawn(process.execPath, [runTsEntryPath, '--dist', 'entry'], {
      cwd: root, env: { ...process.env, FACTORY_REPO_ROOT: root },
    });
    const closed = once(wrapper, 'close');
    // Deliver the same terminal interrupt to the wrapper after the child handled its copy.
    const [started] = await once(wrapper.stdout, 'data');
    expect(started.toString()).toContain('stopping');
    wrapper.kill('SIGINT');
    expect(await closed).toEqual([0, null]);
    expect(existsSync(join(root, 'cleanup.done'))).toBe(true);
  });

  it('strips trailing --dist on all platforms and forwards SIGTERM on POSIX', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sf-entry-sig-'));
    tempDirs.push(root);
    writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'dist'), { recursive: true });
    writeFileSync(join(root, 'src/tool.ts'), 'console.log("from-src", process.argv.slice(2).join(","));\n');
    writeFileSync(join(root, 'dist/tool.js'), 'console.log("from-dist", process.argv.slice(2).join(","));\n');

    const trailingDistOut = execFileSync(
      process.execPath,
      [runTsEntryPath, 'tool', '--flag', '1', '--dist'],
      { cwd: root, env: { ...process.env, FACTORY_REPO_ROOT: root }, encoding: 'utf8' },
    );
    expect(trailingDistOut.trim()).toBe('from-dist --flag,1');

    // Windows terminates the wrapper without forwarding SIGTERM to the daemon.
    if (process.platform === 'win32') return;
    const sigMarker = join(root, 'sigterm.txt');
    writeFileSync(
      join(root, 'src/daemon.ts'),
      `import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => { writeFileSync(${JSON.stringify(sigMarker)}, 'caught-sigterm'); process.exit(0); });
console.log('daemon-ready');
setTimeout(() => process.exit(1), 10000);
`,
    );
    const wrapper = spawn(process.execPath, [runTsEntryPath, 'daemon'], {
      cwd: root,
      env: { ...process.env, FACTORY_REPO_ROOT: root },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    await new Promise<void>((resolveReady) => {
      wrapper.stdout?.on('data', (chunk: Buffer) => {
        if (chunk.toString('utf8').includes('daemon-ready')) resolveReady();
      });
    });
    const exited = new Promise<void>((resolveExit) => wrapper.once('close', () => resolveExit()));
    wrapper.kill('SIGTERM');
    await exited;
    const { readFileSync } = await import('node:fs');
    expect(readFileSync(sigMarker, 'utf8')).toBe('caught-sigterm');
  });

  it('requires dist/build.json alongside main.js and web/index.html in hasCompleteDistArtifacts', async () => {
    const { hasCompleteDistArtifacts } = await webServerLauncher();
    const fakeRoot = mkdtempSync(join(tmpdir(), 'sf-pw-artifacts-'));
    tempDirs.push(fakeRoot);
    mkdirSync(join(fakeRoot, 'dist/server'), { recursive: true });
    mkdirSync(join(fakeRoot, 'dist/web/assets'), { recursive: true });
    writeFileSync(join(fakeRoot, 'dist/server/main.js'), '// main\n');
    writeFileSync(join(fakeRoot, 'dist/web/index.html'), '<html></html>\n');

    expect(hasCompleteDistArtifacts(fakeRoot)).toBe(false);
    writeFileSync(join(fakeRoot, 'dist/build.json'), '{"version":"0.4.0","revision":null,"builtAt":null,"runUrl":null}\n');
    expect(hasCompleteDistArtifacts(fakeRoot)).toBe(true);
  });

  it('clears only server and shared outputs before a rebuild', () => {
    const buildArtifactsScript = resolve(repoRoot, 'scripts/build-artifacts.mjs');
    const fakeRoot = mkdtempSync(join(tmpdir(), 'sf-build-clean-'));
    tempDirs.push(fakeRoot);
    mkdirSync(join(fakeRoot, 'scripts'));
    const script = join(fakeRoot, 'scripts/build-artifacts.mjs');
    copyFileSync(buildArtifactsScript, script);
    for (const dir of ['server', 'shared', 'web', 'agents']) {
      mkdirSync(join(fakeRoot, 'dist', dir), { recursive: true });
      writeFileSync(join(fakeRoot, 'dist', dir, 'old.js'), 'old\n');
    }

    const { scripts } = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      scripts: { build: string };
    };
    expect(scripts.build.startsWith('node scripts/build-artifacts.mjs --clean-server && ')).toBe(true);
    execFileSync(process.execPath, [script, '--clean-server']);
    expect(existsSync(join(fakeRoot, 'dist/server'))).toBe(false);
    expect(existsSync(join(fakeRoot, 'dist/shared'))).toBe(false);
    expect(existsSync(join(fakeRoot, 'dist/web/old.js'))).toBe(true);
    expect(existsSync(join(fakeRoot, 'dist/agents/old.js'))).toBe(true);
    expect(() => execFileSync(process.execPath, [script, '--clean-server'])).not.toThrow();
  });

  it('seeds only exact offline language inputs into an idle instance and never echoes the paths', () => {
    const root = mkdtempSync(join(tmpdir(), 'sf-seed-'));
    tempDirs.push(root);
    const data = join(root, 'data'), source = join(root, 'private');
    mkdirSync(data);
    mkdirSync(source);
    const seed = (id = 'typescript') => execFileSync(process.execPath,
      [join(repoRoot, 'scripts/seed-language-packs.mjs'), data, source, id], { encoding: 'utf8', stdio: 'pipe' });
    const release = lockDataDirectory(data);
    try { expect(seed).toThrow(/Stop the factory/); } finally { release(); }
    expect(() => seed('unknown')).toThrow(/catalog/);
    copyFileSync(join(repoRoot, 'catalog/languages/typescript.json'), join(source, 'typescript.json'));
    expect(seed).toThrow(/Check the selected/);
    const name = 'tree-sitter-typescript.wasm';
    copyFileSync(join(repoRoot, 'node_modules/@vscode/tree-sitter-wasm/wasm', name), join(source, name));
    expect(seed()).toBe('Verified 1 language pack(s).\n');
    expect(seed()).toBe('Verified 1 language pack(s).\n');
    writeFileSync(join(source, name), 'bad');
    expect(seed).toThrow(/Check the selected/);
  });

  it('copies the SQL schema and migrations, replaces stale dist/agents, normalizes timestamps, and rejects invalid stamps in buildArtifacts', async () => {
    const { readdirSync, readFileSync } = await import('node:fs');
    const buildArtifactsScript = resolve(repoRoot, 'scripts/build-artifacts.mjs');
    const { buildArtifacts } = (await import(pathToFileURL(buildArtifactsScript).href)) as {
      buildArtifacts: (options?: {
        rootDir?: string;
        env?: NodeJS.ProcessEnv;
      }) => { version: string; revision: string | null; builtAt: string | null; runUrl: string | null };
    };

    const fakeRoot = mkdtempSync(join(tmpdir(), 'sf-build-artifacts-'));
    tempDirs.push(fakeRoot);
    parserFixture(join(fakeRoot, parser));
    const grammar = 'wasm/tree-sitter-typescript.wasm';
    copyFileSync(join(repoRoot, parser, grammar), join(fakeRoot, parser, grammar));
    mkdirSync(join(fakeRoot, 'dist', parser, 'wasm'), { recursive: true });
    writeFileSync(join(fakeRoot, 'dist', parser, 'wasm/tree-sitter-stale.wasm'), 'old');
    writeFileSync(join(fakeRoot, 'package.json'), '{"name":"software-factory","version":"0.4.0"}\n');
    mkdirSync(join(fakeRoot, 'src/server/core/persistence/schema'), { recursive: true });
    writeFileSync(join(fakeRoot, 'src/server/core/persistence/schema/runs.sql'), 'CREATE TABLE t (x INT) STRICT;\n');
    mkdirSync(join(fakeRoot, 'dist/server/core/persistence/schema'), { recursive: true });
    writeFileSync(join(fakeRoot, 'dist/server/core/persistence/schema/deleted.sql'), 'CREATE TABLE old (x INT) STRICT;\n');
    mkdirSync(join(fakeRoot, 'agents/factory-planner'), { recursive: true });
    writeFileSync(join(fakeRoot, 'agents/factory-planner/SKILL.md'), '# Planner\n');
    mkdirSync(join(fakeRoot, 'dist/agents/stale-dir'), { recursive: true });
    writeFileSync(join(fakeRoot, 'dist/agents/stale-dir/old.txt'), 'stale\n');

    const sha = 'a'.repeat(40);
    const runUrl = 'https://github.com/arolariu/software-factory/actions/runs/42/attempts/2';
    const stamp = buildArtifacts({
      rootDir: fakeRoot,
      env: {
        BUILD_REVISION: sha,
        BUILD_TIMESTAMP: '2026-12-17T10:00:00Z',
        BUILD_RUN_URL: runUrl,
      },
    });
    expect(stamp).toEqual({
      version: '0.4.0',
      revision: sha,
      builtAt: '2026-12-17T10:00:00.000Z',
      runUrl,
    });
    expect(JSON.parse(readFileSync(join(fakeRoot, 'dist/build.json'), 'utf8'))).toEqual(stamp);
    // The container smoke check looks for the text that follows the version.
    expect(readFileSync(join(fakeRoot, 'dist/build.json'), 'utf8')).toMatch(/^\{"version":"0\.4\.0","revision":/);
    expect(readdirSync(join(fakeRoot, 'dist/server/core/persistence/schema'))).toEqual(['runs.sql']);
    expect(readdirSync(join(fakeRoot, 'dist/server/core/persistence/migrations'))).toEqual([]);
    expect(existsSync(join(fakeRoot, 'dist/agents/factory-planner/SKILL.md'))).toBe(true);
    expect(existsSync(join(fakeRoot, 'dist/agents/stale-dir/old.txt'))).toBe(false);
    expect(readdirSync(join(fakeRoot, 'dist', parser, 'wasm')).sort()).toEqual(['tree-sitter.js', 'tree-sitter.wasm']);
    // macOS build and unpack roots may have symlinked ancestors.
    symlinkSync(join(fakeRoot, 'dist'), join(fakeRoot, 'mounted'), 'junction');
    const check = () => execFileSync(process.execPath, [join(repoRoot, 'scripts/verify-parser-runtime.mjs'),
      join(fakeRoot, 'mounted'), '--fixture'], { encoding: 'utf8', stdio: 'pipe' });
    expect(check()).toContain('FixtureDeclaration');
    expect(existsSync(join(fakeRoot, parser, 'wasm/tree-sitter-typescript.wasm'))).toBe(true);
    rmSync(join(fakeRoot, 'dist', parser, 'wasm/tree-sitter.wasm'));
    expect(check).toThrow();

    expect(() =>
      buildArtifacts({ rootDir: fakeRoot, env: { BUILD_REVISION: 'not-a-sha' } }),
    ).toThrow('Invalid BUILD_REVISION');
    expect(() =>
      buildArtifacts({ rootDir: fakeRoot, env: { BUILD_REVISION: sha, BUILD_TIMESTAMP: '2026-02-30T00:00:00.000Z' } }),
    ).toThrow('Invalid BUILD_TIMESTAMP');
    expect(() =>
      buildArtifacts({ rootDir: fakeRoot, env: { BUILD_REVISION: sha, BUILD_RUN_URL: 'https://evil.example/runs/1' } }),
    ).toThrow('Invalid BUILD_RUN_URL');
    writeFileSync(join(fakeRoot, 'package.json'), '{"version":"0.4"}\n');
    expect(() => buildArtifacts({ rootDir: fakeRoot, env: { BUILD_REVISION: sha } })).toThrow('Invalid package.json version');
    writeFileSync(join(fakeRoot, 'package.json'), '{"version":"0.4.0"}\n');

    mkdirSync(join(fakeRoot, 'src/server/core/persistence/migrations'));
    writeFileSync(join(fakeRoot, 'src/server/core/persistence/migrations/20261224120000-core-one.sql'), 'SELECT 1;\n');
    buildArtifacts({ rootDir: fakeRoot, env: { BUILD_REVISION: sha } });
    expect(readdirSync(join(fakeRoot, 'dist/server/core/persistence/migrations'))).toEqual(['20261224120000-core-one.sql']);

    rmSync(join(fakeRoot, 'src/server/core/persistence/schema/runs.sql'));
    rmSync(join(fakeRoot, 'dist/build.json'));
    expect(() => buildArtifacts({ rootDir: fakeRoot, env: { BUILD_REVISION: sha } }))
      .toThrow(/no SQL schema/i);
    expect(existsSync(join(fakeRoot, 'dist/build.json'))).toBe(false);
  });
});

interface Crate {
  name: string; id: string; version: string; license: string | null; authors: string[]; source: string | null; manifest_path: string;
}
/** Reads one of the texts for packages that come without their own. */
const standardText = (name: string) =>
  readFileSync(join(repoRoot, `scripts/licenses/${name}.txt`), 'utf8').replaceAll('\r\n', '\n').trim();

interface RustLicenses {
  shippedCrates: (metadata: { packages: Crate[]; resolve: { nodes: object[] } }, app: string) => Crate[];
  crateLicenses: (crates: readonly Crate[]) => string;
}

describe('licenses of the Rust crates', () => {
  let scripts: RustLicenses;
  let root: string;

  beforeAll(async () => {
    scripts = await import(pathToFileURL(resolve(repoRoot, 'scripts/rust-licenses.mjs')).href) as RustLicenses;
  });
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'sf-rust-licenses-')); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const crate = (name: string, files: Record<string, string> = {}, license: string | null = 'MIT'): Crate => {
    mkdirSync(join(root, name));
    for (const [file, text] of Object.entries(files)) writeFileSync(join(root, name, file), text);
    return { name, id: name, version: '1.0.0', license, authors: [], source: 'registry', manifest_path: join(root, name, 'Cargo.toml') };
  };

  it('counts what the app needs to run, directly or not', () => {
    const packages = [
      { ...crate('app'), source: null }, { ...crate('ours'), source: null },
      crate('direct'), crate('indirect'), crate('for-tests'), crate('for-building'), crate('of-another-app'),
    ];
    const node = (id: string, needs: Record<string, (string | null)[]> = {}) => ({
      id, deps: Object.entries(needs).map(([pkg, kinds]) => ({ pkg, dep_kinds: kinds.map((kind) => ({ kind })) })),
    });
    const nodes = [
      node('app', { ours: [null], direct: [null, 'dev'], 'for-tests': ['dev'], 'for-building': ['build'] }),
      node('ours', { indirect: [null] }), node('direct', { indirect: [null] }), node('indirect'),
      node('for-tests'), node('for-building'), node('of-another-app'),
    ];
    expect(scripts.shippedCrates({ packages, resolve: { nodes } }, 'app').map(({ name }) => name)).toEqual(['direct', 'indirect']);
  });

  it('lists each text once, with every crate that has it', () => {
    const shared = { 'LICENSE-APACHE': 'Invented Apache\r\n' };
    const crates = [crate('two', { ...shared, 'LICENSE-MIT': 'Copyright the authors of two' }), crate('one', shared)];
    const line = '='.repeat(80);
    expect(scripts.crateLicenses(crates)).toBe([
      line, 'one 1.0.0', 'two 1.0.0', line, '', 'Invented Apache', '',
      line, 'two 1.0.0', line, '', 'Copyright the authors of two', '',
    ].join('\n'));
  });

  it('writes the whole text of a license that a crate only names, with its authors', () => {
    const bare = { ...crate('bare', {}, 'Invented-1.0 OR MIT'), authors: ['Ada <ada@example.test>', 'The Grace Project'] };
    expect(scripts.crateLicenses([bare]))
      .toContain('\nMIT License\n\nCopyright (c) Ada, The Grace Project\n\nPermission is hereby granted, free of charge,');
    for (const license of [null, 'Invented-1.0', 'MIT AND Invented-1.0']) {
      expect(() => scripts.crateLicenses([crate(`unclear ${license}`, {}, license)])).toThrow('unclear');
    }
  });

  it('adds the license of what a crate brings along', () => {
    const texts = scripts.crateLicenses([crate('webview2-com-sys')]);
    for (const text of ['Copyright (c) the authors of webview2-com-sys\n', standardText('webview2-com-sys')]) {
      expect(texts).toContain(text);
    }
  });
});

interface DesktopBundler {
  bundleDesktopServer: (options: { input: string; workers?: string[]; outDir: string; sql: string[] }) => Promise<string[]>;
  keepOnlyPackages: (nodeModules: string, names: readonly string[]) => void;
  thirdPartyLicenses: (nodeModules: string, names: readonly string[]) => string;
}

describe('desktop server bundle', () => {
  let bundleDesktopServer: DesktopBundler['bundleDesktopServer'];
  let keepOnlyPackages: DesktopBundler['keepOnlyPackages'];
  let thirdPartyLicenses: DesktopBundler['thirdPartyLicenses'];
  let root: string;
  let nodeModules: string;
  let outDir: string;
  let sql: string[];

  beforeAll(async () => {
    const script = pathToFileURL(resolve(repoRoot, 'scripts/bundle-desktop-server.mjs')).href;
    ({ bundleDesktopServer, keepOnlyPackages, thirdPartyLicenses } = await import(script) as DesktopBundler);
  });
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sf-desktop-bundle-'));
    nodeModules = join(root, 'node_modules');
    outDir = join(root, 'stage');
    sql = ['schema', 'migrations'].map((folder) => join(root, folder));
    for (const folder of sql) {
      mkdirSync(folder);
      writeFileSync(join(folder, 'invented.sql'), 'CREATE TABLE invented (x INT);\n');
    }
    writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const run = (file: string, args: string[]) => execFileSync(file, args, { encoding: 'utf8' });

  const bundle = (entry: string) => {
    writeFileSync(join(root, 'desktop-sidecar.js'), entry);
    return bundleDesktopServer({ input: join(root, 'desktop-sidecar.js'), outDir, sql });
  };

  /** Installs invented packages. Each one names those it needs. */
  function install(packages: Record<string, string[]>, kind = 'dependencies') {
    for (const [folder, needed] of Object.entries(packages)) {
      mkdirSync(join(nodeModules, folder), { recursive: true });
      const name = folder.split('/node_modules/').at(-1);
      writeFileSync(join(nodeModules, folder, 'package.json'), JSON.stringify({
        name, version: '1.0.0', license: 'MIT', type: 'module', main: 'index.js',
        [kind]: Object.fromEntries(needed.map((other) => [other, '1.0.0'])),
      }));
      writeFileSync(join(nodeModules, folder, 'index.js'), `export default () => '${name}';\n`);
    }
  }

  const installed = () => readdirSync(nodeModules, { recursive: true, encoding: 'utf8' })
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => file.endsWith('/package.json'))
    .map(dirname)
    .sort();

  it('bundles emitted JavaScript without generated UI types or starting a second server', async () => {
    writeFileSync(join(root, 'tsconfig.json'), '{"extends":"./missing-generated-ui-config.json"}');
    writeFileSync(join(root, 'main.js'), "if (import.meta.main) console.log('second server');\nexport const name = 'desktop';");
    writeFileSync(join(root, 'desktop-sidecar.js'), "import { name } from './main.js';\nif (import.meta.main) console.log(name);");
    await bundleDesktopServer({ input: join(root, 'desktop-sidecar.js'), outDir, sql });
    expect(run(process.execPath, [join(outDir, 'desktop-sidecar.js')])).toBe('desktop\n');
    for (const folder of ['schema', 'migrations']) expect(readdirSync(join(outDir, folder))).toEqual(['invented.sql']);
  });

  it('ships the inference worker without a compiler or loading it on startup', async () => {
    install({ typescript: ['@typescript/old'], '@typescript/old': [], '@huggingface/transformers': [], unused: [] });
    const input = join(root, 'desktop-sidecar.js');
    const encoder = join(root, 'inference-worker.js');
    writeFileSync(input, 'console.log("idle");');
    writeFileSync(encoder, 'import runtime from "@huggingface/transformers"; console.log(runtime());');
    const loaded = await bundleDesktopServer({ input, workers: [encoder], outDir, sql });
    keepOnlyPackages(nodeModules, loaded);
    expect(installed()).toEqual(['@huggingface/transformers']);
    expect(run(process.execPath, [join(outDir, 'desktop-sidecar.js')])).toBe('idle\n');
    expect(run(process.execPath, [join(outDir, 'inference-worker.js')])).toBe('@huggingface/transformers\n');
  });

  it('runs the offline JS encoder and its bundled desktop worker, but rejects a damaged package', async () => {
    const fixture = mkdtempSync(join(repoRoot, '.models', 'package test '));
    try {
      const script = pathToFileURL(resolve(repoRoot, 'scripts/stage-model.mjs')).href;
      const { stageModel } = await import(script) as { stageModel: (source: string, destination: string) => Promise<void> };
      const modules = join(fixture, 'node_modules');
      for (const name of [nativeTarget, 'onnxruntime-node/dist', 'onnxruntime-node/package.json',
        '@huggingface/transformers/package.json', '@huggingface/transformers/dist/transformers.node.mjs']) {
        cpSync(join(repoRoot, 'node_modules', name), join(modules, name), { recursive: true });
      }
      mkdirSync(join(modules, 'onnxruntime-web/dist'), { recursive: true });
      await pruneInference(modules);
      const server = join(fixture, 'dist/server');
      const model = join(server, 'models/granite');
      await stageModel(join(repoRoot, '.models/granite'), model);
      const js = join(server, 'slices/repository-information');
      const bundled = join(server, 'core/composition');
      mkdirSync(js, { recursive: true });
      for (const name of ['embeddings', 'inference-worker', 'embedding-runtime', 'model-assets', 'native-runtime']) {
        const ts = readFileSync(join(repoRoot, `src/server/slices/repository-information/${name}.ts`), 'utf8');
        writeFileSync(join(js, `${name}.js`), stripTypeScriptTypes(ts));
      }
      const input = join(js, 'desktop-sidecar.js');
      writeFileSync(input, 'import { descriptor } from "./embeddings.js"; console.log(descriptor.dimensions);');
      await bundleDesktopServer({ input, workers: [join(js, 'inference-worker.js'), join(js, 'embeddings.js')], outDir: bundled, sql });
      const smoke = (folder: string, stage = repoRoot, args: string[] = []) => execFileSync(process.execPath,
        [...args, join(repoRoot, 'scripts/smoke-embedding.mjs'), join(folder, 'embeddings.js'), stage], { stdio: 'pipe', timeout: 45_000 });
      smoke(js);
      smoke(bundled);
      // A preloaded second copy can silently win the OS loader's library lookup.
      expect(() => smoke(bundled, repoRoot, ['--require', join(repoRoot, 'node_modules', nativeTarget, binding)])).toThrow();
      expect(() => smoke(bundled, fixture)).toThrow(); // Must not borrow dependencies from the enclosing checkout.
      const worker = join(js, 'inference-worker.js');
      const source = readFileSync(worker, 'utf8');
      writeFileSync(worker, `await fetch('data:text/plain,fixture');\n${source}`);
      expect(() => smoke(js)).toThrow();
      writeFileSync(worker, source);
      writeFileSync(join(js, 'embeddings.js'), 'import "@huggingface/transformers";\n', { flag: 'a' });
      expect(() => smoke(js)).toThrow(); // Importing the server must not initialize native dependencies.
      writeFileSync(join(model, 'config.json'), '{}');
      expect(() => smoke(bundled)).toThrow();
      expect(run(process.execPath, [join(bundled, 'desktop-sidecar.js')])).toBe('384\n');
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('resolves the desktop parser from the isolated runtime even without a production grammar dependency', async () => {
    const loaded = await bundle(`
      import TreeSitter from '@vscode/tree-sitter-wasm';
      await TreeSitter.Parser.init();
    `);
    expect(loaded).toEqual(['@vscode/tree-sitter-wasm']);
    parserFixture(join(outDir, parser));
    expect(run(process.execPath, [join(outDir, 'desktop-sidecar.js')])).toBe('');
  });

  it('runs with only the packages that it still loads', async () => {
    install({
      left: ['part'], 'left/node_modules/part': [], part: [], unused: [], mermaid: [],
      sharp: ['detect'], detect: [], koffi: [], '@fastify/otel': [], '@opentelemetry/sdk-node': [],
    });
    writeFileSync(join(nodeModules, 'left/index.js'), "import part from 'part';\nexport default () => `left with its ${part()}`;");
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      type: 'module',
      dependencies: { left: '1', unused: '1', mermaid: '1', sharp: '1', '@fastify/otel': '1', '@opentelemetry/sdk-node': '1' },
    }));

    const loaded = await bundle(`
      import left from 'left';
      import sharp from 'sharp';
      import unused from 'unused';
      const { default: koffi } = await import('koffi');
      console.log([left(), sharp(), koffi()].join(', '));
    `);
    expect(loaded).toEqual(['@fastify/otel', '@opentelemetry/sdk-node', 'koffi', 'sharp']);

    keepOnlyPackages(nodeModules, loaded);
    expect(installed()).toEqual([...loaded, 'detect'].sort());
    expect(run(process.execPath, [join(outDir, 'desktop-sidecar.js')])).toBe('left with its part, sharp, koffi\n');
  });

  it('still loads every package that telemetry names at run time', async () => {
    copyFileSync(join(repoRoot, 'package.json'), join(root, 'package.json'));
    const loaded = await bundle('console.log();');
    const telemetry = readFileSync(join(repoRoot, 'src/server/core/telemetry/sdk.ts'), 'utf8');
    const named = Array.from(telemetry.matchAll(/'([^']+)': typeof import\(/g), ([, name]) => name);
    expect(named).toContain('@fastify/otel');
    expect(loaded).toEqual(expect.arrayContaining(named));
  });

  it('fails if the app would miss an import', async () => {
    await expect(bundle("import 'not-installed';")).rejects.toThrow("Could not resolve 'not-installed'");
  });

  it('keeps only the packages the bundled server still loads', () => {
    install({ koffi: ['@koromix/koffi-win32-x64'], '@koromix/koffi-win32-x64': [], mermaid: ['d3'], d3: [] });
    keepOnlyPackages(nodeModules, ['koffi']);
    expect(installed()).toEqual(['@koromix/koffi-win32-x64', 'koffi']);
  });

  it('follows every kind of dependency to the copy that Node would load', () => {
    install({
      hook: ['lexer'], 'hook/node_modules/lexer': ['grammar', 'words'], 'hook/node_modules/grammar': [],
      'hook/node_modules/unused': [], lexer: [], grammar: [], words: [], api: [],
      '@img/this-system': [], '@mermaid/parser': [],
    });
    install({ sharp: ['@img/this-system', '@img/another-system'] }, 'optionalDependencies');
    install({ otel: ['api', 'not-installed'] }, 'peerDependencies');
    keepOnlyPackages(nodeModules, ['hook', 'sharp', 'otel']);
    expect(installed()).toEqual([
      '@img/this-system', 'api', 'hook', 'hook/node_modules/grammar', 'hook/node_modules/lexer', 'otel', 'sharp', 'words',
    ]);
    expect(readdirSync(nodeModules)).not.toContain('@mermaid');
  });

  it('deletes nothing if a package to keep is missing', () => {
    install({ mermaid: [] });
    expect(() => keepOnlyPackages(nodeModules, ['koffi'])).toThrow('koffi');
    expect(installed()).toEqual(['mermaid']);
  });

  it('collects the license of every package that goes, even if the server never had it', async () => {
    install({ left: [], mermaid: ['d3'], 'mermaid/node_modules/d3': [], sharp: ['semver'], semver: [] });
    writeFileSync(join(nodeModules, 'left/LICENSE.md'), 'Copyright the authors of left\r\n\r\nInvented terms\r\n');
    writeFileSync(join(nodeModules, 'left/NOTICE'), '\nIncludes invented work\n');
    writeFileSync(join(nodeModules, 'left/license-check.mjs'), 'process.exit(1);\n');
    writeFileSync(join(nodeModules, 'mermaid/LICENSE'), 'Copyright the authors of mermaid\n');
    const loaded = await bundle("import left from 'left';\nimport sharp from 'sharp';\nconsole.log(left(), sharp());");
    expect(readFileSync(join(outDir, 'desktop-sidecar.js'), 'utf8')).not.toContain('mermaid');

    const line = '='.repeat(80);
    expect(thirdPartyLicenses(nodeModules, loaded)).toBe([
      line, 'd3 1.0.0', line, '', standardText('MIT').replace('<year> <copyright holders>', 'the authors of d3'), '',
      line, 'left 1.0.0', line, '', 'Copyright the authors of left', '', 'Invented terms', '', 'Includes invented work', '',
      line, 'mermaid 1.0.0', line, '', 'Copyright the authors of mermaid', '',
    ].join('\n'));
    keepOnlyPackages(nodeModules, loaded);
    expect(installed()).toEqual(['semver', 'sharp']);
  });

  it('refuses a package that does not say what its license is', () => {
    install({ mermaid: [] });
    writeFileSync(join(nodeModules, 'mermaid/package.json'), '{"name":"mermaid","version":"1.0.0"}');
    expect(() => thirdPartyLicenses(nodeModules, [])).toThrow('mermaid');
  });

  it('includes a single legacy license declaration without guessing between multiple terms', () => {
    install({ formatter: [] });
    const manifest = join(nodeModules, 'formatter/package.json');
    const pkg = { name: 'formatter', version: '1.0.0', author: 'Fixture', licenses: [{ type: 'MIT' }] };
    writeFileSync(manifest, JSON.stringify(pkg));
    expect(thirdPartyLicenses(nodeModules, [])).toContain(standardText('MIT').replace('<year> <copyright holders>', 'Fixture'));
    pkg.licenses.push({ type: 'Invented' });
    writeFileSync(manifest, JSON.stringify(pkg));
    expect(() => thirdPartyLicenses(nodeModules, [])).toThrow('formatter');
  });
});
