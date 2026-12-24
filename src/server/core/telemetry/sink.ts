import { chmod, lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type {
  LogTelemetryRecord,
  MetricTelemetryRecord,
  TelemetryRecord,
  TraceTelemetryRecord,
} from '../../../shared/core/telemetry-schemas.js';
import {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_PENDING_FILE_LINES,
  DEFAULT_MAX_PENDING_STDOUT_LINES,
  DEFAULT_RING_CAPACITY,
  SHUTDOWN_FLUSH_TIMEOUT_MS,
  TELEMETRY_DIR_MODE,
  TELEMETRY_FILE_MODE,
  TELEMETRY_OPEN_APPEND_FLAGS,
} from './constants.js';

/** Writable stream interface accepted by {@link TelemetrySink.attachStdout}. */
export type TelemetryStdoutStream = Pick<NodeJS.WriteStream, 'write'> & {
  once?(event: 'drain', listener: () => void): unknown;
  on?(event: 'error', listener: (error: Error) => void): unknown;
  off?(event: 'drain', listener: () => void): unknown;
  off?(event: 'error', listener: (error: Error) => void): unknown;
};

/** Pre-sequence telemetry record input passed to {@link TelemetrySink.write}. */
export type TelemetryRecordInput =
  | Omit<TraceTelemetryRecord, 'seq'>
  | Omit<MetricTelemetryRecord, 'seq'>
  | Omit<LogTelemetryRecord, 'seq'>;

/** Query and live-subscription filter criteria for {@link TelemetrySink}. */
export interface TelemetrySinkFilter {
  signal?: TelemetryRecord['signal'] | undefined;
  source?: TelemetryRecord['source'] | undefined;
  traceId?: string | undefined;
  level?: LogTelemetryRecord['level'] | undefined;
  namePrefix?: string | undefined;
  afterSeq?: number | undefined;
  limit?: number | undefined;
}

/** Filesystem metadata subset inspected by the rolling NDJSON file sink. */
export interface TelemetrySinkStats {
  size: number;
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  isFile(): boolean;
}

/** Open file-handle interface used when appending NDJSON telemetry batches. */
export interface TelemetrySinkFileHandle {
  stat(): Promise<TelemetrySinkStats>;
  writeFile(data: string, options: { encoding: 'utf8' }): Promise<void>;
  chmod?(mode: number): Promise<void>;
  close(): Promise<void>;
}

/** Injectable filesystem adapter for deterministic testing of rolling NDJSON persistence. */
export interface TelemetrySinkFs {
  mkdir(dirPath: string, options: { recursive: true; mode: number }): Promise<string | undefined>;
  lstat(filePath: string): Promise<TelemetrySinkStats>;
  chmod(filePath: string, mode: number): Promise<void>;
  open(filePath: string, flags: number, mode: number): Promise<TelemetrySinkFileHandle>;
  rename(oldPath: string, newPath: string): Promise<void>;
  rm(filePath: string, options: { force: true }): Promise<void>;
}

/** Capacity, rotation, and filesystem options for {@link createTelemetrySink}. */
interface TelemetrySinkOptions {
  ringCapacity?: number | undefined;
  maxFileBytes?: number | undefined;
  maxPendingFileLines?: number | undefined;
  maxPendingStdoutLines?: number | undefined;
  fs?: TelemetrySinkFs | undefined;
}

/** Bounded in-memory ring buffer, stdout NDJSON writer, rolling file writer, and live subscriber bus. */
export interface TelemetrySink {
  write(record: TelemetryRecordInput): TelemetryRecord;
  attachStdout(stream?: TelemetryStdoutStream): void;
  attachFileSink(dataDir: string): void;
  query(filter?: TelemetrySinkFilter): TelemetryRecord[];
  subscribe(filter: TelemetrySinkFilter, listener: (record: TelemetryRecord) => void): () => void;
  trackStream(closeFn: () => void): () => void;
  closeAllStreams(): void;
  droppedCount(): number;
  oldestSeq(): number | undefined;
  lastSeq(): number;
  flushAndClose(timeoutMs?: number): Promise<void>;
}

interface SubscriberEntry {
  filter: TelemetrySinkFilter;
  listener: (record: TelemetryRecord) => void;
}

interface FileSinkState {
  dir: string;
  activePath: string;
  backupPath: string;
  initialized: boolean;
  bytes: number;
}

const defaultFs: TelemetrySinkFs = {
  mkdir,
  lstat,
  chmod,
  open,
  rename,
  rm,
};

function matchesFilter(record: TelemetryRecord, filter: TelemetrySinkFilter): boolean {
  if (filter.signal !== undefined && record.signal !== filter.signal) return false;
  if (filter.source !== undefined && record.source !== filter.source) return false;
  if (filter.traceId !== undefined && record.traceId !== filter.traceId) return false;
  if (filter.afterSeq !== undefined && record.seq <= filter.afterSeq) return false;
  if (filter.level !== undefined) {
    if (record.signal !== 'log' || record.level !== filter.level) return false;
  }
  if (filter.namePrefix !== undefined) {
    const label = record.signal === 'log' ? record.event : record.name;
    if (!label.startsWith(filter.namePrefix)) return false;
  }
  return true;
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT';
}

function isIgnorableChmodError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as { code?: unknown }).code;
  return code === 'ENOSYS' || code === 'ENOTSUP' || code === 'EOPNOTSUPP';
}

/** Creates a bounded {@link TelemetrySink} with ring buffering, backpressure-aware stdout, and `0700`/`0600` file rotation. */
export function createTelemetrySink(options: TelemetrySinkOptions = {}): TelemetrySink {
  const ringCapacity = Math.max(1, Math.floor(options.ringCapacity ?? DEFAULT_RING_CAPACITY));
  const maxFileBytes = Math.max(1, Math.floor(options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES));
  const maxPendingFileLines = Math.max(
    1,
    Math.floor(options.maxPendingFileLines ?? DEFAULT_MAX_PENDING_FILE_LINES),
  );
  const maxPendingStdoutLines = Math.max(
    1,
    Math.floor(options.maxPendingStdoutLines ?? DEFAULT_MAX_PENDING_STDOUT_LINES),
  );
  const fsApi = options.fs ?? defaultFs;

  let seq = 0;
  let dropped = 0;
  let closed = false;

  const ring = Array.from<TelemetryRecord | undefined>({ length: ringCapacity });
  let ringStart = 0;
  let ringCount = 0;

  let stdoutStream: TelemetryStdoutStream | null = null;
  let lastStdoutSeq = 0;
  let stdoutPaused = false;
  let drainListenerAttached = false;
  let errorListenerAttached = false;
  const pendingStdoutLines: string[] = [];

  let fileSink: FileSinkState | null = null;
  let lastEnqueuedFileSeq = 0;
  const pendingLines: string[] = [];
  let pumpPromise: Promise<void> | null = null;

  const subscribers = new Set<SubscriberEntry>();
  const streams = new Set<() => void>();

  function ringRecords(): TelemetryRecord[] {
    const records: TelemetryRecord[] = [];
    for (let i = 0; i < ringCount; i += 1) {
      records.push(ring[(ringStart + i) % ringCapacity]!);
    }
    return records;
  }

  function pushToRing(record: TelemetryRecord): void {
    if (ringCount < ringCapacity) {
      ring[(ringStart + ringCount) % ringCapacity] = record;
      ringCount += 1;
    } else {
      ring[ringStart] = record;
      ringStart = (ringStart + 1) % ringCapacity;
    }
  }

  function detachStdoutDrainListener(): void {
    if (drainListenerAttached && stdoutStream?.off) {
      try {
        stdoutStream.off('drain', onStdoutDrain);
      } catch {
        // Best-effort listener cleanup.
      }
    }
    drainListenerAttached = false;
  }

  function detachStdoutErrorListener(): void {
    if (errorListenerAttached && stdoutStream?.off) {
      try {
        stdoutStream.off('error', onStdoutError);
      } catch {
        // Best-effort listener cleanup.
      }
    }
    errorListenerAttached = false;
  }

  function detachStdoutListeners(): void {
    detachStdoutDrainListener();
    detachStdoutErrorListener();
  }

  function onStdoutError(): void {
    detachStdoutListeners();
    stdoutStream = null;
    stdoutPaused = false;
    if (pendingStdoutLines.length > 0) {
      dropped += pendingStdoutLines.length;
      pendingStdoutLines.length = 0;
    }
  }

  function pauseStdout(): void {
    stdoutPaused = true;
    if (closed || drainListenerAttached || !stdoutStream?.once) return;
    drainListenerAttached = true;
    try {
      stdoutStream.once('drain', onStdoutDrain);
    } catch {
      drainListenerAttached = false;
    }
  }

  function onStdoutDrain(): void {
    drainListenerAttached = false;
    if (closed || !stdoutStream) {
      stdoutPaused = false;
      pendingStdoutLines.length = 0;
      return;
    }
    stdoutPaused = false;
    while (pendingStdoutLines.length > 0 && stdoutStream && !closed) {
      const next = pendingStdoutLines.shift()!;
      let ok = true;
      try {
        ok = stdoutStream.write(next);
      } catch {
        // Never allow stdout failures to affect callers.
      }
      if (!ok) {
        pauseStdout();
        return;
      }
    }
  }

  function writeToStdout(record: TelemetryRecord, serialized: string): void {
    if (!stdoutStream || record.seq <= lastStdoutSeq || closed) return;
    lastStdoutSeq = record.seq;
    if (stdoutPaused) {
      while (pendingStdoutLines.length >= maxPendingStdoutLines) {
        pendingStdoutLines.shift();
        dropped += 1;
      }
      pendingStdoutLines.push(serialized);
      return;
    }
    let ok = true;
    try {
      ok = stdoutStream.write(serialized);
    } catch {
      return;
    }
    if (!ok) {
      pauseStdout();
    }
  }

  function enqueueFileLine(recordSeq: number, serialized: string): void {
    if (!fileSink || recordSeq <= lastEnqueuedFileSeq) return;
    lastEnqueuedFileSeq = recordSeq;
    if (closed) {
      dropped += 1;
      return;
    }
    while (pendingLines.length >= maxPendingFileLines) {
      pendingLines.shift();
      dropped += 1;
    }
    pendingLines.push(serialized);
    schedulePump();
  }

  function takeFittingBatch(state: FileSinkState): { chunk: string; count: number; bytes: number; needsRotate: boolean } {
    const first = pendingLines[0]!;
    const firstBytes = Buffer.byteLength(first, 'utf8');
    if (state.bytes > 0 && state.bytes + firstBytes > maxFileBytes) {
      return { chunk: '', count: 0, bytes: 0, needsRotate: true };
    }
    const batch: string[] = [pendingLines.shift()!];
    let bytes = firstBytes;
    while (pendingLines.length > 0) {
      const next = pendingLines[0]!;
      const nextBytes = Buffer.byteLength(next, 'utf8');
      if (state.bytes + bytes + nextBytes > maxFileBytes) break;
      batch.push(pendingLines.shift()!);
      bytes += nextBytes;
    }
    return { chunk: batch.join(''), count: batch.length, bytes, needsRotate: false };
  }

  async function safeChmodOp(op: () => Promise<void>): Promise<void> {
    try {
      await op();
    } catch (error) {
      if (!isIgnorableChmodError(error)) throw error;
    }
  }

  async function safeChmod(targetPath: string, mode: number): Promise<void> {
    await safeChmodOp(() => fsApi.chmod(targetPath, mode));
  }

  async function ensureTelemetryDir(state: FileSinkState): Promise<void> {
    let dirStats: TelemetrySinkStats;
    try {
      dirStats = await fsApi.lstat(state.dir);
    } catch (error) {
      if (!isEnoent(error)) throw error;
      await fsApi.mkdir(state.dir, { recursive: true, mode: TELEMETRY_DIR_MODE });
      dirStats = await fsApi.lstat(state.dir);
    }
    if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
      throw new Error('Telemetry directory must be a real directory');
    }
    await safeChmod(state.dir, TELEMETRY_DIR_MODE);
  }

  async function validateExistingFile(filePath: string): Promise<TelemetrySinkStats | null> {
    let fileStats: TelemetrySinkStats;
    try {
      fileStats = await fsApi.lstat(filePath);
    } catch (error) {
      if (isEnoent(error)) return null;
      throw error;
    }
    if (fileStats.isSymbolicLink() || !fileStats.isFile()) {
      throw new Error('Telemetry file must be a regular file');
    }
    return fileStats;
  }

  async function runPump(state: FileSinkState): Promise<void> {
    if (!state.initialized) {
      try {
        await ensureTelemetryDir(state);
        const existing = await validateExistingFile(state.activePath);
        if (existing !== null) {
          state.bytes = existing.size;
          await safeChmod(state.activePath, TELEMETRY_FILE_MODE);
        } else {
          state.bytes = 0;
        }
        state.initialized = true;
      } catch {
        dropped += pendingLines.length;
        pendingLines.length = 0;
        return;
      }
    }

    while (pendingLines.length > 0) {
      const step = takeFittingBatch(state);
      if (step.needsRotate) {
        try {
          await ensureTelemetryDir(state);
          const activeStats = await validateExistingFile(state.activePath);
          if (activeStats === null) {
            state.bytes = 0;
            continue;
          }
          await validateExistingFile(state.backupPath);
          await fsApi.rm(state.backupPath, { force: true });
          await fsApi.rename(state.activePath, state.backupPath);
          await safeChmod(state.backupPath, TELEMETRY_FILE_MODE);
          state.bytes = 0;
        } catch (error) {
          if (isEnoent(error)) {
            state.bytes = 0;
          } else {
            pendingLines.shift();
            dropped += 1;
            return;
          }
        }
        continue;
      }

      let handle: TelemetrySinkFileHandle | undefined;
      try {
        await ensureTelemetryDir(state);
        await validateExistingFile(state.activePath);
        handle = await fsApi.open(state.activePath, TELEMETRY_OPEN_APPEND_FLAGS, TELEMETRY_FILE_MODE);
        const handleStats = await handle.stat();
        if (handleStats.isSymbolicLink() || !handleStats.isFile()) {
          throw new Error('Telemetry file must be a regular file');
        }
        if (handle.chmod) {
          await safeChmodOp(() => handle!.chmod!(TELEMETRY_FILE_MODE));
        } else {
          await safeChmod(state.activePath, TELEMETRY_FILE_MODE);
        }
        await handle.writeFile(step.chunk, { encoding: 'utf8' });
        state.bytes += step.bytes;
      } catch {
        dropped += step.count;
        return;
      } finally {
        if (handle) {
          try {
            await handle.close();
          } catch {
            // Best-effort handle cleanup.
          }
        }
      }
    }
  }

  function schedulePump(): void {
    const state = fileSink;
    if (pumpPromise || pendingLines.length === 0 || !state) return;
    pumpPromise = runPump(state).finally(() => {
      pumpPromise = null;
      if (pendingLines.length > 0 && !closed) {
        schedulePump();
      }
    });
  }

  function closeAllStreams(): void {
    for (const closeFn of [...streams]) {
      streams.delete(closeFn);
      try {
        closeFn();
      } catch {
        // Best-effort close on shutdown.
      }
    }
  }

  return {
    write(recordInput: TelemetryRecordInput): TelemetryRecord {
      seq += 1;
      const record = { ...recordInput, seq } as TelemetryRecord;
      pushToRing(record);

      if (stdoutStream || fileSink) {
        try {
          const serialized = `${JSON.stringify(record)}\n`;
          writeToStdout(record, serialized);
          enqueueFileLine(record.seq, serialized);
        } catch {
          dropped += 1;
        }
      }

      for (const sub of [...subscribers]) {
        if (!matchesFilter(record, sub.filter)) continue;
        try {
          sub.listener(record);
        } catch {
          // Isolate subscriber errors so telemetry fan-out never breaks callers.
        }
      }

      return record;
    },

    attachStdout(stream: TelemetryStdoutStream = process.stdout): void {
      detachStdoutListeners();
      stdoutPaused = false;
      pendingStdoutLines.length = 0;
      stdoutStream = stream;
      if (!closed && stdoutStream.on) {
        errorListenerAttached = true;
        try {
          stdoutStream.on('error', onStdoutError);
        } catch {
          errorListenerAttached = false;
        }
      }
      for (const record of ringRecords()) {
        if (!stdoutStream) break;
        if (record.seq <= lastStdoutSeq) continue;
        writeToStdout(record, `${JSON.stringify(record)}\n`);
      }
    },

    attachFileSink(dataDir: string): void {
      const dir = path.join(dataDir, 'telemetry');
      fileSink = {
        dir,
        activePath: path.join(dir, 'otel.ndjson'),
        backupPath: path.join(dir, 'otel.1.ndjson'),
        initialized: false,
        bytes: 0,
      };

      for (const record of ringRecords()) {
        if (record.seq <= lastEnqueuedFileSeq) continue;
        enqueueFileLine(record.seq, `${JSON.stringify(record)}\n`);
      }
    },

    query(filter: TelemetrySinkFilter = {}): TelemetryRecord[] {
      if (filter.limit !== undefined && filter.limit <= 0) return [];
      const matches = ringRecords().filter((record) => matchesFilter(record, filter));
      if (filter.limit === undefined || matches.length <= filter.limit) return matches;
      return filter.afterSeq !== undefined
        ? matches.slice(0, filter.limit)
        : matches.slice(-filter.limit);
    },

    subscribe(filter: TelemetrySinkFilter, listener: (record: TelemetryRecord) => void): () => void {
      const entry: SubscriberEntry = { filter, listener };
      subscribers.add(entry);
      return () => {
        subscribers.delete(entry);
      };
    },

    trackStream(closeFn: () => void): () => void {
      streams.add(closeFn);
      return () => {
        streams.delete(closeFn);
      };
    },

    closeAllStreams,

    droppedCount(): number {
      return dropped;
    },

    oldestSeq(): number | undefined {
      return ringCount > 0 ? ring[ringStart]!.seq : undefined;
    },

    lastSeq(): number {
      return seq;
    },

    async flushAndClose(timeoutMs: number = SHUTDOWN_FLUSH_TIMEOUT_MS): Promise<void> {
      closed = true;
      detachStdoutListeners();
      stdoutStream = null;
      stdoutPaused = false;
      pendingStdoutLines.length = 0;
      closeAllStreams();
      const activePump = pumpPromise;
      if (!activePump) return;

      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          activePump,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.max(0, timeoutMs));
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
  };
}
