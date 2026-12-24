import { constants as fsConstants } from 'node:fs';
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Value } from 'typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TelemetryRecordSchema,
  type LogTelemetryRecord,
  type MetricTelemetryRecord,
  type TelemetryRecord,
  type TraceTelemetryRecord,
} from '../../../shared/core/telemetry-schemas.js';
import {
  createTelemetrySink,
  type TelemetryRecordInput,
  type TelemetrySinkFileHandle,
  type TelemetrySinkFs,
  type TelemetrySinkStats,
} from './sink.js';

function dirStats(): TelemetrySinkStats {
  return {
    size: 0,
    isSymbolicLink: () => false,
    isDirectory: () => true,
    isFile: () => false,
  };
}

function fileStats(size = 0): TelemetrySinkStats {
  return {
    size,
    isSymbolicLink: () => false,
    isDirectory: () => false,
    isFile: () => true,
  };
}

function symlinkStats(): TelemetrySinkStats {
  return {
    size: 0,
    isSymbolicLink: () => true,
    isDirectory: () => false,
    isFile: () => false,
  };
}

function enoentError(): Error & { code: string } {
  return Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
}

function createMockHandle(
  onWrite: (data: string) => Promise<void> | void = () => undefined,
  opts: { stats?: TelemetrySinkStats; onClose?: () => void; chmod?: (mode: number) => Promise<void> } = {},
): TelemetrySinkFileHandle {
  return {
    stat: vi.fn(async () => opts.stats ?? fileStats(0)),
    writeFile: vi.fn(async (data: string) => {
      await onWrite(data);
    }),
    ...(opts.chmod ? { chmod: opts.chmod } : {}),
    close: vi.fn(async () => {
      opts.onClose?.();
    }),
  };
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sf-telemetry-sink-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function traceInput(overrides: Partial<Omit<TraceTelemetryRecord, 'seq'>> = {}): TelemetryRecordInput {
  return {
    ts: '2026-12-13T12:00:00.000Z',
    signal: 'trace',
    source: 'server',
    service: 'software-factory',
    traceId: 'a'.repeat(32),
    spanId: 'b'.repeat(16),
    name: 'GET /api/runs',
    kind: 'server',
    status: 'ok',
    durationMs: 12.5,
    attrs: { 'http.request.method': 'GET', 'http.route': '/api/runs' },
    ...overrides,
  };
}

function metricInput(overrides: Partial<Omit<MetricTelemetryRecord, 'seq'>> = {}): TelemetryRecordInput {
  return {
    ts: '2026-12-13T12:00:01.000Z',
    signal: 'metric',
    source: 'server',
    service: 'software-factory',
    name: 'http.server.request.count',
    kind: 'counter',
    unit: '1',
    attrs: { 'http.request.method': 'GET' },
    value: 1,
    ...overrides,
  };
}

function logInput(overrides: Partial<Omit<LogTelemetryRecord, 'seq'>> = {}): TelemetryRecordInput {
  return {
    ts: '2026-12-13T12:00:02.000Z',
    signal: 'log',
    source: 'server',
    service: 'software-factory',
    traceId: 'a'.repeat(32),
    spanId: 'b'.repeat(16),
    level: 'info',
    event: 'SERVER_STARTED',
    attrs: { 'operation.outcome': 'ok' },
    ...overrides,
  };
}

describe('TelemetrySink', () => {
  it('assigns monotonic seq starting at 1 and never throws when stdout or subscribers throw', () => {
    const sink = createTelemetrySink();
    const throwingStdout = {
      write: vi.fn(() => {
        throw new Error('stdout broken');
      }),
    };
    sink.attachStdout(throwingStdout);

    const healthyReceived: TelemetryRecord[] = [];
    sink.subscribe({}, () => {
      throw new Error('listener boom');
    });
    sink.subscribe({}, (record) => {
      healthyReceived.push(record);
    });

    const first = sink.write(traceInput());
    const second = sink.write(logInput());

    expect(first.seq).toBe(1);
    expect(second.seq).toBe(2);
    expect(sink.lastSeq()).toBe(2);
    expect(throwingStdout.write).toHaveBeenCalledTimes(2);
    expect(healthyReceived.map((r) => r.seq)).toEqual([1, 2]);
  });

  it('buffers early-boot records and flushes them in seq order on attachStdout and attachFileSink', async () => {
    const dataDir = await makeTempDir();
    const sink = createTelemetrySink();

    sink.write(traceInput({ name: 'server.startup' }));
    sink.write(logInput({ event: 'DB_MIGRATED' }));

    const stdoutLines: string[] = [];
    sink.attachStdout({
      write(chunk: string | Uint8Array): boolean {
        stdoutLines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      },
    });
    sink.attachFileSink(dataDir);

    sink.write(metricInput({ name: 'factory.process.uptime', kind: 'gauge', value: 5 }));
    await sink.flushAndClose();

    expect(stdoutLines).toHaveLength(3);
    const stdoutParsed = stdoutLines.map((line) => JSON.parse(line) as TelemetryRecord);
    expect(stdoutParsed.map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(stdoutParsed.every((r) => Value.Check(TelemetryRecordSchema, r))).toBe(true);

    const filePath = path.join(dataDir, 'telemetry', 'otel.ndjson');
    const fileContent = await readFile(filePath, 'utf8');
    const fileLines = fileContent.trim().split('\n');
    expect(fileLines).toHaveLength(3);
    const fileParsed = fileLines.map((line) => JSON.parse(line) as TelemetryRecord);
    expect(fileParsed.map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(fileParsed.every((r) => Value.Check(TelemetryRecordSchema, r))).toBe(true);
  });

  it('creates telemetry directory with 0o700 mode and file with 0o600 mode using safe open flags', async () => {
    const expectedDir = path.join('/fake/data', 'telemetry');
    const expectedFile = path.join(expectedDir, 'otel.ndjson');
    const mkdirCalls: Array<{ path: string; mode: number }> = [];
    const chmodCalls: Array<{ path: string; mode: number }> = [];
    const openCalls: Array<{ path: string; flags: number; mode: number }> = [];
    let dirExists = false;
    let fileExists = false;
    const handleClosed = vi.fn();

    const mockFs: TelemetrySinkFs = {
      mkdir: vi.fn(async (dirPath, opts) => {
        mkdirCalls.push({ path: dirPath, mode: opts.mode });
        dirExists = true;
        return undefined;
      }),
      lstat: vi.fn(async (targetPath) => {
        if (targetPath === expectedDir && dirExists) return dirStats();
        if (targetPath === expectedFile && fileExists) return fileStats(0);
        throw enoentError();
      }),
      chmod: vi.fn(async (targetPath, mode) => {
        chmodCalls.push({ path: targetPath, mode });
      }),
      open: vi.fn(async (filePath, flags, mode) => {
        openCalls.push({ path: filePath, flags, mode });
        fileExists = true;
        return createMockHandle(() => undefined, { onClose: handleClosed });
      }),
      rename: vi.fn(async () => undefined),
      rm: vi.fn(async () => undefined),
    };

    const sink = createTelemetrySink({ fs: mockFs });
    sink.attachFileSink('/fake/data');
    sink.write(logInput());
    await sink.flushAndClose();

    const expectedFlags =
      fsConstants.O_WRONLY
      | fsConstants.O_APPEND
      | fsConstants.O_CREAT
      | (fsConstants.O_NOFOLLOW ?? 0);
    expect(mkdirCalls).toEqual([{ path: expectedDir, mode: 0o700 }]);
    expect(openCalls).toEqual([{ path: expectedFile, flags: expectedFlags, mode: 0o600 }]);
    expect(chmodCalls).toContainEqual({ path: expectedDir, mode: 0o700 });
    expect(chmodCalls).toContainEqual({ path: expectedFile, mode: 0o600 });
    expect(handleClosed).toHaveBeenCalledTimes(1);

    if (process.platform !== 'win32') {
      const realDir = await makeTempDir();
      const realSink = createTelemetrySink();
      realSink.attachFileSink(realDir);
      realSink.write(logInput());
      await realSink.flushAndClose();
      const realDirStat = await stat(path.join(realDir, 'telemetry'));
      const realFileStat = await stat(path.join(realDir, 'telemetry', 'otel.ndjson'));
      expect(realDirStat.mode & 0o777).toBe(0o700);
      expect(realFileStat.mode & 0o777).toBe(0o600);
    }
  });

  it('rejects symlink telemetry directory and symlink otel.ndjson / otel.1.ndjson without writing or rotating', async () => {
    const dir = path.join('/fake/symdir', 'telemetry');
    const openSpy1 = vi.fn();
    const symlinkDirFs: TelemetrySinkFs = {
      mkdir: vi.fn(async () => undefined),
      lstat: vi.fn(async (targetPath) => {
        if (targetPath === dir) return symlinkStats();
        throw enoentError();
      }),
      chmod: vi.fn(async () => undefined),
      open: openSpy1,
      rename: vi.fn(async () => undefined),
      rm: vi.fn(async () => undefined),
    };
    const sink1 = createTelemetrySink({ fs: symlinkDirFs });
    sink1.attachFileSink('/fake/symdir');
    sink1.write(logInput({ event: 'BLOCKED_DIR_SYMLINK' }));
    await sink1.flushAndClose();
    expect(openSpy1).not.toHaveBeenCalled();
    expect(sink1.droppedCount()).toBe(1);

    // Symlink active file otel.ndjson rejected before open
    const activeDir = path.join('/fake/symfile', 'telemetry');
    const activePath = path.join(activeDir, 'otel.ndjson');
    const openSpy2 = vi.fn();
    const symlinkFileFs: TelemetrySinkFs = {
      mkdir: vi.fn(async () => undefined),
      lstat: vi.fn(async (targetPath) => {
        if (targetPath === activeDir) return dirStats();
        if (targetPath === activePath) return symlinkStats();
        throw enoentError();
      }),
      chmod: vi.fn(async () => undefined),
      open: openSpy2,
      rename: vi.fn(async () => undefined),
      rm: vi.fn(async () => undefined),
    };
    const sink2 = createTelemetrySink({ fs: symlinkFileFs });
    sink2.attachFileSink('/fake/symfile');
    sink2.write(logInput({ event: 'BLOCKED_ACTIVE_SYMLINK' }));
    await sink2.flushAndClose();
    expect(openSpy2).not.toHaveBeenCalled();
    expect(sink2.droppedCount()).toBe(1);

    // Non-file handle stat rejected and handle closed without writing
    const writeSpy3 = vi.fn();
    const closeSpy3 = vi.fn();
    const badFstatFs: TelemetrySinkFs = {
      mkdir: vi.fn(async () => undefined),
      lstat: vi.fn(async (targetPath) => {
        if (targetPath.endsWith('telemetry')) return dirStats();
        throw enoentError();
      }),
      chmod: vi.fn(async () => undefined),
      open: vi.fn(async () => createMockHandle(writeSpy3, { stats: symlinkStats(), onClose: closeSpy3 })),
      rename: vi.fn(async () => undefined),
      rm: vi.fn(async () => undefined),
    };
    const sink3 = createTelemetrySink({ fs: badFstatFs });
    sink3.attachFileSink('/fake/badfstat');
    sink3.write(logInput({ event: 'BLOCKED_FSTAT' }));
    await sink3.flushAndClose();
    expect(writeSpy3).not.toHaveBeenCalled();
    expect(closeSpy3).toHaveBeenCalledTimes(1);
    expect(sink3.droppedCount()).toBe(1);

    // Symlink backup file otel.1.ndjson rejected before rm/rename
    const rotDir = path.join('/fake/symbackup', 'telemetry');
    const rotActive = path.join(rotDir, 'otel.ndjson');
    const rotBackup = path.join(rotDir, 'otel.1.ndjson');
    const rmSpy = vi.fn(async () => undefined);
    const renameSpy = vi.fn(async () => undefined);
    const symlinkBackupFs: TelemetrySinkFs = {
      mkdir: vi.fn(async () => undefined),
      lstat: vi.fn(async (targetPath) => {
        if (targetPath === rotDir) return dirStats();
        if (targetPath === rotActive) return fileStats(500);
        if (targetPath === rotBackup) return symlinkStats();
        throw enoentError();
      }),
      chmod: vi.fn(async () => undefined),
      open: vi.fn(async () => createMockHandle()),
      rename: renameSpy,
      rm: rmSpy,
    };
    const sink4 = createTelemetrySink({ maxFileBytes: 100, fs: symlinkBackupFs });
    sink4.attachFileSink('/fake/symbackup');
    sink4.write(logInput({ event: 'BLOCKED_BACKUP_SYMLINK' }));
    await sink4.flushAndClose();
    expect(rmSpy).not.toHaveBeenCalled();
    expect(renameSpy).not.toHaveBeenCalled();
    expect(sink4.droppedCount()).toBe(1);

    // Non-directory at telemetry dir path, non-ENOENT lstat errors, non-file at activePath,
    // missing active file during rotation, non-ignorable chmod EPERM, and throwing handle.close()
    const fileAtDirFs: TelemetrySinkFs = {
      mkdir: vi.fn(async () => undefined),
      lstat: vi.fn(async () => fileStats(10)),
      chmod: vi.fn(async () => undefined),
      open: vi.fn(async () => createMockHandle()),
      rename: vi.fn(async () => undefined),
      rm: vi.fn(async () => undefined),
    };
    const sink5 = createTelemetrySink({ fs: fileAtDirFs });
    sink5.attachFileSink('/fake/file-at-dir');
    sink5.write(logInput());
    await sink5.flushAndClose();
    expect(sink5.droppedCount()).toBe(1);

    const lstatAccessErrFs: TelemetrySinkFs = {
      mkdir: vi.fn(async () => undefined),
      lstat: vi.fn(async (targetPath) => {
        if (targetPath.endsWith('telemetry')) return dirStats();
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }),
      chmod: vi.fn(async () => undefined),
      open: vi.fn(async () => createMockHandle()),
      rename: vi.fn(async () => undefined),
      rm: vi.fn(async () => undefined),
    };
    const sink6 = createTelemetrySink({ fs: lstatAccessErrFs });
    sink6.attachFileSink('/fake/eacces-file');
    sink6.write(logInput());
    await sink6.flushAndClose();
    expect(sink6.droppedCount()).toBe(1);

    const dirAtFileFs: TelemetrySinkFs = {
      mkdir: vi.fn(async () => undefined),
      lstat: vi.fn(async () => dirStats()),
      chmod: vi.fn(async () => undefined),
      open: vi.fn(async () => createMockHandle()),
      rename: vi.fn(async () => undefined),
      rm: vi.fn(async () => undefined),
    };
    const sink7 = createTelemetrySink({ fs: dirAtFileFs });
    sink7.attachFileSink('/fake/dir-at-file');
    sink7.write(logInput());
    await sink7.flushAndClose();
    expect(sink7.droppedCount()).toBe(1);

    // Active file vanished between init and rotation -> resets bytes and appends cleanly even if handle.close throws
    let activeLstatCount = 0;
    const writtenAfterVanish: string[] = [];
    const vanishedActiveFs: TelemetrySinkFs = {
      mkdir: vi.fn(async () => undefined),
      lstat: vi.fn(async (targetPath) => {
        if (targetPath.endsWith('telemetry')) return dirStats();
        if (targetPath.endsWith('otel.ndjson')) {
          activeLstatCount += 1;
          if (activeLstatCount === 1) return fileStats(500);
          throw enoentError();
        }
        throw enoentError();
      }),
      chmod: vi.fn(async () => undefined),
      open: vi.fn(async () => ({
        stat: vi.fn(async () => fileStats(0)),
        writeFile: vi.fn(async (data: string) => { writtenAfterVanish.push(data); }),
        close: vi.fn(async () => { throw new Error('close failed'); }),
      })),
      rename: vi.fn(async () => undefined),
      rm: vi.fn(async () => undefined),
    };
    const sink8 = createTelemetrySink({ maxFileBytes: 100, fs: vanishedActiveFs });
    sink8.attachFileSink('/fake/vanished');
    sink8.write(logInput({ event: 'AFTER_VANISH' }));
    await sink8.flushAndClose();
    expect(writtenAfterVanish).toHaveLength(1);
    expect(sink8.droppedCount()).toBe(0);

    // Non-ignorable chmod EPERM fails safely and drops
    const chmodEpermFs: TelemetrySinkFs = {
      mkdir: vi.fn(async () => undefined),
      lstat: vi.fn(async (targetPath) => {
        if (targetPath.endsWith('telemetry')) return dirStats();
        throw enoentError();
      }),
      chmod: vi.fn(async () => {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      }),
      open: vi.fn(async () => createMockHandle()),
      rename: vi.fn(async () => undefined),
      rm: vi.fn(async () => undefined),
    };
    const sink9 = createTelemetrySink({ fs: chmodEpermFs });
    sink9.attachFileSink('/fake/chmod-eperm');
    sink9.write(logInput());
    await sink9.flushAndClose();
    expect(sink9.droppedCount()).toBe(1);
  });

  it('enforces 0o700 on pre-existing permissive dir and 0o600 on pre-existing active and rotated files', async () => {
    const preDir = path.join('/fake/permissive', 'telemetry');
    const preActive = path.join(preDir, 'otel.ndjson');
    const preBackup = path.join(preDir, 'otel.1.ndjson');
    const chmodCalls: Array<{ path: string; mode: number }> = [];
    let backupCreated = false;

    const permissiveFs: TelemetrySinkFs = {
      mkdir: vi.fn(async () => undefined),
      lstat: vi.fn(async (targetPath) => {
        if (targetPath === preDir) return dirStats();
        if (targetPath === preActive) return fileStats(500);
        if (targetPath === preBackup && backupCreated) return fileStats(500);
        throw enoentError();
      }),
      chmod: vi.fn(async (targetPath, mode) => {
        chmodCalls.push({ path: targetPath, mode });
      }),
      open: vi.fn(async () => createMockHandle()),
      rename: vi.fn(async () => {
        backupCreated = true;
      }),
      rm: vi.fn(async () => undefined),
    };

    const sink = createTelemetrySink({ maxFileBytes: 100, fs: permissiveFs });
    sink.attachFileSink('/fake/permissive');
    sink.write(logInput({ event: 'ENFORCE_PERMS' }));
    await sink.flushAndClose();

    expect(sink.droppedCount()).toBe(0);
    expect(chmodCalls).toContainEqual({ path: preDir, mode: 0o700 });
    expect(chmodCalls).toContainEqual({ path: preActive, mode: 0o600 });
    expect(chmodCalls).toContainEqual({ path: preBackup, mode: 0o600 });

    // Non-POSIX chmod errors (ENOSYS) are safely ignored without dropping lines
    const enosysFs: TelemetrySinkFs = {
      mkdir: vi.fn(async () => undefined),
      lstat: vi.fn(async (targetPath) => {
        if (targetPath.endsWith('telemetry')) return dirStats();
        throw enoentError();
      }),
      chmod: vi.fn(async () => {
        throw Object.assign(new Error('ENOSYS'), { code: 'ENOSYS' });
      }),
      open: vi.fn(async () => createMockHandle()),
      rename: vi.fn(async () => undefined),
      rm: vi.fn(async () => undefined),
    };
    const enosysSink = createTelemetrySink({ fs: enosysFs });
    enosysSink.attachFileSink('/fake/enosys');
    enosysSink.write(logInput({ event: 'ENOSYS_OK' }));
    await enosysSink.flushAndClose();
    expect(enosysSink.droppedCount()).toBe(0);

    if (process.platform !== 'win32') {
      const realDataDir = await makeTempDir();
      const realTelDir = path.join(realDataDir, 'telemetry');
      const realActivePath = path.join(realTelDir, 'otel.ndjson');
      await (await import('node:fs/promises')).mkdir(realTelDir, { recursive: true, mode: 0o755 });
      await chmod(realTelDir, 0o755);
      await writeFile(realActivePath, `${JSON.stringify({ ...logInput(), seq: 0 })}\n`, { mode: 0o644 });
      await chmod(realActivePath, 0o644);

      const realSink = createTelemetrySink({ maxFileBytes: 120 });
      realSink.attachFileSink(realDataDir);
      realSink.write(logInput({ event: 'REAL_PERMS' }));
      await realSink.flushAndClose();

      expect((await stat(realTelDir)).mode & 0o777).toBe(0o700);
      expect((await stat(realActivePath)).mode & 0o777).toBe(0o600);
      expect((await stat(path.join(realTelDir, 'otel.1.ndjson'))).mode & 0o777).toBe(0o600);
    }
  });

  it('rotates otel.ndjson to otel.1.ndjson past maxFileBytes and caps total files to 2', async () => {
    const dataDir = await makeTempDir();
    const sink = createTelemetrySink({ maxFileBytes: 1024 });
    sink.attachFileSink(dataDir);

    for (let i = 0; i < 30; i += 1) {
      sink.write(traceInput({
        name: 'POST /api/connections/:id/runs',
        attrs: {
          'http.request.method': 'POST',
          'http.route': '/api/connections/:id/runs',
          'run.id': `run-${String(i).padStart(4, '0')}`,
        },
      }));
    }
    await sink.flushAndClose();

    const telemetryDir = path.join(dataDir, 'telemetry');
    const files = (await readdir(telemetryDir)).sort();
    expect(files).toEqual(['otel.1.ndjson', 'otel.ndjson']);

    const backupRaw = await readFile(path.join(telemetryDir, 'otel.1.ndjson'), 'utf8');
    const activeRaw = await readFile(path.join(telemetryDir, 'otel.ndjson'), 'utf8');
    const backupRecords = backupRaw.trim().split('\n').map((line) => JSON.parse(line) as TelemetryRecord);
    const activeRecords = activeRaw.trim().split('\n').map((line) => JSON.parse(line) as TelemetryRecord);

    expect(backupRecords.length).toBeGreaterThan(0);
    expect(activeRecords.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(backupRaw, 'utf8')).toBeLessThanOrEqual(1024);
    expect(Buffer.byteLength(activeRaw, 'utf8')).toBeLessThanOrEqual(1024);
    expect(activeRecords[0]!.seq).toBe(backupRecords[backupRecords.length - 1]!.seq + 1);
    expect([...backupRecords, ...activeRecords].every((r) => Value.Check(TelemetryRecordSchema, r))).toBe(true);
    expect(sink.droppedCount()).toBe(0);
  });

  it('accounts for pre-existing otel.ndjson size when attaching file sink', async () => {
    const dataDir = await makeTempDir();
    const firstSink = createTelemetrySink({ maxFileBytes: 600 });
    firstSink.attachFileSink(dataDir);
    firstSink.write(traceInput({ attrs: { 'run.id': 'run-existing-1' } }));
    firstSink.write(traceInput({ attrs: { 'run.id': 'run-existing-2' } }));
    await firstSink.flushAndClose();

    const secondSink = createTelemetrySink({ maxFileBytes: 600 });
    secondSink.attachFileSink(dataDir);
    secondSink.write(traceInput({ attrs: { 'run.id': 'run-next-1' } }));
    secondSink.write(traceInput({ attrs: { 'run.id': 'run-next-2' } }));
    await secondSink.flushAndClose();

    const files = (await readdir(path.join(dataDir, 'telemetry'))).sort();
    expect(files).toEqual(['otel.1.ndjson', 'otel.ndjson']);
  });

  it('drops oldest queued file lines when maxPendingFileLines is exceeded without throwing', async () => {
    let releaseFirstAppend: (() => void) | undefined;
    let appendCount = 0;
    const writtenSeqs: number[] = [];

    const mockFs: TelemetrySinkFs = {
      mkdir: vi.fn(async () => undefined),
      lstat: vi.fn(async (targetPath) => {
        if (targetPath.endsWith('telemetry')) return dirStats();
        throw enoentError();
      }),
      chmod: vi.fn(async () => undefined),
      open: vi.fn(async () => createMockHandle(async (data) => {
        appendCount += 1;
        if (appendCount === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstAppend = resolve;
          });
        }
        for (const line of data.trim().split('\n')) {
          writtenSeqs.push((JSON.parse(line) as TelemetryRecord).seq);
        }
      })),
      rename: vi.fn(async () => undefined),
      rm: vi.fn(async () => undefined),
    };

    const sink = createTelemetrySink({ maxPendingFileLines: 5, fs: mockFs });
    sink.attachFileSink('/tmp-virtual');

    // First write starts the pump and blocks inside writeFile.
    sink.write(logInput({ event: 'FIRST' }));
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Queue 8 more lines while pump is blocked; cap is 5 so 3 oldest queued lines drop.
    for (let i = 0; i < 8; i += 1) {
      sink.write(logInput({ event: `QUEUED_${i}` }));
    }

    expect(sink.droppedCount()).toBe(3);
    releaseFirstAppend?.();
    await sink.flushAndClose();

    expect(writtenSeqs).toEqual([1, 5, 6, 7, 8, 9]);
  });

  it('handles EPERM and ENOSPC file write errors by dropping lines and incrementing droppedCount without throwing', async () => {
    let call = 0;
    const closeSpy = vi.fn();
    const mockFs: TelemetrySinkFs = {
      mkdir: vi.fn(async () => undefined),
      lstat: vi.fn(async (targetPath) => {
        if (targetPath.endsWith('telemetry')) return dirStats();
        return fileStats(0);
      }),
      chmod: vi.fn(async () => undefined),
      open: vi.fn(async () => createMockHandle(async () => {
        call += 1;
        const code = call === 1 ? 'ENOSPC' : 'EPERM';
        throw Object.assign(new Error(code), { code });
      }, { onClose: closeSpy })),
      rename: vi.fn(async () => undefined),
      rm: vi.fn(async () => undefined),
    };

    const sink = createTelemetrySink({ fs: mockFs });
    sink.attachFileSink('/readonly');

    sink.write(logInput({ event: 'DISK_FULL' }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    sink.write(logInput({ event: 'PERM_DENIED' }));
    await sink.flushAndClose();

    expect(sink.droppedCount()).toBe(2);
    expect(closeSpy).toHaveBeenCalledTimes(2);
  });

  it('handles mkdir failure and rename EPERM without throwing', async () => {
    const mkdirFailFs: TelemetrySinkFs = {
      mkdir: vi.fn(async () => {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      }),
      lstat: vi.fn(async () => {
        throw enoentError();
      }),
      chmod: vi.fn(async () => undefined),
      open: vi.fn(async () => createMockHandle()),
      rename: vi.fn(async () => undefined),
      rm: vi.fn(async () => undefined),
    };

    const sink1 = createTelemetrySink({ fs: mkdirFailFs });
    sink1.attachFileSink('/blocked');
    sink1.write(logInput());
    sink1.write(logInput());
    await sink1.flushAndClose();
    expect(sink1.droppedCount()).toBe(2);

    const renameFailFs: TelemetrySinkFs = {
      mkdir: vi.fn(async () => undefined),
      lstat: vi.fn(async (targetPath) => {
        if (targetPath.endsWith('telemetry')) return dirStats();
        if (targetPath.endsWith('otel.ndjson')) return fileStats(900);
        throw enoentError();
      }),
      chmod: vi.fn(async () => undefined),
      open: vi.fn(async () => createMockHandle()),
      rename: vi.fn(async () => {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      }),
      rm: vi.fn(async () => undefined),
    };
    const sink2 = createTelemetrySink({ maxFileBytes: 100, fs: renameFailFs });
    sink2.attachFileSink('/locked');
    sink2.write(logInput());
    await sink2.flushAndClose();
    expect(sink2.droppedCount()).toBe(1);

    // ENOENT during rename (e.g. external log rotation) resets bytes and continues appending.
    let renameAttempts = 0;
    const appended: string[] = [];
    const renameEnoentFs: TelemetrySinkFs = {
      mkdir: vi.fn(async () => undefined),
      lstat: vi.fn(async (targetPath) => {
        if (targetPath.endsWith('telemetry')) return dirStats();
        if (targetPath.endsWith('otel.ndjson')) return fileStats(900);
        throw enoentError();
      }),
      chmod: vi.fn(async () => undefined),
      open: vi.fn(async () => createMockHandle((data) => {
        appended.push(data);
      })),
      rename: vi.fn(async () => {
        renameAttempts += 1;
        throw enoentError();
      }),
      rm: vi.fn(async () => undefined),
    };
    const sink3 = createTelemetrySink({ maxFileBytes: 100, fs: renameEnoentFs });
    sink3.attachFileSink('/rotated-externally');
    sink3.write(logInput({ event: 'AFTER_ENOENT' }));
    await sink3.flushAndClose();
    expect(renameAttempts).toBe(1);
    expect(appended).toHaveLength(1);
    expect(sink3.droppedCount()).toBe(0);

    // Non-serializable payload never throws from write(), increments droppedCount().
    const sink4 = createTelemetrySink();
    sink4.attachStdout({ write: () => true });
    const badRecord = logInput({ attrs: { count: 1n as unknown as number } });
    expect(() => sink4.write(badRecord)).not.toThrow();
    expect(sink4.droppedCount()).toBe(1);

    // Re-attaching stdout / file sink does not duplicate already-emitted seqs.
    const dupLines: string[] = [];
    const sink5 = createTelemetrySink();
    sink5.write(logInput({ event: 'ONCE' }));
    sink5.attachStdout({ write: (s) => { dupLines.push(String(s)); return true; } });
    sink5.attachStdout({ write: (s) => { dupLines.push(String(s)); return true; } });
    expect(dupLines).toHaveLength(1);
  });

  it('caps ring buffer at ringCapacity, wraps cleanly, tracks oldestSeq(), and filters query accurately', () => {
    const sink = createTelemetrySink({ ringCapacity: 5 });
    expect(sink.oldestSeq()).toBeUndefined();

    sink.write(traceInput({ name: 'GET /api/old', traceId: '1'.repeat(32) }));
    expect(sink.oldestSeq()).toBe(1);
    sink.write(traceInput({ name: 'GET /api/runs', source: 'server', traceId: '2'.repeat(32) }));
    sink.write(traceInput({ name: 'ui.action.launch', source: 'browser', service: 'software-factory-web', traceId: '2'.repeat(32) }));
    sink.write(metricInput({ name: 'factory.run.started', source: 'server' }));
    sink.write(logInput({ level: 'warn', event: 'DB_SLOW_QUERY', traceId: '3'.repeat(32) }));
    expect(sink.oldestSeq()).toBe(1);
    sink.write(logInput({ level: 'error', event: 'DB_QUERY_FAILED', traceId: '2'.repeat(32) }));

    // Seq 1 evicted by capacity 5 -> ring holds seq 2..6
    expect(sink.oldestSeq()).toBe(2);
    const all = sink.query();
    expect(all.map((r) => r.seq)).toEqual([2, 3, 4, 5, 6]);

    expect(sink.query({ signal: 'trace' }).map((r) => r.seq)).toEqual([2, 3]);
    expect(sink.query({ source: 'browser' }).map((r) => r.seq)).toEqual([3]);
    expect(sink.query({ traceId: '2'.repeat(32) }).map((r) => r.seq)).toEqual([2, 3, 6]);
    expect(sink.query({ level: 'error' }).map((r) => r.seq)).toEqual([6]);
    expect(sink.query({ namePrefix: 'DB_' }).map((r) => r.seq)).toEqual([5, 6]);
    expect(sink.query({ namePrefix: 'ui.' }).map((r) => r.seq)).toEqual([3]);
    expect(sink.query({ namePrefix: 'factory.' }).map((r) => r.seq)).toEqual([4]);
    expect(sink.query({ afterSeq: 3 }).map((r) => r.seq)).toEqual([4, 5, 6]);
    expect(sink.query({ afterSeq: 3, limit: 2 }).map((r) => r.seq)).toEqual([4, 5]);
    expect(sink.query({ limit: 2 }).map((r) => r.seq)).toEqual([5, 6]);
    expect(sink.query({ limit: 0 })).toEqual([]);
  });

  it('pushes matching live records to subscribers and closes all tracked streams', () => {
    const sink = createTelemetrySink();
    const errors: TelemetryRecord[] = [];
    const unsubscribe = sink.subscribe({ signal: 'log', level: 'error' }, (record) => {
      errors.push(record);
    });

    sink.write(logInput({ level: 'info', event: 'IGNORED' }));
    sink.write(logInput({ level: 'error', event: 'CAPTURED' }));
    unsubscribe();
    sink.write(logInput({ level: 'error', event: 'AFTER_UNSUB' }));

    expect(errors).toHaveLength(1);
    expect(errors[0]!.signal === 'log' && errors[0]!.event).toBe('CAPTURED');

    const closeA = vi.fn();
    const closeB = vi.fn(() => {
      throw new Error('already closed');
    });
    const closeC = vi.fn();
    const untrackC = sink.trackStream(closeC);
    sink.trackStream(closeA);
    sink.trackStream(closeB);
    untrackC();

    sink.closeAllStreams();
    expect(closeA).toHaveBeenCalledTimes(1);
    expect(closeB).toHaveBeenCalledTimes(1);
    expect(closeC).not.toHaveBeenCalled();
  });

  it('bounds flushAndClose to timeoutMs when disk hangs and ignores post-close file writes', async () => {
    const neverFs: TelemetrySinkFs = {
      mkdir: vi.fn(async () => undefined),
      lstat: vi.fn(async (targetPath) => {
        if (targetPath.endsWith('telemetry')) return dirStats();
        return fileStats(0);
      }),
      chmod: vi.fn(async () => undefined),
      open: vi.fn(async () => createMockHandle(() => new Promise<void>(() => undefined))),
      rename: vi.fn(async () => undefined),
      rm: vi.fn(async () => undefined),
    };

    const sink = createTelemetrySink({ fs: neverFs });
    const streamClose = vi.fn();
    sink.trackStream(streamClose);
    sink.attachFileSink('/hung');
    sink.write(logInput());

    const start = Date.now();
    await sink.flushAndClose(50);
    const elapsed = Date.now() - start;

    expect(elapsed).toBeLessThan(500);
    expect(streamClose).toHaveBeenCalledTimes(1);

    const droppedBefore = sink.droppedCount();
    sink.write(logInput({ event: 'POST_CLOSE' }));
    expect(sink.droppedCount()).toBe(droppedBefore + 1);
  });

  it('respects stdout backpressure by pausing until drain, resuming in order, bounding drops, and cleaning up on close', async () => {
    const sink = createTelemetrySink({ maxPendingStdoutLines: 3 });
    const writtenSeqs: number[] = [];
    const drainListeners: Array<() => void> = [];
    let allowWrite = false;

    const backpressuredStdout = {
      write: vi.fn((chunk: string | Uint8Array): boolean => {
        const line = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        writtenSeqs.push((JSON.parse(line) as TelemetryRecord).seq);
        return allowWrite;
      }),
      once: vi.fn((_event: 'drain', listener: () => void) => {
        drainListeners.push(listener);
      }),
      off: vi.fn((_event: 'error' | 'drain', listener: (...args: never[]) => void) => {
        const idx = drainListeners.indexOf(listener as () => void);
        if (idx >= 0) drainListeners.splice(idx, 1);
      }),
    };

    sink.attachStdout(backpressuredStdout);

    // First write returns false -> pauses stdout and attaches exactly one drain listener.
    sink.write(logInput({ event: 'LINE_1' }));
    expect(writtenSeqs).toEqual([1]);
    expect(backpressuredStdout.once).toHaveBeenCalledTimes(1);

    // Subsequent 5 writes while paused exceed maxPendingStdoutLines=3 -> drops oldest 2 (seq 2, 3), keeps seq 4, 5, 6.
    for (let i = 2; i <= 6; i += 1) {
      sink.write(logInput({ event: `LINE_${i}` }));
    }
    expect(writtenSeqs).toEqual([1]);
    expect(sink.droppedCount()).toBe(2);
    expect(backpressuredStdout.once).toHaveBeenCalledTimes(1);

    // Emit drain while write() still returns false -> flushes seq 4, re-pauses and attaches a new drain listener.
    const firstDrain = drainListeners.shift()!;
    firstDrain();
    expect(writtenSeqs).toEqual([1, 4]);
    expect(backpressuredStdout.once).toHaveBeenCalledTimes(2);

    // Allow writes and emit drain -> flushes remaining seq 5, 6 in order and resumes direct writes for seq 7.
    allowWrite = true;
    const secondDrain = drainListeners.shift()!;
    secondDrain();
    expect(writtenSeqs).toEqual([1, 4, 5, 6]);

    sink.write(logInput({ event: 'LINE_7' }));
    expect(writtenSeqs).toEqual([1, 4, 5, 6, 7]);

    // Pause again and verify flushAndClose removes the pending drain listener and clears buffered lines.
    allowWrite = false;
    sink.write(logInput({ event: 'LINE_8' }));
    sink.write(logInput({ event: 'LINE_9' }));
    expect(drainListeners).toHaveLength(1);
    await sink.flushAndClose();
    expect(backpressuredStdout.off).toHaveBeenCalledTimes(1);
    expect(drainListeners).toHaveLength(0);
  });

  it('disables stdout cleanly on async error (EPIPE), counts discarded pending lines, keeps file/ring/SSE intact, and cleans up listeners on replace/close', async () => {
    const { EventEmitter } = await import('node:events');
    const dataDir = await makeTempDir();
    const sink = createTelemetrySink({ maxPendingStdoutLines: 10 });
    sink.attachFileSink(dataDir);

    const sseReceived: number[] = [];
    sink.subscribe({}, (record) => sseReceived.push(record.seq));

    const brokenStdout = Object.assign(new EventEmitter(), {
      write: vi.fn(() => false),
    });
    sink.attachStdout(brokenStdout);
    expect(brokenStdout.listenerCount('error')).toBe(1);

    // Pause stdout and buffer 2 pending lines
    sink.write(logInput({ event: 'BEFORE_EPIPE_1' }));
    sink.write(logInput({ event: 'BEFORE_EPIPE_2' }));
    sink.write(logInput({ event: 'BEFORE_EPIPE_3' }));
    expect(brokenStdout.listenerCount('drain')).toBe(1);
    expect(brokenStdout.write).toHaveBeenCalledTimes(1);
    expect(sink.droppedCount()).toBe(0);

    // Async EPIPE must not throw an uncaught error; disables stdout and accounts for the 2 discarded pending lines
    expect(() => {
      brokenStdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    }).not.toThrow();
    expect(brokenStdout.listenerCount('error')).toBe(0);
    expect(brokenStdout.listenerCount('drain')).toBe(0);
    expect(sink.droppedCount()).toBe(2);

    // Subsequent writes skip disabled stdout but still flow to ring buffer, SSE subscribers, and file sink
    sink.write(logInput({ event: 'AFTER_EPIPE_4' }));
    expect(brokenStdout.write).toHaveBeenCalledTimes(1);
    expect(sink.query().map((r) => r.seq)).toEqual([1, 2, 3, 4]);
    expect(sseReceived).toEqual([1, 2, 3, 4]);

    // Replacing stdout detaches listeners from old stream and attaches to new stream, then flushAndClose cleans up
    const secondStdout = Object.assign(new EventEmitter(), {
      write: vi.fn(() => false),
    });
    const thirdStdout = Object.assign(new EventEmitter(), {
      write: vi.fn(() => true),
    });
    sink.attachStdout(secondStdout);
    expect(secondStdout.listenerCount('error')).toBe(1);
    sink.write(logInput({ event: 'ON_SECOND_5' }));
    expect(secondStdout.listenerCount('drain')).toBe(1);

    sink.attachStdout(thirdStdout);
    expect(secondStdout.listenerCount('error')).toBe(0);
    expect(secondStdout.listenerCount('drain')).toBe(0);
    expect(thirdStdout.listenerCount('error')).toBe(1);

    await sink.flushAndClose();
    expect(thirdStdout.listenerCount('error')).toBe(0);
    expect(thirdStdout.listenerCount('drain')).toBe(0);

    const fileContent = await readFile(path.join(dataDir, 'telemetry', 'otel.ndjson'), 'utf8');
    const fileSeqs = fileContent.trim().split('\n').map((line) => (JSON.parse(line) as TelemetryRecord).seq);
    expect(fileSeqs).toEqual([1, 2, 3, 4, 5]);
  });
});
