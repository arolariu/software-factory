import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isIPv4, isIPv6 } from 'node:net';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type {
  GatewayState,
  GatewayStatusDto,
  LinkPath,
  RelayMode,
} from '../../../shared/slices/runners/schemas.js';
import {
  domainOperation,
  domainSyncOperation,
  recordByocGatewayRestart,
} from '../../core/telemetry/domain.js';
import { logEvent } from '../../core/telemetry/logger.js';
import {
  BIND_FATAL_CODES,
  DEFAULT_GATEWAY_BACKOFF_BASE_MS,
  DEFAULT_GATEWAY_SHUTDOWN_TIMEOUT_MS,
  INVALID_ADVERTISE_ADDR_MESSAGE,
  MAX_GATEWAY_BACKOFF_MS,
  MAX_LINK_FRAME_BYTES,
  MAX_STDERR_LINE_BYTES,
  MAX_STDERR_LOG_CHARS,
  MAX_STDOUT_LINE_BYTES,
  SOCKET_PORT_PATTERN,
} from './constants.js';

export { MAX_LINK_FRAME_BYTES, MAX_STDERR_LINE_BYTES, MAX_STDOUT_LINE_BYTES };

/** Public key allowlist/revocation policy pushed to `factory-gateway` over stdin. */
export type GatewayPolicy = {
  allowedKeys: string[];
  revokedKeys: string[];
  allowPairing: boolean;
};

/** Secret, bind port, and relay settings supplied when launching `factory-gateway`. */
export type GatewayLaunchConfig = {
  secretHex: string;
  port: number | null;
  relayMode: RelayMode;
  relayUrl: string | null;
};

/** Endpoint ID, direct addresses, and relay URL reported by `factory-gateway` when ready. */
export type GatewayAddr = {
  id: string;
  direct: string[];
  relay: string | null;
};

/** Connection opened event emitted by `factory-gateway`. */
export type GatewayConnOpenedEvent = {
  connId: string;
  remoteKey: string;
  path: LinkPath | null;
  authenticated: boolean;
};

/** Minimal child-process handle required by {@link createGatewaySupervisor}. */
export interface ChildProcessLike {
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly exitCode?: number | null;
  readonly killed?: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
}

/** Injectable process spawner signature used by {@link createGatewaySupervisor}. */
export type GatewaySpawnFn = (
  command: string,
  args: readonly string[],
  options: { stdio: ['pipe', 'pipe', 'pipe']; env?: NodeJS.ProcessEnv },
) => ChildProcessLike;

/** Configuration options for {@link createGatewaySupervisor}. */
export interface GatewaySupervisorOptions {
  artifactDir: string;
  repoRoot?: string;
  envBin?: string;
  container?: boolean;
  pinnedPort?: number | null;
  advertiseDirectAddresses?: readonly string[];
  loadLaunchConfig: () => GatewayLaunchConfig;
  loadPolicy: () => GatewayPolicy;
  spawn?: GatewaySpawnFn;
  onReady?: (boundPort: number, addr: GatewayAddr) => void;
  onConnOpened?: (event: GatewayConnOpenedEvent) => void;
  onFrame?: (connId: string, line: string) => void;
  onConnClosed?: (connId: string, reason: string) => void;
  onReset?: () => void;
  onLog?: (level: 'warn' | 'error', message: string) => void;
  shutdownTimeoutMs?: number;
  backoffBaseMs?: number;
}

/** Lifecycle and stdio bridge handle for the supervised `factory-gateway` Rust binary. */
export interface GatewaySupervisor {
  start(): void;
  restart(): Promise<void>;
  stop(): Promise<void>;
  status(): GatewayStatusDto;
  ticketAddresses(): GatewayAddr | null;
  updatePolicy(policy: GatewayPolicy): void;
  send(connId: string, line: string): boolean;
  closeConnection(connId: string, refused?: boolean): void;
}

/** Candidate binary lookup options for {@link resolveGatewayBinary}. */
export interface ResolveGatewayBinaryOptions {
  envBin?: string;
  artifactDir: string;
  repoRoot?: string;
  platform?: NodeJS.Platform;
  exists?: (candidate: string) => boolean;
}

type RelayCommandSetting =
  | { mode: 'none' }
  | { mode: 'n0' }
  | { mode: 'url'; url: string };

type ParsedGatewayEvent =
  | { type: 'ready'; addr: GatewayAddr; boundPort: number }
  | { type: 'fatal'; code: string; message: string }
  | { type: 'conn_opened'; connId: string; remoteKey: string; path: LinkPath | null; authenticated: boolean }
  | { type: 'frame'; connId: string; line: string }
  | { type: 'conn_closed'; connId: string; reason: string }
  | { type: 'error'; message: string };

interface ChildSession {
  proc: ChildProcessLike;
  exited: boolean;
  exitPromise: Promise<void>;
  resolveExit: () => void;
  stopping: boolean;
  ready: boolean;
  usedSavedPort: boolean;
  fatalCode: string | null;
  secretHex: string;
}

/** Resolves the `factory-gateway` executable path from `envBin`, `artifactDir/bin`, or `src-byoc/target`. */
export function resolveGatewayBinary(options: ResolveGatewayBinaryOptions): string | null {
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const binName = platform === 'win32' ? 'factory-gateway.exe' : 'factory-gateway';

  const trimmedEnvBin = options.envBin?.trim();
  if (trimmedEnvBin && exists(trimmedEnvBin)) {
    return trimmedEnvBin;
  }

  const candidates = [pathImpl.join(options.artifactDir, 'bin', binName)];
  if (options.repoRoot) {
    candidates.push(
      pathImpl.join(options.repoRoot, 'src-byoc', 'target', 'release', binName),
      pathImpl.join(options.repoRoot, 'src-byoc', 'target', 'debug', binName),
    );
  }

  for (const candidate of candidates) {
    if (exists(candidate)) {
      return candidate;
    }
  }

  return null;
}

/** Validates a single `IP:port` or `[IPv6]:port` socket address string. */
export function parseSocketAddr(entry: string): string {
  const trimmed = entry.trim();
  if (trimmed.length === 0) {
    throw new Error(INVALID_ADVERTISE_ADDR_MESSAGE);
  }

  let portText: string;
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1 || trimmed[closeIdx + 1] !== ':') {
      throw new Error(INVALID_ADVERTISE_ADDR_MESSAGE);
    }
    const host = trimmed.slice(1, closeIdx);
    if (host.includes('%') || !isIPv6(host)) {
      throw new Error(INVALID_ADVERTISE_ADDR_MESSAGE);
    }
    portText = trimmed.slice(closeIdx + 2);
  } else {
    const firstColon = trimmed.indexOf(':');
    if (firstColon === -1 || firstColon !== trimmed.lastIndexOf(':')) {
      throw new Error(INVALID_ADVERTISE_ADDR_MESSAGE);
    }
    const host = trimmed.slice(0, firstColon);
    if (!isIPv4(host)) {
      throw new Error(INVALID_ADVERTISE_ADDR_MESSAGE);
    }
    portText = trimmed.slice(firstColon + 1);
  }

  if (!SOCKET_PORT_PATTERN.test(portText) || Number(portText) > 65_535) {
    throw new Error(INVALID_ADVERTISE_ADDR_MESSAGE);
  }

  return trimmed;
}

/** Parses comma-separated `FACTORY_GATEWAY_ADVERTISE_ADDR` socket addresses. */
export function parseAdvertiseAddresses(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') {
    return [];
  }
  return raw.split(',').map((entry) => parseSocketAddr(entry));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function parseLinkPath(value: unknown): LinkPath | null | undefined {
  if (value === null) return null;
  if (value === 'direct' || value === 'relay') return value;
  return undefined;
}

function parseGatewayEvent(value: unknown): ParsedGatewayEvent | null {
  if (!isRecord(value) || typeof value['type'] !== 'string') {
    return null;
  }

  switch (value['type']) {
    case 'ready': {
      const addr = value['addr'];
      const boundPort = value['boundPort'];
      if (
        !isRecord(addr) ||
        typeof addr['id'] !== 'string' ||
        !isStringArray(addr['direct']) ||
        (addr['relay'] !== null && typeof addr['relay'] !== 'string') ||
        typeof boundPort !== 'number' ||
        !Number.isInteger(boundPort) ||
        boundPort < 0 ||
        boundPort > 65_535
      ) {
        return null;
      }
      return {
        type: 'ready',
        addr: {
          id: addr['id'],
          direct: [...addr['direct']],
          relay: addr['relay'],
        },
        boundPort,
      };
    }
    case 'fatal': {
      if (typeof value['code'] !== 'string' || typeof value['message'] !== 'string') {
        return null;
      }
      return { type: 'fatal', code: value['code'], message: value['message'] };
    }
    case 'conn_opened': {
      const parsedPath = parseLinkPath(value['path']);
      if (
        typeof value['connId'] !== 'string' ||
        typeof value['remoteKey'] !== 'string' ||
        parsedPath === undefined ||
        typeof value['authenticated'] !== 'boolean'
      ) {
        return null;
      }
      return {
        type: 'conn_opened',
        connId: value['connId'],
        remoteKey: value['remoteKey'],
        path: parsedPath,
        authenticated: value['authenticated'],
      };
    }
    case 'frame': {
      if (typeof value['connId'] !== 'string' || typeof value['line'] !== 'string') {
        return null;
      }
      return { type: 'frame', connId: value['connId'], line: value['line'] };
    }
    case 'conn_closed': {
      if (typeof value['connId'] !== 'string' || typeof value['reason'] !== 'string') {
        return null;
      }
      return { type: 'conn_closed', connId: value['connId'], reason: value['reason'] };
    }
    case 'error': {
      if (typeof value['message'] !== 'string') {
        return null;
      }
      return { type: 'error', message: value['message'] };
    }
    default:
      return null;
  }
}

function buildRelaySetting(relayMode: RelayMode, relayUrl: string | null): RelayCommandSetting {
  if (relayMode === 'n0') return { mode: 'n0' };
  if (relayMode === 'url') return { mode: 'url', url: relayUrl ?? '' };
  return { mode: 'none' };
}

function redactSecret(text: string, secretHex: string): string {
  if (!secretHex) return text;
  return text.split(secretHex).join('[REDACTED]');
}

function isWritable(stream: Writable | null): stream is Writable {
  return stream !== null && stream.writable && !stream.destroyed && !stream.writableEnded;
}

function writeJsonLine(stream: Writable | null, payload: unknown): boolean {
  if (!isWritable(stream)) return false;
  try {
    stream.write(`${JSON.stringify(payload)}\n`);
    return true;
  } catch {
    return false;
  }
}

function stripTrailingCr(buf: Buffer): Buffer {
  if (buf.length > 0 && buf[buf.length - 1] === 0x0d) {
    return buf.subarray(0, buf.length - 1);
  }
  return buf;
}

function attachBoundedLineReader(
  stream: Readable,
  maxBytes: number,
  onLine: (line: string) => void,
  onOversized: () => void,
): void {
  let chunks: Buffer[] = [];
  let bufferedBytes = 0;
  let droppingOversized = false;

  const flushLine = (tail: Buffer) => {
    const combined = chunks.length > 0 ? Buffer.concat([...chunks, tail]) : tail;
    chunks = [];
    bufferedBytes = 0;
    onLine(stripTrailingCr(combined).toString('utf8'));
  };

  stream.on('data', (chunk: Buffer | string) => {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    let offset = 0;

    while (offset < buf.length) {
      const nlIndex = buf.indexOf(0x0a, offset);

      if (droppingOversized) {
        if (nlIndex === -1) return;
        droppingOversized = false;
        offset = nlIndex + 1;
        continue;
      }

      if (nlIndex === -1) {
        const segment = buf.subarray(offset);
        if (bufferedBytes + segment.length > maxBytes) {
          chunks = [];
          bufferedBytes = 0;
          droppingOversized = true;
          onOversized();
          return;
        }
        chunks.push(segment);
        bufferedBytes += segment.length;
        return;
      }

      const segment = buf.subarray(offset, nlIndex);
      if (bufferedBytes + segment.length > maxBytes) {
        chunks = [];
        bufferedBytes = 0;
        onOversized();
      } else {
        flushLine(segment);
      }
      offset = nlIndex + 1;
    }
  });

  stream.on('end', () => {
    if (!droppingOversized && bufferedBytes > 0) {
      flushLine(Buffer.alloc(0));
    }
    chunks = [];
    bufferedBytes = 0;
    droppingOversized = false;
  });
}

const defaultSpawn: GatewaySpawnFn = (command, args, options) => spawn(command, args, options);

/** Supervises the `factory-gateway` child process, bounded stdio NDJSON framing, and exponential restart backoff. */
export function createGatewaySupervisor(options: GatewaySupervisorOptions): GatewaySupervisor {
  const spawnFn = options.spawn ?? defaultSpawn;
  const container = options.container ?? false;
  const pinnedPort = options.pinnedPort ?? null;
  const advertiseDirectAddresses = options.advertiseDirectAddresses
    ? options.advertiseDirectAddresses.map((entry) => parseSocketAddr(entry))
    : [];
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_GATEWAY_SHUTDOWN_TIMEOUT_MS;
  const backoffBaseMs = options.backoffBaseMs ?? DEFAULT_GATEWAY_BACKOFF_BASE_MS;

  let running = false;
  let state: GatewayState = 'unavailable';
  let reason: string | null = null;
  let readyAddr: GatewayAddr | null = null;
  let activeSession: ChildSession | null = null;
  let teardownPromise: Promise<void> | null = null;
  let backoffTimer: ReturnType<typeof setTimeout> | null = null;
  let backoffAttempt = 0;
  let ephemeralRetryUsed = false;
  let lifecycleGeneration = 0;

  const log = (level: 'warn' | 'error', message: string) => {
    options.onLog?.(level, message);
  };

  const clearBackoffTimer = () => {
    if (backoffTimer !== null) {
      clearTimeout(backoffTimer);
      backoffTimer = null;
    }
  };

  const resolveBinary = (): string | null =>
    resolveGatewayBinary({
      artifactDir: options.artifactDir,
      ...(options.repoRoot !== undefined ? { repoRoot: options.repoRoot } : {}),
      ...(options.envBin !== undefined ? { envBin: options.envBin } : {}),
    });

  const scheduleBackoff = () => {
    if (!running || backoffTimer !== null) return;
    const delayMs = Math.min(MAX_GATEWAY_BACKOFF_MS, backoffBaseMs * 2 ** backoffAttempt);
    backoffAttempt += 1;
    const restartReason = reason ?? 'GATEWAY_EXITED';
    recordByocGatewayRestart(restartReason);
    logEvent('warn', 'BYOC_GATEWAY_BACKOFF', {
      'byoc.event': 'backoff_scheduled',
      'byoc.state': state,
      'byoc.restart_attempt': backoffAttempt,
      'reason.code': restartReason,
      duration_ms: delayMs,
    });
    backoffTimer = setTimeout(() => {
      backoffTimer = null;
      spawnChild(false);
    }, delayMs);
    backoffTimer.unref();
  };

  const stopSession = async (session: ChildSession): Promise<void> => {
    writeJsonLine(session.proc.stdin, { type: 'shutdown' });
    try {
      session.proc.stdin?.end();
    } catch {
      // ignore already-closed stdin
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          session.proc.kill();
        } catch {
          // ignore errors if process already exited
        }
        done();
      }, shutdownTimeoutMs);
      timer.unref();
      void session.exitPromise.then(done);
    });
  };

  const teardownActiveSession = (): Promise<void> => {
    const session = activeSession;
    if (!session) return teardownPromise ?? Promise.resolve();
    activeSession = null;
    session.stopping = true;
    session.secretHex = '';
    options.onReset?.();
    if (session.exited || session.proc.exitCode != null) {
      return Promise.resolve();
    }
    const tracked = stopSession(session).finally(() => {
      teardownPromise = null;
    });
    teardownPromise = tracked;
    return tracked;
  };

  const handleUnexpectedExit = (
    session: ChildSession,
    exitReason: string,
    logMessage: string,
    logLevel: 'warn' | 'error',
  ) => {
    if (activeSession !== session || session.stopping) return;
    activeSession = null;
    session.secretHex = '';
    state = 'unavailable';
    reason = exitReason;
    readyAddr = null;
    logEvent(logLevel, 'BYOC_GATEWAY_EXITED', {
      'byoc.event': 'unexpected_exit',
      'byoc.state': state,
      'reason.code': exitReason,
      'byoc.restart_attempt': backoffAttempt,
    });
    log(logLevel, logMessage);
    options.onReset?.();
    scheduleBackoff();
  };

  const handleStdoutLine = (session: ChildSession, rawLine: string) => {
    if (activeSession !== session || session.stopping) return;
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) return;

    let decoded: unknown;
    try {
      decoded = JSON.parse(trimmed);
    } catch {
      logEvent('warn', 'BYOC_GATEWAY_MALFORMED_STDOUT', { 'byoc.event': 'malformed_json' });
      log('warn', 'Gateway emitted malformed JSON on stdout');
      return;
    }

    const event = parseGatewayEvent(decoded);
    if (!event) {
      logEvent('warn', 'BYOC_GATEWAY_MALFORMED_STDOUT', { 'byoc.event': 'malformed_event' });
      log('warn', 'Gateway emitted malformed event on stdout');
      return;
    }

    switch (event.type) {
      case 'ready': {
        session.ready = true;
        state = 'ready';
        reason = null;
        readyAddr = {
          id: event.addr.id,
          direct: [...event.addr.direct],
          relay: event.addr.relay,
        };
        backoffAttempt = 0;
        ephemeralRetryUsed = false;
        logEvent('info', 'BYOC_GATEWAY_READY', {
          'byoc.event': 'ready',
          'byoc.state': state,
        });
        options.onReady?.(event.boundPort, {
          id: readyAddr.id,
          direct: [...readyAddr.direct],
          relay: readyAddr.relay,
        });
        break;
      }
      case 'fatal': {
        const canRetryEphemeral =
          BIND_FATAL_CODES.has(event.code) &&
          session.usedSavedPort &&
          pinnedPort === null &&
          !ephemeralRetryUsed;

        if (canRetryEphemeral) {
          logEvent('warn', 'BYOC_GATEWAY_BIND_RETRY', {
            'byoc.event': 'ephemeral_port_retry',
            'reason.code': event.code,
          });
          log('warn', 'Gateway failed to bind saved port; retrying with an ephemeral port');
          ephemeralRetryUsed = true;
          session.stopping = true;
          session.secretHex = '';
          activeSession = null;
          try {
            session.proc.stdin?.end();
          } catch {
            // ignore
          }
          spawnChild(true);
          return;
        }

        session.fatalCode = event.code;
        state = 'unavailable';
        reason = `GATEWAY_FATAL:${event.code}`;
        readyAddr = null;
        logEvent('error', 'BYOC_GATEWAY_FATAL', {
          'byoc.event': 'fatal',
          'byoc.state': state,
          'reason.code': `GATEWAY_FATAL:${event.code}`,
        });
        log('error', `Gateway fatal (${event.code}): ${redactSecret(event.message, session.secretHex)}`);
        break;
      }
      case 'conn_opened': {
        options.onConnOpened?.({
          connId: event.connId,
          remoteKey: event.remoteKey,
          path: event.path,
          authenticated: event.authenticated,
        });
        break;
      }
      case 'frame': {
        options.onFrame?.(event.connId, event.line);
        break;
      }
      case 'conn_closed': {
        options.onConnClosed?.(event.connId, event.reason);
        break;
      }
      case 'error': {
        logEvent('warn', 'BYOC_GATEWAY_ERROR', { 'byoc.event': 'gateway_error' });
        log('warn', `Gateway error: ${redactSecret(event.message, session.secretHex)}`);
        break;
      }
    }
  };

  const spawnChild = (forceEphemeralPort: boolean) => {
    domainSyncOperation('byoc.gateway.spawn', {
      'byoc.event': forceEphemeralPort ? 'spawn_ephemeral' : 'spawn',
      'byoc.restart_attempt': backoffAttempt,
    }, () => {
      const binaryPath = resolveBinary();
      if (!binaryPath) {
        running = false;
        state = 'unavailable';
        reason = 'GATEWAY_BINARY_MISSING';
        readyAddr = null;
        logEvent('warn', 'BYOC_GATEWAY_BINARY_MISSING', {
          'byoc.event': 'binary_missing',
          'byoc.state': state,
          'reason.code': 'GATEWAY_BINARY_MISSING',
        });
        return;
      }

      let config: GatewayLaunchConfig;
      let policy: GatewayPolicy;
      let proc: ChildProcessLike;
      let bindAddr: string;
      let usedSavedPort: boolean;
      let secretHex = '';
      try {
        config = options.loadLaunchConfig();
        secretHex = config.secretHex;
        policy = options.loadPolicy();
        const host = config.relayMode === 'none' && !container ? '127.0.0.1' : '0.0.0.0';
        const hasPinnedPort = pinnedPort !== null;
        const port = hasPinnedPort ? pinnedPort : forceEphemeralPort ? 0 : (config.port ?? 0);
        usedSavedPort = !hasPinnedPort && !forceEphemeralPort && config.port !== null && config.port > 0;
        bindAddr = `${host}:${port}`;

        state = 'starting';
        reason = null;
        readyAddr = null;

        proc = spawnFn(binaryPath, [], { stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (error) {
        state = 'unavailable';
        reason = 'GATEWAY_SPAWN_ERROR';
        readyAddr = null;
        logEvent('error', 'BYOC_GATEWAY_SPAWN_FAILED', {
          'byoc.event': 'spawn_error',
          'byoc.state': state,
          'reason.code': 'GATEWAY_SPAWN_ERROR',
        }, error);
        const message = error instanceof Error ? error.message : String(error);
        log('error', `Gateway spawn error: ${redactSecret(message, secretHex)}`);
        scheduleBackoff();
        return;
      }

      let resolveExit!: () => void;
      const exitPromise = new Promise<void>((resolve) => {
        resolveExit = resolve;
      });

      const session: ChildSession = {
        proc,
        exited: false,
        exitPromise,
        resolveExit,
        stopping: false,
        ready: false,
        usedSavedPort,
        fatalCode: null,
        secretHex: config.secretHex,
      };
      activeSession = session;

      proc.stdin?.on('error', () => {
        // Pipe write errors during child exit are handled via the child exit event.
      });

      if (proc.stdout) {
        proc.stdout.on('error', (err) => {
          if (activeSession === session && !session.stopping) {
            logEvent('warn', 'BYOC_GATEWAY_STDOUT_ERROR', {
              'byoc.event': 'stdout_error',
              'error.code': 'GATEWAY_STDOUT_ERROR',
            }, err);
            log('warn', `Gateway stdout error: ${redactSecret(err.message, session.secretHex)}`);
          }
        });
        attachBoundedLineReader(
          proc.stdout,
          MAX_STDOUT_LINE_BYTES,
          (line) => handleStdoutLine(session, line),
          () => {
            if (activeSession === session && !session.stopping) {
              logEvent('warn', 'BYOC_GATEWAY_STDOUT_OVERSIZED', {
                'byoc.event': 'stdout_oversized',
                'reason.code': 'STDOUT_LINE_LIMIT_EXCEEDED',
              });
              log('warn', 'Gateway stdout line exceeded maximum event size limit; discarding line');
            }
          },
        );
      }

      if (proc.stderr) {
        proc.stderr.on('error', (err) => {
          if (activeSession === session && !session.stopping) {
            logEvent('warn', 'BYOC_GATEWAY_STDERR_ERROR', {
              'byoc.event': 'stderr_error',
              'error.code': 'GATEWAY_STDERR_ERROR',
            }, err);
            log('warn', `Gateway stderr error: ${redactSecret(err.message, session.secretHex)}`);
          }
        });
        attachBoundedLineReader(
          proc.stderr,
          MAX_STDERR_LINE_BYTES,
          (line) => {
            if (activeSession !== session || session.stopping) return;
            const trimmed = line.trim();
            if (trimmed.length === 0) return;
            const sanitized = redactSecret(trimmed, session.secretHex).slice(0, MAX_STDERR_LOG_CHARS);
            log('warn', `Gateway stderr: ${sanitized}`);
          },
          () => {
            if (activeSession === session && !session.stopping) {
              logEvent('warn', 'BYOC_GATEWAY_STDERR_OVERSIZED', {
                'byoc.event': 'stderr_oversized',
                'reason.code': 'STDERR_LINE_LIMIT_EXCEEDED',
              });
              log('warn', 'Gateway stderr line exceeded 1 MiB limit; discarding line');
            }
          },
        );
      }

      proc.on('error', (err) => {
        session.exited = true;
        session.resolveExit();
        handleUnexpectedExit(
          session,
          'GATEWAY_SPAWN_ERROR',
          `Gateway process error: ${redactSecret(err.message, session.secretHex)}`,
          'error',
        );
      });

      proc.on('exit', () => {
        session.exited = true;
        session.resolveExit();
      });

      proc.on('close', (code, signal) => {
        session.exited = true;
        session.resolveExit();
        const exitReason = session.fatalCode ? `GATEWAY_FATAL:${session.fatalCode}` : 'GATEWAY_EXITED';
        handleUnexpectedExit(
          session,
          exitReason,
          `Gateway exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
          'warn',
        );
      });

      writeJsonLine(proc.stdin, {
        type: 'init',
        secretHex: config.secretHex,
        bindAddr,
        directPaths: true,
        relay: buildRelaySetting(config.relayMode, config.relayUrl),
        allowedKeys: [...policy.allowedKeys],
        revokedKeys: [...policy.revokedKeys],
        allowPairing: policy.allowPairing,
      });
    });
  };

  const start = (): void => {
    if (running && (activeSession !== null || backoffTimer !== null || teardownPromise !== null)) {
      return;
    }
    lifecycleGeneration += 1;
    const gen = lifecycleGeneration;
    clearBackoffTimer();
    backoffAttempt = 0;
    ephemeralRetryUsed = false;
    running = true;

    if (teardownPromise !== null) {
      state = 'starting';
      reason = null;
      readyAddr = null;
      void teardownPromise.then(() => {
        if (lifecycleGeneration !== gen) return;
        spawnChild(false);
      });
      return;
    }

    spawnChild(false);
  };

  const stop = async (): Promise<void> => {
    lifecycleGeneration += 1;
    running = false;
    clearBackoffTimer();
    backoffAttempt = 0;
    ephemeralRetryUsed = false;
    state = 'unavailable';
    reason = null;
    readyAddr = null;

    await teardownActiveSession();
  };

  const restart = async (): Promise<void> => {
    return domainOperation('byoc.gateway.restart', { 'byoc.event': 'restart' }, async () => {
      recordByocGatewayRestart('SETTINGS_RESTART');
      lifecycleGeneration += 1;
      const gen = lifecycleGeneration;
      clearBackoffTimer();
      backoffAttempt = 0;
      ephemeralRetryUsed = false;
      running = true;
      state = 'starting';
      reason = null;
      readyAddr = null;

      await teardownActiveSession();

      if (lifecycleGeneration !== gen) return;
      spawnChild(false);
    });
  };

  const status = (): GatewayStatusDto => ({
    state,
    reason,
    endpointId: readyAddr?.id ?? null,
    directAddresses: readyAddr ? [...readyAddr.direct] : [],
    relayUrl: readyAddr?.relay ?? null,
  });

  const ticketAddresses = (): GatewayAddr | null => {
    if (state !== 'ready' || !readyAddr) return null;
    return {
      id: readyAddr.id,
      direct: advertiseDirectAddresses.length > 0 ? [...advertiseDirectAddresses] : [...readyAddr.direct],
      relay: readyAddr.relay,
    };
  };

  const updatePolicy = (policy: GatewayPolicy): void => {
    if (!activeSession || activeSession.exited) return;
    writeJsonLine(activeSession.proc.stdin, {
      type: 'policy',
      allowedKeys: [...policy.allowedKeys],
      revokedKeys: [...policy.revokedKeys],
      allowPairing: policy.allowPairing,
    });
  };

  const send = (connId: string, line: string): boolean => {
    if (!activeSession || !activeSession.ready || activeSession.exited) return false;
    return writeJsonLine(activeSession.proc.stdin, { type: 'send', connId, line });
  };

  const closeConnection = (connId: string, refused = false): void => {
    if (!activeSession || activeSession.exited) return;
    writeJsonLine(activeSession.proc.stdin, { type: 'close', connId, refused });
  };

  return {
    start,
    restart,
    stop,
    status,
    ticketAddresses,
    updatePolicy,
    send,
    closeConnection,
  };
}
