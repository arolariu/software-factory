import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { context, logs, metrics, propagation, SpanStatusCode, trace } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { buildApp } from './app.js';
import { onlyForHost } from './http/host.js';
import { contentSecurityPolicy } from './http/security-headers.js';
import { createSseSessionRegistry } from './http/sse-registry.js';
import { migrate } from './persistence/migrations.js';
import { openDatabase } from './persistence/open.js';
import { startBackendTelemetry } from './telemetry/sdk.js';

let directory: string;
let db: ReturnType<typeof openDatabase>;
let app: FastifyInstance | undefined;

const build = {
  version: '0.4.0',
  revision: 'a'.repeat(40),
  builtAt: '2026-11-26T21:32:00.000Z',
  runUrl: 'https://github.com/arolariu/software-factory/actions/runs/123/attempts/2',
};

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'factory-foundation-'));
  mkdirSync(join(directory, 'assets', 'immutable'), { recursive: true });
  writeFileSync(join(directory, 'index.html'), '<main>Factory test entry</main>');
  writeFileSync(join(directory, 'assets', 'immutable', 'app-hash.js'), 'export {};');
  writeFileSync(join(directory, 'assets', 'version.json'), '{"version":"first"}');
  db = openDatabase(join(directory, 'factory.sqlite'));
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  if (db?.open) db.close();
  rmSync(directory, { recursive: true });
});

async function makeApp(isDraining?: () => boolean) {
  app = await buildApp({ db, staticRoot: directory, build, ...(isDraining && { isDraining }) });
  return app;
}

function seedConnections() {
  db.exec(`
    INSERT INTO users(id) VALUES ('u1'), ('u2');
    INSERT INTO identities(id, user_id, provider, issuer, subject)
      VALUES ('i1', 'u1', 'github', 'github.com', '101'),
             ('i2', 'u2', 'github', 'github.com', '102');
    INSERT INTO repositories(id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url)
      VALUES ('r1', 'github', 'github.com', 'org', '23', 'https://github.com/example/repo');
    INSERT INTO repo_connections(id, repo_id, user_id, identity_id, connected_at)
      VALUES ('c1', 'r1', 'u1', 'i1', 1), ('c2', 'r1', 'u2', 'i2', 1);
  `);
}

describe('Fastify foundation', () => {
  it('records unhandled route errors on non-excluded paths and skips excluded telemetry paths', async () => {
    const telemetry = startBackendTelemetry({ NODE_ENV: 'test' }, { instrumentations: [] });
    const output = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      app = await buildApp({
        db,
        staticRoot: directory,
        build,
        telemetry,
        isDraining: () => { throw new TypeError('healthz-canary'); },
        gate: async (request) => {
          if (request.url === '/api/build' || request.url === '/api/telemetry/config') {
            throw new TypeError('token-canary cookie-canary prompt-canary');
          }
        },
      });
      // Excluded paths (/healthz, /api/telemetry/*) return 500 without emitting telemetry
      expect((await app.inject('/healthz')).statusCode).toBe(500);
      expect((await app.inject('/api/telemetry/config')).statusCode).toBe(500);
      await telemetry.forceFlush();
      expect(telemetry.sink.query({ signal: 'trace' })).toHaveLength(0);
      expect(telemetry.sink.query({ signal: 'log' })).toHaveLength(0);

      const response = await app.inject('/api/build');
      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({ statusCode: 500, error: 'Internal Server Error', message: 'Internal Server Error' });
      expect(output).not.toHaveBeenCalled();
      await telemetry.forceFlush();
      const recordedLogs = telemetry.sink.query({ signal: 'log' });
      const recordedTraces = telemetry.sink.query({ signal: 'trace' });
      const errLog = recordedLogs.find((r) => r.signal === 'log' && r.error?.code === 'UNHANDLED_HTTP_ERROR');
      expect(errLog).toBeDefined();
      if (errLog?.signal !== 'log') throw new Error('expected log');
      expect(errLog.error?.type).toBe('TypeError');
      expect(errLog.error?.frames?.some((f) => f.includes('src/server/core/app.test.ts:'))).toBe(true);
      const errTrace = recordedTraces.find((r) => r.signal === 'trace' && r.error?.code === 'UNHANDLED_HTTP_ERROR');
      expect(errTrace).toBeDefined();
      if (errTrace?.signal !== 'trace') throw new Error('expected trace');
      expect(errTrace.error?.type).toBe('TypeError');
      const serialized = JSON.stringify({ recordedLogs, recordedTraces });
      expect(serialized).not.toContain('token-canary');
      expect(serialized).not.toContain('cookie-canary');
      expect(serialized).not.toContain('prompt-canary');
    } finally {
      output.mockRestore();
      await telemetry.shutdown();
      trace.disable();
      logs.disable();
      metrics.disable();
      propagation.disable();
      context.disable();
    }
  });

  it('emits correlated HTTP_CLIENT_PROBLEM warn logs without marking spans ERROR for 4xx errors in root error handler, while 500 still records UNHANDLED_HTTP_ERROR and SpanStatusCode.ERROR', async () => {
    const spanExporter = new InMemorySpanExporter();
    const telemetry = startBackendTelemetry({ NODE_ENV: 'test', OTEL_TRACES_SAMPLER: 'always_on' }, {
      spanProcessors: [new SimpleSpanProcessor({ exporter: spanExporter })],
      instrumentations: [],
    });
    let thrown: unknown;
    try {
      app = await buildApp({
        db,
        staticRoot: directory,
        build,
        telemetry,
        gate: async (request) => {
          if (request.url === '/api/build') throw thrown;
        },
      });
      const tracer = trace.getTracer('build-app-test');

      for (const statusCode of [400, 404] as const) {
        thrown = Object.assign(new Error(`client-${statusCode}`), { statusCode });
        let spanId = '';
        let traceId = '';
        const res = await tracer.startActiveSpan(`client-${statusCode}`, async (span) => {
          spanId = span.spanContext().spanId;
          traceId = span.spanContext().traceId;
          try {
            return await app!.inject('/api/build');
          } finally {
            span.end();
          }
        });
        expect(res.statusCode).toBe(statusCode);

        const clientLog = telemetry.sink.query({ signal: 'log' }).find(
          (r) => r.signal === 'log' && r.event === 'HTTP_CLIENT_PROBLEM' && r.spanId === spanId,
        );
        expect(clientLog).toBeDefined();
        if (clientLog?.signal !== 'log') throw new Error('expected log');
        expect(clientLog.level).toBe('warn');
        expect(clientLog.traceId).toBe(traceId);
        expect(clientLog.attrs).toMatchObject({
          'http.response.status_code': statusCode,
          'error.code': 'INVALID_REQUEST',
          'reason.code': 'INVALID_REQUEST',
        });

        const exportedSpan = spanExporter.getFinishedSpans().find((s) => s.spanContext().spanId === spanId);
        expect(exportedSpan).toBeDefined();
        expect(exportedSpan?.status.code).not.toBe(SpanStatusCode.ERROR);
        expect(telemetry.sink.query({ signal: 'log' }).some(
          (r) => r.signal === 'log' && r.spanId === spanId && r.error?.code === 'UNHANDLED_HTTP_ERROR',
        )).toBe(false);
      }

      thrown = new TypeError('server-boom');
      let errSpanId = '';
      const res500 = await tracer.startActiveSpan('server-500', async (span) => {
        errSpanId = span.spanContext().spanId;
        try {
          return await app!.inject('/api/build');
        } finally {
          span.end();
        }
      });
      expect(res500.statusCode).toBe(500);

      const errLog = telemetry.sink.query({ signal: 'log' }).find(
        (r) => r.signal === 'log' && r.spanId === errSpanId && r.error?.code === 'UNHANDLED_HTTP_ERROR',
      );
      expect(errLog).toBeDefined();
      const errSpan = spanExporter.getFinishedSpans().find((s) => s.spanContext().spanId === errSpanId);
      expect(errSpan?.status.code).toBe(SpanStatusCode.ERROR);
    } finally {
      await telemetry.shutdown();
      trace.disable();
      logs.disable();
      metrics.disable();
      propagation.disable();
      context.disable();
    }
  });

  it('preserves 4xx and explicit 5xx status codes in the error handler and handles non-object throws', async () => {
    const telemetry = startBackendTelemetry({ NODE_ENV: 'test' }, { instrumentations: [] });
    let thrown: unknown = Object.assign(new Error('bad input'), { statusCode: 422 });
    try {
      app = await buildApp({
        db,
        staticRoot: directory,
        build,
        telemetry,
        isDraining: () => { throw thrown; },
      });

      const res422 = await app.inject('/healthz');
      expect(res422.statusCode).toBe(422);

      thrown = Object.assign(new Error('upstream down'), { statusCode: 502 });
      const res502 = await app.inject('/healthz');
      expect(res502.statusCode).toBe(502);

      thrown = 'raw-non-object-error';
      const res500 = await app.inject('/healthz');
      expect(res500.statusCode).toBe(500);
    } finally {
      await telemetry.shutdown();
      trace.disable();
      logs.disable();
      metrics.disable();
      propagation.disable();
      context.disable();
    }
  });

  it('registers telemetry routes with disabled fallback when telemetry is omitted and invokes sseRegistry.closeAll() + sink.closeAllStreams() on app close', async () => {
    const server = await makeApp();
    const configRes = await server.inject('/api/telemetry/config');
    expect(configRes.statusCode).toBe(200);
    expect(configRes.json()).toMatchObject({ enabled: false, ingestPath: '/api/telemetry/ingest' });

    const telemetry = startBackendTelemetry({ NODE_ENV: 'test' }, { instrumentations: [] });
    const sseRegistry = createSseSessionRegistry();
    const closeAllSpy = vi.spyOn(sseRegistry, 'closeAll');
    const closedSinkStream = vi.fn();
    const closedSessionStream = vi.fn();
    telemetry.sink.trackStream(closedSinkStream);
    sseRegistry.track('sess-1', closedSessionStream);
    const appWithTelemetry = await buildApp({ db, staticRoot: directory, build, telemetry, sseRegistry });
    try {
      await appWithTelemetry.close();
      expect(closeAllSpy).toHaveBeenCalled();
      expect(closedSessionStream).toHaveBeenCalledOnce();
      expect(closedSinkStream).toHaveBeenCalledOnce();
    } finally {
      await telemetry.shutdown();
      trace.disable();
      logs.disable();
      metrics.disable();
      propagation.disable();
      context.disable();
    }
  });

  it('reports healthy only after migration and stops reporting readiness during drain', async () => {
    let draining = false;
    const server = await makeApp(() => draining);
    expect((await server.inject('/healthz')).statusCode).toBe(503);

    migrate(db);
    const ready = await server.inject('/healthz');
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ status: 'ok' });

    draining = true;
    expect((await server.inject('/healthz')).statusCode).toBe(503);
  });

  it('serves the static entry, immutable assets, and artifact build metadata', async () => {
    const server = await makeApp();
    for (const url of ['/', '/runs/example']) {
      const html = await server.inject({ url, headers: { accept: 'text/html' } });
      expect(html.statusCode).toBe(200);
      expect(html.body).toContain('Factory test entry');
      expect(html.headers['cache-control']).toContain('no-cache');
    }
    const asset = await server.inject('/assets/immutable/app-hash.js');
    expect(asset.statusCode).toBe(200);
    expect(asset.headers['cache-control']).toContain('immutable');
    const version = await server.inject('/assets/version.json');
    expect(version.json()).toEqual({ version: 'first' });
    expect(version.headers['cache-control']).toContain('no-cache');
    expect(version.headers['cache-control']).not.toContain('immutable');
    const details = await server.inject('/api/build');
    expect(details.json()).toEqual(build);
    // The container smoke check looks for the text that follows the version.
    expect(details.body.startsWith('{"version":"0.4.0","revision":')).toBe(true);
    expect(details.headers['cache-control']).toBe('no-store');
  });

  it('sends the security headers with every reply, and the page policy only with the page', async () => {
    const headers = {
      'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cross-origin-opener-policy': 'same-origin',
    };
    app = await buildApp({ db, staticRoot: directory, build, gate: onlyForHost('http://localhost') });
    const server = app;
    for (const [url, status] of [
      ['/api/build', 200], ['/api/me', 401], ['/api/missing', 404], ['/missing.css', 404], ['/healthz', 503],
      ['/assets/version.json', 200], ['/%zz', 400],
    ] as const) {
      const reply = await server.inject(url);
      expect(reply.statusCode, url).toBe(status);
      expect(reply.headers, url).toMatchObject(headers);
      expect(reply.headers, url).not.toHaveProperty('content-security-policy');
    }

    const redirect = await server.inject({ url: '/runs', headers: { accept: 'text/html', host: '127.0.0.1' } });
    expect(redirect.statusCode).toBe(307);
    expect(redirect.headers).toMatchObject(headers);

    // The page's script changes with every build, so its policy has to follow without a restart.
    for (const script of ['one()', 'two()']) {
      writeFileSync(join(directory, 'index.html'), `<script>${script}</script>`);
      const page = await server.inject({ url: '/runs', headers: { accept: 'text/html' } });
      expect(page.body).toContain(script);
      expect(page.headers).toMatchObject({ ...headers, 'content-security-policy': contentSecurityPolicy(page.body) });
    }
  });

  it('sends the page that its policy was made for, even if a new build replaces it at that moment', async () => {
    const save = (script: string) => writeFileSync(join(directory, 'index.html'), `<script>${script}</script>`);
    save('old()');
    app = await buildApp({ db, staticRoot: directory, build, gate: async () => { setImmediate(() => save('new()')); } });
    const page = await app.inject({ url: '/runs', headers: { accept: 'text/html' } });
    expect(page.headers['content-security-policy']).toBe(contentSecurityPolicy(page.body));
  });

  it.each([
    ['GET /api/build', '127.0.0.1', 200],
    ['GET /api/telemetry/recent', '127.0.0.1', 401],
    ['GET /api/missing', '127.0.0.1', 404],
    ['POST /api/build', 'evil.example', 421],
    ['POST /%zz', '127.0.0.1', 400],
  ])('ends an upload that nobody reads: %s for %s, which gets %i', async (target, host, status) => {
    app = await buildApp({ db, staticRoot: directory, build, gate: onlyForHost('http://127.0.0.1') });
    const socket = connect(Number(new URL(await app.listen({ port: 0, host: '127.0.0.1' })).port), '127.0.0.1');
    socket.write(`${target} HTTP/1.1\r\nHost: ${host}\r\nTransfer-Encoding: chunked\r\n\r\n`);
    expect(String(await once(socket, 'data'))).toContain(`HTTP/1.1 ${status}`);
    const chunk = `10000\r\n${' '.repeat(65_536)}\r\n`;
    await expect(pipeline(function* () { for (let sent = 0; sent < 160; sent += 1) yield chunk; }, socket)).rejects.toThrow();
  });

  it('gives a request fifteen minutes to arrive, so that nobody can hold connections open forever', async () => {
    expect((await makeApp()).server.requestTimeout).toBe(900_000);
  });

  it('refuses to serve if the portal entry is not a file', async () => {
    rmSync(join(directory, 'index.html'));
    mkdirSync(join(directory, 'index.html'));
    await expect(makeApp()).rejects.toThrow('compiled portal assets');
  });

  it('does not rewrite API, auth, asset errors, or unsafe requests to the SPA', async () => {
    const server = await makeApp();
    for (const [method, url] of [
      ['GET', '/api'], ['GET', '/api/absent'], ['GET', '/auth/github/missing'],
      ['GET', '/assets/absent.js'], ['GET', '/missing.css'], ['POST', '/runs/example'],
    ] as const) {
      const response = await server.inject({ method, url, headers: { accept: 'text/html' } });
      expect(response.statusCode, url).toBe(404);
      expect(response.body).not.toContain('Factory test entry');
    }
    expect((await server.inject('/runs/example')).statusCode).toBe(404);
    expect((await server.inject({ url: '/repo', headers: { accept: 'text/html;q=0' } })).statusCode).toBe(404);
    expect((await server.inject({
      url: '/repo', headers: { accept: 'text/html', 'sec-fetch-mode': 'cors' },
    })).statusCode).toBe(404);
  });

  it('does not rewrite missing reserved routes in absolute-form requests to the SPA', async () => {
    const server = await makeApp();
    const origin = await server.listen({ host: '127.0.0.1', port: 0 });
    for (const path of ['/api/missing', '/auth/missing', '/assets/missing']) {
      const status = await new Promise<number | undefined>((done, fail) => {
        get(origin, { path: `http://localhost${path}`, headers: { accept: 'text/html' } }, (response) => {
          response.resume();
          done(response.statusCode);
        }).on('error', fail);
      });
      expect(status, path).toBe(404);
    }
  });
});

describe('SQLite foundation', () => {
  it('retains connections across reopened WAL databases and idempotent migrations', () => {
    migrate(db);
    seedConnections();
    db.close();
    db = openDatabase(join(directory, 'factory.sqlite'));
    migrate(db);
    expect(db.prepare('SELECT id FROM repo_connections ORDER BY id').all()).toEqual([
      { id: 'c1' }, { id: 'c2' },
    ]);
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
  });

  it('rolls back a failed migration without advancing readiness', async () => {
    db.pragma('user_version = 56');
    expect(() => migrate(db, [{
      version: 57,
      sql: 'CREATE TABLE partial (id TEXT); INSERT INTO nonexistent VALUES (1);',
    }])).toThrow();
    expect(db.pragma('user_version', { simple: true })).toBe(56);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'partial'").get()).toBeUndefined();
    expect((await (await makeApp()).inject('/healthz')).statusCode).toBe(503);
  });

  it('rejects readiness if a required schema object is missing despite the current version', async () => {
    migrate(db);
    db.exec('DROP INDEX one_active_run_per_issue');
    expect((await (await makeApp()).inject('/healthz')).statusCode).toBe(503);
  });

  it('rejects cross-owner connections, and permits replacement only after retirement', () => {
    migrate(db);
    seedConnections();
    const connect = db.prepare(`
      INSERT INTO repo_connections(id, repo_id, user_id, identity_id, connected_at)
      VALUES (?, 'r1', 'u1', ?, 1)
    `);
    expect(() => connect.run('duplicate', 'i1')).toThrow(/UNIQUE/);
    db.exec("UPDATE repo_connections SET retired_at = 2 WHERE id = 'c1'");
    expect(() => connect.run('cross-owner', 'i2')).toThrow(/FOREIGN KEY/);
    expect(() => connect.run('replacement', 'i1')).not.toThrow();
  });
});
