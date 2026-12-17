import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { logs } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createGatewaySupervisor,
  MAX_LINK_FRAME_BYTES,
  MAX_STDERR_LINE_BYTES,
  MAX_STDOUT_LINE_BYTES,
  parseAdvertiseAddresses,
  parseSocketAddr,
  resolveGatewayBinary,
  type ChildProcessLike,
  type GatewayLaunchConfig,
  type GatewayPolicy,
  type GatewaySpawnFn,
  type GatewaySupervisorOptions,
} from './gateway-supervisor.js';

const SECRET_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

interface MockChild extends ChildProcessLike {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  stdinChunks: string[];
  killMock: ReturnType<typeof vi.fn>;
  stdinEnded: boolean;
  emitExit(code: number | null, signal?: NodeJS.Signals | null): void;
  emitExitOnly(code: number | null, signal?: NodeJS.Signals | null): void;
  emitClose(code: number | null, signal?: NodeJS.Signals | null): void;
  emitError(err: Error): void;
  readCommands(): Array<Record<string, unknown>>;
}

function createMockChild(options?: { exitOnShutdown?: boolean; exitOnKill?: boolean }): MockChild {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdinChunks: string[] = [];
  let exitCode: number | null = null;
  let closed = false;
  let killed = false;

  const emitExitOnly = (code: number | null, signal: NodeJS.Signals | null = null) => {
    if (exitCode !== null) return;
    exitCode = code ?? 0;
    emitter.emit('exit', code, signal);
  };

  const emitClose = (code: number | null, signal: NodeJS.Signals | null = null) => {
    if (closed) return;
    closed = true;
    if (!stdout.writableEnded) {
      stdout.end();
    }
    if (!stderr.writableEnded) {
      stderr.end();
    }
    emitter.emit('close', code, signal);
  };

  const emitExit = (code: number | null, signal: NodeJS.Signals | null = null) => {
    emitExitOnly(code, signal);
    emitClose(code, signal);
  };

  stdin.on('data', (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    stdinChunks.push(text);
    if (options?.exitOnShutdown) {
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as { type?: string };
          if (parsed.type === 'shutdown') {
            queueMicrotask(() => emitExit(0, null));
          }
        } catch {
          // ignore
        }
      }
    }
  });
  const killMock = vi.fn((_signal?: NodeJS.Signals | number) => {
    killed = true;
    if (options?.exitOnKill) {
      queueMicrotask(() => emitExit(null, 'SIGTERM'));
    }
    return true;
  });

  const child: MockChild = {
    stdin,
    stdout,
    stderr,
    stdinChunks,
    killMock,
    get stdinEnded() {
      return stdin.writableEnded;
    },
    get exitCode() {
      return exitCode;
    },
    get killed() {
      return killed;
    },
    kill: killMock,
    on(
      event: 'exit' | 'close' | 'error',
      listener: ((code: number | null, signal: NodeJS.Signals | null) => void) | ((err: Error) => void),
    ) {
      emitter.on(event, listener as (...args: unknown[]) => void);
      return child;
    },
    emitExit,
    emitExitOnly,
    emitClose,
    emitError(err: Error) {
      emitter.emit('error', err);
    },
    readCommands() {
      return stdinChunks
        .join('')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    },
  };

  return child;
}

function defaultLaunchConfig(overrides?: Partial<GatewayLaunchConfig>): GatewayLaunchConfig {
  return {
    secretHex: SECRET_HEX,
    port: 41000,
    relayMode: 'none',
    relayUrl: null,
    ...overrides,
  };
}

function defaultPolicy(overrides?: Partial<GatewayPolicy>): GatewayPolicy {
  return {
    allowedKeys: ['runner-key-1'],
    revokedKeys: ['revoked-key-1'],
    allowPairing: false,
    ...overrides,
  };
}

function makeSupervisor(
  spawn: GatewaySpawnFn,
  overrides?: Partial<GatewaySupervisorOptions>,
) {
  return createGatewaySupervisor({
    artifactDir: '/opt/factory',
    envBin: '/mock/factory-gateway',
    loadLaunchConfig: () => defaultLaunchConfig(),
    loadPolicy: () => defaultPolicy(),
    spawn,
    ...overrides,
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('resolveGatewayBinary', () => {
  it('follows exact precedence on posix: envBin -> artifactDir/bin -> target/release -> target/debug -> null', () => {
    const envBin = '/custom/bin/factory-gateway';
    const artifactBin = '/var/factory/bin/factory-gateway';
    const releaseBin = '/repo/src-byoc/target/release/factory-gateway';
    const debugBin = '/repo/src-byoc/target/debug/factory-gateway';

    const existing = new Set([envBin, artifactBin, releaseBin, debugBin]);
    const opts = {
      envBin,
      artifactDir: '/var/factory',
      repoRoot: '/repo',
      platform: 'linux' as const,
      exists: (p: string) => existing.has(p),
    };

    expect(resolveGatewayBinary(opts)).toBe(envBin);

    existing.delete(envBin);
    expect(resolveGatewayBinary(opts)).toBe(artifactBin);

    existing.delete(artifactBin);
    expect(resolveGatewayBinary(opts)).toBe(releaseBin);

    existing.delete(releaseBin);
    expect(resolveGatewayBinary(opts)).toBe(debugBin);

    existing.delete(debugBin);
    expect(resolveGatewayBinary(opts)).toBeNull();
  });

  it('appends .exe on win32 and returns null when repoRoot is omitted and earlier candidates miss', () => {
    const envBin = 'C:\\custom\\factory-gateway.exe';
    const artifactBin = 'C:\\factory\\bin\\factory-gateway.exe';
    const releaseBin = 'C:\\repo\\src-byoc\\target\\release\\factory-gateway.exe';
    const debugBin = 'C:\\repo\\src-byoc\\target\\debug\\factory-gateway.exe';

    const existing = new Set([artifactBin, releaseBin, debugBin]);
    const opts = {
      envBin,
      artifactDir: 'C:\\factory',
      repoRoot: 'C:\\repo',
      platform: 'win32' as const,
      exists: (p: string) => existing.has(p),
    };

    expect(resolveGatewayBinary(opts)).toBe(artifactBin);

    existing.delete(artifactBin);
    expect(resolveGatewayBinary(opts)).toBe(releaseBin);

    existing.delete(releaseBin);
    expect(resolveGatewayBinary(opts)).toBe(debugBin);

    expect(
      resolveGatewayBinary({
        artifactDir: 'C:\\factory',
        platform: 'win32',
        exists: () => false,
      }),
    ).toBeNull();
  });

  it('ignores blank envBin values', () => {
    const artifactBin = '/var/factory/bin/factory-gateway';
    expect(
      resolveGatewayBinary({
        envBin: '   ',
        artifactDir: '/var/factory',
        platform: 'linux',
        exists: (p) => p === artifactBin,
      }),
    ).toBe(artifactBin);
  });
});

describe('parseAdvertiseAddresses', () => {
  it('accepts empty/blank input, IPv4:port, bracketed [IPv6]:port, and comma-separated lists', () => {
    expect(parseAdvertiseAddresses(undefined)).toEqual([]);
    expect(parseAdvertiseAddresses('')).toEqual([]);
    expect(parseAdvertiseAddresses('   ')).toEqual([]);
    expect(parseAdvertiseAddresses('127.0.0.1:41234')).toEqual(['127.0.0.1:41234']);
    expect(parseAdvertiseAddresses('10.0.0.5:9000')).toEqual(['10.0.0.5:9000']);
    expect(parseAdvertiseAddresses('[::1]:41234')).toEqual(['[::1]:41234']);
    expect(parseAdvertiseAddresses('[2001:db8::1]:4433')).toEqual(['[2001:db8::1]:4433']);
    expect(parseAdvertiseAddresses(' 203.0.113.10:41000 , [2001:db8::1]:41000 ')).toEqual([
      '203.0.113.10:41000',
      '[2001:db8::1]:41000',
    ]);
    expect(parseSocketAddr(' 127.0.0.1:65535 ')).toBe('127.0.0.1:65535');
  });

  it.each([
    'localhost:41234',
    'factory.lan:41234',
    '::1:41234',
    '[fe80::1%eth0]:41234',
    '[::1]',
    '[::1',
    '[127.0.0.1]:41234',
    '127.0.0.1',
    '127.0.0.1:0',
    '127.0.0.1:65536',
    '127.0.0.1:08080',
    '127.0.0.1:41234,',
    ',127.0.0.1:41234',
    '127.0.0.1:41234, ,[::1]:41234',
  ])('rejects invalid advertised address %j with a clear FACTORY_GATEWAY_ADVERTISE_ADDR error', (raw) => {
    expect(() => parseAdvertiseAddresses(raw)).toThrow(/FACTORY_GATEWAY_ADVERTISE_ADDR.*IP:port.*\[IPv6\]:port/);
  });

  it('validates advertiseDirectAddresses passed directly to createGatewaySupervisor', () => {
    expect(() =>
      makeSupervisor(() => createMockChild(), {
        envBin: process.execPath,
        advertiseDirectAddresses: ['factory.lan:41234'],
      }),
    ).toThrow(/FACTORY_GATEWAY_ADVERTISE_ADDR/);
  });
});

describe('createGatewaySupervisor (mocked spawn)', () => {
  it('sends init on stdin with zero secrets in args or env, handles ready/events/commands, and substitutes advertiseDirectAddresses', async () => {
    const child = createMockChild({ exitOnShutdown: true });
    const spawnCalls: Array<{
      command: string;
      args: readonly string[];
      options: { stdio: ['pipe', 'pipe', 'pipe']; env?: NodeJS.ProcessEnv };
    }> = [];
    const spawn: GatewaySpawnFn = (command, args, options) => {
      spawnCalls.push({ command, args, options });
      return child;
    };

    const onReady = vi.fn();
    const onConnOpened = vi.fn();
    const onFrame = vi.fn();
    const onConnClosed = vi.fn();
    const onLog = vi.fn();

    const supervisor = makeSupervisor(spawn, {
      envBin: process.execPath, // exists on disk so resolveGatewayBinary succeeds
      advertiseDirectAddresses: ['203.0.113.5:41000', '198.51.100.7:41000'],
      onReady,
      onConnOpened,
      onFrame,
      onConnClosed,
      onLog,
    });

    expect(supervisor.status()).toEqual({
      state: 'unavailable',
      reason: null,
      endpointId: null,
      directAddresses: [],
      relayUrl: null,
    });
    expect(supervisor.ticketAddresses()).toBeNull();
    expect(supervisor.send('conn-1', '{}')).toBe(false);
    supervisor.updatePolicy(defaultPolicy());
    supervisor.closeConnection('conn-0');

    supervisor.start();
    // Idempotent second call does not spawn another child
    supervisor.start();

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]?.command).toBe(process.execPath);
    expect(spawnCalls[0]?.args).toEqual([]);
    expect(JSON.stringify(spawnCalls[0]?.args)).not.toContain(SECRET_HEX);
    expect(JSON.stringify(spawnCalls[0]?.options.env ?? {})).not.toContain(SECRET_HEX);

    expect(supervisor.status().state).toBe('starting');
    expect(supervisor.ticketAddresses()).toBeNull();
    expect(supervisor.send('conn-1', '{}')).toBe(false);

    const initCmd = child.readCommands()[0];
    expect(initCmd).toEqual({
      type: 'init',
      secretHex: SECRET_HEX,
      bindAddr: '127.0.0.1:41000',
      directPaths: true,
      relay: { mode: 'none' },
      allowedKeys: ['runner-key-1'],
      revokedKeys: ['revoked-key-1'],
      allowPairing: false,
    });

    child.stdout.write(
      `${JSON.stringify({
        type: 'ready',
        addr: { id: 'gw-endpoint-id', direct: ['127.0.0.1:41000'], relay: null },
        boundPort: 41000,
      })}\n`,
    );

    expect(supervisor.status()).toEqual({
      state: 'ready',
      reason: null,
      endpointId: 'gw-endpoint-id',
      directAddresses: ['127.0.0.1:41000'],
      relayUrl: null,
    });
    expect(onReady).toHaveBeenCalledWith(41000, {
      id: 'gw-endpoint-id',
      direct: ['127.0.0.1:41000'],
      relay: null,
    });
    expect(supervisor.ticketAddresses()).toEqual({
      id: 'gw-endpoint-id',
      direct: ['203.0.113.5:41000', '198.51.100.7:41000'],
      relay: null,
    });

    // Commands forwarded to child stdin
    supervisor.updatePolicy({
      allowedKeys: ['k1', 'k2'],
      revokedKeys: ['r1'],
      allowPairing: true,
    });
    expect(supervisor.send('conn-1', '{"jsonrpc":"2.0"}')).toBe(true);
    supervisor.closeConnection('conn-1');
    supervisor.closeConnection('conn-2', true);

    const cmds = child.readCommands();
    expect(cmds.slice(1)).toEqual([
      { type: 'policy', allowedKeys: ['k1', 'k2'], revokedKeys: ['r1'], allowPairing: true },
      { type: 'send', connId: 'conn-1', line: '{"jsonrpc":"2.0"}' },
      { type: 'close', connId: 'conn-1', refused: false },
      { type: 'close', connId: 'conn-2', refused: true },
    ]);

    // Events forwarded to callbacks (including null and relay paths)
    child.stdout.write(
      [
        '',
        JSON.stringify({
          type: 'conn_opened',
          connId: 'conn-1',
          remoteKey: 'rk-1',
          path: 'direct',
          authenticated: true,
        }),
        JSON.stringify({
          type: 'conn_opened',
          connId: 'conn-2',
          remoteKey: 'rk-2',
          path: 'relay',
          authenticated: false,
        }),
        JSON.stringify({
          type: 'conn_opened',
          connId: 'conn-3',
          remoteKey: 'rk-3',
          path: null,
          authenticated: false,
        }),
        JSON.stringify({ type: 'frame', connId: 'conn-1', line: '{"method":"hello"}' }),
        JSON.stringify({ type: 'conn_closed', connId: 'conn-1', reason: 'eof' }),
        JSON.stringify({ type: 'error', message: `bad frame ${SECRET_HEX}` }),
      ].join('\n') + '\n',
    );

    expect(onConnOpened).toHaveBeenCalledWith({
      connId: 'conn-1',
      remoteKey: 'rk-1',
      path: 'direct',
      authenticated: true,
    });
    expect(onConnOpened).toHaveBeenCalledWith({
      connId: 'conn-2',
      remoteKey: 'rk-2',
      path: 'relay',
      authenticated: false,
    });
    expect(onConnOpened).toHaveBeenCalledWith({
      connId: 'conn-3',
      remoteKey: 'rk-3',
      path: null,
      authenticated: false,
    });
    expect(onFrame).toHaveBeenCalledWith('conn-1', '{"method":"hello"}');
    expect(onConnClosed).toHaveBeenCalledWith('conn-1', 'eof');
    expect(onLog).toHaveBeenCalledWith('warn', expect.stringContaining('[REDACTED]'));
    expect(JSON.stringify(onLog.mock.calls)).not.toContain(SECRET_HEX);

    // Pipe errors on stdin do not crash the supervisor
    child.stdin.emit('error', new Error('EPIPE'));

    await supervisor.stop();
    expect(supervisor.status().state).toBe('unavailable');
  });

  it('uses gateway direct addresses in ticketAddresses() when advertiseDirectAddresses is empty', async () => {
    const child = createMockChild({ exitOnShutdown: true });
    const supervisor = makeSupervisor(() => child, { envBin: process.execPath });
    supervisor.start();

    child.stdout.write(
      `${JSON.stringify({
        type: 'ready',
        addr: { id: 'ep-1', direct: ['127.0.0.1:50001'], relay: 'https://relay.example.com' },
        boundPort: 50001,
      })}\n`,
    );

    expect(supervisor.ticketAddresses()).toEqual({
      id: 'ep-1',
      direct: ['127.0.0.1:50001'],
      relay: 'https://relay.example.com',
    });

    await supervisor.stop();
  });

  it('applies bind address rules for relayMode, container, and pinnedPort', async () => {
    const cases: Array<{
      name: string;
      config: GatewayLaunchConfig;
      container?: boolean;
      pinnedPort?: number | null;
      expectedBindAddr: string;
      expectedRelay: Record<string, unknown>;
    }> = [
      {
        name: 'none + !container -> 127.0.0.1',
        config: defaultLaunchConfig({ port: null, relayMode: 'none' }),
        container: false,
        expectedBindAddr: '127.0.0.1:0',
        expectedRelay: { mode: 'none' },
      },
      {
        name: 'n0 + !container -> 0.0.0.0',
        config: defaultLaunchConfig({ port: 42001, relayMode: 'n0' }),
        container: false,
        expectedBindAddr: '0.0.0.0:42001',
        expectedRelay: { mode: 'n0' },
      },
      {
        name: 'url + !container -> 0.0.0.0',
        config: defaultLaunchConfig({
          port: 42002,
          relayMode: 'url',
          relayUrl: 'https://relay.example.test',
        }),
        container: false,
        expectedBindAddr: '0.0.0.0:42002',
        expectedRelay: { mode: 'url', url: 'https://relay.example.test' },
      },
      {
        name: 'none + container -> 0.0.0.0',
        config: defaultLaunchConfig({ port: 42003, relayMode: 'none' }),
        container: true,
        expectedBindAddr: '0.0.0.0:42003',
        expectedRelay: { mode: 'none' },
      },
      {
        name: 'pinnedPort overrides saved port',
        config: defaultLaunchConfig({ port: 42004, relayMode: 'none' }),
        container: false,
        pinnedPort: 45555,
        expectedBindAddr: '127.0.0.1:45555',
        expectedRelay: { mode: 'none' },
      },
    ];

    for (const tc of cases) {
      const child = createMockChild({ exitOnShutdown: true });
      const supervisor = makeSupervisor(() => child, {
        envBin: process.execPath,
        ...(tc.container !== undefined ? { container: tc.container } : {}),
        ...(tc.pinnedPort !== undefined ? { pinnedPort: tc.pinnedPort } : {}),
        loadLaunchConfig: () => tc.config,
      });

      supervisor.start();
      const initCmd = child.readCommands()[0];
      expect(initCmd?.['bindAddr'], tc.name).toBe(tc.expectedBindAddr);
      expect(initCmd?.['relay'], tc.name).toEqual(tc.expectedRelay);
      await supervisor.stop();
    }
  });

  it.each(['bind', 'bind_address', 'bind_failed'] as const)(
    'retries once with port 0 when saved port fails with fatal code %s',
    async (fatalCode) => {
      const children: MockChild[] = [];
      const spawn: GatewaySpawnFn = () => {
        const child = createMockChild({ exitOnShutdown: true });
        children.push(child);
        return child;
      };
      const onReady = vi.fn();
      const onReset = vi.fn();
      const onLog = vi.fn();

      const supervisor = makeSupervisor(spawn, {
        envBin: process.execPath,
        loadLaunchConfig: () => defaultLaunchConfig({ port: 43000 }),
        onReady,
        onReset,
        onLog,
      });

      supervisor.start();
      expect(children).toHaveLength(1);
      expect(children[0]?.readCommands()[0]?.['bindAddr']).toBe('127.0.0.1:43000');

      children[0]?.stdout.write(
        `${JSON.stringify({ type: 'fatal', code: fatalCode, message: 'address in use' })}\n`,
      );
      children[0]?.emitExit(1, null);

      expect(children).toHaveLength(2);
      expect(children[1]?.readCommands()[0]?.['bindAddr']).toBe('127.0.0.1:0');
      expect(onReset).not.toHaveBeenCalled();

      children[1]?.stdout.write(
        `${JSON.stringify({
          type: 'ready',
          addr: { id: 'ep-fallback', direct: ['127.0.0.1:51234'], relay: null },
          boundPort: 51234,
        })}\n`,
      );

      expect(onReady).toHaveBeenCalledWith(51234, {
        id: 'ep-fallback',
        direct: ['127.0.0.1:51234'],
        relay: null,
      });
      expect(supervisor.status().state).toBe('ready');

      await supervisor.stop();
    },
  );

  it('does not retry with port 0 when pinnedPort is set', async () => {
    const children: MockChild[] = [];
    const onLog = vi.fn();
    const supervisor = makeSupervisor(
      () => {
        const child = createMockChild({ exitOnShutdown: true });
        children.push(child);
        return child;
      },
      {
        envBin: process.execPath,
        pinnedPort: 44444,
        loadLaunchConfig: () => defaultLaunchConfig({ port: 43000 }),
        onLog,
      },
    );

    supervisor.start();
    expect(children).toHaveLength(1);
    expect(children[0]?.readCommands()[0]?.['bindAddr']).toBe('127.0.0.1:44444');

    children[0]?.stdout.write(
      `${JSON.stringify({ type: 'fatal', code: 'bind', message: 'address in use' })}\n`,
    );
    children[0]?.emitExit(1, null);

    expect(children).toHaveLength(1);
    expect(supervisor.status().state).toBe('unavailable');
    expect(supervisor.status().reason).toBe('GATEWAY_FATAL:bind');
    expect(onLog).toHaveBeenCalledWith('error', expect.stringContaining('bind'));

    await supervisor.stop();
  });

  it('retries with port 0 when exit arrives before buffered stdout fatal bind_failed line and close', async () => {
    const children: MockChild[] = [];
    const onReady = vi.fn();
    const onReset = vi.fn();
    const supervisor = makeSupervisor(
      () => {
        const child = createMockChild({ exitOnShutdown: true });
        children.push(child);
        return child;
      },
      {
        envBin: process.execPath,
        loadLaunchConfig: () => defaultLaunchConfig({ port: 43000 }),
        onReady,
        onReset,
      },
    );

    supervisor.start();
    expect(children).toHaveLength(1);
    expect(children[0]?.readCommands()[0]?.['bindAddr']).toBe('127.0.0.1:43000');

    // Simulate real child_process race: 'exit' fires before buffered stdout delivers fatal line
    children[0]?.emitExitOnly(1, null);
    expect(onReset).not.toHaveBeenCalled();
    expect(children).toHaveLength(1);

    children[0]?.stdout.write(
      `${JSON.stringify({ type: 'fatal', code: 'bind_failed', message: 'address already in use' })}\n`,
    );
    children[0]?.emitClose(1, null);

    expect(children).toHaveLength(2);
    expect(children[1]?.readCommands()[0]?.['bindAddr']).toBe('127.0.0.1:0');
    expect(onReset).not.toHaveBeenCalled();

    children[1]?.stdout.write(
      `${JSON.stringify({
        type: 'ready',
        addr: { id: 'ep-raced-fallback', direct: ['127.0.0.1:51999'], relay: null },
        boundPort: 51999,
      })}\n`,
    );

    expect(onReady).toHaveBeenCalledWith(51999, {
      id: 'ep-raced-fallback',
      direct: ['127.0.0.1:51999'],
      relay: null,
    });
    expect(supervisor.status().state).toBe('ready');

    await supervisor.stop();
  });

  it('reports GATEWAY_FATAL reason when exit arrives before non-retryable stdout fatal line and close', async () => {
    const children: MockChild[] = [];
    const onReset = vi.fn();
    const supervisor = makeSupervisor(
      () => {
        const child = createMockChild({ exitOnShutdown: true });
        children.push(child);
        return child;
      },
      {
        envBin: process.execPath,
        pinnedPort: 44444,
        loadLaunchConfig: () => defaultLaunchConfig({ port: 43000 }),
        onReset,
      },
    );

    supervisor.start();
    children[0]?.emitExitOnly(1, null);
    children[0]?.stdout.write(
      `${JSON.stringify({ type: 'fatal', code: 'bind_failed', message: 'address already in use' })}\n`,
    );
    children[0]?.emitClose(1, null);

    expect(children).toHaveLength(1);
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(supervisor.status().state).toBe('unavailable');
    expect(supervisor.status().reason).toBe('GATEWAY_FATAL:bind_failed');

    await supervisor.stop();
  });

  it('logs non-secret warnings for malformed JSON and > 1 MiB stdout lines without crashing', async () => {
    const child = createMockChild({ exitOnShutdown: true });
    const onFrame = vi.fn();
    const onLog = vi.fn();
    const supervisor = makeSupervisor(() => child, {
      envBin: process.execPath,
      onFrame,
      onLog,
    });

    supervisor.start();

    // 1. Malformed JSON containing secret
    child.stdout.write(`{not-json ${SECRET_HEX}\n`);

    // 2. Non-object and malformed event shapes across all event types
    child.stdout.write(`123\n`);
    child.stdout.write(`${JSON.stringify({ type: 'ready', addr: null })}\n`);
    child.stdout.write(`${JSON.stringify({ type: 'fatal', code: 42 })}\n`);
    child.stdout.write(`${JSON.stringify({ type: 'conn_opened', connId: 'c1', remoteKey: 'k', path: 'bogus', authenticated: true })}\n`);
    child.stdout.write(`${JSON.stringify({ type: 'frame', connId: 'c1', line: 123 })}\n`);
    child.stdout.write(`${JSON.stringify({ type: 'conn_closed', connId: 'c1', reason: null })}\n`);
    child.stdout.write(`${JSON.stringify({ type: 'error', message: 123 })}\n`);
    child.stdout.write(`${JSON.stringify({ type: 'unknown_event' })}\n`);

    // 3. Oversized stdout line > MAX_STDOUT_LINE_BYTES split across multiple chunks (including a chunk with no newline while dropping)
    const halfPlus = 'a'.repeat(Math.ceil(MAX_STDOUT_LINE_BYTES / 2) + 128);
    child.stdout.write(halfPlus);
    child.stdout.write(halfPlus);
    child.stdout.write('still-no-newline-while-dropping');
    child.stdout.write(`trailing-oversized-${SECRET_HEX}\n`);

    // 4. Oversized stdout line delivered in a single chunk with newline
    child.stdout.write(`${'b'.repeat(MAX_STDOUT_LINE_BYTES + 16)}\n`);

    // 5. Stderr blank line, oversized line (> 1 MiB), and secret-bearing line
    child.stderr.write(`   \n`);
    child.stderr.write(`${'e'.repeat(MAX_STDERR_LINE_BYTES + 16)}\n`);
    child.stderr.write(`warn stderr ${SECRET_HEX}\n`);

    // 6. Valid line after all bad input (CRLF) plus final line without trailing newline on EOF
    child.stdout.write(
      `${JSON.stringify({ type: 'frame', connId: 'c-ok', line: 'hello' })}\r\n`,
    );
    const stdoutEnded = new Promise<void>((resolve) => {
      child.stdout.once('end', () => resolve());
    });
    child.stdout.end(JSON.stringify({ type: 'frame', connId: 'c-eof', line: 'tail' }));
    await stdoutEnded;

    expect(onFrame).toHaveBeenCalledTimes(2);
    expect(onFrame).toHaveBeenCalledWith('c-ok', 'hello');
    expect(onFrame).toHaveBeenCalledWith('c-eof', 'tail');
    expect(onLog).toHaveBeenCalled();

    const allLogs = JSON.stringify(onLog.mock.calls);
    expect(allLogs).not.toContain(SECRET_HEX);
    expect(allLogs).toContain('maximum event size limit');
    expect(allLogs).toContain('1 MiB');
    expect(allLogs).toContain('malformed');

    await supervisor.stop();
  });

  it('forwards a 1 MiB JSON-escaped frame envelope (> 1 MiB stdout bytes) cleanly while dropping lines above MAX_STDOUT_LINE_BYTES', async () => {
    const child = createMockChild({ exitOnShutdown: true });
    const onFrame = vi.fn();
    const onLog = vi.fn();
    const supervisor = makeSupervisor(() => child, {
      envBin: process.execPath,
      onFrame,
      onLog,
    });

    supervisor.start();

    // Build a 1 MiB JSON link frame containing quotes so JSON-escaping inside the stdout envelope exceeds 1 MiB
    const payloadPrefix = '{"jsonrpc":"2.0","method":"chunk","params":"';
    const payloadSuffix = '"}';
    const bodyLen = MAX_LINK_FRAME_BYTES - payloadPrefix.length - payloadSuffix.length;
    const oneMiBLinkFrame = `${payloadPrefix}${'x'.repeat(bodyLen)}${payloadSuffix}`;
    expect(Buffer.byteLength(oneMiBLinkFrame, 'utf8')).toBe(MAX_LINK_FRAME_BYTES);

    const frameEnvelope = JSON.stringify({
      type: 'frame',
      connId: 'conn-1mib',
      line: oneMiBLinkFrame,
    });
    expect(Buffer.byteLength(frameEnvelope, 'utf8')).toBeGreaterThan(MAX_LINK_FRAME_BYTES);
    expect(Buffer.byteLength(frameEnvelope, 'utf8')).toBeLessThanOrEqual(MAX_STDOUT_LINE_BYTES);

    child.stdout.write(`${frameEnvelope}\n`);
    expect(onFrame).toHaveBeenCalledTimes(1);
    expect(onFrame).toHaveBeenCalledWith('conn-1mib', oneMiBLinkFrame);
    expect(onLog).not.toHaveBeenCalled();

    // A stdout line exceeding MAX_STDOUT_LINE_BYTES is still dropped with a non-secret warning
    child.stdout.write(`${'z'.repeat(MAX_STDOUT_LINE_BYTES + 1)}${SECRET_HEX}\n`);
    expect(onFrame).toHaveBeenCalledTimes(1);
    expect(onLog).toHaveBeenCalledWith('warn', expect.stringContaining('maximum event size limit'));
    expect(JSON.stringify(onLog.mock.calls)).not.toContain(SECRET_HEX);

    await supervisor.stop();
  });

  it('handles unexpected child exit with onReset() and exponential backoff capped at 30 s', async () => {
    vi.useFakeTimers();

    const children: MockChild[] = [];
    const onReset = vi.fn();
    const onLog = vi.fn();
    const supervisor = makeSupervisor(
      () => {
        const child = createMockChild({ exitOnShutdown: true });
        children.push(child);
        return child;
      },
      {
        envBin: process.execPath,
        backoffBaseMs: 1_000,
        onReset,
        onLog,
      },
    );

    supervisor.start();
    expect(children).toHaveLength(1);

    const expectedDelays = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000];
    for (let i = 0; i < expectedDelays.length; i += 1) {
      const delay = expectedDelays[i]!;
      const current = children[children.length - 1]!;
      current.emitExit(1, null);

      expect(onReset).toHaveBeenCalledTimes(i + 1);
      expect(supervisor.status().state).toBe('unavailable');

      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(children).toHaveLength(i + 1);

      await vi.advanceTimersByTimeAsync(1);
      expect(children).toHaveLength(i + 2);
      expect(supervisor.status().state).toBe('starting');
    }

    // Reaching ready resets backoff back to 1 s
    const readyChild = children[children.length - 1]!;
    readyChild.stdout.write(
      `${JSON.stringify({
        type: 'ready',
        addr: { id: 'ep-recovered', direct: ['127.0.0.1:50000'], relay: null },
        boundPort: 50000,
      })}\n`,
    );
    expect(supervisor.status().state).toBe('ready');

    readyChild.emitExit(1, null);
    const countAfterCrash = children.length;
    await vi.advanceTimersByTimeAsync(999);
    expect(children).toHaveLength(countAfterCrash);
    await vi.advanceTimersByTimeAsync(1);
    expect(children).toHaveLength(countAfterCrash + 1);

    await supervisor.stop();
  });

  it('handles child spawn error event by calling onReset() and scheduling backoff', async () => {
    vi.useFakeTimers();
    const children: MockChild[] = [];
    const onReset = vi.fn();
    const onLog = vi.fn();
    const supervisor = makeSupervisor(
      () => {
        const child = createMockChild({ exitOnShutdown: true });
        children.push(child);
        return child;
      },
      {
        envBin: process.execPath,
        backoffBaseMs: 50,
        onReset,
        onLog,
      },
    );

    supervisor.start();
    children[0]?.emitError(new Error('spawn EACCES'));

    expect(onReset).toHaveBeenCalledTimes(1);
    expect(supervisor.status().state).toBe('unavailable');
    expect(onLog).toHaveBeenCalledWith('error', expect.stringContaining('EACCES'));

    await vi.advanceTimersByTimeAsync(50);
    expect(children).toHaveLength(2);

    await supervisor.stop();
  });

  it('restart() invokes onReset() when tearing down the old child, skips crash backoff, and reloads config', async () => {
    vi.useFakeTimers();
    const children: MockChild[] = [];
    const events: string[] = [];
    const onReset = vi.fn(() => {
      events.push('reset');
    });
    let currentConfig = defaultLaunchConfig({ port: 41001, relayMode: 'none' });
    let currentPolicy = defaultPolicy({ allowPairing: false });

    const supervisor = makeSupervisor(
      () => {
        const child = createMockChild({ exitOnShutdown: true });
        children.push(child);
        events.push(`spawn-${children.length}`);
        return child;
      },
      {
        envBin: process.execPath,
        backoffBaseMs: 100,
        loadLaunchConfig: () => currentConfig,
        loadPolicy: () => currentPolicy,
        onReset,
      },
    );

    supervisor.start();
    expect(children).toHaveLength(1);
    expect(children[0]?.readCommands()[0]?.['bindAddr']).toBe('127.0.0.1:41001');

    currentConfig = defaultLaunchConfig({ port: 41002, relayMode: 'n0' });
    currentPolicy = defaultPolicy({ allowPairing: true });

    const restartPromise = supervisor.restart();
    // onReset runs synchronously during teardown before the replacement child spawns
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(children).toHaveLength(1);

    await restartPromise;

    expect(onReset).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['spawn-1', 'reset', 'spawn-2']);
    expect(children[0]?.readCommands().at(-1)).toEqual({ type: 'shutdown' });
    expect(children).toHaveLength(2);
    expect(children[1]?.readCommands()[0]).toMatchObject({
      type: 'init',
      bindAddr: '0.0.0.0:41002',
      relay: { mode: 'n0' },
      allowPairing: true,
    });

    // Advancing timers does not trigger any extra respawn from old child exit
    await vi.advanceTimersByTimeAsync(5_000);
    expect(children).toHaveLength(2);

    await supervisor.stop();
    expect(onReset).toHaveBeenCalledTimes(2);
  });

  it('stop() sends shutdown, closes stdin, cancels backoff, kills hung child after shutdownTimeoutMs, and is idempotent', async () => {
    vi.useFakeTimers();
    const hungChild = createMockChild({ exitOnShutdown: false, exitOnKill: false });
    const supervisor = makeSupervisor(() => hungChild, {
      envBin: process.execPath,
      shutdownTimeoutMs: 250,
    });

    supervisor.start();

    const stopPromise = supervisor.stop();
    expect(hungChild.readCommands().at(-1)).toEqual({ type: 'shutdown' });
    expect(hungChild.stdinEnded).toBe(true);
    expect(hungChild.killMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(250);
    await stopPromise;

    expect(hungChild.killMock).toHaveBeenCalledTimes(1);
    expect(supervisor.status().state).toBe('unavailable');

    // Second stop is a safe no-op
    await supervisor.stop();
    expect(hungChild.killMock).toHaveBeenCalledTimes(1);
  });

  it('stop() cancels pending crash backoff timer and prevents restart() from respawning', async () => {
    vi.useFakeTimers();
    const children: MockChild[] = [];
    const supervisor = makeSupervisor(
      () => {
        const child = createMockChild({ exitOnShutdown: false, exitOnKill: false });
        children.push(child);
        return child;
      },
      {
        envBin: process.execPath,
        backoffBaseMs: 200,
        shutdownTimeoutMs: 100,
      },
    );

    supervisor.start();
    // Crash schedules backoff; idempotent start() while backoff is pending does not spawn early
    children[0]?.emitExit(1, null);
    supervisor.start();
    expect(children).toHaveLength(1);
    // Stop cancels pending backoff
    await supervisor.stop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(children).toHaveLength(1);

    // Starting again and calling stop() while restart() is stopping the hung child
    supervisor.start();
    expect(children).toHaveLength(2);
    const restartPromise = supervisor.restart();
    const stopPromise = supervisor.stop();
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([restartPromise, stopPromise]);
    expect(children).toHaveLength(2);
    expect(supervisor.status().state).toBe('unavailable');
  });

  it('serializes concurrent restart()/start() without orphaned children and keeps status consistent mid-restart', async () => {
    vi.useFakeTimers();
    const children: MockChild[] = [];
    const supervisor = makeSupervisor(
      () => {
        const child = createMockChild({ exitOnShutdown: false, exitOnKill: false });
        children.push(child);
        return child;
      },
      {
        envBin: process.execPath,
        shutdownTimeoutMs: 200,
      },
    );

    supervisor.start();
    children[0]?.stdout.write(
      `${JSON.stringify({
        type: 'ready',
        addr: { id: 'ep-initial', direct: ['127.0.0.1:41000'], relay: null },
        boundPort: 41000,
      })}\n`,
    );
    expect(supervisor.status().state).toBe('ready');
    expect(supervisor.status().endpointId).toBe('ep-initial');

    // Start first restart; child[0] is still alive during teardown
    const r1 = supervisor.restart();
    expect(supervisor.status()).toEqual({
      state: 'starting',
      reason: null,
      endpointId: null,
      directAddresses: [],
      relayUrl: null,
    });
    expect(supervisor.ticketAddresses()).toBeNull();

    // Concurrent restart() and start() while child[0] is tearing down must not spawn overlapping children
    const r2 = supervisor.restart();
    supervisor.start();
    expect(children).toHaveLength(1);
    expect(supervisor.status().state).toBe('starting');
    expect(supervisor.status().endpointId).toBeNull();

    // Complete child[0] teardown -> exactly one new child spawns
    children[0]?.emitExit(0, null);
    await Promise.all([r1, r2]);
    expect(children).toHaveLength(2);
    expect(supervisor.status().state).toBe('starting');

    children[1]?.stdout.write(
      `${JSON.stringify({
        type: 'ready',
        addr: { id: 'ep-restarted', direct: ['127.0.0.1:41000'], relay: null },
        boundPort: 41000,
      })}\n`,
    );
    expect(supervisor.status().state).toBe('ready');
    expect(supervisor.status().endpointId).toBe('ep-restarted');

    const stopP = supervisor.stop();
    children[1]?.emitExit(0, null);
    await stopP;
  });

  it('awaits in-flight teardown on concurrent stop() and defers start() during stop() teardown', async () => {
    vi.useFakeTimers();
    const children: MockChild[] = [];
    const supervisor = makeSupervisor(
      () => {
        const child = createMockChild({ exitOnShutdown: false, exitOnKill: false });
        children.push(child);
        return child;
      },
      {
        envBin: process.execPath,
        shutdownTimeoutMs: 200,
      },
    );

    supervisor.start();
    expect(children).toHaveLength(1);

    let s1Done = false;
    let s2Done = false;
    const s1 = supervisor.stop().then(() => {
      s1Done = true;
    });
    const s2 = supervisor.stop().then(() => {
      s2Done = true;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(s1Done).toBe(false);
    expect(s2Done).toBe(false);

    await vi.advanceTimersByTimeAsync(200);
    await Promise.all([s1, s2]);
    expect(s1Done).toBe(true);
    expect(s2Done).toBe(true);
    expect(children[0]?.killMock).toHaveBeenCalledTimes(1);

    // start() called during stop() teardown must wait for teardown before spawning
    supervisor.start();
    expect(children).toHaveLength(2);
    const s3 = supervisor.stop();
    supervisor.start();
    // Idempotent second start() during teardown does not double-spawn
    supervisor.start();
    expect(children).toHaveLength(2);
    expect(supervisor.status().state).toBe('starting');

    children[1]?.emitExit(0, null);
    await s3;
    await Promise.resolve();
    expect(children).toHaveLength(3);

    // stop() supersedes a deferred start() waiting on teardown
    const s4 = supervisor.stop();
    supervisor.start();
    const s5 = supervisor.stop();
    children[2]?.emitExit(0, null);
    await Promise.all([s4, s5]);
    await Promise.resolve();
    expect(children).toHaveLength(3);
    expect(supervisor.status().state).toBe('unavailable');
  });

  it('returns false from send() when stdin is not writable or throws, and ignores stale child output', async () => {
    const child = createMockChild({ exitOnShutdown: true });
    const onFrame = vi.fn();
    const supervisor = makeSupervisor(() => child, {
      envBin: process.execPath,
      loadLaunchConfig: () => defaultLaunchConfig({ relayMode: 'url', relayUrl: null, secretHex: '' }),
      onFrame,
    });

    supervisor.start();
    child.stdout.write(
      `${JSON.stringify({
        type: 'ready',
        addr: { id: 'ep-w', direct: ['0.0.0.0:41000'], relay: null },
        boundPort: 41000,
      })}\n`,
    );

    child.stdout.write(`${JSON.stringify({ type: 'error', message: 'minor warning' })}\n`);
    // Throwing write returns false
    vi.spyOn(child.stdin, 'write').mockImplementationOnce(() => {
      throw new Error('broken pipe');
    });
    expect(supervisor.send('c1', 'x')).toBe(false);

    // Ended stdin returns false
    child.stdin.end();
    expect(supervisor.send('c1', 'x')).toBe(false);

    // Stopping makes subsequent stale stdout/stderr from old child ignored
    const stopPromise = supervisor.stop();
    child.stdout.write(`${JSON.stringify({ type: 'frame', connId: 'c1', line: 'stale' })}\n`);
    child.stderr.write('stale stderr\n');
    child.emitExit(0, null);
    await stopPromise;
    expect(onFrame).not.toHaveBeenCalled();
  });

  it('sets state unavailable with GATEWAY_BINARY_MISSING when binary cannot be found', async () => {
    const spawn = vi.fn();
    const supervisor = createGatewaySupervisor({
      artifactDir: path.join(path.dirname(fileURLToPath(import.meta.url)), '__does_not_exist__'),
      loadLaunchConfig: () => defaultLaunchConfig(),
      loadPolicy: () => defaultPolicy(),
      spawn,
    });

    expect(() => supervisor.start()).not.toThrow();
    expect(spawn).not.toHaveBeenCalled();
    expect(supervisor.status()).toEqual({
      state: 'unavailable',
      reason: 'GATEWAY_BINARY_MISSING',
      endpointId: null,
      directAddresses: [],
      relayUrl: null,
    });
    expect(supervisor.ticketAddresses()).toBeNull();
    await supervisor.stop();
  });

  it('catches synchronous throws from loadLaunchConfig/spawn inside backoff retry, handles stdout/stderr errors, and recovers cleanly', async () => {
    vi.useFakeTimers();
    const children: MockChild[] = [];
    const onLog = vi.fn();
    let configCalls = 0;
    let spawnCalls = 0;

    const supervisor = makeSupervisor(
      () => {
        spawnCalls += 1;
        if (spawnCalls === 2) {
          throw `spawn EAGAIN ${SECRET_HEX}`;
        }
        const child = createMockChild({ exitOnShutdown: true });
        children.push(child);
        return child;
      },
      {
        envBin: process.execPath,
        backoffBaseMs: 100,
        loadLaunchConfig: () => {
          configCalls += 1;
          if (configCalls === 2) {
            throw new Error('vault temporarily unavailable');
          }
          return defaultLaunchConfig();
        },
        onLog,
      },
    );

    supervisor.start();
    expect(children).toHaveLength(1);

    // Crash initial child to trigger backoff retry
    children[0]?.emitExit(1, null);
    expect(supervisor.status().state).toBe('unavailable');

    // Backoff #1 (100 ms): loadLaunchConfig throws synchronously -> caught, unavailable + GATEWAY_SPAWN_ERROR, backoff rescheduled
    await vi.advanceTimersByTimeAsync(100);
    expect(supervisor.status()).toMatchObject({ state: 'unavailable', reason: 'GATEWAY_SPAWN_ERROR' });
    expect(children).toHaveLength(1);

    // Backoff #2 (200 ms): spawn throws non-Error synchronously -> caught, unavailable + GATEWAY_SPAWN_ERROR, secret redacted
    await vi.advanceTimersByTimeAsync(200);
    expect(supervisor.status()).toMatchObject({ state: 'unavailable', reason: 'GATEWAY_SPAWN_ERROR' });
    expect(children).toHaveLength(1);

    // Backoff #3 (400 ms): recovers cleanly and reaches ready
    await vi.advanceTimersByTimeAsync(400);
    expect(children).toHaveLength(2);
    expect(supervisor.status().state).toBe('starting');

    const recovered = children[1]!;
    recovered.stdout.write(
      `${JSON.stringify({
        type: 'ready',
        addr: { id: 'ep-sync-recover', direct: ['127.0.0.1:52000'], relay: null },
        boundPort: 52000,
      })}\n`,
    );
    expect(supervisor.status().state).toBe('ready');

    // Non-fatal stdout & stderr stream errors are handled and redacted
    recovered.stdout.emit('error', new Error(`stdout pipe ${SECRET_HEX}`));
    recovered.stderr.emit('error', new Error(`stderr pipe ${SECRET_HEX}`));

    const allLogs = JSON.stringify(onLog.mock.calls);
    expect(allLogs).toContain('Gateway spawn error');
    expect(allLogs).toContain('Gateway stdout error');
    expect(allLogs).toContain('Gateway stderr error');
    expect(allLogs).not.toContain(SECRET_HEX);

    // Stream errors emitted after stop() are ignored cleanly
    const stopPromise = supervisor.stop();
    recovered.stdout.emit('error', new Error('late stdout error'));
    recovered.stderr.emit('error', new Error('late stderr error'));
    await stopPromise;
  });

  it('emits structured OTel warn logs without raw output for stream errors and oversized frames even when onLog is omitted', async () => {
    const exporter = new InMemoryLogRecordExporter();
    logs.setGlobalLoggerProvider(new LoggerProvider({
      processors: [new SimpleLogRecordProcessor({ exporter })],
    }));
    const child = createMockChild({ exitOnShutdown: true });
    const supervisor = makeSupervisor(() => child, {
      envBin: process.execPath,
    });
    try {
      supervisor.start();

      child.stdout.emit('error', Object.assign(new Error(`raw stdout leak ${SECRET_HEX}`), { code: 'EPIPE' }));
      child.stdout.write(`${'a'.repeat(MAX_STDOUT_LINE_BYTES + 32)}raw-stdout-frame-${SECRET_HEX}\n`);
      child.stderr.emit('error', new Error(`raw stderr leak ${SECRET_HEX}`));
      child.stderr.write(`${'e'.repeat(MAX_STDERR_LINE_BYTES + 32)}raw-stderr-line-${SECRET_HEX}\n`);

      const records = exporter.getFinishedLogRecords();
      const stdoutErr = records.find((r) => r.body === 'BYOC_GATEWAY_STDOUT_ERROR');
      const stdoutBig = records.find((r) => r.body === 'BYOC_GATEWAY_STDOUT_OVERSIZED');
      const stderrErr = records.find((r) => r.body === 'BYOC_GATEWAY_STDERR_ERROR');
      const stderrBig = records.find((r) => r.body === 'BYOC_GATEWAY_STDERR_OVERSIZED');

      expect(stdoutErr?.severityText).toBe('WARN');
      expect(stdoutErr?.attributes).toMatchObject({ 'byoc.event': 'stdout_error', 'error.code': 'EPIPE' });
      expect(stdoutBig?.severityText).toBe('WARN');
      expect(stdoutBig?.attributes).toMatchObject({
        'byoc.event': 'stdout_oversized',
        'reason.code': 'STDOUT_LINE_LIMIT_EXCEEDED',
      });
      expect(stderrErr?.severityText).toBe('WARN');
      expect(stderrErr?.attributes).toMatchObject({
        'byoc.event': 'stderr_error',
        'error.code': 'GATEWAY_STDERR_ERROR',
      });
      expect(stderrBig?.severityText).toBe('WARN');
      expect(stderrBig?.attributes).toMatchObject({
        'byoc.event': 'stderr_oversized',
        'reason.code': 'STDERR_LINE_LIMIT_EXCEEDED',
      });

      const serialized = JSON.stringify(records);
      expect(serialized).not.toContain(SECRET_HEX);
      expect(serialized).not.toContain('raw stdout leak');
      expect(serialized).not.toContain('raw stderr leak');
      expect(serialized).not.toContain('raw-stdout-frame');
      expect(serialized).not.toContain('raw-stderr-line');

      await supervisor.stop();
    } finally {
      logs.disable();
    }
  });
});

describe('createGatewaySupervisor (real factory-gateway binary)', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
  const rawEnvBin = process.env['FACTORY_GATEWAY_BIN'];
  const explicitEnvBin = rawEnvBin?.trim() || undefined;
  const envBinOption = rawEnvBin !== undefined ? { envBin: rawEnvBin } : {};
  const resolvedBin = resolveGatewayBinary({
    artifactDir: path.join(repoRoot, '__no_artifacts__'),
    repoRoot,
    ...envBinOption,
  });

  it.skipIf(!resolvedBin && !explicitEnvBin)(
    'spawns the real factory-gateway binary, reaches ready, updates policy, and stops cleanly',
    async () => {
      if (explicitEnvBin) {
        expect(
          resolvedBin,
          `FACTORY_GATEWAY_BIN (${explicitEnvBin}) must resolve to an existing gateway binary`,
        ).toBe(explicitEnvBin);
      }

      const secretHex = randomBytes(32).toString('hex');
      let resolveReady!: (info: {
        boundPort: number;
        addr: { id: string; direct: string[]; relay: string | null };
      }) => void;
      const readyPromise = new Promise<{
        boundPort: number;
        addr: { id: string; direct: string[]; relay: string | null };
      }>((resolve) => {
        resolveReady = resolve;
      });
      const logs: Array<{ level: string; message: string }> = [];

      const supervisor = createGatewaySupervisor({
        artifactDir: path.join(repoRoot, '__no_artifacts__'),
        repoRoot,
        ...envBinOption,
        container: false,
        loadLaunchConfig: () => ({
          secretHex,
          port: null,
          relayMode: 'none',
          relayUrl: null,
        }),
        loadPolicy: () => ({
          allowedKeys: [],
          revokedKeys: [],
          allowPairing: false,
        }),
        onReady: (boundPort, addr) => resolveReady({ boundPort, addr }),
        onLog: (level, message) => logs.push({ level, message }),
      });

      try {
        supervisor.start();
        const ready = await readyPromise;

        expect(ready.boundPort).toBeGreaterThan(0);
        expect(ready.addr.id.length).toBeGreaterThan(0);
        expect(ready.addr.direct.length).toBeGreaterThan(0);

        const status = supervisor.status();
        expect(status.state).toBe('ready');
        expect(status.reason).toBeNull();
        expect(status.endpointId).toBe(ready.addr.id);
        expect(status.directAddresses.length).toBeGreaterThan(0);

        const ticket = supervisor.ticketAddresses();
        expect(ticket).toEqual(ready.addr);

        supervisor.updatePolicy({
          allowedKeys: ['0'.repeat(64)],
          revokedKeys: [],
          allowPairing: true,
        });

        await supervisor.stop();
        expect(supervisor.status().state).toBe('unavailable');
        expect(JSON.stringify(logs)).not.toContain(secretHex);
      } finally {
        await supervisor.stop();
      }
    },
    15_000,
  );
});
