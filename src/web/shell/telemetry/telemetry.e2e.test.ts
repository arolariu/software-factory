import { expect, test } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Value } from 'typebox/value';
import { migrate } from '../../../server/core/persistence/migrations.js';
import { openDatabase } from '../../../server/core/persistence/open.js';
import { openCredentialVault } from '../../../server/slices/identity/credentials.js';
import { createRegistry } from '../../../server/slices/identity/github-hosts.js';
import { createConfiguredPortal } from '../../../server/core/composition/portal.js';
import { createSetupStore } from '../../../server/slices/settings/setup.js';
import { loadOrInitializeVaultKey } from '../../../server/slices/settings/vault-key.js';
import {
  TelemetryRecordSchema,
  type TelemetryRecentResponse,
  type TelemetryRecord,
  type TraceTelemetryRecord,
} from '../../../shared/core/telemetry-schemas.js';

const TRACE_ID_RE = /^[0-9a-f]{32}$/;
const ZERO_TRACE_ID = '0'.repeat(32);
const E2E_GITHUB_CLIENT_ID = 'Iv23liltv4OpmsNxSuQU';

const CANARY_ACCESS_TOKEN = 'gho_canaryTokenSecretE2E1234567890';
const CANARY_COOKIE_SECRET = 'CANARY_COOKIE_SECRET_9876543210';
const CANARY_QUERY_KEY = 'canary_query';
const CANARY_QUERY_SECRET = 'CANARY_QUERY_SECRET_1234567890';
const CANARY_SKILL_TOKEN = 'ghp_canarySkillBodySecret0987654321';
const CANARY_SKILL_BODY = 'CANARY_SKILL_BODY_SECRET';

async function allocatePort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>((done) => listener.listen(0, '127.0.0.1', done));
  const address = listener.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to allocate loopback TCP port.');
  }
  await new Promise<void>((done, reject) => listener.close((err) => (err ? reject(err) : done())));
  return address.port;
}

async function seedClaimedOwnerSession(
  dataDir: string,
  origin: string,
  githubClientId: string,
): Promise<string> {
  const db = openDatabase(join(dataDir, 'factory.sqlite'));
  migrate(db);
  const key = loadOrInitializeVaultKey(join(dataDir, 'management-vault.key'), false);
  const vault = openCredentialVault(join(dataDir, 'credentials.sqlite'), key);
  key.fill(0);
  const registry = createRegistry([{
    hostname: 'github.com',
    label: 'GitHub',
    deviceClientId: githubClientId,
    copilotEnabled: true,
  }]);
  const configured = createConfiguredPortal(db, { origin, registry }, vault, randomBytes(32));
  try {
    const setup = createSetupStore(db);
    const pre = setup.preSession().sessionId!;
    setup.grantNativeClaim(pre);
    const signIn = configured.identity.selectAuthorization(
      'github',
      { intent: 'sign_in', hostId: 'github.com' },
      pre,
      null,
    );
    const person = {
      subject: '42',
      label: 'owner-e2e',
      avatarUrl: null,
      tokens: { accessToken: CANARY_ACCESS_TOKEN, refreshToken: null, expiresAt: null },
    };
    const persisted = configured.identity.persistAuthorization(
      pre,
      signIn.pending,
      signIn.registration,
      person,
      () => setup.claimOwner(pre, {
        provider: 'github',
        host: 'github.com',
        subject: '42',
        registrationId: signIn.registration.binding,
      }),
    );
    return persisted.sessionId!;
  } finally {
    await configured.close();
    db.close();
  }
}

async function waitForHealthz(origin: string, child: ChildProcess, getDiagnostics: () => string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`dist/server/main.js exited early with code ${child.exitCode}.\n${getDiagnostics()}`);
    }
    try {
      const response = await fetch(`${origin}/healthz`);
      if (response.ok) return;
    } catch {
      // Server still booting.
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${origin}/healthz.\n${getDiagnostics()}`);
}

async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  const closed = new Promise<void>((resolveDone) => {
    child.once('close', () => resolveDone());
  });
  child.kill();
  await Promise.race([
    closed,
    new Promise<void>((resolveDone) => setTimeout(resolveDone, 5_000)),
  ]);
}

function parseNdjson(raw: string): TelemetryRecord[] {
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.map((line) => JSON.parse(line) as TelemetryRecord);
}

function findCorrelatedSkillCreateTrace(records: readonly TelemetryRecord[]): {
  traceId: string;
  browserAction: TraceTelemetryRecord;
  browserHttp: TraceTelemetryRecord;
  serverRoute: TraceTelemetryRecord;
  serverSqlite: TraceTelemetryRecord[];
} | null {
  const traces = records.filter((r): r is TraceTelemetryRecord => r.signal === 'trace');
  const byTraceId = new Map<string, TraceTelemetryRecord[]>();
  for (const span of traces) {
    if (!span.traceId || !TRACE_ID_RE.test(span.traceId) || span.traceId === ZERO_TRACE_ID) continue;
    const list = byTraceId.get(span.traceId) ?? [];
    list.push(span);
    byTraceId.set(span.traceId, list);
  }

  for (const [traceId, spans] of byTraceId) {
    const browserAction = spans.find(
      (s) => s.source === 'browser' && s.name === 'ui.action.capability.skill_create',
    );
    const browserHttp = spans.find(
      (s) =>
        s.source === 'browser'
        && s.name === 'ui.http.request'
        && s.attrs['http.route'] === '/api/settings/skills'
        && s.attrs['http.request.method'] === 'POST',
    );
    const serverRoute = spans.find(
      (s) =>
        s.source === 'server'
        && (s.name === 'POST /api/settings/skills'
          || (s.attrs['http.route'] === '/api/settings/skills' && s.attrs['http.request.method'] === 'POST')),
    );
    const serverSqlite = spans.filter(
      (s) =>
        s.source === 'server'
        && s.name.startsWith('sqlite.')
        && s.attrs['db.system'] === 'sqlite',
    );
    if (browserAction && browserHttp && serverRoute && serverSqlite.length > 0) {
      return { traceId, browserAction, browserHttp, serverRoute, serverSqlite };
    }
  }
  return null;
}

function assertNoExcludedHttpSpans(records: readonly TelemetryRecord[], label: string): void {
  for (const record of records) {
    if (record.signal !== 'trace') continue;
    const route = typeof record.attrs['http.route'] === 'string' ? record.attrs['http.route'] : '';
    const urlPath = typeof record.attrs['url.path'] === 'string' ? record.attrs['url.path'] : '';
    const combined = `${record.name} ${route} ${urlPath}`;
    expect(combined, `${label} must not contain /api/telemetry HTTP spans`).not.toContain('/api/telemetry');
    expect(combined, `${label} must not contain /healthz HTTP spans`).not.toContain('/healthz');
  }
}

test('correlates browser UI action and HTTP spans with server Fastify route and SQLite spans via one traceId', async ({
  page,
  context,
}) => {
  test.setTimeout(60_000);
  const port = await allocatePort();
  const origin = `http://127.0.0.1:${port}`;
  const dataDir = mkdtempSync(join(tmpdir(), 'sf-playwright-telemetry-e2e-'));
  const ndjsonPath = join(dataDir, 'telemetry', 'otel.ndjson');

  const ownerSessionId = await seedClaimedOwnerSession(dataDir, origin, E2E_GITHUB_CLIENT_ID);

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'production',
    PORT: String(port),
    FACTORY_DATA_DIR: dataDir,
    FACTORY_PUBLIC_ORIGIN: origin,
    FACTORY_GITHUB_CLIENT_ID: E2E_GITHUB_CLIENT_ID,
    OTEL_METRIC_EXPORT_INTERVAL: '200',
  };
  delete childEnv['VITEST'];
  delete childEnv['OTEL_SDK_DISABLED'];

  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const serverEntry = resolve('dist', 'server', 'main.js');
  const child = spawn(process.execPath, [serverEntry], {
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => stdoutChunks.push(chunk));
  child.stderr.on('data', (chunk: string) => stderrChunks.push(chunk));

  const diagnostics = () => `stdout:\n${stdoutChunks.join('')}\nstderr:\n${stderrChunks.join('')}`;

  try {
    await waitForHealthz(origin, child, diagnostics);

    await context.addCookies([
      {
        name: 'factory_session',
        value: ownerSessionId,
        url: origin,
        httpOnly: true,
        sameSite: 'Lax',
      },
      {
        name: 'canary_session_cookie',
        value: CANARY_COOKIE_SECRET,
        url: origin,
        sameSite: 'Lax',
      },
    ]);

    // 1. Open portal with canary query parameter, then perform real UI navigation to Skills.
    await page.goto(`${origin}/overview?${CANARY_QUERY_KEY}=${CANARY_QUERY_SECRET}`);
    await expect(page.getByRole('heading', { level: 1, name: 'Overview', exact: true })).toBeVisible();

    const rail = page.getByRole('navigation', { name: 'Factory' });
    await rail.getByRole('link', { name: 'Skills', exact: true }).click();
    await expect(page).toHaveURL(/\/settings\/skills$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Skills', exact: true })).toBeVisible();

    // 2. Perform an API-triggering owner action that writes to SQLite (creating a skill).
    await page.getByRole('button', { name: 'New skill' }).click();
    const skillMarkdown = [
      '---',
      'name: otel-e2e-skill',
      'description: Verify browser to server trace correlation',
      '---',
      `Canary body containing ${CANARY_SKILL_TOKEN} and ${CANARY_SKILL_BODY}.`,
    ].join('\n');
    await page.getByLabel('SKILL.md').fill(skillMarkdown);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('status')).toContainText('Saved otel-e2e-skill v1.');

    // 3. Poll GET /api/telemetry/recent (authenticated) until browser + server spans correlate.
    let recentPayload: TelemetryRecentResponse | undefined;
    let correlatedRecent: ReturnType<typeof findCorrelatedSkillCreateTrace> = null;
    await expect.poll(async () => {
      const response = await context.request.get(`${origin}/api/telemetry/recent?limit=500`);
      if (response.status() !== 200) return false;
      recentPayload = (await response.json()) as TelemetryRecentResponse;
      correlatedRecent = findCorrelatedSkillCreateTrace(recentPayload.records);
      return correlatedRecent !== null;
    }, { timeout: 15_000, intervals: [50, 100, 250] }).toBe(true);

    expect(recentPayload).toBeDefined();
    expect(correlatedRecent).not.toBeNull();
    const sharedTraceId = correlatedRecent!.traceId;
    expect(sharedTraceId).toMatch(TRACE_ID_RE);
    expect(correlatedRecent!.browserHttp.parentSpanId).toBe(correlatedRecent!.browserAction.spanId);
    const serverSpansForTrace = recentPayload!.records.filter(
      (r): r is TraceTelemetryRecord => r.signal === 'trace' && r.source === 'server' && r.traceId === sharedTraceId,
    );
    expect(
      serverSpansForTrace.some((s) => s.parentSpanId === correlatedRecent!.browserHttp.spanId),
      'expected a server span parented directly by the browser ui.http.request span via W3C traceparent',
    ).toBe(true);
    expect(
      correlatedRecent!.serverSqlite.every((s) => typeof s.parentSpanId === 'string' && /^[0-9a-f]{16}$/.test(s.parentSpanId)),
      'expected sqlite.* spans to be child spans within the server trace',
    ).toBe(true);
    expect(
      correlatedRecent!.serverSqlite.some((s) => s.name === 'sqlite.insert.skills' || s.name === 'sqlite.select.portal_sessions'),
    ).toBe(true);

    // 4. Verify the same traceId and correlated records were persisted to <dataDir>/telemetry/otel.ndjson.
    let rawNdjson = '';
    let diskRecords: TelemetryRecord[] = [];
    let correlatedDisk: ReturnType<typeof findCorrelatedSkillCreateTrace> = null;
    await expect.poll(() => {
      if (!existsSync(ndjsonPath)) return false;
      rawNdjson = readFileSync(ndjsonPath, 'utf8');
      diskRecords = parseNdjson(rawNdjson);
      correlatedDisk = findCorrelatedSkillCreateTrace(diskRecords);
      return correlatedDisk?.traceId === sharedTraceId;
    }, { timeout: 10_000, intervals: [50, 100, 250] }).toBe(true);

    expect(correlatedDisk).not.toBeNull();
    expect(correlatedDisk!.traceId).toBe(sharedTraceId);

    // 5. Verify schema validity across recent API, disk NDJSON, and stdout NDJSON.
    expect(recentPayload!.records.length).toBeGreaterThan(0);
    expect(recentPayload!.records.every((record) => Value.Check(TelemetryRecordSchema, record))).toBe(true);

    expect(diskRecords.length).toBeGreaterThan(0);
    expect(diskRecords.every((record) => Value.Check(TelemetryRecordSchema, record))).toBe(true);
    expect(diskRecords.some((r) => r.signal === 'metric' && r.source === 'browser' && r.name === 'ui.navigation.count')).toBe(true);

    const rawStdout = stdoutChunks.join('');
    const stdoutRecords = parseNdjson(rawStdout);
    expect(stdoutRecords.length).toBeGreaterThan(0);
    expect(stdoutRecords.every((record) => Value.Check(TelemetryRecordSchema, record))).toBe(true);
    expect(stdoutRecords.some((r) => r.signal === 'trace' && r.name === 'server.startup')).toBe(true);
    expect(stdoutRecords.some((r) => r.signal === 'trace' && r.name === 'db.migrate')).toBe(true);
    expect(stdoutRecords.some((r) => r.signal === 'trace' && r.traceId === sharedTraceId)).toBe(true);

    // 6. Verify anti-loop self-exclusion (/api/telemetry/* and /healthz never appear as HTTP spans).
    assertNoExcludedHttpSpans(recentPayload!.records, 'GET /api/telemetry/recent');
    assertNoExcludedHttpSpans(diskRecords, 'otel.ndjson');
    assertNoExcludedHttpSpans(stdoutRecords, 'stdout NDJSON');

    // 7. Verify zero occurrences of canary secrets, cookies, query params, or skill body text.
    const serializedRecent = JSON.stringify(recentPayload);
    const canaries = [
      ownerSessionId,
      CANARY_ACCESS_TOKEN,
      CANARY_COOKIE_SECRET,
      CANARY_QUERY_KEY,
      CANARY_QUERY_SECRET,
      CANARY_SKILL_TOKEN,
      CANARY_SKILL_BODY,
    ];
    for (const canary of canaries) {
      expect(rawNdjson, `otel.ndjson leaked canary`).not.toContain(canary);
      expect(serializedRecent, `/api/telemetry/recent leaked canary`).not.toContain(canary);
      expect(rawStdout, `stdout NDJSON leaked canary`).not.toContain(canary);
    }
  } finally {
    await stopProcess(child);
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
