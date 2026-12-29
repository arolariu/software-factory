import { context, logs, metrics, propagation, SpanStatusCode, trace } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { AggregationTemporality, InMemoryMetricExporter, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startBackendTelemetry } from '../../../../core/telemetry/sdk.js';
import {
  classifyGitError,
  formatLocalWorkspaceGitSummary,
  getNullHooksPath,
  GitExecError,
  nullHooksPath,
  probeGit,
  runGit,
  type GitRunner,
} from './git-exec.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('probeGit', () => {
  it('returns available: true for Git >= 2.38 (including minor, major, and vendor suffixes)', async () => {
    const cases = [
      { stdout: 'git version 2.38\n', expectedVersion: '2.38' },
      { stdout: 'git version 2.38.0\n', expectedVersion: '2.38.0' },
      { stdout: 'git version 2.45.0\n', expectedVersion: '2.45.0' },
      { stdout: 'git version 2.56.1.vfs.0.1\n', expectedVersion: '2.56.1.vfs.0.1' },
      { stdout: 'git version 2.45.2.windows.1\n', expectedVersion: '2.45.2.windows.1' },
      { stdout: 'git version 2.39.3 (Apple Git-146)\n', expectedVersion: '2.39.3' },
      { stdout: 'git version 3.0.0\n', expectedVersion: '3.0.0' },
    ];

    for (const { stdout, expectedVersion } of cases) {
      const exec: GitRunner = vi.fn().mockResolvedValue({ stdout, stderr: '' });
      const result = await probeGit({ exec });
      expect(result).toEqual({ available: true, version: expectedVersion, reasonCode: null });
      expect(exec).toHaveBeenCalledWith(['--version'], expect.objectContaining({ timeoutMs: expect.any(Number) }));
    }
  });

  it('returns GIT_UNAVAILABLE for Git < 2.38, unparseable output, or ENOENT errors', async () => {
    const oldExec: GitRunner = vi.fn().mockResolvedValue({ stdout: 'git version 2.37.1\n', stderr: '' });
    expect(await probeGit({ exec: oldExec })).toEqual({
      available: false,
      version: '2.37.1',
      reasonCode: 'GIT_UNAVAILABLE',
    });

    const major1Exec: GitRunner = vi.fn().mockResolvedValue({ stdout: 'git version 1.9.5\n', stderr: '' });
    expect(await probeGit({ exec: major1Exec })).toEqual({
      available: false,
      version: '1.9.5',
      reasonCode: 'GIT_UNAVAILABLE',
    });

    const weirdExec: GitRunner = vi.fn().mockResolvedValue({ stdout: 'not-git-output\n', stderr: '' });
    expect(await probeGit({ exec: weirdExec })).toEqual({
      available: false,
      version: null,
      reasonCode: 'GIT_UNAVAILABLE',
    });

    const missingExec: GitRunner = vi.fn().mockRejectedValue(Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }));
    expect(await probeGit({ exec: missingExec })).toEqual({
      available: false,
      version: null,
      reasonCode: 'GIT_UNAVAILABLE',
    });
  });

  it('probes the real local git binary and caches within ttlMs until expiry or force: true', async () => {
    let clock = 1_000;
    const now = () => clock;

    const first = await probeGit({ force: true, ttlMs: 60_000, now });
    expect(first.available).toBe(true);
    expect(first.version).toMatch(/^\d+\.\d+/);
    expect(first.reasonCode).toBeNull();

    // Cached call returns identical object reference within TTL
    clock += 30_000;
    const second = await probeGit({ ttlMs: 60_000, now });
    expect(second).toBe(first);

    // Expired call refreshes
    clock += 60_001;
    const third = await probeGit({ ttlMs: 60_000, now });
    expect(third).toEqual(first);
    expect(third).not.toBe(first);

    // Custom exec always bypasses cache
    const custom = await probeGit({
      exec: async () => ({ stdout: 'git version 2.37.0\n', stderr: '' }),
      now,
    });
    expect(custom.available).toBe(false);
  });
});

describe('nullHooksPath', () => {
  it('returns NUL on win32 and /dev/null on POSIX platforms', () => {
    expect(getNullHooksPath('win32')).toBe('NUL');
    expect(getNullHooksPath('linux')).toBe('/dev/null');
    expect(getNullHooksPath('darwin')).toBe('/dev/null');
    expect(nullHooksPath).toBe(getNullHooksPath(process.platform));
  });
});

describe('runGit', () => {
  it('classifies only authenticated fetch transport failures for stale fallback', async () => {
    const unavailable = "fatal: unable to access 'https://github.com/org/repo.git/': The requested URL returned error: 503";
    const attempt = (command: string, stderr: string, authenticated = true, code: number | string = 128) => runGit([command, 'origin'], {
      cwd: makeTempDir('factory-fetch-'),
      ...(authenticated && { auth: { username: 'x-access-token', token: 'unused' } }),
      exec: async () => { throw Object.assign(new Error('Git failed'), { code, stderr }); },
    });
    await expect(attempt('fetch', unavailable)).rejects.toMatchObject({ transient: 'PROVIDER_UNAVAILABLE' });
    for (const pending of [
      () => attempt('fetch', unavailable, false), () => attempt('ls-remote', unavailable),
      () => attempt('fetch', unavailable, true, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'),
      () => attempt('fetch', `remote: ${unavailable}`), () => attempt('fetch', unavailable.replace('503', '403')),
    ]) {
      await expect(pending()).rejects.toMatchObject({ transient: undefined });
    }
  });

  it('defaults core.hooksPath to nullHooksPath, disables submodules, strips sensitive parent env, and passes auth only in GIT_CONFIG_* env', async () => {
    const prevSecret = process.env['FACTORY_VAULT_SECRET'];
    const prevGhToken = process.env['GITHUB_TOKEN'];
    process.env['FACTORY_VAULT_SECRET'] = 'top-secret-vault-key';
    process.env['GITHUB_TOKEN'] = 'ghp_parent_should_be_stripped';

    try {
      const captured: { args: readonly string[]; options: Parameters<GitRunner>[1] }[] = [];
      const exec: GitRunner = async (args, options) => {
        captured.push({ args, options });
        return { stdout: 'ok\n', stderr: '' };
      };

      const token = 'ghs_superSecretToken_12345';
      const cwd = makeTempDir('factory-cwd-');

      const result = await runGit(['fetch', 'origin', 'main'], {
        cwd,
        auth: { username: 'x-access-token', token },
        env: {
          GIT_AUTHOR_NAME: 'Ada Lovelace',
          GIT_TERMINAL_PROMPT: '1', // Must be overridden back to '0'
        },
        timeoutMs: 15_000,
        exec,
      });

      expect(result).toEqual({ stdout: 'ok\n', stderr: '' });
      expect(captured).toHaveLength(1);
      const call = captured[0]!;

      // Hooks & submodules disabled in argv; auth NEVER in argv
      expect(call.args).toEqual([
        '-c',
        `core.hooksPath=${nullHooksPath}`,
        '-c',
        'submodule.recurse=false',
        '-c',
        'core.longpaths=true',
        'fetch',
        'origin',
        'main',
      ]);
      expect(call.args.join(' ')).not.toContain(token);
      expect(call.args.join(' ')).not.toContain('Authorization');

      // Explicit hooksPath override is honored when provided
      await runGit(['status'], { cwd, hooksPath: '/custom/hooks', exec });
      expect(captured[1]!.args).toEqual([
        '-c',
        'core.hooksPath=/custom/hooks',
        '-c',
        'submodule.recurse=false',
        '-c',
        'core.longpaths=true',
        'status',
      ]);

      // Sensitive parent env stripped; safe git isolation env enforced
      const childEnv = call.options.env!;
      expect(childEnv['FACTORY_VAULT_SECRET']).toBeUndefined();
      expect(childEnv['GITHUB_TOKEN']).toBeUndefined();
      expect(childEnv['GIT_TERMINAL_PROMPT']).toBe('0');
      expect(childEnv['GIT_CONFIG_NOSYSTEM']).toBe('1');
      expect(childEnv['GIT_CONFIG_GLOBAL']).toBe(nullHooksPath);
      expect(childEnv['GIT_AUTHOR_NAME']).toBe('Ada Lovelace');

      // Auth passed via GIT_CONFIG_* in child env
      const expectedEncoded = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
      expect(childEnv['GIT_CONFIG_COUNT']).toBe('1');
      expect(childEnv['GIT_CONFIG_KEY_0']).toBe('http.extraHeader');
      expect(childEnv['GIT_CONFIG_VALUE_0']).toBe(`Authorization: Basic ${expectedEncoded}`);
      expect(call.options.cwd).toBe(cwd);
      expect(call.options.timeoutMs).toBe(15_000);
    } finally {
      if (prevSecret === undefined) delete process.env['FACTORY_VAULT_SECRET'];
      else process.env['FACTORY_VAULT_SECRET'] = prevSecret;
      if (prevGhToken === undefined) delete process.env['GITHUB_TOKEN'];
      else process.env['GITHUB_TOKEN'] = prevGhToken;
    }
  });

  it('redacts raw token and base64 Basic credential from thrown error message, stdout, and stderr', async () => {
    const token = 'ghs_RedactionTestToken_987654321';
    const encoded = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
    const cwd = makeTempDir('factory-cwd-');

    const failingExec: GitRunner = async () => {
      const err = Object.assign(
        new Error(`git failed with token ${token} and header Authorization: Basic ${encoded}`),
        {
          code: 128,
          stdout: `stdout leaked ${token}`,
          stderr: `fatal: authentication failed for Authorization: Basic ${encoded} (${token})`,
        },
      );
      throw err;
    };

    let caught: unknown;
    try {
      await runGit(['push', 'origin', 'HEAD'], {
        cwd,
        auth: { username: 'x-access-token', token },
        exec: failingExec,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(GitExecError);
    const gitErr = caught as GitExecError;
    expect(gitErr.code).toBe(128);
    expect(gitErr.message).not.toContain(token);
    expect(gitErr.message).not.toContain(encoded);
    expect(gitErr.stdout).not.toContain(token);
    expect(gitErr.stdout).not.toContain(encoded);
    expect(gitErr.stderr).not.toContain(token);
    expect(gitErr.stderr).not.toContain(encoded);
    expect(gitErr.stderr).toContain('[REDACTED]');

    // Also handles non-Error throws and Errors without code/stdout/stderr safely
    await expect(
      runGit(['status'], {
        cwd,
        auth: { username: 'x-access-token', token },
        exec: async () => {
          throw `raw string failure leaking ${token}`;
        },
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return err instanceof GitExecError && err.code === null && !err.message.includes(token) && err.message.includes('[REDACTED]');
    });

    await expect(
      runGit(['status'], {
        cwd,
        auth: { username: 'x-access-token', token: '' },
        exec: async () => {
          throw new Error('plain error without metadata');
        },
      }),
    ).rejects.toMatchObject({ code: null, stdout: '', stderr: '' });
  });

  it('executes real git commands with nullHooksPath ignoring planted hooks, never writes credentials to .git/config, and respects AbortSignal', async () => {
    const root = makeTempDir('factory-real-git-');
    const repoDir = join(root, 'repo');
    mkdirSync(repoDir, { recursive: true });

    const token = 'ghs_NeverOnDisk_55555';
    await runGit(['init', '--initial-branch', 'main'], {
      cwd: repoDir,
      auth: { username: 'x-access-token', token },
    });

    const configPath = join(repoDir, '.git', 'config');
    expect(existsSync(configPath)).toBe(true);
    const configContent = readFileSync(configPath, 'utf8');
    expect(configContent).not.toContain(token);
    expect(configContent).not.toContain('extraHeader');

    // A planted pre-commit hook in .git/hooks must NOT execute when core.hooksPath is nullHooksPath
    const hooksDir = join(repoDir, '.git', 'hooks');
    mkdirSync(hooksDir, { recursive: true });
    writeFileSync(join(hooksDir, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    writeFileSync(join(repoDir, 'file.txt'), 'hello\n', 'utf8');
    await runGit(['add', '-A'], { cwd: repoDir });
    await runGit(['commit', '-m', 'Initial commit'], {
      cwd: repoDir,
      env: {
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.test',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.test',
      },
    });

    // Real non-zero exit throws GitExecError
    await expect(
      runGit(['rev-parse', '--verify', 'refs/heads/does-not-exist'], {
        cwd: repoDir,
      }),
    ).rejects.toBeInstanceOf(GitExecError);

    // Pre-aborted AbortSignal rejects cleanly
    const controller = new AbortController();
    controller.abort();
    await expect(
      runGit(['status'], {
        cwd: repoDir,
        signal: controller.signal,
      }),
    ).rejects.toThrow();
  });

  it('emits git.exec.<subcommand> spans and metrics, skips leading flags, and records safe GitExecError without auth leaks', async () => {
    const spans = new InMemorySpanExporter();
    const logExporter = new InMemoryLogRecordExporter();
    const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const reader = new PeriodicExportingMetricReader({ exporter: metricExporter, exportIntervalMillis: 60_000 });
    const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
      spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
      logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
      metricReaders: [reader],
      instrumentations: [],
    });

    const cwd = makeTempDir('factory-git-otel-');
    const token = 'ghp_gitTelemetrySecret12345';
    const encoded = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');

    try {
      await runGit(['rebase', 'origin/main'], {
        cwd,
        exec: async () => ({ stdout: 'rebased\n', stderr: '' }),
      });

      await runGit(['-c', 'user.name=Test', '-C', cwd, 'rev-parse', 'HEAD'], {
        cwd,
        exec: async () => ({ stdout: 'deadbeef\n', stderr: '' }),
      });

      await runGit(['custom-unknown-cmd'], {
        cwd,
        exec: async () => ({ stdout: '', stderr: '' }),
      });

      await probeGit({ exec: async () => ({ stdout: 'git version 2.45.0\n', stderr: '' }) });

      await expect(
        runGit(['push', 'origin', 'HEAD'], {
          cwd,
          auth: { username: 'x-access-token', token },
          exec: async () => {
            throw Object.assign(
              new Error(`fatal: auth failed for ${token} Authorization: Basic ${encoded}`),
              {
                code: 128,
                stdout: `stdout ${token}`,
                stderr: `stderr Authorization: Basic ${encoded}`,
              },
            );
          },
        }),
      ).rejects.toBeInstanceOf(GitExecError);

      const exportedSpans = spans.getFinishedSpans();
      const rebaseSpan = exportedSpans.find((s) => s.name === 'git.exec.rebase');
      expect(rebaseSpan?.attributes).toMatchObject({
        'git.subcommand': 'rebase',
        'git.exit_code': 0,
      });

      const revParseSpan = exportedSpans.find((s) => s.name === 'git.exec.rev-parse');
      expect(revParseSpan?.attributes['git.subcommand']).toBe('rev-parse');

      const otherSpan = exportedSpans.find((s) => s.name === 'git.exec.other');
      expect(otherSpan?.attributes['git.subcommand']).toBe('other');

      const probeSpan = exportedSpans.find((s) => s.name === 'git.probe');
      expect(probeSpan).toBeDefined();

      const failedPushSpan = exportedSpans.find((s) => s.name === 'git.exec.push');
      expect(failedPushSpan?.status.code).toBe(SpanStatusCode.ERROR);
      expect(failedPushSpan?.status.message).toBe('GIT_EXIT_128');
      expect(failedPushSpan?.attributes).toMatchObject({
        'git.subcommand': 'push',
        'git.exit_code': 128,
      });

      const collectedMetrics = await reader.collect();
      const allTelemetry = JSON.stringify({
        spans: exportedSpans,
        metrics: collectedMetrics,
        logs: logExporter.getFinishedLogRecords(),
      });
      expect(allTelemetry).toContain('factory.git.exec.count');
      expect(allTelemetry).toContain('factory.git.exec.duration');
      expect(allTelemetry).toContain('GitExecError');
      expect(allTelemetry).toContain('GIT_EXIT_128');
      expect(allTelemetry).not.toContain(token);
      expect(allTelemetry).not.toContain(encoded);
    } finally {
      await telemetry.shutdown();
      trace.disable();
      logs.disable();
      metrics.disable();
      propagation.disable();
      context.disable();
    }
  });

  it('treats expectedExitCodes as SpanStatusCode.OK without error logs or error.code metric while still throwing GitExecError, and still records errors for unexpected codes or timeouts/aborts', async () => {
    const spans = new InMemorySpanExporter();
    const logExporter = new InMemoryLogRecordExporter();
    const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const reader = new PeriodicExportingMetricReader({ exporter: metricExporter, exportIntervalMillis: 60_000 });
    const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
      spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
      logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
      metricReaders: [reader],
      instrumentations: [],
    });

    const cwd = makeTempDir('factory-git-expected-exit-');
    try {
      // Expected exit code 1 still throws GitExecError but records OK span, no error log, and no error.code metric label
      await expect(
        runGit(['config', '--local', '--get', 'missing.key'], {
          cwd,
          expectedExitCodes: [1],
          exec: async () => {
            throw Object.assign(new Error('exit 1'), { code: 1, stdout: '', stderr: '' });
          },
        }),
      ).rejects.toMatchObject({ name: 'GitExecError', code: 1 });

      // Unexpected exit code 128 when expectedExitCodes: [1] still records ERROR + safe failure + error.code metric
      await expect(
        runGit(['merge-tree', '--write-tree', 'HEAD', 'origin/main'], {
          cwd,
          expectedExitCodes: [1],
          exec: async () => {
            throw Object.assign(new Error('fatal 128'), { code: 128, stdout: '', stderr: 'fatal' });
          },
        }),
      ).rejects.toMatchObject({ name: 'GitExecError', code: 128 });

      // Aborted signal with exit code 1 must NOT be treated as expected
      const controller = new AbortController();
      controller.abort();
      await expect(
        runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], {
          cwd,
          signal: controller.signal,
          expectedExitCodes: [1],
          exec: async () => {
            throw Object.assign(new Error('aborted'), { code: 1, stdout: '', stderr: '' });
          },
        }),
      ).rejects.toBeInstanceOf(GitExecError);

      const exportedSpans = spans.getFinishedSpans();
      const configSpan = exportedSpans.find((s) => s.name === 'git.exec.config');
      expect(configSpan?.status.code).toBe(SpanStatusCode.OK);
      expect(configSpan?.attributes).toMatchObject({
        'git.subcommand': 'config',
        'git.exit_code': 1,
        'operation.outcome': 'success',
      });

      const mergeTreeSpan = exportedSpans.find((s) => s.name === 'git.exec.merge-tree');
      expect(mergeTreeSpan?.status.code).toBe(SpanStatusCode.ERROR);
      expect(mergeTreeSpan?.attributes).toMatchObject({
        'git.subcommand': 'merge-tree',
        'git.exit_code': 128,
        'operation.outcome': 'failure',
      });

      const abortedSpan = exportedSpans.find((s) => s.name === 'git.exec.rev-parse');
      expect(abortedSpan?.status.code).toBe(SpanStatusCode.ERROR);
      expect(abortedSpan?.attributes).toMatchObject({
        'git.subcommand': 'rev-parse',
        'git.timed_out': true,
        'operation.outcome': 'failure',
      });

      const exportedLogs = logExporter.getFinishedLogRecords();
      expect(exportedLogs.some((l) => l.attributes['git.subcommand'] === 'config')).toBe(false);
      expect(exportedLogs.some((l) => l.attributes['git.subcommand'] === 'merge-tree')).toBe(true);
      expect(exportedLogs.some((l) => l.attributes['git.subcommand'] === 'rev-parse')).toBe(true);

      const collected = await reader.collect();
      const countAttributes = collected.resourceMetrics.scopeMetrics
        .flatMap((sm) => sm.metrics)
        .filter((m) => m.descriptor.name === 'factory.git.exec.count')
        .flatMap((m) => m.dataPoints.map((dp) => dp.attributes));
      const configAttrs = countAttributes.find((attrs) => attrs['git.subcommand'] === 'config');
      expect(configAttrs).toEqual({
        'git.subcommand': 'config',
        'operation.outcome': 'success',
      });
      const mergeTreeAttrs = countAttributes.find((attrs) => attrs['git.subcommand'] === 'merge-tree');
      expect(mergeTreeAttrs).toMatchObject({
        'git.subcommand': 'merge-tree',
        'operation.outcome': 'failure',
        'error.code': 'GIT_EXIT_128',
      });
    } finally {
      await telemetry.shutdown();
      trace.disable();
      logs.disable();
      metrics.disable();
      propagation.disable();
      context.disable();
    }
  });

  it('sets SpanStatusCode.OK and SpanStatusCode.ERROR on probeGit spans for both cache miss and cache hit', async () => {
    const spans = new InMemorySpanExporter();
    const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
      spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
      instrumentations: [],
    });
    const prevPath = process.env['PATH'];
    let clock = 10_000;
    const now = () => clock;

    try {
      // Available: cache miss -> OK, then cache hit -> OK
      const okMiss = await probeGit({ force: true, ttlMs: 60_000, now });
      expect(okMiss.available).toBe(true);
      clock += 1_000;
      const okHit = await probeGit({ ttlMs: 60_000, now });
      expect(okHit).toBe(okMiss);

      // Unavailable: cache miss -> ERROR, then cache hit -> ERROR
      process.env['PATH'] = '';
      const errMiss = await probeGit({ force: true, ttlMs: 60_000, now });
      expect(errMiss.available).toBe(false);
      clock += 1_000;
      const errHit = await probeGit({ ttlMs: 60_000, now });
      expect(errHit).toBe(errMiss);

      const probeSpans = spans.getFinishedSpans().filter((s) => s.name === 'git.probe');
      expect(probeSpans).toHaveLength(4);

      expect(probeSpans[0]?.attributes).toMatchObject({ cache: 'miss', 'operation.outcome': 'success' });
      expect(probeSpans[0]?.status.code).toBe(SpanStatusCode.OK);

      expect(probeSpans[1]?.attributes).toMatchObject({ cache: 'hit', 'operation.outcome': 'success' });
      expect(probeSpans[1]?.status.code).toBe(SpanStatusCode.OK);

      expect(probeSpans[2]?.attributes).toMatchObject({
        cache: 'miss',
        'operation.outcome': 'failure',
        'reason.code': 'GIT_UNAVAILABLE',
      });
      expect(probeSpans[2]?.status.code).toBe(SpanStatusCode.ERROR);

      expect(probeSpans[3]?.attributes).toMatchObject({
        cache: 'hit',
        'operation.outcome': 'failure',
        'reason.code': 'GIT_UNAVAILABLE',
      });
      expect(probeSpans[3]?.status.code).toBe(SpanStatusCode.ERROR);
    } finally {
      if (prevPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = prevPath;
      await probeGit({ force: true });
      await telemetry.shutdown();
      trace.disable();
      logs.disable();
      metrics.disable();
      propagation.disable();
      context.disable();
    }
  });
});

describe('classifyGitError and formatLocalWorkspaceGitSummary', () => {
  it('classifies locked-file git clean failures as local and caps/sanitizes locked paths', () => {
    const err = new GitExecError('Command failed: git clean -fd', {
      code: 1,
      subcommand: 'clean',
      stdout: '',
      stderr: [
        'warning: failed to remove .visual-evidence-after-vite.err.log: Invalid argument',
        'warning: failed to remove .visual-evidence-after-vite.log: Invalid argument',
        'warning: failed to remove .visual-evidence-base-vite.err.log: Invalid argument',
        'warning: failed to remove .visual-evidence-base-vite.log: Invalid argument',
      ].join('\n'),
    });

    const classification = classifyGitError(err);
    expect(classification).toEqual({
      scope: 'local',
      lockedPaths: [
        '.visual-evidence-after-vite.err.log',
        '.visual-evidence-after-vite.log',
        '.visual-evidence-base-vite.err.log',
        '.visual-evidence-base-vite.log',
      ],
    });
    expect(formatLocalWorkspaceGitSummary(err, classification)).toBe(
      'Local workspace git clean failed because files are locked (.visual-evidence-after-vite.err.log, .visual-evidence-after-vite.log, .visual-evidence-base-vite.err.log (+1 more))',
    );
  });

  it('extracts unlink and index.lock paths without leaking absolute host directories', () => {
    const err = new GitExecError('fatal: unable to lock', {
      code: 128,
      subcommand: 'fetch',
      stdout: '',
      stderr: [
        "error: unable to unlink old 'C:\\Users\\secret-owner\\repo\\dist\\app.js': Permission denied",
        "fatal: Unable to create 'C:/Users/secret-owner/repo/.git/index.lock': File exists.",
      ].join('\n'),
    });

    const classification = classifyGitError(err);
    expect(classification.scope).toBe('local');
    expect(classification.lockedPaths).toEqual(['dist/app.js', '.git/index.lock']);
    expect(formatLocalWorkspaceGitSummary(err, classification)).not.toContain('secret-owner');
  });

  it('classifies remote transport failures as remote and formats generic local errors cleanly', () => {
    const remoteErr = new GitExecError('fatal: Could not resolve host: github.com', {
      code: 128,
      subcommand: 'fetch',
      stdout: '',
      stderr: 'fatal: Could not resolve host: github.com',
    });
    expect(classifyGitError(remoteErr)).toEqual({ scope: 'remote', lockedPaths: [] });

    const genericLocal = new GitExecError('git failed', { code: null, stdout: '', stderr: '' });
    expect(genericLocal.subcommand).toBe('other');
    expect(classifyGitError(genericLocal)).toEqual({ scope: 'local', lockedPaths: [] });
    expect(formatLocalWorkspaceGitSummary(genericLocal)).toBe('Local workspace git failed');

    const exitCodeLocal = new GitExecError('git reset failed', {
      code: 128,
      subcommand: 'reset',
      stdout: '',
      stderr: 'fatal: corrupt object',
    });
    expect(formatLocalWorkspaceGitSummary(exitCodeLocal)).toBe('Local workspace git reset failed (exit 128)');
  });

  it('populates subcommand on GitExecError thrown by runGit', async () => {
    const cwd = makeTempDir('factory-git-subcommand-');
    await expect(
      runGit(['clean', '-fd'], {
        cwd,
        exec: async () => {
          throw Object.assign(new Error('clean failed'), {
            code: 1,
            stdout: '',
            stderr: 'warning: failed to remove locked.log: Invalid argument',
          });
        },
      }),
    ).rejects.toMatchObject({ name: 'GitExecError', subcommand: 'clean', code: 1 });
  });
});

