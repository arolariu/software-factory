import { execFileSync, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The Playwright server must get its real polling and graceful-shutdown deadlines.
vi.unmock('node:timers/promises');

const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const runParallelPath = resolve(repoRoot, 'scripts/run-parallel.mjs');
const tsLoaderUrl = pathToFileURL(resolve(repoRoot, 'scripts/ts-loader.mjs')).href;
const runTsEntryPath = resolve(repoRoot, 'scripts/run-ts-entry.mjs');

describe('tooling scripts', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it('runs multiple tasks concurrently without interleaving output and exits 0 when all pass', async () => {
    const { runParallelTasks } = (await import(pathToFileURL(runParallelPath).href)) as {
      runParallelTasks: (
        tasks: readonly { label: string; command: string }[],
        options?: { cwd?: string; env?: NodeJS.ProcessEnv; write?: (text: string) => void },
      ) => Promise<{ exitCode: number }>;
    };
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
    const { runParallelTasks } = (await import(pathToFileURL(runParallelPath).href)) as {
      runParallelTasks: (
        tasks: readonly { label: string; command: string }[],
        options?: { write?: (text: string) => void },
      ) => Promise<{ exitCode: number }>;
    };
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

  it('starts an isolated unclaimed server on the requested port and cleans up its temp data directory on shutdown', async () => {
    const webserverScript = resolve(repoRoot, 'scripts/playwright-webserver.mjs');
    const { startPlaywrightWebServer } = (await import(pathToFileURL(webserverScript).href)) as {
      startPlaywrightWebServer: (port: number, serverArgs?: string[]) => Promise<{
        dataDir: string;
        origin: string;
        child: ChildProcess;
        stop: () => Promise<void>;
      }>;
    };
    const probePort = Number(
      execFileSync(
        process.execPath,
        ['-e', 'const s=require("node:net").createServer();s.listen(0,"127.0.0.1",()=>{process.stdout.write(String(s.address().port));s.close();});'],
        { encoding: 'utf8' },
      ).trim(),
    );
    const artifacts = mkdtempSync(join(tmpdir(), 'sf-webserver-assets-'));
    tempDirs.push(artifacts);
    const stamp = { revision: 'c'.repeat(40), builtAt: null, runUrl: null };
    mkdirSync(join(artifacts, 'web', 'assets'), { recursive: true });
    writeFileSync(join(artifacts, 'web', 'index.html'), '<main>Portal</main>');
    writeFileSync(join(artifacts, 'build.json'), JSON.stringify(stamp));

    // Run the real server against fixture assets; only Playwright needs a production build.
    vi.stubEnv('OTEL_SDK_DISABLED', 'true');
    const serverArgs = [
      '--import', tsLoaderUrl, '--input-type=module', '-e',
      "import { runCli } from './src/server/main.js'; await runCli(process.env, process.argv, process.argv[1]);",
      artifacts,
    ];
    const handle = await startPlaywrightWebServer(probePort, serverArgs);
    try {
      const health = await fetch(`${handle.origin}/healthz`);
      expect(health.status).toBe(200);
      expect(await (await fetch(`${handle.origin}/api/build`)).json()).toEqual(stamp);
      const setup = (await (await fetch(`${handle.origin}/api/setup/status`)).json()) as { state: string };
      expect(setup.state).toBe('unclaimed');
      const duplicate = startPlaywrightWebServer(probePort, serverArgs).then((other) => other.stop());
      await expect(duplicate).rejects.toMatchObject({ code: 'EADDRINUSE' });
    } finally {
      await handle.stop();
    }
    expect(handle.child.exitCode ?? handle.child.signalCode).not.toBeNull();
    const { existsSync } = await import('node:fs');
    expect(existsSync(handle.dataDir)).toBe(false);
  });

  it('reports non-zero exit code when a child task in run-parallel.mjs closes with code === null from a signal', async () => {
    const { runParallelTasks } = (await import(pathToFileURL(runParallelPath).href)) as {
      runParallelTasks: (
        tasks: readonly { label: string; command: string }[],
        options?: { write?: (text: string) => void; spawnFn?: () => unknown },
      ) => Promise<{ exitCode: number }>;
    };
    const fakeSpawn = () => {
      const ee = new EventEmitter() as EventEmitter & {
        exitCode: number | null;
        pid: number;
        stdout: EventEmitter & { setEncoding: () => void; destroy: () => void };
        stderr: EventEmitter & { setEncoding: () => void; destroy: () => void };
        kill: () => void;
      };
      ee.exitCode = null;
      ee.pid = 999999;
      ee.stdout = Object.assign(new EventEmitter(), { setEncoding() {}, destroy() {} });
      ee.stderr = Object.assign(new EventEmitter(), { setEncoding() {}, destroy() {} });
      ee.kill = () => {};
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

  it('cleans up children and exits non-zero when run-parallel.mjs abort signal or SIGTERM fires', async () => {
    const { existsSync, readFileSync } = await import('node:fs');
    const { runParallelTasks } = (await import(pathToFileURL(runParallelPath).href)) as {
      runParallelTasks: (
        tasks: readonly { label: string; command: string }[],
        options?: { write?: (text: string) => void; signal?: AbortSignal },
      ) => Promise<{ exitCode: number }>;
    };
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

  it('strips trailing --dist before -- and forwards SIGTERM to child in run-ts-entry.mjs', async () => {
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

    // Verify SIGTERM forwarding to child process
    const sigMarker = join(root, 'sigterm.txt');
    writeFileSync(
      join(root, 'src/daemon.ts'),
      `import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => { writeFileSync(${JSON.stringify(sigMarker)}, 'caught-sigterm'); process.exit(0); });
console.log('daemon-ready');
setInterval(() => {}, 10000);
`,
    );
    const { spawn } = await import('node:child_process');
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
    if (process.platform !== 'win32') {
      const { readFileSync } = await import('node:fs');
      expect(readFileSync(sigMarker, 'utf8')).toBe('caught-sigterm');
    }
  });

  it('requires dist/build.json alongside main.js and web/index.html in hasCompleteDistArtifacts', async () => {
    const webserverScript = resolve(repoRoot, 'scripts/playwright-webserver.mjs');
    const { hasCompleteDistArtifacts } = (await import(pathToFileURL(webserverScript).href)) as {
      hasCompleteDistArtifacts: (rootDir: string) => boolean;
    };
    const fakeRoot = mkdtempSync(join(tmpdir(), 'sf-pw-artifacts-'));
    tempDirs.push(fakeRoot);
    mkdirSync(join(fakeRoot, 'dist/server'), { recursive: true });
    mkdirSync(join(fakeRoot, 'dist/web/assets'), { recursive: true });
    writeFileSync(join(fakeRoot, 'dist/server/main.js'), '// main\n');
    writeFileSync(join(fakeRoot, 'dist/web/index.html'), '<html></html>\n');

    expect(hasCompleteDistArtifacts(fakeRoot)).toBe(false);
    writeFileSync(join(fakeRoot, 'dist/build.json'), '{"revision":null,"builtAt":null,"runUrl":null}\n');
    expect(hasCompleteDistArtifacts(fakeRoot)).toBe(true);
  });

  it('copies SQL migrations, replaces stale dist/agents, normalizes timestamps, and rejects invalid stamps in buildArtifacts', async () => {
    const { existsSync, readFileSync } = await import('node:fs');
    const buildArtifactsScript = resolve(repoRoot, 'scripts/build-artifacts.mjs');
    const { buildArtifacts } = (await import(pathToFileURL(buildArtifactsScript).href)) as {
      buildArtifacts: (options?: {
        rootDir?: string;
        env?: NodeJS.ProcessEnv;
      }) => { revision: string | null; builtAt: string | null; runUrl: string | null };
    };

    const fakeRoot = mkdtempSync(join(tmpdir(), 'sf-build-artifacts-'));
    tempDirs.push(fakeRoot);
    mkdirSync(join(fakeRoot, 'src/server/core/persistence/migrations'), { recursive: true });
    writeFileSync(join(fakeRoot, 'src/server/core/persistence/migrations/001-init.sql'), 'CREATE TABLE t (x INT);\n');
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
      revision: sha,
      builtAt: '2026-12-17T10:00:00.000Z',
      runUrl,
    });
    expect(JSON.parse(readFileSync(join(fakeRoot, 'dist/build.json'), 'utf8'))).toEqual(stamp);
    expect(existsSync(join(fakeRoot, 'dist/server/core/persistence/migrations/001-init.sql'))).toBe(true);
    expect(existsSync(join(fakeRoot, 'dist/agents/factory-planner/SKILL.md'))).toBe(true);
    expect(existsSync(join(fakeRoot, 'dist/agents/stale-dir/old.txt'))).toBe(false);

    expect(() =>
      buildArtifacts({ rootDir: fakeRoot, env: { BUILD_REVISION: 'not-a-sha' } }),
    ).toThrow('Invalid BUILD_REVISION');
    expect(() =>
      buildArtifacts({ rootDir: fakeRoot, env: { BUILD_REVISION: sha, BUILD_TIMESTAMP: '2026-02-30T00:00:00.000Z' } }),
    ).toThrow('Invalid BUILD_TIMESTAMP');
    expect(() =>
      buildArtifacts({ rootDir: fakeRoot, env: { BUILD_REVISION: sha, BUILD_RUN_URL: 'https://evil.example/runs/1' } }),
    ).toThrow('Invalid BUILD_RUN_URL');

    rmSync(join(fakeRoot, 'src/server/core/persistence/migrations/001-init.sql'));
    rmSync(join(fakeRoot, 'dist/build.json'));
    expect(() => buildArtifacts({ rootDir: fakeRoot, env: { BUILD_REVISION: sha } }))
      .toThrow(/no SQL migrations/i);
    expect(existsSync(join(fakeRoot, 'dist/build.json'))).toBe(false);
  });
});
