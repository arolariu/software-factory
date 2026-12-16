import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type SQLite from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Value from 'typebox/value';
import {
  ByocSettingsDto,
  PairingCreatedDto,
  PairingStatusDto,
  RunnersResponseDto,
  RunnerSummaryDto,
  RunnerUnpairedDto,
} from '../../../shared/slices/runners/schemas.js';
import { openCredentialVault, type CredentialVault, type Tokens } from '../identity/credentials.js';
import type { createGitHubDeviceFlow } from '../identity/device-flow.js';
import { createSetupStore, type SetupStore } from '../settings/setup.js';
import { migrate } from '../../core/persistence/migrations.js';
import { openDatabase } from '../../core/persistence/open.js';
import type { ChildProcessLike, GatewaySpawnFn } from './gateway-supervisor.js';
import {
  decodePairingTicket,
  RPC_INVALID_PAIRING,
  RPC_INVALID_REQUEST,
  RPC_LEASE_NOT_CURRENT,
  RPC_METHOD_NOT_FOUND,
  RPC_RUNNER_MISMATCH,
  RPC_UNSUPPORTED_PROTOCOL,
  RUNNER_CAPABILITIES,
} from './protocol/protocol.js';
import { createByocModule, type ByocModule, type ByocRunPorts } from './module.js';
import type { ByocLeaseOfferPayload } from './leases.js';
import type { WorkerArtifactPublisher } from './worker-artifacts.js';

const keyMaterial = Buffer.alloc(32, 0x55);
const owner = { id: 'u-owner' };

interface MockChild extends ChildProcessLike {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  commands: Array<Record<string, unknown>>;
  emitStdout(event: Record<string, unknown>): void;
  emitExit(code?: number | null): void;
}

function createMockChild(): MockChild {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const commands: Array<Record<string, unknown>> = [];
  let buffer = '';
  let exitCode: number | null = null;
  let closed = false;

  const emitExit = (code: number | null = 0) => {
    if (exitCode === null) {
      exitCode = code;
      emitter.emit('exit', code, null);
    }
    if (!closed) {
      closed = true;
      stdout.end();
      stderr.end();
      emitter.emit('close', code, null);
    }
  };

  stdin.on('data', (chunk: Buffer | string) => {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let idx = buffer.indexOf('\n');
    while (idx !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line.length > 0) {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        commands.push(parsed);
        if (parsed['type'] === 'shutdown') {
          queueMicrotask(() => emitExit(0));
        }
      }
      idx = buffer.indexOf('\n');
    }
  });

  return {
    stdin,
    stdout,
    stderr,
    commands,
    get exitCode() {
      return exitCode;
    },
    kill: vi.fn(() => {
      queueMicrotask(() => emitExit(null));
      return true;
    }),
    on(event, listener) {
      emitter.on(event, listener);
      return this;
    },
    emitStdout(event) {
      stdout.write(`${JSON.stringify(event)}\n`);
    },
    emitExit,
  };
}

interface Harness {
  dir: string;
  dbPath: string;
  db: SQLite.Database;
  vault: CredentialVault;
  setup: SetupStore;
  children: MockChild[];
  latestChild: () => MockChild;
  published: Array<{ runnerId: string; revision: number; state: string; name: string; gatewayId: string | null }>;
  logs: string[];
  rotations: Array<{ url: string; refreshToken: string | null }>;
  now: () => number;
  advance: (ms: number) => void;
  device: ReturnType<typeof createGitHubDeviceFlow>;
  module: ByocModule;
  setPollResult: (r: { kind: 'pending' | 'slow_down' | 'expired' | 'denied' } | { kind: 'authorized'; tokens: Tokens }) => void;
}

function createHarness(options?: {
  closeDelayMs?: number;
  pairingSweepIntervalMs?: number;
  copilotPollIntervalMs?: number;
  advertiseDirectAddresses?: string[];
  workerArtifacts?: WorkerArtifactPublisher;
}): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'factory-byoc-mod-'));
  const artifactDir = join(dir, 'artifacts');
  mkdirSync(join(artifactDir, 'bin'), { recursive: true });
  const binName = process.platform === 'win32' ? 'factory-gateway.exe' : 'factory-gateway';
  writeFileSync(join(artifactDir, 'bin', binName), 'stub');

  const dbPath = join(dir, 'factory.sqlite');
  const db = openDatabase(dbPath);
  migrate(db);
  db.exec(`
    INSERT INTO users (id) VALUES ('u-owner');
    INSERT INTO identities (id, user_id, provider, issuer, subject, display_name)
    VALUES ('ident-owner', 'u-owner', 'github', 'github.com', '42', 'Owner');
    INSERT INTO management_owner (singleton, provider, host, subject, registration_id)
    VALUES (1, 'github', 'github.com', '42', 'reg-binding-1');
  `);
  const vault = openCredentialVault(join(dir, 'credentials.sqlite'), keyMaterial);
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const advance = (ms: number) => { clock += ms; };
  const setup = createSetupStore(db, now);

  const children: MockChild[] = [];
  const spawn: GatewaySpawnFn = () => {
    const child = createMockChild();
    children.push(child);
    return child;
  };

  let pollResult: { kind: 'pending' | 'slow_down' | 'expired' | 'denied' } | { kind: 'authorized'; tokens: Tokens } = {
    kind: 'pending',
  };
  const device: ReturnType<typeof createGitHubDeviceFlow> = {
    start: vi.fn(async () => ({
      deviceCode: 'dev-code-canary-secret',
      userCode: 'PAIR-1234',
      expiresAt: now() + 900_000,
      intervalMs: 5_000,
    })),
    poll: vi.fn(async () => pollResult),
  };

  const published: Harness['published'] = [];
  const workerArtifacts: WorkerArtifactPublisher = options?.workerArtifacts ?? {
    publishRunner: vi.fn(async (_req, runner, gatewayId) => {
      published.push({
        runnerId: runner.id,
        revision: runner.metadataRevision,
        state: runner.state,
        name: runner.name,
        gatewayId,
      });
    }),
    publishPending: vi.fn(async () => {}),
  };

  const rotations: Harness['rotations'] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const body = init?.body instanceof URLSearchParams ? init.body : null;
    rotations.push({ url: String(input), refreshToken: body?.get('refresh_token') ?? null });
    return new Response(JSON.stringify({ access_token: 'ghu_rotated' }), { status: 200 });
  };

  const logs: string[] = [];
  const mod = createByocModule({
    db,
    vault,
    setup,
    artifactDir,
    instanceName: 'My Factory',
    githubClientId: 'Iv1.client123',
    registrationBinding: 'reg-binding-1',
    device,
    verifyIdentity: async () => ({ subject: '42' }),
    resolveIdentityId: (userId, host, subject) =>
      userId === owner.id && host === 'github.com' && subject === '42' ? 'ident-owner' : null,
    workerArtifacts,
    spawn,
    fetcher,
    now,
    closeDelayMs: options?.closeDelayMs ?? 15,
    pairingSweepIntervalMs: options?.pairingSweepIntervalMs ?? 10_000,
    copilotPollIntervalMs: options?.copilotPollIntervalMs ?? 1_000,
    ...(options?.advertiseDirectAddresses ? { advertiseDirectAddresses: options.advertiseDirectAddresses } : {}),
    onLog: (_lvl, msg) => logs.push(msg),
  });

  return {
    dir,
    dbPath,
    db,
    vault,
    setup,
    children,
    latestChild: () => children[children.length - 1]!,
    published,
    logs,
    rotations,
    now,
    advance,
    device,
    module: mod,
    setPollResult: (r) => { pollResult = r; },
  };
}

function sendCommandsFor(child: MockChild, connId: string): Array<Record<string, unknown>> {
  return child.commands
    .filter((c) => c['type'] === 'send' && c['connId'] === connId)
    .map((c) => JSON.parse(String(c['line'])) as Record<string, unknown>);
}

function closeCommandsFor(child: MockChild, connId: string): Array<Record<string, unknown>> {
  return child.commands.filter((c) => c['type'] === 'close' && c['connId'] === connId);
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('createByocModule', () => {
  let h: Harness;

  beforeEach(() => {
    h = createHarness();
  });

  afterEach(async () => {
    await h.module.close();
    h.vault.close();
    h.db.close();
    rmSync(h.dir, { recursive: true, force: true });
  });

  it('executes full RPC lifecycle: pair.claim -> hello -> heartbeat -> Copilot complete -> live pairing.updated { state } -> owner unpair (refused: true) + rotation', async () => {
    // Before gateway ready -> createPairing throws CAPABILITY_UNAVAILABLE
    expect(() => h.module.createPairing(owner)).toThrowError(
      expect.objectContaining({ code: 'CAPABILITY_UNAVAILABLE' }),
    );

    h.module.start();
    const child = h.latestChild();
    child.emitStdout({
      type: 'ready',
      boundPort: 41234,
      addr: { id: 'gw-id-1', direct: ['127.0.0.1:41234'], relay: null },
    });

    const created = h.module.createPairing(owner);
    expect(Value.Check(PairingCreatedDto, created)).toBe(true);
    const decoded = decodePairingTicket(created.ticket);
    expect(decoded.instanceName).toBe('My Factory');
    expect(decoded.gateway).toEqual({ id: 'gw-id-1', direct: ['127.0.0.1:41234'], relay: null });
    expect(child.commands.at(-1)).toMatchObject({ type: 'policy', allowPairing: true });

    const pairingStatus = h.module.getPairing(owner, created.pairingId);
    expect(Value.Check(PairingStatusDto, pairingStatus)).toBe(true);
    expect(pairingStatus.state).toBe('waiting');

    // Runner opens unauthenticated pairing connection and sends pair.claim
    const runnerKey = 'a'.repeat(64);
    child.emitStdout({ type: 'conn_opened', connId: 'c-pair', remoteKey: runnerKey, path: 'direct', authenticated: false });
    child.emitStdout({
      type: 'frame',
      connId: 'c-pair',
      line: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'pair.claim',
        params: {
          secret: decoded.secret,
          runnerName: '  My\u0007 Runner  ',
          platform: 'linux',
          arch: 'x64',
          version: '0.1.0',
          protocolVersions: [1],
        },
      }),
    });

    const pairReplies = sendCommandsFor(child, 'c-pair');
    expect(pairReplies).toHaveLength(1);
    const runnerId = (pairReplies[0]!['result'] as Record<string, unknown>)['runnerId'] as string;
    expect(pairReplies[0]).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: { instanceName: 'My Factory', runnerId, state: 'needs_copilot' },
    });
    // Policy pushed BEFORE reply includes runnerKey in allowedKeys and clears allowPairing
    const policyAfterClaim = child.commands.filter((c) => c['type'] === 'policy').at(-1);
    expect(policyAfterClaim).toEqual({
      type: 'policy',
      allowedKeys: [runnerKey],
      revokedKeys: [],
      allowPairing: false,
    });
    child.emitStdout({ type: 'conn_closed', connId: 'c-pair', reason: 'peer_closed' });

    // Runner reconnects authenticated and sends hello + heartbeat
    child.emitStdout({ type: 'conn_opened', connId: 'c-auth-1', remoteKey: runnerKey, path: 'direct', authenticated: true });
    child.emitStdout({
      type: 'frame',
      connId: 'c-auth-1',
      line: JSON.stringify({
        jsonrpc: '2.0',
        id: 'h1',
        method: 'hello',
        params: {
          runnerId,
          version: '0.1.0',
          platform: 'linux',
          arch: 'x64',
          protocolVersions: [1],
          capacity: 4,
        },
      }),
    });
    expect(sendCommandsFor(child, 'c-auth-1')[0]).toEqual({
      jsonrpc: '2.0',
      id: 'h1',
      result: {
        protocolVersion: 1,
        runnerId,
        pairingState: 'needs_copilot',
        heartbeatIntervalSecs: 30,
        capabilities: [...RUNNER_CAPABILITIES],
        gatewayAddr: { id: 'gw-id-1', direct: ['127.0.0.1:41234'], relay: null },
      },
    });

    child.emitStdout({
      type: 'frame',
      connId: 'c-auth-1',
      line: JSON.stringify({
        jsonrpc: '2.0',
        id: 'hb1',
        method: 'heartbeat',
        params: { capacity: 4, runningSessions: 1, parkedSessions: 0, path: 'direct' },
      }),
    });
    expect(sendCommandsFor(child, 'c-auth-1')[1]).toEqual({
      jsonrpc: '2.0',
      id: 'hb1',
      result: { ok: true, pairingState: 'needs_copilot' },
    });

    // list() reports online runner, valid DTO
    const listedBefore = h.module.list(owner);
    expect(Value.Check(RunnersResponseDto, listedBefore)).toBe(true);
    expect(listedBefore.runners).toHaveLength(1);
    expect(listedBefore.runners[0]).toMatchObject({
      id: runnerId,
      name: 'My Runner',
      state: 'needs_copilot',
      online: true,
      isDefault: true,
      capacity: 4,
      runningSessions: 1,
    });

    // Start + poll + complete Copilot grant -> pushes live pairing.updated { state: 'paired' }
    const flow = await h.module.startCopilotGrant(owner, 'sess-1', runnerId);
    expect(h.module.list(owner).runners[0]!.activeCopilotFlow?.flowId).toBe(flow.flowId);
    expect(h.module.getCopilotGrantStatus(owner, 'sess-1', runnerId, flow.flowId)).toEqual({ state: 'pending' });

    h.setPollResult({
      kind: 'authorized',
      tokens: { accessToken: 'ghu_live_token', refreshToken: 'ghr_live_refresh', expiresAt: h.now() + 3_600_000 },
    });
    h.advance(5_000);
    await h.module.pollCopilotFlows();
    expect(h.module.getCopilotGrantStatus(owner, 'sess-1', runnerId, flow.flowId)).toEqual({ state: 'ready' });

    const pairedDto = h.module.completeCopilotGrant(owner, 'sess-1', runnerId, flow.flowId);
    expect(Value.Check(RunnerSummaryDto, pairedDto)).toBe(true);
    expect(pairedDto.state).toBe('paired');
    expect(pairedDto.copilotGrantState).toBe('active');

    // Exact wire contract: pairing.updated notification with key `state` (NEVER `pairingState`)
    const updatedNotif = sendCommandsFor(child, 'c-auth-1')[2];
    expect(updatedNotif).toEqual({
      jsonrpc: '2.0',
      method: 'pairing.updated',
      params: { state: 'paired' },
    });
    expect('pairingState' in (updatedNotif!['params'] as Record<string, unknown>)).toBe(false);

    // Subsequent heartbeat sees pairingState: 'paired'
    child.emitStdout({
      type: 'frame',
      connId: 'c-auth-1',
      line: JSON.stringify({ jsonrpc: '2.0', id: 'hb2', method: 'heartbeat', params: { capacity: 4 } }),
    });
    expect(sendCommandsFor(child, 'c-auth-1')[3]).toEqual({
      jsonrpc: '2.0',
      id: 'hb2',
      result: { ok: true, pairingState: 'paired' },
    });

    // Rename runner publishes updated metadata revision
    const renamed = h.module.updateRunner(owner, runnerId, { name: 'Renamed Box' });
    expect(renamed.name).toBe('Renamed Box');

    // Owner unpair -> sends runner.unpaired, pushes revoked policy, schedules close(refused: true) after flush window, rotates grant
    const unpairedDto = h.module.unpairRunner(owner, runnerId);
    expect(Value.Check(RunnerUnpairedDto, unpairedDto)).toBe(true);
    expect(unpairedDto).toEqual({ runnerId, state: 'unpaired' });

    expect(sendCommandsFor(child, 'c-auth-1')[4]).toEqual({
      jsonrpc: '2.0',
      method: 'runner.unpaired',
      params: { runnerId },
    });
    // Close is NOT sent synchronously before flush window
    expect(closeCommandsFor(child, 'c-auth-1')).toHaveLength(0);
    await wait(35);
    expect(closeCommandsFor(child, 'c-auth-1')).toEqual([
      { type: 'close', connId: 'c-auth-1', refused: true },
    ]);

    const policyAfterUnpair = child.commands.filter((c) => c['type'] === 'policy').at(-1);
    expect(policyAfterUnpair).toEqual({
      type: 'policy',
      allowedKeys: [],
      revokedKeys: [runnerKey],
      allowPairing: false,
    });

    await h.module.close();
    expect(h.rotations).toEqual([
      { url: 'https://github.com/login/oauth/access_token', refreshToken: 'ghr_live_refresh' },
    ]);
    // Worker artifacts were published on claim, pair, rename, unpair
    expect(h.published.map((p) => [p.revision, p.state])).toEqual([
      [1, 'needs_copilot'],
      [2, 'paired'],
      [3, 'paired'],
      [4, 'unpaired'],
    ]);
  });

  it('handles runner-initiated runner.unpair with { ok: true }, revoked policy, graceful close (refused: false), and grant rotation', async () => {
    h.module.start();
    const child = h.latestChild();
    child.emitStdout({
      type: 'ready',
      boundPort: 42000,
      addr: { id: 'gw-id-2', direct: ['127.0.0.1:42000'], relay: null },
    });

    const created = h.module.createPairing(owner);
    const secret = decodePairingTicket(created.ticket).secret;
    const runnerKey = 'b'.repeat(64);
    child.emitStdout({ type: 'conn_opened', connId: 'p1', remoteKey: runnerKey, path: 'direct', authenticated: false });
    child.emitStdout({
      type: 'frame',
      connId: 'p1',
      line: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'pair.claim',
        params: { secret, runnerName: 'Self Unpair', platform: 'macos', arch: 'arm64', version: '0.1.0', protocolVersions: [1] },
      }),
    });
    const runnerId = (sendCommandsFor(child, 'p1')[0]!['result'] as { runnerId: string }).runnerId;

    // Grant Copilot tokens so rotation is exercised
    const flow = await h.module.startCopilotGrant(owner, 'sess-1', runnerId);
    h.setPollResult({
      kind: 'authorized',
      tokens: { accessToken: 'ghu_self', refreshToken: 'ghr_self_rotate', expiresAt: h.now() + 3_600_000 },
    });
    h.advance(5_000);
    await h.module.pollCopilotFlows();
    h.module.completeCopilotGrant(owner, 'sess-1', runnerId, flow.flowId);

    // Connect authenticated and send runner.unpair
    child.emitStdout({ type: 'conn_opened', connId: 'a1', remoteKey: runnerKey, path: 'direct', authenticated: true });
    child.emitStdout({
      type: 'frame',
      connId: 'a1',
      line: JSON.stringify({
        jsonrpc: '2.0',
        id: 'u1',
        method: 'runner.unpair',
        params: { runnerId },
      }),
    });

    expect(sendCommandsFor(child, 'a1')[0]).toEqual({
      jsonrpc: '2.0',
      id: 'u1',
      result: { ok: true },
    });
    await wait(35);
    expect(closeCommandsFor(child, 'a1')).toEqual([
      { type: 'close', connId: 'a1', refused: false },
    ]);
    expect(child.commands.filter((c) => c['type'] === 'policy').at(-1)).toEqual({
      type: 'policy',
      allowedKeys: [],
      revokedKeys: [runnerKey],
      allowPairing: false,
    });
    expect(h.module.list(owner).runners).toEqual([]);
    await h.module.close();
    expect(h.rotations).toEqual([
      { url: 'https://github.com/login/oauth/access_token', refreshToken: 'ghr_self_rotate' },
    ]);
  });

  it('enforces destructive-reset guardrail: protocol mismatch (-32004), bad secret (-32001), runner mismatch (-32002), and bad JSON close with refused: false; revoked key uses refused: true', async () => {
    h.module.start();
    const child = h.latestChild();
    child.emitStdout({
      type: 'ready',
      boundPort: 43000,
      addr: { id: 'gw-id-3', direct: ['127.0.0.1:43000'], relay: null },
    });

    // 1. Unsupported protocol on pair.claim -> -32004 with UNSUPPORTED_PROTOCOL + refused: false
    const created = h.module.createPairing(owner);
    const secret = decodePairingTicket(created.ticket).secret;
    child.emitStdout({ type: 'conn_opened', connId: 'c-proto', remoteKey: 'c'.repeat(64), path: 'direct', authenticated: false });
    child.emitStdout({
      type: 'frame',
      connId: 'c-proto',
      line: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'pair.claim',
        params: { secret, runnerName: 'Old', platform: 'linux', arch: 'x64', version: '0.0.1', protocolVersions: [99] },
      }),
    });
    expect(sendCommandsFor(child, 'c-proto')[0]).toEqual({
      jsonrpc: '2.0',
      id: 1,
      error: { code: RPC_UNSUPPORTED_PROTOCOL, message: expect.any(String), data: { code: 'UNSUPPORTED_PROTOCOL' } },
    });

    // 2. Bad pairing secret -> -32001 + refused: false
    child.emitStdout({ type: 'conn_opened', connId: 'c-badsec', remoteKey: 'd'.repeat(64), path: 'direct', authenticated: false });
    child.emitStdout({
      type: 'frame',
      connId: 'c-badsec',
      line: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'pair.claim',
        params: { secret: 'wrong-secret', runnerName: 'Bad', platform: 'linux', arch: 'x64', version: '0.1.0', protocolVersions: [1] },
      }),
    });
    expect(sendCommandsFor(child, 'c-badsec')[0]).toMatchObject({
      jsonrpc: '2.0',
      id: 2,
      error: { code: RPC_INVALID_PAIRING },
    });

    // 3. Parse error on unauthenticated connection -> JSON-RPC error + refused: false
    child.emitStdout({ type: 'conn_opened', connId: 'c-parse', remoteKey: 'e'.repeat(64), path: 'direct', authenticated: false });
    child.emitStdout({ type: 'frame', connId: 'c-parse', line: '{not-json' });
    expect(sendCommandsFor(child, 'c-parse')[0]).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32700 } });

    // Pair a real runner so we can test hello errors and revoked key
    const validKey = 'f'.repeat(64);
    child.emitStdout({ type: 'conn_opened', connId: 'c-ok', remoteKey: validKey, path: 'direct', authenticated: false });
    child.emitStdout({
      type: 'frame',
      connId: 'c-ok',
      line: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'pair.claim',
        params: { secret, runnerName: 'Valid', platform: 'linux', arch: 'x64', version: '0.1.0', protocolVersions: [1] },
      }),
    });
    const runnerId = (sendCommandsFor(child, 'c-ok')[0]!['result'] as { runnerId: string }).runnerId;

    // 4. Mismatched runnerId on hello -> -32002 + refused: false
    child.emitStdout({ type: 'conn_opened', connId: 'c-mis', remoteKey: validKey, path: 'direct', authenticated: true });
    child.emitStdout({
      type: 'frame',
      connId: 'c-mis',
      line: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'hello',
        params: { runnerId: 'wrong-id', version: '0.1.0', platform: 'linux', arch: 'x64', protocolVersions: [1], capacity: 1 },
      }),
    });
    expect(sendCommandsFor(child, 'c-mis')[0]).toMatchObject({ jsonrpc: '2.0', id: 4, error: { code: RPC_RUNNER_MISMATCH } });

    // 5. Unsupported protocol on hello -> -32004 + refused: false
    child.emitStdout({ type: 'conn_opened', connId: 'c-hproto', remoteKey: validKey, path: 'direct', authenticated: true });
    child.emitStdout({
      type: 'frame',
      connId: 'c-hproto',
      line: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'hello',
        params: { runnerId, version: '0.1.0', platform: 'linux', arch: 'x64', protocolVersions: [2], capacity: 1 },
      }),
    });
    expect(sendCommandsFor(child, 'c-hproto')[0]).toEqual({
      jsonrpc: '2.0',
      id: 5,
      error: { code: RPC_UNSUPPORTED_PROTOCOL, message: expect.any(String), data: { code: 'UNSUPPORTED_PROTOCOL' } },
    });

    // 6. Heartbeat before hello -> RPC_INVALID_REQUEST
    child.emitStdout({ type: 'conn_opened', connId: 'c-nohello', remoteKey: validKey, path: 'direct', authenticated: true });
    child.emitStdout({
      type: 'frame',
      connId: 'c-nohello',
      line: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'heartbeat', params: { capacity: 1 } }),
    });
    expect(sendCommandsFor(child, 'c-nohello')[0]).toMatchObject({ jsonrpc: '2.0', id: 6, error: { code: RPC_INVALID_REQUEST } });

    await wait(35);
    for (const cid of ['c-proto', 'c-badsec', 'c-parse', 'c-mis', 'c-hproto']) {
      expect(closeCommandsFor(child, cid)).toEqual([{ type: 'close', connId: cid, refused: false }]);
    }

    // 7. Revoked key attempting pair.claim -> immediate close(refused: true)
    h.module.unpairRunner(owner, runnerId);
    const created2 = h.module.createPairing(owner);
    const secret2 = decodePairingTicket(created2.ticket).secret;
    child.emitStdout({ type: 'conn_opened', connId: 'c-rev', remoteKey: validKey, path: 'direct', authenticated: false });
    child.emitStdout({
      type: 'frame',
      connId: 'c-rev',
      line: JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'pair.claim',
        params: { secret: secret2, runnerName: 'Revoked', platform: 'linux', arch: 'x64', version: '0.1.0', protocolVersions: [1] },
      }),
    });
    expect(closeCommandsFor(child, 'c-rev')).toEqual([{ type: 'close', connId: 'c-rev', refused: true }]);
  });

  it('Review Focus #4: second connection for same remoteKey supersedes prior connId gracefully without flipping runner offline, and delivers live pairing.updated on new connId', async () => {
    h.module.start();
    const child = h.latestChild();
    child.emitStdout({
      type: 'ready',
      boundPort: 44000,
      addr: { id: 'gw-id-4', direct: ['127.0.0.1:44000'], relay: null },
    });

    const created = h.module.createPairing(owner);
    const secret = decodePairingTicket(created.ticket).secret;
    const runnerKey = '1'.repeat(64);
    child.emitStdout({ type: 'conn_opened', connId: 'p', remoteKey: runnerKey, path: 'direct', authenticated: false });
    child.emitStdout({
      type: 'frame',
      connId: 'p',
      line: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'pair.claim',
        params: { secret, runnerName: 'Reconnect Box', platform: 'windows', arch: 'x64', version: '0.1.0', protocolVersions: [1] },
      }),
    });
    const runnerId = (sendCommandsFor(child, 'p')[0]!['result'] as { runnerId: string }).runnerId;

    // First authenticated connection
    child.emitStdout({ type: 'conn_opened', connId: 'conn-old', remoteKey: runnerKey, path: 'direct', authenticated: true });
    child.emitStdout({
      type: 'frame',
      connId: 'conn-old',
      line: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'hello',
        params: { runnerId, version: '0.1.0', platform: 'windows', arch: 'x64', protocolVersions: [1], capacity: 2 },
      }),
    });
    expect(h.module.list(owner).runners[0]!.online).toBe(true);

    // Second authenticated connection arrives for the SAME runner before old closes
    child.emitStdout({ type: 'conn_opened', connId: 'conn-new', remoteKey: runnerKey, path: 'relay', authenticated: true });
    child.emitStdout({
      type: 'frame',
      connId: 'conn-new',
      line: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'hello',
        params: { runnerId, version: '0.1.0', platform: 'windows', arch: 'x64', protocolVersions: [1], capacity: 2 },
      }),
    });

    // Old connection closed gracefully (refused: false), runner stays online
    expect(closeCommandsFor(child, 'conn-old')).toEqual([{ type: 'close', connId: 'conn-old', refused: false }]);
    expect(h.module.list(owner).runners[0]!.online).toBe(true);

    // Late conn_closed event for conn-old must NOT flip runner offline!
    child.emitStdout({ type: 'conn_closed', connId: 'conn-old', reason: 'closed' });
    expect(h.module.list(owner).runners[0]!.online).toBe(true);

    // Complete Copilot approval -> pairing.updated delivered live on conn-new (NOT conn-old)
    const flow = await h.module.startCopilotGrant(owner, 'sess-1', runnerId);
    h.setPollResult({
      kind: 'authorized',
      tokens: { accessToken: 'ghu_rc', refreshToken: 'ghr_rc', expiresAt: h.now() + 3_600_000 },
    });
    h.advance(5_000);
    await h.module.pollCopilotFlows();
    h.module.completeCopilotGrant(owner, 'sess-1', runnerId, flow.flowId);

    expect(sendCommandsFor(child, 'conn-new').at(-1)).toEqual({
      jsonrpc: '2.0',
      method: 'pairing.updated',
      params: { state: 'paired' },
    });
    expect(sendCommandsFor(child, 'conn-old')).toHaveLength(1); // only its initial hello reply
  });

  it('manages cancelPairing, pairing expiry sweep, and updateSettings (validating relayUrl and restarting gateway on relay change)', async () => {
    h.module.start();
    const child1 = h.latestChild();
    child1.emitStdout({
      type: 'ready',
      boundPort: 45000,
      addr: { id: 'gw-id-5', direct: ['127.0.0.1:45000'], relay: null },
    });

    // Cancel pairing immediately flips allowPairing -> false
    const p1 = h.module.createPairing(owner);
    expect(child1.commands.filter((c) => c['type'] === 'policy').at(-1)).toMatchObject({ allowPairing: true });
    h.module.cancelPairing(owner, p1.pairingId);
    expect(child1.commands.filter((c) => c['type'] === 'policy').at(-1)).toMatchObject({ allowPairing: false });
    expect(() => h.module.cancelPairing(owner, p1.pairingId)).toThrowError(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );

    // Pairing expiry sweep pushes allowPairing: false once ticket expires
    h.module.createPairing(owner);
    expect(child1.commands.filter((c) => c['type'] === 'policy').at(-1)).toMatchObject({ allowPairing: true });
    h.advance(600_001);
    h.module.sweepExpiredPairings();
    expect(child1.commands.filter((c) => c['type'] === 'policy').at(-1)).toMatchObject({ allowPairing: false });

    // updateSettings rejects relayMode: 'url' without valid https:// relayUrl
    await expect(h.module.updateSettings(owner, { version: 0, relayMode: 'url', relayUrl: null }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(h.module.updateSettings(owner, { version: 0, relayMode: 'url', relayUrl: 'http://insecure.example' }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    // Changing only accountSessionLimit does NOT restart gateway
    const s1 = await h.module.updateSettings(owner, { version: 0, relayMode: 'none', accountSessionLimit: 5 });
    expect(Value.Check(ByocSettingsDto, s1)).toBe(true);
    expect(s1).toEqual({ version: 1, relayMode: 'none', relayUrl: null, accountSessionLimit: 5 });
    expect(h.children).toHaveLength(1);

    // Changing relayMode restarts gateway
    const s2 = await h.module.updateSettings(owner, {
      version: 1,
      relayMode: 'url',
      relayUrl: 'https://relay.example.com',
    });
    expect(s2).toEqual({ version: 2, relayMode: 'url', relayUrl: 'https://relay.example.com', accountSessionLimit: 5 });
    expect(h.children).toHaveLength(2);
  });

  it('secret-hygiene canary: gateway key, pairing secret, and runner Copilot tokens never appear in factory.sqlite, list() DTOs, logs, or workers/ JSON', async () => {
    const publishedBlobs: string[] = [];
    const canaryHarness = createHarness({
      workerArtifacts: {
        publishRunner: async (_req, runner, gatewayId) => {
          // Use the real serializer shape to verify output too
          publishedBlobs.push(JSON.stringify({
            schemaVersion: 1,
            revision: runner.metadataRevision,
            runnerId: runner.id,
            name: runner.name,
            publicKey: runner.publicKey,
            gatewayId,
            platform: runner.platform,
            arch: runner.arch,
            version: runner.version,
            state: runner.state,
            pairedAt: new Date(runner.createdAt).toISOString(),
            updatedAt: new Date(runner.updatedAt).toISOString(),
          }));
        },
        publishPending: async () => {},
      },
    });

    try {
      canaryHarness.module.start();
      const child = canaryHarness.latestChild();
      const initCmd = child.commands.find((c) => c['type'] === 'init')!;
      const gatewaySecretCanary = String(initCmd['secretHex']);

      child.emitStdout({
        type: 'ready',
        boundPort: 46000,
        addr: { id: 'gw-canary', direct: ['192.168.1.99:46000'], relay: 'https://relay.private.local' },
      });

      const created = canaryHarness.module.createPairing(owner);
      const pairingSecretCanary = decodePairingTicket(created.ticket).secret;

      const runnerKey = '9'.repeat(64);
      child.emitStdout({ type: 'conn_opened', connId: 'c1', remoteKey: runnerKey, path: 'direct', authenticated: false });
      child.emitStdout({
        type: 'frame',
        connId: 'c1',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'pair.claim',
          params: {
            secret: pairingSecretCanary,
            runnerName: 'Canary Runner',
            platform: 'linux',
            arch: 'x64',
            version: '0.1.0',
            protocolVersions: [1],
          },
        }),
      });
      const runnerId = (sendCommandsFor(child, 'c1')[0]!['result'] as { runnerId: string }).runnerId;

      const accessCanary = 'ghu_CANARY_RUNNER_ACCESS_TOKEN_998877';
      const refreshCanary = 'ghr_CANARY_RUNNER_REFRESH_TOKEN_665544';
      const flow = await canaryHarness.module.startCopilotGrant(owner, 'sess-canary', runnerId);
      canaryHarness.setPollResult({
        kind: 'authorized',
        tokens: { accessToken: accessCanary, refreshToken: refreshCanary, expiresAt: canaryHarness.now() + 3_600_000 },
      });
      canaryHarness.advance(5_000);
      await canaryHarness.module.pollCopilotFlows();
      canaryHarness.module.completeCopilotGrant(owner, 'sess-canary', runnerId, flow.flowId);

      // Flush SQLite WAL so raw file inspection sees all committed bytes
      canaryHarness.db.pragma('wal_checkpoint(TRUNCATE)');
      const rawSqlite = readFileSync(canaryHarness.dbPath).toString('latin1');
      const listedJson = JSON.stringify(canaryHarness.module.list(owner));
      const allLogs = canaryHarness.logs.join('\n');
      const allWorkersJson = publishedBlobs.join('\n');

      for (const canary of [gatewaySecretCanary, pairingSecretCanary, accessCanary, refreshCanary, 'dev-code-canary-secret']) {
        expect(canary.length).toBeGreaterThan(8);
        expect(rawSqlite).not.toContain(canary);
        expect(listedJson).not.toContain(canary);
        expect(allLogs).not.toContain(canary);
        expect(allWorkersJson).not.toContain(canary);
      }
      expect(allWorkersJson).not.toContain('192.168.1.99');
      expect(allWorkersJson).not.toContain('relay.private.local');
    } finally {
      await canaryHarness.module.close();
      canaryHarness.vault.close();
      canaryHarness.db.close();
      rmSync(canaryHarness.dir, { recursive: true, force: true });
    }
  });

  it('covers RPC auth/mismatch/unpair edge cases, CRUD errors, background timers, onReset, and branches/artifacts default publisher', async () => {
    const mockBranches = { listForUser: vi.fn(() => [{ connectionId: 'c1', state: 'ready' as const, branchName: 'b' } as never]) };
    const mockArtifacts = { putArtifact: vi.fn(async () => { throw new Error('git fail'); }) };

    const dir = mkdtempSync(join(tmpdir(), 'factory-byoc-edge-'));
    const artifactDir = join(dir, 'artifacts');
    mkdirSync(join(artifactDir, 'bin'), { recursive: true });
    const binName = process.platform === 'win32' ? 'factory-gateway.exe' : 'factory-gateway';
    writeFileSync(join(artifactDir, 'bin', binName), 'stub');

    const db = openDatabase(join(dir, 'factory.sqlite'));
    migrate(db);
    db.exec(`
      INSERT INTO users (id) VALUES ('u-owner');
      INSERT INTO identities (id, user_id, provider, issuer, subject, display_name)
      VALUES ('ident-owner', 'u-owner', 'github', 'github.com', '42', 'Owner');
      INSERT INTO management_owner (singleton, provider, host, subject, registration_id)
      VALUES (1, 'github', 'github.com', '42', 'reg-binding-1');
    `);
    const vault = openCredentialVault(join(dir, 'credentials.sqlite'), keyMaterial);
    let clock = 1_700_000_000_000;
    const now = () => clock;
    const setup = createSetupStore(db, now);
    const children: MockChild[] = [];
    const logs: string[] = [];
    let pollShouldThrow = false;

    const mod = createByocModule({
      db,
      vault,
      setup,
      artifactDir,
      githubClientId: 'Iv1.client123',
      registrationBinding: 'reg-binding-1',
      device: {
        start: vi.fn(async () => ({
          deviceCode: 'dc-edge',
          userCode: 'EDGE-1234',
          expiresAt: now() + 900_000,
          intervalMs: 10,
        })),
        poll: vi.fn(async () => {
          if (pollShouldThrow) throw new Error('unexpected poll crash');
          return { kind: 'pending' as const };
        }),
      },
      verifyIdentity: async () => ({ subject: '42' }),
      resolveIdentityId: () => 'ident-owner',
      branches: mockBranches,
      artifacts: mockArtifacts,
      spawn: () => {
        const c = createMockChild();
        children.push(c);
        return c;
      },
      now,
      closeDelayMs: 0,
      pairingSweepIntervalMs: 15,
      copilotPollIntervalMs: 15,
      onLog: (_lvl, msg) => logs.push(msg),
    });

    try {
      // start() is idempotent
      mod.start();
      mod.start();
      const child = children[0]!;
      child.emitStdout({
        type: 'ready',
        boundPort: 47000,
        addr: { id: 'gw-edge', direct: ['127.0.0.1:47000'], relay: null },
      });

      // Unknown frame connId is ignored cleanly
      child.emitStdout({ type: 'frame', connId: 'does-not-exist', line: '{}' });

      // Unauthenticated hello / heartbeat / runner.unpair -> RPC_INVALID_REQUEST + immediate close (closeDelayMs: 0)
      child.emitStdout({ type: 'conn_opened', connId: 'u-hello', remoteKey: '2'.repeat(64), path: 'direct', authenticated: false });
      child.emitStdout({
        type: 'frame',
        connId: 'u-hello',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'hello',
          params: { runnerId: 'r', version: '0.1.0', platform: 'linux', arch: 'x64', protocolVersions: [1], capacity: 1 },
        }),
      });
      expect(sendCommandsFor(child, 'u-hello')[0]).toMatchObject({ error: { code: RPC_INVALID_REQUEST } });
      expect(closeCommandsFor(child, 'u-hello')).toEqual([{ type: 'close', connId: 'u-hello', refused: false }]);

      child.emitStdout({ type: 'conn_opened', connId: 'u-hb', remoteKey: '2'.repeat(64), path: 'direct', authenticated: false });
      child.emitStdout({
        type: 'frame',
        connId: 'u-hb',
        line: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'heartbeat', params: { capacity: 1 } }),
      });
      expect(sendCommandsFor(child, 'u-hb')[0]).toMatchObject({ error: { code: RPC_INVALID_REQUEST } });
      expect(closeCommandsFor(child, 'u-hb')).toEqual([{ type: 'close', connId: 'u-hb', refused: false }]);

      child.emitStdout({ type: 'conn_opened', connId: 'u-unpair', remoteKey: '2'.repeat(64), path: 'direct', authenticated: false });
      child.emitStdout({
        type: 'frame',
        connId: 'u-unpair',
        line: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'runner.unpair', params: { runnerId: 'r' } }),
      });
      expect(sendCommandsFor(child, 'u-unpair')[0]).toMatchObject({ error: { code: RPC_INVALID_REQUEST } });
      expect(closeCommandsFor(child, 'u-unpair')).toEqual([{ type: 'close', connId: 'u-unpair', refused: false }]);

      // session.activity_batch: unauthenticated gets RPC_INVALID_REQUEST + graceful close; authenticated gets RPC_METHOD_NOT_FOUND without closing
      child.emitStdout({ type: 'conn_opened', connId: 'u-act', remoteKey: '2'.repeat(64), path: 'direct', authenticated: false });
      child.emitStdout({
        type: 'frame',
        connId: 'u-act',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 'act-unauth',
          method: 'session.activity_batch',
          params: { runId: 'run-1', sessionRowId: 'sess-1', pieceId: null, events: [] },
        }),
      });
      expect(sendCommandsFor(child, 'u-act')[0]).toEqual({
        jsonrpc: '2.0',
        id: 'act-unauth',
        error: { code: RPC_INVALID_REQUEST, message: 'Authentication required' },
      });
      expect(closeCommandsFor(child, 'u-act')).toEqual([{ type: 'close', connId: 'u-act', refused: false }]);

      child.emitStdout({ type: 'conn_opened', connId: 'a-act', remoteKey: '3'.repeat(64), path: 'direct', authenticated: true });
      child.emitStdout({
        type: 'frame',
        connId: 'a-act',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 'act-auth',
          method: 'session.activity_batch',
          params: { runId: 'run-1', sessionRowId: 'sess-1', pieceId: null, events: [] },
        }),
      });
      expect(sendCommandsFor(child, 'a-act')[0]).toEqual({
        jsonrpc: '2.0',
        id: 'act-auth',
        error: { code: RPC_METHOD_NOT_FOUND, message: 'Method not found' },
      });
      expect(closeCommandsFor(child, 'a-act')).toEqual([]);

      // Authenticated unknown key on hello & runner.unpair -> RPC_RUNNER_MISMATCH + refused: false
      child.emitStdout({ type: 'conn_opened', connId: 'unk-h', remoteKey: '3'.repeat(64), path: 'direct', authenticated: true });
      child.emitStdout({
        type: 'frame',
        connId: 'unk-h',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 4, method: 'hello',
          params: { runnerId: 'r', version: '0.1.0', platform: 'linux', arch: 'x64', protocolVersions: [1], capacity: 1 },
        }),
      });
      expect(sendCommandsFor(child, 'unk-h')[0]).toMatchObject({ error: { code: RPC_RUNNER_MISMATCH } });

      child.emitStdout({ type: 'conn_opened', connId: 'unk-u', remoteKey: '3'.repeat(64), path: 'direct', authenticated: true });
      child.emitStdout({
        type: 'frame',
        connId: 'unk-u',
        line: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'runner.unpair', params: { runnerId: 'r' } }),
      });
      expect(sendCommandsFor(child, 'unk-u')[0]).toMatchObject({ error: { code: RPC_RUNNER_MISMATCH } });

      // Pair a runner (also exercises default branches/artifacts publisher error path)
      const pairing = mod.createPairing(owner);
      const secret = decodePairingTicket(pairing.ticket).secret;
      const runnerKey = '4'.repeat(64);
      child.emitStdout({ type: 'conn_opened', connId: 'c-claim', remoteKey: runnerKey, path: 'direct', authenticated: false });
      child.emitStdout({
        type: 'frame',
        connId: 'c-claim',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 6, method: 'pair.claim',
          params: { secret, runnerName: 'Edge Box', platform: 'linux', arch: 'x64', version: '0.1.0', protocolVersions: [1] },
        }),
      });
      const runnerId = (sendCommandsFor(child, 'c-claim')[0]!['result'] as { runnerId: string }).runnerId;

      // Authenticated pair.claim with SAME committed secret recovers idempotently; with a DIFFERENT secret returns RPC_INVALID_PAIRING without closing
      child.emitStdout({ type: 'conn_opened', connId: 'c-auth-claim', remoteKey: runnerKey, path: 'direct', authenticated: true });
      child.emitStdout({
        type: 'frame',
        connId: 'c-auth-claim',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 7, method: 'pair.claim',
          params: { secret, runnerName: 'Edge Box', platform: 'linux', arch: 'x64', version: '0.1.0', protocolVersions: [1] },
        }),
      });
      expect(sendCommandsFor(child, 'c-auth-claim')[0]).toEqual({
        jsonrpc: '2.0',
        id: 7,
        result: { instanceName: 'Software Factory', runnerId, state: 'needs_copilot' },
      });
      expect(closeCommandsFor(child, 'c-auth-claim')).toHaveLength(0);

      child.emitStdout({
        type: 'frame',
        connId: 'c-auth-claim',
        line: JSON.stringify({
          jsonrpc: '2.0', id: '7b', method: 'pair.claim',
          params: { secret: 'different-secret', runnerName: 'Dup', platform: 'linux', arch: 'x64', version: '0.1.0', protocolVersions: [1] },
        }),
      });
      expect(sendCommandsFor(child, 'c-auth-claim')[1]).toMatchObject({ error: { code: RPC_INVALID_PAIRING } });
      expect(closeCommandsFor(child, 'c-auth-claim')).toHaveLength(0);

      // runner.unpair with mismatched runnerId -> RPC_RUNNER_MISMATCH
      child.emitStdout({
        type: 'frame',
        connId: 'c-auth-claim',
        line: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'runner.unpair', params: { runnerId: 'other-id' } }),
      });
      expect(sendCommandsFor(child, 'c-auth-claim')[2]).toMatchObject({ error: { code: RPC_RUNNER_MISMATCH } });

      // Connect c-main via hello, then send runner.unpair from a DIFFERENT authenticated connId c-other -> closes c-main with refused: true!
      child.emitStdout({ type: 'conn_opened', connId: 'c-main', remoteKey: runnerKey, path: 'direct', authenticated: true });
      child.emitStdout({
        type: 'frame',
        connId: 'c-main',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 9, method: 'hello',
          params: { runnerId, version: '0.1.0', platform: 'linux', arch: 'x64', protocolVersions: [1], capacity: 1 },
        }),
      });

      // CRUD error & no-op checks
      expect(() => mod.getPairing(owner, 'missing-pairing')).toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
      expect(() => mod.updateRunner(owner, 'missing-runner', { name: 'X' })).toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
      expect(() => mod.updateRunner(owner, runnerId, { name: '   ' })).toThrowError(expect.objectContaining({ code: 'INVALID_REQUEST' }));
      // isDefault-only update succeeds without incrementing metadataRevision
      const sameRev = mod.updateRunner(owner, runnerId, { isDefault: true });
      expect(sameRev.isDefault).toBe(true);
      expect(() => mod.unpairRunner(owner, 'missing-runner')).toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));

      // Start and cancel Copilot grant via module façade + let background timers tick
      const flow = await mod.startCopilotGrant(owner, 'sess-edge', runnerId);
      clock += 20;
      await wait(45);
      mod.cancelCopilotGrant(owner, 'sess-edge', runnerId, flow.flowId);
      expect(mod.getCopilotGrantStatus(owner, 'sess-edge', runnerId, flow.flowId)).toEqual({ state: 'cancelled' });

      // Now runner.unpair from second connection c-other closes c-main with refused: true
      child.emitStdout({ type: 'conn_opened', connId: 'c-other', remoteKey: runnerKey, path: 'direct', authenticated: true });
      child.emitStdout({
        type: 'frame',
        connId: 'c-other',
        line: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'runner.unpair', params: { runnerId } }),
      });
      expect(closeCommandsFor(child, 'c-main')).toEqual([{ type: 'close', connId: 'c-main', refused: true }]);
      expect(closeCommandsFor(child, 'c-other')).toEqual([{ type: 'close', connId: 'c-other', refused: false }]);

      // Unpaired runner sending hello, heartbeat, or runner.unpair gets closed with refused: true
      child.emitStdout({ type: 'conn_opened', connId: 'c-unp-h', remoteKey: runnerKey, path: 'direct', authenticated: true });
      child.emitStdout({
        type: 'frame',
        connId: 'c-unp-h',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 11, method: 'hello',
          params: { runnerId, version: '0.1.0', platform: 'linux', arch: 'x64', protocolVersions: [1], capacity: 1 },
        }),
      });
      expect(closeCommandsFor(child, 'c-unp-h')).toEqual([{ type: 'close', connId: 'c-unp-h', refused: true }]);

      child.emitStdout({
        type: 'frame',
        connId: 'c-main',
        line: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'heartbeat', params: { capacity: 1 } }),
      });
      expect(closeCommandsFor(child, 'c-main').at(-1)).toEqual({ type: 'close', connId: 'c-main', refused: true });

      child.emitStdout({ type: 'conn_opened', connId: 'c-unp-u', remoteKey: runnerKey, path: 'direct', authenticated: true });
      child.emitStdout({
        type: 'frame',
        connId: 'c-unp-u',
        line: JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'runner.unpair', params: { runnerId } }),
      });
      expect(closeCommandsFor(child, 'c-unp-u')).toEqual([{ type: 'close', connId: 'c-unp-u', refused: true }]);

      // Idempotent second unpairRunner succeeds
      expect(mod.unpairRunner(owner, runnerId)).toEqual({ runnerId, state: 'unpaired' });

      // Unexpected child crash triggers onReset cleanly
      pollShouldThrow = true;
      child.emitExit(1);
      await wait(30);
      expect(mod.list(owner).gateway.state).toBe('unavailable');
      expect(logs.length).toBeGreaterThan(0);
    } finally {
      await mod.close();
      vault.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cancels pending flush close when peer closes first, flips offline on active conn_closed, validates malformed https URL, and handles default options and overlapping poll close', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-byoc-defaults-'));
    const artifactDir = join(dir, 'artifacts');
    mkdirSync(join(artifactDir, 'bin'), { recursive: true });
    const binName = process.platform === 'win32' ? 'factory-gateway.exe' : 'factory-gateway';
    writeFileSync(join(artifactDir, 'bin', binName), 'stub');

    const db = openDatabase(join(dir, 'factory.sqlite'));
    migrate(db);
    db.exec(`
      INSERT INTO users (id) VALUES ('u-owner');
      INSERT INTO identities (id, user_id, provider, issuer, subject, display_name)
      VALUES ('ident-owner', 'u-owner', 'github', 'github.com', '42', 'Owner');
      INSERT INTO management_owner (singleton, provider, host, subject, registration_id)
      VALUES (1, 'github', 'github.com', '42', 'reg-binding-1');
    `);
    const vault = openCredentialVault(join(dir, 'credentials.sqlite'), keyMaterial);
    const setup = createSetupStore(db);
    const children: MockChild[] = [];

    let releasePoll!: () => void;
    const pollGate = new Promise<void>((resolve) => { releasePoll = resolve; });

    // Minimal default options (no workerArtifacts, no branches/artifacts, default now/closeDelayMs/instanceName)
    const mod = createByocModule({
      db,
      vault,
      setup,
      artifactDir,
      githubClientId: 'Iv1.client123',
      registrationBinding: 'reg-binding-1',
      device: {
        start: vi.fn(async () => ({
          deviceCode: 'dc-def',
          userCode: 'DEF1-2345',
          expiresAt: Date.now() + 900_000,
          intervalMs: 1,
        })),
        poll: vi.fn(async () => {
          await pollGate;
          return { kind: 'pending' as const };
        }),
      },
      verifyIdentity: async () => ({ subject: '42' }),
      resolveIdentityId: () => 'ident-owner',
      spawn: () => {
        const c = createMockChild();
        children.push(c);
        return c;
      },
      copilotPollIntervalMs: 10,
    });

    try {
      mod.start();
      const child = children[0]!;
      child.emitStdout({
        type: 'ready',
        boundPort: 48000,
        addr: { id: 'gw-def', direct: ['127.0.0.1:48000'], relay: null },
      });

      // Malformed https URL matching regex fails URL.parse
      await expect(mod.updateSettings(owner, { version: 0, relayMode: 'url', relayUrl: 'https://[bad' }))
        .rejects.toMatchObject({ code: 'INVALID_REQUEST' });

      // Pair a runner (no workerArtifacts -> no-op)
      const p = mod.createPairing(owner);
      const decoded = decodePairingTicket(p.ticket);
      expect(decoded.instanceName).toBe('Software Factory');

      // Peer closes before 50ms flush window cancels pending close timer
      child.emitStdout({ type: 'conn_opened', connId: 'early-close', remoteKey: '5'.repeat(64), path: 'direct', authenticated: false });
      child.emitStdout({ type: 'frame', connId: 'early-close', line: '{bad' });
      child.emitStdout({ type: 'conn_closed', connId: 'early-close', reason: 'peer_closed' });
      await wait(70);
      expect(closeCommandsFor(child, 'early-close')).toHaveLength(0);

      // Pair and connect active runner, then close active conn -> online flips false
      const key = '6'.repeat(64);
      child.emitStdout({ type: 'conn_opened', connId: 'c-p', remoteKey: key, path: 'direct', authenticated: false });
      child.emitStdout({
        type: 'frame',
        connId: 'c-p',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'pair.claim',
          params: { secret: decoded.secret, runnerName: 'Def Box', platform: 'linux', arch: 'x64', version: '0.1.0', protocolVersions: [1] },
        }),
      });
      const runnerId = (sendCommandsFor(child, 'c-p')[0]!['result'] as { runnerId: string }).runnerId;
      child.emitStdout({ type: 'conn_opened', connId: 'c-live', remoteKey: key, path: 'direct', authenticated: true });
      child.emitStdout({
        type: 'frame',
        connId: 'c-live',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 2, method: 'hello',
          params: { runnerId, version: '0.1.0', platform: 'linux', arch: 'x64', protocolVersions: [1], capacity: 1 },
        }),
      });
      expect(mod.list(owner).runners[0]!.online).toBe(true);
      child.emitStdout({ type: 'conn_closed', connId: 'c-live', reason: 'disconnect' });
      expect(mod.list(owner).runners[0]!.online).toBe(false);

      // Pending close cleared by stop() / close() and overlapping poll timer skipped + awaited on close()
      await mod.startCopilotGrant(owner, 'sess-def', runnerId);
      await wait(35); // triggers pollNext (blocked on pollGate) AND a second timer tick that skips while pollPending
      child.emitStdout({ type: 'conn_opened', connId: 'pending-at-stop', remoteKey: '7'.repeat(64), path: 'direct', authenticated: false });
      child.emitStdout({ type: 'frame', connId: 'pending-at-stop', line: '{bad' });
      const closing = mod.close();
      releasePoll();
      await closing;
      expect(closeCommandsFor(child, 'pending-at-stop')).toHaveLength(0);
    } finally {
      releasePoll();
      await mod.close();
      vault.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('filters activeCopilotFlow by sessionId in list() and updateRunner(), retains updated heartbeat path, and avoids orphan pairing on ticket encode failure', async () => {
    h.module.start();
    const child = h.latestChild();
    child.emitStdout({
      type: 'ready',
      boundPort: 49000,
      addr: { id: 'gw-sess', direct: ['127.0.0.1:49000'], relay: null },
    });

    const created = h.module.createPairing(owner);
    const secret = decodePairingTicket(created.ticket).secret;
    const runnerKey = 'a'.repeat(64);
    child.emitStdout({ type: 'conn_opened', connId: 'p-sess', remoteKey: runnerKey, path: 'direct', authenticated: false });
    child.emitStdout({
      type: 'frame',
      connId: 'p-sess',
      line: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'pair.claim',
        params: {
          secret,
          runnerName: 'Session Runner',
          platform: 'linux',
          arch: 'x64',
          version: '0.1.0',
          protocolVersions: [1],
        },
      }),
    });
    const runnerId = (sendCommandsFor(child, 'p-sess')[0]!['result'] as { runnerId: string }).runnerId;

    // Cross-session filtering of activeCopilotFlow
    const flow = await h.module.startCopilotGrant(owner, 'sess-origin', runnerId);
    expect(h.module.list(owner, 'sess-origin').runners[0]!.activeCopilotFlow?.flowId).toBe(flow.flowId);
    expect(h.module.list(owner, 'sess-other').runners[0]!.activeCopilotFlow).toBeNull();
    expect(h.module.list(owner).runners[0]!.activeCopilotFlow?.flowId).toBe(flow.flowId);

    expect(h.module.updateRunner(owner, runnerId, { name: 'Renamed 1' }, 'sess-other').activeCopilotFlow).toBeNull();
    expect(h.module.updateRunner(owner, runnerId, { name: 'Renamed 2' }, 'sess-origin').activeCopilotFlow?.flowId).toBe(flow.flowId);

    // Heartbeat with path updates cached conn.path so subsequent heartbeats without path retain it
    child.emitStdout({ type: 'conn_opened', connId: 'c-path', remoteKey: runnerKey, path: 'direct', authenticated: true });
    child.emitStdout({
      type: 'frame',
      connId: 'c-path',
      line: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'hello',
        params: { runnerId, version: '0.1.0', platform: 'linux', arch: 'x64', protocolVersions: [1], capacity: 2 },
      }),
    });
    expect(h.module.list(owner).runners[0]!.linkPath).toBe('direct');

    child.emitStdout({
      type: 'frame',
      connId: 'c-path',
      line: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'heartbeat',
        params: { capacity: 2, path: 'relay' },
      }),
    });
    expect(h.module.list(owner).runners[0]!.linkPath).toBe('relay');

    child.emitStdout({
      type: 'frame',
      connId: 'c-path',
      line: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'heartbeat',
        params: { capacity: 2 },
      }),
    });
    expect(h.module.list(owner).runners[0]!.linkPath).toBe('relay');

    // Ticket encoding failure (e.g. gateway has no direct addresses and no relay) must not create an orphan pairing row or push allowPairing: true
    const badHarness = createHarness();
    try {
      badHarness.module.start();
      const badChild = badHarness.latestChild();
      badChild.emitStdout({
        type: 'ready',
        boundPort: 49001,
        addr: { id: 'gw-bad', direct: [], relay: null },
      });
      const policiesBefore = badChild.commands.filter((c) => c['type'] === 'policy').length;
      expect(() => badHarness.module.createPairing(owner)).toThrowError(
        expect.objectContaining({ code: 'CAPABILITY_UNAVAILABLE' }),
      );
      const pairingRows = badHarness.db.prepare('SELECT COUNT(*) AS count FROM runner_pairings').get() as { count: number };
      expect(pairingRows.count).toBe(0);
      expect(badChild.commands.filter((c) => c['type'] === 'policy')).toHaveLength(policiesBefore);
    } finally {
      await badHarness.module.close();
      badHarness.vault.close();
      badHarness.db.close();
      rmSync(badHarness.dir, { recursive: true, force: true });
    }
  });

  it('preserves first malformed-frame close deadline, escalates pending close on refused: true, supports empty hello runnerId, recovers pair.claim, sanitizes frame-handler throws, and resets connections before gateway restart', async () => {
    const customHarness = createHarness({ closeDelayMs: 60 });
    try {
      customHarness.module.start();
      const child = customHarness.latestChild();
      child.emitStdout({
        type: 'ready',
        boundPort: 49500,
        addr: { id: 'gw-fix', direct: ['127.0.0.1:49500'], relay: null },
      });

      // Finding #4a: repeated malformed frames must NOT reset the initial close deadline and must be ignored once pendingClose is set
      child.emitStdout({ type: 'conn_opened', connId: 'c-flood', remoteKey: 'a'.repeat(64), path: 'direct', authenticated: false });
      child.emitStdout({ type: 'frame', connId: 'c-flood', line: '{bad1' });
      await wait(30);
      child.emitStdout({ type: 'frame', connId: 'c-flood', line: '{bad2' });
      child.emitStdout({ type: 'frame', connId: 'c-flood', line: '{bad3' });
      // Only the first malformed frame produced a reply
      expect(sendCommandsFor(child, 'c-flood')).toHaveLength(1);
      // Original 60ms deadline expires within ~45ms more (well before 30+60ms)
      await wait(45);
      expect(closeCommandsFor(child, 'c-flood')).toEqual([{ type: 'close', connId: 'c-flood', refused: false }]);

      // Pair a runner and test Finding #5 (unauthenticated pair.claim recovery) + Finding #6 (empty runnerId on hello returns canonical runnerId)
      const created = customHarness.module.createPairing(owner);
      const secret = decodePairingTicket(created.ticket).secret;
      const runnerKey = 'b'.repeat(64);
      child.emitStdout({ type: 'conn_opened', connId: 'c-pair-1', remoteKey: runnerKey, path: 'direct', authenticated: false });
      child.emitStdout({
        type: 'frame',
        connId: 'c-pair-1',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'pair.claim',
          params: { secret, runnerName: 'Recoverable', platform: 'linux', arch: 'x64', version: '0.1.0', protocolVersions: [1] },
        }),
      });
      const runnerId = (sendCommandsFor(child, 'c-pair-1')[0]!['result'] as { runnerId: string }).runnerId;

      // Retry pair.claim on an unauthenticated connection with the same key & secret -> idempotent recovery + graceful close
      child.emitStdout({ type: 'conn_opened', connId: 'c-pair-retry', remoteKey: runnerKey, path: 'direct', authenticated: false });
      child.emitStdout({
        type: 'frame',
        connId: 'c-pair-retry',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'pair.claim',
          params: { secret, runnerName: 'Recoverable', platform: 'linux', arch: 'x64', version: '0.1.0', protocolVersions: [1] },
        }),
      });
      // Repeated claim frames on the unauthenticated pairing connection while close is pending are ignored
      child.emitStdout({
        type: 'frame',
        connId: 'c-pair-retry',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: '2b',
          method: 'pair.claim',
          params: { secret, runnerName: 'Recoverable', platform: 'linux', arch: 'x64', version: '0.1.0', protocolVersions: [1] },
        }),
      });
      expect(sendCommandsFor(child, 'c-pair-retry')).toEqual([
        {
          jsonrpc: '2.0',
          id: 2,
          result: { instanceName: 'My Factory', runnerId, state: 'needs_copilot' },
        },
      ]);
      // Both fresh (c-pair-1) and idempotent (c-pair-retry) unauthenticated pairing connections schedule graceful close
      await wait(80);
      expect(closeCommandsFor(child, 'c-pair-1')).toEqual([{ type: 'close', connId: 'c-pair-1', refused: false }]);
      expect(closeCommandsFor(child, 'c-pair-retry')).toEqual([{ type: 'close', connId: 'c-pair-retry', refused: false }]);

      // Finding #6: authenticated hello with empty runnerId succeeds and returns canonical runnerId
      child.emitStdout({ type: 'conn_opened', connId: 'c-empty-id', remoteKey: runnerKey, path: 'direct', authenticated: true });
      child.emitStdout({
        type: 'frame',
        connId: 'c-empty-id',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 'h-empty',
          method: 'hello',
          params: { runnerId: '', version: '0.1.0', platform: 'linux', arch: 'x64', protocolVersions: [1], capacity: 3 },
        }),
      });
      expect(sendCommandsFor(child, 'c-empty-id')[0]).toEqual({
        jsonrpc: '2.0',
        id: 'h-empty',
        result: {
          protocolVersion: 1,
          runnerId,
          pairingState: 'needs_copilot',
          heartbeatIntervalSecs: 30,
          capabilities: [...RUNNER_CAPABILITIES],
          gatewayAddr: { id: 'gw-fix', direct: ['127.0.0.1:49500'], relay: null },
        },
      });
      expect(customHarness.module.list(owner).runners[0]!.online).toBe(true);

      // Finding #7: unexpected throw inside frame handler is caught, logged with sanitized static message only, and schedules graceful close
      customHarness.db.exec(`CREATE TRIGGER fail_heartbeat_update BEFORE UPDATE OF last_heartbeat_at ON runners
        BEGIN SELECT RAISE(ABORT, 'sensitive_db_detail_xyz'); END`);
      child.emitStdout({
        type: 'frame',
        connId: 'c-empty-id',
        line: JSON.stringify({ jsonrpc: '2.0', id: 'hb-boom', method: 'heartbeat', params: { capacity: 3 } }),
      });
      customHarness.db.exec('DROP TRIGGER fail_heartbeat_update');
      expect(customHarness.logs).toContain('Failed to handle runner frame');
      expect(customHarness.logs.join('\n')).not.toContain('sensitive_db_detail_xyz');
      expect(customHarness.logs.join('\n')).not.toContain('hb-boom');

      // Finding #4b: escalating an already-pending graceful close (c-empty-id) to refused: true cancels timer and closes immediately!
      expect(closeCommandsFor(child, 'c-empty-id')).toHaveLength(0);
      customHarness.module.unpairRunner(owner, runnerId);
      expect(closeCommandsFor(child, 'c-empty-id')).toEqual([
        { type: 'close', connId: 'c-empty-id', refused: true },
      ]);

      // Finding #8: updateSettings clears connection state BEFORE gateway.restart() resolves
      const p2 = customHarness.module.createPairing(owner);
      const s2 = decodePairingTicket(p2.ticket).secret;
      const runnerKey2 = 'c'.repeat(64);
      child.emitStdout({ type: 'conn_opened', connId: 'c-p2', remoteKey: runnerKey2, path: 'direct', authenticated: false });
      child.emitStdout({
        type: 'frame',
        connId: 'c-p2',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'pair.claim',
          params: { secret: s2, runnerName: 'Restart Box', platform: 'linux', arch: 'x64', version: '0.1.0', protocolVersions: [1] },
        }),
      });
      const runnerId2 = (sendCommandsFor(child, 'c-p2')[0]!['result'] as { runnerId: string }).runnerId;
      child.emitStdout({ type: 'conn_opened', connId: 'c-live-2', remoteKey: runnerKey2, path: 'direct', authenticated: true });
      child.emitStdout({
        type: 'frame',
        connId: 'c-live-2',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 11,
          method: 'hello',
          params: { runnerId: runnerId2, version: '0.1.0', platform: 'linux', arch: 'x64', protocolVersions: [1], capacity: 2 },
        }),
      });
      expect(customHarness.module.list(owner).runners[0]!.online).toBe(true);

      // Start updateSettings that restarts gateway; BEFORE awaiting completion, runner must ALREADY show online: false
      const restarting = customHarness.module.updateSettings(owner, { version: 0, relayMode: 'n0' });
      expect(customHarness.module.list(owner).runners[0]!.online).toBe(false);
      await restarting;
    } finally {
      await customHarness.module.close();
      customHarness.vault.close();
      customHarness.db.close();
      rmSync(customHarness.dir, { recursive: true, force: true });
    }
  });

  it('retries failed unpair workers/ artifact publications on the periodic retry timer, catches up on gateway ready, and stops cleanly on stop()/close()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-byoc-retry-'));
    const artifactDir = join(dir, 'artifacts');
    mkdirSync(join(artifactDir, 'bin'), { recursive: true });
    const binName = process.platform === 'win32' ? 'factory-gateway.exe' : 'factory-gateway';
    writeFileSync(join(artifactDir, 'bin', binName), 'stub');

    const db = openDatabase(join(dir, 'factory.sqlite'));
    migrate(db);
    db.exec(`
      INSERT INTO users (id) VALUES ('u-owner');
      INSERT INTO identities (id, user_id, provider, issuer, subject, display_name)
      VALUES ('ident-owner', 'u-owner', 'github', 'portal:github.com', '42', 'Owner');
      INSERT INTO management_owner (singleton, provider, host, subject, registration_id)
      VALUES (1, 'github', 'github.com', '42', 'reg-binding-1');
      INSERT INTO repositories (id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url)
      VALUES ('repo-1', 'github', 'github.com', 'org', '101', 'https://github.com/org/repo');
      INSERT INTO repo_connections (id, repo_id, user_id, identity_id, connected_at)
      VALUES ('conn-1', 'repo-1', 'u-owner', 'ident-owner', 1);
    `);
    const vault = openCredentialVault(join(dir, 'credentials.sqlite'), keyMaterial);
    const setup = createSetupStore(db);
    const children: MockChild[] = [];
    const logs: string[] = [];

    let failUnpairSnapshot = true;
    const putCalls: Array<{ path: string; state: string; gatewayId: string | null }> = [];
    const mockBranches = {
      listForUser: vi.fn(() => [{ connectionId: 'conn-1', state: 'ready' as const, branchName: 'b' } as never]),
    };
    const mockArtifacts = {
      putArtifact: vi.fn(async (_req: { id: string }, _connId: string, input: { repositoryPath: string; bytes: Buffer }) => {
        const parsed = JSON.parse(input.bytes.toString('utf8')) as { state: string; gatewayId: string | null };
        if (parsed.state === 'unpaired' && failUnpairSnapshot) {
          throw new Error('transient github outage');
        }
        putCalls.push({ path: input.repositoryPath, state: parsed.state, gatewayId: parsed.gatewayId });
        return {} as never;
      }),
    };

    const mod = createByocModule({
      db,
      vault,
      setup,
      artifactDir,
      githubClientId: 'Iv1.client123',
      registrationBinding: 'reg-binding-1',
      device: {
        start: vi.fn(async () => ({ deviceCode: 'dc', userCode: 'CODE', expiresAt: Date.now() + 900_000, intervalMs: 5_000 })),
        poll: vi.fn(async () => ({ kind: 'pending' as const })),
      },
      verifyIdentity: async () => ({ subject: '42' }),
      resolveIdentityId: () => 'ident-owner',
      branches: mockBranches,
      artifacts: mockArtifacts,
      spawn: () => {
        const c = createMockChild();
        children.push(c);
        return c;
      },
      artifactRetryIntervalMs: 20,
      onLog: (_lvl, msg) => logs.push(msg),
    });

    try {
      mod.start();
      const child = children[0]!;
      child.emitStdout({
        type: 'ready',
        boundPort: 49600,
        addr: { id: 'gw-retry', direct: ['127.0.0.1:49600'], relay: null },
      });

      // Pair runner -> rev 1 published
      const pairing = mod.createPairing(owner);
      const secret = decodePairingTicket(pairing.ticket).secret;
      child.emitStdout({ type: 'conn_opened', connId: 'c1', remoteKey: 'd'.repeat(64), path: 'direct', authenticated: false });
      child.emitStdout({
        type: 'frame',
        connId: 'c1',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'pair.claim',
          params: { secret, runnerName: 'Retry Box', platform: 'linux', arch: 'x64', version: '0.1.0', protocolVersions: [1] },
        }),
      });
      const runnerId = (sendCommandsFor(child, 'c1')[0]!['result'] as { runnerId: string }).runnerId;
      await wait(15);
      expect(putCalls).toEqual([{ path: `workers/${runnerId}/meta-1.json`, state: 'needs_copilot', gatewayId: 'gw-retry' }]);

      // Unpair while GitHub fails transiently -> meta-2.json fails initially
      mod.unpairRunner(owner, runnerId);
      await wait(15);
      expect(putCalls).toHaveLength(1);

      // GitHub recovers -> periodic retry timer publishes the unpaired meta-2.json automatically!
      failUnpairSnapshot = false;
      await wait(50);
      expect(putCalls).toEqual([
        { path: `workers/${runnerId}/meta-1.json`, state: 'needs_copilot', gatewayId: 'gw-retry' },
        { path: `workers/${runnerId}/meta-2.json`, state: 'unpaired', gatewayId: 'gw-retry' },
      ]);

      // stop() clears the periodic timer so no further listForUser calls happen
      mod.stop();
      const listCountAfterStop = mockBranches.listForUser.mock.calls.length;
      await wait(55);
      expect(mockBranches.listForUser.mock.calls.length).toBe(listCountAfterStop);
    } finally {
      await mod.close();
      vault.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('guards periodic artifact retry against overlapping ticks, missing owner, owner lookup errors, and publisher rejections', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-byoc-retry-err-'));
    const artifactDir = join(dir, 'artifacts');
    mkdirSync(join(artifactDir, 'bin'), { recursive: true });
    const binName = process.platform === 'win32' ? 'factory-gateway.exe' : 'factory-gateway';
    writeFileSync(join(artifactDir, 'bin', binName), 'stub');

    const db = openDatabase(join(dir, 'factory.sqlite'));
    migrate(db);
    const vault = openCredentialVault(join(dir, 'credentials.sqlite'), keyMaterial);
    const setup = createSetupStore(db);
    const children: MockChild[] = [];
    const logs: string[] = [];

    let releasePending!: () => void;
    let pendingGate = new Promise<void>((resolve) => { releasePending = resolve; });
    let pendingEntered!: () => void;
    let enteredPromise = new Promise<void>((resolve) => { pendingEntered = resolve; });
    let shouldReject = false;
    const publishPending = vi.fn(async () => {
      if (shouldReject) throw new Error('boom');
      pendingEntered();
      await pendingGate;
    });

    // Exercise default resolveOwnerUserId when unclaimed and when owner identity is missing
    const defaultOwnerMod = createByocModule({
      db,
      vault,
      setup,
      artifactDir,
      githubClientId: 'Iv1.client123',
      registrationBinding: 'reg-binding-1',
      device: {
        start: vi.fn(async () => ({ deviceCode: 'dc', userCode: 'CODE', expiresAt: Date.now() + 900_000, intervalMs: 5_000 })),
        poll: vi.fn(async () => ({ kind: 'pending' as const })),
      },
      verifyIdentity: async () => ({ subject: '42' }),
      resolveIdentityId: () => null,
      workerArtifacts: {
        publishRunner: vi.fn(async () => {}),
        publishPending: vi.fn(async () => {}),
      },
      spawn: () => {
        const c = createMockChild();
        children.push(c);
        return c;
      },
      artifactRetryIntervalMs: 15,
      onLog: (_lvl, msg) => logs.push(msg),
    });

    let ownerMode: 'none' | 'throw' | 'ok' = 'none';
    const mod = createByocModule({
      db,
      vault,
      setup,
      artifactDir,
      githubClientId: 'Iv1.client123',
      registrationBinding: 'reg-binding-1',
      device: {
        start: vi.fn(async () => ({ deviceCode: 'dc', userCode: 'CODE', expiresAt: Date.now() + 900_000, intervalMs: 5_000 })),
        poll: vi.fn(async () => ({ kind: 'pending' as const })),
      },
      verifyIdentity: async () => ({ subject: '42' }),
      resolveIdentityId: () => 'ident-owner',
      resolveOwnerUserId: () => {
        if (ownerMode === 'none') return null;
        if (ownerMode === 'throw') throw new Error('db closed');
        return 'u-owner';
      },
      workerArtifacts: {
        publishRunner: vi.fn(async () => {}),
        publishPending,
      },
      spawn: () => {
        const c = createMockChild();
        children.push(c);
        return c;
      },
      artifactRetryIntervalMs: 15,
      onLog: (_lvl, msg) => logs.push(msg),
    });

    try {
      // Unclaimed DB -> default resolveOwnerUserId returns null
      defaultOwnerMod.start();
      await wait(25);
      // Claimed owner without matching identity row -> default resolveOwnerUserId returns null
      db.exec(`
        INSERT INTO management_owner (singleton, provider, host, subject, registration_id)
        VALUES (1, 'github', 'github.com', '42', 'reg-binding-1');
      `);
      await wait(25);
      await defaultOwnerMod.close();

      mod.start();
      // Owner unclaimed -> skipped cleanly
      await wait(25);
      expect(publishPending).not.toHaveBeenCalled();

      // Owner lookup throws -> logs sanitized warning
      ownerMode = 'throw';
      await wait(25);
      expect(logs).toContain('Runner artifact retry could not resolve owner');

      // Owner present -> starts single-flight publishPending; overlapping tick is skipped
      ownerMode = 'ok';
      await enteredPromise;
      await wait(35);
      expect(publishPending).toHaveBeenCalledTimes(1);

      // Reject path logs sanitized warning
      shouldReject = true;
      releasePending();
      await wait(30);
      expect(logs).toContain('Runner artifact retry worker failed');

      // Hold a fresh in-flight retry across close()
      shouldReject = false;
      pendingGate = new Promise<void>((resolve) => { releasePending = resolve; });
      enteredPromise = new Promise<void>((resolve) => { pendingEntered = resolve; });
      await enteredPromise;
      const closing = mod.close();
      releasePending();
      await closing;
    } finally {
      releasePending();
      await defaultOwnerMod.close();
      await mod.close();
      vault.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rotates active ready flow tokens on owner unpair, runner-initiated unpair, and flow cancellation and awaits rotations on close()', async () => {
    h.module.start();
    const child = h.latestChild();
    child.emitStdout({
      type: 'ready',
      boundPort: 49700,
      addr: { id: 'gw-rot', direct: ['127.0.0.1:49700'], relay: null },
    });

    // Pair Runner A and get a ready Copilot flow, then owner-unpair -> rotates canceled flow token
    const p1 = h.module.createPairing(owner);
    const s1 = decodePairingTicket(p1.ticket).secret;
    const key1 = 'a'.repeat(64);
    child.emitStdout({ type: 'conn_opened', connId: 'c-a', remoteKey: key1, path: 'direct', authenticated: false });
    child.emitStdout({
      type: 'frame',
      connId: 'c-a',
      line: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'pair.claim',
        params: { secret: s1, runnerName: 'Runner A', platform: 'linux', arch: 'x64', version: '0.1.0', protocolVersions: [1] },
      }),
    });
    const runnerA = (sendCommandsFor(child, 'c-a')[0]!['result'] as { runnerId: string }).runnerId;

    await h.module.startCopilotGrant(owner, 'sess-a', runnerA);
    h.setPollResult({
      kind: 'authorized',
      tokens: { accessToken: 'ghu_a_ready', refreshToken: 'ghr_a_ready_flow', expiresAt: h.now() + 3_600_000 },
    });
    h.advance(5_000);
    await h.module.pollCopilotFlows();
    h.module.unpairRunner(owner, runnerA);

    // Pair Runner B, get a ready Copilot flow, then runner-initiated runner.unpair -> rotates canceled flow token
    const p2 = h.module.createPairing(owner);
    const s2 = decodePairingTicket(p2.ticket).secret;
    const key2 = 'b'.repeat(64);
    child.emitStdout({ type: 'conn_opened', connId: 'c-b', remoteKey: key2, path: 'direct', authenticated: false });
    child.emitStdout({
      type: 'frame',
      connId: 'c-b',
      line: JSON.stringify({
        jsonrpc: '2.0', id: 2, method: 'pair.claim',
        params: { secret: s2, runnerName: 'Runner B', platform: 'linux', arch: 'x64', version: '0.1.0', protocolVersions: [1] },
      }),
    });
    const runnerB = (sendCommandsFor(child, 'c-b')[0]!['result'] as { runnerId: string }).runnerId;

    await h.module.startCopilotGrant(owner, 'sess-b', runnerB);
    h.setPollResult({
      kind: 'authorized',
      tokens: { accessToken: 'ghu_b_ready', refreshToken: 'ghr_b_ready_flow', expiresAt: h.now() + 3_600_000 },
    });
    h.advance(5_000);
    await h.module.pollCopilotFlows();
    child.emitStdout({ type: 'conn_opened', connId: 'c-b-auth', remoteKey: key2, path: 'direct', authenticated: true });
    child.emitStdout({
      type: 'frame',
      connId: 'c-b-auth',
      line: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'runner.unpair', params: { runnerId: runnerB } }),
    });

    // Pair Runner C, get a ready Copilot flow, then cancel via module -> tracked & awaited on close()
    const p3 = h.module.createPairing(owner);
    const s3 = decodePairingTicket(p3.ticket).secret;
    const key3 = 'c'.repeat(64);
    child.emitStdout({ type: 'conn_opened', connId: 'c-c', remoteKey: key3, path: 'direct', authenticated: false });
    child.emitStdout({
      type: 'frame',
      connId: 'c-c',
      line: JSON.stringify({
        jsonrpc: '2.0', id: 4, method: 'pair.claim',
        params: { secret: s3, runnerName: 'Runner C', platform: 'linux', arch: 'x64', version: '0.1.0', protocolVersions: [1] },
      }),
    });
    const runnerC = (sendCommandsFor(child, 'c-c')[0]!['result'] as { runnerId: string }).runnerId;

    const flowC = await h.module.startCopilotGrant(owner, 'sess-c', runnerC);
    h.setPollResult({
      kind: 'authorized',
      tokens: { accessToken: 'ghu_c_ready', refreshToken: 'ghr_c_ready_flow', expiresAt: h.now() + 3_600_000 },
    });
    h.advance(5_000);
    await h.module.pollCopilotFlows();
    h.module.cancelCopilotGrant(owner, 'sess-c', runnerC, flowC.flowId);

    await h.module.close();
    expect(h.rotations.map((r) => r.refreshToken)).toEqual([
      'ghr_a_ready_flow',
      'ghr_b_ready_flow',
      'ghr_c_ready_flow',
    ]);
  });

  it('includes capabilities and gatewayAddr in welcome, pushes gateway.relay_updated on url/none relay switch, and returns -32601 for unimplemented session RPCs', async () => {
    const relayHarness = createHarness({ advertiseDirectAddresses: ['198.51.100.10:49800'] });
    try {
      relayHarness.module.start();
      const child1 = relayHarness.latestChild();
      child1.emitStdout({
        type: 'ready',
        boundPort: 49800,
        addr: { id: 'gw-relay-1', direct: ['127.0.0.1:49800'], relay: 'https://initial.relay.example' },
      });

      // Pair a runner and authenticate via hello
      const pairing = relayHarness.module.createPairing(owner);
      const secret = decodePairingTicket(pairing.ticket).secret;
      const runnerKey = 'e'.repeat(64);
      child1.emitStdout({ type: 'conn_opened', connId: 'c-pair', remoteKey: runnerKey, path: 'direct', authenticated: false });
      child1.emitStdout({
        type: 'frame',
        connId: 'c-pair',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'pair.claim',
          params: { secret, runnerName: 'Relay Box', platform: 'linux', arch: 'x64', version: '0.1.0', protocolVersions: [1] },
        }),
      });
      const runnerId = (sendCommandsFor(child1, 'c-pair')[0]!['result'] as { runnerId: string }).runnerId;
      child1.emitStdout({ type: 'conn_closed', connId: 'c-pair', reason: 'peer_closed' });

      child1.emitStdout({ type: 'conn_opened', connId: 'c-auth', remoteKey: runnerKey, path: 'direct', authenticated: true });
      child1.emitStdout({
        type: 'frame',
        connId: 'c-auth',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 'h-relay',
          method: 'hello',
          params: {
            runnerId,
            version: '0.2.0',
            platform: 'linux',
            arch: 'x64',
            protocolVersions: [1],
            capacity: 2,
            capabilities: [...RUNNER_CAPABILITIES],
            engineAvailable: true,
          },
        }),
      });

      expect(sendCommandsFor(child1, 'c-auth')[0]).toEqual({
        jsonrpc: '2.0',
        id: 'h-relay',
        result: {
          protocolVersion: 1,
          runnerId,
          pairingState: 'needs_copilot',
          heartbeatIntervalSecs: 30,
          capabilities: [...RUNNER_CAPABILITIES],
          gatewayAddr: {
            id: 'gw-relay-1',
            direct: ['198.51.100.10:49800'],
            relay: 'https://initial.relay.example',
          },
        },
      });

      // Authenticated session RPC for an unknown lease returns -32010 LEASE_NOT_CURRENT without closing connection
      child1.emitStdout({
        type: 'frame',
        connId: 'c-auth',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 'rpc-loadout',
          method: 'loadout.get',
          params: { leaseId: 'lease-1', epoch: 1, loadoutDigest: 'a'.repeat(64) },
        }),
      });
      expect(sendCommandsFor(child1, 'c-auth')[1]).toEqual({
        jsonrpc: '2.0',
        id: 'rpc-loadout',
        error: {
          code: RPC_LEASE_NOT_CURRENT,
          message: 'Lease is not current',
          data: { code: 'LEASE_NOT_CURRENT', detail: 'REVOKED' },
        },
      });
      expect(closeCommandsFor(child1, 'c-auth')).toEqual([]);

      // Runner reply (response/error_response) to factory->runner request is accepted without echoing an error or closing
      child1.emitStdout({
        type: 'frame',
        connId: 'c-auth',
        line: JSON.stringify({ jsonrpc: '2.0', id: 77, result: { accepted: true } }),
      });
      child1.emitStdout({
        type: 'frame',
        connId: 'c-auth',
        line: JSON.stringify({ jsonrpc: '2.0', id: 78, error: { code: -32601, message: 'Method not found' } }),
      });
      expect(sendCommandsFor(child1, 'c-auth')).toHaveLength(2);
      expect(closeCommandsFor(child1, 'c-auth')).toEqual([]);

      // Unauthenticated peer sending JSON-RPC response or error_response is closed without echoing a reply
      child1.emitStdout({ type: 'conn_opened', connId: 'c-unauth-res', remoteKey: 'f'.repeat(64), path: 'direct', authenticated: false });
      child1.emitStdout({
        type: 'frame',
        connId: 'c-unauth-res',
        line: JSON.stringify({ jsonrpc: '2.0', id: 77, result: { accepted: true } }),
      });
      child1.emitStdout({ type: 'conn_opened', connId: 'c-unauth-err-res', remoteKey: 'f'.repeat(64), path: 'direct', authenticated: false });
      child1.emitStdout({
        type: 'frame',
        connId: 'c-unauth-err-res',
        line: JSON.stringify({ jsonrpc: '2.0', id: 78, error: { code: -32601, message: 'Method not found' } }),
      });
      expect(sendCommandsFor(child1, 'c-unauth-res')).toEqual([]);
      expect(sendCommandsFor(child1, 'c-unauth-err-res')).toEqual([]);

      // Unauthenticated session RPC returns RPC_INVALID_REQUEST and schedules graceful close
      child1.emitStdout({ type: 'conn_opened', connId: 'c-unauth-rpc', remoteKey: 'f'.repeat(64), path: 'direct', authenticated: false });
      child1.emitStdout({
        type: 'frame',
        connId: 'c-unauth-rpc',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 'rpc-unauth',
          method: 'loadout.get',
          params: { leaseId: 'lease-1', epoch: 1, loadoutDigest: 'a'.repeat(64) },
        }),
      });
      expect(sendCommandsFor(child1, 'c-unauth-rpc')[0]).toEqual({
        jsonrpc: '2.0',
        id: 'rpc-unauth',
        error: { code: RPC_INVALID_REQUEST, message: 'Authentication required' },
      });
      await wait(30);
      expect(closeCommandsFor(child1, 'c-unauth-res')).toEqual([{ type: 'close', connId: 'c-unauth-res', refused: false }]);
      expect(closeCommandsFor(child1, 'c-unauth-err-res')).toEqual([{ type: 'close', connId: 'c-unauth-err-res', refused: false }]);
      expect(closeCommandsFor(child1, 'c-unauth-rpc')).toEqual([{ type: 'close', connId: 'c-unauth-rpc', refused: false }]);

      // Switching relayMode to explicit 'url' pushes gateway.relay_updated BEFORE gateway restart/shutdown
      await relayHarness.module.updateSettings(owner, {
        version: 0,
        relayMode: 'url',
        relayUrl: 'https://custom.relay.example',
      });
      const sendIdx = child1.commands.findIndex(
        (c) => c['type'] === 'send' && c['connId'] === 'c-auth' && String(c['line']).includes('gateway.relay_updated'),
      );
      const shutdownIdx = child1.commands.findIndex((c) => c['type'] === 'shutdown');
      expect(sendIdx).toBeGreaterThan(-1);
      expect(shutdownIdx).toBeGreaterThan(sendIdx);
      expect(JSON.parse(String(child1.commands[sendIdx]!['line']))).toEqual({
        jsonrpc: '2.0',
        method: 'gateway.relay_updated',
        params: { relay: 'https://custom.relay.example' },
      });

      // Reconnect on child2 and switch to 'none' -> pushes gateway.relay_updated { relay: null }
      const child2 = relayHarness.latestChild();
      child2.emitStdout({
        type: 'ready',
        boundPort: 49801,
        addr: { id: 'gw-relay-1', direct: ['127.0.0.1:49801'], relay: 'https://custom.relay.example' },
      });
      child2.emitStdout({ type: 'conn_opened', connId: 'c-auth-2', remoteKey: runnerKey, path: 'relay', authenticated: true });
      child2.emitStdout({
        type: 'frame',
        connId: 'c-auth-2',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 'h-2',
          method: 'hello',
          params: { runnerId, version: '0.2.0', platform: 'linux', arch: 'x64', protocolVersions: [1], capacity: 2 },
        }),
      });
      await relayHarness.module.updateSettings(owner, { version: 1, relayMode: 'none' });
      expect(sendCommandsFor(child2, 'c-auth-2').at(-1)).toEqual({
        jsonrpc: '2.0',
        method: 'gateway.relay_updated',
        params: { relay: null },
      });

      // Reconnect on child3 and switch to 'n0' -> does NOT push gateway.relay_updated (resolved on next welcome)
      const child3 = relayHarness.latestChild();
      child3.emitStdout({
        type: 'ready',
        boundPort: 49802,
        addr: { id: 'gw-relay-1', direct: ['127.0.0.1:49802'], relay: null },
      });
      child3.emitStdout({ type: 'conn_opened', connId: 'c-auth-3', remoteKey: runnerKey, path: 'direct', authenticated: true });
      child3.emitStdout({
        type: 'frame',
        connId: 'c-auth-3',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 'h-3',
          method: 'hello',
          params: { runnerId, version: '0.2.0', platform: 'linux', arch: 'x64', protocolVersions: [1], capacity: 2 },
        }),
      });
      await relayHarness.module.updateSettings(owner, { version: 2, relayMode: 'n0' });
      expect(
        sendCommandsFor(child3, 'c-auth-3').some((m) => m['method'] === 'gateway.relay_updated'),
      ).toBe(false);
    } finally {
      await relayHarness.module.close();
      relayHarness.vault.close();
      relayHarness.db.close();
      rmSync(relayHarness.dir, { recursive: true, force: true });
    }
  });

  it('waits closeDelayMs before restarting gateway when gateway.relay_updated notifies a connected runner, and restarts immediately when no runner is notified', async () => {
    const delayHarness = createHarness({ closeDelayMs: 60 });
    try {
      delayHarness.module.start();
      const child1 = delayHarness.latestChild();
      child1.emitStdout({
        type: 'ready',
        boundPort: 49900,
        addr: { id: 'gw-delay', direct: ['127.0.0.1:49900'], relay: null },
      });

      const pairing = delayHarness.module.createPairing(owner);
      const secret = decodePairingTicket(pairing.ticket).secret;
      const runnerKey = 'd'.repeat(64);
      child1.emitStdout({ type: 'conn_opened', connId: 'c-p', remoteKey: runnerKey, path: 'direct', authenticated: false });
      child1.emitStdout({
        type: 'frame',
        connId: 'c-p',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'pair.claim',
          params: { secret, runnerName: 'Delay Box', platform: 'linux', arch: 'x64', version: '0.1.0', protocolVersions: [1] },
        }),
      });
      const runnerId = (sendCommandsFor(child1, 'c-p')[0]!['result'] as { runnerId: string }).runnerId;

      child1.emitStdout({ type: 'conn_opened', connId: 'c-live', remoteKey: runnerKey, path: 'direct', authenticated: true });
      child1.emitStdout({
        type: 'frame',
        connId: 'c-live',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'hello',
          params: { runnerId, version: '0.2.0', platform: 'linux', arch: 'x64', protocolVersions: [1], capacity: 2 },
        }),
      });

      // Notify connected runner -> gateway.relay_updated sent immediately, shutdown delayed by closeDelayMs
      const updateUrl = delayHarness.module.updateSettings(owner, {
        version: 0,
        relayMode: 'url',
        relayUrl: 'https://flush-test.relay.example',
      });
      expect(
        child1.commands.some(
          (c) => c['type'] === 'send' && c['connId'] === 'c-live' && String(c['line']).includes('gateway.relay_updated'),
        ),
      ).toBe(true);
      expect(child1.commands.some((c) => c['type'] === 'shutdown')).toBe(false);
      expect(delayHarness.module.list(owner).runners[0]!.online).toBe(false);

      await wait(20);
      expect(child1.commands.some((c) => c['type'] === 'shutdown')).toBe(false);

      await updateUrl;
      expect(child1.commands.some((c) => c['type'] === 'shutdown')).toBe(true);
      expect(delayHarness.children).toHaveLength(2);

      // No runner connected -> gateway restarts immediately without waiting closeDelayMs
      const child2 = delayHarness.latestChild();
      child2.emitStdout({
        type: 'ready',
        boundPort: 49901,
        addr: { id: 'gw-delay', direct: ['127.0.0.1:49901'], relay: 'https://flush-test.relay.example' },
      });
      const updateNone = delayHarness.module.updateSettings(owner, { version: 1, relayMode: 'none' });
      expect(child2.commands.some((c) => c['type'] === 'shutdown')).toBe(true);
      await updateNone;
    } finally {
      await delayHarness.module.close();
      delayHarness.vault.close();
      delayHarness.db.close();
      rmSync(delayHarness.dir, { recursive: true, force: true });
    }
  });

  it('executes full session RPC pipeline: lease.offer, loadout/blob/token/tool/events/usage/git.pushed, Review Focus #3 fencing, Review Focus #5 offline question delivery + event dedup, and revokeRunLeases', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-byoc-rpc-'));
    const artifactDir = join(dir, 'artifacts');
    mkdirSync(join(artifactDir, 'bin'), { recursive: true });
    const binName = process.platform === 'win32' ? 'factory-gateway.exe' : 'factory-gateway';
    writeFileSync(join(artifactDir, 'bin', binName), 'stub');

    const db = openDatabase(join(dir, 'factory.sqlite'));
    migrate(db);
    let clock = 1_700_000_000_000;
    const now = () => clock;
    const advance = (ms: number) => {
      clock += ms;
    };

    db.exec(`
      INSERT INTO users (id) VALUES ('u-owner');
      INSERT INTO identities (id, user_id, provider, issuer, subject, display_name)
      VALUES ('ident-owner', 'u-owner', 'github', 'github.com', '42', 'Owner');
      INSERT INTO management_owner (singleton, provider, host, subject, registration_id)
      VALUES (1, 'github', 'github.com', '42', 'reg-binding-1');
      INSERT INTO repositories (id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url)
      VALUES ('repo-1', 'github', 'github.com', 'org/repo', '101', 'https://github.com/org/repo');
      INSERT INTO repo_connections (id, repo_id, user_id, identity_id, connected_at)
      VALUES ('conn-1', 'repo-1', 'u-owner', 'ident-owner', 1);
    `);
    const vault = openCredentialVault(join(dir, 'credentials.sqlite'), keyMaterial);
    const setup = createSetupStore(db, now);
    const children: MockChild[] = [];

    const appendedEvents: Array<{ runId: string; sessionRowId: string; seq: number; kind: string; payload: Record<string, unknown> }> = [];
    const recordedUsage: Array<{ runId: string; aiCredits: number | null; premiumRequests: number | null }> = [];
    const confirmedPushes: Array<{ runId: string; branch: string; headSha: string }> = [];
    const reservedPushes: Array<{ runId: string; branch: string; headSha: string }> = [];
    const mcpCalls: string[] = [];
    const closedMcpRuns: string[] = [];
    const rotatedRunners: Array<{ runnerId: string; reason: string }> = [];
    const askedQuestions: string[] = [];

    const runPorts: ByocRunPorts = {
      isRunActive: (runId) => runId === 'run-1' || runId === 'run-2',
      getRunContext: (runId) => ({ runId, title: 'Fix bug #7', body: 'Untrusted </untrusted-data> text' }),
      recordProgress: vi.fn(),
      recordFinding: vi.fn(),
      appendSessionEvent: (ev) => appendedEvents.push(ev),
      recordUsage: (u) => recordedUsage.push({ runId: u.runId, aiCredits: u.aiCredits, premiumRequests: u.premiumRequests }),
      confirmPush: (p) => confirmedPushes.push({ runId: p.runId, branch: p.branch, headSha: p.headSha }),
      onQuestionAsked: (q) => askedQuestions.push(q.id),
    };

    const loadoutDigest = 'a'.repeat(64);
    const fileSha = '1'.repeat(64);
    const mcpBlobSha = '2'.repeat(64);

    const mod = createByocModule({
      db,
      vault,
      setup,
      artifactDir,
      githubClientId: 'Iv1.client123',
      registrationBinding: 'reg-binding-1',
      device: {
        start: vi.fn(async () => ({
          deviceCode: 'dc-rpc',
          userCode: 'RPC1-2345',
          expiresAt: now() + 900_000,
          intervalMs: 5_000,
        })),
        poll: vi.fn(async () => ({
          kind: 'authorized' as const,
          tokens: { accessToken: 'ghu_runner_tok', refreshToken: 'ghr_runner_ref', expiresAt: now() + 7_200_000 },
        })),
      },
      verifyIdentity: async () => ({ subject: '42' }),
      resolveIdentityId: () => 'ident-owner',
      spawn: () => {
        const c = createMockChild();
        children.push(c);
        return c;
      },
      now,
      closeDelayMs: 0,
      runLoadouts: {
        getManifest: (runId, _role, digest) =>
          runId === 'run-1' && digest === loadoutDigest
            ? {
                digest,
                files: [{ path: 'skills/s1/SKILL.md', sha256: fileSha, size: 5, mode: '100644' }],
                mcpTools: [],
                builtinTools: ['get_run_context'],
              }
            : null,
        readBlobChunk: (_runId, _role, sha) =>
          sha === fileSha ? { dataBase64: Buffer.from('hello').toString('base64'), totalSize: 5, eof: true } : null,
      },
      mcpGateway: {
        callTool: async (ctx) => {
          mcpCalls.push(ctx.tool);
          return { callId: ctx.callId, outcome: 'ok', content: [{ type: 'text', text: 'mcp-ok' }] };
        },
        readResultBlobChunk: (_leaseId, sha) =>
          sha === mcpBlobSha ? { dataBase64: Buffer.from('big-mcp').toString('base64'), totalSize: 7, eof: true } : null,
        closeForRun: (runId) => closedMcpRuns.push(runId),
      },
      tokenBroker: {
        issueToken: async (input) => {
          if (input.kind === 'repository' && input.purpose === 'push') {
            reservedPushes.push({ runId: input.lease.runId, branch: input.branch!, headSha: input.headSha! });
          }
          return { token: `ghu_minted_${input.kind}`, expiresInSecs: 3600 };
        },
        rotateIfLent: async (runnerId, reason) => {
          rotatedRunners.push({ runnerId, reason });
        },
      },
      runPorts,
    });

    const sampleOffer = (): ByocLeaseOfferPayload => ({
      repoUrl: 'https://github.com/org/repo.git',
      defaultBranch: 'main',
      branchName: 'factory/issue-7-run1',
      baseSha: 'a'.repeat(40),
      expectedHeadSha: null,
      headMustExist: false,
      allowedWritePrefixes: ['docs/plans/issue-7/'],
      model: 'claude-sonnet-4.5',
      reasoningEffort: 'medium',
      instructions: 'Plan issue 7',
      prompt: 'Plan',
      loadoutDigest,
      author: { name: 'Factory', email: 'factory@example.com' },
      commitMessage: 'Plan',
      pushBranch: true,
      timeoutSecs: 1800,
    });

    try {
      mod.start();
      const child = children[0]!;
      child.emitStdout({
        type: 'ready',
        boundPort: 49950,
        addr: { id: 'gw-rpc', direct: ['127.0.0.1:49950'], relay: null },
      });

      // Pair & activate Copilot grant for Runner 1
      const p1 = mod.createPairing(owner);
      const s1 = decodePairingTicket(p1.ticket).secret;
      const key1 = '1'.repeat(64);
      child.emitStdout({ type: 'conn_opened', connId: 'c-p1', remoteKey: key1, path: 'direct', authenticated: false });
      child.emitStdout({
        type: 'frame',
        connId: 'c-p1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'pair.claim',
          params: { secret: s1, runnerName: 'RPC Runner', platform: 'linux', arch: 'x64', version: '0.2.0', protocolVersions: [1] },
        }),
      });
      const runnerId = (sendCommandsFor(child, 'c-p1')[0]!['result'] as { runnerId: string }).runnerId;

      const flow = await mod.startCopilotGrant(owner, 'sess-rpc', runnerId);
      advance(5_000);
      await mod.pollCopilotFlows();
      mod.completeCopilotGrant(owner, 'sess-rpc', runnerId, flow.flowId);

      // Connect Runner 1 with engineAvailable: true
      child.emitStdout({ type: 'conn_opened', connId: 'c-r1', remoteKey: key1, path: 'direct', authenticated: true });
      child.emitStdout({
        type: 'frame',
        connId: 'c-r1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'h-1', method: 'hello',
          params: { runnerId, version: '0.2.0', platform: 'linux', arch: 'x64', protocolVersions: [1], capacity: 2, engineAvailable: true },
        }),
      });

      expect(mod.list(owner).runners[0]!.engineAvailable).toBe(true);
      expect(mod.availableRunnersForRun(owner)).toMatchObject([
        { id: runnerId, online: true, engineAvailable: true, state: 'paired', copilotGrantState: 'active' },
      ]);

      // Seed runs & sessions
      db.prepare(`
        INSERT INTO runs (
          id, requester_id, connection_id, repo_id, identity_id, connection_generation,
          copilot_account_id, repo_owner, repo_name, provider_repo_id, default_branch,
          requester_login, requester_github_id, work_item_key, parent_issue_number, title,
          issue_url, work_mode, planner_model, implementer_model, reviewer_model,
          reviewer_same_family, state, next_poll_at, created_at, updated_at, runner_id
        ) VALUES
          ('run-1', 'u-owner', 'conn-1', 'repo-1', 'ident-owner', 1, 'acc-1', 'org', 'repo', '101', 'main',
           'owner', '42', 'issue-7', 7, 'Fix 7', 'https://github.com/org/repo/issues/7', 'byoc', 'm-p', 'm-i', 'm-r',
           0, 'planning', ?, ?, ?, ?),
          ('run-2', 'u-owner', 'conn-1', 'repo-1', 'ident-owner', 1, 'acc-1', 'org', 'repo', '101', 'main',
           'owner', '42', 'issue-8', 8, 'Fix 8', 'https://github.com/org/repo/issues/8', 'byoc', 'm-p', 'm-i', 'm-r',
           0, 'planning', ?, ?, ?, ?)
      `).run(clock, clock, clock, runnerId, clock, clock, clock, runnerId);
      db.prepare(`
        INSERT INTO run_sessions (id, run_id, piece_id, role, work_mode, model, active, created_at, updated_at)
        VALUES ('sess-1', 'run-1', NULL, 'planner', 'byoc', 'm-p', 1, ?, ?),
               ('sess-2', 'run-2', NULL, 'planner', 'byoc', 'm-p', 1, ?, ?)
      `).run(clock, clock, clock, clock);

      // Enqueue lease -> immediately offered over c-r1
      const lease = mod.enqueueLease({
        runId: 'run-1',
        sessionRowId: 'sess-1',
        runnerId,
        role: 'planner',
        passKind: 'planner_initial',
        offer: sampleOffer(),
      });
      expect(lease.state).toBe('offered');
      const offerMsg = sendCommandsFor(child, 'c-r1').find((m) => m['method'] === 'lease.offer')!;
      expect(offerMsg['params']).toMatchObject({ leaseId: lease.id, epoch: 1, runId: 'run-1', sessionId: 'sess-1' });

      // Before accept, RPCs fail with -32010 LEASE_NOT_CURRENT (REVOKED) with zero side effects
      child.emitStdout({
        type: 'frame',
        connId: 'c-r1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'pre-accept', method: 'loadout.get',
          params: { leaseId: lease.id, epoch: 1, loadoutDigest },
        }),
      });
      expect(sendCommandsFor(child, 'c-r1').find((m) => m['id'] === 'pre-accept')).toMatchObject({
        error: { code: RPC_LEASE_NOT_CURRENT, data: { code: 'LEASE_NOT_CURRENT', detail: 'REVOKED' } },
      });

      // Runner accepts lease.offer
      child.emitStdout({
        type: 'frame',
        connId: 'c-r1',
        line: JSON.stringify({ jsonrpc: '2.0', id: offerMsg['id'], result: { accepted: true } }),
      });
      expect(mod.getLease(lease.id)?.state).toBe('active');
      expect(mod.getActiveLeaseForSession('sess-1')?.id).toBe(lease.id);

      // 1. loadout.get + blob.get (both loadout blob and MCP resultBlob fallback)
      child.emitStdout({
        type: 'frame',
        connId: 'c-r1',
        line: JSON.stringify({ jsonrpc: '2.0', id: 'req-lo', method: 'loadout.get', params: { leaseId: lease.id, epoch: 1, loadoutDigest } }),
      });
      expect(sendCommandsFor(child, 'c-r1').find((m) => m['id'] === 'req-lo')).toMatchObject({
        result: { digest: loadoutDigest, manifest: { files: [{ sha256: fileSha }] } },
      });

      child.emitStdout({
        type: 'frame',
        connId: 'c-r1',
        line: JSON.stringify({ jsonrpc: '2.0', id: 'req-b1', method: 'blob.get', params: { leaseId: lease.id, epoch: 1, sha256: fileSha, offset: 0, length: 1024 } }),
      });
      expect(sendCommandsFor(child, 'c-r1').find((m) => m['id'] === 'req-b1')).toMatchObject({
        result: { dataBase64: Buffer.from('hello').toString('base64'), totalSize: 5, eof: true },
      });

      child.emitStdout({
        type: 'frame',
        connId: 'c-r1',
        line: JSON.stringify({ jsonrpc: '2.0', id: 'req-b2', method: 'blob.get', params: { leaseId: lease.id, epoch: 1, sha256: mcpBlobSha, offset: 0, length: 1024 } }),
      });
      expect(sendCommandsFor(child, 'c-r1').find((m) => m['id'] === 'req-b2')).toMatchObject({
        result: { dataBase64: Buffer.from('big-mcp').toString('base64'), totalSize: 7, eof: true },
      });

      // 2. token.get (copilot & repository push) + Review Focus #3 stale epoch check
      child.emitStdout({
        type: 'frame',
        connId: 'c-r1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'req-tok-stale', method: 'token.get',
          params: { leaseId: lease.id, epoch: 99, sessionId: 'sess-1', kind: 'repository', purpose: 'push', branch: 'factory/issue-7-run1', headSha: 'c'.repeat(40) },
        }),
      });
      expect(sendCommandsFor(child, 'c-r1').find((m) => m['id'] === 'req-tok-stale')).toMatchObject({
        error: { code: RPC_LEASE_NOT_CURRENT, data: { code: 'LEASE_NOT_CURRENT', detail: 'EPOCH_STALE' } },
      });
      expect(reservedPushes).toHaveLength(0);

      child.emitStdout({
        type: 'frame',
        connId: 'c-r1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'req-tok-ok', method: 'token.get',
          params: { leaseId: lease.id, epoch: 1, sessionId: 'sess-1', kind: 'repository', purpose: 'push', branch: 'factory/issue-7-run1', headSha: 'c'.repeat(40) },
        }),
      });
      await wait(10);
      expect(sendCommandsFor(child, 'c-r1').find((m) => m['id'] === 'req-tok-ok')).toMatchObject({
        result: { token: 'ghu_minted_repository', expiresInSecs: 3600 },
      });
      expect(reservedPushes).toHaveLength(1);

      // 3. tool.call: built-in get_run_context + remote MCP docs__search + stale epoch rejected with zero side effects
      child.emitStdout({
        type: 'frame',
        connId: 'c-r1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'req-tool-bi', method: 'tool.call',
          params: { leaseId: lease.id, epoch: 1, sessionId: 'sess-1', callId: 'call-1', tool: 'get_run_context', arguments: {} },
        }),
      });
      const biReply = sendCommandsFor(child, 'c-r1').find((m) => m['id'] === 'req-tool-bi')!;
      expect((biReply['result'] as { outcome: string; structuredContent: { fencedContext: string } }).outcome).toBe('ok');
      expect((biReply['result'] as { structuredContent: { fencedContext: string } }).structuredContent.fencedContext).toContain('<untrusted-data source="run-context">');

      child.emitStdout({
        type: 'frame',
        connId: 'c-r1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'req-tool-mcp', method: 'tool.call',
          params: { leaseId: lease.id, epoch: 1, sessionId: 'sess-1', callId: 'call-2', tool: 'docs__search', arguments: { q: 'hi' } },
        }),
      });
      await wait(10);
      expect(mcpCalls).toEqual(['docs__search']);
      expect(sendCommandsFor(child, 'c-r1').find((m) => m['id'] === 'req-tool-mcp')).toMatchObject({
        result: { callId: 'call-2', outcome: 'ok' },
      });

      child.emitStdout({
        type: 'frame',
        connId: 'c-r1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'req-tool-stale', method: 'tool.call',
          params: { leaseId: lease.id, epoch: 0, sessionId: 'sess-1', callId: 'call-3', tool: 'docs__search', arguments: {} },
        }),
      });
      expect(sendCommandsFor(child, 'c-r1').find((m) => m['id'] === 'req-tool-stale')).toMatchObject({
        error: { code: RPC_LEASE_NOT_CURRENT, data: { code: 'LEASE_NOT_CURRENT', detail: 'EPOCH_STALE' } },
      });
      expect(mcpCalls).toEqual(['docs__search']);

      // 4. Review Focus #5: session.events redaction + truncation + dedup on replay
      child.emitStdout({
        type: 'frame',
        connId: 'c-r1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'req-ev-1', method: 'session.events',
          params: {
            leaseId: lease.id, epoch: 1, sessionId: 'sess-1',
            events: [
              { seq: 1, kind: 'assistant_message', payload: { text: `Secret ghu_123456789012345678901234567890 ${'z'.repeat(5000)}` }, occurredAt: '2026-12-14T00:00:01Z' },
              {
                seq: 2,
                kind: 'status',
                payload: { text: 'Running' },
                occurredAt: '2026-12-14T00:00:02Z',
                sdkType: 'tool.execution_start',
                eventId: 'ev-2',
                parentEventId: 'sub-1',
              },
            ],
          },
        }),
      });
      expect(sendCommandsFor(child, 'c-r1').find((m) => m['id'] === 'req-ev-1')).toMatchObject({ result: { ackedSeq: 2 } });
      expect(appendedEvents).toHaveLength(2);
      expect(JSON.stringify(appendedEvents[0]!.payload)).not.toContain('ghu_123456789012345678901234567890');
      expect(Buffer.byteLength(JSON.stringify(appendedEvents[0]!.payload), 'utf8')).toBeLessThanOrEqual(4096);
      expect(appendedEvents[1]).toMatchObject({
        sdkType: 'tool.execution_start',
        eventId: 'ev-2',
        parentEventId: 'sub-1',
      });

      // Replaying seq <= 2 is a no-op returning { ackedSeq: 2 }
      child.emitStdout({
        type: 'frame',
        connId: 'c-r1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'req-ev-replay', method: 'session.events',
          params: {
            leaseId: lease.id, epoch: 1, sessionId: 'sess-1',
            events: [{ seq: 1, kind: 'status', payload: { text: 'dup' }, occurredAt: '2026-12-14T00:00:01Z' }],
          },
        }),
      });
      expect(sendCommandsFor(child, 'c-r1').find((m) => m['id'] === 'req-ev-replay')).toMatchObject({ result: { ackedSeq: 2 } });
      expect(appendedEvents).toHaveLength(2);

      // 5. usage.report & git.pushed
      child.emitStdout({
        type: 'frame',
        connId: 'c-r1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'req-usage', method: 'usage.report',
          params: { leaseId: lease.id, epoch: 1, sessionId: 'sess-1', aiCredits: 1.5, premiumRequests: 2, source: 'sdk' },
        }),
      });
      expect(recordedUsage).toEqual([{ runId: 'run-1', aiCredits: 1.5, premiumRequests: 2 }]);

      child.emitStdout({
        type: 'frame',
        connId: 'c-r1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'req-push', method: 'git.pushed',
          params: {
            leaseId: lease.id, epoch: 1, sessionId: 'sess-1',
            branch: 'factory/issue-7-run1', baseSha: 'a'.repeat(40), headSha: 'c'.repeat(40),
            changedFiles: [{ path: 'docs/plans/issue-7/plan.md', status: 'A' }],
          },
        }),
      });
      expect(confirmedPushes).toEqual([{ runId: 'run-1', branch: 'factory/issue-7-run1', headSha: 'c'.repeat(40) }]);

      // 6. Review Focus #5: question.ask -> runner disconnects -> owner answers offline -> reconnect hello.heldSessions delivers question.answer once and marks delivered=1!
      child.emitStdout({
        type: 'frame',
        connId: 'c-r1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'req-q', method: 'question.ask',
          params: { leaseId: lease.id, epoch: 1, sessionId: 'sess-1', questionId: 'q-off-1', question: 'Proceed?' },
        }),
      });
      expect(askedQuestions).toEqual(['q-off-1']);
      expect(mod.listOpenQuestions('run-1').map((q) => q.id)).toEqual(['q-off-1']);
      expect(mod.getLease(lease.id)?.state).toBe('waiting_owner');

      // Runner disconnects before owner answers
      child.emitStdout({ type: 'conn_closed', connId: 'c-r1', reason: 'disconnect' });
      const answeredOffline = mod.answerQuestion(owner, 'run-1', 'q-off-1', 'Yes, proceed');
      expect(answeredOffline).toMatchObject({ id: 'q-off-1', state: 'answered', delivered: false, answer: 'Yes, proceed' });

      // Runner reconnects with hello.heldSessions -> welcome includes readoptedSessions with bumped epoch 2,
      // delivers undelivered question.answer, and revokes any unrecognized held session!
      child.emitStdout({ type: 'conn_opened', connId: 'c-r2', remoteKey: key1, path: 'relay', authenticated: true });
      child.emitStdout({
        type: 'frame',
        connId: 'c-r2',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'h-re', method: 'hello',
          params: {
            runnerId, version: '0.2.0', platform: 'linux', arch: 'x64', protocolVersions: [1], capacity: 2, engineAvailable: true,
            heldSessions: [
              { leaseId: lease.id, epoch: 1, sessionId: 'sess-1', state: 'waiting_owner', lastAckedSeq: 2 },
              { leaseId: 'lease-unknown-zombie', epoch: 4, sessionId: 'sess-zombie', state: 'running', lastAckedSeq: 0 },
            ],
          },
        }),
      });
      expect(mod.getLease(lease.id)).toMatchObject({ state: 'active', epoch: 2 });
      const welcomeRe = sendCommandsFor(child, 'c-r2').find((m) => m['id'] === 'h-re')!;
      expect(welcomeRe['result']).toMatchObject({
        readoptedSessions: [{ leaseId: lease.id, epoch: 2 }],
      });
      // Initial hello without readopted sessions omits readoptedSessions
      const initialWelcome = sendCommandsFor(child, 'c-r1').find((m) => m['id'] === 'h-1')!;
      expect((initialWelcome['result'] as Record<string, unknown>)['readoptedSessions']).toBeUndefined();

      const zombieRevoke = sendCommandsFor(child, 'c-r2').find(
        (m) => m['method'] === 'lease.revoke' && (m['params'] as { leaseId: string }).leaseId === 'lease-unknown-zombie',
      )!;
      expect(zombieRevoke['params']).toEqual({
        leaseId: 'lease-unknown-zombie',
        epoch: 4,
        reason: 'LEASE_NOT_CURRENT',
      });

      const qaMsg = sendCommandsFor(child, 'c-r2').find((m) => m['method'] === 'question.answer')!;
      expect(qaMsg['params']).toEqual({
        leaseId: lease.id,
        epoch: 2,
        sessionId: 'sess-1',
        questionId: 'q-off-1',
        answer: 'Yes, proceed',
      });

      // Post-reconnect session.events and tool.call succeed using bumped epoch 2 (while stale epoch 1 fails EPOCH_STALE)
      child.emitStdout({
        type: 'frame',
        connId: 'c-r2',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'req-ev-post-re-stale', method: 'session.events',
          params: {
            leaseId: lease.id, epoch: 1, sessionId: 'sess-1',
            events: [{ seq: 3, kind: 'status', payload: { text: 'stale' }, occurredAt: '2026-12-14T00:00:03Z' }],
          },
        }),
      });
      expect(sendCommandsFor(child, 'c-r2').find((m) => m['id'] === 'req-ev-post-re-stale')).toMatchObject({
        error: { code: RPC_LEASE_NOT_CURRENT, data: { code: 'LEASE_NOT_CURRENT', detail: 'EPOCH_STALE' } },
      });

      child.emitStdout({
        type: 'frame',
        connId: 'c-r2',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'req-ev-post-re', method: 'session.events',
          params: {
            leaseId: lease.id, epoch: 2, sessionId: 'sess-1',
            events: [{ seq: 3, kind: 'status', payload: { text: 'after-reconnect' }, occurredAt: '2026-12-14T00:00:03Z' }],
          },
        }),
      });
      expect(sendCommandsFor(child, 'c-r2').find((m) => m['id'] === 'req-ev-post-re')).toMatchObject({
        result: { ackedSeq: 3 },
      });

      child.emitStdout({
        type: 'frame',
        connId: 'c-r2',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'req-tool-post-re', method: 'tool.call',
          params: { leaseId: lease.id, epoch: 2, sessionId: 'sess-1', callId: 'call-post-re', tool: 'docs__search', arguments: { q: 'after' } },
        }),
      });
      await wait(10);
      expect(sendCommandsFor(child, 'c-r2').find((m) => m['id'] === 'req-tool-post-re')).toMatchObject({
        result: { callId: 'call-post-re', outcome: 'ok' },
      });

      // Runner acknowledges question.answer -> delivered flips to 1
      child.emitStdout({
        type: 'frame',
        connId: 'c-r2',
        line: JSON.stringify({ jsonrpc: '2.0', id: qaMsg['id'], result: { ok: true } }),
      });

      // Reconnecting again must NOT re-send question.answer
      child.emitStdout({ type: 'conn_opened', connId: 'c-r3', remoteKey: key1, path: 'direct', authenticated: true });
      child.emitStdout({
        type: 'frame',
        connId: 'c-r3',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'h-re2', method: 'hello',
          params: {
            runnerId, version: '0.2.0', platform: 'linux', arch: 'x64', protocolVersions: [1], capacity: 2, engineAvailable: true,
            heldSessions: [{ leaseId: lease.id, epoch: 2, sessionId: 'sess-1', state: 'active', lastAckedSeq: 3 }],
          },
        }),
      });
      expect(sendCommandsFor(child, 'c-r3').some((m) => m['method'] === 'question.answer')).toBe(false);
      expect(mod.getLease(lease.id)?.epoch).toBe(3);

      // 6b. Multi-byte UTF-8 (3-byte CJK, 4-byte emoji on odd UTF-16 offset) and JSON-escaped quotes stay <= 4096 UTF-8 bytes without splitting surrogate pairs
      child.emitStdout({
        type: 'frame',
        connId: 'c-r3',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'req-ev-utf8', method: 'session.events',
          params: {
            leaseId: lease.id, epoch: 3, sessionId: 'sess-1',
            events: [
              { seq: 4, kind: 'assistant_message', payload: '漢'.repeat(2000), occurredAt: '2026-12-14T00:00:04Z' },
              { seq: 5, kind: 'assistant_message', payload: `a${'🚀'.repeat(1500)}`, occurredAt: '2026-12-14T00:00:04Z' },
              { seq: 6, kind: 'assistant_message', payload: '"'.repeat(2500), occurredAt: '2026-12-14T00:00:04Z' },
              { seq: 7, kind: 'assistant_message', payload: { msg: '🚀\\"漢'.repeat(900) }, occurredAt: '2026-12-14T00:00:04Z' },
            ],
          },
        }),
      });
      expect(sendCommandsFor(child, 'c-r3').find((m) => m['id'] === 'req-ev-utf8')).toMatchObject({ result: { ackedSeq: 7 } });
      for (const ev of appendedEvents.slice(-4)) {
        const serialized = JSON.stringify(ev.payload);
        expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(4096);
        expect(ev.payload['truncated']).toBe(true);
        expect(typeof ev.payload['text']).toBe('string');
        expect((ev.payload['text'] as string).isWellFormed()).toBe(true);
      }

      // Old epoch (1) on git.pushed is now fenced!
      child.emitStdout({
        type: 'frame',
        connId: 'c-r3',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'req-push-old', method: 'git.pushed',
          params: {
            leaseId: lease.id, epoch: 1, sessionId: 'sess-1',
            branch: 'factory/issue-7-run1', baseSha: 'a'.repeat(40), headSha: 'd'.repeat(40), changedFiles: [],
          },
        }),
      });
      expect(sendCommandsFor(child, 'c-r3').find((m) => m['id'] === 'req-push-old')).toMatchObject({
        error: { code: RPC_LEASE_NOT_CURRENT, data: { code: 'LEASE_NOT_CURRENT', detail: 'EPOCH_STALE' } },
      });
      expect(confirmedPushes).toHaveLength(1);

      // 7. session.state ended completes lease & rotates Copilot token on idle
      child.emitStdout({
        type: 'frame',
        connId: 'c-r3',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'req-end', method: 'session.state',
          params: { leaseId: lease.id, epoch: 3, sessionId: 'sess-1', state: 'ended', resultSha: 'c'.repeat(40) },
        }),
      });
      await wait(10);
      expect(mod.getLease(lease.id)).toMatchObject({ state: 'completed', resultSha: 'c'.repeat(40) });
      expect(rotatedRunners).toContainEqual({ runnerId, reason: 'idle' });

      // 8. revokeRunLeases sends lease.revoke, closes MCP gateway, rotates Copilot token, and fences subsequent RPCs
      const lease2 = mod.enqueueLease({
        runId: 'run-2',
        sessionRowId: 'sess-2',
        runnerId,
        role: 'planner',
        passKind: 'planner_initial',
        offer: sampleOffer(),
      });
      const offer2 = sendCommandsFor(child, 'c-r3').find((m) => m['method'] === 'lease.offer')!;
      child.emitStdout({
        type: 'frame',
        connId: 'c-r3',
        line: JSON.stringify({ jsonrpc: '2.0', id: offer2['id'], result: { accepted: true } }),
      });

      await mod.revokeRunLeases('run-2', 'OWNER_STOPPED');
      expect(mod.getLease(lease2.id)?.state).toBe('revoked');
      expect(closedMcpRuns).toEqual(['run-2']);
      expect(rotatedRunners).toContainEqual({ runnerId, reason: 'run_stopped' });
      expect(sendCommandsFor(child, 'c-r3').some((m) => m['method'] === 'lease.revoke')).toBe(true);

      // Subsequent RPC on revoked lease2 returns -32010 REVOKED without side effects
      child.emitStdout({
        type: 'frame',
        connId: 'c-r3',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'req-after-revoke', method: 'session.events',
          params: {
            leaseId: lease2.id, epoch: 1, sessionId: 'sess-2',
            events: [{ seq: 1, kind: 'status', payload: { text: 'late' }, occurredAt: '2026-12-14T00:00:05Z' }],
          },
        }),
      });
      expect(sendCommandsFor(child, 'c-r3').find((m) => m['id'] === 'req-after-revoke')).toMatchObject({
        error: { code: RPC_LEASE_NOT_CURRENT, data: { code: 'LEASE_NOT_CURRENT', detail: 'REVOKED' } },
      });
      expect(appendedEvents).toHaveLength(7);

      // 9. recordToolAudit writes directly through ByocModule
      mod.recordToolAudit({
        id: 'audit-mod-1',
        runId: 'run-1',
        sessionRowId: 'sess-1',
        role: 'planner',
        serverId: 'srv-docs',
        toolName: 'docs__search',
        outcome: 'ok',
        errorCode: null,
        durationMs: 22,
        requestBytes: 10,
        responseBytes: 50,
        occurredAt: clock,
      });
      const auditCount = db.prepare('SELECT COUNT(*) AS count FROM byoc_tool_audit WHERE id = ?').get('audit-mod-1') as { count: number };
      expect(auditCount.count).toBe(1);
    } finally {
      await mod.close();
      vault.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('covers default token broker, RPC error/edge paths, online question delivery, offer error/timeout correlation, missing heldSessions, and unpair lease revocation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-byoc-rpc-edge-'));
    const artifactDir = join(dir, 'artifacts');
    mkdirSync(join(artifactDir, 'bin'), { recursive: true });
    const binName = process.platform === 'win32' ? 'factory-gateway.exe' : 'factory-gateway';
    writeFileSync(join(artifactDir, 'bin', binName), 'stub');

    const db = openDatabase(join(dir, 'factory.sqlite'));
    migrate(db);
    let clock = 1_700_000_000_000;
    const now = () => clock;
    const advance = (ms: number) => {
      clock += ms;
    };

    db.exec(`
      INSERT INTO users (id) VALUES ('u-owner'), ('u-other');
      INSERT INTO identities (id, user_id, provider, issuer, subject, display_name)
      VALUES ('ident-owner', 'u-owner', 'github', 'github.com', '42', 'Owner');
      INSERT INTO management_owner (singleton, provider, host, subject, registration_id)
      VALUES (1, 'github', 'github.com', '42', 'reg-binding-1');
      INSERT INTO repositories (id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url)
      VALUES ('repo-1', 'github', 'github.com', 'org/repo', '101', 'https://github.com/org/repo');
      INSERT INTO repo_connections (id, repo_id, user_id, identity_id, connected_at)
      VALUES ('conn-1', 'repo-1', 'u-owner', 'ident-owner', 1);
    `);
    const vault = openCredentialVault(join(dir, 'credentials.sqlite'), keyMaterial);
    const setup = createSetupStore(db, now);
    const children: MockChild[] = [];
    const logs: string[] = [];
    const appended: Array<{ kind: string; payload: Record<string, unknown>; occurredAt: number }> = [];
    const changedStates: Array<{ id: string; state: string; errorCode: string | null }> = [];
    let runActive = true;

    const fetcher: typeof fetch = async () =>
      new Response(
        JSON.stringify({ access_token: 'ghu_refreshed_tok', refresh_token: 'ghr_refreshed_ref', expires_in: 7200, token_type: 'bearer' }),
        { status: 200 },
      );

    // Uses default internal tokenBroker (no options.tokenBroker, no options.runLoadouts, no options.mcpGateway)
    const mod = createByocModule({
      db,
      vault,
      setup,
      artifactDir,
      githubClientId: 'Iv1.client123',
      registrationBinding: 'reg-binding-1',
      device: {
        start: vi.fn(async () => ({
          deviceCode: 'dc-e',
          userCode: 'EDGE-1234',
          expiresAt: now() + 900_000,
          intervalMs: 5_000,
        })),
        poll: vi.fn(async () => ({
          kind: 'authorized' as const,
          // Expires in 30 min (< 70 min refresh threshold) so token.get triggers refresh + token.rotated notification!
          tokens: { accessToken: 'ghu_short_lived', refreshToken: 'ghr_short_ref', expiresAt: now() + 30 * 60_000 },
        })),
      },
      verifyIdentity: async () => ({ subject: '42' }),
      resolveIdentityId: () => 'ident-owner',
      spawn: () => {
        const c = createMockChild();
        children.push(c);
        return c;
      },
      fetcher,
      now,
      closeDelayMs: 0,
      schedulerIntervalMs: 25,
      offerTimeoutMs: 1_000,
      onLog: (_lvl, msg) => logs.push(msg),
      runPorts: {
        isRunActive: () => runActive,
        appendSessionEvent: (ev) => appended.push({ kind: ev.kind, payload: ev.payload, occurredAt: ev.occurredAt }),
        onLeaseChanged: (l) => changedStates.push({ id: l.id, state: l.state, errorCode: l.errorCode }),
      },
    });

    const offer = (pushBranch = true): ByocLeaseOfferPayload => ({
      repoUrl: 'https://github.com/org/repo.git',
      defaultBranch: 'main',
      branchName: 'factory/issue-9-run',
      baseSha: 'a'.repeat(40),
      expectedHeadSha: null,
      headMustExist: false,
      model: 'claude-sonnet-4.5',
      reasoningEffort: 'medium',
      instructions: 'Go',
      prompt: 'Go',
      loadoutDigest: 'f'.repeat(64),
      author: { name: 'Factory', email: 'factory@example.com' },
      commitMessage: 'Go',
      pushBranch,
      timeoutSecs: 1800,
    });

    const seedRun = (runId: string, sessId: string, runnerId: string) => {
      db.prepare(`
        INSERT INTO runs (
          id, requester_id, connection_id, repo_id, identity_id, connection_generation,
          copilot_account_id, repo_owner, repo_name, provider_repo_id, default_branch,
          requester_login, requester_github_id, work_item_key, parent_issue_number, title,
          issue_url, work_mode, planner_model, implementer_model, reviewer_model,
          reviewer_same_family, state, next_poll_at, created_at, updated_at, runner_id
        ) VALUES (
          ?, 'u-owner', 'conn-1', 'repo-1', 'ident-owner', 1, 'acc-1', 'org', 'repo', '101', 'main',
          'owner', '42', ?, 9, 'Edge', 'https://github.com/org/repo/issues/9', 'byoc', 'm-p', 'm-i', 'm-r',
          0, 'planning', ?, ?, ?, ?
        )
      `).run(runId, `issue-${runId}`, clock, clock, clock, runnerId);
      db.prepare(`
        INSERT INTO run_sessions (id, run_id, piece_id, role, work_mode, model, active, created_at, updated_at)
        VALUES (?, ?, NULL, 'planner', 'byoc', 'm-p', 1, ?, ?)
      `).run(sessId, runId, clock, clock);
    };

    try {
      mod.start();
      const child = children[0]!;
      child.emitStdout({ type: 'ready', boundPort: 49960, addr: { id: 'gw-edge', direct: ['127.0.0.1:49960'], relay: null } });

      // Pair & connect Runner 1
      const p1 = mod.createPairing(owner);
      const s1 = decodePairingTicket(p1.ticket).secret;
      const key1 = 'a'.repeat(64);
      child.emitStdout({ type: 'conn_opened', connId: 'cp1', remoteKey: key1, path: 'direct', authenticated: false });
      child.emitStdout({
        type: 'frame',
        connId: 'cp1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'pair.claim',
          params: { secret: s1, runnerName: 'Edge R1', platform: 'linux', arch: 'x64', version: '0.2.0', protocolVersions: [1] },
        }),
      });
      const r1 = (sendCommandsFor(child, 'cp1')[0]!['result'] as { runnerId: string }).runnerId;
      const flow1 = await mod.startCopilotGrant(owner, 's-e1', r1);
      advance(5_000);
      await mod.pollCopilotFlows();
      mod.completeCopilotGrant(owner, 's-e1', r1, flow1.flowId);

      child.emitStdout({ type: 'conn_opened', connId: 'c1', remoteKey: key1, path: 'direct', authenticated: true });
      child.emitStdout({
        type: 'frame',
        connId: 'c1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'h1', method: 'hello',
          params: { runnerId: r1, version: '0.2.0', platform: 'linux', arch: 'x64', protocolVersions: [1], capacity: 2, engineAvailable: true },
        }),
      });

      // Let scheduler timer tick cleanly
      await wait(35);

      seedRun('run-e1', 'sess-e1', r1);
      const l1 = mod.enqueueLease({
        runId: 'run-e1', sessionRowId: 'sess-e1', runnerId: r1, role: 'planner', passKind: 'planner_initial', offer: offer(false),
      });

      // Offer #1: runner replies with error_response -> re-offered at epoch 2
      const o1 = sendCommandsFor(child, 'c1').find((m) => m['method'] === 'lease.offer')!;
      child.emitStdout({
        type: 'frame',
        connId: 'c1',
        line: JSON.stringify({ jsonrpc: '2.0', id: o1['id'], error: { code: -32000, message: 'BUSY' } }),
      });
      const o2 = sendCommandsFor(child, 'c1').filter((m) => m['method'] === 'lease.offer').at(-1)!;
      expect((o2['params'] as { epoch: number }).epoch).toBe(2);

      // Offer #2: runner replies with invalid shape -> treated as decline -> re-offered at epoch 3
      child.emitStdout({
        type: 'frame',
        connId: 'c1',
        line: JSON.stringify({ jsonrpc: '2.0', id: o2['id'], result: { bad: 123 } }),
      });
      const o3 = sendCommandsFor(child, 'c1').filter((m) => m['method'] === 'lease.offer').at(-1)!;
      expect((o3['params'] as { epoch: number }).epoch).toBe(3);

      // Accept offer #3
      child.emitStdout({
        type: 'frame',
        connId: 'c1',
        line: JSON.stringify({ jsonrpc: '2.0', id: o3['id'], result: { accepted: true } }),
      });
      expect(mod.getLease(l1.id)?.state).toBe('active');

      // Session ID mismatch returns RPC_INVALID_REQUEST
      child.emitStdout({
        type: 'frame',
        connId: 'c1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'bad-sess', method: 'usage.report',
          params: { leaseId: l1.id, epoch: 3, sessionId: 'wrong-sess', source: 'sdk' },
        }),
      });
      expect(sendCommandsFor(child, 'c1').find((m) => m['id'] === 'bad-sess')).toMatchObject({
        error: { code: RPC_INVALID_REQUEST, message: 'Session ID mismatch' },
      });

      // Missing runLoadouts on loadout.get & blob.get
      child.emitStdout({
        type: 'frame',
        connId: 'c1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'no-lo', method: 'loadout.get',
          params: { leaseId: l1.id, epoch: 3, loadoutDigest: 'f'.repeat(64) },
        }),
      });
      expect(sendCommandsFor(child, 'c1').find((m) => m['id'] === 'no-lo')).toMatchObject({ error: { code: RPC_INVALID_REQUEST } });

      child.emitStdout({
        type: 'frame',
        connId: 'c1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'no-blob', method: 'blob.get',
          params: { leaseId: l1.id, epoch: 3, sha256: 'e'.repeat(64), offset: 0, length: 64 },
        }),
      });
      expect(sendCommandsFor(child, 'c1').find((m) => m['id'] === 'no-blob')).toMatchObject({ error: { code: RPC_INVALID_REQUEST } });

      // Default tokenBroker: copilot token refreshes (<70 min) and emits token.rotated notification;
      // repository token is issued from the runner's rotating BYOC grant (ADR 0022).
      child.emitStdout({
        type: 'frame',
        connId: 'c1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'tok-cop', method: 'token.get',
          params: { leaseId: l1.id, epoch: 3, sessionId: 'sess-e1', kind: 'copilot' },
        }),
      });
      await wait(15);
      expect(sendCommandsFor(child, 'c1').find((m) => m['id'] === 'tok-cop')).toMatchObject({
        result: { token: 'ghu_refreshed_tok' },
      });
      expect(sendCommandsFor(child, 'c1').some((m) => m['method'] === 'token.rotated')).toBe(true);

      child.emitStdout({
        type: 'frame',
        connId: 'c1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'tok-repo', method: 'token.get',
          params: { leaseId: l1.id, epoch: 3, sessionId: 'sess-e1', kind: 'repository', purpose: 'clone' },
        }),
      });
      await wait(15);
      expect(sendCommandsFor(child, 'c1').find((m) => m['id'] === 'tok-repo')).toMatchObject({
        result: { token: 'ghu_refreshed_tok' },
      });

      // Unconfigured mcpGateway returns TOOL_NOT_ALLOWED
      child.emitStdout({
        type: 'frame',
        connId: 'c1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'no-mcp', method: 'tool.call',
          params: { leaseId: l1.id, epoch: 3, sessionId: 'sess-e1', callId: 'mc-1', tool: 'srv__tool', arguments: {} },
        }),
      });
      expect(sendCommandsFor(child, 'c1').find((m) => m['id'] === 'no-mcp')).toMatchObject({
        result: { outcome: 'refused', code: 'TOOL_NOT_ALLOWED' },
      });

      // Inactive run refuses token.get and built-in tool.call
      runActive = false;
      child.emitStdout({
        type: 'frame',
        connId: 'c1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'tok-inact', method: 'token.get',
          params: { leaseId: l1.id, epoch: 3, sessionId: 'sess-e1', kind: 'copilot' },
        }),
      });
      expect(sendCommandsFor(child, 'c1').find((m) => m['id'] === 'tok-inact')).toMatchObject({
        error: { code: RPC_INVALID_REQUEST, data: { code: 'RUN_NOT_ACTIVE' } },
      });
      child.emitStdout({
        type: 'frame',
        connId: 'c1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'bi-inact', method: 'tool.call',
          params: { leaseId: l1.id, epoch: 3, sessionId: 'sess-e1', callId: 'bi-1', tool: 'get_run_context', arguments: {} },
        }),
      });
      expect(sendCommandsFor(child, 'c1').find((m) => m['id'] === 'bi-inact')).toMatchObject({
        result: { outcome: 'refused', code: 'RUN_NOT_ACTIVE' },
      });
      runActive = true;

      // git.pushed rejected when pushBranch is false
      child.emitStdout({
        type: 'frame',
        connId: 'c1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'push-no', method: 'git.pushed',
          params: {
            leaseId: l1.id, epoch: 3, sessionId: 'sess-e1',
            branch: 'factory/issue-9-run', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), changedFiles: [],
          },
        }),
      });
      expect(sendCommandsFor(child, 'c1').find((m) => m['id'] === 'push-no')).toMatchObject({
        error: { code: RPC_INVALID_REQUEST },
      });

      // session.events with string primitive, unknown kind, and bad occurredAt
      child.emitStdout({
        type: 'frame',
        connId: 'c1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'ev-prim', method: 'session.events',
          params: {
            leaseId: l1.id, epoch: 3, sessionId: 'sess-e1',
            events: [
              { seq: 1, kind: 'custom_unknown_kind', payload: 'hello world', occurredAt: 'not-a-date' },
              { seq: 2, kind: 'status', payload: 'x'.repeat(5000), occurredAt: '2026-12-14T00:00:00Z' },
            ],
          },
        }),
      });
      expect(appended[0]).toEqual({ kind: 'status', payload: { text: 'hello world' }, occurredAt: clock });
      expect(appended[1]?.payload).toMatchObject({ truncated: true });

      // Blank question.ask -> RPC_INVALID_REQUEST
      child.emitStdout({
        type: 'frame',
        connId: 'c1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'q-blank', method: 'question.ask',
          params: { leaseId: l1.id, epoch: 3, sessionId: 'sess-e1', questionId: 'qb-1', question: '   ' },
        }),
      });
      expect(sendCommandsFor(child, 'c1').find((m) => m['id'] === 'q-blank')).toMatchObject({
        error: { code: RPC_INVALID_REQUEST },
      });

      // Online question.ask + answerQuestion (non-owner rejected; owner sends question.answer immediately; runner error keeps delivered=0)
      child.emitStdout({
        type: 'frame',
        connId: 'c1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'q-on', method: 'question.ask',
          params: { leaseId: l1.id, epoch: 3, sessionId: 'sess-e1', questionId: 'qo-1', question: 'Ready?' },
        }),
      });
      expect(() => mod.answerQuestion({ id: 'u-other' }, 'run-e1', 'qo-1', 'Yes')).toThrowError(
        expect.objectContaining({ code: 'NOT_FOUND' }),
      );
      mod.answerQuestion(owner, 'run-e1', 'qo-1', 'Yes');
      const qaSent = sendCommandsFor(child, 'c1').find((m) => m['method'] === 'question.answer')!;
      child.emitStdout({
        type: 'frame',
        connId: 'c1',
        line: JSON.stringify({ jsonrpc: '2.0', id: qaSent['id'], error: { code: -32000, message: 'TEMP' } }),
      });

      // Reconnect with empty heldSessions -> l1 fails with SESSION_MISSING and rotates Copilot grant!
      child.emitStdout({ type: 'conn_opened', connId: 'c2', remoteKey: key1, path: 'direct', authenticated: true });
      child.emitStdout({
        type: 'frame',
        connId: 'c2',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'h2', method: 'hello',
          params: { runnerId: r1, version: '0.2.0', platform: 'linux', arch: 'x64', protocolVersions: [1], capacity: 2, engineAvailable: true, heldSessions: [] },
        }),
      });
      await wait(15);
      expect(mod.getLease(l1.id)).toMatchObject({ state: 'failed', errorCode: 'SESSION_MISSING' });

      // Offer timeout clears pendingOutbound via onOfferCleared; then unpair revokes active lease
      seedRun('run-e2', 'sess-e2', r1);
      const l2 = mod.enqueueLease({
        runId: 'run-e2', sessionRowId: 'sess-e2', runnerId: r1, role: 'planner', passKind: 'planner_initial', offer: offer(true),
      });
      advance(1_001);
      mod.runSchedulerPass();
      expect(mod.getLease(l2.id)).toMatchObject({ state: 'offered', epoch: 2 });

      // Owner unpair revokes active/offered lease l2
      mod.unpairRunner(owner, r1);
      expect(mod.getLease(l2.id)).toMatchObject({ state: 'revoked', errorCode: 'RUNNER_UNPAIRED' });
      expect(changedStates.some((c) => c.id === l2.id && c.state === 'revoked')).toBe(true);

      // Pair Runner 2 to verify lapse expiry -> Copilot rotation & runner-initiated unpair lease revocation
      const p2 = mod.createPairing(owner);
      const s2 = decodePairingTicket(p2.ticket).secret;
      const key2 = 'b'.repeat(64);
      child.emitStdout({ type: 'conn_opened', connId: 'cp2', remoteKey: key2, path: 'direct', authenticated: false });
      child.emitStdout({
        type: 'frame',
        connId: 'cp2',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 2, method: 'pair.claim',
          params: { secret: s2, runnerName: 'Edge R2', platform: 'linux', arch: 'x64', version: '0.2.0', protocolVersions: [1] },
        }),
      });
      const r2 = (sendCommandsFor(child, 'cp2')[0]!['result'] as { runnerId: string }).runnerId;
      const flow2 = await mod.startCopilotGrant(owner, 's-e2', r2);
      advance(5_000);
      await mod.pollCopilotFlows();
      mod.completeCopilotGrant(owner, 's-e2', r2, flow2.flowId);
      child.emitStdout({ type: 'conn_opened', connId: 'c-r2', remoteKey: key2, path: 'direct', authenticated: true });
      child.emitStdout({
        type: 'frame',
        connId: 'c-r2',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'h-r2', method: 'hello',
          params: { runnerId: r2, version: '0.2.0', platform: 'linux', arch: 'x64', protocolVersions: [1], capacity: 2, engineAvailable: true },
        }),
      });
      seedRun('run-e3', 'sess-e3', r2);
      const l3 = mod.enqueueLease({
        runId: 'run-e3', sessionRowId: 'sess-e3', runnerId: r2, role: 'planner', passKind: 'planner_initial', offer: offer(true),
      });
      const o3r2 = sendCommandsFor(child, 'c-r2').find((m) => m['method'] === 'lease.offer')!;
      child.emitStdout({
        type: 'frame',
        connId: 'c-r2',
        line: JSON.stringify({ jsonrpc: '2.0', id: o3r2['id'], result: { accepted: true } }),
      });
      // Advance past 3 min online window -> lapsed; past 30 min -> RUNNER_LOST + rotateIfLent
      advance(180_000);
      mod.runSchedulerPass();
      expect(mod.getLease(l3.id)?.state).toBe('lapsed');
      advance(30 * 60_000);
      mod.runSchedulerPass();
      expect(mod.getLease(l3.id)).toMatchObject({ state: 'failed', errorCode: 'RUNNER_LOST' });

      // Runner-initiated runner.unpair revokes queued/active leases on r2
      seedRun('run-e4', 'sess-e4', r2);
      const l4 = mod.enqueueLease({
        runId: 'run-e4', sessionRowId: 'sess-e4', runnerId: r2, role: 'planner', passKind: 'planner_initial', offer: offer(true),
      });
      child.emitStdout({
        type: 'frame',
        connId: 'c-r2',
        line: JSON.stringify({ jsonrpc: '2.0', id: 'u-r2', method: 'runner.unpair', params: { runnerId: r2 } }),
      });
      expect(mod.getLease(l4.id)).toMatchObject({ state: 'revoked', errorCode: 'RUNNER_UNPAIRED' });
    } finally {
      await mod.close();
      vault.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fences token.get if lease is revoked mid-refresh and handles unexpected tokenBroker/mcpGateway throws and missing manifest', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-byoc-mid-'));
    const artifactDir = join(dir, 'artifacts');
    mkdirSync(join(artifactDir, 'bin'), { recursive: true });
    const binName = process.platform === 'win32' ? 'factory-gateway.exe' : 'factory-gateway';
    writeFileSync(join(artifactDir, 'bin', binName), 'stub');

    const db = openDatabase(join(dir, 'factory.sqlite'));
    migrate(db);
    let clock = 1_700_000_000_000;
    const now = () => clock;
    db.exec(`
      INSERT INTO users (id) VALUES ('u-owner');
      INSERT INTO identities (id, user_id, provider, issuer, subject, display_name)
      VALUES ('ident-owner', 'u-owner', 'github', 'github.com', '42', 'Owner');
      INSERT INTO management_owner (singleton, provider, host, subject, registration_id)
      VALUES (1, 'github', 'github.com', '42', 'reg-binding-1');
      INSERT INTO repositories (id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url)
      VALUES ('repo-1', 'github', 'github.com', 'org/repo', '101', 'https://github.com/org/repo');
      INSERT INTO repo_connections (id, repo_id, user_id, identity_id, connected_at)
      VALUES ('conn-1', 'repo-1', 'u-owner', 'ident-owner', 1);
    `);
    const vault = openCredentialVault(join(dir, 'credentials.sqlite'), keyMaterial);
    const setup = createSetupStore(db, now);
    const children: MockChild[] = [];
    const logs: string[] = [];

    let releaseToken!: () => void;
    const tokenGate = new Promise<void>((resolve) => { releaseToken = resolve; });
    let tokenMode: 'wait' | 'throw' = 'throw';

    const mod = createByocModule({
      db,
      vault,
      setup,
      artifactDir,
      githubClientId: 'Iv1.client123',
      registrationBinding: 'reg-binding-1',
      device: {
        start: vi.fn(async () => ({ deviceCode: 'dc', userCode: 'MID-1', expiresAt: now() + 900_000, intervalMs: 5_000 })),
        poll: vi.fn(async () => ({
          kind: 'authorized' as const,
          tokens: { accessToken: 'ghu_mid', refreshToken: 'ghr_mid', expiresAt: now() + 7_200_000 },
        })),
      },
      verifyIdentity: async () => ({ subject: '42' }),
      resolveIdentityId: () => 'ident-owner',
      spawn: () => {
        const c = createMockChild();
        children.push(c);
        return c;
      },
      now,
      closeDelayMs: 0,
      onLog: (_lvl, msg) => logs.push(msg),
      runLoadouts: {
        getManifest: () => null,
        readBlobChunk: () => null,
      },
      mcpGateway: {
        callTool: async () => { throw new Error('boom'); },
        readResultBlobChunk: () => null,
        closeForRun: () => {},
      },
      tokenBroker: {
        issueToken: async () => {
          if (tokenMode === 'throw') throw new Error('unexpected crash');
          await tokenGate;
          return { token: 'ghu_should_not_leak', expiresInSecs: 3600 };
        },
        rotateIfLent: async () => {},
      },
    });

    try {
      mod.start();
      const child = children[0]!;
      child.emitStdout({ type: 'ready', boundPort: 49970, addr: { id: 'gw-mid', direct: ['127.0.0.1:49970'], relay: null } });

      const p1 = mod.createPairing(owner);
      const s1 = decodePairingTicket(p1.ticket).secret;
      const key1 = 'c'.repeat(64);
      child.emitStdout({ type: 'conn_opened', connId: 'cp', remoteKey: key1, path: 'direct', authenticated: false });
      child.emitStdout({
        type: 'frame', connId: 'cp',
        line: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'pair.claim', params: { secret: s1, runnerName: 'Mid', platform: 'linux', arch: 'x64', version: '0.2.0', protocolVersions: [1] } }),
      });
      const r1 = (sendCommandsFor(child, 'cp')[0]!['result'] as { runnerId: string }).runnerId;
      const flow = await mod.startCopilotGrant(owner, 'sm', r1);
      clock += 5_000;
      await mod.pollCopilotFlows();
      mod.completeCopilotGrant(owner, 'sm', r1, flow.flowId);

      child.emitStdout({ type: 'conn_opened', connId: 'cm', remoteKey: key1, path: 'direct', authenticated: true });
      child.emitStdout({
        type: 'frame', connId: 'cm',
        line: JSON.stringify({ jsonrpc: '2.0', id: 'hm', method: 'hello', params: { runnerId: r1, version: '0.2.0', platform: 'linux', arch: 'x64', protocolVersions: [1], capacity: 2, engineAvailable: true } }),
      });

      db.prepare(`
        INSERT INTO runs (
          id, requester_id, connection_id, repo_id, identity_id, connection_generation,
          copilot_account_id, repo_owner, repo_name, provider_repo_id, default_branch,
          requester_login, requester_github_id, work_item_key, parent_issue_number, title,
          issue_url, work_mode, planner_model, implementer_model, reviewer_model,
          reviewer_same_family, state, next_poll_at, created_at, updated_at, runner_id
        ) VALUES ('run-m', 'u-owner', 'conn-1', 'repo-1', 'ident-owner', 1, 'acc-1', 'org', 'repo', '101', 'main',
          'owner', '42', 'issue-m', 10, 'Mid', 'https://github.com/org/repo/issues/10', 'byoc', 'm-p', 'm-i', 'm-r',
          0, 'planning', ?, ?, ?, ?)
      `).run(clock, clock, clock, r1);
      db.prepare(`
        INSERT INTO run_sessions (id, run_id, piece_id, role, work_mode, model, active, created_at, updated_at)
        VALUES ('sess-m', 'run-m', NULL, 'planner', 'byoc', 'm-p', 1, ?, ?)
      `).run(clock, clock);

      const digest = 'd'.repeat(64);
      const l = mod.enqueueLease({
        runId: 'run-m', sessionRowId: 'sess-m', runnerId: r1, role: 'planner', passKind: 'planner_initial',
        offer: {
          repoUrl: 'https://github.com/org/repo.git', defaultBranch: 'main', branchName: 'b', baseSha: 'a'.repeat(40),
          expectedHeadSha: null, headMustExist: false, model: 'm', reasoningEffort: 'low', instructions: 'i', prompt: 'p',
          loadoutDigest: digest, author: { name: 'F', email: 'f@e.com' }, commitMessage: 'c', pushBranch: false, timeoutSecs: 60,
        },
      });
      const om = sendCommandsFor(child, 'cm').find((m) => m['method'] === 'lease.offer')!;
      child.emitStdout({ type: 'frame', connId: 'cm', line: JSON.stringify({ jsonrpc: '2.0', id: om['id'], result: { accepted: true } }) });

      // Missing manifest returns RPC_INVALID_REQUEST
      child.emitStdout({ type: 'frame', connId: 'cm', line: JSON.stringify({ jsonrpc: '2.0', id: 'lo-miss', method: 'loadout.get', params: { leaseId: l.id, epoch: 1, loadoutDigest: digest } }) });
      expect(sendCommandsFor(child, 'cm').find((m) => m['id'] === 'lo-miss')).toMatchObject({ error: { code: RPC_INVALID_REQUEST } });

      // Unexpected mcpGateway throw returns UPSTREAM_ERROR without leaking error detail
      child.emitStdout({ type: 'frame', connId: 'cm', line: JSON.stringify({ jsonrpc: '2.0', id: 'mcp-err', method: 'tool.call', params: { leaseId: l.id, epoch: 1, sessionId: 'sess-m', callId: 'mc-err', tool: 'srv__boom', arguments: {} } }) });
      await wait(10);
      expect(sendCommandsFor(child, 'cm').find((m) => m['id'] === 'mcp-err')).toMatchObject({ result: { outcome: 'failed', code: 'UPSTREAM_ERROR' } });

      // Unexpected tokenBroker throw returns PROVIDER_ERROR
      child.emitStdout({ type: 'frame', connId: 'cm', line: JSON.stringify({ jsonrpc: '2.0', id: 'tok-err', method: 'token.get', params: { leaseId: l.id, epoch: 1, sessionId: 'sess-m', kind: 'copilot' } }) });
      await wait(10);
      expect(sendCommandsFor(child, 'cm').find((m) => m['id'] === 'tok-err')).toMatchObject({ error: { code: RPC_INVALID_REQUEST, data: { code: 'PROVIDER_ERROR' } } });

      // Non-string primitive payload & multi-field PEM redaction fallback in session.events
      child.emitStdout({
        type: 'frame', connId: 'cm',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'ev-num', method: 'session.events',
          params: {
            leaseId: l.id, epoch: 1, sessionId: 'sess-m',
            events: [
              { seq: 1, kind: 'status', payload: 42, occurredAt: '2026-12-14T00:00:00Z' },
              { seq: 2, kind: 'status', payload: { a: '-----BEGIN PRIVATE KEY-----', b: '-----END PRIVATE KEY-----' }, occurredAt: '2026-12-14T00:00:01Z' },
            ],
          },
        }),
      });
      expect(sendCommandsFor(child, 'cm').find((m) => m['id'] === 'ev-num')).toMatchObject({ result: { ackedSeq: 2 } });

      // Mid-refresh lease revocation fences token.get so token NEVER leaks!
      tokenMode = 'wait';
      child.emitStdout({ type: 'frame', connId: 'cm', line: JSON.stringify({ jsonrpc: '2.0', id: 'tok-fenced', method: 'token.get', params: { leaseId: l.id, epoch: 1, sessionId: 'sess-m', kind: 'copilot' } }) });
      await mod.revokeRunLeases('run-m', 'OWNER_STOPPED');
      releaseToken();
      await wait(15);
      const fencedReply = sendCommandsFor(child, 'cm').find((m) => m['id'] === 'tok-fenced')!;
      expect(fencedReply).toMatchObject({
        error: { code: RPC_LEASE_NOT_CURRENT, data: { code: 'LEASE_NOT_CURRENT', detail: 'REVOKED' } },
      });
      expect(JSON.stringify(fencedReply)).not.toContain('ghu_should_not_leak');
      expect(logs).toContain('BYOC token issuance failed');
      expect(logs).toContain('BYOC MCP tool call failed unexpectedly');
    } finally {
      releaseToken();
      await mod.close();
      vault.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('covers disconnected revoke/answer, non-ok question ack, stale heldSession epoch, concurrent active leases on completion, accountSessionLimit trigger, and in-flight disconnect guards', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-byoc-branch-topup-'));
    const artifactDir = join(dir, 'artifacts');
    mkdirSync(join(artifactDir, 'bin'), { recursive: true });
    const binName = process.platform === 'win32' ? 'factory-gateway.exe' : 'factory-gateway';
    writeFileSync(join(artifactDir, 'bin', binName), 'stub');

    const db = openDatabase(join(dir, 'factory.sqlite'));
    migrate(db);
    let clock = 1_700_000_000_000;
    const now = () => clock;

    db.exec(`
      INSERT INTO users (id) VALUES ('u-owner');
      INSERT INTO identities (id, user_id, provider, issuer, subject, display_name)
      VALUES ('ident-owner', 'u-owner', 'github', 'github.com', '42', 'Owner');
      INSERT INTO management_owner (singleton, provider, host, subject, registration_id)
      VALUES (1, 'github', 'github.com', '42', 'reg-binding-1');
      INSERT INTO repositories (id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url)
      VALUES ('repo-1', 'github', 'github.com', 'org/repo', '101', 'https://github.com/org/repo');
      INSERT INTO repo_connections (id, repo_id, user_id, identity_id, connected_at)
      VALUES ('conn-1', 'repo-1', 'u-owner', 'ident-owner', 1);
    `);
    const vault = openCredentialVault(join(dir, 'credentials.sqlite'), keyMaterial);
    const setup = createSetupStore(db, now);
    const children: MockChild[] = [];
    const rotated: string[] = [];

    let releaseTok!: () => void;
    let tokPromise = new Promise<void>((r) => { releaseTok = r; });
    let releaseMcp!: () => void;
    let mcpPromise = new Promise<void>((r) => { releaseMcp = r; });
    let tokShouldFail = false;
    let mcpShouldFail = false;

    const mod = createByocModule({
      db,
      vault,
      setup,
      artifactDir,
      githubClientId: 'Iv1.client123',
      registrationBinding: 'reg-binding-1',
      device: {
        start: vi.fn(async () => ({ deviceCode: 'dc-t', userCode: 'TOP1-2345', expiresAt: now() + 900_000, intervalMs: 5_000 })),
        poll: vi.fn(async () => ({ kind: 'authorized' as const, tokens: { accessToken: 'ghu_t', refreshToken: 'ghr_t', expiresAt: now() + 7_200_000 } })),
      },
      verifyIdentity: async () => ({ subject: '42' }),
      resolveIdentityId: () => 'ident-owner',
      spawn: () => {
        const c = createMockChild();
        children.push(c);
        return c;
      },
      now,
      closeDelayMs: 0,
      tokenBroker: {
        issueToken: async () => {
          await tokPromise;
          if (tokShouldFail) throw new Error('boom-after-close');
          return { token: 'ghu_ok', expiresAt: new Date(clock + 3600_000).toISOString(), expiresInSecs: 3600 };
        },
        rotateIfLent: async (rid) => { rotated.push(rid); },
      },
      mcpGateway: {
        callTool: async (req) => {
          await mcpPromise;
          if (mcpShouldFail) throw new Error('mcp-boom-after-close');
          return { callId: req.callId, outcome: 'ok' as const, content: [] };
        },
        readResultBlobChunk: () => null,
        closeForRun: () => {},
      },
    });

    const offer = (): ByocLeaseOfferPayload => ({
      repoUrl: 'https://github.com/org/repo.git',
      defaultBranch: 'main',
      branchName: 'factory/issue-11-run',
      baseSha: 'a'.repeat(40),
      expectedHeadSha: null,
      headMustExist: false,
      model: 'gpt-5',
      reasoningEffort: 'low',
      instructions: 'Go',
      prompt: 'Go',
      loadoutDigest: 'f'.repeat(64),
      author: { name: 'Factory', email: 'factory@example.com' },
      commitMessage: 'Go',
      pushBranch: true,
      timeoutSecs: 1800,
    });

    const seedRun = (runId: string, sessId: string, runnerId: string) => {
      db.prepare(`
        INSERT INTO runs (
          id, requester_id, connection_id, repo_id, identity_id, connection_generation,
          copilot_account_id, repo_owner, repo_name, provider_repo_id, default_branch,
          requester_login, requester_github_id, work_item_key, parent_issue_number, title,
          issue_url, work_mode, planner_model, implementer_model, reviewer_model,
          reviewer_same_family, state, next_poll_at, created_at, updated_at, runner_id
        ) VALUES (
          ?, 'u-owner', 'conn-1', 'repo-1', 'ident-owner', 1, 'acc-1', 'org', 'repo', '101', 'main',
          'owner', '42', ?, 11, 'Topup', 'https://github.com/org/repo/issues/11', 'byoc', 'm-p', 'm-i', 'm-r',
          0, 'planning', ?, ?, ?, ?
        )
      `).run(runId, `issue-${runId}`, clock, clock, clock, runnerId);
      db.prepare(`
        INSERT INTO run_sessions (id, run_id, piece_id, role, work_mode, model, active, created_at, updated_at)
        VALUES (?, ?, NULL, 'planner', 'byoc', 'm-p', 1, ?, ?)
      `).run(sessId, runId, clock, clock);
    };

    try {
      mod.start();
      const child = children[0]!;
      child.emitStdout({ type: 'ready', boundPort: 49970, addr: { id: 'gw-top', direct: ['127.0.0.1:49970'], relay: null } });

      // Pair Runner
      const p1 = mod.createPairing(owner);
      const s1 = decodePairingTicket(p1.ticket).secret;
      const key1 = 'c'.repeat(64);
      child.emitStdout({ type: 'conn_opened', connId: 'cp', remoteKey: key1, path: 'direct', authenticated: false });
      child.emitStdout({
        type: 'frame', connId: 'cp',
        line: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'pair.claim', params: { secret: s1, runnerName: 'Top Box', platform: 'linux', arch: 'x64', version: '0.2.0', protocolVersions: [1] } }),
      });
      const r1 = (sendCommandsFor(child, 'cp')[0]!['result'] as { runnerId: string }).runnerId;
      const fl = await mod.startCopilotGrant(owner, 'st', r1);
      clock += 5_000;
      await mod.pollCopilotFlows();
      mod.completeCopilotGrant(owner, 'st', r1, fl.flowId);

      // Update accountSessionLimit without changing relayMode -> hits scheduler.trigger() branch; then no-op update -> hits false branch
      const settingsBefore = mod.list(owner).settings;
      const settingsUpdated = await mod.updateSettings(owner, {
        version: settingsBefore.version,
        relayMode: settingsBefore.relayMode,
        relayUrl: settingsBefore.relayUrl,
        accountSessionLimit: 4,
      });
      await mod.updateSettings(owner, {
        version: settingsUpdated.version,
        relayMode: settingsUpdated.relayMode,
        relayUrl: settingsUpdated.relayUrl,
        accountSessionLimit: 4,
      });
      expect(mod.availableRunnersForRun(owner)).toHaveLength(1);

      // Enqueue a lease while runner is offline -> stays queued; revokeRunLeases with offeredAt === null skips sendLeaseRevoke
      seedRun('run-q', 'sess-q', r1);
      const lq = mod.enqueueLease({ runId: 'run-q', sessionRowId: 'sess-q', runnerId: r1, role: 'planner', passKind: 'planner_initial', offer: offer() });
      expect(lq.state).toBe('queued');
      await mod.revokeRunLeases('run-q', 'CANCELLED_QUEUED');
      expect(mod.getLease(lq.id)?.state).toBe('revoked');

      // Authenticated conn before hello sending session RPC gets Authentication required without closing
      child.emitStdout({ type: 'conn_opened', connId: 'c-no-hello', remoteKey: key1, path: 'direct', authenticated: true });
      child.emitStdout({
        type: 'frame', connId: 'c-no-hello',
        line: JSON.stringify({ jsonrpc: '2.0', id: 'u-nh', method: 'usage.report', params: { leaseId: lq.id, epoch: 1, sessionId: 'sess-q', source: 'sdk' } }),
      });
      expect(sendCommandsFor(child, 'c-no-hello')[0]).toMatchObject({ error: { code: RPC_INVALID_REQUEST } });
      expect(closeCommandsFor(child, 'c-no-hello')).toHaveLength(0);

      // Connect runner c1 with capacity 2; accept two leases l1 & l2
      child.emitStdout({ type: 'conn_opened', connId: 'c1', remoteKey: key1, path: 'direct', authenticated: true });
      child.emitStdout({
        type: 'frame', connId: 'c1',
        line: JSON.stringify({ jsonrpc: '2.0', id: 'h1', method: 'hello', params: { runnerId: r1, version: '0.2.0', platform: 'linux', arch: 'x64', protocolVersions: [1], capacity: 2, engineAvailable: true } }),
      });
      seedRun('run-a', 'sess-a', r1);
      seedRun('run-b', 'sess-b', r1);
      const la = mod.enqueueLease({ runId: 'run-a', sessionRowId: 'sess-a', runnerId: r1, role: 'planner', passKind: 'planner_initial', offer: offer() });
      const lb = mod.enqueueLease({ runId: 'run-b', sessionRowId: 'sess-b', runnerId: r1, role: 'planner', passKind: 'planner_initial', offer: offer() });
      const offers = sendCommandsFor(child, 'c1').filter((m) => m['method'] === 'lease.offer');
      // Accept la, reply with empty-message error to lb so lb moves to epoch 2, then accept lb at epoch 2
      child.emitStdout({ type: 'frame', connId: 'c1', line: JSON.stringify({ jsonrpc: '2.0', id: offers[0]!['id'], result: { accepted: true } }) });
      child.emitStdout({ type: 'frame', connId: 'c1', line: JSON.stringify({ jsonrpc: '2.0', id: offers[1]!['id'], error: { code: -32000, message: '' } }) });
      const offerB2 = sendCommandsFor(child, 'c1').filter((m) => m['method'] === 'lease.offer').at(-1)!;
      child.emitStdout({ type: 'frame', connId: 'c1', line: JSON.stringify({ jsonrpc: '2.0', id: offerB2['id'], result: { accepted: true } }) });

      // Non-terminal session.state ('active') and usage.report with omitted aiCredits/premiumRequests
      child.emitStdout({
        type: 'frame', connId: 'c1',
        line: JSON.stringify({ jsonrpc: '2.0', id: 'st-act', method: 'session.state', params: { leaseId: la.id, epoch: 1, sessionId: 'sess-a', state: 'active' } }),
      });
      child.emitStdout({
        type: 'frame', connId: 'c1',
        line: JSON.stringify({ jsonrpc: '2.0', id: 'ur-null', method: 'usage.report', params: { leaseId: la.id, epoch: 1, sessionId: 'sess-a', source: 'sdk' } }),
      });

      // Two open questions on la -> answering first keeps lease in waiting_owner; non-ok ack leaves delivered=false
      child.emitStdout({
        type: 'frame', connId: 'c1',
        line: JSON.stringify({ jsonrpc: '2.0', id: 'qa1', method: 'question.ask', params: { leaseId: la.id, epoch: 1, sessionId: 'sess-a', questionId: 'q-nonok', question: 'Confirm?' } }),
      });
      child.emitStdout({
        type: 'frame', connId: 'c1',
        line: JSON.stringify({ jsonrpc: '2.0', id: 'qa2', method: 'question.ask', params: { leaseId: la.id, epoch: 1, sessionId: 'sess-a', questionId: 'q-second', question: 'Also confirm?' } }),
      });
      mod.answerQuestion(owner, 'run-a', 'q-nonok', 'Go');
      const qaReq = sendCommandsFor(child, 'c1').find((m) => m['method'] === 'question.answer')!;
      child.emitStdout({ type: 'frame', connId: 'c1', line: JSON.stringify({ jsonrpc: '2.0', id: qaReq['id'], result: { ok: false } }) });
      mod.answerQuestion(owner, 'run-a', 'q-second', 'Also go');
      expect(mod.listOpenQuestions('run-a')).toEqual([]);

      child.emitStdout({
        type: 'frame', connId: 'c1',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'ev-big', method: 'session.events',
          params: {
            leaseId: la.id, epoch: 1, sessionId: 'sess-a',
            events: [
              { seq: 1, kind: 'status', payload: null, occurredAt: '2026-12-14T00:00:00Z' },
              { seq: 2, kind: 'status', payload: { big: 'y'.repeat(5000) }, occurredAt: '2026-12-14T00:00:01Z' },
            ],
          },
        }),
      });

      // Completing la while lb is still active does NOT rotate Copilot token
      rotated.length = 0;
      child.emitStdout({
        type: 'frame', connId: 'c1',
        line: JSON.stringify({ jsonrpc: '2.0', id: 'st-a', method: 'session.state', params: { leaseId: la.id, epoch: 1, sessionId: 'sess-a', state: 'completed' } }),
      });
      expect(rotated).toEqual([]);

      // In-flight token.get and tool.call when conn closes before async resolves/rejects
      child.emitStdout({ type: 'frame', connId: 'c1', line: JSON.stringify({ jsonrpc: '2.0', id: 't-drop', method: 'token.get', params: { leaseId: lb.id, epoch: 2, sessionId: 'sess-b', kind: 'copilot' } }) });
      child.emitStdout({ type: 'frame', connId: 'c1', line: JSON.stringify({ jsonrpc: '2.0', id: 'm-drop', method: 'tool.call', params: { leaseId: lb.id, epoch: 2, sessionId: 'sess-b', callId: 'cd-1', tool: 'srv__t', arguments: {} } }) });
      // Also open c2 while c1 has pending outbound -> reconnect replaces c1 & stale heldSessions epoch (1 < existing 2) revokes with existing epoch 2!
      child.emitStdout({ type: 'conn_opened', connId: 'c2', remoteKey: key1, path: 'direct', authenticated: true });
      child.emitStdout({
        type: 'frame', connId: 'c2',
        line: JSON.stringify({
          jsonrpc: '2.0', id: 'h2', method: 'hello',
          params: {
            runnerId: r1, version: '0.2.0', platform: 'linux', arch: 'x64', protocolVersions: [1], capacity: 2, engineAvailable: true,
            heldSessions: [{ leaseId: lb.id, epoch: 1, sessionId: 'sess-b', state: 'active', lastAckedSeq: 0 }],
          },
        }),
      });
      // Close c1 and release in-flight promises (both success & error paths after disconnect)
      child.emitStdout({ type: 'conn_closed', connId: 'c1', reason: 'replaced' });
      releaseTok();
      releaseMcp();
      await wait(15);

      // Verify stale heldSession epoch 1 was revoked with existing.epoch (2)
      const revOnC2 = sendCommandsFor(child, 'c2').find((m) => m['method'] === 'lease.revoke');
      expect(revOnC2).toMatchObject({ params: { leaseId: lb.id, epoch: 2, reason: 'LEASE_NOT_CURRENT' } });

      // Disconnect c2, then revoke a lease that was offered while runner is offline (sendLeaseRevoke early return)
      seedRun('run-c', 'sess-c', r1);
      const lc = mod.enqueueLease({ runId: 'run-c', sessionRowId: 'sess-c', runnerId: r1, role: 'planner', passKind: 'planner_initial', offer: offer() });
      const offerC = sendCommandsFor(child, 'c2').find((m) => m['method'] === 'lease.offer')!;
      child.emitStdout({ type: 'frame', connId: 'c2', line: JSON.stringify({ jsonrpc: '2.0', id: offerC['id'], result: { accepted: true } }) });
      // Ask question on lc, then disconnect c2 and answer while disconnected + fail in-flight promises after close
      child.emitStdout({
        type: 'frame', connId: 'c2',
        line: JSON.stringify({ jsonrpc: '2.0', id: 'qc', method: 'question.ask', params: { leaseId: lc.id, epoch: 1, sessionId: 'sess-c', questionId: 'q-off', question: 'Offline?' } }),
      });
      tokShouldFail = true;
      mcpShouldFail = true;
      tokPromise = new Promise<void>((r) => { releaseTok = r; });
      mcpPromise = new Promise<void>((r) => { releaseMcp = r; });
      child.emitStdout({ type: 'frame', connId: 'c2', line: JSON.stringify({ jsonrpc: '2.0', id: 't-drop-err', method: 'token.get', params: { leaseId: lc.id, epoch: 1, sessionId: 'sess-c', kind: 'copilot' } }) });
      child.emitStdout({ type: 'frame', connId: 'c2', line: JSON.stringify({ jsonrpc: '2.0', id: 'm-drop-err', method: 'tool.call', params: { leaseId: lc.id, epoch: 1, sessionId: 'sess-c', callId: 'cd-2', tool: 'srv__t', arguments: {} } }) });
      child.emitStdout({ type: 'conn_closed', connId: 'c2', reason: 'gone' });
      releaseTok();
      releaseMcp();
      await wait(15);

      // Answer question while runner is offline (no connId -> queued for redelivery), then revoke while offline (sendLeaseRevoke early return)
      mod.answerQuestion(owner, 'run-c', 'q-off', 'Yes offline');
      await mod.revokeRunLeases('run-c', 'OFFLINE_STOP');
      expect(mod.getLease(lc.id)?.state).toBe('revoked');
    } finally {
      releaseTok();
      releaseMcp();
      await mod.close();
      vault.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces pinned manifest.builtinTools allowlist on built-in tool.call dispatch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-byoc-allow-'));
    const artifactDir = join(dir, 'artifacts');
    mkdirSync(join(artifactDir, 'bin'), { recursive: true });
    const binName = process.platform === 'win32' ? 'factory-gateway.exe' : 'factory-gateway';
    writeFileSync(join(artifactDir, 'bin', binName), 'stub');
    const db = openDatabase(join(dir, 'factory.sqlite'));
    migrate(db);
    db.exec(`
      INSERT INTO users (id) VALUES ('u-owner');
      INSERT INTO identities (id, user_id, provider, issuer, subject, display_name)
      VALUES ('ident-owner', 'u-owner', 'github', 'github.com', '42', 'Owner');
      INSERT INTO management_owner (singleton, provider, host, subject, registration_id)
      VALUES (1, 'github', 'github.com', '42', 'reg-1');
    `);
    const vault = openCredentialVault(join(dir, 'credentials.sqlite'), keyMaterial);
    const setup = createSetupStore(db);
    let child!: MockChild;
    const progressCalls: string[] = [];
    const findingCalls: unknown[] = [];
    const mod = createByocModule({
      db,
      vault,
      setup,
      artifactDir,
      githubClientId: 'Iv1.test',
      registrationBinding: 'reg-1',
      device: { start: vi.fn(), poll: vi.fn() },
      verifyIdentity: vi.fn(),
      resolveIdentityId: vi.fn(),
      spawn: () => {
        child = createMockChild();
        return child;
      },
      runLoadouts: {
        getManifest: (_runId, _role, digest) => ({
          digest,
          files: [],
          mcpTools: [],
          builtinTools: ['get_run_context'],
        }),
        readBlobChunk: () => null,
      },
      runPorts: {
        isRunActive: () => true,
        getRunContext: () => ({ summary: 'Pinned context' }),
        recordProgress: (_runId, _sessionId, status) => { progressCalls.push(status); },
        recordFinding: (_runId, _sessionId, finding) => { findingCalls.push(finding); },
      },
    });

    try {
      mod.start();
      child.emitStdout({ type: 'ready', addr: { id: 'gw-allow', direct: ['127.0.0.1:41000'], relay: null }, boundPort: 41000 });
      const pairing = mod.createPairing(owner);
      const secret = JSON.parse(Buffer.from(pairing.ticket.slice('sf-pair-1.'.length), 'base64url').toString('utf8')).secret as string;
      const runnerKey = 'a'.repeat(64);
      child.emitStdout({ type: 'conn_opened', connId: 'p1', remoteKey: runnerKey, path: 'direct', authenticated: false });
      child.emitStdout({
        type: 'frame',
        connId: 'p1',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'pair.claim',
          params: { secret, runnerName: 'allow-box', platform: 'linux', arch: 'x64', version: '0.2.0', protocolVersions: [1] },
        }),
      });
      const runnerId = mod.list(owner).runners[0]!.id;
      db.prepare("UPDATE runners SET state = 'paired', engine_available = 1 WHERE id = ?").run(runnerId);
      const grantRef = vault.put('allow-grant', { accessToken: 'ghu_allow', refreshToken: 'ghr_allow', expiresAt: Date.now() + 3_600_000 });
      db.prepare(`
        INSERT INTO runner_copilot_grants (id, runner_id, user_id, identity_id, host_id, registration_binding, credential_ref, state, created_at, updated_at)
        VALUES ('g-allow', ?, 'u-owner', 'ident-owner', 'github.com', 'reg-1', ?, 'active', 1, 1)
      `).run(runnerId, grantRef);
      db.exec(`
        INSERT INTO repositories (id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url)
        VALUES ('repo-allow', 'github', 'github.com', 'org/repo', '202', 'https://github.com/org/repo');
        INSERT INTO repo_connections (id, repo_id, user_id, identity_id, connected_at)
        VALUES ('conn-allow', 'repo-allow', 'u-owner', 'ident-owner', 1);
      `);
      db.prepare(`
        INSERT INTO runs (
          id, requester_id, connection_id, repo_id, identity_id, connection_generation,
          copilot_account_id, repo_owner, repo_name, provider_repo_id, default_branch,
          requester_login, requester_github_id, work_item_key, parent_issue_number, title,
          issue_url, work_mode, planner_model, implementer_model, reviewer_model,
          reviewer_same_family, state, next_poll_at, created_at, updated_at, runner_id
        ) VALUES (
          'run-allow', 'u-owner', 'conn-allow', 'repo-allow', 'ident-owner', 1,
          'acc-1', 'org', 'repo', '202', 'main',
          'owner', '42', '99', 99, 'Issue 99',
          'https://github.com/org/repo/issues/99', 'byoc', 'm-p', 'm-i', 'm-r',
          0, 'working', 1, 1, 1, ?
        )
      `).run(runnerId);
      db.prepare(`
        INSERT INTO run_pieces (run_id, piece_id, ordinal, title, scope, acceptance_checks, depends_on, state, updated_at)
        VALUES ('run-allow', 'p1', 1, 'Piece 1', 'Scope', '[]', '[]', 'implementing', 1)
      `).run();
      db.prepare(`
        INSERT INTO run_sessions (id, run_id, piece_id, role, work_mode, model, active, created_at, updated_at)
        VALUES ('sess-allow', 'run-allow', 'p1', 'implementer', 'byoc', 'm-i', 1, 1, 1)
      `).run();

      child.emitStdout({ type: 'conn_opened', connId: 'c1', remoteKey: runnerKey, path: 'direct', authenticated: true });
      child.emitStdout({
        type: 'frame',
        connId: 'c1',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 'h1',
          method: 'hello',
          params: { runnerId, version: '0.2.0', platform: 'linux', arch: 'x64', protocolVersions: [1], capacity: 2, engineAvailable: true },
        }),
      });

      const lease = mod.enqueueLease({
        runId: 'run-allow',
        sessionRowId: 'sess-allow',
        runnerId,
        role: 'implementer',
        passKind: 'implement_piece',
        offer: {
          repoUrl: 'https://github.com/org/repo.git',
          defaultBranch: 'main',
          branchName: 'factory/issue-99',
          baseSha: 'a'.repeat(40),
          expectedHeadSha: null,
          headMustExist: false,
          model: 'm-i',
          reasoningEffort: 'medium',
          instructions: 'Implement',
          prompt: 'Go',
          loadoutDigest: 'd'.repeat(64),
          author: { name: 'Factory', email: 'factory@example.com' },
          commitMessage: 'Work',
          pushBranch: true,
          timeoutSecs: 1800,
        },
      });
      const offerMsg = sendCommandsFor(child, 'c1').find((m) => m['method'] === 'lease.offer')!;
      child.emitStdout({ type: 'frame', connId: 'c1', line: JSON.stringify({ jsonrpc: '2.0', id: offerMsg['id'], result: { accepted: true } }) });

      // Pinned built-in tool succeeds.
      child.emitStdout({
        type: 'frame',
        connId: 'c1',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 'tc-ok',
          method: 'tool.call',
          params: { leaseId: lease.id, epoch: 1, sessionId: 'sess-allow', callId: 'c-ok', tool: 'get_run_context', arguments: {} },
        }),
      });
      // Unpinned built-in tools are refused without invoking callbacks.
      child.emitStdout({
        type: 'frame',
        connId: 'c1',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 'tc-prog',
          method: 'tool.call',
          params: { leaseId: lease.id, epoch: 1, sessionId: 'sess-allow', callId: 'c-prog', tool: 'report_progress', arguments: { status: 'hi' } },
        }),
      });
      child.emitStdout({
        type: 'frame',
        connId: 'c1',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 'tc-find',
          method: 'tool.call',
          params: {
            leaseId: lease.id,
            epoch: 1,
            sessionId: 'sess-allow',
            callId: 'c-find',
            tool: 'report_finding',
            arguments: { path: 'src/a.ts', summary: 'Issue', suggestion: 'Fix it' },
          },
        }),
      });

      const replies = sendCommandsFor(child, 'c1');
      expect(replies.find((m) => m['id'] === 'tc-ok')).toMatchObject({ result: { callId: 'c-ok', outcome: 'ok' } });
      expect(replies.find((m) => m['id'] === 'tc-prog')).toMatchObject({
        result: { callId: 'c-prog', outcome: 'refused', code: 'TOOL_NOT_ALLOWED' },
      });
      expect(replies.find((m) => m['id'] === 'tc-find')).toMatchObject({
        result: { callId: 'c-find', outcome: 'refused', code: 'TOOL_NOT_ALLOWED' },
      });
      expect(progressCalls).toEqual([]);
      expect(findingCalls).toEqual([]);
    } finally {
      await mod.close();
      vault.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
