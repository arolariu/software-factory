import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type SQLite from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { openCredentialVault, type CredentialVault, type Tokens } from '../identity/credentials.js';
import type { createGitHubDeviceFlow } from '../identity/device-flow.js';
import { createSetupStore } from '../management/setup.js';
import { migrate } from '../persistence/migrations.js';
import { openDatabase } from '../persistence/open.js';
import { resolveGatewayBinary } from './gateway-supervisor.js';
import { createByocModule, type ByocModule } from './module.js';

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

interface LiveHarness {
  factoryDir: string;
  db: SQLite.Database;
  vault: CredentialVault;
  byoc: ByocModule;
  rotations: Array<{ url: string; grantType: string | null; refreshToken: string | null; clientId: string | null }>;
  logs: Array<{ level: string; message: string }>;
  setAuthorizedTokens(tokens: Tokens): void;
  close(): Promise<void>;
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
  const db = openDatabase(path.join(factoryDir, 'factory.sqlite'));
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
    fetcher,
    copilotPollIntervalMs: 60_000,
    onLog: (level, message) => logs.push({ level, message }),
  });

  let closed = false;
  return {
    factoryDir,
    db,
    vault,
    byoc,
    rotations,
    logs,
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
});
