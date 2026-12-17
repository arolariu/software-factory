import { SpanKind } from '@opentelemetry/api';
import { describe, expect, it } from 'vitest';
import { ApiFailure } from '../http/problems.js';
import {
  normalizeError,
  redactString,
  sanitizeAttributes,
  sanitizeSpanName,
} from './sanitize.js';

class GitExecError extends Error {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;

  constructor(message: string, details: { code: number; stdout: string; stderr: string }) {
    super(message);
    this.name = 'GitExecError';
    this.code = details.code;
    this.stdout = details.stdout;
    this.stderr = details.stderr;
  }
}

describe('sanitizeAttributes', () => {
  it('drops every hard-blocked key regardless of casing', () => {
    const result = sanitizeAttributes({
      token: 'abc',
      Token: 'abc',
      Authorization: 'Bearer xyz',
      AUTHORIZATION: 'Bearer xyz',
      cookie: 'session=1',
      Cookie: 'session=1',
      api_key: 'k1',
      API_KEY: 'k2',
      apiKey: 'k3',
      secret: 's1',
      SECRET_VALUE: 's2',
      prompt: 'write code',
      Prompt: 'write code',
      transcript: 'agent output',
      issue_body: 'issue markdown',
      ISSUE_BODY: 'issue markdown',
      pr_body: 'pr markdown',
      'url.query': 'token=1',
      'URL.QUERY': 'token=1',
      'url.full': 'https://example.com/?a=1',
      'http.url': 'https://example.com/private',
      'HTTP.URL': 'https://example.com/private',
      'http.target': '/private?a=1',
      stdout: 'raw stdout',
      STDOUT: 'raw stdout',
      stderr: 'raw stderr',
      STDERR: 'raw stderr',
      sql_params: '["secret"]',
      SQL_PARAMS: '["secret"]',
      password: 'pw',
      passwd: 'pw',
      credential: 'cred',
      private_key: 'key',
      content: 'raw content',
      body: 'raw body',
      message_text: 'raw text',
      diff: '--- a/file',
      patch: '+++ b/file',
      query_string: 'a=1',
      user_input: 'hello',
      custom_instructions: 'do not leak',
      auth_header: 'Bearer x',
      // Safe key alongside blocked keys should remain
      'db.table': 'runs',
    });

    expect(result).toEqual({ 'db.table': 'runs' });
  });

  it('redacts secret value patterns in allowed keys to [REDACTED]', () => {
    const secrets = [
      'ghp_abcdefghij1234',
      'github_pat_abcdefghij1234',
      'Bearer secret.jwt.token',
      'Basic dXNlcjpwYXNz',
      '-----BEGIN RSA PRIVATE KEY-----',
      'https://api.github.com/repos?token=abc',
      'https://user:pass@github.com/org/repo',
    ];

    for (const secret of secrets) {
      expect(redactString(secret)).toBe('[REDACTED]');
      expect(sanitizeAttributes({ 'http.route': secret })).toEqual({ 'http.route': '[REDACTED]' });
      expect(sanitizeAttributes({ 'run.id': secret })).toEqual({ 'run.id': '[REDACTED]' });
      expect(sanitizeAttributes({ 'ui.action': secret })).toEqual({ 'ui.action': '[REDACTED]' });
    }
  });

  it('redacts control-character-obfuscated secrets before returning normalized strings', () => {
    const obfuscatedSecrets = [
      'Bearer\u0000secret.jwt.token',
      'Basic\u0000dXNlcjpwYXNz',
      'Bearer\u001f\u007fsecret.jwt.token',
      'https://api.github.com/repos\u0000?token=abc',
    ];

    for (const secret of obfuscatedSecrets) {
      expect(redactString(secret)).toBe('[REDACTED]');
      expect(sanitizeAttributes({ 'ui.action': secret })).toEqual({ 'ui.action': '[REDACTED]' });
    }
  });

  it('redacts relative route attributes containing query strings or fragments', () => {
    expect(sanitizeAttributes({
      'http.route': '/api/runs?token=abc',
      'ui.route': '/auth/callback?code=oauth_secret',
      'ui.route.from': '/runs/:id#access_token=secret',
      'ui.route.to': '/settings?tab=tokens#top',
    })).toEqual({
      'http.route': '[REDACTED]',
      'ui.route': '[REDACTED]',
      'ui.route.from': '[REDACTED]',
      'ui.route.to': '[REDACTED]',
    });

    expect(sanitizeAttributes({
      'http.route': '/api/runs/:id',
      'ui.route': '/auth/callback',
      'ui.route.from': '/runs',
      'ui.route.to': '/runs/:id',
    })).toEqual({
      'http.route': '/api/runs/:id',
      'ui.route': '/auth/callback',
      'ui.route.from': '/runs',
      'ui.route.to': '/runs/:id',
    });
  });

  it('preserves allowed structural attributes and opaque IDs when forMetric is false and strips correlation IDs when forMetric is true', () => {
    const input = {
      'run.id': 'run-1234-abcd',
      'session.id': 'sess_01:abc',
      'session.row_id': 'row-1',
      'job.id': 'job-42',
      'execution.id': 'exec-9',
      'runner.id': 'runner-7',
      'pairing.id': 'pair-3',
      'connection.id': 'conn-99',
      'attachment.key': 'att-key-1',
      'request.id': 'req-123',
      'db.system': 'sqlite',
      'db.instance': 'factory',
      'db.operation': 'select',
      'db.table': 'runs',
      'db.rows_changed': 3,
      'db.slow': true,
      'git.subcommand': 'fetch',
      'git.exit_code': 0,
      'git.timed_out': false,
      'ui.action': 'run_launch',
      'ui.route': '/runs/:id',
      'http.request.method': 'POST',
      'http.route': '/api/connections/:id/runs',
      'http.response.status_code': 201,
      'server.address': 'api.github.com',
      'session.tool_name': 'edit_file',
      'session.tool_success': true,
      'byoc.restart_attempt': 14,
      'count': 5,
      // Non-allowed / non-primitive values should be dropped
      unknown_key: 'should-drop',
      'db.rows_changed_nan': Number.NaN,
      'duration_ms': Number.POSITIVE_INFINITY,
    };

    const traceAttrs = sanitizeAttributes(input, { forMetric: false });
    expect(traceAttrs).toEqual({
      'run.id': 'run-1234-abcd',
      'session.id': 'sess_01:abc',
      'session.row_id': 'row-1',
      'job.id': 'job-42',
      'execution.id': 'exec-9',
      'runner.id': 'runner-7',
      'pairing.id': 'pair-3',
      'connection.id': 'conn-99',
      'attachment.key': 'att-key-1',
      'request.id': 'req-123',
      'db.system': 'sqlite',
      'db.instance': 'factory',
      'db.operation': 'select',
      'db.table': 'runs',
      'db.rows_changed': 3,
      'db.slow': true,
      'git.subcommand': 'fetch',
      'git.exit_code': 0,
      'git.timed_out': false,
      'ui.action': 'run_launch',
      'ui.route': '/runs/:id',
      'http.request.method': 'POST',
      'http.route': '/api/connections/:id/runs',
      'http.response.status_code': 201,
      'server.address': 'api.github.com',
      'session.tool_name': 'edit_file',
      'session.tool_success': true,
      'byoc.restart_attempt': 14,
      'count': 5,
    });

    const metricAttrs = sanitizeAttributes(input, { forMetric: true });
    expect(metricAttrs).not.toHaveProperty('run.id');
    expect(metricAttrs).not.toHaveProperty('session.id');
    expect(metricAttrs).not.toHaveProperty('session.row_id');
    expect(metricAttrs).not.toHaveProperty('job.id');
    expect(metricAttrs).not.toHaveProperty('execution.id');
    expect(metricAttrs).not.toHaveProperty('runner.id');
    expect(metricAttrs).not.toHaveProperty('pairing.id');
    expect(metricAttrs).not.toHaveProperty('connection.id');
    expect(metricAttrs).not.toHaveProperty('attachment.key');
    expect(metricAttrs).not.toHaveProperty('request.id');
    expect(metricAttrs).not.toHaveProperty('byoc.restart_attempt');
    expect(metricAttrs).toMatchObject({
      'db.table': 'runs',
      'git.subcommand': 'fetch',
      'ui.action': 'run_launch',
      'http.route': '/api/connections/:id/runs',
      'session.tool_name': 'edit_file',
      'count': 5,
    });
  });

  it('enforces opaque ID format, table/git/host validation, getter safety, and 160-char truncation', () => {
    const withGetter: Record<string, unknown> = { 'db.table': 'runs' };
    Object.defineProperty(withGetter, 'count', {
      enumerable: true,
      get() {
        throw new Error('getter-should-not-run');
      },
    });
    expect(sanitizeAttributes(withGetter)).toEqual({ 'db.table': 'runs' });

    expect(sanitizeAttributes({
      'run.id': 'bad id with spaces',
      'db.table': 'runs; DROP TABLE runs',
      'git.subcommand': 'not-a-git-verb',
      'server.address': 'https://api.github.com/repos',
      'http.request.method': 'CUSTOM',
      'http.route': `/${'a'.repeat(200)}`,
    })).toEqual({
      'http.request.method': 'OTHER',
      'http.route': `/${'a'.repeat(159)}`,
    });
  });

  it('preserves outcome and operation.outcome values on both spans and metrics', () => {
    for (const value of ['aborted', 'closed', 'done', 'error', 'ok', 'success', 'failure', 'uncertain']) {
      expect(sanitizeAttributes({ outcome: value, 'operation.outcome': value })).toEqual({
        outcome: value,
        'operation.outcome': value,
      });
      expect(sanitizeAttributes({ outcome: value, 'operation.outcome': value }, { forMetric: true })).toEqual({
        outcome: value,
        'operation.outcome': value,
      });
    }
  });
});

describe('sanitizeSpanName', () => {
  it('preserves structured route, db, git, domain, and ui span names and falls back for unsafe names', () => {
    expect(sanitizeSpanName('POST /api/connections/:id/runs', SpanKind.SERVER)).toBe('POST /api/connections/:id/runs');
    expect(sanitizeSpanName('GET unmatched', SpanKind.SERVER)).toBe('GET unmatched');
    expect(sanitizeSpanName('sqlite.select.runs', SpanKind.INTERNAL)).toBe('sqlite.select.runs');
    expect(sanitizeSpanName('git.exec.fetch', SpanKind.INTERNAL)).toBe('git.exec.fetch');
    expect(sanitizeSpanName('ui.action.run_launch', SpanKind.INTERNAL)).toBe('ui.action.run_launch');
    expect(sanitizeSpanName('provider.github.request', SpanKind.CLIENT)).toBe('provider.github.request');

    expect(sanitizeSpanName('GET /probe/secret?token=hidden', SpanKind.SERVER)).toBe('http.server.request');
    expect(sanitizeSpanName('https://api.github.com?token=ghp_abcdefghij1234', SpanKind.CLIENT)).toBe('http.client.request');
    expect(sanitizeSpanName('name-canary', SpanKind.INTERNAL)).toBe('operation');
    expect(sanitizeSpanName('   ', SpanKind.INTERNAL)).toBe('operation');
  });
});

describe('normalizeError', () => {
  it('normalizes ApiFailure with safe type, code, repo-relative frames, and zero raw message text', () => {
    const failure = new ApiFailure('RATE_LIMITED');
    // Overwrite message with secret canaries to ensure raw message is never emitted
    failure.message = 'Failed with ghp_secret1234567890 and Bearer topsecret';

    const info = normalizeError(failure, 'FALLBACK');
    expect(info.type).toBe('ApiFailure');
    expect(info.code).toBe('RATE_LIMITED');
    expect(info.frames).toBeDefined();
    expect(info.frames!.length).toBeGreaterThan(0);
    expect(info.frames!.length).toBeLessThanOrEqual(6);
    expect(info.frames![0]).toMatch(/^src\/server\/core\/telemetry\/sanitize\.test\.ts:\d+$/);
    const serialized = JSON.stringify(info);
    expect(serialized).not.toContain('ghp_secret1234567890');
    expect(serialized).not.toContain('Bearer topsecret');
  });

  it('handles nested cause chains, extracts Node errno and GitExecError codes, and strips absolute home paths', () => {
    const inner = Object.assign(new Error('inner secret ghp_abcdefghij1234'), {
      code: 'ENOENT',
    });
    const outer = new Error('outer secret Bearer topsecret.token', { cause: inner });
    outer.stack = [
      'Error: outer secret Bearer topsecret.token',
      '    at loadFile (C:\\Users\\alice\\source\\repos\\software-factory\\src\\server\\runs\\engine.ts:412:15)',
      '    at runTask (/home/alice/work/software-factory/dist/server/http/routes.js:88:9)',
      '    at onClick (http://127.0.0.1:3000/assets/index-Ab12Cd34.js:1:42015)',
      '    at Object.readFileSync (node:fs:448:20)',
      '    at C:\\Users\\alice\\source\\repos\\software-factory\\node_modules\\fastify\\lib\\wrap.js:12:3',
      '    at f1 (file:///C:/Users/alice/repo/src/server/a.ts:1:1)',
      '    at f2 (/Users/bob/src/repo/src/server/b.ts:2:2)',
      '    at f3 (/home/carol/repo/src/server/c.ts:3:3)',
      '    at f4 (/home/dave/repo/src/server/d.ts:4:4)',
    ].join('\n');

    const info = normalizeError(outer, 'FALLBACK');
    expect(info.type).toBe('Error');
    expect(info.code).toBe('ENOENT');
    expect(info.frames).toEqual([
      'src/server/runs/engine.ts:412',
      'dist/server/http/routes.js:88',
      'assets/index-Ab12Cd34.js:1:42015',
      'node:fs:448',
      'src/server/a.ts:1',
      'src/server/b.ts:2',
    ]);
    const serialized = JSON.stringify(info);
    for (const forbidden of ['alice', 'bob', 'carol', 'dave', 'C:\\', 'C:/', '/home/', 'Bearer', 'ghp_', 'node_modules', 'inner secret', 'outer secret']) {
      expect(serialized).not.toContain(forbidden);
    }

    const gitErr = new GitExecError('git failed with Authorization: Basic dXNlcjpwYXNz', {
      code: 128,
      stdout: 'secret-stdout',
      stderr: 'secret-stderr',
    });
    const gitInfo = normalizeError(gitErr, 'GIT_FAILED');
    expect(gitInfo.type).toBe('GitExecError');
    expect(gitInfo.code).toBe('GIT_EXIT_128');
    expect(JSON.stringify(gitInfo)).not.toContain('Basic');
    expect(JSON.stringify(gitInfo)).not.toContain('secret-std');
  });

  it('handles string codes, HTTP status errors, cyclic causes, and unknown values safely', () => {
    expect(normalizeError('PROVIDER_REQUEST_FAILED')).toEqual({
      type: 'Error',
      code: 'PROVIDER_REQUEST_FAILED',
    });
    expect(normalizeError('ghp_abcdefghij1234', 'SAFE_FALLBACK')).toEqual({
      type: 'Error',
      code: 'SAFE_FALLBACK',
    });
    expect(normalizeError({ statusCode: 502 })).toEqual({
      type: 'Error',
      code: 'HTTP_502',
    });

    const cyclic: { cause?: unknown } = {};
    cyclic.cause = cyclic;
    expect(normalizeError(cyclic, 'CYCLIC_ERR')).toEqual({
      type: 'Error',
      code: 'CYCLIC_ERR',
    });
    expect(normalizeError(null, 'bad fallback!')).toEqual({
      type: 'Error',
      code: 'INTERNAL_ERROR',
    });

    const plainErrorLike = {
      name: 'CustomFailure',
      code: 42,
      stack: [
        'CustomFailure: secret message',
        '    at run (/home/alice/repo/src/index.ts:10:2)',
        '    at bundle (http://127.0.0.1:3000/assets/chunk.js:55)',
        '    at unknown (/var/other/file.js:5:1)',
      ].join('\n'),
    };
    expect(normalizeError(plainErrorLike)).toEqual({
      type: 'CustomFailure',
      code: 'EXIT_42',
      frames: ['src/index.ts:10', 'assets/chunk.js:55'],
    });

    const throwingStackError = new Error('ignored');
    Object.defineProperty(throwingStackError, 'stack', {
      get() {
        throw new Error('stack-getter-boom');
      },
    });
    expect(normalizeError(throwingStackError, 'STACK_ERR')).toEqual({
      type: 'Error',
      code: 'STACK_ERR',
    });
  });

  it('rejects secret-shaped error.name and constructor names in extractSafeType', () => {
    for (const token of ['ghp_abcdefghij1234', 'github_pat_abcdefghij1234']) {
      const ownNameErr = new Error('msg');
      ownNameErr.name = token;
      const ownInfo = normalizeError(ownNameErr, 'AUTH_FAILED');
      expect(ownInfo.type).toBe('Error');
      expect(ownInfo.code).toBe('AUTH_FAILED');
      expect(JSON.stringify(ownInfo)).not.toContain(token);

      class SecretCtorError extends Error {}
      Object.defineProperty(SecretCtorError, 'name', { value: token });
      const ctorErr = new SecretCtorError('msg');
      const ctorInfo = normalizeError(ctorErr, 'AUTH_FAILED');
      expect(ctorInfo.type).toBe('Error');
      expect(ctorInfo.code).toBe('AUTH_FAILED');
      expect(JSON.stringify(ctorInfo)).not.toContain(token);
    }
  });
});
