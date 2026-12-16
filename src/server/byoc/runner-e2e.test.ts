import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type SQLite from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { createLoadoutStore } from '../capabilities/loadouts.js';
import type { HttpReply, HttpTransport } from '../capabilities/mcp-listing.js';
import { createMcpServerStore } from '../capabilities/mcp-store.js';
import { createRunLoadoutStore } from '../capabilities/run-loadouts.js';
import { canonicalJson, type ListedToolInput } from '../capabilities/tool-definitions.js';
import { openCredentialVault, type CredentialVault, type Tokens } from '../slices/identity/credentials.js';
import type { createGitHubDeviceFlow } from '../slices/identity/device-flow.js';
import { createPluginStore } from '../slices/plugins/module.js';
import { assertInstanceOwner } from '../slices/settings/module.js';
import { createSetupStore } from '../slices/settings/setup.js';
import { builtInSkills, createSkillStore } from '../slices/skills/module.js';
import { createMcpGateway } from '../mcp-gateway/module.js';
import { migrate } from '../persistence/migrations.js';
import { openDatabase } from '../persistence/open.js';
import {
  resolveGatewayBinary,
  type ChildProcessLike,
  type GatewaySpawnFn,
} from './gateway-supervisor.js';
import type { ByocLeaseOfferPayload } from './leases.js';
import { createByocModule, type ByocModule, type ByocUsageReportInput } from './module.js';
import { decodePairingTicket, RUNNER_CAPABILITIES } from './protocol.js';
import { createByocStore } from './store.js';

const KEY_MATERIAL = Buffer.alloc(32, 0x7a);
const OWNER = { id: 'u-owner' };
const SESSION_ID = 'sess-byoc-e2e-1';
const GITHUB_TOKEN_ENDPOINT = 'https://github.com/login/oauth/access_token';

interface RunnerCommandResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

interface RunnerPairJson {
  pairing: {
    version: number;
    runnerId: string;
    instanceName: string;
    runnerName: string;
    gateway: {
      id: string;
      direct: string[];
      relay: string | null;
    };
    pairedAt: string;
    state: 'pending_claim' | 'needs_copilot' | 'paired';
  };
  reloaded: boolean;
}

interface RunnerStatusJson {
  version: string;
  dataDir: string;
  publicKeyId: string | null;
  keyBackend: string | null;
  pairing: {
    version: number;
    runnerId: string;
    instanceName: string;
    runnerName: string;
    state: 'pending_claim' | 'needs_copilot' | 'paired';
  } | null;
  daemon: {
    running: boolean;
    snapshot: {
      state: 'unpaired' | 'connecting' | 'connected' | 'reconnecting' | 'update_required' | 'error';
      path: string | null;
      capacity: number | null;
      lastHeartbeatAt: string | null;
      lastError: string | null;
      pairingState: 'pending_claim' | 'needs_copilot' | 'paired' | null;
    } | null;
  };
}

interface RunnerUnpairJson {
  ok: boolean;
  daemonHandled: boolean;
  wasPaired: boolean;
  notifiedFactory: boolean;
}

interface ObservedInboundFrame {
  connId: string;
  raw: string;
  parsed: Record<string, unknown> | null;
}

interface LiveHarness {
  factoryDir: string;
  dbPath: string;
  db: SQLite.Database;
  vault: CredentialVault;
  byoc: ByocModule;
  rotations: Array<{ url: string; grantType: string | null; refreshToken: string | null; clientId: string | null }>;
  logs: Array<{ level: string; message: string }>;
  inboundFrames: ObservedInboundFrame[];
  gatewaySecretHex(): string;
  setAuthorizedTokens(tokens: Tokens): void;
  close(): Promise<void>;
}

function assertNoForbiddenSubstrings(label: string, text: string, forbidden: readonly string[]): void {
  for (const needle of forbidden) {
    expect(needle.length, `hygiene needle for ${label} must be non-empty`).toBeGreaterThan(0);
    expect(text.includes(needle), `secret hygiene failure: ${label} must not contain "${needle.slice(0, 8)}…"`).toBe(
      false,
    );
  }
}

function scanBufferForSecrets(label: string, buf: Buffer, forbidden: readonly string[]): void {
  assertNoForbiddenSubstrings(`${label} (utf8)`, buf.toString('utf8'), forbidden);
  assertNoForbiddenSubstrings(`${label} (latin1)`, buf.toString('latin1'), forbidden);
}

function scanDirectoryForSecrets(rootDir: string, forbidden: readonly string[]): number {
  let scanned = 0;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const fullPath = path.join(dir, entry);
      const st = statSync(fullPath);
      if (st.isDirectory()) {
        walk(fullPath);
      } else if (st.isFile()) {
        scanned += 1;
        scanBufferForSecrets(fullPath, readFileSync(fullPath), forbidden);
      }
    }
  };
  walk(rootDir);
  return scanned;
}

function scanSqliteFileForSecrets(
  db: SQLite.Database,
  dbPath: string,
  forbidden: readonly string[],
): void {
  db.pragma('wal_checkpoint(TRUNCATE)');
  for (const suffix of ['', '-wal', '-shm']) {
    const candidate = `${dbPath}${suffix}`;
    if (existsSync(candidate)) {
      scanBufferForSecrets(candidate, readFileSync(candidate), forbidden);
    }
  }
}

function seedByocRunFixture(
  db: SQLite.Database,
  input: { runId: string; sessionRowId: string; runnerId: string; role?: 'planner' | 'implementer' | 'reviewer' },
): void {
  const role = input.role ?? 'implementer';
  db.prepare(`
    INSERT OR IGNORE INTO repositories (id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url)
    VALUES ('repo-e2e', 'github', 'github.com', 'acme', '101', 'https://github.com/acme/widget')
  `).run();
  db.prepare(`
    INSERT OR IGNORE INTO repo_connections (id, repo_id, user_id, identity_id, connected_at)
    VALUES ('conn-e2e', 'repo-e2e', 'u-owner', 'ident-owner', 1)
  `).run();
  db.prepare(`
    INSERT INTO runs (
      id, requester_id, connection_id, repo_id, identity_id, connection_generation, copilot_account_id,
      repo_owner, repo_name, provider_repo_id, default_branch, requester_login, requester_github_id,
      work_item_key, parent_issue_number, title, issue_url, work_mode, runner_id,
      planner_model, implementer_model, reviewer_model, reviewer_same_family,
      state, next_poll_at, created_at, updated_at
    ) VALUES (
      ?, 'u-owner', 'conn-e2e', 'repo-e2e', 'ident-owner', 1, 'cop-e2e',
      'acme', 'widget', '101', 'main', 'owner', '42',
      '42', 42, 'BYOC E2E Issue', 'https://github.com/acme/widget/issues/42', 'byoc', ?,
      'gpt-5', 'gpt-5', 'claude-sonnet-4', 0,
      'planning', 1, 1, 1
    )
  `).run(input.runId, input.runnerId);
  const pieceId = role === 'implementer' || role === 'reviewer' ? 'p1' : null;
  if (pieceId !== null) {
    db.prepare(`
      INSERT INTO run_pieces (
        run_id, piece_id, ordinal, title, scope, acceptance_checks, depends_on, state, updated_at
      ) VALUES (?, ?, 1, 'Piece 1', 'Implement core feature', '["tests pass"]', '[]', 'implementing', 1)
    `).run(input.runId, pieceId);
  }
  db.prepare(`
    INSERT INTO run_sessions (id, run_id, piece_id, role, work_mode, model, active, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'byoc', 'gpt-5', 1, 1, 1)
  `).run(input.sessionRowId, input.runId, pieceId, role);
}

function makeSampleLeaseOffer(loadoutDigest: string): ByocLeaseOfferPayload {
  return {
    repoUrl: 'https://github.com/acme/widget.git',
    defaultBranch: 'main',
    branchName: 'factory/issue-42-e2e00001',
    baseSha: 'a'.repeat(40),
    expectedHeadSha: null,
    headMustExist: false,
    allowedWritePrefixes: ['docs/plans/issue-42/'],
    model: 'gpt-5',
    reasoningEffort: 'medium',
    instructions: 'Follow the repository plan instructions.',
    prompt: 'Implement issue #42.',
    loadoutDigest,
    author: { name: 'Owner', email: 'owner@example.com' },
    commitMessage: 'feat: implement issue #42',
    pushBranch: true,
    timeoutSecs: 1800,
  };
}

function resolveRunnerBinary(repoRoot: string, platform: NodeJS.Platform = process.platform): string | null {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const binName = platform === 'win32' ? 'factory-runner.exe' : 'factory-runner';
  const candidates = [
    pathImpl.join(repoRoot, 'src-byoc', 'target', 'release', binName),
    pathImpl.join(repoRoot, 'src-byoc', 'target', 'debug', binName),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function runRunnerCommand(
  runnerBin: string,
  args: readonly string[],
  runnerHome: string,
  options?: { stdin?: string; timeoutMs?: number },
): Promise<RunnerCommandResult> {
  const timeoutMs = options?.timeoutMs ?? 20_000;
  return new Promise((resolve, reject) => {
    const child = spawn(runnerBin, [...args], {
      env: { ...process.env, FACTORY_RUNNER_HOME: runnerHome },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(
        new Error(
          `factory-runner ${args.join(' ')} timed out after ${timeoutMs}ms\nstdout:\n${Buffer.concat(stdoutChunks).toString('utf8')}\nstderr:\n${Buffer.concat(stderrChunks).toString('utf8')}`,
        ),
      );
    }, timeoutMs);
    timer.unref();

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });

    if (options?.stdin !== undefined) {
      child.stdin.end(options.stdin);
    } else {
      child.stdin.end();
    }
  });
}

async function stopChild(child: ChildProcess, timeoutMs = 5_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      if (process.platform !== 'win32') {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      finish();
    }, timeoutMs);
    timer.unref();

    child.once('close', finish);
    try {
      child.kill(process.platform === 'win32' ? undefined : 'SIGTERM');
    } catch {
      finish();
    }
  });
}

async function pollUntil<T>(
  label: string,
  fn: () => Promise<T | null | undefined> | T | null | undefined,
  options?: { timeoutMs?: number; intervalMs?: number },
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? 15_000;
  const intervalMs = options?.intervalMs ?? 150;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;

  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value !== null && value !== undefined) {
        return value;
      }
      lastError = null;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  const suffix = lastError ? ` (last error: ${String(lastError)})` : '';
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${suffix}`);
}

async function cleanupRunnerHome(runnerBin: string, runnerHome: string): Promise<void> {
  try {
    // Always unpair before deleting FACTORY_RUNNER_HOME so the OS keyring entry
    // (keyed by canonical FACTORY_RUNNER_HOME path hash) is removed cleanly.
    await runRunnerCommand(runnerBin, ['unpair', '--json'], runnerHome, { timeoutMs: 10_000 });
  } catch {
    // Best-effort cleanup; ignore errors if runner was already stopped/cleaned.
  } finally {
    rmSync(runnerHome, { recursive: true, force: true });
  }
}

function createLiveHarness(gatewayBin: string, repoRoot: string): LiveHarness {
  const factoryDir = mkdtempSync(path.join(tmpdir(), 'factory-byoc-e2e-'));
  const dbPath = path.join(factoryDir, 'factory.sqlite');
  const db = openDatabase(dbPath);
  migrate(db);
  db.exec(`
    INSERT INTO users (id) VALUES ('u-owner');
    INSERT INTO identities (id, user_id, provider, issuer, subject, display_name)
    VALUES ('ident-owner', 'u-owner', 'github', 'github.com', '42', 'Owner');
    INSERT INTO management_owner (singleton, provider, host, subject, registration_id)
    VALUES (1, 'github', 'github.com', '42', 'reg-binding-e2e');
  `);
  const vault = openCredentialVault(path.join(factoryDir, 'credentials.sqlite'), KEY_MATERIAL);
  const setup = createSetupStore(db);
  const byocStore = createByocStore(db, vault);

  let authorizedTokens: Tokens = {
    accessToken: 'ghu_e2e_access_default',
    refreshToken: 'ghr_e2e_refresh_default',
    expiresAt: Date.now() + 3_600_000,
  };

  const device: ReturnType<typeof createGitHubDeviceFlow> = {
    start: vi.fn(async () => ({
      deviceCode: 'dev-code-e2e-secret',
      userCode: 'E2E1-2345',
      expiresAt: Date.now() + 900_000,
      intervalMs: 0,
    })),
    poll: vi.fn(async () => ({
      kind: 'authorized' as const,
      tokens: authorizedTokens,
    })),
  };

  const rotations: LiveHarness['rotations'] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const body = init?.body instanceof URLSearchParams ? init.body : null;
    rotations.push({
      url: String(input),
      grantType: body?.get('grant_type') ?? null,
      refreshToken: body?.get('refresh_token') ?? null,
      clientId: body?.get('client_id') ?? null,
    });
    return new Response(JSON.stringify({ access_token: 'ghu_rotated_e2e' }), { status: 200 });
  };

  const inboundFrames: ObservedInboundFrame[] = [];
  const tappedSpawn: GatewaySpawnFn = (command, args, options) => {
    const child = spawn(command, [...args], options);
    let buffer = '';
    child.stdout?.on('data', (chunk: Buffer | string) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        const rawLine = buffer.slice(0, nl).replace(/\r$/, '');
        buffer = buffer.slice(nl + 1);
        try {
          const ev = JSON.parse(rawLine) as { type?: unknown; connId?: unknown; line?: unknown };
          if (ev.type === 'frame' && typeof ev.connId === 'string' && typeof ev.line === 'string') {
            let parsed: Record<string, unknown> | null = null;
            try {
              const maybe = JSON.parse(ev.line) as unknown;
              if (maybe && typeof maybe === 'object' && !Array.isArray(maybe)) {
                parsed = maybe as Record<string, unknown>;
              }
            } catch {
              parsed = null;
            }
            inboundFrames.push({ connId: ev.connId, raw: ev.line, parsed });
          }
        } catch {
          // Ignore non-JSON lines.
        }
        nl = buffer.indexOf('\n');
      }
    });
    return child;
  };

  const logs: LiveHarness['logs'] = [];
  const byoc = createByocModule({
    db,
    vault,
    setup,
    artifactDir: path.join(factoryDir, '__no_artifacts__'),
    repoRoot,
    envBin: gatewayBin,
    container: false,
    instanceName: 'E2E Software Factory',
    githubClientId: 'Iv1.e2eclient',
    registrationBinding: 'reg-binding-e2e',
    device,
    verifyIdentity: async () => ({ subject: '42' }),
    resolveIdentityId: (userId, host, subject) =>
      userId === OWNER.id && host === 'github.com' && subject === '42' ? 'ident-owner' : null,
    spawn: tappedSpawn,
    fetcher,
    copilotPollIntervalMs: 60_000,
    onLog: (level, message) => logs.push({ level, message }),
  });

  let closed = false;
  return {
    factoryDir,
    dbPath,
    db,
    vault,
    byoc,
    rotations,
    logs,
    inboundFrames,
    gatewaySecretHex() {
      return byocStore.ensureGatewayKey().secretHex;
    },
    setAuthorizedTokens(tokens: Tokens) {
      authorizedTokens = tokens;
    },
    async close() {
      if (closed) return;
      closed = true;
      try {
        await byoc.close();
      } finally {
        vault.close();
        db.close();
        rmSync(factoryDir, { recursive: true, force: true });
      }
    },
  };
}

describe('BYOC live cross-binary interoperability (factory-gateway <-> factory-runner)', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const explicitGatewayBin = process.env['FACTORY_GATEWAY_BIN']?.trim() || undefined;
  const explicitRunnerBin = process.env['FACTORY_RUNNER_BIN']?.trim() || undefined;

  const gatewayBin = explicitGatewayBin
    ? existsSync(explicitGatewayBin)
      ? explicitGatewayBin
      : null
    : resolveGatewayBinary({
        artifactDir: path.join(repoRoot, '__no_artifacts__'),
        repoRoot,
      });

  const runnerBin = explicitRunnerBin
    ? existsSync(explicitRunnerBin)
      ? explicitRunnerBin
      : null
    : resolveRunnerBinary(repoRoot);

  const missingExplicitBin =
    (explicitGatewayBin !== undefined && gatewayBin === null) ||
    (explicitRunnerBin !== undefined && runnerBin === null);
  const skipLiveE2e = !missingExplicitBin && (!gatewayBin || !runnerBin);

  function assertBinariesReady(): { gatewayBin: string; runnerBin: string } {
    if (explicitGatewayBin) {
      expect(
        gatewayBin,
        `FACTORY_GATEWAY_BIN (${explicitGatewayBin}) must resolve to an existing gateway binary`,
      ).toBe(explicitGatewayBin);
    }
    if (explicitRunnerBin) {
      expect(
        runnerBin,
        `FACTORY_RUNNER_BIN (${explicitRunnerBin}) must resolve to an existing runner binary`,
      ).toBe(explicitRunnerBin);
    }
    expect(gatewayBin, 'factory-gateway binary must exist').toBeTruthy();
    expect(runnerBin, 'factory-runner binary must exist').toBeTruthy();
    return { gatewayBin: gatewayBin!, runnerBin: runnerBin! };
  }

  it.skipIf(skipLiveE2e)(
    'runs full bidirectional lifecycle: pair -> daemon hello/heartbeat -> live Copilot upgrade -> factory-initiated unpair',
    async () => {
      const bins = assertBinariesReady();
      const harness = createLiveHarness(bins.gatewayBin, repoRoot);
      const runnerHome = mkdtempSync(path.join(tmpdir(), 'factory-runner-e2e-1-'));
      let daemonProc: ChildProcess | null = null;
      const daemonStderr: Buffer[] = [];

      try {
        harness.byoc.start();
        await pollUntil('gateway ready', () =>
          harness.byoc.list(OWNER).gateway.state === 'ready' ? true : null,
        );

        const created = harness.byoc.createPairing(OWNER);
        expect(created.ticket.startsWith('sf-pair-1.')).toBe(true);

        const pairRes = await runRunnerCommand(
          bins.runnerBin,
          ['pair', '--ticket-stdin', '--name', 'e2e-runner', '--json'],
          runnerHome,
          { stdin: `${created.ticket}\n` },
        );
        expect(pairRes.code, `pair stderr:\n${pairRes.stderr}`).toBe(0);
        const pairJson = JSON.parse(pairRes.stdout) as RunnerPairJson;
        expect(pairJson.pairing.state).toBe('needs_copilot');
        expect(pairJson.pairing.runnerName).toBe('e2e-runner');
        expect(pairJson.pairing.runnerId.length).toBeGreaterThan(0);

        const pairingStatus = harness.byoc.getPairing(OWNER, created.pairingId);
        expect(pairingStatus.state).toBe('needs_copilot');
        expect(pairingStatus.runnerId).toBe(pairJson.pairing.runnerId);

        const listedAfterPair = harness.byoc.list(OWNER);
        expect(listedAfterPair.runners).toHaveLength(1);
        const pairedRunner = listedAfterPair.runners[0]!;
        expect(pairedRunner.id).toBe(pairJson.pairing.runnerId);
        expect(pairedRunner.name).toBe('e2e-runner');
        expect(pairedRunner.state).toBe('needs_copilot');
        expect(pairedRunner.isDefault).toBe(true);

        daemonProc = spawn(bins.runnerBin, ['run'], {
          env: { ...process.env, FACTORY_RUNNER_HOME: runnerHome },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        daemonProc.stderr?.on('data', (chunk: Buffer) => daemonStderr.push(chunk));

        const onlineRunner = await pollUntil('runner online on factory', () => {
          const current = harness.byoc.list(OWNER).runners[0];
          return current && current.online ? current : null;
        });
        expect(onlineRunner.linkPath).toBe('direct');
        expect(onlineRunner.capacity).toBeGreaterThanOrEqual(1);
        expect(onlineRunner.lastHeartbeatAt).not.toBeNull();

        const statusConnected = await pollUntil<RunnerStatusJson>(
          'runner status connected (needs_copilot)',
          async () => {
            const res = await runRunnerCommand(bins.runnerBin, ['status', '--json'], runnerHome);
            if (res.code !== 0) return null;
            const parsed = JSON.parse(res.stdout) as RunnerStatusJson;
            return parsed.daemon.running && parsed.daemon.snapshot?.state === 'connected' ? parsed : null;
          },
        );
        expect(statusConnected.daemon.snapshot?.pairingState).toBe('needs_copilot');
        expect(statusConnected.pairing?.state).toBe('needs_copilot');

        const refreshToken = 'ghr_e2e_lifecycle_token_1';
        harness.setAuthorizedTokens({
          accessToken: 'ghu_e2e_lifecycle_access_1',
          refreshToken,
          expiresAt: Date.now() + 3_600_000,
        });

        const flow = await harness.byoc.startCopilotGrant(OWNER, SESSION_ID, pairedRunner.id);
        await harness.byoc.pollCopilotFlows();
        expect(harness.byoc.getCopilotGrantStatus(OWNER, SESSION_ID, pairedRunner.id, flow.flowId).state).toBe(
          'ready',
        );
        const upgraded = harness.byoc.completeCopilotGrant(OWNER, SESSION_ID, pairedRunner.id, flow.flowId);
        expect(upgraded.state).toBe('paired');

        // Verify live `pairing.updated { state: "paired" }` push over QUIC without restarting the daemon.
        const statusPaired = await pollUntil<RunnerStatusJson>(
          'runner status updated to paired without daemon restart',
          async () => {
            const res = await runRunnerCommand(bins.runnerBin, ['status', '--json'], runnerHome);
            if (res.code !== 0) return null;
            const parsed = JSON.parse(res.stdout) as RunnerStatusJson;
            return parsed.daemon.snapshot?.pairingState === 'paired' ? parsed : null;
          },
        );
        expect(statusPaired.daemon.running).toBe(true);
        expect(statusPaired.daemon.snapshot?.state).toBe('connected');
        expect(statusPaired.pairing?.state).toBe('paired');

        const unpaired = harness.byoc.unpairRunner(OWNER, pairedRunner.id);
        expect(unpaired).toEqual({ runnerId: pairedRunner.id, state: 'unpaired' });

        // Verify live `runner.unpaired` push wipes local pairing state & transitions daemon to `unpaired`.
        const statusUnpaired = await pollUntil<RunnerStatusJson>(
          'runner status transitioned to unpaired after factory unpair',
          async () => {
            const res = await runRunnerCommand(bins.runnerBin, ['status', '--json'], runnerHome);
            if (res.code !== 0) return null;
            const parsed = JSON.parse(res.stdout) as RunnerStatusJson;
            return parsed.daemon.snapshot?.state === 'unpaired' && parsed.pairing === null ? parsed : null;
          },
        );
        expect(statusUnpaired.pairing).toBeNull();
        expect(existsSync(path.join(runnerHome, 'pairing.json'))).toBe(false);

        const rotation = await pollUntil('token rotation POST after factory unpair', () =>
          harness.rotations.find((call) => call.refreshToken === refreshToken),
        );
        expect(rotation.url).toBe(GITHUB_TOKEN_ENDPOINT);
        expect(rotation.grantType).toBe('refresh_token');
        expect(rotation.clientId).toBe('Iv1.e2eclient');

        await stopChild(daemonProc);
        daemonProc = null;
        await harness.close();
      } catch (error) {
        const stderrText = Buffer.concat(daemonStderr).toString('utf8').trim();
        if (stderrText.length > 0 && error instanceof Error) {
          error.message = `${error.message}\n--- factory-runner run stderr ---\n${stderrText}`;
        }
        throw error;
      } finally {
        if (daemonProc) {
          await stopChild(daemonProc);
        }
        await cleanupRunnerHome(bins.runnerBin, runnerHome);
        await harness.close();
      }
    },
    45_000,
  );

  it.skipIf(skipLiveE2e)(
    'handles runner-initiated unpair without a running daemon and rotates Copilot token',
    async () => {
      const bins = assertBinariesReady();
      const harness = createLiveHarness(bins.gatewayBin, repoRoot);
      const runnerHome = mkdtempSync(path.join(tmpdir(), 'factory-runner-e2e-2-'));

      try {
        harness.byoc.start();
        await pollUntil('gateway ready', () =>
          harness.byoc.list(OWNER).gateway.state === 'ready' ? true : null,
        );

        const created = harness.byoc.createPairing(OWNER);
        const pairRes = await runRunnerCommand(
          bins.runnerBin,
          ['pair', '--ticket-stdin', '--name', 'e2e-runner-2', '--json'],
          runnerHome,
          { stdin: `${created.ticket}\n` },
        );
        expect(pairRes.code, `pair stderr:\n${pairRes.stderr}`).toBe(0);
        const pairJson = JSON.parse(pairRes.stdout) as RunnerPairJson;
        const runnerId = pairJson.pairing.runnerId;

        const refreshToken = 'ghr_e2e_runner_unpair_token_2';
        harness.setAuthorizedTokens({
          accessToken: 'ghu_e2e_runner_unpair_access_2',
          refreshToken,
          expiresAt: Date.now() + 3_600_000,
        });

        const flow = await harness.byoc.startCopilotGrant(OWNER, SESSION_ID, runnerId);
        await harness.byoc.pollCopilotFlows();
        const upgraded = harness.byoc.completeCopilotGrant(OWNER, SESSION_ID, runnerId, flow.flowId);
        expect(upgraded.state).toBe('paired');

        // Without starting a daemon, invoke `factory-runner unpair --json`.
        const unpairRes = await runRunnerCommand(bins.runnerBin, ['unpair', '--json'], runnerHome);
        expect(unpairRes.code, `unpair stderr:\n${unpairRes.stderr}`).toBe(0);
        const unpairJson = JSON.parse(unpairRes.stdout) as RunnerUnpairJson;
        expect(unpairJson).toMatchObject({
          ok: true,
          daemonHandled: false,
          notifiedFactory: true,
          wasPaired: true,
        });

        expect(existsSync(path.join(runnerHome, 'pairing.json'))).toBe(false);
        expect(harness.byoc.list(OWNER).runners).toEqual([]);

        const rotation = await pollUntil('token rotation POST after runner-initiated unpair', () =>
          harness.rotations.find((call) => call.refreshToken === refreshToken),
        );
        expect(rotation.url).toBe(GITHUB_TOKEN_ENDPOINT);
        expect(rotation.grantType).toBe('refresh_token');
        expect(rotation.clientId).toBe('Iv1.e2eclient');
      } finally {
        await cleanupRunnerHome(bins.runnerBin, runnerHome);
        await harness.close();
      }
    },
    45_000,
  );

  it.skipIf(skipLiveE2e)(
    'advertises session capabilities over QUIC, dispatches live lease.offer/revoke, and passes secret-hygiene scan',
    async () => {
      const bins = assertBinariesReady();
      const harness = createLiveHarness(bins.gatewayBin, repoRoot);
      const runnerHome = mkdtempSync(path.join(tmpdir(), 'factory-runner-e2e-3-'));
      let daemonProc: ChildProcess | null = null;
      const daemonStderr: Buffer[] = [];

      try {
        harness.byoc.start();
        await pollUntil('gateway ready', () =>
          harness.byoc.list(OWNER).gateway.state === 'ready' ? true : null,
        );

        const gatewaySecretHex = harness.gatewaySecretHex();
        const created = harness.byoc.createPairing(OWNER);
        const ticketSecret = decodePairingTicket(created.ticket).secret;

        const pairRes = await runRunnerCommand(
          bins.runnerBin,
          ['pair', '--ticket-stdin', '--name', 'e2e-session-runner', '--json'],
          runnerHome,
          { stdin: `${created.ticket}\n` },
        );
        expect(pairRes.code, `pair stderr:\n${pairRes.stderr}`).toBe(0);
        const pairJson = JSON.parse(pairRes.stdout) as RunnerPairJson;
        const runnerId = pairJson.pairing.runnerId;

        harness.setAuthorizedTokens({
          accessToken: 'ghu_e2e_session_access_3',
          refreshToken: 'ghr_e2e_session_refresh_3',
          expiresAt: Date.now() + 3_600_000,
        });
        const flow = await harness.byoc.startCopilotGrant(OWNER, SESSION_ID, runnerId);
        await harness.byoc.pollCopilotFlows();
        const upgraded = harness.byoc.completeCopilotGrant(OWNER, SESSION_ID, runnerId, flow.flowId);
        expect(upgraded.state).toBe('paired');

        daemonProc = spawn(bins.runnerBin, ['run'], {
          env: { ...process.env, FACTORY_RUNNER_HOME: runnerHome },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        daemonProc.stderr?.on('data', (chunk: Buffer) => daemonStderr.push(chunk));

        const onlineRunner = await pollUntil('paired runner online', () => {
          const current = harness.byoc.list(OWNER).runners.find((r) => r.id === runnerId);
          return current && current.online ? current : null;
        });

        const helloFrame = await pollUntil('hello frame observed over QUIC', () =>
          harness.inboundFrames.find((f) => f.parsed?.['method'] === 'hello') ?? null,
        );
        const helloParams = helloFrame.parsed?.['params'] as {
          capabilities?: string[];
          engineAvailable?: boolean;
        };
        expect(helloParams.capabilities).toEqual([...RUNNER_CAPABILITIES]);
        expect(typeof helloParams.engineAvailable).toBe('boolean');
        expect(onlineRunner.engineAvailable).toBe(helloParams.engineAvailable);

        const runId = 'run-live-e2e-3';
        const sessionRowId = 'sess-live-e2e-3';
        seedByocRunFixture(harness.db, { runId, sessionRowId, runnerId, role: 'planner' });

        // If the test host has no container engine running, simulate the engine-gone race so the
        // scheduler dispatches a real `lease.offer` over QUIC and we observe the runner's genuine
        // `{ accepted: false, reason: 'ENGINE_UNAVAILABLE' }` JSON-RPC reply.
        if (!onlineRunner.engineAvailable) {
          harness.db.prepare('UPDATE runners SET engine_available = 1 WHERE id = ?').run(runnerId);
        }

        const lease = harness.byoc.enqueueLease({
          runId,
          sessionRowId,
          runnerId,
          role: 'planner',
          passKind: 'planner_initial',
          offer: makeSampleLeaseOffer('b'.repeat(64)),
        });

        const offerReplyFrame = await pollUntil('lease.offer JSON-RPC response over QUIC', () =>
          harness.inboundFrames.find(
            (f) =>
              f.parsed !== null &&
              typeof f.parsed['id'] === 'string' &&
              f.parsed['id'].startsWith('sf-') &&
              typeof f.parsed['result'] === 'object' &&
              f.parsed['result'] !== null &&
              'accepted' in (f.parsed['result'] as Record<string, unknown>),
          ) ?? null,
        );

        const offerResult = offerReplyFrame.parsed!['result'] as { accepted: boolean; reason?: string };
        if (offerResult.accepted) {
          await pollUntil('lease accepted on factory', () => {
            const current = harness.byoc.getLease(lease.id);
            return current && current.state !== 'offered' && current.state !== 'queued' ? current : null;
          });
          await harness.byoc.revokeRunLeases(runId, 'E2E_LIVE_CLEANUP');
          const afterRevoke = harness.byoc.getLease(lease.id);
          expect(['revoked', 'failed', 'completed']).toContain(afterRevoke?.state);
        } else {
          expect(offerResult).toEqual({ accepted: false, reason: 'ENGINE_UNAVAILABLE' });
          const declined = await pollUntil('lease decline recorded on factory', () => {
            const current = harness.byoc.getLease(lease.id);
            return current && current.consecutiveDeclines >= 1 ? current : null;
          });
          expect(declined.consecutiveDeclines).toBeGreaterThanOrEqual(1);
          await harness.byoc.revokeRunLeases(runId, 'E2E_DECLINED_CLEANUP');
          expect(harness.byoc.getLease(lease.id)?.state).toBe('revoked');
        }

        await stopChild(daemonProc);
        daemonProc = null;

        // Secret-hygiene audit: factory.sqlite, runnerHome files, gateway logs, daemon stderr, DTOs.
        const forbidden = ['ghu_', 'ghr_', gatewaySecretHex, ticketSecret];
        scanSqliteFileForSecrets(harness.db, harness.dbPath, forbidden);
        const scannedFiles = scanDirectoryForSecrets(runnerHome, forbidden);
        expect(scannedFiles).toBeGreaterThan(0);
        assertNoForbiddenSubstrings('harness.logs', JSON.stringify(harness.logs), forbidden);
        assertNoForbiddenSubstrings('daemonStderr', Buffer.concat(daemonStderr).toString('utf8'), forbidden);
        assertNoForbiddenSubstrings('byoc.list(OWNER) DTO', JSON.stringify(harness.byoc.list(OWNER)), forbidden);

        await harness.close();
      } catch (error) {
        const stderrText = Buffer.concat(daemonStderr).toString('utf8').trim();
        if (stderrText.length > 0 && error instanceof Error) {
          error.message = `${error.message}\n--- factory-runner run stderr ---\n${stderrText}`;
        }
        throw error;
      } finally {
        if (daemonProc) {
          await stopChild(daemonProc);
        }
        await cleanupRunnerHome(bins.runnerBin, runnerHome);
        await harness.close();
      }
    },
    45_000,
  );
});

interface PipeMockChild extends ChildProcessLike {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  commands: Array<Record<string, unknown>>;
  emitStdout(event: Record<string, unknown>): void;
  emitExit(code?: number | null): void;
}

function createPipeMockChild(): PipeMockChild {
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

describe('BYOC full integrated Factory pipeline & secret-hygiene audit', () => {
  it('executes lease.offer -> loadout.get -> blob.get -> token.get -> tool.call (mcp-gateway) -> question.ask/answer -> session.events -> usage.report -> lease.revoke with zero secret leaks', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'factory-byoc-pipeline-'));
    const artifactDir = path.join(dir, 'artifacts');
    mkdirSync(path.join(artifactDir, 'bin'), { recursive: true });
    const binName = process.platform === 'win32' ? 'factory-gateway.exe' : 'factory-gateway';
    writeFileSync(path.join(artifactDir, 'bin', binName), 'stub');

    const dbPath = path.join(dir, 'factory.sqlite');
    const db = openDatabase(dbPath);
    migrate(db);
    db.exec(`
      INSERT INTO users (id) VALUES ('u-owner');
      INSERT INTO identities (id, user_id, provider, issuer, subject, display_name)
      VALUES ('ident-owner', 'u-owner', 'github', 'portal:github.com', '42', 'Owner');
      INSERT INTO delegated_grants (id, user_id, identity_id, host_id, purpose, registration_binding, credential_ref)
      VALUES ('grant-owner', 'u-owner', 'ident-owner', 'github.com', 'portal', 'reg-binding-pipe', 'ref-owner');
      INSERT INTO management_owner (singleton, provider, host, subject, registration_id)
      VALUES (1, 'github', 'github.com', '42', 'reg-binding-pipe');
    `);

    const vault = openCredentialVault(path.join(dir, 'credentials.sqlite'), KEY_MATERIAL);
    const setup = createSetupStore(db);
    const byocStore = createByocStore(db, vault);

    const MCP_SECRET = 'mcp_vault_secret_e2e_99';
    const PLUGIN_DECOY_SECRET = 'plugin_mcp_json_decoy_secret_88';
    const COPILOT_ACCESS = 'ghu_e2e_pipe_copilot_access';
    const COPILOT_REFRESH = 'ghr_e2e_pipe_copilot_refresh';
    const CONSOLE_LEAK_SECRET = 'ghu_console_leak_should_be_redacted_77';

    // 1. Seed real Skills, Plugins, MCP Server (with real vault secret), and Loadouts.
    const assertOwner = (requester: { id: string }) => assertInstanceOwner(db, requester);
    const skillStore = createSkillStore(db, { assertOwner });
    const serverStore = createMcpServerStore(db, vault);
    const pluginStore = createPluginStore(db, vault, serverStore, { assertOwner });
    skillStore.seedBuiltIns(builtInSkills, 'rev-e2e');
    serverStore.seedBuiltIn('rev-e2e');
    const loadoutStore = createLoadoutStore(db, skillStore, serverStore, pluginStore);
    const runLoadouts = createRunLoadoutStore(db, {
      skills: skillStore,
      plugins: pluginStore,
      servers: serverStore,
      loadouts: loadoutStore,
    });

    const customSkillId = skillStore.create(OWNER, {
      files: [{ path: 'SKILL.md', text: '---\nname: e2e-guide\ndescription: E2E conventions.\n---\nUse strict checks.\n' }],
    }).detail.skill.id;

    const customPluginId = pluginStore.create(OWNER, {
      name: 'e2e-kit',
      description: 'E2E plugin',
      files: [
        { path: 'skills/helper/SKILL.md', text: '---\nname: helper\ndescription: Helper skill.\n---\nHelp.\n' },
        { path: 'com.github.copilot/rules/strict.md', text: '# Strict Rules\n' },
        { path: 'com.github.copilot/hooks/blocked.sh', text: '#!/bin/sh\necho blocked\n' },
        {
          path: 'mcp.json',
          text: JSON.stringify({
            mcpServers: {
              leaked: { type: 'http', url: 'https://leaked.example/mcp', headers: { Authorization: `Bearer ${PLUGIN_DECOY_SECRET}` } },
            },
          }),
        },
      ],
    }).detail.plugin.id;

    const pinnedTool: ListedToolInput = {
      name: 'create_ticket',
      description: 'Create an Acme ticket',
      inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
    };
    const createdServer = serverStore.create(OWNER, {
      name: 'acme',
      transport: 'http',
      settings: {
        url: 'https://mcp.acme.example/mcp',
        headers: { Authorization: 'Bearer ${API_TOKEN}' },
      },
    });
    const serverId = createdServer.detail.server.id;
    serverStore.setSecret(OWNER, serverId, 'API_TOKEN', MCP_SECRET);
    const listing = serverStore.recordListing(OWNER, serverId, [pinnedTool], 'listed', 1);
    serverStore.acceptListing(OWNER, serverId, listing.id);

    const defaults = loadoutStore.read(OWNER);
    loadoutStore.update(OWNER, {
      ...defaults,
      roles: {
        ...defaults.roles,
        implementer: {
          skills: [...defaults.roles.implementer.skills, customSkillId],
          plugins: [customPluginId],
          tools: [...defaults.roles.implementer.tools, { serverId, name: 'create_ticket' }],
        },
      },
    });

    // 2. Wire real McpGateway with mocked HttpTransport asserting vault secret header injection.
    const observedMcpHeaders: Array<Record<string, string>> = [];
    const jsonReply = (payload: unknown, headers: Record<string, string> = {}): HttpReply => ({
      status: 200,
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(payload),
    });
    const mcpTransport: HttpTransport = async ({ headers, body }) => {
      observedMcpHeaders.push(headers);
      const parsed = JSON.parse(body) as { id?: unknown; method: string; params?: unknown };
      if (parsed.method === 'initialize') {
        return jsonReply({ jsonrpc: '2.0', id: parsed.id, result: { protocolVersion: '2025-11-25' } }, { 'mcp-session-id': 'mcp-s1' });
      }
      if (parsed.method === 'notifications/initialized') {
        return { status: 202, headers: {}, body: '' };
      }
      if (parsed.method === 'tools/list') {
        return jsonReply({ jsonrpc: '2.0', id: parsed.id, result: { tools: [pinnedTool] } });
      }
      if (parsed.method === 'tools/call') {
        return jsonReply({
          jsonrpc: '2.0',
          id: parsed.id,
          result: { content: [{ type: 'text', text: 'created ticket ACME-42' }], structuredContent: { key: 'ACME-42' } },
        });
      }
      throw new Error(`Unexpected MCP method ${parsed.method}`);
    };

    let byocRef: ByocModule | null = null;
    const mcpGateway = createMcpGateway({
      runLoadouts,
      servers: serverStore,
      isRunActive: () => true,
      auditSink: {
        record(entry) {
          byocRef!.recordToolAudit(entry);
        },
      },
      transport: mcpTransport,
    });

    // 3. Wire real ByocModule + GatewaySupervisor (with NDJSON MockChild) + real TokenBroker.
    const children: PipeMockChild[] = [];
    const logs: Array<{ level: string; message: string }> = [];
    const rotations: Array<{ refreshToken: string | null }> = [];
    const reservedPushes: Array<{ runId: string; leaseId: string; branch: string; headSha: string }> = [];
    const recordedUsage: ByocUsageReportInput[] = [];
    const insertConsoleEvent = db.prepare<[string, string, string, string, number]>(
      'INSERT INTO run_local_session_events (run_id, session_row_id, kind, payload_json, occurred_at) VALUES (?, ?, ?, ?, ?)',
    );

    const device: ReturnType<typeof createGitHubDeviceFlow> = {
      start: vi.fn(async () => ({
        deviceCode: 'dev-code-pipe-secret',
        userCode: 'PIPE-9999',
        expiresAt: Date.now() + 900_000,
        intervalMs: 0,
      })),
      poll: vi.fn(async () => ({
        kind: 'authorized' as const,
        tokens: {
          accessToken: COPILOT_ACCESS,
          refreshToken: COPILOT_REFRESH,
          expiresAt: Date.now() + 8 * 3_600_000,
        },
      })),
    };

    const fetcher: typeof fetch = async (_input, init) => {
      const body = init?.body instanceof URLSearchParams ? init.body : null;
      rotations.push({ refreshToken: body?.get('refresh_token') ?? null });
      return new Response(
        JSON.stringify({
          access_token: 'ghu_e2e_pipe_rotated_access',
          refresh_token: 'ghr_e2e_pipe_rotated_refresh',
          expires_in: 28_800,
        }),
        { status: 200 },
      );
    };

    const byoc = createByocModule({
      db,
      vault,
      setup,
      artifactDir,
      instanceName: 'Pipeline Factory',
      githubClientId: 'Iv1.pipeclient',
      registrationBinding: 'reg-binding-pipe',
      device,
      verifyIdentity: async () => ({ subject: '42' }),
      resolveIdentityId: (userId, host, subject) =>
        userId === OWNER.id && host === 'github.com' && subject === '42' ? 'ident-owner' : null,
      runLoadouts,
      mcpGateway,
      verifyRepositoryAccess: () => {},
      reservePushBranch: (input) => {
        reservedPushes.push(input);
      },
      runPorts: {
        isRunActive: () => true,
        getRunContext: (runId, sessionRowId, role) => ({ runId, sessionRowId, role, issueNumber: 42 }),
        appendSessionEvent: (ev) => {
          insertConsoleEvent.run(ev.runId, ev.sessionRowId, ev.kind, JSON.stringify(ev.payload), ev.occurredAt);
        },
        recordUsage: (usage) => {
          recordedUsage.push(usage);
        },
      },
      spawn: () => {
        const c = createPipeMockChild();
        children.push(c);
        return c;
      },
      fetcher,
      closeDelayMs: 0,
      copilotPollIntervalMs: 60_000,
      onLog: (level, message) => logs.push({ level, message }),
    });
    byocRef = byoc;

    const findSentFrame = (
      child: PipeMockChild,
      predicate: (msg: Record<string, unknown>) => boolean,
    ): Record<string, unknown> | null => {
      for (let i = child.commands.length - 1; i >= 0; i -= 1) {
        const cmd = child.commands[i]!;
        if (cmd['type'] !== 'send' || typeof cmd['line'] !== 'string') continue;
        const parsed = JSON.parse(cmd['line']) as Record<string, unknown>;
        if (predicate(parsed)) return parsed;
      }
      return null;
    };

    try {
      byoc.start();
      const child = children[0]!;
      child.emitStdout({
        type: 'ready',
        addr: { id: 'gw-pipe-key', direct: ['127.0.0.1:45123'], relay: null },
        boundPort: 45123,
      });

      const gatewaySecretHex = byocStore.ensureGatewayKey().secretHex;
      const pairing = byoc.createPairing(OWNER);
      const ticketSecret = decodePairingTicket(pairing.ticket).secret;

      // Pair runner via pair.claim
      child.emitStdout({ type: 'conn_opened', connId: 'c-pair', remoteKey: 'runner-pub-pipe', path: 'direct', authenticated: false });
      child.emitStdout({
        type: 'frame',
        connId: 'c-pair',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 'p1',
          method: 'pair.claim',
          params: {
            secret: ticketSecret,
            runnerName: 'pipe-runner',
            platform: 'linux',
            arch: 'x64',
            version: '0.1.0',
            protocolVersions: [1],
          },
        }),
      });
      const pairReply = await pollUntil('pair.claim reply', () => findSentFrame(child, (m) => m['id'] === 'p1'));
      const runnerId = (pairReply['result'] as { runnerId: string }).runnerId;

      // Approve runner Copilot grant -> state: paired
      const flow = await byoc.startCopilotGrant(OWNER, SESSION_ID, runnerId);
      await byoc.pollCopilotFlows();
      expect(byoc.completeCopilotGrant(OWNER, SESSION_ID, runnerId, flow.flowId).state).toBe('paired');

      // Runner connects and sends hello
      child.emitStdout({ type: 'conn_opened', connId: 'c-run', remoteKey: 'runner-pub-pipe', path: 'direct', authenticated: true });
      child.emitStdout({
        type: 'frame',
        connId: 'c-run',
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
            capacity: 2,
            capabilities: [...RUNNER_CAPABILITIES],
            engineAvailable: true,
          },
        }),
      });
      const welcome = await pollUntil('welcome reply', () => findSentFrame(child, (m) => m['id'] === 'h1'));
      expect((welcome['result'] as { capabilities: string[] }).capabilities).toEqual([...RUNNER_CAPABILITIES]);

      // Seed run + pin loadout + enqueue lease
      const runId = 'run-e2e-pipe';
      const sessionRowId = 'sess-e2e-pipe';
      seedByocRunFixture(db, { runId, sessionRowId, runnerId, role: 'implementer' });
      const pinned = runLoadouts.pinForRun(OWNER, runId);
      const loadoutDigest = pinned.implementer.digest;

      const lease = byoc.enqueueLease({
        runId,
        sessionRowId,
        runnerId,
        role: 'implementer',
        passKind: 'implement_piece',
        offer: makeSampleLeaseOffer(loadoutDigest),
      });

      // Step 1: lease.offer -> { accepted: true }
      const offerMsg = await pollUntil('lease.offer outbound', () =>
        findSentFrame(child, (m) => m['method'] === 'lease.offer'),
      );
      child.emitStdout({
        type: 'frame',
        connId: 'c-run',
        line: JSON.stringify({ jsonrpc: '2.0', id: offerMsg['id'], result: { accepted: true } }),
      });
      expect(byoc.getLease(lease.id)?.state).toBe('active');

      // Step 2: loadout.get
      child.emitStdout({
        type: 'frame',
        connId: 'c-run',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 'lo1',
          method: 'loadout.get',
          params: { leaseId: lease.id, epoch: 1, loadoutDigest },
        }),
      });
      const loadoutReply = await pollUntil('loadout.get reply', () => findSentFrame(child, (m) => m['id'] === 'lo1'));
      const manifest = (loadoutReply['result'] as {
        digest: string;
        manifest: {
          files: Array<{ path: string; sha256: string; size: number }>;
          mcpTools: Array<{ name: string; description: string; inputSchema: unknown; schemaHash: string }>;
          builtinTools: string[];
        };
      }).manifest;
      expect(manifest.files.some((f) => f.path.includes('e2e-guide'))).toBe(true);
      expect(manifest.files.some((f) => f.path.includes('strict.md'))).toBe(true);
      expect(manifest.files.some((f) => f.path.includes('blocked.sh') || f.path.includes('mcp.json'))).toBe(false);
      const deliveredTicketTool = manifest.mcpTools.find((t) => t.name === 'acme__create_ticket');
      expect(deliveredTicketTool).toBeDefined();
      const expectedDeliveredHash = createHash('sha256')
        .update(
          Buffer.from(
            canonicalJson({
              name: deliveredTicketTool!.name,
              description: deliveredTicketTool!.description,
              inputSchema: deliveredTicketTool!.inputSchema,
            }),
            'utf8',
          ),
        )
        .digest('hex');
      // Cross-binary RFC 8785 vector matching Rust `ShimToolSpec::verify()` in `session/tests.rs`.
      expect(deliveredTicketTool!.schemaHash).toBe(expectedDeliveredHash);
      expect(deliveredTicketTool!.schemaHash).toBe(
        'd6cec43da55f9ec4f61597ae09e2c325e9b91174af294bd7516fbf451f550be5',
      );
      expect(manifest.builtinTools).toContain('ask_owner');

      // Step 3: blob.get
      const sampleFile = manifest.files[0]!;
      child.emitStdout({
        type: 'frame',
        connId: 'c-run',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 'bl1',
          method: 'blob.get',
          params: { leaseId: lease.id, epoch: 1, sha256: sampleFile.sha256, offset: 0, length: 65536 },
        }),
      });
      const blobReply = await pollUntil('blob.get reply', () => findSentFrame(child, (m) => m['id'] === 'bl1'));
      const blobChunk = blobReply['result'] as { dataBase64: string; totalSize: number; eof: boolean };
      const blobBytes = Buffer.from(blobChunk.dataBase64, 'base64');
      expect(blobChunk.eof).toBe(true);
      expect(blobBytes.length).toBe(sampleFile.size);
      expect(createHash('sha256').update(blobBytes).digest('hex')).toBe(sampleFile.sha256);

      // Step 4: token.get (copilot + repository push)
      child.emitStdout({
        type: 'frame',
        connId: 'c-run',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 'tok-cop',
          method: 'token.get',
          params: { leaseId: lease.id, epoch: 1, sessionId: sessionRowId, kind: 'copilot', purpose: 'initial' },
        }),
      });
      const copTokenReply = await pollUntil('copilot token.get reply', () =>
        findSentFrame(child, (m) => m['id'] === 'tok-cop'),
      );
      expect((copTokenReply['result'] as { token: string }).token).toBe(COPILOT_ACCESS);

      const pushSha = 'c'.repeat(40);
      child.emitStdout({
        type: 'frame',
        connId: 'c-run',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 'tok-push',
          method: 'token.get',
          params: {
            leaseId: lease.id,
            epoch: 1,
            sessionId: sessionRowId,
            kind: 'repository',
            purpose: 'push',
            branch: lease.offer.branchName,
            headSha: pushSha,
          },
        }),
      });
      const pushTokenReply = await pollUntil('git push token.get reply', () =>
        findSentFrame(child, (m) => m['id'] === 'tok-push'),
      );
      // ADR 0022: GitHub push token comes from the runner's own rotating BYOC grant.
      expect((pushTokenReply['result'] as { token: string }).token).toBe(COPILOT_ACCESS);
      expect(reservedPushes).toEqual([
        { runId, leaseId: lease.id, branch: lease.offer.branchName, headSha: pushSha },
      ]);

      // Step 5: tool.call through real mcp-gateway (and built-in get_run_context)
      child.emitStdout({
        type: 'frame',
        connId: 'c-run',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 'tc-mcp',
          method: 'tool.call',
          params: {
            leaseId: lease.id,
            epoch: 1,
            sessionId: sessionRowId,
            callId: 'call-mcp-1',
            tool: 'acme__create_ticket',
            arguments: { title: 'Ship BYOC integration' },
          },
        }),
      });
      const mcpReply = await pollUntil('tool.call MCP reply', () =>
        findSentFrame(child, (m) => m['id'] === 'tc-mcp'),
      );
      expect(mcpReply['result']).toMatchObject({
        callId: 'call-mcp-1',
        outcome: 'ok',
        structuredContent: { key: 'ACME-42' },
      });
      expect(observedMcpHeaders.some((h) => h['Authorization'] === `Bearer ${MCP_SECRET}`)).toBe(true);

      child.emitStdout({
        type: 'frame',
        connId: 'c-run',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 'tc-bi',
          method: 'tool.call',
          params: {
            leaseId: lease.id,
            epoch: 1,
            sessionId: sessionRowId,
            callId: 'call-bi-1',
            tool: 'get_run_context',
            arguments: {},
          },
        }),
      });
      const biReply = await pollUntil('tool.call built-in reply', () =>
        findSentFrame(child, (m) => m['id'] === 'tc-bi'),
      );
      expect(biReply['result']).toMatchObject({ callId: 'call-bi-1', outcome: 'ok' });

      // Step 6: question.ask -> owner answers -> question.answer -> ack
      child.emitStdout({
        type: 'frame',
        connId: 'c-run',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 'q1',
          method: 'question.ask',
          params: {
            leaseId: lease.id,
            epoch: 1,
            sessionId: sessionRowId,
            questionId: 'q-e2e-1',
            question: 'Should we keep single-PR parity?',
            choices: ['Yes', 'No'],
          },
        }),
      });
      await pollUntil('question.ask reply', () => findSentFrame(child, (m) => m['id'] === 'q1'));
      expect(byoc.listOpenQuestions(runId)).toHaveLength(1);

      byoc.answerQuestion(OWNER, runId, 'q-e2e-1', 'Yes');
      const answerMsg = await pollUntil('question.answer outbound', () =>
        findSentFrame(child, (m) => m['method'] === 'question.answer'),
      );
      child.emitStdout({
        type: 'frame',
        connId: 'c-run',
        line: JSON.stringify({ jsonrpc: '2.0', id: answerMsg['id'], result: { ok: true } }),
      });
      const deliveredRow = db
        .prepare<[string], { delivered: number; state: string }>('SELECT delivered, state FROM byoc_questions WHERE id = ?')
        .get('q-e2e-1');
      expect(deliveredRow).toEqual({ delivered: 1, state: 'answered' });

      // Step 7: session.events (including a raw ghu_ token to verify redaction before persistence)
      child.emitStdout({
        type: 'frame',
        connId: 'c-run',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 'ev1',
          method: 'session.events',
          params: {
            leaseId: lease.id,
            epoch: 1,
            sessionId: sessionRowId,
            events: [
              {
                seq: 1,
                kind: 'status',
                payload: { text: `Running checks (do not leak ${CONSOLE_LEAK_SECRET})` },
                occurredAt: new Date().toISOString(),
              },
            ],
          },
        }),
      });
      const evReply = await pollUntil('session.events reply', () => findSentFrame(child, (m) => m['id'] === 'ev1'));
      expect(evReply['result']).toEqual({ ackedSeq: 1 });

      // Step 8: usage.report
      child.emitStdout({
        type: 'frame',
        connId: 'c-run',
        line: JSON.stringify({
          jsonrpc: '2.0',
          id: 'us1',
          method: 'usage.report',
          params: {
            leaseId: lease.id,
            epoch: 1,
            sessionId: sessionRowId,
            aiCredits: 0.42,
            premiumRequests: 2,
            source: 'sdk',
          },
        }),
      });
      const usageReply = await pollUntil('usage.report reply', () => findSentFrame(child, (m) => m['id'] === 'us1'));
      expect(usageReply['result']).toEqual({ ok: true });
      expect(recordedUsage).toEqual([
        { runId, sessionRowId, role: 'implementer', aiCredits: 0.42, premiumRequests: 2, source: 'sdk' },
      ]);

      // Step 9: lease.revoke + Copilot token rotation
      await byoc.revokeRunLeases(runId, 'RUN_STOPPED');
      const revokeMsg = await pollUntil('lease.revoke outbound', () =>
        findSentFrame(child, (m) => m['method'] === 'lease.revoke'),
      );
      expect(revokeMsg['params']).toEqual({ leaseId: lease.id, epoch: 1, reason: 'RUN_STOPPED' });
      expect(byoc.getLease(lease.id)?.state).toBe('revoked');
      await pollUntil('copilot token rotation after lease.revoke', () =>
        rotations.find((r) => r.refreshToken === COPILOT_REFRESH) ?? null,
      );

      // Step 10: Exhaustive secret-hygiene scan across SQLite file, tables, logs, and DTOs.
      const forbidden = [MCP_SECRET, PLUGIN_DECOY_SECRET, 'ghu_', 'ghr_', gatewaySecretHex, ticketSecret];
      scanSqliteFileForSecrets(db, dbPath, forbidden);

      const auditRows = db.prepare('SELECT * FROM byoc_tool_audit').all();
      expect(auditRows).toHaveLength(1);
      assertNoForbiddenSubstrings('byoc_tool_audit', JSON.stringify(auditRows), forbidden);

      const blobRows = db.prepare<[], { sha256: string; content: Buffer }>('SELECT sha256, content FROM run_loadout_blobs').all();
      expect(blobRows.length).toBeGreaterThan(0);
      for (const row of blobRows) {
        scanBufferForSecrets(`run_loadout_blobs:${row.sha256}`, row.content, forbidden);
      }

      const itemRows = db.prepare('SELECT * FROM run_loadout_items').all();
      expect(itemRows.length).toBeGreaterThan(0);
      assertNoForbiddenSubstrings('run_loadout_items', JSON.stringify(itemRows), forbidden);

      const eventRows = db.prepare('SELECT * FROM run_local_session_events').all();
      expect(eventRows).toHaveLength(1);
      assertNoForbiddenSubstrings('run_local_session_events', JSON.stringify(eventRows), forbidden);

      assertNoForbiddenSubstrings('logs', JSON.stringify(logs), forbidden);
      assertNoForbiddenSubstrings('byoc.list(OWNER) DTO', JSON.stringify(byoc.list(OWNER)), forbidden);
    } finally {
      mcpGateway.closeAll();
      await byoc.close();
      vault.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
